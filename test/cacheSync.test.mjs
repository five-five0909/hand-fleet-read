/* Manual sync between devices through object storage and through WebDAV, over real HTTP
 * and with a real SQLite database per device. Both must behave the same. */
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { gunzipSync } from "node:zlib";
import { DBConnection } from "./zoteroDB.mjs";
import { createWebDAV } from "./fake-webdav.mjs";
import { createOSS } from "./fake-oss.mjs";

const places = {
  async oss() {
    const server = createOSS(), port = await server.listen();
    return { server, base: "/hand-fleet-read/v2/", settings: { "sync.oss.bucket": "papers", "sync.oss.region": "cn-hangzhou", "sync.oss.accessKeyId": "LTAItest",
      "sync.oss.accessKeySecret": "s3cr3t/Key+1", "sync.oss.endpoint": `http://127.0.0.1:${port}` } };
  },
  async webdav(options) {
    const server = createWebDAV(options), port = await server.listen();
    return { server, base: "/dav/hand-fleet-read/v2/", settings: { "sync.provider": "webdav", "sync.webdav.url": `http://127.0.0.1:${port}/dav/`,
      "sync.webdav.username": "reader", "sync.webdav.password": "应用密码-123" } };
  }
};

async function device(place, settings = {}) {
  const db = DBConnection();
  const prefs = new Map(Object.entries({ "translation.glossary": "[]", ...place, ...settings }));
  const items = new Map();
  const scope = vm.createContext({
    DeepRead: {
      log() {}, bilingual: (zh) => zh, util: { attachmentKey: (item) => `${item.libraryID}_${item.key}` },
      prefs: { get: (key) => prefs.get(key), set: (key, value) => prefs.set(key, value), json: (key, fallback) => { try { return JSON.parse(prefs.get(key)) || fallback; } catch { return fallback; } } }
    },
    Zotero: { DBConnection: function () { return db; }, addShutdownListener() {},
      Items: { getByLibraryAndKeyAsync: async (library, key) => items.get(`${library}_${key}`) || null, getAsync: async (id) => items.get(id) } },
    console, crypto: globalThis.crypto, fetch, btoa, atob, TextEncoder, TextDecoder, AbortController, setTimeout, clearTimeout,
    CompressionStream, DecompressionStream, Blob, Response, Uint8Array
  });
  for (const file of ["store", "paperCache", "retry", "parallelInline", "cloudStorage", "sync"])
    vm.runInContext(fs.readFileSync(`addon/content/scripts/services/${file}.js`, "utf8"), scope, { filename: file });
  const D = scope.DeepRead;
  D.Retry.DELAYS.fill(1);
  await D.Store.init();
  return { db, prefs, items, D, sync: (options) => D.Sync.run(options),
    page: async (key, fingerprint, slot = "page:0:zh") => (await D.Store.comparisonData(key, fingerprint, slot)) };
}
const texts = (payload) => Object.fromEntries((payload?.translations ?? payload ?? []).map((row) => [row.identity, row.text]));
const FP = "aaaaaaaa11112222/one";

for (const [name, openPlace] of Object.entries(places)) {
  const { server: cloud, base, settings: place } = await openPlace();
  const cloudPaper = () => {
    const [path] = [...cloud.files.keys()].filter((name) => name.startsWith(base + "papers/"));
    return JSON.parse(gunzipSync(cloud.files.get(path)).toString("utf8"));
  };

  const A = await device(place, { "translation.glossary": JSON.stringify([{ language: "zh", source: "policy", target: "策略" }]) });
  const B = await device(place);
  A.items.set("1_PDF1", { parentItemID: 7, attachmentFilename: "a.pdf" });
  A.items.set(7, { getField: (name) => ({ title: "Federated learning with compressed updates", DOI: "10.1234/fed.1" })[name] || "", isAttachment: () => false });

  // 2. The first device uploads. Backups, local handles and text-layer stand-ins stay at home.
  await A.D.Store.saveComparisonData("1_PDF1", FP, "page:0:zh", [{ identity: "s1", contract: "[]", text: "甲" }, { identity: "s2", contract: "[]", text: "乙" }]);
  await A.D.Store.saveComparisonData("1_PDF1", FP, "parse:paddleocr:VL", { version: 3, items: [{ page_idx: 0, text: "Hello" }], downloadJob: { url: "https://private.example/x" } });
  await A.D.Store.saveComparisonData("1_PDF1", FP, "range-parse:paddleocr:VL:0", { items: [] });
  await A.D.Store.saveComparisonData("1_PDF1", FP, "parse:mineru", { version: 3, items: [], fallback: true });
  await A.D.Store.saveComparisonData("1_PDF1", FP, "backup:page:0:zh", [{ identity: "s1", text: "旧" }]);
  await A.D.Store.saveComparisonData("1_PDF1", FP, "mineru-download:0:1", { token: "secret" });
  const preview = await A.sync({ dryRun: true });
  assert.equal(preview.toUpload, 1);
  assert.ok(!cloud.files.size, "a preview writes nothing");
  const up = await A.sync();
  assert.deepEqual([up.uploaded, up.downloaded, up.failures.length], [1, 0, 0]);
  const stored = cloudPaper();
  assert.deepEqual(Object.keys(stored.copies.aaaaaaaa11112222.slots), ["page:0:zh", "parse:paddleocr:VL"]);
  assert.ok(!JSON.stringify(stored).includes("private.example"));
  assert.ok(!JSON.stringify(stored).includes("1_PDF1"), "no Zotero keys in the cloud");
  assert.ok(stored.aliases.includes("doi:10.1234/fed.1"));

  // 3. A second run has nothing to do and asks for the index and the glossary only.
  cloud.requests.length = 0;
  assert.equal((await A.sync()).total, 0);
  assert.deepEqual(cloud.requests, [`GET ${base}index.json`, `GET ${base}glossary.json`]);

  // 4. Another device, another Zotero library, the same PDF: everything is there.
  const down = await B.sync();
  assert.deepEqual([down.downloaded, down.uploaded, down.pages, down.glossary], [1, 0, 1, 1]);
  assert.deepEqual(texts(await B.page("5_OTHER", FP)), { s1: "甲", s2: "乙" });
  assert.equal((await B.page("5_OTHER", FP, "parse:paddleocr:VL")).items[0].text, "Hello");
  assert.ok(B.prefs.get("cache.revision"), "open readers are told to reload");
  assert.equal((await B.D.Store.listCachedPapers())[0].title, "Federated learning with compressed updates");
  assert.equal((await B.D.Store.pruneOrphanCache()).removedPapers, 0, "cloud papers without a local PDF are kept");
  // ... and found for another file of that paper through its DOI.
  const link = await B.D.Papers.link(["doi:10.1234/fed.1", "pdf:bbbbbbbb33334444"]);
  assert.equal((await B.D.Papers.translations(link, "bbbbbbbb33334444/x", "zh")).length, 2);
  assert.equal((await B.sync()).total, 1, "the new name of the paper is worth sharing");
  assert.equal((await B.sync()).total, 0);

  // 5. Both devices work on the page: merged by passage. A reviewed passage beats a newer machine one.
  const saved = await A.page("1_PDF1", FP);
  await A.D.Store.mergeComparisonTranslations("1_PDF1", FP, "page:0:zh", [{ identity: "s1", contract: "[]", text: "甲（校）", manual: true }], saved, { review: true });
  await new Promise((resolve) => setTimeout(resolve, 5));
  await B.D.Store.mergeComparisonTranslations("5_OTHER", FP, "page:0:zh",
    [{ identity: "s1", contract: "[]", text: "甲（机器新）" }, { identity: "s3", contract: "[]", text: "丙" }], await B.page("5_OTHER", FP));
  await A.sync();
  const both = await B.sync();
  assert.equal(both.kept, 0, "B took over the reviewed passage");
  await A.sync();
  const wanted = { s1: "甲（校）", s2: "乙", s3: "丙" };
  assert.deepEqual(texts(await A.page("1_PDF1", FP)), wanted);
  assert.deepEqual(texts(await B.page("5_OTHER", FP)), wanted);
  assert.equal((await A.sync()).total + (await B.sync()).total, 0, "both devices agree and stop");

  // 6. Taking the correction back is newer than the correction.
  const corrected = await A.page("1_PDF1", FP);
  await A.D.Store.mergeComparisonTranslations("1_PDF1", FP, "page:0:zh", [{ identity: "s1", contract: "[]", text: "甲", undone: true }], corrected, { review: true });
  await A.sync(); await B.sync();
  assert.equal(texts(await B.page("5_OTHER", FP)).s1, "甲");

  // 7. A retranslation replaces the old text everywhere; the old copy on B cannot bring it back.
  const reset = await A.D.Store.restartComparisonTranslations("1_PDF1", FP, "zh", [0], "", true, { layout: "mineru" });
  await B.D.Store.mergeComparisonTranslations("5_OTHER", FP, "page:0:zh", [], await B.page("5_OTHER", FP));
  await A.D.Store.mergeComparisonTranslations("1_PDF1", FP, "page:0:zh", [{ identity: "s1", contract: "[]", text: "新甲" }], reset);
  await B.sync(); await A.sync(); await B.sync();
  assert.deepEqual(texts(await A.page("1_PDF1", FP)), { s1: "新甲" });
  assert.deepEqual(texts(await B.page("5_OTHER", FP)), { s1: "新甲" });
  assert.equal((await B.page("5_OTHER", FP)).layout, "mineru", "the page keeps the parser it was made with");
  assert.equal((await A.page("1_PDF1", FP)).generation, reset.generation, "an open reader can go on after a sync");

  // 7b. Going back to the version before a retranslation also holds after a sync in between.
  await A.D.Store.restartComparisonTranslations("1_PDF1", FP, "zh", [0], "", true);
  await A.sync(); await B.sync();
  assert.deepEqual(texts(await B.page("5_OTHER", FP)), {});
  await A.D.Store.restoreComparisonBackup("1_PDF1", FP, "page:0:zh");
  await A.sync(); await B.sync(); await A.sync();
  assert.deepEqual(texts(await A.page("1_PDF1", FP)), { s1: "新甲" });
  assert.deepEqual(texts(await B.page("5_OTHER", FP)), { s1: "新甲" });

  // 8. Two devices writing at once: the second notices and merges instead of overwriting.
  await A.D.Store.mergeComparisonTranslations("1_PDF1", FP, "page:0:zh", [{ identity: "a", contract: "[]", text: "A 的新段" }], await A.page("1_PDF1", FP));
  await B.D.Store.mergeComparisonTranslations("5_OTHER", FP, "page:0:zh", [{ identity: "b", contract: "[]", text: "B 的新段" }], await B.page("5_OTHER", FP));
  await Promise.all([A.sync(), B.sync()]);
  // Without a server-side lock the index can briefly name the other upload. Nothing is lost locally,
  // so the devices agree after at most two more rounds, whatever the order of the writes was.
  let rounds = 0;
  while ((await A.sync()).total + (await B.sync()).total) assert.ok(++rounds <= 3, "the devices must settle");
  if (process.env.SHOW_ROUNDS) console.log("rounds", rounds);
  for (const [dev, key] of [[A, "1_PDF1"], [B, "5_OTHER"]])
    assert.deepEqual(texts(await dev.page(key, FP)), { s1: "新甲", a: "A 的新段", b: "B 的新段" });

  // 9. A lost index is rebuilt; a damaged paper file is reported and never overwritten.
  cloud.files.delete(base + "index.json");
  assert.equal((await A.sync()).failures.length, 0);
  assert.ok(cloud.files.has(base + "index.json"));
  const [paperFile] = [...cloud.files.keys()].filter((name) => name.startsWith(base + "papers/"));
  const good = cloud.files.get(paperFile), bad = Buffer.from("not gzip, not JSON");
  cloud.files.set(paperFile, bad);
  await A.D.Store.mergeComparisonTranslations("1_PDF1", FP, "page:0:zh", [{ identity: "c", contract: "[]", text: "又一段" }], await A.page("1_PDF1", FP));
  const damaged = await A.sync();
  assert.equal(damaged.failures.length, 1);
  assert.equal(cloud.files.get(paperFile), bad);
  cloud.files.set(paperFile, good);
  assert.equal((await A.sync()).uploaded, 1);

  // 10. Short outages are retried; wrong credentials stop the run; Stop is respected.
  let busy = 2;
  cloud.fail = () => (busy-- > 0 ? 503 : 0);
  await B.sync();
  assert.ok(texts(await B.page("5_OTHER", FP)).c);
  cloud.fail = () => 403;
  await assert.rejects(B.sync(), /403/);
  cloud.fail = null;
  const stop = new AbortController(); stop.abort();
  await assert.rejects(B.sync({ signal: stop.signal }), { name: "AbortError" });
  assert.equal((await B.sync()).total, 0, "a failed run does not block the next");

  // 11. Two papers in the cloud turn out to be one: they are joined, nothing is lost.
  const C = await device(place), other = "cccccccc55556666/x";
  await C.D.Papers.link(["pdf:cccccccc55556666"], { title: "copy" });
  await C.D.Store.saveComparisonData("1_C", other, "page:4:zh", [{ identity: "z", contract: "[]", text: "另一份 PDF" }]);
  await C.sync();
  assert.equal(Object.keys(JSON.parse(cloud.files.get(base + "index.json")).papers).length, 2);
  await C.D.Papers.link(["doi:10.1234/fed.1", "pdf:cccccccc55556666"]);
  await C.sync();
  assert.equal(Object.keys(JSON.parse(cloud.files.get(base + "index.json")).papers).length, 1);
  assert.equal([...cloud.files.keys()].filter((name) => name.startsWith(base + "papers/")).length, 1);
  await B.sync();
  assert.deepEqual(texts(await B.page("9_Z", other, "page:4:zh")), { z: "另一份 PDF" });
  assert.equal((await A.sync()).failures.length + (await B.sync()).failures.length + (await C.sync()).failures.length, 0);

  // 12. Selected papers only; matched by DOI before the PDF was ever opened.
  const E = await device(place);
  E.items.set(3, { getField: (name) => (name === "DOI" ? "10.1234/FED.1" : ""), isAttachment: () => false });
  const one = await E.D.Sync.syncItems([{ libraryID: 1, key: "NEW", parentItemID: 3 }]);
  assert.equal(one.downloaded, 1);
  await assert.rejects(E.D.Sync.syncItems([{ libraryID: 1, key: "LOOSE" }]), /先打开/);

  cloud.server.close();

  console.log("  " + name + " ok");
}

// 13. A server without ETags cannot refuse a late write. The devices still agree after the next round.
{
  const { server: plain, settings } = await places.webdav({ etags: false });
  const X = await device(settings), Y = await device(settings);
  for (const [dev, id] of [[X, "x"], [Y, "y"]])
    await dev.D.Store.saveComparisonData("1_" + id.toUpperCase(), FP, "page:0:zh", [{ identity: id, contract: "[]", text: id }]);
  for (const dev of [X, Y]) await dev.D.Papers.link(["pdf:aaaaaaaa11112222"]);
  await Promise.all([X.sync(), Y.sync()]);
  for (let round = 0; round < 2; round++) for (const dev of [X, Y]) await dev.sync();
  assert.deepEqual(texts(await X.page("1_X", FP)), { x: "x", y: "y" });
  assert.deepEqual(texts(await Y.page("1_Y", FP)), { x: "x", y: "y" });
  assert.equal((await X.sync()).total + (await Y.sync()).total, 0);
  plain.server.close();
}
console.log("PASS cacheSync (OSS and WebDAV): upload, other device, other PDF, merge, review, retranslation, races, damage, retry, joining papers");
