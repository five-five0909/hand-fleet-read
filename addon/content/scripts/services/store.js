/*
 * Local persistence: <Zotero data dir>/deepread.sqlite
 * Translations and parsed layouts live in comparison_cache and are found by the PDF's own ID and,
 * through paper_alias (services/paperCache.js), by the paper it belongs to. Deep-read results have
 * one row per PDF attachment (keyed by "<libraryID>_<itemKey>"). Parse artifacts (MinerU output) live under
 * <Zotero data dir>/deepread/mineru/<attachmentKey>/.
 *
 * License: AGPL-3.0-or-later
 */
/* global DeepRead, Zotero, PathUtils, IOUtils, crypto */

DeepRead.Store = {
  SCHEMA_VERSION: 3,
  db: null,

  JSON_FIELDS: ["hierarchical_data", "article_summary", "block_mapping", "sections", "user_state", "content_list", "explanations", "figure_guides", "questions"],
  TEXT_FIELDS: ["result_dir", "language", "markdown"],

  async init() {
    this.db = new Zotero.DBConnection("deepread");
    // Close cleanly on app quit: Zotero treats a leftover -wal file as an unclean shutdown and
    // runs a blocking integrity check (with a progress popup) on the next start.
    if (!this._shutdownListenerAdded) {
      this._shutdownListenerAdded = true;
      Zotero.addShutdownListener(() => this.close());
    }
    await this.db.queryAsync(`CREATE TABLE IF NOT EXISTS version (
      schema TEXT PRIMARY KEY,
      version INT NOT NULL
    )`);
    await this.db.queryAsync(`CREATE TABLE IF NOT EXISTS papers (
      attachment_key TEXT PRIMARY KEY,
      item_id INTEGER,
      result_dir TEXT,
      language TEXT,
      content_list TEXT,
      hierarchical_data TEXT,
      article_summary TEXT,
      block_mapping TEXT,
      sections TEXT,
      markdown TEXT,
      user_state TEXT,
      explanations TEXT,
      figure_guides TEXT,
      questions TEXT,
      created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now')),
      updated_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now'))
    )`);
    // Migrate databases created before these columns existed.
    for (const column of ["explanations", "figure_guides", "questions"]) {
      const has = await this.db.valueQueryAsync(`SELECT COUNT(*) FROM pragma_table_info('papers') WHERE name = '${column}'`);
      if (!Number(has)) await this.db.queryAsync(`ALTER TABLE papers ADD COLUMN ${column} TEXT`);
    }
    await this.db.queryAsync(`CREATE TABLE IF NOT EXISTS chats (
      attachment_key TEXT PRIMARY KEY,
      messages TEXT,
      updated_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now'))
    )`);
    await this.db.queryAsync(`CREATE TABLE IF NOT EXISTS comparison_cache (
      attachment_key TEXT NOT NULL,
      slot TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      payload TEXT NOT NULL,
      updated_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now')),
      PRIMARY KEY (attachment_key, slot)
    )`);
    const hasCacheUpdatedAt = await this.db.valueQueryAsync(
      "SELECT COUNT(*) FROM pragma_table_info('comparison_cache') WHERE name = 'updated_at'"
    );
    if (!Number(hasCacheUpdatedAt)) {
      await this.db.queryAsync("ALTER TABLE comparison_cache ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0");
    }
    await this.db.queryAsync(
      "CREATE INDEX IF NOT EXISTS idx_comparison_cache_fp_slot ON comparison_cache (fingerprint, slot)"
    );
    // Every name a paper is known by (PDF ID, DOI, arXiv ID, title), and its cloud sync state.
    await this.db.queryAsync(`CREATE TABLE IF NOT EXISTS paper_alias (
      alias TEXT PRIMARY KEY,
      paper_id TEXT NOT NULL
    )`);
    await this.db.queryAsync("CREATE INDEX IF NOT EXISTS idx_paper_alias_id ON paper_alias (paper_id)");
    await this.db.queryAsync(`CREATE TABLE IF NOT EXISTS paper_info (
      paper_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      state TEXT NOT NULL DEFAULT '{}'
    )`);
    await this.db.queryAsync(
      "INSERT OR REPLACE INTO version (schema, version) VALUES ('deepread', ?)",
      [this.SCHEMA_VERSION]
    );
  },

  async close() {
    if (this.db) {
      try {
        await this.db.closeDatabase();
      }
      catch (e) {
        DeepRead.log("store close failed", String(e));
      }
      this.db = null;
    }
  },

  resultRoot() {
    return PathUtils.join(Zotero.DataDirectory.dir, "deepread", "mineru");
  },

  async resultDirFor(attachmentKey) {
    const dir = PathUtils.join(this.resultRoot(), attachmentKey);
    await IOUtils.makeDirectory(dir, { createAncestors: true, ignoreExisting: true });
    return dir;
  },

  _decodeRow(row) {
    if (!row) return null;
    const out = { attachment_key: row.attachment_key, item_id: row.item_id, updated_at: row.updated_at };
    for (const field of this.TEXT_FIELDS) {
      out[field] = row[field] ?? null;
    }
    for (const field of this.JSON_FIELDS) {
      const raw = row[field];
      if (raw === null || raw === undefined || raw === "") {
        out[field] = null;
        continue;
      }
      try {
        out[field] = JSON.parse(raw);
      }
      catch (e) {
        DeepRead.log(`corrupt JSON in papers.${field} for ${row.attachment_key}`);
        out[field] = null;
      }
    }
    return out;
  },

  async getPaper(attachmentKey) {
    const fields = ["attachment_key", "item_id", "updated_at", ...this.TEXT_FIELDS, ...this.JSON_FIELDS];
    const rows = await this.db.queryAsync(`SELECT ${fields.join(", ")} FROM papers WHERE attachment_key = ?`, [attachmentKey]);
    return rows && rows.length ? this._decodeRow(rows[0]) : null;
  },

  /** Upsert only the given fields. JSON fields are serialized here. */
  async savePaper(attachmentKey, itemID, fields) {
    const columns = [];
    const values = [];
    for (const [key, value] of Object.entries(fields)) {
      if (this.JSON_FIELDS.includes(key)) {
        columns.push(key);
        values.push(value === null || value === undefined ? null : JSON.stringify(value));
      }
      else if (this.TEXT_FIELDS.includes(key)) {
        columns.push(key);
        values.push(value ?? null);
      }
      else {
        throw new Error(`DeepRead.Store: unknown field ${key}`);
      }
    }
    await this.db.executeTransaction(async () => {
      await this.db.queryAsync(
        "INSERT OR IGNORE INTO papers (attachment_key, item_id) VALUES (?, ?)",
        [attachmentKey, itemID]
      );
      if (columns.length) {
        const assignments = columns.map((c) => `${c} = ?`).join(", ");
        await this.db.queryAsync(
          `UPDATE papers SET ${assignments}, item_id = ?, updated_at = strftime('%s', 'now') WHERE attachment_key = ?`,
          [...values, itemID, attachmentKey]
        );
      }
    });
  },

  async deletePaper(attachmentKey) {
    await this.deleteComparisonData(attachmentKey);
    await this.db.queryAsync("DELETE FROM papers WHERE attachment_key = ?", [attachmentKey]);
    await this.db.queryAsync("DELETE FROM chats WHERE attachment_key = ?", [attachmentKey]);
    const dir = PathUtils.join(this.resultRoot(), attachmentKey);
    try {
      await IOUtils.remove(dir, { recursive: true, ignoreAbsent: true });
    }
    catch (e) {
      DeepRead.log("failed to remove result dir", dir, String(e));
    }
  },

  async hasComparisonData(key) {
    return !!(await this.db.valueQueryAsync("SELECT 1 FROM comparison_cache WHERE attachment_key=? AND slot NOT LIKE ? LIMIT 1", [key, "edition:%"]));
  },

  /** Saved pages of one attachment that hold joined sentences: Map(page index → payload). */
  async joinedPages(key, fingerprint, ending) {
    const primary = this._primaryFingerprint(fingerprint), pages = new Map();
    const rows = await this.db.queryAsync(
      "SELECT slot, fingerprint, payload FROM comparison_cache WHERE attachment_key=? AND slot >= 'page:' AND slot < 'page;' AND instr(payload, '\"bridge\"') > 0", [key]);
    for (const row of rows || []) {
      const [, index, rest] = /^page:(\d+):(.+)$/u.exec(String(row.slot)) || [];
      const stored = String(row.fingerprint);
      if (rest !== ending || !(stored === fingerprint || (primary && this._primaryFingerprint(stored) === primary))) continue;
      const data = this._parseJSON(row.payload, row.slot);
      if (data) pages.set(Number(index), data);
    }
    return pages;
  },

  async deleteComparisonData(key) {
    await this.db.queryAsync("DELETE FROM comparison_cache WHERE attachment_key=?", [key]);
  },

  _primaryFingerprint(fingerprint) {
    if (typeof fingerprint !== "string" || !fingerprint.includes("/")) return "";
    const primary = fingerprint.split("/")[0];
    return primary.length >= 8 ? primary : "";
  },

  _parseJSON(raw, label = "") {
    if (!raw) return null;
    try {
      return JSON.parse(raw);
    } catch (e) {
      DeepRead.log?.(`corrupt JSON in comparison_cache (${label})`, String(e));
      return null;
    }
  },

  async comparisonData(key, fingerprint, slot, options) {
    return (await this.comparisonRow(key, fingerprint, slot, options))?.data ?? null;
  },

  /** The saved slot and when it was written (ms). */
  async comparisonRow(key, fingerprint, slot, { shared = true } = {}) {
    if (!fingerprint) return null;
    const primary = this._primaryFingerprint(fingerprint);
    const first = async (sql, params) => (await this.db.queryAsync(sql, params))?.[0];
    let row = await first(
      "SELECT payload, updated_at FROM comparison_cache WHERE attachment_key=? AND fingerprint=? AND slot=?",
      [key, fingerprint, slot]
    );
    // PDF.js fingerprints are "<origID>/<modID>". Saving annotations updates modID
    // while origID stays stable; fall back to the primary ID on the same attachment.
    if (!row && primary) {
      row = await first(
        "SELECT payload, updated_at FROM comparison_cache WHERE attachment_key=? AND slot=? AND (fingerprint=? OR fingerprint LIKE ?) ORDER BY updated_at DESC LIMIT 1",
        [key, slot, primary, primary + "/%"]
      );
    }
    if (!row && shared && DeepRead.prefs?.get?.("cache.shareByFingerprint") !== false &&
        !slot.startsWith("backup:") && !slot.startsWith("mineru-download:")) {
      row = await first(
        "SELECT payload, updated_at FROM comparison_cache WHERE fingerprint=? AND slot=? AND attachment_key<>? ORDER BY updated_at DESC LIMIT 1",
        [fingerprint, slot, key]
      );
      // Papers cut out of one proceedings PDF share origID. Translations are matched
      // passage by passage, but a layout must be checked against the page first
      // (DeepRead.Papers.layoutFor).
      if (!row && primary && !slot.startsWith("parse:")) {
        row = await first(
          "SELECT payload, updated_at FROM comparison_cache WHERE slot=? AND attachment_key<>? AND (fingerprint=? OR fingerprint LIKE ?) ORDER BY updated_at DESC LIMIT 1",
          [slot, key, primary, primary + "/%"]
        );
      }
    }
    const data = row ? this._parseJSON(row.payload, slot) : null;
    return data === null ? null : { data, at: Number(row.updated_at) * 1000 || 0 };
  },

  async hasComparisonBackup(key, fingerprint, slot) {
    if (!fingerprint || !this.db) return false;
    const backupSlot = "backup:" + slot;
    let found = await this.db.valueQueryAsync(
      "SELECT 1 FROM comparison_cache WHERE attachment_key=? AND fingerprint=? AND slot=? LIMIT 1",
      [key, fingerprint, backupSlot]
    );
    const primary = !found ? this._primaryFingerprint(fingerprint) : "";
    if (primary) {
      found = await this.db.valueQueryAsync(
        "SELECT 1 FROM comparison_cache WHERE attachment_key=? AND slot=? AND (fingerprint=? OR fingerprint LIKE ?) LIMIT 1",
        [key, backupSlot, primary, primary + "/%"]
      );
    }
    return !!found;
  },

  /**
   * Remembers for each page whether every passage on it is translated: { index: number of passages }, or false.
   * Rows alone cannot tell: one translated passage makes a row, and a page of pictures never has one.
   */
  async markPages(key, fingerprint, language, suffix, count, changes) {
    if (!this.db || !fingerprint) return;
    const slot = `status:${language}${suffix}`;
    await this._marks(async () => {
      const mark = await this.comparisonData(key, fingerprint, slot);
      const pages = { ...mark?.pages, ...changes };
      const lists = mark && !mark.lists ? 0 : 1;
      await this.db.queryAsync(
        "INSERT OR REPLACE INTO comparison_cache (attachment_key, fingerprint, slot, payload, updated_at) VALUES (?, ?, ?, ?, strftime('%s', 'now'))",
        [key, fingerprint, slot, JSON.stringify({ count, pages, lists })]
      );
    });
  },

  /** Pages finish side by side; one write at a time keeps every change. */
  _marks(write) {
    const turn = (this._marking || Promise.resolve()).then(write);
    this._marking = turn.catch(() => {});
    return turn;
  },

  /**
   * Up to 1.0.7 a contents page or an index was translated as one running paragraph. Such a page is marked
   * as not finished, once per paper, so that translating the paper again redoes it and nothing else.
   */
  async _recheckLists(key, fingerprint, language, suffix, mark) {
    if (mark.lists) return mark;
    const slot = `status:${language}${suffix}`;
    return this._marks(async () => {
      const latest = (await this.comparisonData(key, fingerprint, slot)) || mark;
      if (latest.lists) return latest;
      const pages = { ...latest.pages };
      for (const [index, units] of Object.entries(pages)) {
        if (!units) continue;
        const saved = await this.comparisonData(key, fingerprint, `page:${index}:${language}${suffix}`);
        const rows = Array.isArray(saved) ? saved : saved?.translations;
        if (Array.isArray(rows) && rows.some((row) => this.isFlattenedList(row?.identity))) pages[index] = false;
      }
      const next = { ...latest, pages, lists: 1 };
      await this.db.queryAsync(
        "INSERT OR REPLACE INTO comparison_cache (attachment_key, fingerprint, slot, payload, updated_at) VALUES (?, ?, ?, ?, strftime('%s', 'now'))",
        [key, fingerprint, slot, JSON.stringify(next)]
      );
      return next;
    });
  },

  isFlattenedList(identity) {
    let source;
    try { source = JSON.parse(identity)[0]; } catch { return false; }
    if (typeof source !== "string" || source.length < 80) return false;
    const contents = source.match(/\p{L}[\p{L})?.,:’”"]*(?:\s*[.·…]{2,})?\s+(?:\d{1,3}|[ivxl]{1,6})(?=\s+(?:\p{Lu}|\d+\.\d))/gu)?.length || 0;
    const index = source.match(/,\s*\d{1,3}(?:[–-]\d{1,3})?(?=\s+\p{L}{2})/gu)?.length || 0;
    return contents >= 5 || index >= 6;
  },

  async latestFingerprint(key) {
    return String((await this.db.valueQueryAsync(
      "SELECT fingerprint FROM comparison_cache WHERE attachment_key=? AND fingerprint<>'' ORDER BY updated_at DESC LIMIT 1",
      [key]
    )) || "");
  },

  /** SQL for the rows of this PDF, or of the attachment only if copies do not share. */
  _rowsOfPDF(key, fp) {
    const primary = this._primaryFingerprint(fp);
    if (!fp || DeepRead.prefs?.get?.("cache.shareByFingerprint") === false) return { where: "attachment_key=?", params: [key] };
    return primary ? { where: "(fingerprint=? OR fingerprint=? OR fingerprint LIKE ?)", params: [fp, primary, primary + "/%"] } : { where: "fingerprint=?", params: [fp] };
  },

  /** Indices of the pages that have a row in this edition. */
  async _savedPages(key, fp, ending) {
    const { where, params } = this._rowsOfPDF(key, fp);
    const rows = await this.db.queryAsync(`SELECT DISTINCT slot FROM comparison_cache WHERE ${where} AND slot LIKE ?`, [...params, "page:%:" + ending]);
    const pages = new Set();
    for (const row of rows || []) {
      const [, index, rest] = /^page:(\d+):(.+)$/u.exec(String(row.slot)) || [];
      if (rest === ending) pages.add(Number(index));
    }
    return pages;
  },

  /** What markPages recorded for this edition, or null. */
  async _checkedPages(key, fp, language, suffix) {
    const mark = fp ? await this.comparisonData(key, fp, `status:${language}${suffix}`) : null;
    if (!(Number(mark?.count) > 0)) return null;
    try { return await this._recheckLists(key, fp, language, suffix, mark); }
    catch (error) { DeepRead.log?.("Could not recheck contents pages", String(error)); return mark; }
  },

  /**
   * `complete`: every page is known to be fully translated. `checked`: that was looked at page by page
   * (papers translated by older versions were not). `bases`: editions shown where this one has nothing.
   */
  async comparisonProgress(key, language, suffix = "", { bases = [] } = {}) {
    if (!this.db || !key) return { fingerprint: "", translatedPages: 0, totalPages: 0, pageIndices: [], checked: false, complete: false };
    const fp = await this.latestFingerprint(key);
    const editions = [];
    for (const ending of [suffix, ...bases]) editions.push({ pages: await this._savedPages(key, fp, language + ending), mark: await this._checkedPages(key, fp, language, ending) });
    const count = Math.max(0, ...editions.map(({ mark }) => Number(mark?.count) || 0));
    if (count) {
      const pageIndices = [];
      let checked = 0, complete = 0;
      for (let index = 0; index < count; index++) {
        let known = false, present = false, whole = false;
        for (const { pages, mark } of editions) {
          const units = mark?.pages?.[index];
          if (units !== undefined) known = true;
          if (units === false || (units !== 0 && !pages.has(index))) continue;
          present = true;
          if (units !== undefined) whole = true;
        }
        if (known) checked++;
        if (present) pageIndices.push(index);
        if (whole) complete++;
      }
      return { fingerprint: fp, translatedPages: pageIndices.length, totalPages: count, pageIndices, checked: checked === count, complete: complete === count };
    }
    const pageSet = new Set(editions.flatMap(({ pages }) => [...pages]));
    let totalPages = 0;
    if (fp) {
      const { where, params } = this._rowsOfPDF(key, fp);
      const parseRows = await this.db.queryAsync(
        `SELECT slot, payload FROM comparison_cache WHERE ${where} AND (slot LIKE ? OR slot LIKE ?)`,
        [...params, "parse:%", "range-parse:%"]
      );
      let maxIdx = -1;
      for (const row of parseRows || []) {
        const slot = String(row.slot || "");
        if (slot.startsWith("range-parse:")) {
          const m = /:(\d+)$/.exec(slot);
          if (m) maxIdx = Math.max(maxIdx, Number(m[1]));
        } else if (slot.startsWith("parse:")) {
          const data = this._parseJSON(row.payload, slot);
          const items = Array.isArray(data) ? data : data?.items;
          if (Array.isArray(items)) {
            for (const it of items) if (Number.isInteger(it?.page_idx)) maxIdx = Math.max(maxIdx, it.page_idx);
          }
        }
      }
      if (maxIdx >= 0) totalPages = maxIdx + 1;
    }
    const pageIndices = [...pageSet].sort((a, b) => a - b);
    return { fingerprint: fp, translatedPages: pageIndices.length, totalPages, pageIndices, checked: false, complete: false };
  },

  async saveComparisonData(key, fingerprint, slot, data) {
    if (!fingerprint) return;
    if (data === null || data === undefined) {
      await this.db.queryAsync(
        "DELETE FROM comparison_cache WHERE attachment_key=? AND slot=?",
        [key, slot]
      );
      return;
    }
    await this.db.queryAsync(
      "INSERT OR REPLACE INTO comparison_cache (attachment_key, fingerprint, slot, payload, updated_at) VALUES (?, ?, ?, ?, strftime('%s', 'now'))",
      [key, fingerprint, slot, JSON.stringify(data)]
    );
    DeepRead.AutoSync?.changed(fingerprint, slot);
  },

  async deleteRangeParses(key, fingerprint, provider) {
    if (!this.db || !fingerprint || !provider) return;
    await this.db.queryAsync(
      "DELETE FROM comparison_cache WHERE attachment_key=? AND fingerprint=? AND slot LIKE ?",
      [key, fingerprint, `range-parse:${provider}:%`]
    );
  },

  async cacheStats() {
    const empty = {
      papers: 0, translatedPages: 0, parseEntries: 0, backups: 0, bytes: 0, totalRows: 0,
      byKind: { pages: 0, parses: 0, rangeParses: 0, backups: 0, terms: 0, figures: 0, other: 0 }
    };
    if (!this.db) return empty;
    // Zotero's queryAsync only returns rows when "SELECT" is followed by a space (not a newline), so keep the first column on that line.
    const rows = await this.db.queryAsync(`SELECT COUNT(DISTINCT COALESCE(NULLIF(fingerprint, ''), attachment_key)) AS papers,
        COUNT(*) AS totalRows,
        SUM(CASE WHEN slot LIKE ? THEN 1 ELSE 0 END) AS translatedPages,
        SUM(CASE WHEN slot LIKE ? THEN 1 ELSE 0 END) AS fullParses,
        SUM(CASE WHEN slot LIKE ? THEN 1 ELSE 0 END) AS rangeParses,
        SUM(CASE WHEN slot LIKE ? THEN 1 ELSE 0 END) AS backups,
        SUM(CASE WHEN slot LIKE ? THEN 1 ELSE 0 END) AS terms,
        SUM(CASE WHEN slot LIKE ? THEN 1 ELSE 0 END) AS figures,
        COALESCE(SUM(LENGTH(CAST(payload AS BLOB))), 0) AS bytes
      FROM comparison_cache
    `, ["page:%", "parse:%", "range-parse:%", "backup:%", "terms:%", "figure-labels:%"]);
    const r = (rows && rows[0]) || {};
    const totalRows = Number(r.totalRows) || 0;
    const pages = Number(r.translatedPages) || 0;
    const parses = Number(r.fullParses) || 0;
    const rangeParses = Number(r.rangeParses) || 0;
    const backups = Number(r.backups) || 0;
    const terms = Number(r.terms) || 0;
    const figures = Number(r.figures) || 0;
    const other = Math.max(0, totalRows - pages - parses - rangeParses - backups - terms - figures);
    return {
      papers: Number(r.papers) || 0,
      translatedPages: pages,
      parseEntries: parses + rangeParses,
      backups,
      bytes: Number(r.bytes) || 0,
      totalRows,
      byKind: { pages, parses, rangeParses, backups, terms, figures, other },
    };
  },

  async _resolveAttachmentMeta(attachmentKey) {
    if (String(attachmentKey || "").startsWith("paper:")) {
      const { title } = await DeepRead.Papers.info(String(attachmentKey).slice(6));
      return { title: title || attachmentKey, deleted: false, cloud: true };
    }
    const m = /^(\d+)_([A-Za-z0-9]+)$/.exec(String(attachmentKey || ""));
    if (!m) return { title: attachmentKey, deleted: false };
    try {
      if (typeof Zotero !== "undefined" && Zotero.Items?.getByLibraryAndKeyAsync) {
        const item = await Zotero.Items.getByLibraryAndKeyAsync(Number(m[1]), m[2]);
        if (!item || item.deleted) return { title: attachmentKey, deleted: true };
        let title = "";
        if (item.parentItemID) {
          const parent = Zotero.Items.get?.(item.parentItemID);
          if (parent?.getField) title = String(parent.getField("title") || "").trim();
        }
        if (!title) title = String(item.attachmentFilename || item.getField?.("title") || attachmentKey).replace(/\.pdf$/iu, "");
        return { title, deleted: false };
      }
    } catch {}
    return { title: attachmentKey, deleted: false };
  },

  async listCachedPapers() {
    if (!this.db) return [];
    const rows = await this.db.queryAsync(
      "SELECT attachment_key, slot, fingerprint, payload, LENGTH(CAST(payload AS BLOB)) AS byteLen, updated_at FROM comparison_cache ORDER BY updated_at DESC"
    );
    const map = new Map();
    for (const row of rows || []) {
      const k = String(row.attachment_key || "");
      let entry = map.get(k);
      if (!entry) {
        entry = {
          attachmentKey: k,
          fingerprint: "",
          primaryFingerprint: "",
          title: k,
          deleted: false,
          pages: 0,
          parseCount: 0,
          rangeParseCount: 0,
          backupCount: 0,
          figureCount: 0,
          manualCount: 0,
          retainedCount: 0,
          bytes: 0,
          updatedAt: 0,
        };
        map.set(k, entry);
      }
      const fp = String(row.fingerprint || "");
      if (fp && !entry.fingerprint) {
        entry.fingerprint = fp;
        entry.primaryFingerprint = this._primaryFingerprint(fp) || fp;
      }
      entry.bytes += Number(row.byteLen) || 0;
      entry.updatedAt = Math.max(entry.updatedAt, Number(row.updated_at) || 0);
      const slot = String(row.slot || "");
      if (slot.startsWith("page:")) {
        entry.pages++;
        const data = this._parseJSON(row.payload, slot);
        const list = Array.isArray(data) ? data : (Array.isArray(data?.translations) ? data.translations : []);
        for (const rec of list) {
          if (rec?.manual) entry.manualCount++;
          if (rec?.retainedOriginal) entry.retainedCount++;
        }
      } else if (slot.startsWith("parse:")) entry.parseCount++;
      else if (slot.startsWith("range-parse:")) entry.rangeParseCount++;
      else if (slot.startsWith("backup:")) entry.backupCount++;
      else if (slot.startsWith("figure-labels:")) entry.figureCount++;
    }
    const list = [...map.values()];
    for (const entry of list) {
      const meta = await this._resolveAttachmentMeta(entry.attachmentKey);
      entry.title = meta.title;
      entry.deleted = meta.deleted;
      entry.cloud = !!meta.cloud;
    }
    return list.sort((a, b) => b.updatedAt - a.updatedAt);
  },

  async deletePaperCache(attachmentKey, { keepParse = false } = {}) {
    if (!this.db || !attachmentKey) return { removedRows: 0 };
    const where = keepParse
      ? "attachment_key=? AND (slot LIKE ? OR slot LIKE ? OR slot LIKE ? OR slot LIKE ? OR slot LIKE ? OR slot LIKE ?)"
      : "attachment_key=?";
    const params = keepParse
      ? [attachmentKey, "page:%", "backup:%", "terms:%", "status:%", "outline:%", "edition:%"]
      : [attachmentKey];
    const removedRows = Number(await this.db.valueQueryAsync(`SELECT COUNT(*) FROM comparison_cache WHERE ${where}`, params)) || 0;
    await this.db.queryAsync(`DELETE FROM comparison_cache WHERE ${where}`, params);
    if (!keepParse) {
      await this.db.queryAsync("DELETE FROM papers WHERE attachment_key=?", [attachmentKey]);
      await this.db.queryAsync("DELETE FROM chats WHERE attachment_key=?", [attachmentKey]);
    }
    if (removedRows > 0) DeepRead.prefs?.set?.("cache.revision", String(Date.now()));
    return { removedRows };
  },

  /**
   * Merge two saved versions of one page passage by passage (see DeepRead.Papers.prefer:
   * a reviewed passage beats a machine one, otherwise the newer wins). A retranslation
   * discards every machine translation saved before it, so an old copy cannot bring old text back.
   * What was corrected by hand stays until the correction itself is taken back (`undone`). The machine
   * translation goes along with it (`under`), so that the result does not depend on which devices met first.
   */
  mergePagePayloads(localData, remoteData, localUpdatedAt = 0, remoteUpdatedAt = 0) {
    const { prefer, rowsOf } = DeepRead.Papers;
    const resetAt = Math.max(Number(localData?.resetAt) || 0, Number(remoteData?.resetAt) || 0);
    const read = (data, updatedAt) => new Map(rowsOf(data).filter((row) => row?.identity)
      .map((row) => [row.identity, { ...row, at: row.at || (Number(updatedAt) || 0) * 1000 }]));
    const local = read(localData, localUpdatedAt), remote = read(remoteData, remoteUpdatedAt);
    const undone = this._undoneAt({ undone: localData?.undone, translations: [...local.values()] }, { undone: remoteData?.undone, translations: [...remote.values()] });
    // Decided for each row first: one that no longer counts must not take the other one with it.
    const manualOf = (row) => (row?.manual && row.at >= (undone.get(row.identity) || 0) ? row : undefined);
    const machineOf = (row) => {
      const machine = row?.manual ? row.under && { identity: row.identity, ...row.under } : row;
      return machine?.at >= resetAt ? machine : undefined;
    };
    const merged = new Map();
    let conflictsKeptManual = 0;
    for (const id of new Set([...local.keys(), ...remote.keys()])) {
      const l = local.get(id), r = remote.get(id);
      const manual = prefer(manualOf(l), manualOf(r)), machine = prefer(machineOf(l), machineOf(r));
      if (l && r && manual === l && !r.manual && l.text !== r.text) conflictsKeptManual++;
      if (manual) {
        const { under, ...row } = manual, { identity, ...text } = machine || {};
        merged.set(id, identity ? { ...row, under: text } : row);
      } else if (machine) merged.set(id, machine);
    }
    const taken = this._undoneLeft(undone, merged.values());
    const differs = (map, data) => (Number(data?.resetAt) || 0) !== resetAt || JSON.stringify(data?.undone) !== JSON.stringify(taken) || map.size !== merged.size ||
      [...merged].some(([id, row]) => !map.has(id) || (map.get(id) !== row && JSON.stringify(map.get(id)) !== JSON.stringify(row)));
    const translations = [...merged.values()];
    // An open reader keeps working on its own generation of the page.
    const generation = localData ? localData.generation : remoteData?.generation;
    const layout = (Number(remoteData?.resetAt) || 0) > (Number(localData?.resetAt) || 0) ? remoteData.layout : localData?.layout || remoteData?.layout;
    return {
      value: this._pagePayload({ generation, resetAt, layout, undone: taken }, translations),
      changed: differs(local, localData),
      remoteChanged: differs(remote, remoteData),
      conflictsKeptManual,
    };
  },

  /**
   * Which edition the user chose (services/editions.js): the later choice counts. What each edition stands
   * on is kept from both. The same answer on every device.
   */
  mergeEditionChoice(a, b) {
    if (!a?.at || !b?.at) return a?.at ? a : b?.at ? b : null;
    const later = (x, y) => ((x.at || 0) !== (y.at || 0) ? (x.at || 0) > (y.at || 0) : JSON.stringify(x) >= JSON.stringify(y)) ? x : y;
    const bases = {};
    for (const suffix of [...new Set([...Object.keys(a.bases || {}), ...Object.keys(b.bases || {})])].sort()) {
      const x = a.bases?.[suffix], y = b.bases?.[suffix];
      bases[suffix] = x && y ? later(x, y) : x || y;
    }
    const { current, at } = later({ current: a.current, at: a.at }, { current: b.current, at: b.at });
    return { current, at, bases };
  },

  _pagePayload({ generation, resetAt, layout, undone } = {}, translations) {
    if (!generation && !resetAt && !layout && !undone) return translations;
    return { ...(generation ? { generation } : {}), ...(resetAt ? { resetAt } : {}), ...(layout ? { layout } : {}), ...(undone ? { undone } : {}), translations };
  },

  /** When corrections on a page were taken back: Map(identity → ms). Any older correction of that passage no longer counts. */
  _undoneAt(...pages) {
    const times = new Map(), note = (id, at) => { if (at > (times.get(id) || 0)) times.set(id, at); };
    for (const page of pages) {
      for (const [id, at] of Object.entries(page?.undone || {})) note(id, Number(at) || 0);
      for (const row of DeepRead.Papers.rowsOf(page)) if (row?.undone) note(row.identity, row.at || 0);
    }
    return times;
  },

  /** The part of it that has to be saved with the page, because the passage was translated anew since. */
  _undoneLeft(times, rows) {
    const said = new Set([...rows].filter((row) => row.undone && row.at >= times.get(row.identity)).map((row) => row.identity));
    const left = [...times].filter(([id]) => !said.has(id)).sort(([a], [b]) => (a < b ? -1 : 1));
    return left.length ? Object.fromEntries(left) : undefined;
  },

  async pruneOrphanCache() {
    if (!this.db) return { removedPapers: 0, removedRows: 0 };
    const keyRows = await this.db.queryAsync("SELECT DISTINCT attachment_key FROM comparison_cache");
    const orphans = [];
    for (const row of keyRows || []) {
      const k = String(row.attachment_key || "");
      const meta = await this._resolveAttachmentMeta(k);
      if (meta.deleted) orphans.push(k);
    }
    let removedRows = 0;
    if (orphans.length) {
      await this.db.executeTransaction(async () => {
        for (const k of orphans) {
          const cnt = Number(await this.db.valueQueryAsync("SELECT COUNT(*) FROM comparison_cache WHERE attachment_key=?", [k])) || 0;
          removedRows += cnt;
          await this.db.queryAsync("DELETE FROM comparison_cache WHERE attachment_key=?", [k]);
          await this.db.queryAsync("DELETE FROM papers WHERE attachment_key=?", [k]);
          await this.db.queryAsync("DELETE FROM chats WHERE attachment_key=?", [k]);
        }
      });
      if (removedRows > 0) DeepRead.prefs?.set?.("cache.revision", String(Date.now()));
    }
    return { removedPapers: orphans.length, removedRows };
  },

  async clearCache({ keepParse = false } = {}) {
    if (!this.db) return { removedRows: 0 };
    const where = keepParse ? "WHERE slot LIKE ? OR slot LIKE ? OR slot LIKE ? OR slot LIKE ? OR slot LIKE ? OR slot LIKE ?" : "";
    const params = keepParse ? ["page:%", "backup:%", "terms:%", "status:%", "outline:%", "edition:%"] : [];
    const removedRows = Number(await this.db.valueQueryAsync(`SELECT COUNT(*) FROM comparison_cache ${where}`, params)) || 0;
    await this.db.queryAsync(`DELETE FROM comparison_cache ${where}`, params);
    if (removedRows > 0) {
      if (!keepParse) {
        try { await this.db.queryAsync("VACUUM"); } catch {}
      }
      DeepRead.prefs?.set?.("cache.revision", String(Date.now()));
    }
    return { removedRows };
  },

  async exportCacheSnapshot({ attachmentKey = null } = {}) {
    if (!this.db) throw new Error("Database not initialized");
    const sql = attachmentKey
      ? "SELECT attachment_key, slot, fingerprint, payload, updated_at FROM comparison_cache WHERE attachment_key=? AND slot NOT LIKE ? AND slot NOT LIKE ?"
      : "SELECT attachment_key, slot, fingerprint, payload, updated_at FROM comparison_cache WHERE slot NOT LIKE ? AND slot NOT LIKE ?";
    const params = attachmentKey
      ? [attachmentKey, "backup:%", "mineru-download:%"]
      : ["backup:%", "mineru-download:%"];
    const rows = await this.db.queryAsync(sql, params);
    const glossary = attachmentKey ? [] : (DeepRead.prefs?.json?.("translation.glossary", []) || []);
    return {
      format: "hand-fleet-read-cache-v2",
      schemaVersion: this.SCHEMA_VERSION,
      exportedAt: new Date().toISOString(),
      rows: (rows || []).map((r) => ({
        attachment_key: r.attachment_key,
        slot: r.slot,
        fingerprint: r.fingerprint,
        payload: r.payload,
        updated_at: Number(r.updated_at) || 0,
      })),
      glossary: Array.isArray(glossary) ? glossary : [],
    };
  },

  async exportPaperSnapshot(attachmentKey) {
    return this.exportCacheSnapshot({ attachmentKey });
  },

  async importCacheSnapshot(snapshot) {
    if (!this.db) throw new Error("Database not initialized");
    const okFormat = snapshot && (snapshot.format === "hand-fleet-read-cache-v1" || snapshot.format === "hand-fleet-read-cache-v2");
    if (!okFormat || !Array.isArray(snapshot.rows)) {
      throw new Error(DeepRead.bilingual("缓存文件格式不受支持。", "Unsupported cache file format."));
    }
    let importedRows = 0;
    let mergedRows = 0;
    let skippedRows = 0;
    let conflictsKeptManual = 0;
    await this.db.executeTransaction(async () => {
      for (const r of snapshot.rows) {
        if (!r || typeof r.attachment_key !== "string" || typeof r.slot !== "string" ||
            typeof r.fingerprint !== "string" || typeof r.payload !== "string") {
          skippedRows++;
          continue;
        }
        const remoteParsed = this._parseJSON(r.payload, "import:" + r.slot);
        if (remoteParsed === null) {
          skippedRows++;
          continue;
        }
        const remoteUpdatedAt = Number(r.updated_at) || Math.floor(Date.now() / 1000);
        const existingRows = await this.db.queryAsync(
          "SELECT payload, updated_at FROM comparison_cache WHERE attachment_key=? AND slot=? LIMIT 1",
          [r.attachment_key, r.slot]
        );
        const existing = existingRows?.[0];
        if (!existing) {
          await this.db.queryAsync(
            "INSERT INTO comparison_cache (attachment_key, slot, fingerprint, payload, updated_at) VALUES (?, ?, ?, ?, ?)",
            [r.attachment_key, r.slot, r.fingerprint, r.payload, remoteUpdatedAt]
          );
          importedRows++;
          continue;
        }
        const localUpdatedAt = Number(existing.updated_at) || 0;
        if (r.slot.startsWith("page:")) {
          const localParsed = this._parseJSON(existing.payload, "local:" + r.slot);
          const merged = this.mergePagePayloads(localParsed, remoteParsed, localUpdatedAt, remoteUpdatedAt);
          conflictsKeptManual += merged.conflictsKeptManual;
          if (merged.changed) {
            await this.db.queryAsync(
              "UPDATE comparison_cache SET fingerprint=?, payload=?, updated_at=? WHERE attachment_key=? AND slot=?",
              [r.fingerprint, JSON.stringify(merged.value), Math.max(localUpdatedAt, remoteUpdatedAt), r.attachment_key, r.slot]
            );
            mergedRows++;
          } else {
            skippedRows++;
          }
        } else if (r.slot.startsWith("edition:")) {
          const merged = JSON.stringify(this.mergeEditionChoice(this._parseJSON(existing.payload, "local:" + r.slot), remoteParsed));
          if (merged === existing.payload || merged === "null") { skippedRows++; continue; }
          await this.db.queryAsync("UPDATE comparison_cache SET payload=?, updated_at=? WHERE attachment_key=? AND slot=?",
            [merged, Math.max(localUpdatedAt, remoteUpdatedAt), r.attachment_key, r.slot]);
          mergedRows++;
        } else if (remoteUpdatedAt > localUpdatedAt && existing.payload !== r.payload) {
          await this.db.queryAsync(
            "UPDATE comparison_cache SET fingerprint=?, payload=?, updated_at=? WHERE attachment_key=? AND slot=?",
            [r.fingerprint, r.payload, remoteUpdatedAt, r.attachment_key, r.slot]
          );
          mergedRows++;
        } else {
          skippedRows++;
        }
      }
    });
    let glossaryAdded = 0;
    if (Array.isArray(snapshot.glossary) && snapshot.glossary.length && DeepRead.prefs?.json) {
      const current = DeepRead.prefs.json("translation.glossary", []);
      const existing = Array.isArray(current) ? current.slice() : [];
      const seen = new Set(existing.map((e) => `${e.language || ""}\n${(e.source || "").toLowerCase()}`));
      for (const entry of snapshot.glossary) {
        if (!entry?.source || !entry?.target) continue;
        const key = `${entry.language || ""}\n${String(entry.source).toLowerCase()}`;
        if (seen.has(key)) continue;
        seen.add(key);
        existing.push(entry);
        glossaryAdded++;
      }
      if (glossaryAdded > 0) DeepRead.prefs.set("translation.glossary", JSON.stringify(existing));
    }
    if (importedRows > 0 || mergedRows > 0) DeepRead.prefs?.set?.("cache.revision", String(Date.now()));
    return { importedRows, mergedRows, skippedRows, conflictsKeptManual, glossaryAdded };
  },

  /**
   * Run a granular 6-step database integrity and health inspection.
   * Emits real-time step updates via onStep({ step, totalSteps, id, label, status, detail, count, progress, total }).
   */
  async inspectDatabase({ onStep } = {}) {
    if (!this.db) throw new Error("Database not initialized");
    const tr = (zh, en) => DeepRead.bilingual(zh, en);
    const totalSteps = 6;
    const steps = [];
    const emit = (entry) => {
      steps.push(entry);
      onStep?.(entry);
    };

    // Step 1: SQLite schema & PRAGMA quick_check
    const schemaVer = Number(await this.db.valueQueryAsync("SELECT version FROM version WHERE schema='deepread'")) || 0;
    let quickCheck = "ok";
    try {
      const res = await this.db.valueQueryAsync("PRAGMA quick_check");
      quickCheck = String(res || "ok");
    } catch (e) {
      quickCheck = "error: " + String(e?.message || e);
    }
    const schemaOk = quickCheck.toLowerCase() === "ok" && schemaVer === this.SCHEMA_VERSION;
    emit({
      step: 1, totalSteps, id: "schema",
      label: tr("SQLite 结构与版本", "SQLite structure & schema"),
      status: schemaOk ? "ok" : "warn",
      count: schemaOk ? 0 : 1,
      detail: schemaOk
        ? tr(`结构正常（schema v${schemaVer}）`, `Healthy (schema v${schemaVer})`)
        : tr(`检查结果：${quickCheck}（schema v${schemaVer}，期望 v${this.SCHEMA_VERSION}）`, `Check: ${quickCheck} (schema v${schemaVer}, expected v${this.SCHEMA_VERSION})`)
    });

    // Load all rows once for steps 2-6.
    const rows = (await this.db.queryAsync(
      "SELECT attachment_key, slot, fingerprint, payload, LENGTH(CAST(payload AS BLOB)) AS byteLen, updated_at FROM comparison_cache"
    )) || [];

    // Step 2: JSON payload integrity
    const corruptRows = [];
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if (typeof r.payload !== "string" || !r.payload.length) {
        corruptRows.push({ attachmentKey: r.attachment_key, slot: r.slot, reason: "empty" });
      } else {
        try { JSON.parse(r.payload); } catch (e) {
          corruptRows.push({ attachmentKey: r.attachment_key, slot: r.slot, reason: String(e?.message || "invalid JSON") });
        }
      }
    }
    emit({
      step: 2, totalSteps, id: "json",
      label: tr("JSON 载荷完整性", "JSON payload integrity"),
      status: corruptRows.length ? "error" : "ok",
      count: corruptRows.length,
      detail: corruptRows.length
        ? tr(`发现 ${corruptRows.length}/${rows.length} 条损坏 JSON 记录`, `${corruptRows.length}/${rows.length} corrupt JSON row(s)`)
        : tr(`已校验 ${rows.length} 条记录，全部可正常解析`, `All ${rows.length} rows parse cleanly`)
    });

    // Step 3: Fingerprint consistency
    const brokenFingerprints = [];
    for (const r of rows) {
      if (!r.fingerprint || typeof r.fingerprint !== "string" || !r.fingerprint.trim()) {
        brokenFingerprints.push({ attachmentKey: r.attachment_key, slot: r.slot });
      }
    }
    emit({
      step: 3, totalSteps, id: "fingerprint",
      label: tr("PDF 指纹完整性", "PDF fingerprint integrity"),
      status: brokenFingerprints.length ? "warn" : "ok",
      count: brokenFingerprints.length,
      detail: brokenFingerprints.length
        ? tr(`发现 ${brokenFingerprints.length} 条缺少指纹的记录`, `${brokenFingerprints.length} row(s) missing fingerprint`)
        : tr("所有记录均具备有效 PDF 指纹", "All rows have valid PDF fingerprints")
    });

    // Step 4: Orphan attachments
    const uniqueKeys = [...new Set(rows.map((r) => String(r.attachment_key || "")))];
    const orphanKeys = [];
    let orphanRows = 0, orphanBytes = 0;
    for (const k of uniqueKeys) {
      const meta = await this._resolveAttachmentMeta(k);
      if (meta.deleted) {
        orphanKeys.push(k);
        for (const r of rows) {
          if (r.attachment_key === k) { orphanRows++; orphanBytes += Number(r.byteLen) || 0; }
        }
      }
    }
    emit({
      step: 4, totalSteps, id: "orphans",
      label: tr("孤儿附件关联", "Orphan attachment links"),
      status: orphanKeys.length ? "warn" : "ok",
      count: orphanRows,
      detail: orphanKeys.length
        ? tr(`${orphanKeys.length} 篇已删文献（${orphanRows} 条记录，约 ${Math.round(orphanBytes / 1024)} KB）`,
             `${orphanKeys.length} deleted item(s) (${orphanRows} rows, ~${Math.round(orphanBytes / 1024)} KB)`)
        : tr("未发现已删文献残留缓存", "No orphan caches found")
    });

    // Step 5: Redundant caches (range-parse superseded by parse, mineru-download handles, backups)
    const fullParses = new Set();
    for (const r of rows) {
      const slot = String(r.slot || "");
      if (slot.startsWith("parse:")) fullParses.add(`${r.attachment_key}\0${r.fingerprint}\0${slot.slice(6)}`);
    }
    const redundantRows = [];
    const backupRows = [];
    for (const r of rows) {
      const slot = String(r.slot || "");
      if (slot.startsWith("range-parse:")) {
        const provider = slot.slice("range-parse:".length).replace(/:\d+$/, "");
        if (fullParses.has(`${r.attachment_key}\0${r.fingerprint}\0${provider}`)) {
          redundantRows.push({ attachmentKey: r.attachment_key, slot, kind: "range-parse" });
        }
      } else if (slot.startsWith("mineru-download:")) {
        redundantRows.push({ attachmentKey: r.attachment_key, slot, kind: "mineru-download" });
      } else if (slot.startsWith("backup:")) {
        backupRows.push({ attachmentKey: r.attachment_key, slot });
      }
    }
    emit({
      step: 5, totalSteps, id: "redundant",
      label: tr("冗余分段与临时备份", "Redundant parses & backups"),
      status: redundantRows.length ? "warn" : "ok",
      count: redundantRows.length,
      detail: tr(
        `可清理冗余 ${redundantRows.length} 条 · 旧备份 ${backupRows.length} 条`,
        `${redundantRows.length} redundant row(s) · ${backupRows.length} backup(s)`
      )
    });

    // Step 6: Degraded / retainedOriginal / empty page entries
    const degradedPages = [];
    for (const r of rows) {
      const slot = String(r.slot || "");
      if (!slot.startsWith("page:")) continue;
      const parsed = this._parseJSON(r.payload, slot);
      if (!parsed) continue;
      const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed.translations) ? parsed.translations : []);
      const retained = list.filter((u) => u?.retainedOriginal).length;
      if (retained > 0) degradedPages.push({ attachmentKey: r.attachment_key, slot, retained });
    }
    emit({
      step: 6, totalSteps, id: "degraded",
      label: tr("异常与代码回退页", "Fallback / degraded pages"),
      status: degradedPages.length ? "info" : "ok",
      count: degradedPages.length,
      detail: degradedPages.length
        ? tr(`${degradedPages.length} 页包含保留原文的代码/注释回退`, `${degradedPages.length} page(s) retained original code/comments`)
        : tr("所有译文页均无回退记录", "No fallback records across translated pages")
    });

    return {
      checkedAt: new Date().toISOString(),
      schemaVer,
      quickCheck,
      totalRows: rows.length,
      steps,
      corruptRows,
      brokenFingerprints,
      orphanKeys,
      orphanRows,
      redundantRows,
      backupRows,
      degradedPages,
    };
  },

  async repairDatabase(report, { corrupt = true, orphans = false, redundant = true, backups = false, brokenFingerprints = false } = {}) {
    if (!this.db || !report) return { removedRows: 0 };
    let removedRows = 0;
    await this.db.executeTransaction(async () => {
      const delRow = async (attachmentKey, slot) => {
        await this.db.queryAsync("DELETE FROM comparison_cache WHERE attachment_key=? AND slot=?", [attachmentKey, slot]);
        removedRows++;
      };
      if (corrupt) for (const r of report.corruptRows || []) await delRow(r.attachmentKey, r.slot);
      if (brokenFingerprints) for (const r of report.brokenFingerprints || []) await delRow(r.attachmentKey, r.slot);
      if (redundant) for (const r of report.redundantRows || []) await delRow(r.attachmentKey, r.slot);
      if (backups) for (const r of report.backupRows || []) await delRow(r.attachmentKey, r.slot);
      if (orphans) {
        for (const k of report.orphanKeys || []) {
          const cnt = Number(await this.db.valueQueryAsync("SELECT COUNT(*) FROM comparison_cache WHERE attachment_key=?", [k])) || 0;
          removedRows += cnt;
          await this.db.queryAsync("DELETE FROM comparison_cache WHERE attachment_key=?", [k]);
          await this.db.queryAsync("DELETE FROM papers WHERE attachment_key=?", [k]);
          await this.db.queryAsync("DELETE FROM chats WHERE attachment_key=?", [k]);
        }
      }
    });
    if (removedRows > 0) {
      try { await this.db.queryAsync("VACUUM"); } catch {}
      DeepRead.prefs?.set?.("cache.revision", String(Date.now()));
    }
    return { removedRows };
  },

  async savePaperTerms(key, fingerprint, language, terms, suffix = "") {
    const slot = "terms:v1:"+language+suffix;
    await this.db.queryAsync(
      `INSERT INTO comparison_cache (attachment_key, fingerprint, slot, payload, updated_at)
       VALUES (?, ?, ?, ?, strftime('%s', 'now'))
       ON CONFLICT (attachment_key, slot) DO UPDATE SET fingerprint=excluded.fingerprint,
         payload=excluded.payload, updated_at=excluded.updated_at
       WHERE comparison_cache.fingerprint != excluded.fingerprint`,
      [key, fingerprint, slot, JSON.stringify(terms)]
    );
    return this.comparisonData(key, fingerprint, slot, { shared: false });
  },

  /** `finished`: the page has all its text. Otherwise its backup fills the gaps on the screen and stays part of the next one. */
  async restartComparisonTranslations(key, fingerprint, language, indices, suffix = "", backup = false, { clearTerms = true, layout = "", since = 0, finished = false } = {}) {
    // `layout`: the parser this page is being redone with. It stays with the page when settings change later.
    const { rowsOf } = DeepRead.Papers, fresh = { generation: crypto.randomUUID(), resetAt: Date.now(), layout };
    let state = this._pagePayload(fresh, []);
    const backedUp = [];
    if (fingerprint) await this.db.executeTransaction(async () => {
      for (const index of indices) {
        const slot = `page:${index}:${language}${suffix}`;
        const old = await this.comparisonData(key, fingerprint, slot), rows = rowsOf(old), known = new Set(rows.map((row) => row.identity));
        const spare = old?.resetAt ? await this.comparisonData(key, fingerprint, "backup:" + slot, { shared: false }) : null;
        const rest = rowsOf(spare).filter((row) => !known.has(row.identity)), undone = this._undoneAt(old);
        // Corrections stay on the page, written together with the reset.
        const manual = [...rows, ...rest].filter((row) => row.manual && !(row.at < undone.get(row.identity)));
        state = this._pagePayload({ ...fresh, undone: this._undoneLeft(undone, manual) }, manual);
        if (backup) {
          // This run was interrupted on this very page. Its backup is the text from before; the half
          // finished page must not replace it. Neither may a page that got no new text at all.
          if (spare && ((since && Number(old.resetAt) >= since) || !rows.some((row) => !row.manual))) backedUp.push(index);
          else if (rows.length) {
            await this.saveComparisonData(key, fingerprint, "backup:" + slot,
              finished || !rest.length ? old : { ...old, translations: [...rows, ...rest] });
            backedUp.push(index);
          }
        }
        await this.saveComparisonData(key, fingerprint, slot, state);
      }
      if (clearTerms) {
        await this.db.queryAsync("DELETE FROM comparison_cache WHERE attachment_key=? AND fingerprint=? AND slot=?",
          [key, fingerprint, "terms:v1:" + language + suffix]);
      }
    });
    state.backedUp = backedUp;
    return state;
  },

  /**
   * With `expectedGeneration`: only if that run is still the page's latest and left it empty. `fill` also
   * takes a half finished page, for runs nobody is watching: it keeps the new passages and puts the old
   * text back for the others. In the reader those stay open, to be completed by the new model.
   * What was corrected by hand since the backup goes along in any case.
   */
  async restoreComparisonBackup(key, fingerprint, slot, expectedGeneration, { fill = false } = {}) {
    let restored = null;
    const { rowsOf } = DeepRead.Papers;
    await this.db.executeTransaction(async () => {
      const current = await this.comparisonData(key, fingerprint, slot, { shared: false });
      const fresh = rowsOf(current), begun = fresh.some((row) => !row.manual);
      if (expectedGeneration !== undefined) {
        if (!current || current.generation !== expectedGeneration) return;
        if (begun && !fill) return;
      }
      const keepFresh = expectedGeneration !== undefined && begun;
      const backup = await this.comparisonData(key, fingerprint, "backup:" + slot, { shared: false });
      if (!backup) return;
      // A new generation rejects late results from any in-flight reader.
      // It is the user's current choice, so it is newer than whatever the abandoned run left elsewhere.
      // A correction keeps its time, so that a newer one from another device still wins over it.
      const undone = this._undoneAt(current), now = Date.now();
      const rows = new Map(rowsOf(backup).map(row => [row.identity, row.manual && !(row.at < undone.get(row.identity)) ? row : {...row, at:now}]));
      for (const row of fresh) {
        const old = rows.get(row.identity);
        if (!old || (row.manual ? !old.manual || (row.at || 0) >= (old.at || 0) : keepFresh && !row.lost && (!old.manual || row.undone))) rows.set(row.identity, row);
      }
      const translations = [...rows.values()];
      restored = this._pagePayload({ generation:crypto.randomUUID(), layout:backup.layout, undone:this._undoneLeft(undone, translations) }, translations);
      await this.saveComparisonData(key, fingerprint, slot, restored);
      // The backup stays, because it is now the only complete old version.
      if (keepFresh) return;
      await this.db.queryAsync("DELETE FROM comparison_cache WHERE attachment_key=? AND slot=?", [key, "backup:" + slot]);
    });
    return restored;
  },

  async mergeComparisonTranslations(key, fingerprint, slot, accepted, previous, { review = false } = {}) {
    let merged = null;
    const write = async () => {
      const stored = fingerprint ? await this.comparisonRow(key, fingerprint, slot) : null;
      const existing = fingerprint ? stored?.data ?? null : previous;
      const generation = previous?.generation;
      // A late reply in another reader must not repopulate a restarted page.
      if (existing?.generation !== generation) return;
      const byFrame = new Map((existing?.translations ?? existing ?? []).map(row => [row.identity, row])), writers = new Map();
      const now = Date.now();
      if (review) {
        const displayed = new Map((previous?.translations ?? previous ?? []).map(row => [row.identity,row]));
        const content = (row) => row && DeepRead.Papers.content(row);
        if (accepted.some(row => content(byFrame.get(row.identity)) !== content(displayed.get(row.identity)))) return;
      }
      for (const row of accepted) {
        const before = byFrame.get(row.identity);
        if (before?.manual && !review) continue;
        byFrame.set(row.identity, row);
        if (before?.by && !row.by && before.text === row.text) writers.set(row, before.by);
      }
      // Each passage remembers when it was translated, so that devices can be merged passage by passage.
      const translations = [...byFrame.values()].map(row => {
        const by = writers.get(row), saved = row.at ? row : {...row, at:accepted.includes(row) ? now : stored?.at || now};
        return by ? {...saved, by} : saved;
      });
      const undone = this._undoneLeft(this._undoneAt(existing || previous, { translations: translations.filter(row => row.undone) }), translations);
      merged = this._pagePayload({ ...(Array.isArray(existing || previous) ? {} : existing || previous), undone }, translations);
      await this.saveComparisonData(key, fingerprint, slot, merged);
    };
    if (fingerprint) await this._together(write);
    else await write();
    return merged;
  },

  /** Runs `write` in a transaction. Those that come in meanwhile share the next one: many pages are saved at the same time. */
  _together(write) {
    return new Promise((resolve, reject) => {
      (this._writes ||= []).push({ write, resolve, reject });
      if (this._writing) return;
      this._writing = true;
      void (async () => {
        while (this._writes.length) {
          const batch = this._writes.splice(0), failed = new Map();
          try {
            await this.db.executeTransaction(async () => {
              for (const job of batch) {
                try { await job.write(); }
                catch (error) {
                  // Alone, it undoes its own transaction. The others are saved.
                  if (batch.length === 1) throw error;
                  failed.set(job, error);
                }
              }
            });
            for (const job of batch) if (failed.has(job)) job.reject(failed.get(job)); else job.resolve();
          }
          catch (error) { for (const job of batch) job.reject(failed.get(job) || error); }
        }
        this._writing = false;
      })();
    });
  },

  async getChat(attachmentKey) {
    const raw = await this.db.valueQueryAsync("SELECT messages FROM chats WHERE attachment_key = ?", [attachmentKey]);
    if (!raw) return [];
    try {
      const messages = JSON.parse(raw);
      return Array.isArray(messages) ? messages : [];
    }
    catch (e) {
      return [];
    }
  },

  async saveChat(attachmentKey, messages) {
    await this.db.queryAsync(
      `INSERT INTO chats (attachment_key, messages, updated_at) VALUES (?, ?, strftime('%s', 'now'))
       ON CONFLICT(attachment_key) DO UPDATE SET messages = excluded.messages, updated_at = excluded.updated_at`,
      [attachmentKey, JSON.stringify(messages || [])]
    );
  },
};
