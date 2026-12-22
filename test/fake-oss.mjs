/* Object storage for tests. Recomputes every signature on its own (node:crypto, from the raw
 * request) the way Alibaba Cloud OSS V4 and AWS Signature V4 describe it. Files stay in memory.
 *   node test/fake-oss.mjs --port 18771 */
import http from "node:http";
import { createHash, createHmac } from "node:crypto";

export function createOSS({ bucket = "papers", region = "cn-hangzhou", id = "LTAItest", secret = "s3cr3t/Key+1" } = {}) {
  const files = new Map(), state = { files, requests: [], fail: null, error: null };
  const xml = (code, message = code) => `<?xml version="1.0"?><Error><Code>${code}</Code><Message>${message}</Message></Error>`;
  function verify(request, path, body) {
    const auth = request.headers.authorization || "", oss = auth.startsWith("OSS4-HMAC-SHA256 ");
    const field = (name) => new RegExp(`${name}=([^,\\s]+)`, "u").exec(auth)?.[1] || "";
    const [key, day, where, service, end] = field("Credential").split("/"), h = oss ? "x-oss-" : "x-amz-";
    if (key !== id) return "InvalidAccessKeyId";
    if (where !== region || service !== (oss ? "oss" : "s3") || end !== (oss ? "aliyun_v4_request" : "aws4_request")) return "SignatureDoesNotMatch";
    const hash = request.headers[h + "content-sha256"], time = request.headers[h + "date"];
    if (oss ? hash !== "UNSIGNED-PAYLOAD" : hash !== createHash("sha256").update(body).digest("hex")) return "XContentSha256Mismatch";
    if (Math.abs(Date.now() - Date.parse(time.replace(/(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z/u, "$1-$2-$3T$4:$5:$6Z"))) > 9e5) return "RequestTimeTooSkewed";
    const signed = oss ? Object.keys(request.headers).filter((name) => name.startsWith(h) || name === "content-type" || name === "content-md5").sort() : field("SignedHeaders").split(";");
    const canonical = [request.method, oss ? `/${bucket}${path}` : path, "", ...signed.map((name) => `${name}:${request.headers[name]}`), "", oss ? "" : signed.join(";"), hash].join("\n");
    const text = [oss ? "OSS4-HMAC-SHA256" : "AWS4-HMAC-SHA256", time, [day, where, service, end].join("/"), createHash("sha256").update(canonical).digest("hex")].join("\n");
    const derived = [day, where, service, end].reduce((k, part) => createHmac("sha256", k).update(part).digest(), (oss ? "aliyun_v4" : "AWS4") + secret);
    return createHmac("sha256", derived).update(text).digest("hex") === field("Signature") ? "" : "SignatureDoesNotMatch";
  }
  state.server = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks), oss = (request.headers.authorization || "").startsWith("OSS4");
    // An OSS custom domain has no bucket in the path; the S3 client under test uses path style.
    let path = request.url;
    const reply = (status, headers = {}, data = "") => { response.writeHead(status, headers); response.end(request.method === "HEAD" ? "" : data); };
    if (!oss && !path.startsWith(`/${bucket}/`)) return reply(404, {}, xml("NoSuchBucket"));
    const name = decodeURIComponent(oss ? path : path.slice(bucket.length + 1));
    state.requests.push(request.method + " " + name);
    const injected = state.fail?.(request.method, name);
    if (injected) return reply(injected);
    const problem = state.error || verify(request, path, body);
    if (problem) return reply(problem === "PublicEndpointForbidden" ? 400 : 403, {}, xml(problem));
    const etag = () => ({ ETag: '"' + createHash("md5").update(files.get(name)).digest("hex").toUpperCase() + '"' });
    switch (request.method) {
      case "HEAD": case "GET": return files.has(name) ? reply(200, etag(), files.get(name)) : reply(404, {}, xml("NoSuchKey"));
      case "PUT": files.set(name, body); return reply(200, etag());
      case "DELETE": files.delete(name); return reply(204);
      default: return reply(405);
    }
  });
  state.listen = (port = 0) => new Promise((resolve) => state.server.listen(port, "127.0.0.1", () => resolve(state.server.address().port)));
  return state;
}

if (import.meta.filename === process.argv[1]) {
  const port = Number(process.argv[process.argv.indexOf("--port") + 1]) || 18771;
  await createOSS().listen(port);
  console.log("OSS on " + port);
}
