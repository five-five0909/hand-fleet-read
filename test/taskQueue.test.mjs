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

function env({ open, book = async () => DONE, files = new Map(), infos = {} } = {}) {
  const toasts = [], shown = [], asked = [], closed = [], opened = [];
  const reader = (id) => ({ itemID: id, type: "pdf", tabID: "tab" + id, _iframeWindow: { PDFViewerApplication: { pdfDocument: { numPages: 3 } } } });
  const prefs = { "llm.apiKey": "secret-key-123" };
  const D = {
    version: "test", log() {}, bilingual: (zh) => zh, t: (k) => k,
    prefs: { get: (k) => prefs[k], language: () => "zh", parserConfig: () => ({ provider: "builtin" }), llmConfig: () => ({ model: "m", extraHeaders: {} }) },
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
  for (const file of ["util.js", "services/retry.js", "services/batchQueue.js"]) vm.runInContext(fs.readFileSync(root + file, "utf8"), scope, { filename: file });
  D.util.errorDetail = D.util.errorDetail.bind(D.util);
  D.Retry.DELAYS.fill(2);
  Object.assign(D.BatchQueue.TIMES, { open: 120, init: 120, stall: 150, unwind: 100, tick: 10 });
  const Q = D.BatchQueue;
  return { D, Q, toasts, shown, asked, closed, opened, files, prefs, state: (id) => Q.tasks().filter((t) => t.key === "1_" + id).map((t) => t.state).join() };
}
const paper = (id, more = {}) => ({ key: "1_" + id, title: "P" + id, item: { id, libraryID: 1, key: String(id), getFilePathAsync: async () => "/x.pdf" }, totalPages: 3, translatedPages: 0, ...more });
/** A run that sends one request after another through the gate, like the real one. */
const steady = (sent, pages = 40, ms = 8) => async (id, { signal, gate, onProgress, onPage }) => {
  for (let i = 0; i < pages; i++) {
    await gate.wait(signal);
    if (signal.aborted) return { status: "aborted" };
    const r = gate.begin();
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
  const e = env({ book: async (id, { gate }) => { const r = gate.begin(); gate.end(r); if (++runs < 4) throw gone(); return DONE; } });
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
console.log("PASS taskQueue");
