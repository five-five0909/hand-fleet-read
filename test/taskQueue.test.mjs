// The translation task list: what every button does in every state, with a run that can hang, fail or stall.
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const root = new URL("../addon/content/scripts/", import.meta.url).pathname;
const later = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, label, ms = 3000) => {
  for (const start = Date.now(); !fn();) { if (Date.now() - start > ms) throw new Error("timed out: " + label); await later(3); }
};
const DONE = { status: "done", visited: 3, failedPages: [] };
const http = (status, body = "") => Object.assign(new Error(`LLM HTTP ${status} : ${body}`), { status, body });

function env({ open, book = async () => DONE, files = new Map(), infos = {}, parallel = 1, limit = 8, prints = {} } = {}) {
  const toasts = [], shown = [], asked = [], closed = [], opened = [];
  const reader = (id) => ({ itemID: id, type: "pdf", tabID: "tab" + id, _iframeWindow: { PDFViewerApplication: { pdfDocument: { numPages: 3, fingerprints: prints[id] ? [prints[id]] : [] } } } });
  const prefs = { "tasks.parallel": parallel, "llm.apiKey": "secret-key-123" };
  const D = {
    version: "test", log() {}, bilingual: (zh) => zh, t: (k) => k,
    prefs: { get: (k) => prefs[k], set: (k, v) => { prefs[k] = v; }, language: () => "zh", parserConfig: () => ({ provider: "builtin" }), llmConfig: () => ({ model: "m", extraHeaders: {}, concurrency: limit }) },
    Store: { latestFingerprint: async () => "" },
    Editions: { progress: async ({ key }) => infos[key] || { translatedPages: 0, totalPages: 0, fingerprint: "" } },
    LLM: { isConfigured: () => env.configured !== false },
    Toast: { show: (_doc, text) => toasts.push(text) },
    TaskUI: {
      failed: (task) => shown.push(["failed", task.title, task.failure.reason]), held: (f, n) => shown.push(["held", f.kind, n]), dismissHeld() {},
      notice: (f) => shown.push(["notice", f.kind]), shutdown() {}, askDone: async () => { asked.push("done"); return env.answer; }, askAgain: async () => { asked.push("again"); return "again"; }
    },
    ParallelReader: class { constructor(s) { this.s = s; } runBackgroundBook(o) { return book(this.s.id, o); } }
  };
  D.Session = { forReader: (r) => (r.session ||= { id: r.itemID, async init() {} }) };
  const zotero = {
    debug() {}, version: "10", DataDirectory: { dir: "/data" }, getMainWindow: () => ({ document: {}, Zotero_Tabs: { selectedID: "library", select() {}, close: (id) => closed.push(id) } }), getMainWindows: () => [],
    Reader: { _readers: [], open: open || (async (id) => { opened.push(id); return reader(id); }) },
    Items: { getByLibraryAndKeyAsync: async (_l, key) => ({ id: Number(key), getFilePathAsync: async () => "/x.pdf" }) }
  };
  const io = {
    exists: async (p) => files.has(p), readUTF8: async (p) => files.get(p), writeUTF8: async (p, t) => { files.set(p, t); }, makeDirectory: async () => {}
  };
  const scope = vm.createContext({ DeepRead: D, Zotero: zotero, console, setTimeout, clearTimeout, AbortController, crypto,
    IOUtils: io, PathUtils: { join: (...p) => p.join("/"), parent: (p) => p.replace(/\/[^/]*$/, "") } });
  for (const file of ["util.js", "services/pageRange.js", "services/retry.js", "services/batchQueue.js"]) vm.runInContext(fs.readFileSync(root + file, "utf8"), scope, { filename: file });
  D.util.errorDetail = D.util.errorDetail.bind(D.util);
  D.Retry.DELAYS.fill(2);
  Object.assign(D.BatchQueue.TIMES, { open: 120, init: 120, stall: 150, unwind: 100, tick: 10, slower: 30, faster: 60 });
  const Q = D.BatchQueue;
  return { D, Q, toasts, shown, asked, closed, opened, files, prefs, state: (id) => Q.tasks().filter((t) => t.key === "1_" + id).map((t) => t.state).join() };
}
const paper = (id, more = {}) => ({ key: "1_" + id, title: "P" + id, item: { id, libraryID: 1, key: String(id), getFilePathAsync: async () => "/x.pdf" }, totalPages: 3, translatedPages: 0, ...more });
/** A run that sends one request after another through the gate, like the real one. */
const steady = (sent, pages = 40, ms = 8) => async (id, { signal, gate, onProgress, onPage }) => {
  for (let i = 0; i < pages; i++) {
    await gate.wait(signal);
    if (signal.aborted) return { status: "aborted" };
    const r = await gate.begin(signal);
    if (!r) return { status: "aborted" };
    sent.push(id);
    await later(ms);
    gate.end(r);
    onPage(i);
    onProgress({ done: i + 1, total: pages });
  }
  return { status: "done", visited: pages, failedPages: [] };
};

{ // Stop answers at once although opening the PDF never returns; a tab that appears later is closed.
  let arrive;
  const e = env({ open: () => new Promise((r) => { arrive = r; }) });
  e.Q.enqueue([paper(1)]);
  await until(() => e.state(1) === "running", "running");
  await later(20);
  const at = Date.now();
  e.Q.stop();
  await until(() => e.Q.getStatus().mode === "stopped", "stopped");
  assert.ok(Date.now() - at < 60, "stop answers at once");
  arrive({ tabID: "late" });
  await later(10);
  assert.deepEqual(e.closed, ["late"]);
}
{ // Without a stop it ends by itself, is explained, and the next paper runs.
  const e = env({ open: async (id) => (id === 1 ? new Promise(() => {}) : { itemID: id, tabID: "t", _iframeWindow: { PDFViewerApplication: { pdfDocument: { numPages: 3 } } } }) });
  e.Q.enqueue([paper(1), paper(2)]);
  await until(() => e.Q.getStatus().mode === "done", "queue done");
  assert.equal(e.state(1), "failed");
  assert.equal(e.state(2), "done");
  assert.match(e.shown[0][2], /打开 PDF 超时/);
}
{ // Pause: no new request leaves, the one under way is kept, resume goes on.
  const sent = [], e = env({ book: steady(sent) });
  e.Q.enqueue([paper(1), paper(2)]);
  await until(() => sent.length > 3, "requests");
  e.Q.pause();
  const at = sent.length;
  assert.match(e.Q.activityText(e.Q.getStatus().current), /正在收尾：等 1 个/);
  await later(80);
  assert.equal(sent.length, at, "no request leaves while paused");
  assert.match(e.Q.activityText(e.Q.getStatus().current), /已暂停，没有请求在进行/);
  await later(170); // longer than the stall limit
  assert.equal(e.state(1), "running", "a pause is not a stall");
  e.Q.resume();
  await until(() => e.Q.getStatus().mode === "done", "finished");
  assert.equal(sent.length, 80);
}
{ // Stopping one paper while paused: the queue stays paused with the rest. Stop all ends everything.
  const sent = [], e = env({ book: steady(sent) });
  e.Q.enqueue([paper(1), paper(2)]);
  await until(() => sent.length > 1, "requests");
  e.Q.pause();
  e.Q.stopTask(e.Q.getStatus().current.id);
  await later(30);
  assert.deepEqual([e.state(1), e.state(2), e.Q.getStatus().mode], ["stopped", "queued", "paused"]);
  assert.ok(!sent.includes(2));
  e.Q.stop();
  await until(() => e.Q.getStatus().mode === "stopped", "stopped");
  assert.equal(e.state(2), "stopped");
}
{ // Skip goes on with the next paper; a stopped one can be continued.
  const sent = [], e = env({ book: steady(sent, 6) });
  e.Q.enqueue([paper(1), paper(2)]);
  await until(() => sent.length > 1, "requests");
  e.Q.skipCurrent();
  await until(() => e.Q.getStatus().mode === "done", "done");
  assert.deepEqual([e.state(1), e.state(2)], ["stopped", "done"]);
  assert.equal(e.Q.retry([e.Q.tasks().find((t) => t.key === "1_1").id]), 1);
  await until(() => e.state(1) === "done", "continued");
}
{ // "Retranslate" belongs to the paper, whichever comes first.
  const seen = {}, e = env({ book: async (id, o) => { seen[id] = o.restart; await later(20); return DONE; } });
  e.Q.enqueue([paper(1)]);
  e.Q.enqueue([paper(2)], { restart: true });
  e.Q.enqueue([paper(3)]);
  await until(() => e.Q.getStatus().mode === "done", "done");
  assert.deepEqual(seen, { 1: false, 2: true, 3: false });
}
{ // Adding a paper twice says so; asking to retranslate a waiting one changes it.
  const seen = [], e = env({ book: async (id, o) => { seen.push([id, o.restart]); await later(30); return DONE; } });
  e.Q.enqueue([paper(1), paper(2)]);
  await until(() => e.state(1) === "running", "running");
  assert.equal(e.Q.enqueue([paper(1)]), 0);
  assert.match(e.toasts.at(-1), /正在翻译/);
  assert.equal(e.Q.enqueue([paper(2)]), 0);
  assert.match(e.toasts.at(-1), /已经在排队/);
  e.Q.enqueue([paper(2)], { restart: true });
  assert.match(e.toasts.at(-1), /改为重新翻译/);
  await until(() => e.Q.getStatus().mode === "done", "done");
  assert.deepEqual(seen, [[1, false], [2, true]]);
}
{ // A bad key stops the queue at the first paper, keeps all of them, and continues after a resume.
  let ok = false, tries = 0;
  const e = env({ book: async () => { tries++; if (!ok) throw http(401, "invalid key secret-key-123"); return DONE; } });
  e.Q.enqueue([1, 2, 3, 4, 5].map((id) => paper(id)));
  await until(() => e.Q.getStatus().hold, "held");
  assert.equal(tries, 1);
  assert.deepEqual(e.shown, [["held", "key", 5]]);
  assert.equal(e.Q.getStatus().failed, 0);
  assert.ok(!e.Q.getStatus().hold.detail.includes("secret-key-123"), "the key never appears in the details");
  ok = true;
  e.Q.resume();
  await until(() => e.Q.getStatus().mode === "done", "done");
  assert.equal(e.Q.getStatus().completed, 5);
  assert.equal(tries, 6);
}
for (const [error, kind] of [[http(402), "balance"], [http(429, '{"error":{"code":"insufficient_quota"}}'), "balance"], [http(400, '{"error":{"message":"Model Not Exist"}}'), "model"], [http(404), "model"], [http(403), "access"]]) {
  const e = env({ book: async () => { throw error; } });
  e.Q.enqueue([paper(1), paper(2)]);
  await until(() => e.Q.getStatus().hold, "held " + kind);
  assert.equal(e.Q.getStatus().hold.kind, kind);
  e.Q.stop();
}
{ // One broken paper is reported and does not hold up the others.
  const e = env({ book: async (id) => { if (id === 1) throw http(500, '{"error":"x"}'); return DONE; } });
  e.Q.enqueue([paper(1), paper(2), paper(3)]);
  await until(() => e.Q.getStatus().mode === "done", "done");
  assert.deepEqual([e.state(1), e.state(2), e.state(3)], ["failed", "done", "done"]);
  assert.equal(e.shown.length, 1);
  assert.match(e.shown[0][2], /^模型服务暂时出错 \(500\)。$/, "no raw JSON");
}
{ // The service is down: the queue stops after the second paper instead of failing all.
  const e = env({ book: async () => { throw new Error("LLM network error: NetworkError when attempting to fetch resource."); } });
  e.Q.enqueue([1, 2, 3, 4].map((id) => paper(id)));
  await until(() => e.Q.getStatus().hold, "held");
  assert.deepEqual([1, 2, 3, 4].map(e.state), ["failed", "failed", "queued", "queued"]);
  e.Q.stop();
}
{ // Nothing happens at all: the paper is ended, the next one runs.
  const e = env({ book: async (id) => (id === 1 ? new Promise(() => {}) : DONE) });
  e.Q.enqueue([paper(1), paper(2)]);
  await until(() => e.Q.getStatus().mode === "done", "done");
  assert.deepEqual([e.state(1), e.state(2)], ["failed", "done"]);
  assert.match(e.shown[0][2], /长时间没有任何进展/);
}
{ // The model or prompt is changed halfway: the paper goes on with the new settings.
  let runs = 0;
  const e = env({ book: async () => { if (!runs++) throw Object.assign(new Error("changed"), { settingsChanged: true, noRetry: true }); return DONE; } });
  e.Q.enqueue([paper(1)]);
  await until(() => e.state(1) === "done", "done");
  assert.equal(runs, 2);
}
{ // Zotero is closed halfway: the list comes back, nothing starts by itself, a retranslation skips finished pages.
  const files = new Map(), sent = [];
  const first = env({ files, book: steady(sent, 400) });
  first.Q.enqueue([paper(1)], { restart: true });
  first.Q.enqueue([paper(2)]);
  await until(() => sent.length > 5, "requests");
  await later(320); // saved shortly after a change
  await first.Q.shutdown();
  const count = sent.length;
  await later(40);
  assert.equal(sent.length, count, "nothing is sent after the shutdown");
  let redone = null;
  const second = env({ files, book: async (id, o) => { if (id === 1) { redone = o.redone.size; assert.equal(o.restart, true); } else assert.equal(o.restart, false); return DONE; } });
  assert.equal(await second.Q.restore(), 2);
  await later(30);
  assert.deepEqual([second.state(1), second.state(2), second.opened.length], ["interrupted", "interrupted", 0]);
  second.Q.resumeInterrupted();
  await until(() => second.Q.getStatus().mode === "done", "done");
  assert.ok(redone >= 5, "finished pages are not paid for twice");
  assert.ok(!files.get("/data/deepread/tasks.json").includes("secret-key"));
}
{ // A finished paper asks first; only "retranslate" runs it.
  const seen = [], e = env({ infos: { "1_1": { translatedPages: 3, totalPages: 3, complete: true, checked: true, fingerprint: "f" } }, book: async (id, o) => { seen.push(o.restart); return DONE; } });
  const attachment = { id: 1, libraryID: 1, key: "1", isAttachment: () => false, getField: () => "P1", getFilePathAsync: async () => "/x.pdf" };
  env.answer = "";
  await e.Q.translateOne(attachment);
  await later(20);
  assert.deepEqual([e.asked, seen], [["done"], []]);
  env.answer = "again";
  await e.Q.translateOne(attachment);
  await until(() => e.Q.getStatus().mode === "done", "done");
  assert.deepEqual([e.asked, seen], [["done", "done"], [true]]);
}
{ // Ending without a missing file message, and a file that is not here.
  const e = env();
  e.Q.enqueue([{ ...paper(1), item: { id: 1, getFilePathAsync: async () => false } }]);
  await until(() => e.Q.getStatus().mode === "done", "done");
  assert.match(e.shown[0][2], /找不到这个 PDF/);
}
{ // The PDF tab disappears halfway: the paper is opened again. If that never helps, it ends with an explanation.
  let runs = 0;
  const gone = () => Object.assign(new Error("The PDF tab was closed"), { kind: "closed", noRetry: true });
  const e = env({ book: async (id, { gate }) => { const r = await gate.begin(); gate.end(r); if (++runs < 4) throw gone(); return DONE; } });
  e.Q.enqueue([paper(1)]);
  await until(() => e.state(1) === "done", "done");
  assert.equal(runs, 4);
  assert.equal(e.opened.length, 4);
  runs = 0;
  const never = env({ book: async () => { runs++; throw gone(); } });
  never.Q.enqueue([paper(1), paper(2)]);
  await until(() => never.Q.getStatus().mode === "done", "done");
  assert.equal(runs, 6, "three goes per paper");
  assert.match(never.shown[0][2], /标签页被关闭/);
}
// ---- What the task window needs --------------------------------------------
{ // A paper can be moved to the front of those that wait. What runs is not disturbed.
  const sent = [], e = env({ book: steady(sent, 6) }), id = (n) => e.Q.tasks().find((t) => t.key === "1_" + n).id;
  e.Q.enqueue([paper(1), paper(2), paper(3), paper(4)]);
  await until(() => e.state(1) === "running", "running");
  e.Q.promote(id(4));
  e.Q.promote(id(3));
  e.Q.promote(id(1)); // runs already
  assert.equal(e.Q.tasks().map((t) => t.title).join(), "P1,P3,P4,P2");
  await until(() => e.Q.getStatus().mode === "done", "done");
  assert.deepEqual([...new Set(sent)], [1, 3, 4, 2]);
}
{ // "Stop all" can be taken back: only what it stopped, not what was stopped before.
  const sent = [], e = env({ book: steady(sent, 5) });
  e.Q.enqueue([paper(1), paper(2), paper(3)]);
  await until(() => sent.length > 1, "requests");
  e.Q.stopTask(e.Q.tasks()[2].id);
  e.Q.stop();
  await until(() => e.Q.getStatus().mode === "stopped", "stopped");
  assert.equal(e.Q.getStatus().halted, 2);
  e.Q.stop(); // nothing runs: the offer stays
  assert.equal(e.Q.resumeHalted(), 2);
  await until(() => e.Q.getStatus().mode === "done", "done");
  assert.deepEqual([e.state(1), e.state(2), e.state(3)], ["done", "done", "stopped"]);
  assert.equal(e.Q.getStatus().halted, 0);
}
{ // The remaining time: nothing while there is little to go by, then in proportion. Pages from the cache do not count.
  let free, step = () => {};
  const e = env({ book: async (id, { signal, onProgress, onPhase }) => { onPhase("translate"); step = (done, cached) => onProgress({ done, total: 30, cached }); await new Promise((r) => { free = r; signal.addEventListener("abort", r); }); return DONE; } });
  Object.assign(e.Q.PACE, { least: 4, span: 40 });
  e.Q.enqueue([paper(1, { totalPages: 30 }), paper(2, { totalPages: 30 }), paper(3, { totalPages: 0 })]);
  await until(() => e.state(1) === "running" && free, "running");
  for (let i = 1; i <= 10; i++) step(i, true);
  await later(60);
  assert.equal(e.Q.getStatus().left, 0, "cached pages say nothing about the speed");
  for (let i = 11; i <= 15; i++) { step(i, false); await later(20); }
  const { left } = e.Q.getStatus(); // 15 pages here, 30 there, 30 for the unknown one, about 25 ms each
  assert.ok(left > 75 * 15 && left < 75 * 60, String(left));
  const task = e.Q.tasks()[0];
  assert.match(e.Q.activityText(task), /^还剩 15 页$/);
  e.Q.pause();
  assert.equal(e.Q.getStatus().left, 0, "no promise while paused");
  e.Q.stop();
}
{ // The line of a paper: what is left. A remark stays readable for a while among the ordinary progress.
  let say, phase;
  const e = env({ book: async (id, { signal, onStatus, onPhase, onProgress }) => { say = onStatus; phase = onPhase; onProgress({ done: 0, total: 3 }); await new Promise((r) => signal.addEventListener("abort", r)); return { status: "aborted" }; } });
  e.Q.enqueue([paper(1)]);
  await until(() => phase, "running");
  const task = e.Q.tasks()[0], line = () => e.Q.activityText(task);
  phase("parse");
  say("PaddleOCR 识别中 24/44");
  assert.equal(line(), "PaddleOCR 识别中 24/44");
  assert.equal(JSON.stringify(e.Q.parseProgress(task)), '{"done":24,"total":44}');
  phase("translate");
  assert.equal(e.Q.parseProgress(task), null);
  say("第 2/3 页 · 正在翻译第 1/4 批", { step: true });
  assert.equal(line(), "还剩 3 页");
  assert.equal(task.step, "第 2/3 页 · 正在翻译第 1/4 批");
  say("第 2 页未译完，正在自动重试（2/3）…");
  say("第 3/3 页", { step: true });
  assert.match(line(), /正在自动重试/);
  e.Q.TIMES.said = 5;
  await later(20);
  assert.equal(line(), "还剩 3 页");
  assert.equal(e.Q.pageList([5, 7, 8, 9]), "5, 7-9");
  e.Q.stop();
}
{ // Tidying up can be limited to one kind.
  const e = env({ book: async (id) => { if (id === 2) throw http(500); return DONE; } });
  e.Q.enqueue([paper(1), paper(2)]);
  await until(() => e.Q.getStatus().mode === "done", "done", 5000);
  e.Q.clearFinished(["done"]);
  assert.deepEqual([e.state(1), e.state(2)], ["", "failed"]);
  e.Q.clearFinished();
  assert.equal(e.Q.tasks().length, 0);
}
// ---- Several papers at a time ---------------------------------------------
/** Like a real run: many requests want to leave at once, at most `limit` may. */
const wide = (log, { requests = 12, ms = 12 } = {}) => async (id, { signal, gate, onProgress }) => {
  let done = 0;
  await Promise.all(Array.from({ length: requests }, async () => {
    const r = await gate.begin(signal);
    if (!r) return;
    log.active++; log.max = Math.max(log.max, log.active); log.sent.push(id);
    await later(ms);
    log.active--; gate.end(r);
    onProgress({ done: ++done, total: requests });
  }));
  return signal.aborted ? { status: "aborted" } : { status: "done", visited: requests, failedPages: [] };
};
const newLog = () => ({ active: 0, max: 0, sent: [] });
{ // Three side by side; together they keep to the limit, which is used up, and the first one goes first.
  const log = newLog(), e = env({ book: wide(log), parallel: 3, limit: 5 });
  let most = 0;
  e.Q.subscribe(() => { most = Math.max(most, e.Q.getStatus().running); });
  e.Q.enqueue([1, 2, 3, 4, 5].map((id) => paper(id)));
  await until(() => log.sent.length >= 5, "requests");
  assert.deepEqual([1, 2, 3, 4, 5].map(e.state), ["running", "running", "running", "queued", "queued"]);
  assert.match(e.Q.activityText(e.Q.tasks()[2]), /并发数 5 已用满/);
  assert.deepEqual([e.Q.getStatus().requests, e.Q.getStatus().requestLimit], [5, 5]);
  await until(() => e.Q.getStatus().mode === "done", "done");
  assert.deepEqual([most, log.max, log.sent.length, e.Q.getStatus().completed], [3, 5, 60, 5]);
  assert.ok(log.sent.slice(0, 12).every((id) => id === 1), "what the first paper leaves free is for the others, not the other way round");
}
{ // Waiting for a place among the requests is not a stall.
  const log = newLog(), e = env({ book: wide(log, { requests: 30, ms: 12 }), parallel: 2, limit: 1 });
  e.Q.enqueue([paper(1), paper(2)]);
  await until(() => e.Q.getStatus().mode === "done", "done", 5000);
  assert.deepEqual([e.state(1), e.state(2), log.max], ["done", "done", 1]);
}
{ // The number can be changed while they run: more start at once, with fewer nobody is thrown out.
  const log = newLog(), e = env({ book: wide(log, { ms: 40 }), parallel: 1 });
  const states = () => [1, 2, 3, 4].map(e.state).join();
  e.Q.enqueue([1, 2, 3, 4].map((id) => paper(id)));
  await until(() => log.sent.length, "requests");
  assert.equal(states(), "running,queued,queued,queued");
  e.Q.setPapersAtOnce(3);
  await until(() => states() === "running,running,running,queued", "two more");
  e.Q.setPapersAtOnce(0);
  assert.equal(e.Q.papersAtOnce(), 1);
  await later(20);
  assert.equal(states(), "running,running,running,queued");
  e.Q.stopTask(e.Q.tasks()[1].id);
  await later(20);
  assert.equal(states(), "running,stopped,running,queued", "stopping one leaves the others alone");
  await until(() => e.Q.getStatus().mode === "done", "done");
  assert.equal(states(), "done,stopped,done,done");
  e.Q.setPapersAtOnce(99);
  assert.equal(e.Q.papersAtOnce(), 8);
}
{ // Pause and stop reach all of them.
  const log = newLog(), e = env({ book: wide(log, { requests: 40 }), parallel: 3, limit: 4 });
  e.Q.enqueue([1, 2, 3, 4].map((id) => paper(id)));
  await until(() => log.sent.length > 4, "requests");
  e.Q.pause();
  await later(30);
  const at = log.sent.length;
  await later(200); // longer than a stall
  assert.deepEqual([log.sent.length, log.active, [1, 2, 3, 4].map(e.state).join()], [at, 0, "running,running,running,queued"]);
  e.Q.resume();
  await until(() => log.sent.length > at, "going on");
  e.Q.stop();
  await until(() => e.Q.getStatus().mode === "stopped", "stopped");
  await later(20);
  assert.deepEqual([[1, 2, 3, 4].map(e.state).join(), e.Q.getStatus().requests], ["stopped,stopped,stopped,stopped", 0]);
}
{ // A bad key with several under way: one prompt that counts all, nothing failed. What is under way is still used,
  // and after the fix no run goes on with the old key.
  let key = "old";
  const sent = [], e = env({ parallel: 3, book: async (id, { signal, gate }) => {
    const mine = key; // a run keeps the settings it began with
    for (let i = 0; i < 4; i++) {
      const r = await gate.begin(signal);
      if (!r) return { status: "aborted" };
      sent.push([id, mine]);
      await later(id === 1 ? 5 : 50);
      gate.end(r);
      if (mine === "old" && id === 1) throw http(401);
    }
    return DONE;
  } });
  e.Q.enqueue([1, 2, 3, 4, 5].map((id) => paper(id)));
  await until(() => e.Q.getStatus().hold, "held");
  assert.deepEqual(e.shown, [["held", "key", 5]]);
  key = "new";
  e.Q.resume(); // at once, while the others are still waiting for their replies
  const from = sent.length;
  await until(() => e.Q.getStatus().mode === "done", "done");
  assert.deepEqual([[1, 2, 3, 4, 5].map(e.state).join(), e.shown.length], ["done,done,done,done,done", 1]);
  assert.ok(sent.slice(from).every(([, used]) => used === "new"), "nothing leaves with the old key");
}
{ // The service is down: two papers are reported, those beside them go back to the queue.
  const e = env({ parallel: 3, book: async (id) => { await later(id * 5); throw new Error("LLM network error: NetworkError when attempting to fetch resource."); } });
  e.Q.enqueue([1, 2, 3, 4].map((id) => paper(id)));
  await until(() => e.Q.getStatus().hold && e.Q.running === 0, "held");
  assert.deepEqual([1, 2, 3, 4].map(e.state), ["failed", "failed", "queued", "queued"]);
  e.Q.stop();
}
{ // The same PDF twice: the second waits for the first instead of paying again. Another one is not held up.
  const from = [], e = env({ parallel: 3, prints: { 1: "same", 2: "same", 3: "other" }, book: async (id) => { from.push([id, e.state(1)]); await later(80); return DONE; } });
  e.Q.enqueue([1, 2, 3].map((id) => paper(id)));
  await until(() => from.length === 2, "two runs");
  assert.match(e.Q.activityText(e.Q.tasks()[1]), /同一个 PDF/);
  await until(() => e.Q.getStatus().mode === "done", "done");
  assert.deepEqual(from, [[1, "running"], [3, "running"], [2, "done"]]);
}
{ // Retranslating a paper that is being translated waits for its end, however many may run.
  const seen = [], e = env({ parallel: 3, book: async (id, o) => { seen.push(["in", o.restart]); await later(30); seen.push(["out", o.restart]); return DONE; } });
  e.Q.enqueue([paper(1)]);
  await until(() => seen.length, "running");
  e.Q.enqueue([paper(1)], { restart: true });
  await until(() => e.Q.getStatus().mode === "done", "done");
  assert.deepEqual(seen, [["in", false], ["out", false], ["in", true], ["out", true]]);
  // The same behind a run in the reader.
  const run = e.Q.track({ item: { ...paper(2).item, getField: () => "P2" } }, { total: 3, stop() {} });
  e.Q.enqueue([paper(2)], { restart: true });
  await later(30);
  assert.deepEqual([seen.length, e.state(2)], [4, "running,queued"]);
  run.finish({ state: "done" });
  await until(() => seen.length === 6, "its turn");
  await until(() => e.Q.getStatus().mode === "done", "done");
}
{ // Too many requests for the service: fewer leave, once per wave; without refusals it goes back up.
  const log = newLog(), after = [];
  const e = env({ parallel: 2, limit: 16, book: async (id, { signal, gate }) => {
    if (id === 1) { await later(20); assert.equal(gate.slower(), true); gate.slower(); after.push(e.Q.getStatus().requestLimit); }
    return wide(log, { requests: 80, ms: 8 })(id, { signal, gate, onProgress() {} });
  } });
  e.Q.enqueue([paper(1), paper(2)]);
  await until(() => after.length, "refusal");
  assert.deepEqual([...after, e.Q.getStatus().slowed], [8, true]);
  await until(() => !e.Q.getStatus().slowed && log.sent.length, "back to the full number");
  await until(() => e.Q.getStatus().mode === "done", "done");
  assert.equal(log.sent.length, 160);
}
console.log("PASS taskQueue");
