#!/usr/bin/env node
// Fake chat endpoint that fails on request and counts what reaches it.
//   GET /__set?mode=ok|faithful|401|402|429|500|400|hang|reset|partial|few&delay=MS&pace=MS&cap=N   GET /__count
//   (pace: a streamed reply brings one passage every so many ms; cap: more requests at a time than that get a 429)
import http from "node:http";
const port = Number(process.argv[process.argv.indexOf("--port") + 1]) || 18866;
let mode = "ok", delay = 0, pace = 0, count = 0, cap = 0, open = 0, most = 0, refused = 0;
// Keeps numbers, protected parts and emphasis, as the checks on real papers demand.
const faithful = (text) => text.split(/(⟦D+\d+⟧)/u).map((part, i) => (i % 2 ? part : part.replace(/[\p{Script=Latin}][\p{Script=Latin}\p{M}'’-]*/gu, "译文").replace(/译文 (?=译文)/gu, "译文"))).join("");
const zh = (text) => (text.match(/⟦D+\d+⟧/gu) || []).join("") + "本文提出的方法在保持最终精度的同时减少了每一轮训练的通信开销".repeat(Math.max(1, Math.ceil(text.length / 60))) + "。";
http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  const json = (status, body, headers = {}) => { res.writeHead(status, { "Content-Type": "application/json", ...headers }); res.end(JSON.stringify(body)); };
  if (url.pathname === "/__set") { mode = url.searchParams.get("mode") || mode; delay = Number(url.searchParams.get("delay")) || 0; pace = Number(url.searchParams.get("pace")) || 0; cap = Number(url.searchParams.get("cap")) || 0; most = refused = 0; return json(200, { mode }); }
  if (url.pathname === "/__count") return json(200, { count, most, refused });
  let raw = "";
  req.on("data", (c) => { raw += c; });
  req.on("end", async () => {
    count++;
    const now = mode;
    if (cap && open >= cap) { refused++; return json(429, { error: { message: "Too many requests" } }); }
    most = Math.max(most, ++open);
    res.on("close", () => { open--; });
    if (delay) await new Promise((r) => setTimeout(r, delay));
    if (now === "hang") return;
    if (now === "reset") return req.socket.destroy();
    if (/^\d+$/.test(now)) return json(Number(now), { error: { message: now === "401" ? `Incorrect API key provided: ${(req.headers.authorization || "").slice(7)}` : now === "402" ? "Insufficient Balance" : now === "400" ? "Model Not Exist" : "upstream connect error" } }, now === "429" ? { "Retry-After": "0" } : {});
    const content = JSON.parse(raw).messages.at(-1).content, at = content.indexOf("[");
    let rows = [];
    try { rows = JSON.parse(content.slice(at)); } catch {}
    const list = rows.filter((r) => r && typeof r.source_text === "string");
    const out = list.length ? { translations: (now === "partial" ? list.slice(1) : now === "few" ? list.filter((r) => /^Part [AB]\b/.test(r.source_text)) : list).map((r) => ({ id: r.id, translation: now === "faithful" ? faithful(r.source_text) : zh(r.source_text) })) } : { terms: [] };
    if (JSON.parse(raw).stream && pace) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      // One passage per piece; the pieces are cut in the middle of the next one.
      const pieces = JSON.stringify(out).split(/(?<=\},\{"id)/u);
      for (const [i, piece] of pieces.entries()) {
        await new Promise((r) => setTimeout(r, pace));
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: piece }, finish_reason: i === pieces.length - 1 ? "stop" : null }] })}\n\n`);
      }
      return res.end("data: [DONE]\n\n");
    }
    json(200, { choices: [{ message: { role: "assistant", content: JSON.stringify(out) } }] });
  });
}).listen(port, "127.0.0.1");
