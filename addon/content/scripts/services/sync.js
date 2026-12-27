/*
 * Sync of the paper cache with the user's own object storage or WebDAV folder
 * (services/cloudStorage.js). When it runs by itself is decided in autoSync.js.
 *
 * hand-fleet-read/v2/
 *   index.json             which papers are there, by PDF ID / DOI / arXiv ID / title
 *   papers/<id>.json.gz    everything saved for one paper (layouts, translations, terms)
 *   glossary.json          the personal glossary
 *   settings.json          the options of the add-on (services/settings.js)
 *
 * One file per paper keeps the number of requests low: object storage bills them and
 * several WebDAV services limit them. A file is always read, merged passage by passage
 * and only then written back.
 *
 * License: AGPL-3.0-or-later
 */
/* global DeepRead, Zotero, crypto, TextEncoder, TextDecoder */

(function () {
  const tr = (zh, en) => DeepRead.bilingual(zh, en);
  const FORMAT = 2;
  const SLOTS = /^(?:page:|parse:|range-parse:|terms:|figure-labels:|outline:|edition:)/u;

  const aborted = () => Object.assign(new Error("Aborted"), { name: "AbortError" });
  const check = (signal) => { if (signal?.aborted) throw aborted(); };

  // ---- Files ---------------------------------------------------------------
  // CompressionStream is not available in the add-on's own scope; borrow it from a window.
  function streams() {
    if (typeof CompressionStream !== "undefined") return { CompressionStream, DecompressionStream, Blob, Response };
    return Zotero.getMainWindow?.() || Zotero.getMainWindows?.()[0] || {};
  }
  async function through(bytes, win, Stream) {
    const stream = new win.Blob([bytes]).stream().pipeThrough(new Stream("gzip"));
    return new Uint8Array(await new win.Response(stream).arrayBuffer());
  }
  async function pack(value) {
    const bytes = new TextEncoder().encode(JSON.stringify(value));
    const win = streams();
    return win.CompressionStream ? through(bytes, win, win.CompressionStream) : bytes;
  }
  async function unpack(bytes, path) {
    try {
      const win = streams();
      const plain = bytes[0] === 0x1f && bytes[1] === 0x8b ? await through(bytes, win, win.DecompressionStream) : bytes;
      return JSON.parse(new TextDecoder().decode(plain));
    } catch {
      throw Object.assign(new Error(tr(`云端文件已损坏，已跳过、未改动：${path}`, `Damaged file in the cloud, left untouched: ${path}`)), { damaged: true });
    }
  }
  async function revision(value) {
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(value))));
    return Array.from(digest.slice(0, 12), (byte) => byte.toString(16).padStart(2, "0")).join("");
  }

  // ---- One paper as a document ----------------------------------------------
  const byName = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  const isPage = (slot) => slot.startsWith("page:");
  const isChoice = (slot) => slot.startsWith("edition:");

  /** Merges one slot: { at, data }. Pages merge by passage, choices of an edition by edition, everything else keeps the newer. */
  function mergeSlot(slot, a, b) {
    if (isPage(slot)) {
      // `generation` only guards readers open on one device.
      const strip = (side) => (side && !Array.isArray(side.data) ? { ...side.data, generation: undefined } : side?.data ?? null);
      const merged = DeepRead.Store.mergePagePayloads(strip(a), strip(b), (a?.at || 0) / 1000, (b?.at || 0) / 1000);
      const { value } = merged;
      const rows = DeepRead.Papers.rowsOf(value).slice().sort((x, y) => byName(x.identity, y.identity));
      return {
        slot: { at: Math.max(0, value.resetAt || 0, ...rows.map((row) => row.at || 0)), data: Array.isArray(value) ? rows : { ...value, translations: rows } },
        kept: merged.conflictsKeptManual
      };
    }
    if (!a || !b) return { slot: a || b, kept: 0 };
    if (isChoice(slot)) return { slot: { at: Math.max(a.at, b.at), data: DeepRead.Store.mergeEditionChoice(a.data, b.data) || a.data }, kept: 0 };
    if (a.at !== b.at) return { slot: a.at > b.at ? a : b, kept: 0 };
    return { slot: JSON.stringify(a.data) >= JSON.stringify(b.data) ? a : b, kept: 0 };
  }

  const emptyDocument = () => ({ format: "hand-fleet-read-paper", version: FORMAT, title: "", aliases: [], copies: {} });

  function mergeDocuments(a, b) {
    const out = emptyDocument();
    let kept = 0;
    out.title = b.title || a.title;
    out.aliases = [...new Set([...a.aliases, ...b.aliases])].sort(byName);
    for (const primary of [...new Set([...Object.keys(a.copies), ...Object.keys(b.copies)])].sort(byName)) {
      const left = a.copies[primary], right = b.copies[primary], slots = {};
      for (const slot of [...new Set([...Object.keys(left?.slots || {}), ...Object.keys(right?.slots || {})])].sort(byName)) {
        const merged = mergeSlot(slot, left?.slots[slot], right?.slots[slot]);
        slots[slot] = merged.slot;
        kept += merged.kept;
      }
      out.copies[primary] = { fingerprint: right?.fingerprint || left.fingerprint, slots };
    }
    return { document: out, kept };
  }

  async function rowsOf(id) {
    const { Papers, Store } = DeepRead;
    const copies = await Papers.copiesOf(id);
    if (!copies.length) return [];
    const { clause, params } = Papers.whereCopies(copies);
    return (await Store.db.queryAsync(
      `SELECT attachment_key, slot, fingerprint, payload, updated_at FROM comparison_cache WHERE ${clause}`, params) || [])
      .map((row) => ({ key: String(row.attachment_key), slot: String(row.slot), fingerprint: String(row.fingerprint), payload: row.payload, at: Number(row.updated_at) * 1000 || 0 }))
      .filter((row) => SLOTS.test(row.slot));
  }

  /** Cheap test whether a paper changed here since the last sync. */
  async function stampOf(id) {
    const { Papers, Store } = DeepRead;
    const copies = await Papers.copiesOf(id);
    if (!copies.length) return "";
    const { clause, params } = Papers.whereCopies(copies);
    const rows = await Store.db.queryAsync(
      `SELECT COUNT(*) AS n, COALESCE(MAX(updated_at), 0) AS latest, COALESCE(SUM(LENGTH(payload)), 0) AS size FROM comparison_cache WHERE ${clause} AND slot NOT LIKE ? AND slot NOT LIKE ? AND slot NOT LIKE ?`,
      [...params, "backup:%", "export:%", "mineru-download:%"]);
    const row = rows?.[0];
    return Number(row?.n) ? [row.n, row.latest, row.size, (await Papers.aliasesOf(id)).length].join(":") : "";
  }

  async function localDocument(id) {
    const { Papers, Store } = DeepRead;
    let document = emptyDocument();
    document.title = (await Papers.info(id)).title;
    document.aliases = await Papers.aliasesOf(id);
    const rows = await rowsOf(id);
    const full = new Set(rows.filter((row) => row.slot.startsWith("parse:")).map((row) => Papers.primaryOf(row.fingerprint) + "\0" + row.slot.slice(6)));
    for (const row of rows) {
      const primary = Papers.primaryOf(row.fingerprint);
      let data = Store._parseJSON(row.payload, row.slot);
      if (data === null) continue;
      if (/^(?:range-)?parse:/u.test(row.slot)) {
        // The text-layer stand-in can be rebuilt anywhere; a download handle is private to one device.
        if (data.fallback) continue;
        const range = /^range-parse:(.+):\d+$/u.exec(row.slot);
        if (range && full.has(primary + "\0" + range[1])) continue;
        if (!Array.isArray(data)) data = { ...data, downloadJob: undefined };
      }
      const copy = document.copies[primary] ??= { fingerprint: row.fingerprint, slots: {} };
      if (row.fingerprint < copy.fingerprint) copy.fingerprint = row.fingerprint;
      copy.slots[row.slot] = mergeSlot(row.slot, copy.slots[row.slot], { at: row.at, data }).slot;
    }
    // The same path as a merge, so equal content always gets equal bytes.
    return JSON.parse(JSON.stringify(mergeDocuments(emptyDocument(), document).document));
  }

  function readDocument(value, path) {
    if (value?.format !== "hand-fleet-read-paper" || !value.copies || typeof value.copies !== "object")
      throw Object.assign(new Error(tr(`无法识别的云端文件，已跳过、未改动：${path}`, `Unknown file in the cloud, left untouched: ${path}`)), { damaged: true });
    if (value.version > FORMAT)
      throw Object.assign(new Error(tr("云端缓存来自更新版本的插件，请先升级本机插件。", "The cloud cache was written by a newer version. Update the plugin first.")), { damaged: true });
    const document = emptyDocument();
    document.title = String(value.title || "");
    document.aliases = (Array.isArray(value.aliases) ? value.aliases : []).filter((alias) => typeof alias === "string");
    for (const [primary, copy] of Object.entries(value.copies)) {
      if (primary.length < 8 || DeepRead.Papers.primaryOf(String(copy?.fingerprint || "")) !== primary) continue;
      const slots = {};
      for (const [slot, saved] of Object.entries(copy.slots || {}))
        if (SLOTS.test(slot) && saved?.data && typeof saved.data === "object") slots[slot] = { at: Number(saved.at) || 0, data: saved.data };
      document.copies[primary] = { fingerprint: String(copy.fingerprint), slots };
    }
    return document;
  }

  /**
   * Writes what is new into the local cache, re-reading each row so that work in progress is never lost.
   * `seen`: the stamp `local` was read at. If a translation was saved since, the new stamp is empty,
   * so that the next sync uploads it.
   */
  async function apply(id, merged, local, seen) {
    const { Papers, Store } = DeepRead;
    const content = (stamp) => stamp.split(":").slice(0, 3).join(":"); // without the number of names
    let pages = 0, stamp = "";
    await Store.db.executeTransaction(async () => {
      const untouched = content(await stampOf(id)) === content(seen);
      for (const [primary, copy] of Object.entries(merged.copies)) for (const [slot, saved] of Object.entries(copy.slots)) {
        const before = local.copies[primary]?.slots[slot];
        if (before && JSON.stringify(before) === JSON.stringify(saved)) continue;
        const { clause, params } = Papers.whereCopies([primary]);
        const rows = await Store.db.queryAsync(
          `SELECT attachment_key, payload, updated_at FROM comparison_cache WHERE ${clause} AND slot=?`, [...params, slot]) || [];
        if (isPage(slot)) pages++;
        const seconds = Math.floor(saved.at / 1000) || Math.floor(Date.now() / 1000);
        if (!rows.length) {
          await Store.db.queryAsync(
            "INSERT OR REPLACE INTO comparison_cache (attachment_key, slot, fingerprint, payload, updated_at) VALUES (?, ?, ?, ?, ?)",
            [Papers.cloudKey(id), slot, copy.fingerprint, JSON.stringify(saved.data), seconds]);
          continue;
        }
        for (const row of rows) {
          const current = Number(row.updated_at) || 0;
          const data = isPage(slot)
            ? Store.mergePagePayloads(Store._parseJSON(row.payload, slot), saved.data, current, seconds).value
            : isChoice(slot) ? Store.mergeEditionChoice(Store._parseJSON(row.payload, slot), saved.data)
            : current * 1000 > saved.at ? null : saved.data;
          if (data) await Store.db.queryAsync(
            "UPDATE comparison_cache SET payload=?, updated_at=? WHERE attachment_key=? AND slot=?",
            [JSON.stringify(data), Math.max(current, seconds), String(row.attachment_key), slot]);
        }
      }
      if (untouched) stamp = await stampOf(id);
    });
    return { pages, stamp };
  }

  // ---- Index ---------------------------------------------------------------
  async function readIndex(transport, signal) {
    const file = await transport.get("index.json", signal);
    if (!file) return { papers: {}, etag: "", missing: true };
    let value = null;
    // The index only lists what is there, so a damaged one is rebuilt from the papers.
    try { value = JSON.parse(new TextDecoder().decode(file.bytes)); } catch {}
    if (value?.version > FORMAT) throw new Error(tr("云端缓存来自更新版本的插件，请先升级本机插件。", "The cloud cache was written by a newer version. Update the plugin first."));
    const papers = {};
    for (const [id, entry] of Object.entries(value?.papers || {}))
      if (/^[0-9a-f]{24}$/u.test(id) && Array.isArray(entry?.aliases) && typeof entry.rev === "string") papers[id] = entry;
    return { papers, etag: file.etag };
  }
  async function writeIndex(transport, updates, removed, signal) {
    for (let attempt = 0; attempt < 4; attempt++) {
      const index = await readIndex(transport, signal);
      const papers = { ...index.papers, ...updates };
      for (const id of removed) delete papers[id];
      const bytes = new TextEncoder().encode(JSON.stringify({ format: "hand-fleet-read-index", version: FORMAT, papers }));
      if (await transport.put("index.json", bytes, { etag: index.etag, signal })) return;
    }
    throw new Error(tr("另一台设备正在同步，请稍后再试。", "Another device is syncing. Try again shortly."));
  }

  const paperPath = (id) => `papers/${id}.json.gz`;

  /** What a sync would do. `only`: local paper ids, for syncing selected papers. */
  async function plan(index, only = null) {
    const { Papers, Store } = DeepRead;
    const rows = await Store.db.queryAsync("SELECT paper_id, title FROM paper_info");
    const jobs = [], claimed = new Set();
    for (const row of rows || []) {
      const id = String(row.paper_id);
      if (only && !only.has(id)) continue;
      const aliases = await Papers.aliasesOf(id);
      const remote = Object.keys(index.papers).filter((key) => !claimed.has(key) && (key === id || Papers.samePaper(aliases, index.papers[key].aliases))).sort();
      remote.forEach((key) => claimed.add(key));
      const stamp = await stampOf(id);
      const { state } = await Papers.info(id);
      if (!stamp && !remote.length) continue;
      const pull = remote.length > 1 || (remote.length === 1 && (index.papers[remote[0]].rev !== state.rev || remote[0] !== id || !stamp));
      const push = !!stamp && (!remote.length || state.stamp !== stamp);
      jobs.push({ id, title: String(row.title || "") || index.papers[remote[0]]?.title || aliases[0], remote, pull, push });
    }
    if (!only) for (const [key, entry] of Object.entries(index.papers))
      if (!claimed.has(key)) jobs.push({ id: "", title: entry.title || entry.aliases[0], remote: [key], pull: true, push: false });
    return jobs;
  }

  async function syncPaper(transport, index, job, signal) {
    const { Papers } = DeepRead;
    let { id } = job;
    const target = job.remote.includes(id) ? id : job.remote[0];
    if (target && target !== id) {
      const entry = index.papers[target];
      const aliases = id ? await Papers.aliasesOf(id) : entry.aliases;
      if (!aliases.length) throw new Error(tr("云端记录缺少论文标识。", "The cloud entry has no paper identity."));
      id = await Papers.link(aliases, { title: id ? "" : entry.title, preferred: target });
    }
    for (let attempt = 0; attempt < 4; attempt++) {
      check(signal);
      let stamp = await stampOf(id);
      const local = await localDocument(id);
      let merged = local, kept = 0, etag = "", remoteText = "";
      // Look even when the index has no entry: another device's index update may have been lost.
      for (const key of job.remote.length ? job.remote : [id]) {
        const file = await transport.get(paperPath(key), signal);
        if (!file) continue;
        const document = readDocument(await unpack(file.bytes, paperPath(key)), paperPath(key));
        if (key === id) { etag = file.etag; remoteText = JSON.stringify(document); }
        const result = mergeDocuments(merged, document);
        merged = JSON.parse(JSON.stringify(result.document));
        kept += result.kept;
      }
      const text = JSON.stringify(merged);
      const upload = text !== remoteText;
      if (upload && !(await transport.put(paperPath(id), await pack(merged), { etag, signal }))) continue; // changed meanwhile: read again
      let pages = 0;
      if (text !== JSON.stringify(local)) {
        await Papers.link(merged.aliases, { title: (await Papers.info(id)).title || merged.title, preferred: id });
        ({ pages, stamp } = await apply(id, merged, local, stamp));
      }
      const rev = await revision(merged);
      await Papers.setState(id, { rev, stamp });
      const slots = Object.values(merged.copies).flatMap((copy) => Object.keys(copy.slots));
      return {
        id, pages, kept, uploaded: upload, downloaded: text !== JSON.stringify(local), replaced: job.remote.filter((key) => key !== id),
        entry: { rev, title: merged.title, aliases: merged.aliases, pages: new Set(slots.filter(isPage)).size, updatedAt: new Date().toISOString() }
      };
    }
    throw new Error(tr("另一台设备正在同步这篇论文，请稍后再试。", "Another device is syncing this paper. Try again shortly."));
  }

  async function syncGlossary(transport, signal) {
    const list = (value) => (Array.isArray(value) ? value.filter((entry) => entry?.source && entry?.target) : []);
    const key = (entry) => `${entry.language || ""}\n${String(entry.source).toLowerCase()}`;
    const local = list(DeepRead.prefs.json("translation.glossary", []));
    const file = await transport.get("glossary.json", signal);
    const remote = file ? list(await unpack(file.bytes, "glossary.json")) : [];
    const here = new Set(local.map(key)), there = new Set(remote.map(key));
    const added = remote.filter((entry) => !here.has(key(entry)));
    const merged = [...local, ...added];
    if (added.length) DeepRead.prefs.set("translation.glossary", JSON.stringify(merged));
    if (local.some((entry) => !there.has(key(entry))))
      await transport.put("glossary.json", new TextEncoder().encode(JSON.stringify(merged)), { etag: file?.etag, signal });
    return added.length;
  }

  // ---- Commands ------------------------------------------------------------
  let running = null;

  /**
   * dryRun: only report. papers: local paper ids to limit the run to. settings: also the options. auto: gives way to a run started by hand.
   * onStage({ text, done, total, tone })
   */
  async function run({ dryRun = false, papers = null, settings = !papers, auto = false, transport = null, onStage = () => {}, signal } = {}) {
    if (running?.auto && !auto) await DeepRead.AutoSync.yieldRun();
    if (running) throw new Error(tr("已有一次同步正在进行。", "A sync is already running."));
    if (!DeepRead.Store.db) throw new Error(tr("本地数据库尚未就绪。", "The local database is not ready."));
    const token = running = { auto };
    try {
      transport ||= DeepRead.CloudStorage.open(undefined, { version: FORMAT });
      onStage({ text: tr("正在连接并读取云端目录…", "Connecting and reading the cloud index…") });
      const index = await readIndex(transport, signal);
      if (!papers) await DeepRead.Papers.identifyAll();
      const jobs = await plan(index, papers && new Set(papers));
      const work = jobs.filter((job) => job.pull || job.push);
      const summary = {
        cloud: Object.keys(index.papers).length, total: work.length, unchanged: jobs.length - work.length,
        toDownload: work.filter((job) => job.pull && !job.push).length,
        toUpload: work.filter((job) => job.push && !job.pull).length,
        toMerge: work.filter((job) => job.push && job.pull).length,
        papers: work.map(({ title, pull, push }) => ({ title, pull, push })),
        downloaded: 0, uploaded: 0, pages: 0, kept: 0, glossary: 0, settings: { pulled: 0, pushed: 0, note: "" }, failures: []
      };
      const syncSettings = async () => {
        if (!settings || !DeepRead.Settings) return;
        try { summary.settings = await DeepRead.Settings.sync(transport, { signal, dryRun }); }
        catch (error) {
          if (signal?.aborted || error?.name === "AbortError") throw aborted();
          if (error?.fatal) throw error;
          summary.failures.push({ title: tr("插件设置", "Settings"), error: String(error?.message || error) });
        }
      };
      if (dryRun) { await syncSettings(); return summary; }
      if (index.missing) await transport.prepare(signal);
      let updates = {}, removed = [];
      const saveIndex = async () => {
        if (!Object.keys(updates).length) return;
        await writeIndex(transport, updates, removed.filter((id) => !updates[id]), signal);
        const old = removed;
        updates = {}; removed = [];
        for (const id of old) await transport.remove(paperPath(id), signal).catch(() => {});
      };
      let changed = false;
      try {
        for (const [i, job] of work.entries()) {
          check(signal);
          onStage({ done: i, total: work.length, text: `${i + 1}/${work.length} ` + (job.push && job.pull ? tr("合并", "Merging") : job.pull ? tr("下载", "Downloading") : tr("上传", "Uploading")) + ` · ${job.title}` });
          try {
            const result = await syncPaper(transport, index, job, signal);
            updates[result.id] = result.entry;
            removed.push(...result.replaced);
            if (result.uploaded) summary.uploaded++;
            if (result.downloaded) { summary.downloaded++; changed = true; }
            summary.pages += result.pages;
            summary.kept += result.kept;
          } catch (error) {
            if (signal?.aborted || error?.name === "AbortError") throw aborted();
            // Wrong credentials, no space or no connection will not get better with the next paper.
            if (error?.fatal) throw error;
            summary.failures.push({ title: job.title, error: String(error?.message || error) });
            onStage({ tone: "error", text: `${job.title}: ${error?.message || error}` });
          }
          if (Object.keys(updates).length >= 10) await saveIndex();
        }
        await saveIndex();
        onStage({ done: work.length, total: work.length, text: tr("同步术语表…", "Syncing the glossary…") });
        summary.glossary = await syncGlossary(transport, signal);
        await syncSettings();
      } finally {
        // Open readers reload with what has arrived, also after a stop.
        if (changed) DeepRead.prefs.set("cache.revision", String(Date.now()));
      }
      if (!papers) DeepRead.prefs.set("sync.lastAt", new Date().toISOString());
      if (!auto) DeepRead.AutoSync?.recovered();
      return summary;
    } finally {
      if (running === token) running = null;
    }
  }

  function describe(summary) {
    const { pulled, pushed } = summary.settings;
    const failed = summary.failures.length;
    if (!summary.total && !summary.glossary && !pulled && !pushed && !failed) return tr("已是最新，没有需要同步的内容。", "Already up to date.");
    return tr(
      `下载 ${summary.downloaded} 篇（${summary.pages} 页译文） · 上传 ${summary.uploaded} 篇` + (summary.kept ? ` · 保留人工校译 ${summary.kept} 处` : "") +
        (summary.glossary ? ` · 术语 +${summary.glossary}` : "") + (pulled ? ` · 设置取回 ${pulled} 项` : "") + (pushed ? ` · 设置上传 ${pushed} 项` : "") + (failed ? ` · 失败 ${failed} 项` : ""),
      `Downloaded ${summary.downloaded} (${summary.pages} pages) · uploaded ${summary.uploaded}` + (summary.kept ? ` · kept ${summary.kept} reviewed` : "") +
        (summary.glossary ? ` · glossary +${summary.glossary}` : "") + (pulled ? ` · ${pulled} settings fetched` : "") + (pushed ? ` · ${pushed} settings sent` : "") + (failed ? ` · ${failed} failed` : ""));
  }

  /** Right-click: sync only these PDFs. Works before a PDF was ever opened if its item has a DOI, arXiv ID or title. */
  async function syncItems(attachments, options = {}) {
    const { Papers, Store } = DeepRead, ids = new Set();
    for (const attachment of attachments) {
      const parent = attachment.parentItemID ? await Zotero.Items.getAsync(attachment.parentItemID) : null;
      const fingerprint = String(await Store.db.valueQueryAsync(
        "SELECT fingerprint FROM comparison_cache WHERE attachment_key=? AND fingerprint<>'' ORDER BY updated_at DESC LIMIT 1", [DeepRead.util.attachmentKey(attachment)]) || "");
      const { aliases, title } = Papers.aliasesFor({ fingerprint, item: parent });
      if (aliases.length) ids.add(await Papers.link(aliases, { title }));
    }
    if (!ids.size) throw new Error(tr("这些 PDF 没有题名、DOI 或已有缓存，无法和云端对应。请先打开一次，或用设置页的「全部同步」。", "These PDFs have no title, DOI or cache to match with the cloud. Open them once, or sync everything from the settings."));
    return run({ ...options, papers: [...ids] });
  }

  DeepRead.Sync = {
    run, syncItems, describe, pack, unpack, mergeDocuments,
    configured: () => !DeepRead.CloudStorage.missing(DeepRead.CloudStorage.resolveConfig()),
    get running() { return !!running; }
  };
})();
