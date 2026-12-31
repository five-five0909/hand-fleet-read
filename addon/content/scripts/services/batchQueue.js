/*
 * The list of translation tasks: what runs in the background, what waits, how it ended.
 * Several papers at a time (tasks.parallel). reader/taskUI.js shows it.
 *
 *   state        meaning                           leaves through
 *   queued       waits for its turn                its turn, stop
 *   running      being translated                  end, stop, a cause that hits every paper (it and the others back to queued)
 *   interrupted  Zotero was closed before the end  resume, stop
 *   done         every page is translated          retranslate, remove
 *   partial      some pages are missing            retry, remove
 *   failed       nothing new was translated        retry, remove
 *   stopped      ended by the user                 resume, remove
 *
 * A paper goes through its steps by itself: open, parse, terms, pages, export. What they share is the pool of
 * model requests: all papers together keep to the limit in the settings, and the paper started first is served
 * first. The next ones use what it leaves free, so none waits for a service that has nothing to do.
 *
 * Pausing belongs to the queue, not to a paper: no request leaves until it is resumed; replies
 * already paid for are still saved. Every wait ends by itself (TIMES) and at once on stop.
 *
 * License: AGPL-3.0-or-later
 */
/* global DeepRead, Zotero, PathUtils, IOUtils, crypto, setTimeout, clearTimeout, AbortController */

(function () {
  const tr = (zh, en) => DeepRead.bilingual(zh, en);
  const TIMES = {
    open: 60e3,         // opening a PDF; see docs/DEV_NOTES.md for the measurements
    init: 30e3,         // reading what is saved for it
    stall: 300e3,       // no reply, no page, nothing: longer than the 240 s one request may take
    parse: 31 * 60e3,   // the parsing services end themselves after 30 minutes
    unwind: 10e3,       // cleaning up after a stop, before the same paper may start again
    tick: 1e3,
    slower: 3e3,        // refusals within this time belong to the same wave
    faster: 10e3,       // without a refusal for so long, a few more requests are tried
    said: 12e3          // a remark such as "retrying" stays readable for so long among the ordinary progress
  };
  const PACE = { pages: 60, least: 6, span: 45e3 }; // the last pages the remaining time is estimated from
  const PARALLEL = { min: 1, max: 8, preset: 3 }; // papers at a time; each keeps a PDF tab open
  const KEEP_FINISHED = 100;
  const ACTIVE = new Set(["queued", "running", "interrupted"]);

  const abortError = () => Object.assign(new Error("Aborted"), { name: "AbortError" });
  const openTimeout = () => Object.assign(new Error("Timed out opening the PDF"), { kind: "open" });

  /** `promise`, but no longer than `ms` and not past an abort. */
  function limited(promise, { signal = null, ms = 0, error = openTimeout } = {}) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(abortError());
      const end = (settle, value) => { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); settle(value); };
      const onAbort = () => end(reject, abortError());
      const timer = ms > 0 ? setTimeout(() => end(reject, error()), ms) : 0;
      signal?.addEventListener("abort", onAbort, { once: true });
      Promise.resolve(promise).then((value) => end(resolve, value), (reason) => end(reject, reason));
    });
  }

  function itemKey(item) {
    return `${item.libraryID}_${item.key}`;
  }

  function displayTitle(item) {
    if (!item) return "";
    if (item.isAttachment?.()) {
      try {
        const parentID = item.parentItemID;
        if (parentID) {
          const parent = Zotero.Items.get(parentID);
          if (parent?.getField) {
            const title = String(parent.getField("title") || "").trim();
            if (title) return title;
          }
        }
      } catch {}
      return String(item.attachmentFilename || item.getField?.("title") || item.key || "PDF").replace(/\.pdf$/iu, "");
    }
    return String(item.getField?.("title") || item.key || "PDF").trim();
  }

  function isPDFAttachment(item) {
    if (!item || item.deleted || !item.isAttachment?.()) return false;
    return item.attachmentContentType === "application/pdf";
  }

  /**
   * Resolve a list of Zotero items (regular items and/or attachments) into
   * unique PDF attachments. Regular items pick their best PDF attachment.
   */
  async function resolveAttachments(items) {
    const out = [];
    const seen = new Set();
    const push = (att) => {
      if (!isPDFAttachment(att)) return;
      const k = itemKey(att);
      if (seen.has(k)) return;
      seen.add(k);
      out.push(att);
    };
    for (const item of items || []) {
      if (!item || item.deleted) continue;
      if (item.isAttachment?.()) {
        push(item);
      } else if (item.isRegularItem?.()) {
        try {
          const best = typeof item.getBestAttachment === "function" ? await item.getBestAttachment() : null;
          if (isPDFAttachment(best)) {
            push(best);
          } else {
            const ids = item.getAttachments?.() || [];
            for (const id of ids) {
              const att = Zotero.Items.get(id);
              if (isPDFAttachment(att)) { push(att); break; }
            }
          }
        } catch (e) {
          DeepRead.log?.("resolveAttachments failed", String(e));
        }
      }
    }
    return out;
  }

  function collectCollectionItems(collection, includeSubcollections = true) {
    const items = [];
    const seenCollections = new Set();
    const seenItems = new Set();
    const visit = (col) => {
      if (!col || seenCollections.has(col.id)) return;
      seenCollections.add(col.id);
      for (const item of col.getChildItems?.() || []) {
        if (!item || item.deleted || seenItems.has(item.id)) continue;
        seenItems.add(item.id);
        items.push(item);
      }
      if (includeSubcollections) {
        for (const sub of col.getChildCollections?.() || []) visit(sub);
      }
    };
    visit(collection);
    return items;
  }

  function dedupeByFingerprint(entries) {
    const share = DeepRead.prefs?.get?.("cache.shareByFingerprint") !== false;
    if (!share) return entries;
    const seenFP = new Set();
    const out = [];
    for (const entry of entries || []) {
      const fp = entry.fingerprint ? (DeepRead.Store?._primaryFingerprint?.(entry.fingerprint) || entry.fingerprint) : "";
      if (fp && seenFP.has(fp)) continue;
      if (fp) seenFP.add(fp);
      out.push(entry);
    }
    return out;
  }

  function summarizeStatuses(entries) {
    let done = 0, partial = 0, fresh = 0;
    for (const e of entries || []) {
      if (e.status === "done") done++;
      else if (e.status === "partial") partial++;
      else fresh++;
    }
    return { total: (entries || []).length, done, partial, fresh };
  }

  function statusLabel(entry) {
    const { translatedPages: n, totalPages: total } = entry;
    if (entry.status === "done") return tr("已译完", "Done");
    if (entry.status === "partial") {
      // Papers from older versions have no record of every page yet; running them once fills it in for free.
      if (entry.checked === false && total > 0 && n >= total) return tr(`${n} 页，待核对`, `${n} pages, to verify`);
      return total > 0 ? tr(`部分 ${n}/${total}`, `Partial ${n}/${total}`) : tr(`已译 ${n} 页`, `${n} pages`);
    }
    return tr("未译", "New");
  }

  function currentConfigLabel() {
    const parserCfg = DeepRead.prefs?.parserConfig?.() || {};
    const llmCfg = DeepRead.prefs?.llmConfig?.() || {};
    const parserName = parserCfg.provider === "paddleocr"
      ? `PaddleOCR (${parserCfg.paddleModel || "VL"})`
      : parserCfg.provider === "builtin"
        ? tr("内置文字层", "Built-in text layer")
        : parserCfg.provider === "grobid"
          ? "GROBID"
          : "MinerU";
    const model = llmCfg.model || tr("未配置模型", "No model");
    return `${parserName} · ${model}`;
  }

  /** The window to show things in; the one a task was started from may be closed by now. */
  function activeWindow(preferred = null) {
    try { if (preferred && !preferred.closed && preferred.document) return preferred; } catch {}
    return typeof Zotero !== "undefined" ? Zotero.getMainWindow() : null;
  }

  function findOpenReader(attachmentID) {
    for (const reader of Zotero.Reader?._readers || []) {
      if (reader.itemID === attachmentID && reader.type === "pdf" && !tabLost(reader)) return reader;
    }
    return null;
  }

  // ---- The tab a running translation reads from ---------------------------
  const tabOf = (reader) => { try { return reader._window?.Zotero_Tabs?._tabs?.find((tab) => tab.id === reader.tabID) || null; } catch { return null; } };

  /** The tab was closed, or unloaded by Zotero. A reader in its own window has none. */
  function tabLost(reader) {
    try {
      if (!reader.tabID || !reader._window?.Zotero_Tabs?._tabs) return false;
      const tab = tabOf(reader);
      return !tab || /-unloaded$/.test(tab.type);
    } catch { return true; }
  }
  /** Nothing can be read from this reader any more. */
  function isGone(reader) {
    try {
      const content = reader._iframeWindow;
      return tabLost(reader) || !content || !!content.closed || (typeof Components !== "undefined" && !!Components.utils.isDeadWrapper?.(content));
    } catch { return true; }
  }

  const pinned = new Map(); // reader -> how many need it
  let pinTimer = 0;

  /**
   * Zotero keeps only the 3 or 5 PDF tabs that were used last and unloads the others whenever a tab is
   * selected. It must pass over a tab that a translation reads from. (Making the tab look recently used
   * is not enough: the selected tab has no time, which upsets Zotero's sorting.)
   */
  const guarded = new Map(); // Zotero_Tabs -> { guard, original }
  const isPinned = (id) => [...pinned.keys()].some((reader) => reader.tabID === id);
  function guardTabs(tabs) {
    if (typeof tabs?.unload !== "function" || guarded.has(tabs)) return;
    const original = tabs.unload;
    const guard = function (id, ...rest) { return isPinned(id) ? undefined : original.call(this, id, ...rest); };
    tabs.unload = guard;
    guarded.set(tabs, { guard, original });
  }
  function unguardTabs() {
    for (const [tabs, { guard, original }] of guarded) {
      // Someone else may have wrapped it since; then the guard stays below and lets everything through.
      try { if (tabs.unload === guard) tabs.unload = original; } catch {}
    }
    guarded.clear();
  }

  /**
   * PDF.js draws a page in steps, one per animation frame, and Gecko makes the frames of a tab in the
   * background rarer and rarer: reading the text in figures took longer with every page until it
   * seemed to hang. Zotero wakes a tab in the same way while it reads aloud, and puts it back to
   * sleep whenever a tab is selected, so this is repeated.
   */
  function stayAwake(reader, awake) {
    try {
      const frame = reader._iframe, on = awake || reader._window.Zotero_Tabs.selectedID === reader.tabID;
      if (frame && reader.tabID && frame.docShellIsActive !== on) frame.docShellIsActive = on;
    } catch {}
  }
  function pinAll() {
    clearTimeout(pinTimer);
    pinTimer = 0;
    for (const reader of pinned.keys()) stayAwake(reader, true);
    if (pinned.size) pinTimer = setTimeout(pinAll, 1000);
  }
  /** Keeps the tab of `reader` loaded and awake. Returns the way to let go. */
  function pin(reader) {
    pinned.set(reader, (pinned.get(reader) || 0) + 1);
    try { guardTabs(reader._window?.Zotero_Tabs); } catch {}
    pinAll();
    let needed = true;
    return () => {
      if (!needed) return;
      needed = false;
      const left = pinned.get(reader) - 1;
      if (left) return pinned.set(reader, left);
      pinned.delete(reader);
      stayAwake(reader, false);
      if (!pinned.size) unguardTabs();
    };
  }

  const unloadedTab = (tabs, id) => tabs?._tabs?.find((tab) => tab.type === "reader-unloaded" && tab.data?.itemID === id) || null;

  /** Opens a paper in a tab without selecting it: the user stays where they are. */
  async function openQuietly(attachment, tabs) {
    // After a restart every tab is empty until it is selected. Zotero.Reader.open() selects such a tab and
    // returns nothing, so it is filled here the way Zotero does it.
    const tab = unloadedTab(tabs, attachment.id);
    if (!tab) return Zotero.Reader.open(attachment.id, null, { openInWindow: false, openInBackground: true });
    const type = tab.type;
    tab.type = "reader-loading";
    try {
      const reader = await Zotero.Reader.open(attachment.id, null, {
        tabID: tab.id, title: tab.title, tabIndex: tabs._tabs.indexOf(tab), secondViewState: tab.data.secondViewState,
        allowDuplicate: true, preventJumpback: true, openInWindow: false, openInBackground: true
      });
      reader._initPromise?.then(() => tabs.markAsLoaded?.(tab.id)).catch(() => {});
      return reader;
    } catch (error) {
      if (tab.type === "reader-loading") tab.type = type;
      throw error;
    }
  }

  async function waitForReaderReady(reader, signal = null) {
    const app = () => (reader._iframeWindow?.wrappedJSObject || reader._iframeWindow)?.PDFViewerApplication;
    await limited(reader._initPromise, { signal, ms: TIMES.open });
    for (const start = Date.now(); !(app()?.pdfDocument?.numPages > 0);) {
      if (signal?.aborted) throw abortError();
      if (tabLost(reader)) throw Object.assign(new Error("The PDF tab was closed"), { kind: "closed", noRetry: true });
      if (Date.now() - start > TIMES.open) throw openTimeout();
      await new Promise((r) => setTimeout(r, 120));
    }
    return reader;
  }

  async function acquireBackgroundReader(attachment, win, signal = null) {
    const existing = findOpenReader(attachment.id);
    if (existing) {
      const unpin = pin(existing);
      try { await waitForReaderReady(existing, signal); } catch (error) { unpin(); throw error; }
      return { reader: existing, temporary: false, unpin };
    }
    const tabs = win?.Zotero_Tabs;
    // An unloaded tab of the user's is loaded again in place; it is not ours to close.
    const theirs = !!tabs?._tabs?.some((tab) => tab.data?.itemID === attachment.id);
    const opening = openQuietly(attachment, tabs);
    let reader = null, unpin = null;
    try {
      reader = await limited(opening, { signal, ms: TIMES.open });
      unpin = pin(reader);
      await waitForReaderReady(reader, signal);
    } catch (error) {
      // Nobody waits for this tab any more, whenever it appears.
      unpin?.();
      if (!theirs) opening.then((late) => closeTemporaryReader(late, win), () => {});
      throw error;
    }
    return { reader, temporary: !theirs, unpin };
  }

  function closeTemporaryReader(reader, win) {
    if (!reader) return;
    try {
      const tabs = win?.Zotero_Tabs;
      const tabID = reader.tabID;
      // The user is reading this paper by now: the tab is theirs.
      if ((tabID && tabs?.selectedID === tabID) || (!isGone(reader) && DeepRead.Session?.forReader?.(reader)?.comparison?.root)) return;
      if (tabID && tabs?.close) tabs.close(tabID);
      else if (typeof reader.close === "function") reader.close();
      else if (typeof Zotero.Reader?.close === "function") Zotero.Reader.close(reader);
    } catch (e) {
      DeepRead.log?.("closeTemporaryReader failed", String(e));
    }
  }

  async function inspectAttachment(attachment) {
    const key = itemKey(attachment);
    const language = DeepRead.prefs?.language?.() || "zh";
    // The edition on the page together with those it falls back to: half a retranslation of a finished
    // paper leaves nothing in English, so it is still done. Going on with it is "retranslate".
    const prog = await DeepRead.Editions.progress({ key, item: attachment }, await DeepRead.Store.latestFingerprint(key), language);
    const status = prog.complete ? "done" : prog.translatedPages > 0 ? "partial" : "new";
    return {
      item: attachment,
      key,
      title: displayTitle(attachment),
      fingerprint: prog.fingerprint,
      translatedPages: prog.translatedPages,
      totalPages: prog.totalPages,
      checked: prog.checked,
      status
    };
  }

  /** `onEach` hears how many were looked at and may return false to end it. */
  async function inspectAttachments(attachments, onEach = null) {
    const raw = [];
    for (const att of attachments) {
      if (onEach?.(raw.length) === false) break;
      raw.push(await inspectAttachment(att));
    }
    return dedupeByFingerprint(raw);
  }

  // ---- Tasks -------------------------------------------------------------
  const tasks = [];
  const listeners = new Set();
  const unwinding = new Map(); // paper key -> a stopped run that is still cleaning up
  const queue = { paused: false, hold: null, pumping: false, ended: "idle", waiters: new Set(), run: new Set(), lastCause: "", pace: [], halted: new Set(), wake() {} };
  const runs = new Map(); // task id -> { task, controller, order, stalled, requeue, reader, round, lost }, in the order they were started
  const owners = new Map(); // PDF fingerprint -> the run that translates it
  let started = 0, exporting = Promise.resolve();
  let closed = false; // after shutdown nothing may overwrite the saved list
  let win = null, notifyTimer = 0, tickTimer = 0, saveTimer = 0, saving = Promise.resolve();

  const find = (id) => tasks.find((task) => task.id === id);
  const activeFor = (key) => tasks.filter((task) => task.key === key && ACTIVE.has(task.state));
  const touch = (task) => { task.activity = Date.now(); };

  function changed({ save = false } = {}) {
    if (save) scheduleSave();
    if (notifyTimer) return;
    notifyTimer = setTimeout(() => {
      notifyTimer = 0;
      for (const listener of [...listeners]) {
        // A window that is being closed must not stop the queue.
        try { listener(); } catch (e) { DeepRead.log?.("Task list view failed", String(e)); }
      }
    }, 40);
  }

  // ---- Requests of all papers ---------------------------------------------
  const pool = { active: 0, waiting: [], cut: 0, at: 0 };
  const requestLimit = () => Math.max(1, Math.floor(Number(DeepRead.prefs?.llmConfig?.().concurrency) || 8));
  const room = () => Math.min(pool.cut || Infinity, requestLimit());

  function admit() {
    while (!queue.paused && pool.active < room()) {
      let next = null;
      for (const entry of pool.waiting) if (!entry.run.requeue && (!next || entry.run.order < next.run.order)) next = entry;
      if (!next) return;
      pool.waiting.splice(pool.waiting.indexOf(next), 1);
      pool.active++;
      next.go(true);
    }
  }
  /** Resolves to true with a place in the pool, or to false when the run was ended first. */
  function place(run, signal) {
    return new Promise((resolve) => {
      if (signal?.aborted) return resolve(false);
      const quit = () => { pool.waiting.splice(pool.waiting.indexOf(entry), 1); entry.go(false); };
      const entry = { run, go: (granted) => { signal?.removeEventListener("abort", quit); resolve(granted); } };
      signal?.addEventListener("abort", quit, { once: true });
      pool.waiting.push(entry);
      admit();
    });
  }
  function leave() {
    pool.active--;
    if (pool.cut && Date.now() - pool.at > TIMES.faster) {
      pool.cut += Math.max(1, pool.cut >> 2);
      pool.at = Date.now();
      if (pool.cut >= requestLimit()) pool.cut = 0;
    }
    admit();
  }
  /** The service refused a request because there were too many. Returns false when there is only one left. */
  function slower() {
    if (Date.now() - pool.at < TIMES.slower && pool.cut) return true;
    const now = Math.min(room(), Math.max(1, pool.active));
    if (now <= 1) return false;
    pool.cut = Math.max(1, now >> 1);
    pool.at = Date.now();
    DeepRead.log?.(`Too many requests for the service; going on with ${pool.cut}`);
    changed();
    return true;
  }

  /** What a running task is waiting for, and whether requests may leave. `run`: a paper of the queue; none for a run in the reader. */
  function makeGate(task, run = null) {
    const open = new Map();
    let id = 0;
    const gate = {
      sent: 0,
      held: 0, // requests that wait for a place in the pool
      get active() { return open.size; },
      get oldest() { return open.size ? Math.min(...open.values()) : 0; },
      /** Until the queue is no longer paused. */
      wait(signal) {
        if (!run || !(queue.paused || run.requeue) || signal?.aborted) return Promise.resolve();
        return new Promise((resolve) => {
          const go = () => { queue.waiters.delete(go); signal?.removeEventListener("abort", go); resolve(); };
          queue.waiters.add(go);
          signal?.addEventListener("abort", go, { once: true });
        }).then(() => this.wait(signal));
      },
      /** Before a request leaves. Resolves to its number, or to 0 when the run was ended meanwhile. */
      async begin(signal) {
        if (run) {
          this.held++;
          const granted = await place(run, signal);
          this.held--;
          if (granted && signal?.aborted) leave();
        }
        if (signal?.aborted) return 0;
        this.sent++;
        open.set(++id, Date.now());
        touch(task);
        changed();
        return id;
      },
      end(request) {
        if (!open.delete(request)) return;
        if (run) leave();
        touch(task);
        changed();
      }
    };
    if (run) gate.slower = slower;
    return gate;
  }

  function makeTask(fields) {
    return {
      id: crypto.randomUUID(), key: "", title: "", item: null, restart: false, exportDual: false, source: "background", range: "",
      state: "queued", phase: "", status: "", said: 0, step: "", note: "", idle: false, pageDone: 0, pageTotal: 0, redone: [], restartAt: 0, failedPages: [], failure: null,
      addedAt: Date.now(), startedAt: 0, finishedAt: 0, activity: 0, gate: null, stop: null, ...fields
    };
  }

  function failureOf(error, { title = "", page = "" } = {}) {
    const { kind, reason, hint, action, hold } = DeepRead.util.describeError(error);
    const cfg = DeepRead.prefs?.llmConfig?.() || {};
    return {
      kind, reason, hint, action, hold, note: DeepRead.Retry.note(error),
      detail: DeepRead.util.errorDetail(error, { Zotero: Zotero.version, model: cfg.model, parser: DeepRead.prefs?.parserConfig?.().provider, page, time: new Date().toISOString() })
    };
  }
  /** "5, 7-9" for [5, 7, 8, 9]. */
  const pageList = (pages) => (pages.length ? DeepRead.PageRange.format(pages.map((page) => page - 1)).replace(/,\s*/gu, ", ") : "");
  const failureText = (task) => {
    const { failure: f, failedPages: pages } = task;
    if (!f) return "";
    return (pages.length ? tr(`第 ${pageList(pages)} 页未完成：`, `Pages ${pageList(pages)} incomplete: `) : "") + f.reason + f.hint + f.note;
  };

  /** One line about what is going on right now. */
  function activityText(task) {
    const { gate } = task;
    const active = gate?.active || 0, seconds = (since) => Math.max(0, Math.round((Date.now() - since) / 1000));
    if (task.state === "queued") return queue.paused ? tr("排队中（队列已暂停）", "Waiting (queue paused)") : tr("排队中", "Waiting");
    if (task.state !== "running") return "";
    if (queue.paused && task.source === "background") {
      if (active) return tr(`正在收尾：等 ${active} 个已发出的请求返回，不再发新请求`, `Finishing ${active} request(s) already sent; no new ones`);
      if (task.phase === "parse") return tr("正在收尾：等解析服务返回，之后暂停", "Waiting for the parser, then pausing");
      return tr("已暂停，没有请求在进行", "Paused; nothing is being sent");
    }
    if (active) {
      const waited = seconds(gate.oldest);
      if (waited >= 15) {
        return tr(`正在等模型回复（${active} 个请求，最久 ${waited} 秒）`, `Waiting for the model (${active} request(s), longest ${waited} s)`) +
          (waited >= 90 ? tr("。模型较慢，可停止后调低思考强度或换模型", ". It is slow; try a lower reasoning effort or another model") : "");
      }
    } else {
      if (gate?.held) return tr(`并发数 ${room()} 已用满，前面的文献让出名额后继续`, `All ${room()} requests are in use by the papers before it`);
      const idle = seconds(task.activity);
      if (idle >= 20 && task.phase !== "parse") return tr(`已 ${idle} 秒没有新进展，满 ${TIMES.stall / 60e3} 分钟会自动结束这一篇`, `No progress for ${idle} s; ends by itself after ${TIMES.stall / 60e3} minutes`);
    }
    // Which passage of which page is of no use when several pages run side by side: say what is left.
    if (task.phase !== "translate" || (task.status && Date.now() - task.said < TIMES.said)) return task.status || tr("准备中…", "Preparing…");
    const left = task.pageTotal - task.pageDone;
    return (task.pageTotal && left > 0 ? tr(`还剩 ${left} 页`, `${left} page(s) left`) : tr("正在收尾", "Finishing")) + (active ? tr(` · ${active} 个请求进行中`, ` · ${active} request(s) under way`) : "");
  }
  /** Pages read by the parsing service, as it reports them in its status line. */
  function parseProgress(task) {
    const [, done, total] = (task.state === "running" && task.phase === "parse" && /(\d+)\s*\/\s*(\d+)/.exec(task.status)) || [];
    return Number(total) ? { done: Number(done), total: Number(total) } : null;
  }

  /** Milliseconds until the queue has ended, or 0 while there is nothing to go by. */
  function timeLeft() {
    const { pace } = queue;
    if (queue.paused || pace.length < PACE.least || Date.now() - pace[0] < PACE.span) return 0;
    const waiting = tasks.filter((task) => task.source === "background" && (task.state === "queued" || task.state === "running"));
    const known = tasks.filter((task) => task.pageTotal), usual = known.reduce((sum, task) => sum + task.pageTotal, 0) / (known.length || 1);
    const pages = waiting.reduce((sum, task) => sum + (task.pageTotal ? Math.max(0, task.pageTotal - task.pageDone) : usual), 0);
    return pages * (Date.now() - pace[0]) / (pace.length - 1);
  }

  // ---- Remembering the list ----------------------------------------------
  const FIELDS = ["id", "key", "title", "restart", "exportDual", "source", "range", "state", "note", "idle", "pageDone", "pageTotal", "redone", "restartAt", "failedPages", "failure", "addedAt", "startedAt", "finishedAt"];
  const filePath = () => (typeof PathUtils !== "undefined" && Zotero.DataDirectory?.dir ? PathUtils.join(Zotero.DataDirectory.dir, "deepread", "tasks.json") : "");

  function scheduleSave() {
    if (!saveTimer && !closed) saveTimer = setTimeout(() => { saveTimer = 0; save(); }, 300);
  }
  function save() {
    clearTimeout(saveTimer);
    saveTimer = 0;
    const path = filePath();
    if (!path) return saving;
    const list = tasks.map((task) => Object.fromEntries(FIELDS.map((field) => [field, task[field]])));
    const text = JSON.stringify({ version: 1, tasks: list });
    saving = saving.then(async () => {
      await IOUtils.makeDirectory(PathUtils.parent(path), { createAncestors: true, ignoreExisting: true });
      await IOUtils.writeUTF8(path, text, { tmpPath: path + ".tmp" });
    }).catch((e) => DeepRead.log?.("Could not save the task list", String(e)));
    return saving;
  }

  /** At startup: brings the list back and returns how many papers were not finished. Nothing starts by itself. */
  async function restore() {
    const path = filePath();
    if (!path || !(await IOUtils.exists(path))) return 0;
    let saved = null;
    try { saved = JSON.parse(await IOUtils.readUTF8(path)); } catch (e) { DeepRead.log?.("Task list unreadable", String(e)); }
    for (const row of Array.isArray(saved?.tasks) ? saved.tasks : []) {
      if (typeof row?.key !== "string" || typeof row.id !== "string" || find(row.id)) continue;
      const task = makeTask(Object.fromEntries(FIELDS.filter((field) => row[field] !== undefined).map((field) => [field, row[field]])));
      if (ACTIVE.has(task.state)) {
        // Some pages chosen in the reader are not the whole paper: do not turn them into it.
        task.state = task.range ? "stopped" : "interrupted";
        if (!task.range) task.source = "background";
      }
      tasks.push(task);
    }
    changed();
    return tasks.filter((task) => task.state === "interrupted").length;
  }

  async function itemOf(task) {
    if (task.item) return task.item;
    const [, library, key] = /^(\d+)_(.+)$/.exec(task.key) || [];
    const item = library ? await Zotero.Items.getByLibraryAndKeyAsync(Number(library), key) : null;
    return item && !item.deleted ? (task.item = item) : null;
  }

  // ---- Running -----------------------------------------------------------
  function tick() {
    clearTimeout(tickTimer);
    if (!tasks.some((task) => task.state === "running")) return;
    tickTimer = setTimeout(tick, TIMES.tick);
    for (const run of [...runs.values()]) {
      const { task } = run, busy = task.phase === "parse";
      if (task.gate.active) continue;
      // Pages already read are finished first and a parser still at work is let finish too: both are paid for.
      if (run.requeue) {
        // The queue is held for a reason that hits every paper: this one goes back to it, with the settings of then.
        if (!busy && task.phase !== "export") run.controller.abort();
        continue;
      }
      // The tab is gone. The paper is opened again.
      if (run.reader && !busy && isGone(run.reader)) run.round?.abort();
      if (queue.paused || task.gate.held || run.follows) continue;
      if (Date.now() - task.activity > (busy ? TIMES.parse : TIMES.stall)) {
        run.stalled = true;
        run.controller.abort();
      }
    }
    changed();
  }

  /**
   * Two entries can hold the same PDF. One after the other, the second finds everything translated; side by
   * side both would be paid for. So the second waits until the first has ended.
   */
  async function alone(run, reader, signal) {
    if (DeepRead.prefs?.get?.("cache.shareByFingerprint") === false) return;
    let prints = [];
    try { prints = Array.from((reader._iframeWindow?.wrappedJSObject || reader._iframeWindow).PDFViewerApplication.pdfDocument.fingerprints || []); } catch {}
    const print = String(prints[0] || "");
    if (!print) return;
    try {
      while (owners.has(print) && owners.get(print) !== run) {
        run.follows = owners.get(print);
        run.task.status = tr(`和《${run.follows.task.title}》是同一个 PDF，等它译完直接用，不重复翻译`, `Same PDF as “${run.follows.task.title}”; waiting to use its text`);
        changed();
        await limited(run.follows.ended, { signal });
      }
    } finally {
      run.follows = null;
      touch(run.task);
    }
    owners.set(print, run);
  }

  /** One go at a paper with one tab. Sets `run.lost` when that tab disappeared underneath. */
  async function translate(run) {
    const { task, controller } = run, round = new AbortController(), { signal } = round, target = activeWindow(win);
    const forward = () => round.abort();
    controller.signal.addEventListener("abort", forward, { once: true });
    if (controller.signal.aborted) round.abort();
    Object.assign(run, { round, reader: null, lost: false });
    const item = await limited(itemOf(task), { signal, ms: TIMES.init });
    const file = item && (typeof item.getFilePathAsync === "function" ? await limited(item.getFilePathAsync(), { signal, ms: TIMES.init }) : true);
    if (!file) throw Object.assign(new Error("PDF file not found"), { kind: "file", noRetry: true });
    let handle = null, work = null;
    const release = (it) => { it?.unpin?.(); if (it?.temporary) closeTemporaryReader(it.reader, target); };
    try {
      // Opening or parsing the paper is retried automatically (3 tries in total). Pages retry themselves
      // inside runBackgroundBook and are not retried again here. An error that reaches this level happened
      // before the page loop reset or translated anything, so repeating `restart` is safe, and pages that
      // are already translated are read from the cache instead of being paid for twice.
      return await DeepRead.Retry.run(async (attempt) => {
        if (attempt > 1 && (handle?.temporary || (handle && isGone(handle.reader)))) { release(handle); handle = null; }
        task.phase = "open";
        task.status = tr("正在打开 PDF（后台）…", "Opening the PDF in the background…");
        touch(task);
        changed();
        handle ||= await acquireBackgroundReader(item, target, signal);
        run.reader = handle.reader;
        const session = DeepRead.Session.forReader(handle.reader);
        if (!session) throw new Error(tr("无法初始化阅读器会话", "Could not initialize reader session"));
        await limited(session.init(), { signal, ms: TIMES.init });
        session.comparison ||= new DeepRead.ParallelReader(session);
        await alone(run, handle.reader, signal);
        const live = () => runs.get(task.id) === run && !controller.signal.aborted;
        work = session.comparison.runBackgroundBook({
          restart: task.restart, redone: new Set(task.redone), since: task.restartAt, signal, gate: task.gate,
          onPhase: (phase) => { Object.assign(task, { phase, status: "", step: "" }); touch(task); changed(); },
          onPage: (index) => {
            if (!live() || !task.restart || task.redone.includes(index)) return;
            task.redone.push(index);
            scheduleSave();
          },
          onProgress: ({ done, total, cached = false }) => {
            if (!live()) return;
            if (done !== task.pageDone) touch(task);
            if (done > task.pageDone && !cached) queue.pace = [...queue.pace, Date.now()].slice(-PACE.pages);
            Object.assign(task, { pageDone: done, pageTotal: total });
            changed();
          },
          // `step`: ordinary progress. Anything else is worth reading.
          onStatus: (text, { step = false } = {}) => {
            const quiet = step && task.phase === "translate";
            if (!live() || !text || text === (quiet ? task.step : task.status)) return;
            if (quiet) task.step = text;
            else Object.assign(task, { status: text, said: Date.now() });
            touch(task);
            changed();
          }
        });
        return await limited(work, { signal });
      }, {
        signal,
        onRetry: (next, total) => {
          if (signal.aborted) return;
          task.status = tr(`出错，正在自动重试（${next}/${total}）…`, `Failed; retrying automatically (${next}/${total})…`);
          touch(task);
          changed();
        }
      });
    } finally {
      // A stopped run answers at once, but its tab closes only after it has put its pages back in order.
      const opened = handle;
      run.lost = !!opened && isGone(opened.reader);
      run.reader = run.round = null;
      controller.signal.removeEventListener("abort", forward);
      if (signal.aborted && work) {
        const rest = limited(work.catch(() => {}), { ms: TIMES.unwind }).catch(() => {}).then(() => { release(opened); unwinding.delete(task.key); });
        unwinding.set(task.key, rest);
      } else release(opened);
    }
  }

  function finish(task, state, fields = {}) {
    Object.assign(task, { state, phase: "", status: "", finishedAt: Date.now() }, fields);
    const finished = tasks.filter((t) => !ACTIVE.has(t.state)).sort((a, b) => b.finishedAt - a.finishedAt);
    for (const old of finished.slice(KEEP_FINISHED)) tasks.splice(tasks.indexOf(old), 1);
    changed({ save: true });
    queue.wake();
  }
  /** Back to the queue: what is saved is kept, the rest is done when it goes on. */
  function putBack(task, failure = null) {
    Object.assign(task, { state: "queued", phase: "", status: "", failure });
    changed({ save: true });
  }
  const outageOf = (failure) => (["network", "server", "limit", "parser-server", "parser-limit"].includes(failure.kind) ? failure.kind : "");

  async function runTask(task) {
    const controller = new AbortController();
    const run = { task, controller, order: ++started, stalled: false, requeue: false, follows: null, reader: null, round: null, lost: false };
    run.ended = new Promise((resolve) => { run.end = resolve; });
    runs.set(task.id, run);
    task.gate = makeGate(task, run);
    Object.assign(task, { state: "running", phase: "open", status: "", step: "", note: "", idle: false, startedAt: Date.now(), finishedAt: 0, failure: null, failedPages: [] });
    touch(task);
    changed({ save: true });
    tick();
    try {
      await unwinding.get(task.key);
      let result;
      // The user changed the model or prompt halfway: go on with the new settings, finished pages stay.
      // The tab is gone, closed by hand or by Zotero: open the paper again and go on.
      for (let round = 1, idle = 0; ; round++) {
        const before = task.gate.sent;
        let problem = null;
        try { result = await translate(run); } catch (error) { problem = error; }
        if (controller.signal.aborted) throw problem || abortError();
        const lost = (run.lost || problem?.kind === "closed") && result?.status !== "done";
        if (!problem && !lost) break;
        if (!lost && !(problem?.settingsChanged && round < 5)) throw problem;
        idle = task.gate.sent > before ? 0 : idle + 1;
        if (lost && idle >= 3) throw Object.assign(new Error("The PDF tab was closed"), { kind: "closed" });
        result = null;
        task.status = lost ? tr("PDF 标签页被关闭，正在重新打开并接着翻…", "The PDF tab was closed; opening it again…") : tr("设置已更改，正在用新设置接着翻…", "Settings changed; going on with the new ones…");
        touch(task);
        changed();
        await limited(unwinding.get(task.key), { signal: controller.signal });
      }
      if (result.status === "aborted") throw abortError();
      if (result.status === "partial") {
        const failure = failureOf(result.error, { title: task.title, page: result.failedPages.join(", ") });
        if (run.requeue && outageOf(failure)) return putBack(task);
        if (result.stoppedEarly) failure.hint += tr("连续几页都失败，已提前结束这一篇。", " Several pages in a row failed, so the rest of this paper was not tried.");
        // Pages without any text are no achievement.
        finish(task, result.visited > (result.originals || 0) ? "partial" : "failed", { failure, failedPages: result.failedPages });
        return failed(task);
      }
      queue.lastCause = "";
      if (result.skipped) return finish(task, "done", { idle: true, note: tr("之前已全部译完，没有调用模型", "Already translated; the model was not called") });
      if (task.exportDual) {
        task.phase = "export";
        task.status = tr("正在导回双语 PDF 附件…", "Attaching bilingual PDF…");
        touch(task);
        changed();
        // One at a time: it draws every page in an open view.
        const turn = exporting.then(() => (controller.signal.aborted ? null : exportItemDual(task.item, win)));
        exporting = turn.catch(() => {});
        try { await limited(turn, { signal: controller.signal, ms: TIMES.parse }); }
        catch (error) {
          if (controller.signal.aborted) throw error;
          // The translation itself is complete; only the attachment is missing.
          return finish(task, "done", { note: tr("已译完，但双语 PDF 导回失败：", "Translated, but attaching the bilingual PDF failed: ") + DeepRead.util.formatError(error) });
        }
      }
      finish(task, "done");
    } catch (error) {
      if (controller.signal.aborted && !run.stalled) {
        if (task.state === "running") {
          if (run.requeue) putBack(task);
          else finish(task, "stopped");
        }
        return;
      }
      const reason = run.stalled ? Object.assign(new Error("No progress"), { kind: "stalled" }) : error;
      const failure = failureOf(reason, { title: task.title });
      if (failure.hold) {
        // Every paper would fail like this one. Keep them all and wait for the user.
        putBack(task, failure);
        hold(failure);
        return;
      }
      // The queue is held for this already.
      if (run.requeue && outageOf(failure)) return putBack(task);
      finish(task, "failed", { failure });
      failed(task);
    } finally {
      runs.delete(task.id);
      for (const [print, owner] of owners) if (owner === run) owners.delete(print);
      task.gate = null;
      run.end();
      queue.wake();
    }
  }

  function hold(failure) {
    queue.paused = true;
    queue.pace = [];
    queue.hold = failure;
    // Requests under way are still used. The others would meet the same cause.
    for (const run of runs.values()) if (run.task.state === "running") run.requeue = true;
    changed({ save: true });
    DeepRead.TaskUI?.held(failure, tasks.filter((task) => task.state === "queued" || runs.get(task.id)?.requeue).length, activeWindow(win));
  }

  function failed(task) {
    DeepRead.TaskUI?.failed(task, activeWindow(win));
    // Two papers in a row that could not reach the service: the third would not either.
    const outage = outageOf(task.failure);
    const repeated = outage && outage === queue.lastCause;
    queue.lastCause = outage;
    if (repeated && tasks.some((t) => t.state === "queued" || (t.state === "running" && t.source === "background"))) {
      queue.lastCause = "";
      hold({ ...task.failure, hint: tr("连续两篇都因为这个失败，剩下的先留着。", "Two papers in a row failed like this; the others are kept.") + task.failure.hint });
    }
  }

  const papersAtOnce = () => {
    const n = Math.round(Number(DeepRead.prefs?.get?.("tasks.parallel")));
    return n >= PARALLEL.min ? Math.min(PARALLEL.max, n) : PARALLEL.preset;
  };
  function setPapersAtOnce(n) {
    DeepRead.prefs.set("tasks.parallel", Math.max(PARALLEL.min, Math.min(PARALLEL.max, Math.round(n))));
    queue.wake(); // More start now. With fewer, those that run are finished first.
    changed();
  }
  /**
   * The next paper. One that is being translated already, here or in the reader, has to end first, and so has a
   * stopped run of it: the end of that run would be taken for the end of the new one.
   */
  const nextTask = () => tasks.find((task) => task.state === "queued" && ![...runs.values()].some((run) => run.task.key === task.key)
    && !tasks.some((other) => other.key === task.key && other.state === "running"));

  async function pump() {
    if (queue.pumping) return queue.wake();
    queue.pumping = true;
    queue.pace = [];
    queue.ended = "";
    try {
      for (;;) {
        while (!queue.paused && runs.size < papersAtOnce()) {
          const task = nextTask();
          if (!task) break;
          runTask(task).catch((e) => {
            DeepRead.log?.("Task failed unexpectedly", String(e));
            finish(task, "failed", { failure: failureOf(e) });
          });
        }
        if (!runs.size && !tasks.some((task) => task.state === "queued")) break;
        await new Promise((resolve) => { queue.wake = resolve; });
      }
    } finally {
      queue.pumping = false;
      queue.paused = false;
      queue.hold = null;
      queue.lastCause = "";
      pool.cut = 0;
      DeepRead.TaskUI?.dismissHeld();
      const run = tasks.filter((task) => queue.run.has(task.id));
      queue.ended = run.length && run.every((task) => task.state === "stopped") ? "stopped" : "done";
      changed({ save: true });
    }
  }

  // ---- What the user can do ----------------------------------------------
  function toast(text, type = "info") {
    DeepRead.Toast?.show?.(activeWindow(win)?.document, text, type);
  }

  function start(list) {
    // Counters and the card describe one run of the queue.
    if (!queue.pumping) queue.run = new Set();
    for (const task of list) queue.run.add(task.id);
    changed({ save: true });
    pump();
  }

  /** Adds papers. `restart` belongs to each paper, whatever else is in the queue. Returns how many were added. */
  function enqueue(entries, { restart = false, exportDual = false, win: from = null } = {}) {
    if (!entries?.length) return 0;
    closed = false;
    win = activeWindow(from);
    if (!DeepRead.LLM.isConfigured()) {
      const error = Object.assign(new Error(DeepRead.t("error.noLLM")), { setup: true });
      if (DeepRead.TaskUI) DeepRead.TaskUI.notice(failureOf(error), win);
      else toast(error.message, "error");
      return 0;
    }
    const added = [], known = [], upgraded = [];
    for (const entry of entries) {
      const busy = activeFor(entry.key);
      const waiting = busy.find((task) => task.state === "queued" || task.state === "interrupted");
      if (waiting && restart && !waiting.restart) {
        Object.assign(waiting, { restart: true, redone: [], restartAt: Date.now(), state: "queued" });
        upgraded.push(waiting);
        continue;
      }
      // A retranslation may follow the run in progress; everything else is already being done.
      if (waiting?.state === "interrupted") { waiting.state = "queued"; added.push(waiting); continue; }
      if (busy.length && !(restart && !busy.some((task) => task.restart))) { known.push(busy[0]); continue; }
      for (const old of tasks.filter((task) => task.key === entry.key && !ACTIVE.has(task.state))) tasks.splice(tasks.indexOf(old), 1);
      const task = makeTask({ key: entry.key, item: entry.item || null, title: entry.title, restart: !!restart, restartAt: restart ? Date.now() : 0, exportDual: !!exportDual,
        pageDone: restart ? 0 : entry.translatedPages || 0, pageTotal: entry.totalPages || 0 });
      tasks.push(task);
      added.push(task);
    }
    const wasRunning = queue.pumping;
    if (added.length || upgraded.length) start([...added, ...upgraded]);
    if (upgraded.length) toast(tr(`《${upgraded[0].title}》已在队列中，已改为重新翻译。`, `“${upgraded[0].title}” was waiting; it will be retranslated.`));
    else if (known.length && !added.length) {
      toast(known.length > 1 ? tr(`这 ${known.length} 篇都已经在翻译列表里了。`, `These ${known.length} papers are already in the list.`)
        : known[0].source === "reader" ? tr(`《${known[0].title}》正在阅读器里翻译。`, `“${known[0].title}” is being translated in the reader.`)
          : known[0].state === "running" ? tr(`《${known[0].title}》正在翻译。`, `“${known[0].title}” is being translated.`)
            : tr(`《${known[0].title}》已经在排队。`, `“${known[0].title}” is already waiting.`));
    } else if (wasRunning && added.length) {
      toast(tr(`已加入翻译列表（+${added.length} 篇）`, `Added ${added.length} paper(s)`) + (known.length ? tr(`，另有 ${known.length} 篇已在列表里`, `; ${known.length} already there`) : ""));
    }
    return added.length + upgraded.length;
  }

  function pause() {
    if (!queue.pumping || queue.paused) return;
    queue.paused = true;
    queue.pace = [];
    changed();
  }
  function release() {
    for (const go of [...queue.waiters]) go();
    admit();
    queue.wake();
  }
  function resume() {
    if (!queue.paused) return;
    queue.paused = false;
    queue.hold = null;
    DeepRead.TaskUI?.dismissHeld();
    for (const task of tasks) if (task.state === "queued") task.failure = null;
    for (const { task } of runs.values()) touch(task);
    release();
    changed();
  }

  /** Stops one paper; the others go on. */
  function stopTask(id) {
    const task = find(id);
    if (!task || !ACTIVE.has(task.state)) return;
    if (task.source === "reader") return task.stop?.();
    const running = runs.get(id)?.controller;
    finish(task, "stopped");
    running?.abort();
    if (!tasks.some((t) => t.state === "queued")) release(); // nothing left to wait for
  }
  function stop() {
    const list = tasks.filter((t) => t.source === "background" && (t.state === "queued" || t.state === "running"));
    if (list.length) queue.halted = new Set(list.map((task) => task.id));
    for (const task of list) stopTask(task.id);
    release();
  }
  /** What "stop all" ended and nobody has gone on with: one click brings it back. */
  const halted = () => tasks.filter((task) => task.state === "stopped" && queue.halted.has(task.id));
  const resumeHalted = () => retry(halted().map((task) => task.id));
  /** Before everything else that waits. */
  function promote(id) {
    const task = find(id);
    if (task?.state !== "queued") return;
    const first = tasks.findIndex((t) => t.state === "queued");
    tasks.splice(first, 0, ...tasks.splice(tasks.indexOf(task), 1));
    changed({ save: true });
  }
  const oldest = () => [...runs.values()].find((run) => run.task.state === "running")?.task || null;
  const skipCurrent = () => stopTask(oldest()?.id);

  /** Runs tasks again. A retranslation goes on where it ended instead of starting over. */
  function retry(ids) {
    const list = ids.map(find).filter((task) => task && !task.range && task.state !== "running" && task.state !== "queued" && !activeFor(task.key).some((t) => t !== task));
    for (const task of list) Object.assign(task, { state: "queued", source: "background", range: "", failure: null, failedPages: [], note: "", finishedAt: 0, addedAt: Date.now() });
    if (list.length) start(list);
    return list.length;
  }
  const retryFailed = () => retry(tasks.filter((task) => ["failed", "partial"].includes(task.state)).map((task) => task.id));
  const resumeInterrupted = () => retry(tasks.filter((task) => task.state === "interrupted").map((task) => task.id));
  function dismissInterrupted() {
    for (const task of tasks) if (task.state === "interrupted") finish(task, "stopped");
  }
  function remove(id) {
    const task = find(id);
    if (!task || ACTIVE.has(task.state)) return;
    tasks.splice(tasks.indexOf(task), 1);
    changed({ save: true });
  }
  function clearFinished(states = null) {
    for (const task of tasks.filter((t) => !ACTIVE.has(t.state) && (!states || states.includes(t.state)))) tasks.splice(tasks.indexOf(task), 1);
    changed({ save: true });
  }

  /** "Translate" on one paper: a finished one gets a choice instead of a run that does nothing. */
  async function translateOne(attachment, from = null) {
    const entry = await inspectAttachment(attachment);
    if (entry.status === "done" && !activeFor(entry.key).length && DeepRead.TaskUI) {
      const answer = await DeepRead.TaskUI.askDone(activeWindow(from), { title: entry.title, pages: entry.totalPages });
      if (answer === "open") return openAndCompare(attachment, from);
      if (answer === "again") return retranslateOne(attachment, from, { confirmed: true });
      return;
    }
    enqueue([entry], { win: from });
  }

  async function retranslateOne(attachment, from = null, { confirmed = false } = {}) {
    if (!confirmed && DeepRead.TaskUI && (await DeepRead.TaskUI.askAgain(activeWindow(from), { title: displayTitle(attachment) })) !== "again") return;
    enqueue([await inspectAttachment(attachment)], { restart: true, win: from });
  }

  /** A run started inside the reader appears in the same list. */
  function track(session, { range = "", restart = false, total = 0, stop: halt }) {
    closed = false;
    const key = itemKey(session.item);
    for (const old of tasks.filter((t) => t.key === key && !ACTIVE.has(t.state))) tasks.splice(tasks.indexOf(old), 1);
    const task = makeTask({
      key, item: session.item, title: displayTitle(session.item), source: "reader", range, restart, restartAt: restart ? Date.now() : 0, state: "running", phase: "translate",
      status: tr("正在阅读器中翻译", "Translating in the reader"), pageTotal: total, startedAt: Date.now(), activity: Date.now(), stop: halt
    });
    task.gate = makeGate(task);
    tasks.push(task);
    const unpin = session.reader ? pin(session.reader) : null;
    changed({ save: true });
    tick();
    return {
      gate: task.gate,
      phase(name) { task.phase = name; touch(task); changed(); },
      page(index) {
        task.pageDone++;
        if (restart) task.redone.push(index);
        touch(task);
        changed({ save: restart });
      },
      finish({ state, error = null, failedPages = [], idle = false }) {
        unpin?.();
        const failure = error ? failureOf(error, { page: failedPages.join(", ") }) : null;
        finish(task, state, { failure, failedPages: [...failedPages].sort((a, b) => a - b), idle, note: idle ? tr("之前已全部译完，没有调用模型", "Already translated; the model was not called") : "" });
        task.gate = null;
        if (failure) DeepRead.TaskUI?.failed(task, session.reader?._window);
      }
    };
  }

  /** One page in the reader could not be translated. */
  function pageFailed(session, index, error, again) {
    DeepRead.TaskUI?.notice(failureOf(error, { page: index + 1 }), session.reader?._window, {
      title: tr(`第 ${index + 1} 页没有译完`, `Page ${index + 1} is not finished`), retry: again
    });
  }

  async function openAndCompare(attachment, preferredWin = null) {
    const target = activeWindow(preferredWin);
    try {
      let reader = await limited(Zotero.Reader.open(attachment.id, null, { openInWindow: false }), { ms: TIMES.open });
      // Nothing is returned for a tab that Zotero has yet to load; it is selected and on its way.
      for (const start = Date.now(); !(reader ||= findOpenReader(attachment.id));) {
        if (Date.now() - start > TIMES.open) throw openTimeout();
        await new Promise((r) => setTimeout(r, 60));
      }
      await waitForReaderReady(reader);
      const session = DeepRead.Session.forReader(reader);
      if (!session) return;
      await session.init();
      session.comparison ||= new DeepRead.ParallelReader(session);
      const btn = reader._iframeWindow?.document?.querySelector(".dr-parallel-button") || null;
      if (target?.Zotero_Tabs && reader.tabID) {
        try { target.Zotero_Tabs.select(reader.tabID); } catch {}
      }
      if (!session.comparison.root) await session.comparison.open(btn);
    } catch (error) {
      DeepRead.TaskUI?.notice(failureOf(error), target, { title: tr("打不开双栏对照", "Could not open the parallel view") });
    }
  }

  async function exportItemDual(attachment, preferredWin = null) {
    const win = activeWindow(preferredWin);
    const handle = await acquireBackgroundReader(attachment, win);
    try {
      const session = DeepRead.Session.forReader(handle.reader);
      if (!session) throw new Error(tr("无法初始化阅读器会话", "Could not initialize reader session"));
      await session.init();
      session.comparison ||= new DeepRead.ParallelReader(session);
      const comparison = session.comparison;
      const wasOpen = !!comparison.root;
      if (!wasOpen) {
        const btn = handle.reader._iframeWindow?.document?.querySelector(".dr-parallel-button") || null;
        await comparison.open(btn);
      }
      const indices = Array.from({ length: comparison.count }, (_, i) => i);
      const desc = DeepRead.ParallelExport.description(comparison, indices, "parallel", false);
      const file = PathUtils.join(PathUtils.tempDir, `dr-export-${crypto.randomUUID()}.pdf`);
      try {
        const ok = await comparison.savePDF("dual-all", file, { layout: "parallel", translationFirst: false });
        if (!ok) throw new Error(tr("导出双语 PDF 未完成", "Dual PDF export incomplete"));
        const signature = JSON.stringify({ scope: "dual-all", language: comparison.page.language, cache: comparison.cacheSuffix });
        await DeepRead.ParallelExport.attach(comparison, file, desc, comparison.page.fingerprint, signature);
        DeepRead.Toast?.show?.(win?.document, tr(`已导回双语 PDF：${desc.title}`, `Attached bilingual PDF: ${desc.title}`), "info");
      } finally {
        await IOUtils.remove(file, { ignoreAbsent: true }).catch(() => {});
        if (!wasOpen) comparison.close(false);
      }
    } finally {
      handle.unpin?.();
      if (handle.temporary) closeTemporaryReader(handle.reader, win);
    }
  }

  // ---- For the views -----------------------------------------------------
  const mode = () => {
    if (queue.pumping) return queue.paused ? "paused" : "running";
    return queue.ended;
  };
  function getStatus() {
    const run = tasks.filter((task) => queue.run.has(task.id));
    const count = (...states) => run.filter((task) => states.includes(task.state)).length;
    const bad = run.filter((task) => ["failed", "partial"].includes(task.state));
    const shown = oldest();
    return {
      mode: mode(), hold: queue.hold, current: shown,
      totalCount: run.length, currentIndex: Math.max(0, shown ? run.indexOf(shown) : run.length - count("queued")),
      completed: run.filter((task) => task.state === "done" && !task.idle).length,
      skipped: run.filter((task) => task.state === "done" && task.idle).length + count("stopped"),
      stopped: count("stopped"), halted: halted().length, left: timeLeft(),
      failed: bad.length, failedMessages: bad.map(failureText),
      queued: count("queued"), running: count("running"), requests: pool.active, requestLimit: room(), slowed: !!pool.cut, pageDone: shown?.pageDone || 0, pageTotal: shown?.pageTotal || 0
    };
  }

  async function shutdown() {
    // Not a stop: what was running is offered again after the next start.
    const pending = closed ? null : save();
    closed = true;
    for (const task of tasks.filter((t) => t.source === "background" && ACTIVE.has(t.state))) task.state = "interrupted";
    for (const run of runs.values()) run.controller.abort();
    release();
    clearTimeout(tickTimer);
    clearTimeout(notifyTimer);
    notifyTimer = 0;
    tasks.length = 0;
    queue.run.clear();
    queue.halted.clear();
    queue.ended = "idle";
    DeepRead.TaskUI?.shutdown();
    await pending;
  }

  DeepRead.BatchQueue = {
    TIMES, PACE, PARALLEL, papersAtOnce, setPapersAtOnce, get running() { return runs.size; }, tasks: () => [...tasks], find, subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    activityText, parseProgress, pageList, failureText, failureOf, currentConfigLabel, displayTitle, activeWindow,
    resolveAttachments, collectCollectionItems, dedupeByFingerprint, summarizeStatuses, statusLabel, inspectAttachment, inspectAttachments,
    translateOne, retranslateOne, openAndCompare, exportItemDual, enqueue, track, pageFailed, itemOf,
    showPreflightDialog: (options) => DeepRead.TaskUI.preflight(options),
    pause, resume, stop, stopTask, skipCurrent, promote, resumeHalted, activeFor, retry, retryFailed, remove, clearFinished,
    restore, resumeInterrupted, dismissInterrupted, getStatus, shutdown
  };
})();
