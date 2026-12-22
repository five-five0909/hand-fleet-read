/* Signatures against the vendors' own published examples, addresses, and readable errors. */
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { createOSS } from "./fake-oss.mjs";
import { createWebDAV } from "./fake-webdav.mjs";

const prefs = new Map();
const scope = vm.createContext({
  DeepRead: { log() {}, bilingual: (zh) => zh, prefs: { get: (key) => prefs.get(key) } },
  crypto: globalThis.crypto, fetch, btoa, TextEncoder, TextDecoder, AbortController, setTimeout, clearTimeout, Uint8Array
});
for (const file of ["retry", "cloudStorage"]) vm.runInContext(fs.readFileSync(`addon/content/scripts/services/${file}.js`, "utf8"), scope, { filename: file });
const { CloudStorage: C, Retry } = scope.DeepRead;
Retry.DELAYS.fill(1);
const set = (values) => { prefs.clear(); for (const [key, value] of Object.entries(values)) prefs.set("sync." + key, value); return C.resolveConfig(); };

// aliyun/alibabacloud-oss-python-sdk-v2, tests/unit/signer/test_v4.py, test_auth_header.
assert.equal(await C.sign({ kind: "aliyun", method: "PUT", path: "/bucket/1234%2B-/123/1.txt", region: "cn-hangzhou", accessKeyId: "ak", accessKeySecret: "sk",
  query: "%2Bparam1=value3&%2Bparam2&%7Cparam1=value4&%7Cparam2&param1=value1&param2",
  headers: { "x-oss-head1": "value", abc: "value", ZAbc: "value", XYZ: "value", "content-type": "text/plain", "x-oss-content-sha256": "UNSIGNED-PAYLOAD", "x-oss-date": "20231216T162057Z" } }),
  "OSS4-HMAC-SHA256 Credential=ak/20231216/cn-hangzhou/oss/aliyun_v4_request,Signature=e21d18daa82167720f9b1047ae7e7f1ce7cb77a31e8203a7d5f4624fa0284afe");
// AWS "Signature Calculations for the Authorization Header", GET Object example.
assert.match(await C.sign({ kind: "s3", method: "GET", path: "/test.txt", region: "us-east-1", accessKeyId: "AKIAIOSFODNN7EXAMPLE", accessKeySecret: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
  headers: { Host: "examplebucket.s3.amazonaws.com", Range: "bytes=0-9", "x-amz-content-sha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", "x-amz-date": "20130524T000000Z" } }),
  /SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41$/);

// Settings: OSS is the default; the region may be pasted in any of its forms.
const oss = { "oss.bucket": "papers", "oss.accessKeyId": "LTAItest", "oss.accessKeySecret": "s3cr3t/Key+1" };
assert.equal(C.missing(set({})), "请先填写：Bucket、地域、AccessKey ID、AccessKey Secret。");
for (const region of ["cn-hangzhou", "oss-cn-hangzhou", "oss-cn-hangzhou.aliyuncs.com"])
  assert.equal(C.open(set({ ...oss, "oss.region": region })).root, "https://papers.oss-cn-hangzhou.aliyuncs.com/hand-fleet-read/v2");
assert.equal(C.open(set({ ...oss, "oss.region": "cn-beijing", "oss.endpoint": "oss-cn-beijing.aliyuncs.com" })).root, "https://papers.oss-cn-beijing.aliyuncs.com/hand-fleet-read/v2");
assert.equal(C.open(set({ ...oss, "oss.region": "cn-beijing", "oss.endpoint": "files.example.com/", "oss.prefix": "/zotero/cache/" })).root, "https://files.example.com/zotero/cache/v2");
assert.equal(C.open(set({ ...oss, "oss.kind": "s3", "oss.endpoint": "https://abc.r2.cloudflarestorage.com" })).root, "https://abc.r2.cloudflarestorage.com/papers/hand-fleet-read/v2");
assert.equal(C.open(set({ ...oss, "oss.kind": "s3", "oss.bucket": "papers-125", "oss.endpoint": "papers-125.cos.ap-shanghai.myqcloud.com" })).root, "https://papers-125.cos.ap-shanghai.myqcloud.com/hand-fleet-read/v2");
assert.match(C.missing(set({ ...oss, "oss.kind": "s3" })), /访问域名/);
assert.match(C.missing(set({ provider: "webdav" })), /WebDAV/);

// Both dialects against a server that checks every signature.
const server = createOSS(), endpoint = `http://127.0.0.1:${await server.listen()}`;
const bytes = new TextEncoder().encode("第一版");
for (const kind of ["aliyun", "s3"]) {
  const storage = C.open(set({ ...oss, "oss.kind": kind, "oss.region": "cn-hangzhou", "oss.endpoint": endpoint, "oss.prefix": "我的 缓存(1)" }));
  await storage.test();
  assert.equal(server.files.size, 0);
  assert.equal(await storage.get("index.json"), null);
  assert.equal(await storage.put("index.json", bytes), true);
  const read = await storage.get("index.json");
  assert.equal(new TextDecoder().decode(read.bytes), "第一版");
  assert.equal(await storage.put("index.json", bytes), false, "a file that appeared meanwhile is not overwritten");
  server.files.set("/我的 缓存(1)/v2/index.json", Buffer.from("别的设备"));
  assert.equal(await storage.put("index.json", bytes, { etag: read.etag }), false, "nor one that changed");
  await storage.remove("index.json");
  assert.equal(server.files.size, 0);
}
// Errors say what to do.
const open = (extra) => C.open(set({ ...oss, "oss.region": "cn-hangzhou", "oss.endpoint": endpoint, ...extra }));
await assert.rejects(open({ "oss.accessKeySecret": "wrong" }).test(), /Secret 不对.*403 SignatureDoesNotMatch/);
await assert.rejects(open({ "oss.accessKeyId": "nobody" }).test(), /AccessKey ID 不存在/);
await assert.rejects(open({ "oss.kind": "s3", "oss.bucket": "nowhere" }).test(), /没有这个 Bucket/);
server.error = "PublicEndpointForbidden";
await assert.rejects(open().test(), /自定义域名/);
server.error = null;
server.server.close();

const dav = createWebDAV(), address = `http://127.0.0.1:${await dav.listen()}/dav/`;
const login = { provider: "webdav", "webdav.url": address, "webdav.username": "reader", "webdav.password": "应用密码-123" };
await C.open(set(login)).test();
assert.ok(![...dav.files.keys()].length);
await assert.rejects(C.open(set({ ...login, "webdav.password": "wrong" })).test(), /应用密码/);
await assert.rejects(C.open(set({ ...login, "webdav.url": address + "nowhere" })).test(), /不是可用的 WebDAV 目录/);
dav.server.close();
await assert.rejects(C.open(set(login)).test(), /连接不上/);

console.log("PASS cloudStorage: published OSS V4 and AWS V4 signatures, addresses, conditional writes, readable errors");
