// What decides how soon a page is ready: request sizes, seams beside the text, reasoning, OCR polling.
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const root = process.env.SCRIPTS || new URL("../addon/content/scripts/", import.meta.url).pathname;
const config = { baseURL: "https://x/v1", model: "m", concurrency: 8 };
const D = {
  log() {}, t: (k) => k, bilingual: (zh) => zh,
  prefs: { llmConfig: () => config, get: () => "" },
  PARSE_LANGUAGES: { zh: { instruction: "Simplified Chinese" } },
  ParallelInk: {},
};
const scope = vm.createContext({ DeepRead: D, console, setTimeout, clearTimeout, URL, AbortController, Intl, Services: {} });
for (const file of ["services/llm", "services/parallelSentences", "services/parallelInline", "services/translationLayout",
  "services/continuations", "services/parallelPage", "services/parallelTerms", "reader/parallelReader"])
  vm.runInContext(fs.readFileSync(root + file + ".js", "utf8"), scope, { filename: file });

const PROSE = "The proposed method reduces the communication cost of every training round while the final accuracy stays close to the centralized baseline in all of the experiments. ";
const unit = (id, rect, text) => ({ source: text, modelText: text, styled: text, rect, size: 10, role: "text", language: "zh", tokens: [], translation: "", id });
const zh = (text) => "本文提出的方法在保持最终精度的同时减少了每一轮训练的通信开销".repeat(Math.ceil(text.length / 60)) + "。";

/** One two-column page with a sentence broken between the columns. */
function makePage() {
  const units = [];
  for (let i = 0; i < 6; i++) units.push(unit("L" + i, [50, 700 - i * 100, 290, 790 - i * 100], `Part ${"ABCDEF"[i]}. ` + PROSE.repeat(4).trim()));
  units.push(unit("tail", [50, 100, 290, 180], PROSE.repeat(3) + "In our experiments, the learned model and its"));
  units.push(unit("head", [310, 700, 550, 790], "local updates improve the accuracy of the aggregated classifier across all of the benchmarks. " + PROSE.repeat(3).trim()));
  for (let i = 0; i < 6; i++) units.push(unit("R" + i, [310, 600 - i * 95, 550, 690 - i * 95], `Case ${"ABCDEF"[i]}. ` + PROSE.repeat(4).trim()));
  return { index: 0, language: "zh", fingerprint: "f", view: [0, 0, 600, 800], units };
}

async function run(page, { concurrency = 8, latency = () => 5 } = {}) {
  const reader = Object.create(D.ParallelReader.prototype);
  Object.assign(reader, { count: 1, status: {}, session: {}, stageLog: [], async checkpoint() {} });
  const log = [];
  let active = 0, peak = 0;
  const waiting = [];
  const request = async (options) => {
    if (active >= concurrency) await new Promise((r) => waiting.push(r));
    peak = Math.max(peak, ++active);
    const text = options.messages[0].content;
    const rows = text.includes("Source units") ? JSON.parse(text.slice(text.indexOf("\n") + 1)) : [];
    const call = { ids: rows.map((r) => r.id), chars: rows.reduce((n, r) => n + r.source_text.length, 0), start: performance.now(), effort: options.reasoningEffort };
    log.push(call);
    await new Promise((r) => setTimeout(r, latency(call)));
    call.end = performance.now();
    active--; waiting.shift()?.();
    if (!rows.length) return { content: '{"joint":"","left":"","right":""}' };
    return { content: JSON.stringify({ translations: rows.map((r) => ({ id: r.id, translation: zh(r.source_text) })) }) };
  };
  const t0 = performance.now();
  await reader.translatePageText(page, new AbortController().signal, concurrency, [], null, request);
  return { log, peak, ms: performance.now() - t0, stages: reader.stageLog.map((e) => e.step) };
}
export { run, makePage, D };

if (!process.env.BENCH) {
  const page = makePage();
  const BRIDGE = D.ParallelBridge;
  assert.equal(BRIDGE.findCrossColumnSeams(page.units, { pageIndex: 0, pageHeight: 800 }).length, 1, "the fixture has one broken sentence");
  const { log, stages } = await run(page, { latency: (c) => (c.ids.some((id) => !/^\d/.test(id)) || !c.ids.length ? 60 : 20) });
  assert.ok(page.units.every((u) => u.translation), "every passage is translated");
  assert.ok(page.units.find((u) => u.id === "head").bridge, "the broken sentence is still joined");
  const seam = log.filter((c) => !c.ids.length || c.ids.some((id) => !/^\d/.test(id)));
  const body = log.filter((c) => !seam.includes(c));
  assert.ok(seam.length && body.length);
  assert.ok(Math.min(...body.map((c) => c.start)) < Math.min(...seam.map((c) => c.end)), "the text does not wait for the seam");
  assert.ok(log.every((c) => c.effort === "low"));
  assert.equal(stages.filter((s) => s === "done").length, 1, "one closing line per page");
  const seen = body.flatMap((c) => c.ids).length;
  assert.equal(seen, 12, "no passage is sent twice");

  // The last passages of a page wait for the neighbour, not for the rest of the text; failures still surface.
  const broken = makePage();
  const reader = Object.create(D.ParallelReader.prototype);
  Object.assign(reader, { count: 1, status: {}, session: {}, async checkpoint() {} });
  await assert.rejects(reader.translatePageText(broken, new AbortController().signal, 8, [], null,
    async () => { throw Object.assign(new Error("LLM HTTP 401"), { status: 401 }); }), /401/);

  // Requests: spread over what may run together, never beyond the limits, never tiny.
  const sizes = async (concurrency, limits, count = 10) => {
    const units = Array.from({ length: count }, (_, i) => unit(i, [0, 0, 10, 10], `Part ${String.fromCharCode(65 + i)}. ` + PROSE.repeat(4).trim()));
    const out = [];
    await D.ParallelPage.translate(units, { language: "zh", concurrency, limits, request: async (o) => {
      const rows = JSON.parse(o.messages[0].content.split("\n").slice(1).join("\n"));
      out.push(rows.reduce((n, r) => n + r.source_text.length, 0));
      return { content: JSON.stringify({ translations: rows.map((r) => ({ id: r.id, translation: zh(r.source_text) })) }) };
    } });
    return out;
  };
  const large = { units: 14, chars: 9000 };
  assert.equal((await sizes(1, large)).length, 1, "nothing runs together: one request");
  assert.ok((await sizes(8, large)).length >= 6, "eight may run together: the page is split");
  assert.ok(Math.max(...await sizes(1, { units: 6, chars: 3600 })) <= 3600);
  assert.equal((await sizes(64, large, 2)).length, 2);

  // DeepSeek V4 thinks at "high" by default; translation asks for less. deepseek-chat must not be switched on.
  const efforts = async (model, chosen = "") => {
    let body;
    scope.fetch = async (_url, init) => { body = JSON.parse(init.body); return { ok: true, json: async () => ({ choices: [{ message: { content: "ok" } }] }) }; };
    await D.LLM.complete({ config: { ...config, model, reasoningEffort: chosen }, messages: [], reasoningEffort: "low" });
    return body.reasoning_effort;
  };
  for (const model of ["deepseek-flash", "deepseek-v4-pro", "vendor/deepseek-v4-flash"]) assert.equal(await efforts(model), "low", model);
  for (const model of ["deepseek-chat", "deepseek-v3", "deepseek-reasoner", "qwen-plus"]) assert.equal(await efforts(model), undefined, model);
  assert.equal(await efforts("deepseek-flash", "none"), "none", "the user's own level wins");
  assert.equal(await efforts("deepseek-flash", "high"), "high");

  // PaddleOCR: a quick job is noticed early, a long one is not asked about more often than before.
  vm.runInContext(fs.readFileSync(root + "services/paddleOCR.js", "utf8"), scope);
  const waits = [];
  let polls = 0;
  scope.FormData = FormData; scope.Blob = Blob;
  D.Parser = { _deadline: (signal) => ({ signal, clear() {} }), _throwIfAborted() {}, _sleep: async (ms) => waits.push(ms) };
  scope.fetch = async (url, init) => ({ ok: true, json: async () => init.method === "POST" ? { data: { jobId: "j" } }
    : { data: ++polls > 5 ? { state: "failed", errorMsg: "stop" } : { state: "running" } } });
  await assert.rejects(D.PaddleOCR.parse({ cfg: { paddleToken: "fake-token", paddleModel: "m" }, bytes: new Uint8Array(1), status() {} }), /stop/);
  assert.deepEqual(waits, [1500, 2000, 3000, 5000, 5000]);
  console.log("translationSpeed: ok");
}
