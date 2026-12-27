/* Sync between devices, by hand and automatic, through object storage and through WebDAV, over real HTTP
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
  const items = new Map(), observers = [], toasts = [];
  const setPref = (key, value) => { prefs.set(key, value); for (const [name, fn] of observers) if (name === "deepread." + key) fn(); };
  const scope = vm.createContext({
    DeepRead: {
      log() {}, bilingual: (zh) => zh, Toast: { show: (_doc, text) => toasts.push(text) }, util: { attachmentKey: (item) => `${item.libraryID}_${item.key}` },
      prefs: { get: (key) => prefs.get(key), set: setPref, json: (key, fallback) => { try { return JSON.parse(prefs.get(key)) || fallback; } catch { return fallback; } } }
    },
    Zotero: { DBConnection: function () { return db; }, addShutdownListener() {},
      Prefs: { registerObserver: (name, fn) => observers.push([name, fn]), unregisterObserver: (id) => { observers[id - 1] = ["", null]; } },
      Items: { getByLibraryAndKeyAsync: async (library, key) => items.get(`${library}_${key}`) || null, getAsync: async (id) => items.get(id) } },
    console, crypto: globalThis.crypto, fetch, btoa, atob, TextEncoder, TextDecoder, AbortController, setTimeout, clearTimeout,
    CompressionStream, DecompressionStream, Blob, Response, Uint8Array
  });
  for (const file of ["store", "paperCache", "editions", "retry", "parallelInline", "cloudStorage", "sync", "autoSync"])
    vm.runInContext(fs.readFileSync(`addon/content/scripts/services/${file}.js`, "utf8"), scope, { filename: file });
  const D = scope.DeepRead;
  D.Retry.DELAYS.fill(1);
  await D.Store.init();
  return { db, prefs, setPref, toasts, items, D, sync: (options) => D.Sync.run(options),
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
  await A.D.Store.mergeComparisonTranslations("1_PDF1", FP, "page:0:zh", [{ identity: "s1", contract: "[ ]", text: "新甲" }], reset); // not as long as before: within one second a sync goes by the size
  await B.sync(); await A.sync(); await B.sync();
  assert.deepEqual(texts(await A.page("1_PDF1", FP)), { s1: "新甲" });
  assert.deepEqual(texts(await B.page("5_OTHER", FP)), { s1: "新甲" });
  assert.equal((await B.page("5_OTHER", FP)).layout, "mineru", "the page keeps the parser it was made with");
  assert.equal((await A.page("1_PDF1", FP)).generation, reset.generation, "an open reader can go on after a sync");

  // 7b. Going back to the version before a retranslation also holds after a sync in between.
  await A.D.Store.restartComparisonTranslations("1_PDF1", FP, "zh", [0], "", true, { finished: true });
  await A.sync(); await B.sync();
  assert.deepEqual(texts(await B.page("5_OTHER", FP)), {});
  await A.D.Store.restoreComparisonBackup("1_PDF1", FP, "page:0:zh");
  await A.sync(); await B.sync(); await A.sync();
  assert.deepEqual(texts(await A.page("1_PDF1", FP)), { s1: "新甲" });
  assert.deepEqual(texts(await B.page("5_OTHER", FP)), { s1: "新甲" });

  // 7c. Corrected on one device while another, not synced yet, retranslates the page: the correction stays, on every device.
  {
    const save = (d, key, rows, options) => d.page(key, FP, "page:4:zh").then((page) => d.D.Store.mergeComparisonTranslations(key, FP, "page:4:zh", rows, page, options));
    const line = (identity, text, more) => ({ identity, contract: "[]", text, ...more });
    await save(A, "1_PDF1", [line("m", "机器一"), line("n", "机器二")]);
    await A.sync(); await B.sync();
    await save(A, "1_PDF1", [line("m", "手工改过的一句", { manual: true })], { review: true });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await B.D.Store.restartComparisonTranslations("5_OTHER", FP, "zh", [4], "", true);
    await save(B, "5_OTHER", [line("m", "重新翻译的第一句"), line("n", "重新翻译的第二句")]);
    await A.sync(); await B.sync(); await A.sync();
    for (const page of [await A.page("1_PDF1", FP, "page:4:zh"), await B.page("5_OTHER", FP, "page:4:zh")])
      assert.deepEqual(texts(page), { m: "手工改过的一句", n: "重新翻译的第二句" }, "a correction outlives a retranslation elsewhere");
  }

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
// 14. Automatic sync: nothing in manual mode, then on start, on opening, after a change and on closing.
{
  const { server: cloud, settings } = await places.oss();
  const until = async (fn, what) => { for (let i = 0; i < 400; i++) { if (await fn()) return; await new Promise((resolve) => setTimeout(resolve, 5)); } assert.fail("timed out: " + what); };
  const later = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const fast = async (more = {}) => {
    const dev = await device(settings, more);
    Object.assign(dev.D.AutoSync.TIMES, { start: 5, quiet: 60, close: 5, retry: [150, 150, 150] });
    return dev;
  };
  const save = (dev, key, text, at = 0) => dev.D.Store.saveComparisonData(key, FP, "page:0:zh", [{ identity: "s1", contract: "[]", text, at: at || Date.now() }]);
  const idle = (dev) => until(() => !dev.D.Sync.running, "idle");

  const X = await fast({ "sync.mode": "manual" });
  X.D.AutoSync.start();
  await save(X, "1_X", "甲");
  await X.D.AutoSync.opened(await X.D.Papers.link(["pdf:aaaaaaaa11112222"]));
  X.D.AutoSync.closed(FP);
  await later(150);
  assert.equal(cloud.requests.length, 0, "manual: nothing is sent by itself");

  X.setPref("sync.mode", "auto");
  await until(() => cloud.files.size >= 2, "switching it on syncs what is there");
  await idle(X);
  assert.match(X.D.AutoSync.status(), /已自动同步/);

  // Automatic is the default, but without an account of the user's own nothing happens.
  const N = await device({}, { "sync.mode": "auto" });
  N.D.AutoSync.start(); await save(N, "1_N", "甲");
  assert.equal(N.D.AutoSync.enabled(), false);
  assert.match(fs.readFileSync("addon/prefs.js", "utf8"), /sync\.mode", "auto"/);

  // Start: another computer has everything without a click.
  const Y = await fast({ "sync.mode": "auto" });
  Y.D.AutoSync.start();
  await until(async () => texts(await Y.page("5_Y", FP)).s1 === "甲", "start fetches");
  await idle(Y);

  // Several changes in a row are one upload, after a pause; closing does not wait for the pause.
  X.D.AutoSync.TIMES.quiet = 100;
  const puts = () => cloud.requests.filter((line) => line.startsWith("PUT") && line.includes("papers/")).length;
  const before = puts();
  for (const text of ["乙", "丙", "丁"]) { await save(X, "1_X", text); await later(20); }
  assert.equal(puts(), before, "not while changes keep coming");
  await until(() => puts() > before, "upload after a pause");
  await idle(X); await later(150);
  assert.equal(puts(), before + 1);
  X.D.AutoSync.TIMES.quiet = 60e3;
  await save(X, "1_X", "戊戊");
  X.D.AutoSync.closed(FP);
  await until(() => puts() === before + 2, "upload on closing");
  await idle(X);

  // Opening: what the other computer did is there when the promise resolves; the next look comes later.
  const id = await Y.D.Papers.link(["pdf:aaaaaaaa11112222"]);
  await Y.D.AutoSync.opened(id);
  assert.equal(texts(await Y.page("5_Y", FP)).s1, "戊戊");
  cloud.requests.length = 0;
  await Y.D.AutoSync.opened(id);
  assert.equal(cloud.requests.length, 0);
  // A download alone does not count as a change to upload.
  await later(150);
  assert.equal(cloud.requests.length, 0, "no echo");

  // Failure: told once, nothing lost, tried again by itself.
  cloud.fail = () => 403;
  Y.D.AutoSync.TIMES.quiet = 5;
  await save(Y, "5_Y", "己己己");
  await until(() => /失败/.test(Y.D.AutoSync.status()), "failure is shown");
  await later(400);
  assert.equal(Y.toasts.length, 1, "one notice, not one per attempt");
  cloud.fail = null;
  await until(() => /已自动同步/.test(Y.D.AutoSync.status()), "recovers by itself");
  await X.sync();
  assert.equal(texts(await X.page("1_X", FP)).s1, "己己己");

  // A click during an automatic run is served, not refused; the automatic part is not forgotten.
  let hold; const held = new Promise((resolve) => { hold = resolve; });
  X.D.AutoSync.TIMES.quiet = 5;
  const open = X.D.CloudStorage.open;
  X.D.CloudStorage.open = (...args) => { const t = open(...args); X.D.CloudStorage.open = open;
    return { ...t, get: (path, signal) => new Promise((resolve, reject) => { hold(); signal.addEventListener("abort", () => reject(Object.assign(new Error("Aborted"), { name: "AbortError" }))); }) }; };
  await save(X, "1_X", "庚庚");
  await held;
  assert.equal((await X.sync()).uploaded, 1);
  assert.equal(X.toasts.length, 0);

  // A translation saved while its paper is being uploaded goes up with the next sync.
  X.D.AutoSync.TIMES.quiet = 60e3;
  await save(X, "1_X", "先写的一段");
  X.D.CloudStorage.open = (...args) => { const t = open(...args); X.D.CloudStorage.open = open;
    return { ...t, put: async (path, ...rest) => { const ok = await t.put(path, ...rest); if (path.startsWith("papers/")) await save(X, "1_X", "上传途中写的一段"); return ok; } }; };
  await X.sync();
  assert.equal((await X.sync()).uploaded, 1);
  await Y.sync();
  assert.equal(texts(await Y.page("5_Y", FP)).s1, "上传途中写的一段");

  // Switching it off and closing the plugin end it.
  X.setPref("sync.mode", "manual");
  await later(30); cloud.requests.length = 0;
  await save(X, "1_X", "辛"); await later(60);
  assert.equal(cloud.requests.length, 0);
  Y.D.AutoSync.TIMES.quiet = 20;
  await save(Y, "5_Y", "壬");
  await Y.D.AutoSync.stop(); await later(60);
  assert.equal(cloud.requests.length, 0);
  cloud.server.close();
  console.log("  automatic ok");
}

// An AI outline travels with the paper, by hand and automatically; the newer one wins.
for (const [name, openPlace] of Object.entries(places)) {
  const { server: cloud, settings: place } = await openPlace();
  const outline = (t) => ({ v: 1, language: "zh", nodes: [{ t, n: "1", z: "引言", l: 1, p: 0, x: 1, y: 2 }] });
  const first = await device(place), second = await device(place);
  const read = async (d, key) => (await d.page(key, FP, "outline:zh"))?.nodes[0].t;
  await first.D.Store.saveComparisonData("1_PDF1", FP, "outline:zh", outline("Introduction"));
  const age = (d, seconds) => d.db.queryAsync("UPDATE comparison_cache SET updated_at=updated_at-? WHERE slot=?", [seconds, "outline:zh"]);
  await age(first, 20);
  assert.equal((await first.sync()).uploaded, 1);
  await second.sync();
  assert.equal(await read(second, "5_OTHER"), "Introduction");
  assert.ok(second.prefs.get("cache.revision"), "an open sidebar is told to look again");
  await second.D.Store.saveComparisonData("5_OTHER", FP, "outline:zh", outline("Second"));
  await age(second, 10);
  await second.sync();
  await first.sync();
  assert.equal(await read(first, "1_PDF1"), "Second");
  // Saving one starts the automatic upload.
  first.setPref("sync.mode", "auto");
  first.D.AutoSync.TIMES.quiet = 10;
  await first.D.Store.saveComparisonData("1_PDF1", FP, "outline:zh", { ...outline("Third"), native: true });
  await new Promise((resolve) => setTimeout(resolve, 300));
  await second.sync();
  assert.equal(await read(second, "5_OTHER"), "Third");
  await first.D.AutoSync.stop();
  cloud.server.close();
  console.log(`  outline ${name} ok`);
}
// The edition the user chose, all editions and who wrote what travel with the paper; the later choice counts.
for (const [name, openPlace] of Object.entries(places)) {
  const { server: cloud, settings: place } = await openPlace();
  const own = { "cache.separateModels": true }, old = ":profile:old", fresh = ":profile:new", other = ":profile:third";
  const first = await device(place, own), second = await device(place, own);
  const P1 = { key: "1_PDF1" }, P2 = { key: "5_OTHER" }, shown = (d, p) => d.D.Editions.resolve(p, FP, "zh");
  const page = (d, key, index, suffix, by) => d.D.Store.saveComparisonData(key, FP, `page:${index}:zh${suffix}`, [{ identity: "s", contract: "[]", text: suffix, at: 5, by }]);
  for (const index of [0, 1, 2]) await page(first, "1_PDF1", index, old, "alpha");
  await page(first, "1_PDF1", 0, fresh, "beta");
  await first.sync(); await second.sync();
  assert.equal(await shown(second, P2), old, "nothing chosen: the fullest");
  const age = (d, seconds) => d.db.queryAsync("UPDATE comparison_cache SET updated_at=updated_at-? WHERE slot=?", [seconds, "edition:zh"]);
  await first.D.Store.saveComparisonData("1_PDF1", FP, "edition:zh", { current: fresh, at: 100, bases: { [fresh]: { to: old, at: 100 } } });
  await age(first, 20);
  assert.equal((await first.sync()).uploaded, 1);
  const down = await second.sync();
  assert.deepEqual([down.downloaded, down.pages], [1, 0], "a choice is not a page");
  assert.equal(await shown(second, P2), fresh);
  assert.deepEqual([...(await second.D.Editions.shown(P2, FP, "zh")).bases], [old]);
  assert.equal((await second.page("5_OTHER", FP, "page:0:zh" + fresh))[0].by, "beta");
  // Both choose before they sync.
  await page(second, "5_OTHER", 0, other, "gamma");
  await second.D.Editions.choose(P2, FP, "zh", other);
  await new Promise((resolve) => setTimeout(resolve, 5));
  await first.D.Editions.choose(P1, FP, "zh", old);
  for (let round = 0; round < 2; round++) for (const d of [first, second]) await d.sync();
  assert.equal(await shown(first, P1), old);
  assert.equal(await shown(second, P2), old, "the later choice");
  assert.equal(await second.D.Editions.base(P2, FP, "zh", fresh), old);
  assert.equal((await first.sync()).total + (await second.sync()).total, 0, "and they stop");
  cloud.server.close();
  console.log(`  editions ${name} ok`);
}
console.log("PASS cacheSync (OSS and WebDAV): upload, other device, other PDF, merge, review, retranslation, races, damage, retry, joining papers");
