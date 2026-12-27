/* Editions of a translation: which one is shown and written to, what makes a new one, and that nothing old is lost.
 * REAL_DB=<copy of a user's deepread.sqlite> also runs the read-only part on real data. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import vm from "node:vm";
import { DBConnection } from "./zoteroDB.mjs";

const plain = (value) => JSON.parse(JSON.stringify(value));
const sha = (value) => ":profile:" + createHash("sha256").update(JSON.stringify(JSON.stringify(value))).digest("hex");
/** The ending as 1.0.11 computed it, written down here so that the old format can never change unnoticed. */
const legacy = (model, { baseURL = "https://api.example/v1", temperature = 0.6, jsonMode = "json_object", prompt = "", effort = "" } = {}) =>
  sha([baseURL, model, temperature, jsonMode, prompt, ...(effort ? [effort] : [])]);

async function device(more = {}, db = DBConnection()) {
  const prefs = new Map(Object.entries({
    "cache.separateModels": true, "llm.baseURL": "https://api.example/v1/", "llm.model": "alpha", "llm.models": '["alpha","beta"]', "llm.modelOptions": "{}",
    "llm.temperature": "0.6", "llm.jsonMode": "json_object", "llm.profiles": "[]", "translation.promptPreset": "standard", ...more }));
  const items = new Map();
  const scope = vm.createContext({
    DeepRead: { log() {}, uiLang: () => scope.lang, bilingual: (zh, en) => (scope.lang === "en" ? en : zh) }, lang: "zh",
    Zotero: { DBConnection: function () { return db; }, addShutdownListener() {}, Prefs: { get: (key) => prefs.get(key.slice(9)), set: (key, value) => prefs.set(key.slice(9), value) },
      Items: { getByLibraryAndKeyAsync: async (library, key) => items.get(`${library}_${key}`) || null, getAsync: async (id) => items.get(id), get: (id) => items.get(id) } },
    crypto: globalThis.crypto, TextEncoder, TextDecoder, console, setTimeout, clearTimeout
  });
  const load = (file) => vm.runInContext(fs.readFileSync("addon/content/" + file, "utf8"), scope, { filename: file });
  load("lib/retainpdf/rendering/rects.js");
  for (const name of ["prefs", "services/store", "services/paperCache", "services/editions", "services/llm", "services/translationPrompts", "reader/parallelExport", "services/sync",
    "util", "services/retry", "services/batchQueue", "services/typography", "services/translationLayout", "services/parallelSentences", "reader/overlay", "services/parallelInline", "services/parallelVisual", "services/parallelFrames", "services/parallelPage"]) load(`scripts/${name}.js`);
  const D = scope.DeepRead;
  await D.Store.init();
  return { D, E: D.Editions, S: D.Store, db, prefs, items, scope };
}
const FP = "aaaaaaaa11112222/one", S1 = { key: "1_PDF" };
const at = (days) => Math.floor(new Date(2026, 2, 5 + days, 12).getTime() / 1000);
const row = (id, text = id, more = {}) => ({ identity: id, contract: "[]", text, at: 5, ...more });
const put = (d, suffix, pages, { key = "1_PDF", fp = FP, day = 0, rows = (page) => [row("s" + page)] } = {}) => {
  for (const page of pages) d.db.put({ attachment_key: key, slot: `page:${page}:zh${suffix}`, fingerprint: fp, payload: rows(page), updated_at: at(day) });
};
const upTo = (n) => Array.from({ length: n }, (_, i) => i);
const A = legacy("alpha"), B = legacy("beta"), C = legacy("gamma");

{ // Old translations are there straight after the update, and settings do not move the page.
  const d = await device();
  put(d, A, upTo(4)); put(d, B, upTo(9), { day: 1 });
  put(d, B + "0", [0], { day: 9, rows: () => [] }); // begun and never finished
  const before = d.db.rows();
  assert.equal(await d.E.resolve(S1, FP, "zh"), B, "the fullest");
  for (const [key, value] of [["llm.model", "gamma"], ["llm.modelOptions", '{"gamma":{"effort":"high"}}'], ["translation.promptPreset", "faithful"], ["llm.temperature", "0.1"]]) {
    d.prefs.set(key, value);
    assert.equal(await d.E.resolve(S1, FP, "zh"), B, key + " changes nothing");
  }
  assert.deepEqual(d.db.rows(), before, "looking writes nothing");
  assert.equal(await d.E.resolve(S1, FP, "en"), await d.E.draft(), "another language has its own");
  put(d, A, upTo(9), { day: 2 });
  assert.equal(await d.E.resolve(S1, FP, "zh"), A, "equally full: the latest");
}
{ // Only the model, its address and the prompt make an edition.
  const d = await device(), first = await d.E.draft();
  assert.match(first, /^:profile:[0-9a-f]{64}$/u);
  for (const [key, value] of [["llm.modelOptions", '{"alpha":{"effort":"high"}}'], ["llm.temperature", "0.2"], ["llm.jsonMode", "off"]]) {
    d.prefs.set(key, value);
    assert.equal(await d.E.draft(), first, key);
  }
  for (const [key, value] of [["llm.model", "beta"], ["llm.baseURL", "https://other.example"], ["translation.promptPreset", "fluent"], ["translation.prompt.fluent", "Mine. ${sourceText}"]]) {
    const last = await d.E.draft();
    d.prefs.set(key, value);
    assert.notEqual(await d.E.draft(), last, key);
  }
}
{ // Labels: found again from the settings, else from what the rows say, else honest.
  const faithful = (await device()).D.TranslationPrompts.template("faithful");
  const d = await device({ "llm.profiles": JSON.stringify([{ id: "p", baseURL: "https://b.example/v1/chat/completions", model: "omega", models: ["omega", "psi"], temperature: "0.2", jsonMode: "json_schema" }]) });
  const psi = legacy("psi", { baseURL: "https://b.example/v1", temperature: 0.2, jsonMode: "json_schema", prompt: faithful, effort: "low" }), gone = legacy("forgotten"), other = legacy("elsewhere");
  put(d, A, upTo(3)); put(d, psi, upTo(5), { day: 1 }); put(d, gone, [0, 1], { day: 2 });
  put(d, other, [7], { day: 3, rows: () => [row("a", "a", { by: "delta" }), row("b", "b", { by: "delta" }), row("c", "c", { by: "x" })] });
  const list = plain(await d.E.list(S1, FP, "zh"));
  assert.deepEqual(list.map((e) => [e.suffix, e.label, e.model, e.prompt, e.pages, e.current]), [
    [psi, "psi · 3月6日 · 5 页", "psi", "faithful", 5, true], [A, "alpha · 3月5日 · 3 页", "alpha", "standard", 3, false],
    [gone, "旧版本（3月7日，2 页）", "", "", 2, false], [other, "delta · 3月8日 · 1 页", "delta", "", 1, false]]);
  assert.equal(list[0].at, at(1) * 1000);
  d.scope.lang = "en";
  assert.deepEqual(plain(await d.E.list(S1, FP, "zh")).map((e) => e.label), ["psi · Mar 6 · 5 pages", "alpha · Mar 5 · 3 pages", "Earlier version (Mar 7, 2 pages)", "delta · Mar 8 · 1 page"]);
  d.scope.lang = "zh";
  // The name stays after the service is deleted. No address or key is written down.
  d.prefs.set("llm.profiles", "[]");
  assert.equal((await d.E.list(S1, FP, "zh"))[0].model, "psi");
  assert.ok(!d.prefs.get("cache.editionNames").includes("example"));
  await d.E.remember();
  put(d, await d.E.draft(), upTo(8), { day: 4 });
  d.prefs.set("llm.model", "beta"); d.prefs.set("llm.models", "[]");
  assert.equal((await d.E.list(S1, FP, "zh"))[0].label, "alpha · 3月9日 · 8 页");
  // One model twice: the label says what differs.
  const e = await device(), high = legacy("alpha", { effort: "high" });
  put(e, A, upTo(3)); put(e, high, upTo(3));
  assert.deepEqual(plain(await e.E.list(S1, FP, "zh")).map((x) => x.label).sort(), ["alpha · 思考：自动 · 3月5日 · 3 页", "alpha · 思考：高 · 3月5日 · 3 页"]);
}
{ // A choice holds, also for another copy of the paper, and only as long as it exists.
  const d = await device(), copy = "bbbbbbbb33334444/x";
  put(d, A, upTo(4)); put(d, B, upTo(9));
  await d.D.Papers.link(["doi:10.1234/x", "pdf:aaaaaaaa11112222"]);
  await d.E.choose(S1, FP, "zh", A);
  assert.equal(await d.E.resolve(S1, FP, "zh"), A);
  assert.equal(await d.E.resolve({ key: "1_COPY" }, "aaaaaaaa11112222/two", "zh"), A, "the same PDF after an annotation");
  // Never opened before, so nothing links this file to the paper yet; its entry does.
  const parent = { getField: (name) => (name === "DOI" ? "10.1234/x" : ""), isAttachment: () => false };
  assert.equal(await d.E.resolve({ key: "2_NEW", item: { parentItemID: 7 }, parentItem: parent }, copy, "zh"), A);
  d.items.set("2_NEW", { parentItemID: 7 }); d.items.set(7, parent);
  assert.equal(await d.E.resolve({ key: "2_NEW" }, copy, "zh"), A, "as in the queue");
  assert.equal(await d.E.resolve({ key: "3_ELSE" }, "cccccccc55556666/x", "zh"), await d.E.draft(), "another paper");
  await d.D.Papers.link(["doi:10.1234/x", "pdf:bbbbbbbb33334444"]);
  await d.E.choose({ key: "2_NEW" }, copy, "zh", B);
  assert.equal(await d.E.resolve(S1, FP, "zh"), B, "chosen in the copy, shown in both");
  assert.equal((await d.E.list({ key: "2_NEW" }, copy, "zh")).find((e) => e.current).suffix, B);
  await d.E.choose(S1, FP, "zh", legacy("deleted"));
  assert.equal(await d.E.resolve(S1, FP, "zh"), B);
  // The choice is not a page and goes away with the translations.
  assert.equal((await d.S.cacheStats()).translatedPages, 13);
  assert.equal(await d.S.hasComparisonData("2_NEW"), false);
  await d.S.deletePaperCache("1_PDF", { keepParse: true });
  assert.equal(d.db.rows().filter((r) => r.attachment_key === "1_PDF").length, 0);
}
{ // Retranslating makes an edition; the one before stays whole and shows through.
  const d = await device(), read = async (suffix) => (await d.S.comparisonData("1_PDF", FP, "page:0:zh" + suffix));
  put(d, A, upTo(4));
  d.db.put({ attachment_key: "1_PDF", slot: "terms:v1:zh" + A, fingerprint: FP, payload: [{ source: "policy", target: "策略" }], updated_at: at(0) });
  await d.S.markPages("1_PDF", FP, "zh", A, 4, { 0: 1, 1: 1, 2: 1, 3: 1 });
  const old = d.db.rows().filter((r) => r.slot.endsWith(A));
  d.prefs.set("llm.model", "beta");
  const { suffix, base } = await d.E.begin(S1, FP, "zh");
  assert.deepEqual([suffix, base], [await d.E.draft(), A]);
  assert.equal(await d.E.resolve(S1, FP, "zh"), suffix, "before its first page is done");
  assert.equal(await d.E.base(S1, FP, "zh", suffix), A);
  assert.equal(await d.E.base(S1, FP, "zh", A), null);
  assert.deepEqual(plain(await d.E.begin(S1, FP, "zh")), { suffix, base: A }, "asked twice");
  assert.equal((await d.S.comparisonData("1_PDF", FP, "terms:v1:zh" + suffix))[0].target, "策略");
  const done = async () => { const p = await d.E.progress(S1, FP, "zh"); return [p.translatedPages, p.totalPages, p.complete]; };
  assert.deepEqual(await done(), [4, 4, true], "nothing is in English, so it is done");
  await d.S.mergeComparisonTranslations("1_PDF", FP, "page:0:zh" + suffix, [row("s0", "新")], null);
  await d.S.markPages("1_PDF", FP, "zh", suffix, 4, { 0: 1, 1: false });
  assert.deepEqual(await done(), [4, 4, true], "also halfway");
  const entry = async () => (await d.D.BatchQueue.inspectAttachment({ libraryID: 1, key: "PDF", getField: () => "" })).status;
  assert.equal(await entry(), "done", "the queue asks before it translates again");
  await d.S.markPages("1_PDF", FP, "zh", A, 4, { 3: false });
  assert.equal(await entry(), "partial", "a hole in both is a hole");
  await d.S.markPages("1_PDF", FP, "zh", A, 4, { 3: 1 });
  assert.deepEqual(d.db.rows().filter((r) => r.slot.endsWith(A) && r.slot !== "status:zh" + A), old.filter((r) => r.slot !== "status:zh" + A), "the old edition was not touched");
  assert.deepEqual(plain(await d.E.begin(S1, FP, "zh")), { suffix, base: null }, "again with the same model: overwrite with a backup");
  assert.equal(await d.E.base(S1, FP, "zh", suffix), A, "and what it stands on stays");
  // Third model on top of a half finished second one: both show through, in order.
  d.prefs.set("llm.model", "gamma");
  const third = await d.E.begin(S1, FP, "zh");
  assert.equal(third.base, suffix);
  assert.deepEqual(plain(await d.E.shown(S1, FP, "zh")), { suffix: third.suffix, bases: [suffix, A] });
  // Given up before the first page and the model changed again: back to what was there.
  d.prefs.set("llm.model", "delta");
  assert.equal(await d.E.resolve(S1, FP, "zh"), suffix);
  assert.equal((await d.E.begin(S1, FP, "zh")).base, suffix, "an empty edition is nobody's base");
  // Back to an older model: its edition is shown again, and nothing runs in a circle.
  d.prefs.set("llm.model", "alpha");
  const back = await d.E.begin(S1, FP, "zh");
  assert.deepEqual([back.suffix, back.base], [A, suffix]);
  assert.deepEqual(plain((await d.E.shown(S1, FP, "zh")).bases), [suffix]);
  assert.equal(await d.E.base(S1, FP, "zh", suffix), null);
  assert.equal((await read(A))[0].text, "s0");
}
{ // Only the effort differs from an edition of 1.0.11: that is the edition, no second one.
  const d = await device({ "llm.modelOptions": '{"alpha":{"effort":"low"}}' }), high = legacy("alpha", { effort: "high" });
  put(d, high, upTo(3)); put(d, B, upTo(2));
  assert.deepEqual(plain(await d.E.begin(S1, FP, "zh")), { suffix: high, base: null });
  await d.E.choose(S1, FP, "zh", B);
  assert.deepEqual(plain(await d.E.begin(S1, FP, "zh")), { suffix: high, base: B });
  d.prefs.set("translation.promptPreset", "fluent");
  assert.equal((await d.E.begin(S1, FP, "zh")).suffix, await d.E.draft(), "another prompt is another edition");
}
{ // Half with one model and half with another, before this version: the page shows both halves.
  const d = await device();
  put(d, A, [0, 1, 2]); put(d, B, [3, 4], { day: 1 });
  assert.deepEqual(plain(await d.E.shown(S1, FP, "zh")), { suffix: A, bases: [B] });
  assert.equal((await d.E.progress(S1, FP, "zh")).translatedPages, 5);
  // The layout came with the cloud copy, under another key: its page count belongs to this PDF too.
  d.db.put({ attachment_key: "paper:x", slot: "parse:mineru", fingerprint: FP, payload: { items: [{ page_idx: 7 }] }, updated_at: at(0) });
  assert.equal((await d.E.progress(S1, FP, "zh")).totalPages, 8);
  await d.E.choose(S1, FP, "zh", B);
  assert.deepEqual(plain(await d.E.shown(S1, FP, "zh")), { suffix: B, bases: [A] });
}
{ // Not separated: one slot, as before. What was made then is an edition once it is switched on.
  const d = await device({ "cache.separateModels": false });
  put(d, "", upTo(6)); put(d, A, upTo(9));
  assert.equal(await d.E.resolve(S1, FP, "zh"), "");
  assert.equal(await d.E.draft(), "");
  assert.deepEqual(plain(await d.E.begin(S1, FP, "zh")), { suffix: "", base: null });
  assert.equal(await d.E.base(S1, FP, "zh", ""), null);
  await d.E.remember();
  assert.ok(!d.db.rows().some((r) => r.slot.startsWith("edition:")) && !d.prefs.get("cache.editionNames"));
  assert.equal((await d.E.progress(S1, FP, "zh")).translatedPages, 6);
  assert.equal((await d.D.Papers.translations("", FP, "zh")).length, 15, "passages of every model are reused");
  d.prefs.set("cache.separateModels", true);
  put(d, "", upTo(12));
  assert.equal(await d.E.resolve(S1, FP, "zh"), "");
  assert.equal((await d.E.begin(S1, FP, "zh")).base, "", "an empty ending is an edition like any other");
  assert.equal((await d.E.shown(S1, FP, "zh")).bases[0], "");
}
{ // Corrected by hand: holds in every edition, also on a page that is just being redone.
  const d = await device(), { Papers, ParallelPage: PLAN } = d.D;
  const words = "The server aggregates local gradients in every round of the training.";
  const contract = JSON.stringify([words, []]);
  put(d, A, [0], { rows: () => [row("m", "人工译文", { contract, manual: true, revisions: ["旧"], by: "alpha" }), row("n", "机器", { contract: JSON.stringify(["Other words", []]) })] });
  const entries = await Papers.translations("", FP, "zh", B);
  assert.deepEqual(plain(entries.map((e) => [e.entry.text, e.otherEdition])), [["人工译文", true]], "machine text of another edition stays there");
  const unit = { source: words, modelText: words, tokens: [], translation: "", language: "zh", role: "paragraph" }, resetAt = Date.now();
  assert.equal(PLAN.adopt([unit], PLAN.library(entries), { index: 0, resetAt }).length, 1);
  assert.deepEqual([unit.translation, unit.manual, unit.by], ["人工译文", true, "alpha"]);
  assert.equal(PLAN.adopt([{ ...unit, translation: "", manual: false }], PLAN.library(entries), { index: 0, resetAt })[0].borrowed, true, "it stays saved where it was made, so taking it back there counts here");
}
{ // Who wrote a passage is kept, and never decides anything.
  const d = await device(), { Store, Papers, ParallelPage: PLAN } = d.D, slot = "page:0:zh";
  assert.equal(PLAN.records([{ source: "a", translation: "甲", tokens: [], by: "alpha" }])[0].by, "alpha");
  assert.ok(!("by" in PLAN.records([{ source: "a", translation: "甲", tokens: [] }])[0]));
  await Store.mergeComparisonTranslations("1_PDF", FP, slot, [row("s", "甲", { by: "alpha" })], null);
  const seen = [row("s", "甲")];
  const again = await Store.mergeComparisonTranslations("1_PDF", FP, slot, [row("s", "甲"), row("t", "乙", { by: "beta" })], seen);
  assert.deepEqual(plain(again.map((r) => r.by)), ["alpha", "beta"], "saved again without a note");
  assert.ok(await Store.mergeComparisonTranslations("1_PDF", FP, slot, [row("s", "校", { manual: true })], seen, { review: true }), "a missing note is no conflict");
  const x = row("s", "甲", { by: "alpha" }), y = row("s", "甲");
  assert.equal(Papers.prefer(x, y), x); assert.equal(Papers.prefer(y, x), x);
  assert.equal(Papers.prefer({ ...x, text: "1" }, { ...y, text: "2" }).text, Papers.prefer({ ...y, text: "1" }, { ...x, text: "2" }).text);
  assert.equal(Store.mergePagePayloads([y], [x]).value[0].by, "alpha");
  const passed = row("s", "甲", { at: 1 }), doubtful = row("s", "丙", { at: 9, review: "formula:x" });
  assert.ok(Papers.prefer(passed, doubtful) === passed && Papers.prefer(doubtful, passed) === passed, "a later answer that failed the checks does not win");
  assert.equal(Papers.prefer({ ...doubtful, manual: true }, { ...passed, at: 20 }).manual, true);
  const target = await device();
  await target.S.importCacheSnapshot(plain(await Store.exportCacheSnapshot()));
  assert.deepEqual(target.db.rows().find((r) => r.slot === slot).payload, d.db.rows().find((r) => r.slot === slot).payload);
}
{ // Two devices: the later choice counts, what each edition stands on is kept from both.
  const d = await device(), { Store, Sync } = d.D, merge = (a, b) => plain(Store.mergeEditionChoice(a, b));
  const a = { current: A, at: 5, bases: { [A]: { to: B, at: 5 } } }, b = { current: B, at: 7, bases: { [B]: { to: "", at: 7 } } };
  assert.deepEqual(merge(a, b), { current: B, at: 7, bases: { [A]: { to: B, at: 5 }, [B]: { to: "", at: 7 } } });
  assert.equal(JSON.stringify(merge(a, b)), JSON.stringify(merge(b, a)));
  assert.deepEqual(merge(null, b), b); assert.equal(Store.mergeEditionChoice(null, {}), null);
  const doc = (data, at) => ({ title: "", aliases: [], copies: { aaaaaaaa11112222: { fingerprint: FP, slots: { "edition:zh": { at, data } } } } });
  for (const [x, y] of [[doc(a, 5000), doc(b, 7000)], [doc(b, 7000), doc(a, 9000)]])
    assert.deepEqual(plain(Sync.mergeDocuments(x, y).document.copies.aaaaaaaa11112222.slots["edition:zh"].data), merge(a, b));
  put(d, A, [0]); put(d, B, [0]);
  // Both retranslated on the other's edition: still no circle.
  d.db.put({ attachment_key: "1_PDF", slot: "edition:zh", fingerprint: FP, payload: { current: A, at: 9, bases: { [A]: { to: B, at: 5 }, [B]: { to: A, at: 7 } } }, updated_at: 9 });
  assert.equal(await d.E.base(S1, FP, "zh", B), A);
  assert.equal(await d.E.base(S1, FP, "zh", A), null);
  // Imported from a file.
  await d.S.importCacheSnapshot({ format: "hand-fleet-read-cache-v2", rows: [{ attachment_key: "1_PDF", slot: "edition:zh", fingerprint: FP, payload: JSON.stringify({ current: B, at: 20, bases: {} }), updated_at: 3 }] });
  const saved = JSON.parse(d.db.rows().find((r) => r.slot === "edition:zh").payload);
  assert.deepEqual([saved.current, Object.keys(saved.bases).length], [B, 2]);
}

{ // A correction outlives a retranslation on another device: any order, any number of devices, also without a sync in between.
  const { S } = await device();
  const page = (rows, more) => (more ? { ...more, translations: rows } : rows);
  const M = page([row("m", "人工", { manual: true, at: 20 }), row("n", "旧", { at: 10 })]);
  const X = page([row("m", "机器新", { at: 31 }), row("n", "新", { at: 32 })], { resetAt: 30 });
  const texts = (p) => Object.fromEntries((p.translations ?? p).map((r) => [r.identity, r.text]));
  for (const [a, b] of [[M, X], [X, M]]) assert.deepEqual(texts(S.mergePagePayloads(a, b).value), { m: "人工", n: "新" }, "the correction and the new text");
  // Checked text of before does not take the newer text down with it.
  const newer = page([row("m", "机器新", { at: 31, review: "number" })], { resetAt: 30 });
  for (const [a, b] of [[[row("m", "旧")], newer], [newer, [row("m", "旧")]]]) assert.deepEqual(texts(S.mergePagePayloads(a, b).value), { m: "机器新" });

  /** The devices sync one after the other with one cloud, as sync.js does, until nothing moves. */
  const settle = (devices, order) => {
    const state = devices.map(plain), sorted = (p) => JSON.stringify(Array.isArray(p) ? p : { ...p, translations: 0 }) + JSON.stringify([...(p.translations ?? p)].sort((x, y) => (x.identity < y.identity ? -1 : 1)));
    let cloud = null;
    for (let round = 0; round < 8; round++) {
      const before = state.map(sorted).join();
      for (const i of order) state[i] = cloud = plain(S.mergePagePayloads(state[i], cloud).value);
      if (state.map(sorted).join() === before) { assert.equal(new Set(state.map(sorted)).size, 1, "the same rows everywhere"); return texts(cloud); }
    }
    assert.fail("the devices never settle");
  };
  const orders = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
  const M2 = page([row("m", "人工二", { manual: true, at: 25 }), row("n", "旧", { at: 10 })]), old = page([row("m", "旧", { at: 5 }), row("n", "旧", { at: 10 })]);
  const U = page([row("m", "撤回后", { undone: true, at: 22 }), row("n", "旧", { at: 10 })]);
  for (const order of orders) {
    assert.deepEqual(settle([M, X, old], order), { m: "人工", n: "新" });
    assert.deepEqual(settle([M, X, M2], order), { m: "人工二", n: "新" }, "the later of two corrections");
    // Taken back on one device, still there on the second, translated anew on the third.
    assert.deepEqual(settle([M, U, X], order), { m: "机器新", n: "新" });
    assert.equal(settle([M, U, page([row("m", "补译", { at: 28 }), row("n", "旧", { at: 10 })])], order).n, "旧");
    // Taken back to an older edition's text, while a third device has a machine translation from before the correction.
    assert.equal(settle([M, page([row("m", "旧版本的", { undone: true, lost: true, at: 22 }), row("n", "旧", { at: 10 })]), old], order).m, "旧");
    // The later of two corrections, also when it is marked for checking.
    assert.equal(settle([page([row("m", "先改", { manual: true, at: 3 })]), page([row("m", "后改", { manual: true, review: "number", at: 8 })]), old], order).m, "后改");
  }
}
{ // The same through a saved snapshot, and through the store's own steps.
  const d = await device({ "cache.separateModels": false }), slot = "page:0:zh", save = (rows, options) => d.S.comparisonData("1_PDF", FP, slot).then((page) => d.S.mergeComparisonTranslations("1_PDF", FP, slot, rows, page, options));
  const now = async () => d.S.comparisonData("1_PDF", FP, slot), texts = (p) => Object.fromEntries((p?.translations ?? p ?? []).map((r) => [r.identity, r.text]));
  const fresh = (id, text, more) => ({ identity: id, contract: "[]", text, ...more }), pause = () => new Promise((r) => setTimeout(r, 4));
  await save([fresh("a", "甲"), fresh("b", "乙"), fresh("c", "丙")]);
  await save([fresh("a", "甲改", { manual: true })], { review: true });
  const snapshot = await d.S.exportCacheSnapshot();
  await pause();
  // The reset and the correction are one write: ended right here, nothing is missing.
  const first = await d.S.restartComparisonTranslations("1_PDF", FP, "zh", [0], "", true);
  assert.deepEqual(texts(await now()), { a: "甲改" }, "still on the page straight after the reset");
  await d.S.restartComparisonTranslations("1_PDF", FP, "zh", [0], "", true);
  assert.deepEqual(texts(await d.S.comparisonData("1_PDF", FP, "backup:" + slot)), { a: "甲改", b: "乙", c: "丙" }, "a page that got nothing new does not replace the backup");
  assert.equal(first.backedUp.length, 1);
  // Half of it is there when it is redone once more: the other half stays in the backup.
  await save([fresh("b", "乙新")]);
  await d.S.restartComparisonTranslations("1_PDF", FP, "zh", [0], "", true);
  assert.deepEqual(texts(await d.S.comparisonData("1_PDF", FP, "backup:" + slot)), { a: "甲改", b: "乙新", c: "丙" });
  await save([fresh("a", "甲新"), fresh("b", "乙再"), fresh("c", "丙新")]);
  assert.equal(texts(await now()).a, "甲改");
  await d.S.importCacheSnapshot(snapshot);
  assert.deepEqual(texts(await now()), { a: "甲改", b: "乙再", c: "丙新" }, "an older export takes nothing away");
  // Corrected after the retranslation, then back to the backup.
  await save([fresh("c", "丙改", { manual: true })], { review: true });
  await d.S.restoreComparisonBackup("1_PDF", FP, slot);
  assert.deepEqual(texts(await now()), { a: "甲改", b: "乙新", c: "丙改" }, "restoring keeps what was corrected since");
  // Without a backup.
  await d.S.restartComparisonTranslations("1_PDF", FP, "zh", [0], "", false);
  assert.deepEqual(texts(await now()), { a: "甲改", c: "丙改" });
  // Taken back, translated anew: an old export does not bring the correction back.
  await save([fresh("a", "甲原", { undone: true })], { review: true });
  await pause();
  await d.S.restartComparisonTranslations("1_PDF", FP, "zh", [0], "", true);
  await save([fresh("a", "甲三")]);
  await d.S.importCacheSnapshot(snapshot);
  assert.equal(texts(await now()).a, "甲三");
}
{ // One cache for all, after a time with editions: a correction from there still shows on a page redone since. Taken back there, it is gone here.
  const d = await device({ "cache.separateModels": false }), { Papers, ParallelPage: PLAN } = d.D;
  const words = "The server aggregates local gradients in every round of the training.", contract = JSON.stringify([words, []]);
  const unit = () => ({ source: words, modelText: words, tokens: [], translation: "机器重译", language: "zh", role: "paragraph", rect: [0, 0, 100, 10] });
  put(d, A, [0], { rows: () => [row("m", "人工译文", { contract, manual: true, revisions: [] })] });
  const look = async (suffix) => { const u = unit(); PLAN.adopt([u], PLAN.library(await Papers.translations("", FP, "zh", suffix)), { index: 0, resetAt: Date.now() }); return u.translation; };
  assert.equal(await look(""), "人工译文");
  d.prefs.set("cache.separateModels", true);
  assert.equal(await look(B), "人工译文");
  await d.S.mergeComparisonTranslations("1_PDF", FP, "page:0:zh" + A, [{ identity: "m", contract, text: "原来的机器译文", undone: true }], await d.S.comparisonData("1_PDF", FP, "page:0:zh" + A), { review: true });
  assert.equal(await look(B), "机器重译", "taken back in the edition where it was made");
  d.prefs.set("cache.separateModels", false);
  assert.equal(await look(""), "机器重译");
}
{ // Parsed again between the correction and its undoing: the frame has moved a little, it is the same passage.
  const d = await device({ "cache.separateModels": true }), { Papers } = d.D;
  const offered = async (words, was, now, page = 0) => {
    const contract = JSON.stringify([words, []]), id = (rect) => JSON.stringify([words, null, rect, ""]);
    d.db.raw.exec("DELETE FROM comparison_cache");
    put(d, A, [0], { rows: () => [row(id(was), "人工译文", { contract, manual: true, revisions: [], at: 10 })] });
    put(d, C, [page], { rows: () => [row(id(now), "机器译文", { contract, undone: true, at: 20 })] });
    return (await Papers.translations("", FP, "zh", B)).some(({ entry }) => entry.manual);
  };
  const long = "The server aggregates local gradients in every round.";
  assert.equal(await offered(long, [30, 600, 300, 611], [30, 600.4, 300, 611]), false);
  assert.equal(await offered(long, [30, 600, 300, 611], [330, 90, 600, 101]), false, "it moved to the other column");
  assert.equal(await offered(long, [30, 600, 300, 611], [30, 600, 300, 611], 9), true, "the same words on another page are another passage");
  assert.equal(await offered("Method", [30, 600, 60, 611], [30, 600.4, 60, 611]), false);
  assert.equal(await offered("Method", [30, 600, 60, 611], [30, 200, 60, 211]), true, "a short label somewhere else is another one");
}
if (process.env.REAL_DB) {
  const { DatabaseSync } = await import("node:sqlite");
  const from = new DatabaseSync(process.env.REAL_DB, { readOnly: true }), d = await device();
  for (const table of ["comparison_cache", "paper_alias", "paper_info"]) {
    const rows = from.prepare(`SELECT * FROM ${table}`).all(), names = Object.keys(rows[0]);
    const add = d.db.raw.prepare(`INSERT INTO ${table} (${names.join(",")}) VALUES (${names.map(() => "?").join(",")})`);
    d.db.raw.exec("BEGIN");
    for (const r of rows) add.run(...names.map((name) => r[name]));
    d.db.raw.exec("COMMIT");
  }
  const seen = new Set(), before = d.db.rows().length;
  for (const { fp, key } of d.db.raw.prepare("SELECT MAX(fingerprint) AS fp, attachment_key AS key FROM comparison_cache WHERE slot LIKE 'page:%' GROUP BY attachment_key").all()) {
    const start = performance.now(), suffix = await d.E.resolve({ key }, fp, "zh"), first = performance.now() - start;
    const list = await d.E.list({ key }, fp, "zh"), all = performance.now(), whole = await d.E.shown({ key }, fp, "zh"), progress = await d.E.progress({ key }, fp, "zh");
    list.forEach((e) => seen.add(e.suffix));
    assert.equal(list[0].suffix, suffix);
    assert.ok(progress.translatedPages > 0 && progress.totalPages >= progress.translatedPages);
    console.log(fp.slice(0, 8), `resolve ${first.toFixed(1)} ms, progress ${(performance.now() - all).toFixed(1)} ms`, `bases ${whole.bases.length}`, `done ${progress.translatedPages}/${progress.totalPages}`, list.map((e) => `${e.suffix.slice(9, 15)} ${e.label}${e.current ? " *" : ""}`).join(" | "));
  }
  assert.equal(d.db.rows().length, before);
  console.log("editions reachable:", seen.size);
}
console.log("PASS editions: legacy data, choice, copies, retranslation, effort, labels, proofread passages, sync merge, not separated");
