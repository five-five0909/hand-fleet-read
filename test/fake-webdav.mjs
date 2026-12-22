/* A small but strict WebDAV server for tests: Basic authentication, 409 for a missing
 * parent folder, ETag / If-Match, PROPFIND. Files stay in memory.
 *   node test/fake-webdav.mjs --port 18770 */
import http from "node:http";
import { createHash } from "node:crypto";

export function createWebDAV({ user = "reader", password = "应用密码-123", etags = true } = {}) {
  const files = new Map(), folders = new Set(["/dav"]);
  const state = { files, folders, requests: [], fail: null };
  const expected = "Basic " + Buffer.from(`${user}:${password}`, "utf8").toString("base64");
  const tag = (body) => '"' + createHash("sha1").update(body).digest("hex") + '"';
  state.server = http.createServer(async (request, response) => {
    const path = decodeURIComponent(request.url).replace(/\/+$/u, "");
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks), parent = path.slice(0, path.lastIndexOf("/"));
    const reply = (status, headers = {}, data = "") => { response.writeHead(status, headers); response.end(data); };
    state.requests.push(request.method + " " + path);
    const injected = state.fail?.(request.method, path);
    if (injected) return reply(injected);
    if (request.headers.authorization !== expected) return reply(401, { "WWW-Authenticate": 'Basic realm="dav"' });
    switch (request.method) {
      case "PROPFIND": return folders.has(path) || files.has(path) ? reply(207, { "Content-Type": "text/xml" }, "<multistatus xmlns='DAV:'/>") : reply(404);
      case "MKCOL":
        if (folders.has(path)) return reply(405);
        if (!folders.has(parent)) return reply(409);
        folders.add(path); return reply(201);
      case "GET": return files.has(path) ? reply(200, etags ? { ETag: tag(files.get(path)) } : {}, files.get(path)) : reply(404);
      case "PUT": {
        if (!folders.has(parent)) return reply(409);
        const match = request.headers["if-match"];
        if (match && (!files.has(path) || tag(files.get(path)) !== match)) return reply(412);
        files.set(path, body); return reply(201);
      }
      case "DELETE": return files.delete(path) ? reply(204) : reply(404);
      default: return reply(405);
    }
  });
  state.listen = (port = 0) => new Promise((resolve) => state.server.listen(port, "127.0.0.1", () => resolve(state.server.address().port)));
  return state;
}

if (import.meta.filename === process.argv[1]) {
  const port = Number(process.argv[process.argv.indexOf("--port") + 1]) || 18770;
  await createWebDAV().listen(port);
  console.log("WebDAV on " + port);
}
