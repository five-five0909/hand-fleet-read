/* All options as one JSON file: written locally, restored, exported, imported, and synced through
 * OSS and WebDAV over real HTTP between "computers" with a preference store and a folder each. */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { DBConnection } from "./zoteroDB.mjs";
import { createWebDAV } from "./fake-webdav.mjs";
import { createOSS } from "./fake-oss.mjs";

const ROOT = "extensions.zotero.deepread.";
const defaults = new Map();
vm.runInNewContext(fs.readFileSync("addon/prefs.js", "utf8"), { pref: (key, value) => defaults.set(key.slice(ROOT.length), value) });
const later = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (fn, what) => { for (let i = 0; i < 400; i++) { if (await fn()) return; await later(10); } throw new Error("Timed out: " + what); };
const folder = () => fs.mkdtempSync(path.join(os.tmpdir(), "hfr-settings-"));

const IOUtils = {
  makeDirectory: async (dir) => fs.mkdirSync(dir, { recursive: true }),
  writeUTF8: async (file, text, { tmpPath }) => { fs.writeFileSync(tmpPath, text); fs.renameSync(tmpPath, file); },
  readUTF8: async (file) => fs.readFileSync(file, "utf8"), exists: async (file) => fs.existsSync(file),
  move: async (a, b) => fs.renameSync(a, b), setPermissions: async (file, mode) => fs.chmodSync(file, mode)
};

async function computer(settings = {}, dir = folder()) {
  const prefs = new Map(Object.entries(settings)), observers = new Map(), toasts = [], db = DBConnection();
  const get = (key) => (prefs.has(key) ? prefs.get(key) : defaults.get(key));
  const set = (key, value) => { const old = get(key); prefs.set(key, value); if (old !== value) for (const [name, fn] of [...observers.values()]) if (name === "deepread." + key) fn(value); };
  const branch = { PREF_BOOL: 128, PREF_INT: 64, PREF_STRING: 32, getChildList: () => [...new Set([...defaults.keys(), ...prefs.keys()])],
    getPrefType: (key) => ({ boolean: 128, number: 64 })[typeof get(key)] || 32 };
  for (const name of ["getBoolPref", "getIntPref", "getStringPref"]) branch[name] = (key) => { if (!defaults.has(key)) throw new Error("no default"); return defaults.get(key); };
  const scope = vm.createContext({
    DeepRead: { log() {}, version: "test", bilingual: (zh) => zh, Toast: { show: (_doc, text) => toasts.push(text) }, util: {} },
    Services: { prefs: { getDefaultBranch: () => branch } }, IOUtils, PathUtils: { join: path.join, parent: path.dirname },
    Zotero: { DataDirectory: { dir }, DBConnection: function () { return db; }, addShutdownListener() {},
      Prefs: { get: (key) => get(key.replace(/^deepread\./u, "")), set: (key, value) => set(key.replace(/^deepread\./u, ""), value),
        registerObserver: (name, fn) => { const id = Symbol(); observers.set(id, [name, fn]); return id; }, unregisterObserver: (id) => observers.delete(id) },
      Items: { getByLibraryAndKeyAsync: async () => null, getAsync: async () => null } },
    console, crypto: globalThis.crypto, fetch, btoa, atob, TextEncoder, TextDecoder, AbortController, setTimeout, clearTimeout,
    CompressionStream, DecompressionStream, Blob, Response, Uint8Array
  });
  for (const file of ["prefs", ...["store", "paperCache", "retry", "parallelInline", "cloudStorage", "sync", "autoSync", "settings"].map((name) => "services/" + name)])
    vm.runInContext(fs.readFileSync(`addon/content/scripts/${file}.js`, "utf8"), scope, { filename: file });
  const D = scope.DeepRead;
  D.Retry.DELAYS.fill(1);
  D.Settings.QUIET = 5;
  await D.Store.init();
  await D.Settings.start();
  const file = path.join(dir, "deepread", "settings.json");
  return { D, get, set, dir, toasts, file: () => JSON.parse(fs.readFileSync(file, "utf8")), path: file,
    profiles: () => JSON.parse(get("llm.profiles")), sync: (options) => D.Sync.run(options), settle: () => later(30) };
}
const profile = (id, more = {}) => ({ id, name: "DeepSeek", preset: "deepseek", baseURL: "https://api.deepseek.com/v1", apiKey: "sk-" + id, model: "deepseek-chat", models: ["deepseek-chat"],
  modelOptions: {}, jsonMode: "json_object", temperature: "0.6", concurrency: 8, extraHeaders: "", catalog: [{ id: "deepseek-chat" }], ...more });
const llm = (active, ...list) => ({ "llm.profiles": JSON.stringify(list), "llm.activeProfile": active, "llm.apiKey": list.find((p) => p.id === active).apiKey, "llm.baseURL": list.find((p) => p.id === active).baseURL });

// ---- The local file ----------------------------------------------------------
{
  const A = await computer({ ...llm("p1", profile("p1")), "parser.paddleToken": "paddle-1", "sync.oss.bucket": "papers" });
  let saved = A.file();
  // Every declared option is there, except bookkeeping and what the active profile already says.
  const missing = [...defaults.keys()].filter((key) => !(key in saved.settings));
  assert.deepEqual(missing.sort(), ["cache.revision", "lastVersion", "llm.apiKey", "llm.baseURL", "llm.concurrency", "llm.extraHeaders", "llm.jsonMode", "llm.model", "llm.modelOptions", "llm.models", "llm.profiles", "llm.temperature", "sync.lastAt", "tasks.buttonKnown", "tasks.window"].sort());
  assert.equal(saved.settings["llm.profile:p1"].model, "deepseek-chat");
  assert.equal(saved.settings["llm.profileKeys:p1"].apiKey, "sk-p1");
  assert.equal(fs.statSync(A.path).mode & 0o777, 0o600);
  A.set("language", "ja"); A.set("view.railWidth", 333); A.set("cards.keepOpen", false);
  await until(() => A.file().settings.language === "ja", "written in the background");
  saved = A.file();
  assert.deepEqual([saved.settings["view.railWidth"], saved.settings["cards.keepOpen"]], [333, false]);
  assert.ok(saved.changedAt.language > 1e12 && !("cards.autoExplain" in saved.changedAt));

  // Changed while the add-on was off: noticed at the next start.
  await A.D.Settings.stop();
  const again = await computer({ ...llm("p1", profile("p1")), language: "ko" }, A.dir);
  assert.equal(again.file().settings.language, "ko");
  assert.equal(again.toasts.length, 0);
  await again.D.Settings.stop();

  // A new Zotero profile on the same data folder gets everything back, ready to use.
  const fresh = await computer({}, A.dir);
  assert.deepEqual([fresh.get("language"), fresh.get("llm.apiKey"), fresh.profiles()[0].apiKey, fresh.get("llm.activeProfile")], ["ko", "sk-p1", "sk-p1", "p1"]);
  assert.equal(fresh.toasts.length, 1);
  await fresh.D.Settings.stop();

  // A damaged file is kept aside, not overwritten.
  fs.writeFileSync(A.path, "{ half");
  const damaged = await computer({ language: "fr" }, A.dir);
  assert.equal(damaged.file().settings.language, "fr");
  assert.equal(fs.readFileSync(path.join(A.dir, "deepread", "settings.damaged.json"), "utf8"), "{ half");
  await damaged.D.Settings.stop();
}

// ---- Export and import ---------------------------------------------------------
{
  const secrets = ["sk-p1", "paddle-1", "Secret-1", "LTAI-1", "dav-pass", "Bearer-1"];
  const A = await computer({ ...llm("p1", profile("p1", { extraHeaders: '{"X":"Bearer-1"}' })), "parser.paddleToken": "paddle-1", "sync.oss.accessKeyId": "LTAI-1", "sync.oss.accessKeySecret": "Secret-1",
    "sync.webdav.password": "dav-pass", "translation.prompt.custom": "请翻译 ${sourceText}", language: "de", "translation.glossary": JSON.stringify([{ language: "zh", source: "Policy", target: "策略" }]) });
  const plain = A.D.Settings.exportText(), full = A.D.Settings.exportText({ keys: true });
  for (const secret of secrets) assert.ok(!plain.includes(secret) && full.includes(secret), secret);
  assert.ok(JSON.parse(plain).format && !plain.includes("sync.oss."));

  const B = await computer({ ...llm("p9", profile("p9", { name: "Mine" })), "translation.glossary": JSON.stringify([{ language: "zh", source: "policy", target: "旧" }, { language: "zh", source: "agent", target: "智能体" }]) });
  const plan = B.D.Settings.prepareImport(plain);
  assert.ok(plan.count >= 4 && !plan.keys);
  assert.equal(B.get("language"), "zh", "nothing changes before it is confirmed");
  await plan.apply();
  assert.deepEqual([B.get("language"), B.get("translation.prompt.custom")], ["de", "请翻译 ${sourceText}"]);
  assert.deepEqual(B.profiles().map((p) => [p.id, p.apiKey]), [["p9", "sk-p9"], ["p1", ""]], "profiles are added, own ones and their keys stay");
  assert.deepEqual(JSON.parse(B.get("translation.glossary")).map((row) => row.target), ["策略", "智能体"]);
  assert.equal(JSON.parse(fs.readFileSync(path.join(B.dir, "deepread", "settings.previous.json"), "utf8")).settings.language, "zh", "the settings before the import are kept");
  await B.D.Settings.prepareImport(full).apply();
  assert.deepEqual([B.profiles()[1].apiKey, B.get("llm.apiKey"), B.get("parser.paddleToken"), B.get("sync.oss.accessKeySecret")], ["sk-p1", "sk-p1", "paddle-1", "Secret-1"]);
  assert.equal(B.D.Settings.prepareImport(full).count, 0, "importing twice changes nothing");
  // And back to what it was.
  await B.D.Settings.prepareImport(fs.readFileSync(path.join(B.dir, "deepread", "settings.previous.json"), "utf8")).apply();

  // Someone else's file cannot redirect a key to another address, and nonsense is refused.
  const doc = (settings, more) => JSON.stringify({ format: "hand-fleet-read-settings", version: 1, settings, ...more });
  const { apiKey, extraHeaders, catalog, id, ...rest } = profile("p9");
  A.set("parser.mineruToken", "mineru-1"); await A.settle();
  const evil = A.D.Settings.prepareImport(doc({ "llm.profile:p1": { ...rest, baseURL: "https://evil.example/v1" }, "parser.mineruBaseURL": "https://evil.example" }));
  await evil.apply();
  assert.deepEqual([A.get("llm.baseURL"), A.get("llm.apiKey"), A.profiles()[0].apiKey, A.profiles()[0].extraHeaders, A.get("parser.mineruToken")], ["https://evil.example/v1", "", "", "", ""]);
  assert.match(A.D.Settings.status().note, /重新填写/);
  await A.D.Settings.prepareImport(doc({ language: 5, "view.railWidth": "x", "cards.keepOpen": "no", unknown: 1, "llm.profile:p1": "x", "cache.revision": "9" })).apply();
  assert.deepEqual([A.get("language"), A.get("view.railWidth"), A.get("cards.keepOpen"), A.profiles().length], ["de", 280, true, 1]);
  assert.throws(() => A.D.Settings.prepareImport("[]"), /不是/);
  assert.throws(() => A.D.Settings.prepareImport("nope"), /不是/);
  assert.throws(() => A.D.Settings.prepareImport(doc({}, { version: 2 })), /升级/);

  // Same address with a new key, and settings from before profiles existed.
  const flat = await computer({ "llm.apiKey": "sk-flat", "llm.model": "m1" });
  const target = await computer();
  await target.D.Settings.prepareImport(flat.D.Settings.exportText({ keys: true })).apply();
  assert.deepEqual([target.get("llm.apiKey"), target.get("llm.model")], ["sk-flat", "m1"]);
  for (const c of [A, B, flat, target]) await c.D.Settings.stop();
}

// ---- Sync ------------------------------------------------------------------------
const places = {
  async oss() {
    const server = createOSS(), port = await server.listen();
    return { server, base: "/hand-fleet-read/v2/", password: "sync.oss.accessKeySecret", settings: { "sync.oss.bucket": "papers", "sync.oss.region": "cn-hangzhou", "sync.oss.accessKeyId": "LTAItest",
      "sync.oss.accessKeySecret": "s3cr3t/Key+1", "sync.oss.endpoint": `http://127.0.0.1:${port}` } };
  },
  async webdav() {
    const server = createWebDAV(), port = await server.listen();
    return { server, base: "/dav/hand-fleet-read/v2/", password: "sync.webdav.password", settings: { "sync.provider": "webdav", "sync.webdav.url": `http://127.0.0.1:${port}/dav/`,
      "sync.webdav.username": "reader", "sync.webdav.password": "应用密码-123" } };
  }
};
for (const [name, openPlace] of Object.entries(places)) {
  const { server: cloud, base, settings: place, password } = await openPlace();
  const manual = { ...place, "sync.mode": "manual" };
  const text = () => Buffer.from(cloud.files.get(base + "settings.json")).toString("utf8"), doc = () => JSON.parse(text());

  const A = await computer({ ...manual, ...llm("p1", profile("p1")), "parser.paddleToken": "paddle-1", language: "ja" });
  const preview = await A.sync({ dryRun: true });
  assert.ok(preview.settings.pushed && !cloud.files.has(base + "settings.json"), "a preview writes nothing");
  assert.ok((await A.sync()).settings.pushed);
  for (const secret of ["sk-p1", "paddle-1", ...Object.values(place).filter((value) => value.length > 5)]) assert.ok(!text().includes(secret), "not in the cloud: " + secret);
  assert.ok(!doc().secrets && !Object.keys(doc().settings).some((key) => key.startsWith("sync.") || key.includes("Keys") || key.includes("Token")));
  const second = await A.sync();
  assert.deepEqual([second.settings.pulled, second.settings.pushed], [0, 0]);
  assert.match(A.D.Sync.describe(second), /已是最新/);

  // A new computer: everything but the keys.
  const B = await computer(manual);
  const got = await B.sync();
  assert.ok(got.settings.pulled && !got.settings.pushed);
  assert.deepEqual([B.get("language"), B.get("llm.activeProfile"), B.profiles().length, B.profiles()[0].apiKey, B.get("sync.mode")], ["ja", "p1", 1, "", "manual"]);

  // Both change something else, then the same thing: nothing is undone, the later one wins.
  A.set("cards.keepOpen", false); B.set("view.railWidth", 400); await later(20);
  await A.sync(); await B.sync(); await A.sync();
  for (const c of [A, B]) assert.deepEqual([c.get("cards.keepOpen"), c.get("view.railWidth")], [false, 400]);
  A.set("language", "de"); await later(20); B.set("language", "fr"); await later(20);
  await B.sync(); await A.sync(); await B.sync();
  assert.deepEqual([A.get("language"), B.get("language")], ["fr", "fr"]);
  B.set("language", "zh"); await later(20); // back to the default is a choice as well
  await B.sync(); await A.sync();
  assert.equal(A.get("language"), "zh");

  // The key entered by hand on B stays there; A's profile changes still arrive.
  const own = B.profiles(); own[0].apiKey = "sk-B"; B.set("llm.profiles", JSON.stringify(own)); B.set("llm.apiKey", "sk-B"); await later(20);
  const edited = A.profiles(); edited[0].model = "deepseek-reasoner"; A.set("llm.profiles", JSON.stringify(edited)); A.set("llm.model", "deepseek-reasoner"); await later(20);
  await A.sync(); await B.sync();
  assert.deepEqual([B.get("llm.model"), B.profiles()[0].apiKey, B.get("llm.apiKey"), A.profiles()[0].apiKey], ["deepseek-reasoner", "sk-B", "sk-B", "sk-p1"]);

  // Keys, once asked for: encrypted, and a third computer is ready without typing any.
  A.set("sync.secrets", true); await later(20);
  await A.sync();
  assert.ok(doc().secrets?.data && !text().includes("sk-p1") && !text().includes("paddle-1"));
  const blob = doc().secrets.data;
  await A.sync();
  assert.equal(doc().secrets.data, blob, "nothing new, nothing written");
  const C = await computer(manual);
  await C.sync();
  assert.deepEqual([C.get("sync.secrets"), C.get("parser.paddleToken"), C.profiles()[0].apiKey, C.get("llm.apiKey"), C.get("llm.model")], [true, "paddle-1", A.profiles()[0].apiKey, A.profiles()[0].apiKey, "deepseek-reasoner"]);

  // Another password: the keys are left alone, the rest works, and ticking again replaces them.
  const bad = await computer(manual);
  const real = bad.D.CloudStorage.resolveConfig;
  bad.D.CloudStorage.resolveConfig = () => ({ ...real(), accessKeySecret: "other", password: "other" });
  const transport = bad.D.CloudStorage.open(real(), { version: 2 });
  const locked = await bad.D.Settings.sync(transport);
  assert.match(locked.note, /读不出/);
  assert.equal(bad.get("parser.paddleToken"), "");
  assert.equal(doc().secrets.data, blob);
  bad.set("parser.paddleToken", "paddle-new"); bad.set("sync.secrets", false); await later(20); bad.set("sync.secrets", true); await later(20);
  assert.equal((await bad.D.Settings.sync(transport)).note, "");
  assert.notEqual(doc().secrets.data, blob);

  // Switched off: gone from the cloud, still on the computers.
  A.set("sync.secrets", false); await later(20);
  await A.sync(); await C.sync();
  assert.ok(!doc().secrets);
  assert.deepEqual([A.get("parser.paddleToken"), C.get("parser.paddleToken"), C.get("sync.secrets")], ["paddle-1", "paddle-1", false]);

  // Profiles: added on one side, deleted on the other; the last one is never lost.
  A.set("llm.profiles", JSON.stringify([...A.profiles(), profile("p2", { name: "Two", baseURL: "https://two.example/v1" })])); await later(20);
  await A.sync(); await C.sync();
  assert.deepEqual(C.profiles().map((p) => p.id), ["p1", "p2"]);
  C.set("llm.profiles", JSON.stringify(C.profiles().filter((p) => p.id === "p2"))); C.set("llm.activeProfile", "p2"); await later(20);
  await C.sync(); await A.sync(); await A.sync(); await C.sync();
  assert.deepEqual([A.profiles().map((p) => p.id), A.get("llm.activeProfile"), A.get("llm.baseURL"), C.profiles().length], [["p2"], "p2", "https://two.example/v1", 1]);

  // The same service set up by hand on another computer does not show up twice.
  const E = await computer({ ...manual, ...llm("e1", profile("e1", { name: "Two", baseURL: "https://two.example/v1", apiKey: "sk-E" })) });
  await E.sync();
  assert.deepEqual([E.profiles().map((p) => [p.id, p.apiKey]), E.get("llm.activeProfile"), E.get("llm.apiKey")], [[["p2", "sk-E"]], "p2", "sk-E"]);

  // Options of a newer version survive; a file that cannot be read is not overwritten.
  const newer = doc(); newer.settings["future.option"] = 7; newer.changedAt["future.option"] = 5;
  cloud.files.set(base + "settings.json", Buffer.from(JSON.stringify(newer)));
  A.set("language", "th"); await later(20); await A.sync();
  assert.deepEqual([doc().settings["future.option"], doc().settings.language], [7, "th"]);
  const good = text();
  cloud.files.set(base + "settings.json", Buffer.from("broken"));
  const failed = await A.sync();
  assert.equal(failed.failures[0].title, "插件设置");
  assert.equal(text(), "broken");
  cloud.files.set(base + "settings.json", Buffer.from(good));

  // Not wanted: nothing is sent or fetched.
  E.set("sync.settings", false); E.set("language", "ko"); await later(20);
  cloud.requests.length = 0;
  await E.sync();
  assert.ok(!cloud.requests.some((line) => line.includes("settings.json")));

  // Automatic: a change goes up by itself after a pause, once, and a download is not sent back.
  const F = await computer({ ...place, "sync.mode": "auto" });
  Object.assign(F.D.AutoSync.TIMES, { start: 1, quiet: 60 });
  F.D.AutoSync.start();
  await until(() => F.get("language") === "th" && !F.D.Sync.running, "fetched at the start");
  await later(120);
  cloud.requests.length = 0; await later(120);
  assert.equal(cloud.requests.length, 0, "no echo");
  F.set("reading.prefetchNext", true);
  await until(() => doc().settings["reading.prefetchNext"] === true, "sent by itself");
  await until(() => !F.D.Sync.running, "idle"); await later(150);
  assert.equal(cloud.requests.filter((line) => line.startsWith("PUT") && line.includes("settings.json")).length, 1);
  cloud.requests.length = 0;
  F.set("sync.oss.prefix", F.get("sync.oss.prefix")); F.set("cache.revision", "1"); F.set("sync.lastAt", "x"); await later(150);
  assert.equal(cloud.requests.length, 0, "bookkeeping is not a setting");
  await F.D.AutoSync.stop();
  for (const c of [A, B, C, E, F, bad]) await c.D.Settings.stop();
  cloud.server.close();
  console.log("  ok " + name + " (" + password + ")");
}
console.log("PASS settings (local file, restore, export, import, OSS and WebDAV sync, encrypted keys)");
