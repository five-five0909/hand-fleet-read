/*
 * When the paper cache syncs by itself. "sync.mode" is "auto" (default) or "manual".
 * Nothing happens until the user has entered their own OSS or WebDAV account.
 *
 *   Zotero started       everything, once: fetches what is new, sends what was left behind
 *   comparison opened    this paper, at most every ten minutes
 *   translations changed this paper, after half a minute without further changes
 *   comparison closed    this paper right away, if something is waiting
 *   an option changed    the settings, after half a minute without further changes
 *
 * There is no periodic check. After a failure it waits longer each time, tells the user once
 * and keeps what is waiting. A sync started by hand always goes first.
 *
 * License: AGPL-3.0-or-later
 */
/* global DeepRead, Zotero */

(function () {
  const tr = (zh, en) => DeepRead.bilingual(zh, en);
  const TIMES = { start: 15e3, quiet: 30e3, close: 2e3, recheck: 600e3, wait: 10e3, retry: [120e3, 600e3, 1800e3] };
  const ALL = "*", SETTINGS = "settings", PRIVATE = /^(?:backup|export|mineru-download):/u;

  const waiting = new Map(); // ALL, SETTINGS, "pdf:<primary ID>" or a local paper id -> when it is due
  const checked = new Map(); // paper id -> last look at the cloud
  let timer = 0, observer = null, controller = null, current = null;
  let failures = 0, blockedUntil = 0, told = false, last = null;

  const enabled = () => DeepRead.prefs.get("sync.mode") === "auto" && !!DeepRead.Store.db && DeepRead.Sync.configured();

  function arm() {
    clearTimeout(timer);
    timer = 0;
    if (!waiting.size || current) return;
    const due = Math.max(blockedUntil, Math.min(...waiting.values()));
    timer = setTimeout(() => flush(), Math.max(0, due - Date.now()));
  }
  function schedule(key, delay) {
    if (!enabled()) return;
    waiting.set(key, Date.now() + delay);
    arm();
  }

  async function paperIds(keys) {
    const ids = new Set();
    for (const key of keys) ids.add(key.startsWith("pdf:") ? await DeepRead.Papers.link([key], {}) : key);
    return [...ids].filter(Boolean);
  }

  /** Syncs what is due. One run at a time; the returned promise never rejects. */
  function flush() {
    if (current) return current;
    if (!enabled()) { waiting.clear(); return Promise.resolve(); }
    if (DeepRead.Sync.running) {
      clearTimeout(timer);
      timer = setTimeout(() => flush(), 5e3);
      return Promise.resolve();
    }
    const now = Date.now();
    if (now < blockedUntil) { arm(); return Promise.resolve(); }
    let keys = [...waiting].filter(([, due]) => due <= now).map(([key]) => key);
    if (!keys.length) { arm(); return Promise.resolve(); }
    if (keys.includes(ALL)) keys = [...waiting.keys()];
    for (const key of keys) waiting.delete(key);
    const again = (delay) => { for (const key of keys) if (!waiting.has(key)) waiting.set(key, Date.now() + delay); };
    const mine = controller = new AbortController();
    current = (async () => {
      try {
        const papers = keys.includes(ALL) ? null : await paperIds(keys.filter((key) => key !== SETTINGS));
        const settings = !papers || keys.includes(SETTINGS);
        if (!settings && !papers.length) return;
        const summary = await DeepRead.Sync.run({ papers, settings, auto: true, signal: mine.signal });
        failures = blockedUntil = 0;
        last = { at: new Date(), error: summary.failures[0] ? `${summary.failures[0].title}: ${summary.failures[0].error}` : "" };
      } catch (error) {
        // Stopped, or a sync by hand came first: not a failure.
        if (mine.signal.aborted) return again(TIMES.quiet);
        const delay = TIMES.retry[Math.min(failures++, TIMES.retry.length - 1)];
        blockedUntil = Date.now() + delay;
        again(delay);
        last = { at: new Date(), error: String(error?.message || error) };
        DeepRead.log("Automatic sync failed", last.error);
      }
      if (last.error && !told) {
        told = true;
        DeepRead.Toast?.show?.(Zotero.getMainWindow?.()?.document, tr("自动同步失败，稍后会再试：", "Automatic sync failed, will try again: ") + last.error, "error");
      }
    })().finally(() => {
      current = controller = null;
      if (enabled()) arm();
      else waiting.clear();
    });
    return current;
  }

  /** Stops an automatic run so that one started by hand can begin. */
  async function yieldRun() {
    controller?.abort();
    await current;
  }

  DeepRead.AutoSync = {
    TIMES, enabled, yieldRun,

    start() {
      schedule(ALL, TIMES.start);
      observer = Zotero.Prefs.registerObserver?.("deepread.sync.mode", () => {
        if (enabled()) this.now();
        else { clearTimeout(timer); waiting.clear(); controller?.abort(); }
      });
    },
    async stop() {
      if (observer) Zotero.Prefs.unregisterObserver(observer);
      observer = null;
      clearTimeout(timer);
      waiting.clear();
      await yieldRun();
      clearTimeout(timer);
      waiting.clear();
    },

    /** The connection is known to work again, or automatic sync was just switched on. */
    now() {
      this.recovered();
      schedule(ALL, 1e3);
    },
    recovered() {
      failures = blockedUntil = 0;
      told = false;
      last = null;
    },

    /** A comparison opens. Batch translation waits for this (not for long) so as not to pay for what is already there. */
    async opened(id) {
      if (!id || !enabled() || Date.now() < blockedUntil || Date.now() - (checked.get(id) || 0) < TIMES.recheck) return;
      checked.set(id, Date.now());
      schedule(id, 0);
      let limit;
      // A run for another paper may be under way; this one is in the next.
      const mine = (async () => { if (current) await current; await flush(); })();
      await Promise.race([mine, new Promise((resolve) => { limit = setTimeout(resolve, TIMES.wait); })]);
      clearTimeout(limit);
    },
    /** Called by the store after each write. */
    changed(fingerprint, slot) {
      const primary = DeepRead.Papers.primaryOf(String(fingerprint || ""));
      if (primary.length >= 8 && !PRIVATE.test(slot)) schedule("pdf:" + primary, TIMES.quiet);
    },
    settingsChanged() { schedule(SETTINGS, TIMES.quiet); },
    closed(fingerprint) {
      const key = "pdf:" + DeepRead.Papers.primaryOf(String(fingerprint || ""));
      if (waiting.has(key)) schedule(key, TIMES.close);
    },

    /** One line for the settings page, or "". */
    status() {
      if (!enabled() || !last) return "";
      const time = last.at.toLocaleTimeString();
      return last.error ? tr(`${time} 自动同步失败：${last.error}`, `${time} automatic sync failed: ${last.error}`)
        : tr(`${time} 已自动同步`, `Synced automatically at ${time}`);
    }
  };
})();
