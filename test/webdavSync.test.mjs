import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

function makeMemoryServer() {
  const files = new Map();
  const dirs = new Set(["https://dav.example.com/dav/hand-fleet-read"]);
  const fetchFn = async (url, opts = {}) => {
    const method = (opts.method || "GET").toUpperCase();
    const clean = url.replace(/\/+$/, "");
    if (method === "PROPFIND") return { ok: true, status: 207, text: async () => "" };
    if (method === "MKCOL") {
      dirs.add(clean);
      return { ok: true, status: 201, text: async () => "" };
    }
    if (method === "GET") {
      if (!files.has(clean)) return { ok: false, status: 404, text: async () => "" };
      return { ok: true, status: 200, text: async () => files.get(clean) };
    }
    if (method === "PUT") {
      files.set(clean, String(opts.body || ""));
      return { ok: true, status: 201, text: async () => "" };
    }
    if (method === "DELETE") {
      if (!files.has(clean)) return { ok: false, status: 404, text: async () => "" };
      files.delete(clean);
      return { ok: true, status: 204, text: async () => "" };
    }
    return { ok: false, status: 405, text: async () => "" };
  };
  return { files, dirs, fetchFn };
}

function makeDevice(glossaryInit = "[]") {
  const rows = [];
  const prefsMap = new Map([["translation.glossary", glossaryInit]]);
  const scope = {
    DeepRead: {
      log() {},
      bilingual: (zh) => zh,
      prefs: {
        get: (k) => prefsMap.get(k),
        set: (k, v) => prefsMap.set(k, v),
        json: (k, fb) => { try { return JSON.parse(prefsMap.get(k) || "") || fb; } catch { return fb; } }
      }
    },
    Zotero: { Prefs: { get: () => "" } },
    Services: {},
    console,
    URL,
    TextEncoder,
    TextDecoder,
    btoa: (s) => Buffer.from(s, "binary").toString("base64"),
    AbortController,
    crypto: globalThis.crypto
  };
  vm.createContext(scope);
  vm.runInContext(fs.readFileSync("addon/content/scripts/services/store.js", "utf8"), scope, { filename: "store.js" });
  vm.runInContext(fs.readFileSync("addon/content/scripts/services/sync.js", "utf8"), scope, { filename: "sync.js" });
  scope.DeepRead.Store.db = {
    rows,
    async queryAsync(sql, params = []) {
      const s = sql.trim();
      if (/^SELECT\s+attachment_key,\s*slot,\s*fingerprint,\s*payload,\s*updated_at\s+FROM\s+comparison_cache/i.test(s)) {
        return rows.slice().sort((a, b) => b.updated_at - a.updated_at);
      }
      if (/^INSERT\s+OR\s+REPLACE\s+INTO\s+comparison_cache/i.test(s)) {
        const [attachment_key, slot, fingerprint, payload, updated_at] = params;
        const idx = rows.findIndex((r) => r.attachment_key === attachment_key && r.slot === slot);
        const rec = { attachment_key, slot, fingerprint, payload, updated_at };
        if (idx >= 0) rows[idx] = rec; else rows.push(rec);
        return [];
      }
      if (/^UPDATE\s+comparison_cache\s+SET\s+payload=\?,\s*updated_at=\?/i.test(s)) {
        const [payload, updated_at, attachment_key, slot] = params;
        const rec = rows.find((r) => r.attachment_key === attachment_key && r.slot === slot);
        if (rec) { rec.payload = payload; rec.updated_at = updated_at; }
        return [];
      }
      return [];
    }
  };
  return { rows, prefsMap, D: scope.DeepRead };
}

const server = makeMemoryServer();
const devA = makeDevice(JSON.stringify([{ language: "zh", source: "policy", target: "策略" }]));
const devB = makeDevice("[]");

const transportA = devA.D.Sync.createWebDAVTransport({ url: "https://dav.example.com/dav", username: "u", password: "p" }, { fetchFn: server.fetchFn });
const transportB = devB.D.Sync.createWebDAVTransport({ url: "https://dav.example.com/dav", username: "u", password: "p" }, { fetchFn: server.fetchFn });

// 1. Test connection
assert.equal((await transportA.test()).ok, true);

// 2. Device A seeds page 0 (with manual edit on s1) + parse cache
devA.rows.push(
  {
    attachment_key: "1_A",
    slot: "page:0:zh",
    fingerprint: "fp123456789/modA",
    payload: JSON.stringify([{ identity: "s1", text: "A 人工校译", manual: true }, { identity: "s2", text: "A 自动译文" }]),
    updated_at: 100
  },
  {
    attachment_key: "1_A",
    slot: "parse:paddleocr:VL",
    fingerprint: "fp123456789/modA",
    payload: JSON.stringify({ version: 3, items: [{ page_idx: 0, text: "Hello" }] }),
    updated_at: 90
  },
  {
    attachment_key: "1_A",
    slot: "backup:page:0:zh",
    fingerprint: "fp123456789/modA",
    payload: JSON.stringify([]),
    updated_at: 95
  }
);

const stages = [];
const pushA = await devA.D.Sync.syncNow({ transport: transportA, onStage: (e) => stages.push(e.step) });
assert.equal(pushA.uploaded, 2); // backups must NOT sync!
assert.equal(pushA.failed, 0);
assert.ok(stages.includes(8));

// 3. Device B dry-run sees 2 downloads without writing local DB
const previewB = await devB.D.Sync.syncNow({ transport: transportB, dryRun: true });
assert.equal(previewB.toDownload, 2);
assert.equal(devB.rows.length, 0);

// 4. Device B pulls cleanly + receives glossary
const pullB = await devB.D.Sync.syncNow({ transport: transportB });
assert.equal(pullB.downloaded, 2);
assert.equal(pullB.glossaryAdded, 1);
assert.equal(devB.rows.length, 2);

// 5. Device B makes a newer edit on s1 (non-manual) and s2, plus adds s3; sync merges safely without clobbering A's manual s1!
devB.rows[0].payload = JSON.stringify([
  { identity: "s1", text: "B 自动覆盖尝试" },
  { identity: "s2", text: "B 更新的 s2" },
  { identity: "s3", text: "B 新增的 s3" }
]);
devB.rows[0].updated_at = 200;

const mergeB = await devB.D.Sync.syncNow({ transport: transportB });
assert.equal(mergeB.merged, 1);
const bPage = JSON.parse(devB.rows[0].payload);
assert.equal(bPage.find((x) => x.identity === "s1").text, "A 人工校译");
assert.equal(bPage.find((x) => x.identity === "s2").text, "B 更新的 s2");
assert.equal(bPage.find((x) => x.identity === "s3").text, "B 新增的 s3");

// 6. Device A syncs again and receives s2 + s3 while keeping manual s1 (already preserved by B's merge)
const syncA2 = await devA.D.Sync.syncNow({ transport: transportA });
assert.equal(syncA2.merged, 1);
assert.equal(syncA2.conflictsKeptManual, 0);
const aPage = JSON.parse(devA.rows.find((r) => r.slot === "page:0:zh").payload);
assert.equal(aPage.find((x) => x.identity === "s1").text, "A 人工校译");
assert.equal(aPage.find((x) => x.identity === "s2").text, "B 更新的 s2");
assert.equal(aPage.find((x) => x.identity === "s3").text, "B 新增的 s3");

// 6b. Direct local-manual vs newer remote non-manual conflict increments conflictsKeptManual and pushes manual back
const aPageRow = devA.rows.find((r) => r.slot === "page:0:zh");
aPageRow.payload = JSON.stringify([
  { identity: "s1", text: "A 最新人工校译", manual: true },
  { identity: "s2", text: "B 更新的 s2" },
  { identity: "s3", text: "B 新增的 s3" }
]);
aPageRow.updated_at = 210;
const remoteShardKey = "https://dav.example.com/dav/hand-fleet-read/papers/fp123456789/page_3A0_3Azh.json";
server.files.set(remoteShardKey, JSON.stringify({
  attachment_key: "1_B",
  slot: "page:0:zh",
  fingerprint: "fp123456789/modA",
  updated_at: 300,
  payload: JSON.stringify([
    { identity: "s1", text: "远端较新自动覆盖" },
    { identity: "s2", text: "远端更新 s2" },
    { identity: "s3", text: "B 新增的 s3" }
  ])
}));
const manifestKey = "https://dav.example.com/dav/hand-fleet-read/manifest.json";
const curManifest = JSON.parse(server.files.get(manifestKey));
curManifest.papers.fp123456789.shards["page:0:zh"].updated_at = 300;
server.files.set(manifestKey, JSON.stringify(curManifest));
const syncA3 = await devA.D.Sync.syncNow({ transport: transportA });
assert.equal(syncA3.merged, 1);
assert.equal(syncA3.conflictsKeptManual, 1);
const aPage3 = JSON.parse(aPageRow.payload);
assert.equal(aPage3.find((x) => x.identity === "s1").text, "A 最新人工校译");
assert.equal(aPage3.find((x) => x.identity === "s2").text, "远端更新 s2");
const remoteAfter = JSON.parse(JSON.parse(server.files.get(remoteShardKey)).payload);
assert.equal(remoteAfter.find((x) => x.identity === "s1").text, "A 最新人工校译");

// 7. Subsequent sync is a clean no-op
const noop = await devA.D.Sync.syncNow({ transport: transportA });
assert.equal(noop.toUpload, 0);
assert.equal(noop.toDownload, 0);
assert.equal(noop.toMerge, 0);

console.log("PASS webdavSync: transport, dry-run, sharded push/pull, backup exclusion, glossary merge, and manual-first conflict resolution passed");
