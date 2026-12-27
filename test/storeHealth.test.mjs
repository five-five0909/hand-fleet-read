import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

import { DBConnection } from "./zoteroDB.mjs";

const db = DBConnection();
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
    DBConnection: function () { return db; },
    addShutdownListener() {},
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
vm.runInContext(fs.readFileSync("addon/content/scripts/services/paperCache.js", "utf8"), scope, { filename: "paperCache.js" });
const S = scope.DeepRead.Store;
await S.init();

{
  // Contents pages that 1.0.7 translated as one paragraph are offered again, once, and nothing else is.
  const flat = "Preface ix 1 Introduction 3 1.1 Purpose of Evaluation 5 1.2 Goals 14 2 Statistics 27 2.1 Random Variables 28 References 390 Index 400";
  const row = (source) => ({ translations: [{ identity: JSON.stringify([source, source, [0, 0, 1, 1], ""]), text: "译文" }] });
  const put = (slot, payload) => db.put({ attachment_key: "1_TOC", slot, fingerprint: "toc/1", payload, updated_at: 50 });
  put("page:0:zh", row("In 2010 we ran 12 trials, 30 of 45 failed. The mean was 5 and the variance 7 across all of the 200 cases that we saw."));
  put("page:1:zh", row(flat));
  put("status:zh", { count: 2, pages: { 0: 1, 1: 1 } });
  const first = await S.comparisonProgress("1_TOC", "zh");
  assert.deepEqual([first.complete, Array.from(first.pageIndices)], [false, [0]]);
  await S.markPages("1_TOC", "toc/1", "zh", "", 2, { 1: 8 });
  assert.equal((await S.comparisonProgress("1_TOC", "zh")).complete, true, "a page translated again counts as finished");
  db.raw.exec("DELETE FROM comparison_cache WHERE attachment_key='1_TOC'");
}

// Seed rich test rows
[
  { attachment_key: "1_KEEP", slot: "page:0:zh", fingerprint: "fp1/mod1", payload: JSON.stringify([{ identity: "u1", text: "人工校译", manual: true }, { identity: "u2", text: "旧译文" }, { identity: "u3", text: "def x", retainedOriginal: true }]), updated_at: 100 },
  { attachment_key: "1_KEEP", slot: "parse:mineru", fingerprint: "fp1/mod1", payload: JSON.stringify({ items: [] }), updated_at: 90 },
  { attachment_key: "1_KEEP", slot: "range-parse:mineru:0", fingerprint: "fp1/mod1", payload: JSON.stringify({ items: [] }), updated_at: 80 },
  { attachment_key: "1_KEEP", slot: "backup:page:0:zh", fingerprint: "fp1/mod1", payload: JSON.stringify([{ identity: "u1", text: "bak" }]), updated_at: 70 },
  { attachment_key: "1_KEEP", slot: "figure-labels:v7:0", fingerprint: "fp1/mod1", payload: JSON.stringify([]), updated_at: 70 },
  { attachment_key: "1_KEEP", slot: "terms:v1:zh", fingerprint: "fp1/mod1", payload: JSON.stringify([]), updated_at: 70 },
  { attachment_key: "1_BAD", slot: "page:0:zh", fingerprint: "", payload: "{broken json", updated_at: 50 },
  { attachment_key: "1_DEL1", slot: "page:0:zh", fingerprint: "fp_del/mod1", payload: JSON.stringify([{ identity: "a", text: "ok" }]), updated_at: 40 }
].forEach(db.put);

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
assert.ok(db.rows().some((r) => r.attachment_key === "1_DEL1"));
assert.ok(!db.rows().some((r) => r.slot === "range-parse:mineru:0"));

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
const mergedRow = JSON.parse(db.rows().find((r) => r.attachment_key === "1_KEEP" && r.slot === "page:0:zh").payload);
assert.equal(mergedRow.find((x) => x.identity === "u1").text, "人工校译");
assert.equal(mergedRow.find((x) => x.identity === "u2").text, "更新的自动译文");
assert.equal(mergedRow.find((x) => x.identity === "u4").text, "新增段落");

// 6. Per-paper delete keepParse=true preserves parse
await S.deletePaperCache("1_KEEP", { keepParse: true });
assert.ok(!db.rows().some((r) => r.attachment_key === "1_KEEP" && r.slot === "page:0:zh"));
assert.ok(db.rows().some((r) => r.attachment_key === "1_KEEP" && r.slot === "parse:mineru"));

console.log("PASS storeHealth: granular stats, per-paper list/delete, 6-step DB check, selective repair, and smart merge passed");
