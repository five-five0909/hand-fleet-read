/*
 * Local persistence: <Zotero data dir>/deepread.sqlite
 * One row per PDF attachment (keyed by "<libraryID>_<itemKey>", stable across devices),
 * holding the deep-read results as JSON. Parse artifacts (MinerU output) live under
 * <Zotero data dir>/deepread/mineru/<attachmentKey>/.
 *
 * License: AGPL-3.0-or-later
 */
/* global DeepRead, Zotero, PathUtils, IOUtils, crypto */

DeepRead.Store = {
  SCHEMA_VERSION: 2,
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
    return !!(await this.db.valueQueryAsync("SELECT 1 FROM comparison_cache WHERE attachment_key=? LIMIT 1", [key]));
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

  async comparisonData(key, fingerprint, slot, { shared = true } = {}) {
    if (!fingerprint) return null;
    const primary = this._primaryFingerprint(fingerprint);
    let raw = await this.db.valueQueryAsync(
      "SELECT payload FROM comparison_cache WHERE attachment_key=? AND fingerprint=? AND slot=?",
      [key, fingerprint, slot]
    );
    // PDF.js fingerprints are "<origID>/<modID>". Saving annotations updates modID
    // while origID stays stable; fall back to the primary ID on the same attachment.
    if (!raw && primary) {
      raw = await this.db.valueQueryAsync(
        "SELECT payload FROM comparison_cache WHERE attachment_key=? AND slot=? AND (fingerprint=? OR fingerprint LIKE ?) ORDER BY updated_at DESC LIMIT 1",
        [key, slot, primary, primary + "/%"]
      );
    }
    if (!raw && shared && DeepRead.prefs?.get?.("cache.shareByFingerprint") !== false &&
        !slot.startsWith("backup:") && !slot.startsWith("mineru-download:")) {
      raw = await this.db.valueQueryAsync(
        "SELECT payload FROM comparison_cache WHERE fingerprint=? AND slot=? AND attachment_key<>? ORDER BY updated_at DESC LIMIT 1",
        [fingerprint, slot, key]
      );
      if (!raw && primary) {
        raw = await this.db.valueQueryAsync(
          "SELECT payload FROM comparison_cache WHERE slot=? AND attachment_key<>? AND (fingerprint=? OR fingerprint LIKE ?) ORDER BY updated_at DESC LIMIT 1",
          [slot, key, primary, primary + "/%"]
        );
      }
    }
    return this._parseJSON(raw, slot);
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

  async comparisonProgress(key, language, suffix = "") {
    if (!this.db || !key) return { fingerprint: "", translatedPages: 0, totalPages: 0, pageIndices: [] };
    const fp = String((await this.db.valueQueryAsync(
      "SELECT fingerprint FROM comparison_cache WHERE attachment_key=? AND fingerprint<>'' ORDER BY updated_at DESC LIMIT 1",
      [key]
    )) || "");
    const primary = this._primaryFingerprint(fp);
    const share = DeepRead.prefs?.get?.("cache.shareByFingerprint") !== false;
    const prefix = "page:";
    const ending = `:${language}${suffix}`;
    let rows;
    if (fp && share) {
      const fpClause = primary ? "(fingerprint=? OR fingerprint=? OR fingerprint LIKE ?)" : "fingerprint=?";
      const fpParams = primary ? [fp, primary, primary + "/%"] : [fp];
      rows = await this.db.queryAsync(
        `SELECT DISTINCT slot FROM comparison_cache WHERE ${fpClause} AND slot LIKE ?`,
        [...fpParams, `${prefix}%${ending}`]
      );
    } else {
      rows = await this.db.queryAsync(
        "SELECT DISTINCT slot FROM comparison_cache WHERE attachment_key=? AND slot LIKE ?",
        [key, `${prefix}%${ending}`]
      );
    }
    const pageSet = new Set();
    for (const row of rows || []) {
      const slot = String(row.slot || "");
      if (!slot.startsWith(prefix) || !slot.endsWith(ending)) continue;
      const idx = Number(slot.slice(prefix.length, slot.length - ending.length));
      if (Number.isInteger(idx) && idx >= 0) pageSet.add(idx);
    }
    let totalPages = 0;
    if (fp) {
      const parseRows = await this.db.queryAsync(
        "SELECT slot, payload FROM comparison_cache WHERE attachment_key=? AND (slot LIKE ? OR slot LIKE ?)",
        [key, "parse:%", "range-parse:%"]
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
    return { fingerprint: fp, translatedPages: pageIndices.length, totalPages, pageIndices };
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
  },

  async deleteRangeParses(key, fingerprint, provider) {
    if (!this.db || !fingerprint || !provider) return;
    await this.db.queryAsync(
      "DELETE FROM comparison_cache WHERE attachment_key=? AND fingerprint=? AND slot LIKE ?",
      [key, fingerprint, `range-parse:${provider}:%`]
    );
  },

  async cacheStats() {
    if (!this.db) return { papers: 0, translatedPages: 0, parseEntries: 0, backups: 0, bytes: 0 };
    // Zotero's queryAsync only returns rows when "SELECT" is followed by a space (not a newline), so keep the first column on that line.
    const rows = await this.db.queryAsync(`SELECT COUNT(DISTINCT COALESCE(NULLIF(fingerprint, ''), attachment_key)) AS papers,
        SUM(CASE WHEN slot LIKE ? THEN 1 ELSE 0 END) AS translatedPages,
        SUM(CASE WHEN slot LIKE ? OR slot LIKE ? THEN 1 ELSE 0 END) AS parseEntries,
        SUM(CASE WHEN slot LIKE ? THEN 1 ELSE 0 END) AS backups,
        COALESCE(SUM(LENGTH(CAST(payload AS BLOB))), 0) AS bytes
      FROM comparison_cache
    `, ["page:%", "parse:%", "range-parse:%", "backup:%"]);
    const r = (rows && rows[0]) || {};
    return {
      papers: Number(r.papers) || 0,
      translatedPages: Number(r.translatedPages) || 0,
      parseEntries: Number(r.parseEntries) || 0,
      backups: Number(r.backups) || 0,
      bytes: Number(r.bytes) || 0,
    };
  },

  async pruneOrphanCache() {
    if (!this.db) return { removedPapers: 0, removedRows: 0 };
    const keyRows = await this.db.queryAsync("SELECT DISTINCT attachment_key FROM comparison_cache");
    const orphans = [];
    for (const row of keyRows || []) {
      const k = String(row.attachment_key || "");
      const m = /^(\d+)_([A-Za-z0-9]+)$/.exec(k);
      if (!m) continue;
      let exists = true;
      try {
        if (typeof Zotero !== "undefined" && Zotero.Items?.getByLibraryAndKeyAsync) {
          const item = await Zotero.Items.getByLibraryAndKeyAsync(Number(m[1]), m[2]);
          exists = !!(item && !item.deleted);
        }
      } catch (e) {
        exists = true;
      }
      if (!exists) orphans.push(k);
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
    const where = keepParse ? "WHERE slot LIKE ? OR slot LIKE ? OR slot LIKE ?" : "";
    const params = keepParse ? ["page:%", "backup:%", "terms:%"] : [];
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

  async exportCacheSnapshot() {
    if (!this.db) throw new Error("Database not initialized");
    const rows = await this.db.queryAsync(
      "SELECT attachment_key, slot, fingerprint, payload FROM comparison_cache WHERE slot NOT LIKE ? AND slot NOT LIKE ?",
      ["backup:%", "mineru-download:%"]
    );
    const glossary = DeepRead.prefs?.json?.("translation.glossary", []) || [];
    return {
      format: "hand-fleet-read-cache-v1",
      exportedAt: new Date().toISOString(),
      rows: (rows || []).map((r) => ({
        attachment_key: r.attachment_key,
        slot: r.slot,
        fingerprint: r.fingerprint,
        payload: r.payload,
      })),
      glossary: Array.isArray(glossary) ? glossary : [],
    };
  },

  async importCacheSnapshot(snapshot) {
    if (!this.db) throw new Error("Database not initialized");
    if (!snapshot || snapshot.format !== "hand-fleet-read-cache-v1" || !Array.isArray(snapshot.rows)) {
      throw new Error(DeepRead.bilingual("缓存文件格式不受支持。", "Unsupported cache file format."));
    }
    let importedRows = 0;
    let skippedRows = 0;
    await this.db.executeTransaction(async () => {
      for (const r of snapshot.rows) {
        if (!r || typeof r.attachment_key !== "string" || typeof r.slot !== "string" ||
            typeof r.fingerprint !== "string" || typeof r.payload !== "string" ||
            this._parseJSON(r.payload, "import:" + r.slot) === null) {
          skippedRows++;
          continue;
        }
        const exists = await this.db.valueQueryAsync(
          "SELECT 1 FROM comparison_cache WHERE attachment_key=? AND slot=? LIMIT 1",
          [r.attachment_key, r.slot]
        );
        if (exists) {
          skippedRows++;
          continue;
        }
        await this.db.queryAsync(
          "INSERT OR IGNORE INTO comparison_cache (attachment_key, slot, fingerprint, payload, updated_at) VALUES (?, ?, ?, ?, strftime('%s', 'now'))",
          [r.attachment_key, r.slot, r.fingerprint, r.payload]
        );
        importedRows++;
      }
    });
    if (Array.isArray(snapshot.glossary) && snapshot.glossary.length && DeepRead.prefs?.json) {
      const current = DeepRead.prefs.json("translation.glossary", []);
      const existing = Array.isArray(current) ? current.slice() : [];
      const seen = new Set(existing.map((e) => `${e.language || ""}\n${(e.source || "").toLowerCase()}`));
      let added = false;
      for (const entry of snapshot.glossary) {
        if (!entry?.source || !entry?.target) continue;
        const key = `${entry.language || ""}\n${String(entry.source).toLowerCase()}`;
        if (seen.has(key)) continue;
        seen.add(key);
        existing.push(entry);
        added = true;
      }
      if (added) DeepRead.prefs.set("translation.glossary", JSON.stringify(existing));
    }
    if (importedRows > 0) DeepRead.prefs?.set?.("cache.revision", String(Date.now()));
    return { importedRows, skippedRows };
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

  async restartComparisonTranslations(key, fingerprint, language, indices, suffix = "", backup = false, { clearTerms = true } = {}) {
    const state = { generation: crypto.randomUUID(), translations: [] };
    const backedUp = [];
    if (fingerprint) await this.db.executeTransaction(async () => {
      for (const index of indices) {
        const slot = `page:${index}:${language}${suffix}`;
        if (backup) {
          const old = await this.comparisonData(key, fingerprint, slot);
          if ((old?.translations ?? old ?? []).length) {
            await this.saveComparisonData(key, fingerprint, "backup:" + slot, old);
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

  async restoreComparisonBackup(key, fingerprint, slot, expectedGeneration) {
    let restored = null;
    await this.db.executeTransaction(async () => {
      if (expectedGeneration !== undefined) {
        const current = await this.comparisonData(key, fingerprint, slot, { shared: false });
        if (!current || current.generation !== expectedGeneration || (current.translations ?? []).length) return;
      }
      const backup = await this.comparisonData(key, fingerprint, "backup:" + slot, { shared: false });
      if (!backup) return;
      // A new generation rejects late results from any in-flight reader.
      restored = {generation:crypto.randomUUID(), translations:backup.translations ?? backup};
      await this.saveComparisonData(key, fingerprint, slot, restored);
      await this.db.queryAsync("DELETE FROM comparison_cache WHERE attachment_key=? AND slot=?", [key, "backup:" + slot]);
    });
    return restored;
  },

  async mergeComparisonTranslations(key, fingerprint, slot, accepted, previous, { review = false } = {}) {
    let merged = null;
    const write = async () => {
      const existing = fingerprint ? await this.comparisonData(key, fingerprint, slot) : previous;
      const generation = previous?.generation;
      // A late reply in another reader must not repopulate a restarted page.
      if (existing?.generation !== generation) return;
      const byFrame = new Map((existing?.translations ?? existing ?? []).map(row => [row.identity, row]));
      if (review) {
        const displayed = new Map((previous?.translations ?? previous ?? []).map(row => [row.identity,row]));
        if (accepted.some(row => JSON.stringify(byFrame.get(row.identity)) !== JSON.stringify(displayed.get(row.identity)))) return;
      }
      for (const row of accepted) {
        if (review || !byFrame.get(row.identity)?.manual) byFrame.set(row.identity, row);
      }
      const translations = [...byFrame.values()];
      merged = generation ? { generation, translations } : translations;
      await this.saveComparisonData(key, fingerprint, slot, merged);
    };
    if (fingerprint) await this.db.executeTransaction(write);
    else await write();
    return merged;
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
