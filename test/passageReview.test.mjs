// One passage the model keeps getting wrong: numbers in two languages, what an answer is worth, and the page around it.
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { right, wrong } from './numberPairs.mjs';
const read = (file) => readFileSync(new URL('../addon/content/' + file, import.meta.url), 'utf8');
function scripts(more, own) {
  const scope = vm.createContext({ DeepRead: { bilingual: (zh) => zh, ...own }, AbortController, setTimeout, clearTimeout, Intl, URL });
  const run = (file) => vm.runInContext(read(file), scope);
  run('lib/retainpdf/rendering/rects.js');
  run('scripts/services/textLayerParser.js');
  for (const name of ['services/typography','services/translationLayout','services/parallelSentences','services/continuations','reader/overlay','services/parallelInline','services/parallelVisual','services/parallelFrames','services/parallelPage']) run('scripts/' + name + '.js');
  more?.(run);
  scope.DeepRead.ParallelTypeset = { engine: () => scope.RetainPdfRendering };
  return scope.DeepRead;
}
const D = scripts(), P = D.ParallelPage, I = D.ParallelInline;
const language = "zh", signal = new AbortController().signal;
const unit = (text, ...formulas) => ({ source: text.replace(/⟦D(\d+)⟧/gu, (_, n) => formulas[n]), modelText: text, language, role: "text", translation: "", rect: [0, 0, 10, 10],
  tokens: formulas.map((tex, i) => ({ id: `⟦D${i}⟧`, kind: "math", source: tex, display: tex })) });

{
  // The same numbers, written the Chinese way.
  const same = [
    ["The 2D image ⟦D0⟧ is used.", "使用二维图像 $x$。", "x"],
    ["In the 1st stage ⟦D0⟧ of 10,000 samples", "在一万个样本的第一阶段 $x$", "x"],
    ["with 20% of data", "用百分之二十的数据"], ["1.5 million tokens", "150万个词元"], ["1.5 million tokens", "一百五十万个词元"],
    ["in 2020, 32 of 100 runs", "2020年，一百次运行中有三十二次"], ["in 2020", "二〇二〇年"], ["a 3-fold rise", "增至三倍"], ["3/4 of them", "其中四分之三"],
    ["in the 1990s", "在上世纪90年代"], ["December 5, 2020", "2020年12月5日"], ["three stages", "3个阶段"], ["0.5 of", "一半的"], ["1 image", "一张图像"],
    ["using 5 layers and 2 heads", "使用五层和两个头"], ["The 21st century", "二十一世纪"], ["10K samples", "1万个样本"], ["10K samples", "10K 个样本"],
    ["3.5 billion", "三十五亿"], ["a factor of 1.5", "一点五倍"], ["Type II error in 5 runs", "5次运行中的二类错误"]
  ];
  for (const [source, text, ...tex] of same) assert.ok(I.keepsValues(unit(source, ...tex), text), `${source} → ${text}: ${JSON.stringify(I.compareValues?.(unit(source, ...tex), text))}`);
  // Another number, or none.
  const other = [
    ["The 2D image", "三维图像"], ["The 2D image", "图像"], ["the 1st stage", "第二阶段"], ["10,000 samples", "一千个样本"], ["10,000 samples", "10万个样本"],
    ["Table 1 shows", "表二给出了一个结果"], ["Table 1 shows", "该表给出了一个结果"], ["5.6%", "6.5%"], ["three stages of 5 runs", "5次运行的四个阶段"], ["5, 5 and 7", "5、7 和 7"],
    ["1.5 million", "1.5亿"], ["0.3 and 0.8", "0.3 和 0.7"], ["20% data", "百分之三十的数据，一致"], ["in 2020", "在2021年"], ["with 5 layers", "使用六层"], ["x ⟦D0⟧ y", "某某", "m=10"]
  ];
  for (const [source, text, ...tex] of other) assert.ok(!I.keepsValues(unit(source, ...tex), text), `${source} → ${text}`);
}

{
  // Whole sentences: with the numbers as placeholders the model lost, and with the numbers in the text. A right translation
  // is shown as it is; one with another number, sign or unit is refused or marked.
  const forms = (text) => {
    const tokens = [], modelText = text.replace(/(?<![\w.])\d[\d,]*(?:\.\d+)?%?(?![\w%])/gu, (n) => (tokens.push({ id: `⟦D${tokens.length}⟧`, kind: "number", source: n, display: n }), tokens.at(-1).id));
    return [unit(text), ...(tokens.length ? [{ ...unit(text), modelText, tokens }] : [])];
  };
  const judged = (u, text) => { const { refused, review } = P.assess(u, text); return refused || review || "shown"; }, off = [];
  for (const [text, translation] of right) for (const u of forms(text)) if (judged(u, translation) !== "shown") off.push(["right", judged(u, translation), text, translation]);
  for (const [text, translation] of wrong) for (const u of forms(text)) if (judged(u, translation) === "shown") off.push(["wrong", "shown", text, translation]);
  assert.deepEqual(off, []);
  // A spelled number is no reason to leave a passage in English, whatever stands for it.
  assert.equal(P.assess(unit("At ⟦D0⟧ they surveyed two hundred users in 2019.", "$x_i$"), "他们在2019年于 $x_i$ 调查了200名用户。").review, undefined);
  assert.match(P.assess(unit("At ⟦D0⟧ they surveyed two hundred users in 2019.", "$x_i$"), "他们在2019年于 $x_i$ 调查了300名用户。").review, /^number_doubt:two hundred/u);
  // Placeholders in order, the words beside them not.
  assert.deepEqual([P.assess(unit("One third of ⟦D0⟧ was used.", "$x_i$"), "⟦D0⟧的三分之二被使用。")].map((a) => [a.loose, a.review, a.rank]), [[false, "number_doubt:One third", 1.5]]);
  // Two values that changed places between two names. Chinese word order alone is no reason.
  const swapped = (text) => P.assess(unit("BERT reaches 91.2% and GPT reaches 88.4%."), text).review || "";
  assert.equal(swapped("BERT 达到 91.2%，GPT 达到 88.4%。"), "");
  assert.equal(swapped("GPT 达到 88.4%，而 BERT 达到 91.2%。"), "");
  assert.match(swapped("BERT 达到 88.4%，GPT 达到 91.2%。"), /^number_doubt/u);
  assert.match(I.reasonText("number_doubt:7B"), /数字可能与原文不一致（7B）/u);
}
{
  // Formulas: copied without the dollar signs they are the printed ones again; gone or changed they are marked.
  const D0 = "$ A \\rightarrow \\infty $", u = () => unit("Letting first ⟦D0⟧ and then the other one proves the claim of the theorem.", D0);
  assert.equal(I.heal(u(), "先令A\\rightarrow\\infty，再令另一个，即证得定理的结论。"), "先令⟦D0⟧，再令另一个，即证得定理的结论。");
  const formula = (tex, text) => P.assess(unit("The value ⟦D0⟧ is used by all the models of this chapter.", tex), text).review;
  assert.equal(formula("$x_i$", "本章所有模型都使用数值 $x_i$。"), undefined);
  assert.equal(formula("$x_i$", "本章所有模型都使用数值 $x_i+1$。"), "formula:x_i+1");
  assert.equal(formula("$\\lambda$", "本章所有模型都使用该数值。"), "formula:\\lambda");
  assert.equal(formula("𝑥", "本章所有模型都使用该数值。"), "formula:𝑥");
}

const long = () => unit("The evaluation of ⟦D0⟧ on 2D images shows that the 1st method reaches 95.5 percent of the accuracy that people expect from a trained expert.", "$x_i$");
{
  const worth = (text) => { const { refused, rank, review } = P.assess(long(), text); return refused || (review ? "marked " + review : "rank " + rank); };
  assert.equal(worth("在二维图像上对⟦D0⟧的评估表明，第一种方法达到了人们对受过训练的专家所期望的准确率的95.5%。"), "rank 0");
  assert.equal(worth("在二维图像上对 $x_i$ 的评估表明，第一种方法达到了人们对受过训练的专家所期望的准确率的95.5%。"), "rank 1");
  assert.equal(worth("在二维图像上的评估表明，第一种方法达到了人们对受过训练的专家所期望的准确率的95.5%。"), "marked formula:x_i");
  assert.equal(worth("在二维图像上对 $x_i$ 的评估表明，第一种方法达到了人们对受过训练的专家所期望的准确率。"), "marked number_lost:95.5");
  assert.equal(worth("在二维图像上对 $x_i$ 的评估表明，第一种方法达到了人们对受过训练的专家所期望的准确率的96.5%。"), "numbers:95.5", "a changed number is never shown");
  assert.equal(worth("在三维图像上对 $x_i$ 的评估表明，第一种方法达到了人们对受过训练的专家所期望的准确率的95.5%。"), "numbers:2");
  assert.equal(worth("在图像上对 $x_i$ 的评估表明，这种方法达到了人们对受过训练的专家所期望的准确率。"), "numbers:2", "nor one without its numbers");
  assert.equal(P.assess(long(), "评估。", { any: true }).review, "coverage", "unless the reader asked for this one passage");
  assert.equal(worth(""), "missing");
  assert.equal(worth(long().source), "source_echo");
  assert.equal(P.assess(unit("© The Author(s) 2024"), "© The Author(s) 2024").rank, 0, "a copyright line may stay as it is");
  assert.equal(P.assess(unit("Methods and Results"), "Methods and Results").refused, "source_echo");
  assert.equal(worth("评估。"), "coverage", "two characters are no translation of a paragraph");
}

const prose = (name) => unit(`${name} is a paragraph about the evaluation of learning systems that matter to everyone who relies on them in daily work.`);
const chinese = "这一段说明了对学习系统的评估，这些系统对每一个在日常工作中依赖它们的人都很重要。";
const rowsOf = (args) => { const text = args.messages[0].content; return JSON.parse(text.slice(text.indexOf("[{"))); };
/** `answer(source_text)` gives a translation, or null to leave the row out. */
const page = async (units, answer, options) => {
  const asked = [], saved = [];
  const request = async (args) => {
    const rows = rowsOf(args);
    asked.push(rows.map((r) => r.source_text));
    return { content: JSON.stringify({ translations: rows.map((r) => ({ id: r.id, translation: answer(r.source_text) })).filter((r) => r.translation !== null) }) };
  };
  const error = await P.translate(units, { language, signal, request, free: true, onProgress: (changed) => { saved.push(...changed); }, ...options }).then(() => null, (e) => e);
  return { asked, saved, error, about: (word) => asked.filter((rows) => rows.some((r) => r.includes(word))).length };
};
const settle = (refused) => refused.length <= 1;
{
  // A model that echoes one passage forever: the others are done, the page is finished, the source stays there, marked.
  const units = ["Alpha", "Beta", "Gamma", "Delta"].map(prose), echo = (text) => text.startsWith("Beta") ? text : chinese;
  const run = await page(units, echo, { settle });
  assert.ok(!run.error, run.error?.message);
  assert.deepEqual(units.map((u) => u.review || ""), ["", "source_echo", "", ""]);
  assert.ok(units[1].retainedOriginal && units[1].translation === units[1].source);
  assert.ok(run.saved.includes(units[1]) && run.saved.length === 4, "it is saved like the others");
  assert.ok(run.about("Beta") <= 6, "requests for one passage are limited: " + run.about("Beta"));

  // Nobody agrees to keep the original: the error names the passage and the reason.
  const again = ["Alpha", "Beta"].map(prose), refused = await page(again, echo);
  assert.ok(refused.error?.incomplete && again[0].translation === chinese && !again[1].translation);
  assert.match(refused.error.message, /「Beta is a paragraph about the evaluation.*…」模型把英文原样还了回来/u);
  assert.equal(refused.error.passages.length, 1);
  assert.ok(refused.error.passages[0].unit === again[1] && refused.error.passages[0].excerpt.length <= 42);
}
{
  // The best of all answers is shown, whichever came first.
  const units = [long(), prose("Alpha")], short = "在二维图像上的评估表明，第一种方法达到了人们对受过训练的专家所期望的准确率的95.5%。";
  const run = await page(units, (text) => text.startsWith("Alpha") ? chinese : text.includes("⟦D0⟧") ? short : text.includes("$x_i$") ? short.replace("95.5%", "大部分") : null);
  assert.ok(!run.error, run.error?.message);
  assert.equal(units[0].translation, short);
  assert.equal(units[0].review, "formula:x_i");
  assert.ok(units[0].loose && !units[0].retainedOriginal);
  assert.ok(run.about("95.5 percent") <= 6, run.about("95.5 percent"));
  // Always another number: no translation, and the reason says which.
  const wrong = [long(), prose("Alpha")], lied = await page(wrong, (text) => text.startsWith("Alpha") ? chinese : text.includes("95.5") && text.includes("x_i") || text.includes("⟦D0⟧") ? short.replace("95.5", "96.5") : null, { settle });
  assert.ok(!lied.error && wrong[0].retainedOriginal && wrong[0].translation === wrong[0].modelText);
  assert.equal(wrong[0].review, "numbers:95.5");
  assert.match(I.reasonText(wrong[0].review), /数字与原文对不上（95\.5）/u);
  // What it is about has not changed.
  assert.equal(JSON.stringify([wrong[0].source, wrong[0].modelText, wrong[0].tokens, wrong[0].rect]), JSON.stringify([long().source, long().modelText, long().tokens, long().rect]));
}
{
  // In order but for a number beside the placeholders: one repair, then it is shown with a mark.
  const text = "One third of ⟦D0⟧ was used for the evaluation of the learning systems that people rely on.", bad = "⟦D0⟧的三分之二被用于评估人们所依赖的学习系统。";
  for (const better of [false, true]) {
    const units = [unit(text, "$x_i$"), prose("Alpha")]; let n = 0;
    const run = await page(units, (row) => row.startsWith("Alpha") ? chinese : better && n++ ? bad.replace("分之二", "分之一") : bad);
    assert.ok(!run.error, run.error?.message);
    assert.deepEqual([units[0].review, !!units[0].loose, units[0].translation], better ? [undefined, false, bad.replace("分之二", "分之一")] : ["number_doubt:One third", false, bad]);
    assert.equal(run.about("One third"), 2);
    const back = [{ ...units[0], translation: "", review: undefined }];
    P.hydrate(back, P.records([units[0]]));
    assert.deepEqual([back[0].translation, back[0].review], [units[0].translation, units[0].review]);
  }
}
{
  // What a model that only repeats the English costs. No request is sent twice.
  const names = [..."ABCDEFGHIJKLMNO"], dense = (name) => unit(`${name}lpha gave ⟦D0⟧ points on the first task, ⟦D1⟧ points on the second task, ⟦D2⟧ points on the third task, ⟦D3⟧ points on the fourth task, ⟦D4⟧ points on the fifth task and ⟦D5⟧ points on the last task.`, "$a_1$", "$a_2$", "$a_3$", "$a_4$", "$a_5$", "$a_6$");
  const sent = [], count = (run) => { sent.push(run.asked.length); return run; };
  const twice = (run) => { const seen = run.asked.slice(3).map((rows) => JSON.stringify(rows)); return seen.length - new Set(seen).size; };
  const all = count(await page(names.map(dense), (row) => row));
  assert.ok(all.error?.passages.length === 15 && sent[0] <= 36, "requests for 15 echoed passages: " + sent[0]);
  const one = await page([dense("A"), prose("Beta")], (row) => row.startsWith("Beta") ? chinese : row, { settle });
  assert.equal(twice(one), 0, "the same request again");
  // One that cannot be translated does not take the others with it, not even after many of them.
  const mixed = [...names.map(dense), ...["Beta", "Gamma"].map(prose)], run = count(await page(mixed, (row) => /^(?:Beta|Gamma)/u.test(row) ? chinese : row));
  assert.ok(mixed.slice(-2).every((u) => u.translation === chinese) && run.error.passages.length === 15);
}
{
  // Many pieces are put together only after the passage was asked for as a whole.
  const formulas = Array.from({ length: 30 }, (_, i) => `$q_{${i}}$`), text = "Here " + formulas.map((_, i) => `the value ⟦D${i}⟧ is used`).join(" and ") + ".";
  const units = [unit(text, ...formulas), prose("Alpha")];
  const run = await page(units, (row) => row.startsWith("Alpha") ? chinese : /^Here the value ⟦|q_/u.test(row) ? row : "使用该值");
  assert.ok(!run.error, run.error?.message);
  assert.ok(!units[0].review && (units[0].translation.match(/⟦D\d+⟧/gu) || []).length === 30);
  const whole = run.asked.findIndex((rows) => rows.some((r) => r.includes("q_"))), pieces = run.asked.findIndex((rows) => rows.length === 8);
  assert.ok(whole > 0 && whole < pieces, `${whole} ${pieces}`);
}
{
  // Saved, read back, not asked for again by itself; and asked for again by hand.
  const kept = Object.assign(prose("Beta"), { translation: prose("Beta").source, retainedOriginal: true, review: "source_echo" });
  const marked = Object.assign(long(), { translation: "在二维图像上的评估表明，第一种方法达到了人们期望的准确率的95.5%。", loose: true, review: "formula:x_i" });
  const rows = JSON.parse(JSON.stringify(P.records([kept, marked]))), blank = (u) => ({ ...u, translation: "", review: undefined, retainedOriginal: false, loose: false });
  assert.deepEqual(rows.map((r) => [r.review, !!r.retainedOriginal, !!r.loose]), [["source_echo", true, false], ["formula:x_i", false, true]]);
  const back = [kept, marked].map(blank);
  P.hydrate(back, rows);
  assert.deepEqual(back.map((u) => [u.translation, u.review]), [kept, marked].map((u) => [u.translation, u.review]));
  const byHand = [kept, marked].map((u) => ({ ...blank(u), redo: true }));
  P.hydrate(byHand, rows);
  assert.deepEqual(byHand.map((u) => u.translation), ["", marked.translation], "the original is open again, a marked translation stays until a better one is there");
  // 1.0.11 knows nothing of `review`. A row without it means the same to it and must mean the same here.
  const old = [kept, marked].map(blank);
  P.hydrate(old, rows.map(({ review, ...row }) => row));
  assert.deepEqual(old.map((u) => [u.translation, u.review]), [[kept.translation, undefined], [marked.translation, undefined]]);
}
{
  // Weak models wrap, cut off or simplify the JSON. What arrived whole counts.
  const rows = [{ id: "0:u0", source_text: "One" }, { id: "1:u0", source_text: "Two" }], T = D.TranslationLayout;
  const got = async (content) => (await T.requestUnits(rows.map((r) => ({ ...r, kind: "paragraph" })), { request: async () => ({ content }), targetLang: language, signal })).map((r) => r?.translation || "");
  const row = (n, text) => JSON.stringify({ id: n + ":u0", translation: text });
  assert.deepEqual(Array.from(await got(`{"translations":[${row(0, "一")},${row(1, "二")}`)).join(), "一,二");
  assert.deepEqual(Array.from(await got(`好的，译文如下：\n{"translations":[${row(0, "一")},${row(1, "二")}]}\n希望对你有帮助。`)).join(), "一,二");
  assert.deepEqual(Array.from(await got(`[${row(0, "一")},${row(1, "二")}]`)).join(), "一,二");
}
{
  // Translated anew into another edition: an answer that failed the checks does not push out the older text, nor bring back English.
  const D = scripts((run) => { for (const name of ["parallelTerms", "../reader/parallelReader"]) run(`scripts/services/${name}.js`); }, {
    log() {}, prefs: { llmConfig: () => ({ model: "new", concurrency: 1 }), get: () => "" }, LLM: { isConfigured: () => true, batchLimits: () => undefined }, ParallelInk: {}
  });
  for (const selection of [undefined, { all: true }]) {
    const units = ["Alpha", "Beta", "Gamma"].map(prose), reader = Object.create(D.ParallelReader.prototype), saved = [];
    Object.assign(reader, { status: {}, stageLog: [], checkpoint: async (_, changed) => { saved.push(...changed); } });
    units[1].earlier = { translation: "旧译文。", by: "old", loose: false };
    const request = async (args) => ({ content: JSON.stringify({ translations: rowsOf(args).map((r) => ({ id: r.id, translation: r.source_text.startsWith("Beta") ? r.source_text : chinese })) }) });
    await reader.translatePassages({ index: 0, language, units }, units, { signal, concurrency: 1, glossary: [], selection, request: Object.assign(request, { config: { model: "new" } }), totals: { translated: 0, kept: 0 } });
    assert.equal(units[0].translation, chinese);
    assert.deepEqual([units[1].translation, units[1].review, units[1].by, !!units[1].retainedOriginal], ["旧译文。", "older", "old", false]);
    assert.ok(saved.includes(units[1]), "and it is not asked for again by itself");
    const again = [{ ...units[1], translation: "", review: undefined, by: undefined }];
    D.ParallelPage.hydrate(again, D.ParallelPage.records([units[1]]));
    assert.deepEqual([again[0].translation, again[0].review, again[0].by], ["旧译文。", "older", "old"]);
  }
  assert.match(I.reasonText("older"), /仍是旧译文/u);
  // An older edition in which this passage stayed in English has nothing to show.
  const reader = Object.create(D.ParallelReader.prototype), [bad, good] = ["Alpha", "Beta"].map(prose);
  const row = (u, more) => ({ ...D.ParallelPage.records([{ ...u, ...more }])[0], at: 1 });
  Object.assign(reader, { kept: new Map(), cacheSuffix: "" });
  reader.showOlder({ index: 0, language, units: [bad, good], older: [{ translations: [row(bad, { translation: bad.source, retainedOriginal: true, review: "source_echo" }), row(good, { translation: chinese })] }] }, null);
  assert.deepEqual([bad.earlier, good.earlier.translation], [undefined, chinese]);
}
{
  // Three pages in a row without one usable passage end the run, and the message says why.
  const file = read("scripts/reader/parallelReader.js"), util = scripts((run) => run("scripts/util.js"), {}).util;
  const failureLog = new Function("DeepRead", file.slice(file.indexOf("  function failureLog()"), file.indexOf("\n  }\n", file.indexOf("  function failureLog()")) + 4) + "\nreturn failureLog;")({ util });
  const incomplete = (futile) => Object.assign(new Error("incomplete"), { incomplete: true, futile });
  const log = failureLog();
  log.add(1, incomplete(true)); log.add(2, incomplete(true));
  assert.equal(log.stop, null);
  log.add(3, incomplete(true));
  assert.ok(log.stop?.error.futile && log.error === log.stop.error);
  assert.match(util.describeError(log.stop.error).reason, /连续几页上一段也没有译成/u);
  const kept = failureLog();
  for (const index of [0, 1, 2]) kept.ok({ index, futile: true });
  assert.ok(kept.stop, "also when their originals were kept");
  const mixed = failureLog();
  for (const page of [1, 2, 3, 4]) { mixed.add(page, incomplete(true)); mixed.add(page + 10, incomplete(false)); mixed.ok({ index: page, futile: true }); mixed.ok({ index: page }); }
  assert.equal(mixed.stop, null, "a page with a translation starts the count anew");

  // Which page is one: nothing translated, and the model only repeats itself.
  const D = scripts((run) => { for (const name of ["parallelTerms", "../reader/parallelReader"]) run(`scripts/services/${name}.js`); }, {
    log() {}, prefs: { llmConfig: () => ({ model: "new", concurrency: 1 }), get: () => "" }, LLM: { isConfigured: () => true, batchLimits: () => undefined }, ParallelInk: {}
  });
  for (const good of [false, true]) {
    const units = [...["Alpha", "Beta", "Gamma", "Delta", "Kappa"].map(prose), unit("(a)")], reader = Object.assign(Object.create(D.ParallelReader.prototype), { status: {}, stageLog: [], checkpoint: async () => {} });
    const request = async (args) => ({ content: JSON.stringify({ translations: rowsOf(args).map((r) => ({ id: r.id, translation: good && r.source_text.startsWith("Alpha") ? chinese : r.source_text })) }) });
    const error = await reader.translatePassages({ index: 0, language, units }, units, { signal, concurrency: 1, glossary: [], request: Object.assign(request, { config: { model: "new" } }), totals: { translated: 0, kept: 0 } }).then(() => null, (e) => e);
    assert.deepEqual([error?.incomplete, !!error?.futile, !!error?.noRetry], [true, !good, !good]);
  }
}
console.log("passageReview: ok");
