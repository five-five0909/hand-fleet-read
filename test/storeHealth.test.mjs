import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

function makeMemoryDB() {
  const rows = []; // { attachment_key, slot, fingerprint, payload, updated_at }
  const matchLike = (val, pat) => {
    const re = new RegExp("^" + String(pat).replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/%/g, ".*") + "$");
    return re.test(String(val));
  };
  return {
    rows,
    async executeTransaction(fn) { return fn(); },
    async valueQueryAsync(sql, params = []) {
      const s = sql.trim();
      if (/^SELECT\s+version\s+FROM\s+version/i.test(s)) return 2;
      if (/^PRAGMA\s+quick_check/i.test(s)) return "ok";
      if (/^SELECT\s+COUNT\(\*\)\s+FROM\s+comparison_cache/i.test(s)) {
        if (/attachment_key=\?/.test(s) && !/slot\s+LIKE/.test(s)) return rows.filter((r) => r.attachment_key === params[0]).length;
        if (/attachment_key=\?/.test(s) && /slot\s+LIKE/.test(s)) {
          return rows.filter((r) => r.attachment_key === params[0] && (matchLike(r.slot, params[1]) || matchLike(r.slot, params[2]) || matchLike(r.slot, params[3]))).length;
        }
        return rows.length;
      }
      return null;
    },
    async queryAsync(sql, params = []) {
      const s = sql.trim();
      if (s.includes("AS fullParses")) {
        const distinct = new Set(rows.map((r) => r.fingerprint || r.attachment_key));
        return [{
          papers: distinct.size,
          totalRows: rows.length,
          translatedPages: rows.filter((r) => matchLike(r.slot, params[0])).length,
          fullParses: rows.filter((r) => matchLike(r.slot, params[1])).length,
          rangeParses: rows.filter((r) => matchLike(r.slot, params[2])).length,
          backups: rows.filter((r) => matchLike(r.slot, params[3])).length,
          terms: rows.filter((r) => matchLike(r.slot, params[4])).length,
          figures: rows.filter((r) => matchLike(r.slot, params[5])).length,
          bytes: rows.reduce((n, r) => n + Buffer.byteLength(r.payload || "", "utf8"), 0)
        }];
      }
      if (/^SELECT\s+attachment_key,\s*slot,\s*fingerprint,\s*payload/i.test(s)) {
        let out = rows.slice();
        if (/WHERE\s+attachment_key=\?/i.test(s)) out = out.filter((r) => r.attachment_key === params[0]);
        if (/NOT\s+LIKE/i.test(s)) {
          const likes = params.slice(params.length - 2);
          out = out.filter((r) => !likes.some((pat) => matchLike(r.slot, pat)));
        }
        return out.map((r) => ({ ...r, byteLen: Buffer.byteLength(r.payload || "", "utf8") }));
      }
      if (/^SELECT\s+payload,\s*updated_at\s+FROM\s+comparison_cache/i.test(s)) {
        return rows.filter((r) => r.attachment_key === params[0] && r.slot === params[1]).map((r) => ({ payload: r.payload, updated_at: r.updated_at }));
      }
      if (/^INSERT\s+OR\s+(?:IGNORE|REPLACE)\s+INTO\s+comparison_cache/i.test(s)) {
        const [attachment_key, slot, fingerprint, payload, updated_at] = params;
        const idx = rows.findIndex((r) => r.attachment_key === attachment_key && r.slot === slot);
        if (idx >= 0) {
          if (/REPLACE/i.test(s)) rows[idx] = { attachment_key, slot, fingerprint, payload, updated_at: updated_at ?? rows[idx].updated_at };
        } else {
          rows.push({ attachment_key, slot, fingerprint, payload, updated_at: updated_at ?? Math.floor(Date.now() / 1000) });
        }
        return [];
      }
      if (/^UPDATE\s+comparison_cache\s+SET\s+fingerprint=\?,\s*payload=\?,\s*updated_at=\?/i.test(s)) {
        const [fingerprint, payload, updated_at, attachment_key, slot] = params;
        const r = rows.find((x) => x.attachment_key === attachment_key && x.slot === slot);
        if (r) Object.assign(r, { fingerprint, payload, updated_at });
        return [];
      }
      if (/^DELETE\s+FROM\s+comparison_cache\s+WHERE\s+attachment_key=\?\s+AND\s+slot=\?/i.test(s)) {
        const [ak, sl] = params;
        for (let i = rows.length - 1; i >= 0; i--) if (rows[i].attachment_key === ak && rows[i].slot === sl) rows.splice(i, 1);
        return [];
      }
      if (/^DELETE\s+FROM\s+comparison_cache\s+WHERE\s+attachment_key=\?/i.test(s)) {
        const ak = params[0];
        const keep = /slot\s+LIKE/i.test(s);
        for (let i = rows.length - 1; i >= 0; i--) {
          if (rows[i].attachment_key !== ak) continue;
          if (!keep || matchLike(rows[i].slot, params[1]) || matchLike(rows[i].slot, params[2]) || matchLike(rows[i].slot, params[3])) rows.splice(i, 1);
        }
        return [];
      }
      return [];
    }
  };
}

const prefsData = new Map([["translation.glossary", "[]"]]);
const scope = {
  DeepRead: {
    log() {},
    bilingual: (zh) => zh,
    prefs: {
      get: (k) => prefsData.get(k),
      set: (k, v) => prefsData.set(k, v),
      json: (k, fb) => { try { return JSON.parse(prefsData.get(k) || "") || fb; } catch { return fb; } }
    }
  },
  Zotero: {
    Items: {
      getByLibraryAndKeyAsync: async (_lib, key) => (key === "DEL1" ? null : { deleted: false, attachmentFilename: `${key}.pdf` })
    }
  },
  console,
  crypto: globalThis.crypto,
  Buffer
};
vm.createContext(scope);
vm.runInContext(fs.readFileSync("addon/content/scripts/services/store.js", "utf8"), scope, { filename: "store.js" });
const S = scope.DeepRead.Store;
const db = makeMemoryDB();
S.db = db;

// Seed rich test rows
db.rows.push(
  { attachment_key: "1_KEEP", slot: "page:0:zh", fingerprint: "fp1/mod1", payload: JSON.stringify([{ identity: "u1", text: "人工校译", manual: true }, { identity: "u2", text: "旧译文" }, { identity: "u3", text: "def x", retainedOriginal: true }]), updated_at: 100 },
  { attachment_key: "1_KEEP", slot: "parse:mineru", fingerprint: "fp1/mod1", payload: JSON.stringify({ items: [] }), updated_at: 90 },
  { attachment_key: "1_KEEP", slot: "range-parse:mineru:0", fingerprint: "fp1/mod1", payload: JSON.stringify({ items: [] }), updated_at: 80 },
  { attachment_key: "1_KEEP", slot: "backup:page:0:zh", fingerprint: "fp1/mod1", payload: JSON.stringify([{ identity: "u1", text: "bak" }]), updated_at: 70 },
  { attachment_key: "1_KEEP", slot: "figure-labels:v7:0", fingerprint: "fp1/mod1", payload: JSON.stringify([]), updated_at: 70 },
  { attachment_key: "1_KEEP", slot: "terms:v1:zh", fingerprint: "fp1/mod1", payload: JSON.stringify([]), updated_at: 70 },
  { attachment_key: "1_BAD", slot: "page:0:zh", fingerprint: "", payload: "{broken json", updated_at: 50 },
  { attachment_key: "1_DEL1", slot: "page:0:zh", fingerprint: "fp_del/mod1", payload: JSON.stringify([{ identity: "a", text: "ok" }]), updated_at: 40 }
);

// 1. Granular stats breakdown
const stats = await S.cacheStats();
assert.equal(stats.byKind.pages, 3);
assert.equal(stats.byKind.parses, 1);
assert.equal(stats.byKind.rangeParses, 1);
assert.equal(stats.byKind.backups, 1);
assert.equal(stats.byKind.figures, 1);
assert.equal(stats.byKind.terms, 1);

// 2. Per-paper listing
const papers = await S.listCachedPapers();
const keep = papers.find((p) => p.attachmentKey === "1_KEEP");
assert.ok(keep);
assert.equal(keep.manualCount, 1);
assert.equal(keep.retainedCount, 1);
assert.equal(keep.parseCount, 1);
const del = papers.find((p) => p.attachmentKey === "1_DEL1");
assert.equal(del.deleted, true);

// 3. 6-step DB health inspection
const emitted = [];
const report = await S.inspectDatabase({ onStep: (s) => emitted.push(s.step) });
assert.deepEqual(emitted, [1, 2, 3, 4, 5, 6]);
assert.equal(report.corruptRows.length, 1);
assert.equal(report.brokenFingerprints.length, 1);
assert.deepEqual([...report.orphanKeys], ["1_DEL1"]);
assert.equal(report.redundantRows.length, 1);
assert.equal(report.backupRows.length, 1);
assert.equal(report.degradedPages.length, 1);

// 4. Selective repair removes corrupt + redundant only (leaves orphan & backup untouched)
const repaired = await S.repairDatabase(report, { corrupt: true, redundant: true, orphans: false, backups: false });
assert.equal(repaired.removedRows, 2);
assert.ok(db.rows.some((r) => r.attachment_key === "1_DEL1"));
assert.ok(!db.rows.some((r) => r.slot === "range-parse:mineru:0"));

// 5. Smart segment-level merge import (manual wins over newer auto; newer auto wins over older auto)
const importRes = await S.importCacheSnapshot({
  format: "hand-fleet-read-cache-v2",
  rows: [
    {
      attachment_key: "1_KEEP",
      slot: "page:0:zh",
      fingerprint: "fp1/mod1",
      updated_at: 200,
      payload: JSON.stringify([
        { identity: "u1", text: "新自动译文不应该覆盖校译" },
        { identity: "u2", text: "更新的自动译文" },
        { identity: "u4", text: "新增段落" }
      ])
    }
  ],
  glossary: [{ language: "zh", source: "transformer", target: "Transformer" }]
});
assert.equal(importRes.mergedRows, 1);
assert.equal(importRes.conflictsKeptManual, 1);
assert.equal(importRes.glossaryAdded, 1);
const mergedRow = JSON.parse(db.rows.find((r) => r.attachment_key === "1_KEEP" && r.slot === "page:0:zh").payload);
assert.equal(mergedRow.find((x) => x.identity === "u1").text, "人工校译");
assert.equal(mergedRow.find((x) => x.identity === "u2").text, "更新的自动译文");
assert.equal(mergedRow.find((x) => x.identity === "u4").text, "新增段落");

// 6. Per-paper delete keepParse=true preserves parse
await S.deletePaperCache("1_KEEP", { keepParse: true });
assert.ok(!db.rows.some((r) => r.attachment_key === "1_KEEP" && r.slot === "page:0:zh"));
assert.ok(db.rows.some((r) => r.attachment_key === "1_KEEP" && r.slot === "parse:mineru"));

console.log("PASS storeHealth: granular stats, per-paper list/delete, 6-step DB check, selective repair, and smart merge passed");
