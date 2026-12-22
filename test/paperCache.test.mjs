/* The cache follows the paper: identity, layout check and passage reuse across PDF copies. */
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { DBConnection } from "./zoteroDB.mjs";

const db = DBConnection(), prefs = new Map();
const scope = vm.createContext({
  DeepRead: { bilingual: (zh) => zh, log() {}, prefs: { get: (key) => prefs.get(key), set: (key, value) => prefs.set(key, value) } },
  Zotero: { DBConnection: function () { return db; }, addShutdownListener() {}, Items: { getByLibraryAndKeyAsync: async () => null } },
  crypto: globalThis.crypto, TextEncoder, console
});
const load = (file) => vm.runInContext(fs.readFileSync("addon/content/" + file, "utf8"), scope, { filename: file });
load("lib/retainpdf/rendering/rects.js");
for (const name of ["services/store", "services/paperCache", "services/textLayerParser", "services/typography", "services/translationLayout", "services/parallelSentences",
  "services/continuations", "reader/overlay", "services/parallelInline", "services/parallelVisual", "services/parallelFrames", "services/parallelPage"]) load(`scripts/${name}.js`);
scope.DeepRead.ParallelTypeset = { engine: () => scope.RetainPdfRendering };
const D = scope.DeepRead, { Papers, Store, ParallelPage: PLAN } = D;
await Store.init();
const plain = (value) => JSON.parse(JSON.stringify(value));

const item = (fields) => ({ getField: (name) => fields[name] || "", isAttachment: () => false });
const names = (fingerprint, fields) => plain(Papers.aliasesFor({ fingerprint, item: fields && item(fields) }).aliases);

// ---- Identity
assert.deepEqual(names("aaaaaaaa1111/x", { DOI: "https://doi.org/10.1109/CVPR.2016.90.", title: "Deep Residual Learning for Image Recognition" }),
  ["doi:10.1109/cvpr.2016.90", "title:deepresiduallearningforimagerecognition", "pdf:aaaaaaaa1111"]);
assert.deepEqual(names("aaaaaaaa1111/x", { DOI: "10.48550/arXiv.1706.03762", title: "Attention" }), ["arxiv:1706.03762", "pdf:aaaaaaaa1111"], "an arXiv DOI is the arXiv ID; short titles identify nothing");
assert.deepEqual(names("aaaaaaaa1111/x", { url: "http://arxiv.org/abs/1706.03762v5" }), ["arxiv:1706.03762", "pdf:aaaaaaaa1111"], "versions of one preprint are one paper");
assert.deepEqual(plain(Papers.aliasesFor({ fingerprint: "bbbbbbbb1111/", firstPage: "arXiv:2301.12345v2 [cs.CL] ... https://doi.org/10.1000/cited" }).aliases), ["arxiv:2301.12345", "pdf:bbbbbbbb1111"]);

// The same paper as three files, known by different names, becomes one paper.
const first = await Papers.link(names("aaaaaaaa1111/x", { DOI: "10.1234/abc" }), { title: "Paper" });
const second = await Papers.link(names("bbbbbbbb2222/y", { title: "A sufficiently long and specific paper title" }));
assert.notEqual(first, second);
const joined = await Papers.link(names("cccccccc3333/z", { DOI: "10.1234/ABC", title: "A Sufficiently Long and Specific Paper Title!" }));
assert.ok(joined === first || joined === second);
assert.deepEqual(plain(await Papers.copiesOf(joined)).sort(), ["aaaaaaaa1111", "bbbbbbbb2222", "cccccccc3333"]);
assert.equal((await Papers.info(joined)).title, "Paper");
// Two papers cut out of one proceedings file share its PDF ID but stay apart.
const talkA = await Papers.link(names("dddddddd4444/1", { DOI: "10.5555/one", title: "The first paper of the proceedings volume" }));
const talkB = await Papers.link(names("dddddddd4444/2", { DOI: "10.5555/two", title: "The second paper of the proceedings volume" }));
assert.notEqual(talkA, talkB, "different DOI and title: different papers, even with one PDF ID");

// ---- A printed page and its parsed layout
const view = [0, 0, 600, 800];
const paragraphs = [
  "Federated learning enables collaborative training of neural network models without sharing raw data between clients.",
  "The server aggregates local gradients in every round and returns the updated global weights to all participants.",
  "Our experiments show that the proposed compression reduces communication by a factor of 12.5 on both benchmarks."
];
const print = (texts, { shiftY = 0, extra = [] } = {}) => ({
  view, chars: [...texts.map((text, i) => [text, 60, 700 - i * 100 + shiftY]), ...extra].flatMap(([text, x, y]) =>
    [...text].map((u, i) => ({ u, rect: [x + i * 4, y, x + i * 4 + 4, y + 10], fontName: "Times", fontSize: 10, baseline: y + 2, lineBreakAfter: i === text.length - 1, paragraphBreakAfter: i === text.length - 1 })))
});
const parsed = (texts, page = 0) => texts.map((text, i) => ({ type: "text", id: `${page}-${i}`, page_idx: page, text,
  bbox: [95, (800 - (712 - i * 100)) / 0.8, 105 + (text.length * 4 + 6) / 0.6, (800 - (698 - i * 100)) / 0.8] }));
const layout = parsed(paragraphs);
assert.equal(Papers.layoutFits(layout, print(paragraphs)), true);
assert.equal(Papers.layoutFits(layout, print(paragraphs, { extra: [["Downloaded by a library on 1 May", 60, 20]] })), true, "a download stamp does not matter");
assert.equal(Papers.layoutFits(layout, print(paragraphs, { shiftY: -60 })), false, "same words in other places: the boxes are wrong");
assert.equal(Papers.layoutFits(layout, print([paragraphs[0], ...["Another paragraph about something entirely different that was never parsed before here.", "And one more unrelated paragraph, which also does not occur in the saved layout at all."]])), false);
assert.equal(Papers.layoutFits(layout, { view, chars: [] }), null, "a scan cannot be checked");

// ---- Finding layouts and translations of the other copy, with a cover page inserted
const now = Math.floor(Date.now() / 1000);
const page = (texts, index, saved) => ({ index, language: "zh", saved, ...print(texts) });
const units = (texts, index = 0, saved = null) => PLAN.plan({ ...page(texts, index), items: parsed(texts, index), language: "zh", paragraphs: [], saved });
const own = units(paragraphs);
const chinese = ["联邦学习使多个客户端能够在不共享原始数据的情况下协同训练神经网络模型，从而兼顾隐私与协作。", "服务器在每一轮中聚合本地梯度，并把更新后的全局权重返回给所有参与者，供下一轮训练使用。", null];
own.forEach((unit, i) => {
  // Keep protected expressions exactly as the model would.
  const ids = (unit.modelText.match(/⟦D+\d+⟧/gu) || []).join("、");
  unit.translation = (chinese[i] || "我们的实验表明，所提出的压缩方法在两个基准测试上都明显减少了通信量，减少的倍数为") + ids;
  if (!chinese[i] && !ids) unit.translation += "12.5 倍。";
});
db.put({ attachment_key: "1_COPYA", slot: "page:0:zh", fingerprint: "aaaaaaaa1111/x", payload: PLAN.records(own), updated_at: now });
db.put({ attachment_key: "1_COPYA", slot: "parse:mineru", fingerprint: "aaaaaaaa1111/x", payload: { version: 3, items: layout }, updated_at: now });

const sources = await Papers.layouts(joined, "1_COPYC", "cccccccc3333/z", "paddleocr:VL");
assert.equal(sources.length, 1);
const shifted = Papers.layoutFor(sources, page(paragraphs, 1), { count: 2 });
assert.equal(shifted?.provider, "mineru", "a layout from another parser is used rather than parsing again");
assert.ok(shifted.items.length === 3 && shifted.items.every((entry) => entry.page_idx === 1), "the inserted cover page is accounted for");
assert.equal(Papers.layoutFor(sources, page(["Nothing on this page was ever parsed, so there is nothing in the cache that could be used for it."], 0), { count: 2 }), null);
assert.equal(Papers.layoutFor(sources, page(paragraphs, 1), { count: 2, only: "paddleocr:VL" }), null, "a retranslation with another parser parses again");

const library = PLAN.library(await Papers.translations(joined, "cccccccc3333/z", "zh"));
const other = units(paragraphs, 1);
assert.equal(PLAN.adopt(other, library, { index: 1 }).length, 3, "every passage comes back in the other PDF");
assert.deepEqual(plain(other.map((unit) => unit.translation)), plain(own.map((unit) => unit.translation)));

// Accuracy: anything that changed in the text is not reused.
const edited = units([paragraphs[0], paragraphs[1].replace("every round", "every second round"), paragraphs[2].replace("12.5", "13.5")], 0);
PLAN.adopt(edited, library, { index: 0 });
assert.deepEqual(plain(edited.map((unit) => !!unit.translation)), [true, false, false], "an edited sentence or number is translated anew");
// Line-end hyphens and ligatures are typesetting, not text.
const typeset = units([paragraphs[0].replace("collaborative", "collabora- tive"), paragraphs[1], paragraphs[2]], 0);
assert.ok(PLAN.adopt(typeset, library, { index: 0 }).some(({ unit }) => unit === typeset[0]));
// After "retranslate" the old text must not come back.
const again = units(paragraphs, 0);
assert.equal(PLAN.adopt(again, library, { index: 0, resetAt: Date.now() + 1000 }).length, 0);
// Another target language never matches.
assert.equal((await Papers.translations(joined, "cccccccc3333/z", "en")).length, 0);
// A reviewed passage wins over a machine translation of this copy.
const reviewed = plain(PLAN.records([own[0]]))[0];
const machine = units(paragraphs, 0);
machine[0].translation = "机器译文";
PLAN.adopt(machine, PLAN.library([{ entry: { ...reviewed, text: "人工校译后的译文", manual: true }, at: 5, page: 0 }]), { index: 0 });
assert.equal(machine[0].translation, "人工校译后的译文");
assert.equal(machine[0].manual, true);
// A sentence stitched across pages contains words of the next page; it is left out.
assert.equal(PLAN.library([{ entry: { ...reviewed, bridge: { kind: "owner" } }, at: 5, page: 0 }]).size, 0);
// A short label with two meanings is not guessed.
const label = (text, at, index) => ({ entry: { identity: "l", contract: JSON.stringify(["Rate", []]), text }, at, page: index });
const unit = () => ({ source: "Rate", modelText: "Rate", tokens: [], translation: "", language: "zh", role: "table_label" });
let guess = unit();
PLAN.adopt([guess], PLAN.library([label("速率", 1, 3), label("比例", 2, 5)]), { index: 0 });
assert.equal(guess.translation, "");
PLAN.adopt([guess], PLAN.library([label("速率", 1, 3), label("比例", 2, 5)]), { index: 3 });
assert.equal(guess.translation, "速率");

// Layouts are never taken from another file just because the PDF ID matches.
db.put({ attachment_key: "1_TALKA", slot: "parse:mineru", fingerprint: "dddddddd4444/1", payload: { version: 3, items: layout }, updated_at: now });
assert.equal(await Store.comparisonData("1_TALKB", "dddddddd4444/2", "parse:mineru"), null);
assert.ok(await Store.comparisonData("1_SAMEFILE", "dddddddd4444/1", "parse:mineru"), "the identical file shares it directly");
assert.equal(Papers.layoutFor(await Papers.layouts(talkB, "1_TALKB", "dddddddd4444/2", "mineru"), page(["A completely different talk was printed on the first page of this second file, about other things."], 0), { count: 1 }), null);
// Switched off: only the PDF itself.
prefs.set("cache.shareByFingerprint", false);
assert.equal((await Papers.translations(joined, "cccccccc3333/z", "zh")).length, 0);
prefs.delete("cache.shareByFingerprint");

console.log("PASS paperCache: identity, proceedings, layout check, page shift, passage reuse, edits and retranslation");
