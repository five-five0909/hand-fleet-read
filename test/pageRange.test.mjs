import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
const scope = vm.createContext({ DeepRead: { bilingual: (zh, en) => en } });
vm.runInContext(
  readFileSync(new URL("../addon/content/scripts/services/pageRange.js", import.meta.url), "utf8"),
  scope
);
const range = scope.DeepRead.PageRange;
const json = (x) => JSON.parse(JSON.stringify(x));
assert.deepEqual(json(range.parse("7–，1, 3 - 5,4,3", 8)), [0, 2, 3, 4, 6, 7]);
assert.deepEqual(json(range.parse(" -3 , 5-", 6)), [0, 1, 2, 4, 5]);
assert.deepEqual(json(range.parse("１、３－５", 8)), [0, 2, 3, 4]);
assert.equal(range.format(range.parse("4,2,3,7", 7)), "2-4,7");
for (const bad of ["", "0", "1,", "1,,2", "4-2", "-", "3-9", "1.0", "1 2", "NaN", "3--5"])
  assert.throws(() => range.parse(bad, 8));
for (const bad of [[], [NaN], [-1], [4], ["2"]]) assert.throws(() => range.normalized(bad, 4));
assert.deepEqual(json(range.normalized([3, 0, 3], 4)), [0, 3]);
const first = {
  id: 0,
  page_idx: 0,
  text: "before",
  physicalParts: [
    { page_idx: 0, text: "before" },
    { page_idx: 1, text: "after" }
  ]
};
const outside = { id: 1, page_idx: 2, text: "outside" };
const mapped = json(range.remap([first, outside], [5, 6]));
assert.equal(mapped.length, 1);
assert.equal(mapped[0].page_idx, 5);
assert.deepEqual(
  mapped[0].physicalParts.map((it) => it.page_idx),
  [5, 6]
);
assert.equal(first.physicalParts[1].page_idx, 1);
console.log("Physical PDF page ranges and parser coordinates pass");

// A completed MinerU job may cover several original pages. A download retry
// from one of those pages must keep its page map and avoid a second upload.
Object.assign(scope, {
  AbortController,
  setTimeout,
  clearTimeout,
  IOUtils: { read: async () => new Uint8Array([1]) }
});
scope.DeepRead.prefs = { get: () => "" };
vm.runInContext(
  readFileSync(new URL("../addon/content/scripts/services/parser.js", import.meta.url), "utf8"),
  scope
);
const parser = scope.DeepRead.Parser;
const download = parser._download.bind(parser);
let uploads = 0,
  disableDownload = true,
  expired = false;
parser._mineruRequestUpload = async () => ({ uploadURL: "upload", batchID: "job-" + ++uploads });
parser._mineruPut = async () => {};
parser._mineruPoll = async ({ batchID }) => {
  if (expired && batchID === "job-1") throw Object.assign(new Error("Task not found"), { code: "-60012" });
  return { full_zip_url: "current-signed-url" };
};
parser._download = async () => {
  if (disableDownload) throw new Error("Result host unreachable");
  return new Uint8Array([1]);
};
parser._extractZip = async () => {};
const args = { cfg: {}, status: () => {}, signal: new AbortController().signal, firstPage: 5, pageCount: 3 };
let saved;
try {
  await parser._mineruParse(args);
} catch (error) {
  saved = error.downloadJob;
}
assert.equal(saved.batchID, "job-1");
assert.deepEqual(Object.keys(saved).sort(), ["base", "batchID", "count", "first"]);
disableDownload = false;
const retry = { ...args, firstPage: 6, pageCount: 1, resumeDownload: saved };
assert.deepEqual(json(await parser._mineruParse(retry)), { first: 5, count: 3 });
assert.equal(uploads, 1);
expired = true;
assert.deepEqual(json(await parser._mineruParse(retry)), { first: 6, count: 1 });
assert.equal(uploads, 2);
console.log(
  "MinerU download resumes a completed batch and replaces an expired one for only the chosen pages"
);

class ResultRequest {
  constructor({ mozAnon }) {
    assert.equal(mozAnon, true);
    this.channel = { setTRRMode: (mode) => { this.mode = mode; } };
  }
  open(method, url) {
    assert.equal(method, "GET");
    this.url = url;
  }
  send() {
    retries.push({ url: this.url, mode: this.mode });
    this.status = 200;
    this.response = new Uint8Array([0x50, 0x4b]).buffer;
    this.onload();
    this.onloadend();
  }
}
const retries = [];
const cdn = "https://cdn-mineru.openxlab.org.cn";
Object.assign(scope, {
  fetch: async () => { throw new TypeError("NetworkError"); },
  Components: { interfaces: { nsIRequest: { TRR_ONLY_MODE: 3 } } },
  Zotero: { getMainWindow: () => ({ XMLHttpRequest: ResultRequest }) }
});
for (const url of [cdn + "/result.zip", cdn + ".example.invalid/result.zip"]) {
  const bytes = await download(url, null, args.signal, "download result zip");
  assert.deepEqual([...bytes], [0x50, 0x4b]);
}
assert.deepEqual(retries.map(r => r.mode), [3, undefined]);
console.log("Only the official MinerU result CDN retries with secure DNS");

Object.assign(scope, { Blob, FormData, URL });
vm.runInContext(readFileSync(new URL("../addon/content/scripts/services/paddleOCR.js", import.meta.url), "utf8"), scope);
const ocr = scope.DeepRead.PaddleOCR;
const cfg = { provider: "paddleocr", paddleToken: "test-token", paddleModel: "custom-vl" };
const ocrPage = (text) => ({ markdown: { text }, prunedResult: {
  width: 200, height: 400, parsing_res_list: [{ block_label: "text", block_content: text, block_bbox: [10, 80, 160, 200] }]
} });
const signed = "https://example.invalid/results";
let polls = 0;
scope.fetch = async (url, options) => {
  if (url === signed) {
    assert.equal(options.headers, undefined, "do not forward OCR credentials to storage");
    return new Response(["first", "second"].map(text => JSON.stringify({result:{layoutParsingResults:[ocrPage(text)]}})).join("\n"));
  }
  assert.equal(options.headers.Authorization, "bearer test-token");
  if (options.method === "POST") {
    assert.equal(options.body.get("model"), "custom-vl");
    assert.equal(options.body.get("file").type, "application/pdf");
    return Response.json({code:0, data:{jobId:"abc"}});
  }
  assert.ok(url.endsWith("/jobs/abc"));
  return Response.json({code:0, data: ++polls === 1 ? {state:"running"} : {state:"done",resultUrl:{jsonUrl:signed}}});
};
parser._sleep = async () => {};
const input = {cfg, bytes:new Uint8Array([1]), pageCount:2, status() {}};
const recognized = await ocr.parse(input);
assert.equal(recognized.markdown, "first\n\nsecond");
assert.deepEqual(json(range.remap(recognized.contentList, [2, 3])).map(i=>[i.page_idx,i.bbox]), [[2,[50,200,800,500]],[3,[50,200,800,500]]]);
await assert.rejects(ocr.parse({...input,pageCount:3}), /page count mismatch/);
await assert.rejects(ocr.parse({...input,signal:AbortSignal.abort()}), {name:"AbortError"});
console.log("PaddleOCR: upload, polling, storage isolation, layout, page count and cancellation passed");
vm.runInContext(readFileSync(new URL("../addon/content/scripts/prefs.js", import.meta.url), "utf8"), scope);
const D = scope.DeepRead;
const settings = new Map();
D.prefs.get = key => settings.get(key);
assert.equal(D.prefs.parserConfig().provider,"paddleocr");
settings.set("parser.paddleModel","custom-vl");
settings.set("parser.paddleToken","test-token");
D.Store = {resultDirFor:async()=>"scratch"};
parser._emptyDir=async()=>{};
let builtinCalls=0;
D.TextLayerParser={parse:async()=>{builtinCalls++;return {contentList:[]}}};
scope.fetch=async()=>new Response("", {status:403});
await assert.rejects(parser.parsePDF({pdfApp:{},filePath:"sample.pdf"}),/PaddleOCR HTTP 403/);
assert.equal(builtinCalls,0);
settings.set("parser.provider","builtin");
await assert.rejects(parser.parsePDF({pdfApp:{}}),/No content/);
assert.equal(builtinCalls,1);
console.log("Explicit provider overrides default; Paddle errors do not switch providers");
