import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const attachmentsById = new Map();
const makeAtt = (id, key, contentType = "application/pdf", parentItemID = null, deleted = false) => ({
  id,
  key,
  libraryID: 1,
  deleted,
  parentItemID,
  attachmentContentType: contentType,
  attachmentFilename: `${key}.pdf`,
  isAttachment: () => true,
  isRegularItem: () => false,
  getField: () => key
});

const makeRegular = (id, key, attIds = [], title = `Paper ${key}`, deleted = false) => ({
  id,
  key,
  libraryID: 1,
  deleted,
  isAttachment: () => false,
  isRegularItem: () => true,
  getField: () => title,
  getAttachments: () => attIds,
  getBestAttachment: async () => attachmentsById.get(attIds[0]) || null
});

const pdf1 = makeAtt(101, "PDF1");
const pdf2 = makeAtt(102, "PDF2");
const html = makeAtt(103, "HTML1", "text/html");
const pdf3 = makeAtt(104, "PDF3", "application/pdf", 203);
const pdfDel = makeAtt(105, "PDFDEL", "application/pdf", null, true);
attachmentsById.set(101, pdf1);
attachmentsById.set(102, pdf2);
attachmentsById.set(103, html);
attachmentsById.set(104, pdf3);
attachmentsById.set(105, pdfDel);

const reg1 = makeRegular(201, "REG1", [101], "First Paper");
const reg2 = makeRegular(202, "REG2", [103], "Snapshot Only");
const reg3 = makeRegular(203, "REG3", [104], "Third Paper");
const regDup = makeRegular(204, "REGDUP", [101], "Duplicate Attachment Ref");

const scope = {
  DeepRead: {
    log() {},
    bilingual: (zh) => zh,
    t: (k) => k,
    prefs: {
      get: (k) => (k === "cache.shareByFingerprint" ? true : undefined),
      language: () => "zh",
      parserConfig: () => ({ provider: "paddleocr", paddleModel: "PaddleOCR-VL" }),
      llmConfig: () => ({ model: "gpt-4o" })
    },
    Store: {
      _primaryFingerprint: (fp) => (typeof fp === "string" && fp.includes("/") ? fp.split("/")[0] : "")
    },
    LLM: { isConfigured: () => true }
  },
  Zotero: {
    Items: { get: (id) => attachmentsById.get(id) || (id === 203 ? reg3 : null) },
    getMainWindows: () => [],
    getMainWindow: () => null
  },
  console,
  setTimeout,
  clearTimeout,
  AbortController,
  URL,
  crypto: globalThis.crypto
};

vm.createContext(scope);
vm.runInContext(fs.readFileSync("addon/content/scripts/services/batchQueue.js", "utf8"), scope, { filename: "batchQueue.js" });

const Q = scope.DeepRead.BatchQueue;

// 1. Resolve items -> unique valid PDF attachments only
const resolved = await Q.resolveAttachments([reg1, reg2, reg3, regDup, html, pdf2, pdfDel]);
assert.deepEqual([...resolved.map((a) => a.key)], ["PDF1", "PDF3", "PDF2"]);

// 2. Collect collection items with & without subcollections (deduped)
const subCol = { id: 2, name: "Sub", getChildItems: () => [reg3, reg1], getChildCollections: () => [] };
const rootCol = { id: 1, name: "Root", getChildItems: () => [reg1, reg2], getChildCollections: () => [subCol] };
assert.deepEqual([...Q.collectCollectionItems(rootCol, false).map((i) => i.key)], ["REG1", "REG2"]);
assert.deepEqual([...Q.collectCollectionItems(rootCol, true).map((i) => i.key)], ["REG1", "REG2", "REG3"]);

// 3. Dedupe by primary PDF fingerprint (handles modID changes after annotations)
const deduped = Q.dedupeByFingerprint([
  { key: "1_A", fingerprint: "abcdef123456/mod1", status: "done" },
  { key: "1_B", fingerprint: "abcdef123456/mod2", status: "new" },
  { key: "1_C", fingerprint: "999999888888/mod1", status: "partial", translatedPages: 2, totalPages: 5 },
  { key: "1_D", fingerprint: "", status: "new" }
]);
assert.deepEqual([...deduped.map((e) => e.key)], ["1_A", "1_C", "1_D"]);

// 4. Status summary and labels
const summary = Q.summarizeStatuses(deduped);
assert.deepEqual({ ...summary }, { total: 3, done: 1, partial: 1, fresh: 1 });
assert.equal(Q.statusLabel(deduped[0]), "已译完");
assert.equal(Q.statusLabel(deduped[1]), "部分 2/5");
assert.equal(Q.statusLabel(deduped[2]), "未译");

console.log("PASS batchQueue: attachment resolution, subcollection traversal, fingerprint dedupe, and status labels passed");
