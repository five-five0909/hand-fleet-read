/*
 * The two places the paper cache can be synced with: object storage (Alibaba Cloud
 * OSS, or anything with an S3 interface) and WebDAV. Both offer the same few calls:
 *   prepare(signal)                     make sure the folder can be used
 *   get(path) -> { bytes, etag } | null
 *   put(path, bytes, { etag }) -> false when the file changed since it was read
 *   remove(path), test()
 *
 * Signatures: Alibaba Cloud "V4 signature in the Authorization header", AWS Signature V4.
 * License: AGPL-3.0-or-later
 */
/* global DeepRead, fetch, crypto, btoa, TextEncoder, TextDecoder, AbortController, setTimeout, clearTimeout */

(function () {
  const tr = (zh, en) => DeepRead.bilingual(zh, en);
  const TIMEOUT = 90000;
  const FOLDER = "hand-fleet-read";
  const utf8 = (text) => new TextEncoder().encode(text);
  const hex = (buffer) => Array.from(new Uint8Array(buffer), (byte) => byte.toString(16).padStart(2, "0")).join("");
  const stop = (message, extra = {}) => Object.assign(new Error(message), { noRetry: true, fatal: true, ...extra });
  const aborted = () => Object.assign(new Error("Aborted"), { name: "AbortError" });

  // ---- Settings ------------------------------------------------------------
  function resolveConfig() {
    const pref = (key) => String(DeepRead.prefs?.get?.("sync." + key) || "").trim();
    const url = (value) => {
      const clean = value.replace(/\/+$/u, "");
      return clean && !/^[a-z][a-z\d+.-]*:\/\//iu.test(clean) ? "https://" + clean : clean;
    };
    if (pref("provider") === "webdav")
      return { provider: "webdav", url: url(pref("webdav.url")), username: pref("webdav.username"), password: pref("webdav.password") };
    return {
      provider: "oss", kind: pref("oss.kind") === "s3" ? "s3" : "aliyun", endpoint: url(pref("oss.endpoint")),
      bucket: pref("oss.bucket"), region: pref("oss.region").toLowerCase().replace(/^oss-/u, "").replace(/(?:-internal)?\.aliyuncs\.com$/u, ""),
      accessKeyId: pref("oss.accessKeyId"), accessKeySecret: pref("oss.accessKeySecret"),
      prefix: pref("oss.prefix").replace(/^\/+|\/+$/gu, "")
    };
  }

  /** What is still missing, as a sentence, or "". */
  function missing(config) {
    if (config.provider === "webdav") {
      if (!config.url) return tr("请先填写 WebDAV 地址。", "Enter the WebDAV address first.");
      return /^https?:\/\/[^/]+/iu.test(config.url) ? "" : tr("WebDAV 地址应以 https:// 开头。", "The WebDAV address must start with https://.");
    }
    const names = [["bucket", "Bucket"], ...(config.kind === "aliyun" ? [["region", tr("地域", "Region")]] : [["endpoint", tr("访问域名", "Endpoint")]]),
      ["accessKeyId", "AccessKey ID"], ["accessKeySecret", "AccessKey Secret"]].filter(([key]) => !config[key]).map(([, name]) => name);
    if (names.length) return tr(`请先填写：${names.join("、")}。`, `Fill in first: ${names.join(", ")}.`);
    if (config.endpoint && !/^https?:\/\/[^/]+$/iu.test(config.endpoint)) return tr("访问域名只填域名，不要带路径。", "Enter only the host name, without a path.");
    return "";
  }

  // ---- HTTP ----------------------------------------------------------------
  /** One request with a time limit; short outages and rate limits are tried three times. */
  function requester(fetchFn, where) {
    async function once(method, url, { headers = {}, body, signal, prepare } = {}) {
      if (signal?.aborted) throw aborted();
      const controller = new AbortController();
      const cancel = () => controller.abort();
      signal?.addEventListener("abort", cancel, { once: true });
      let late = false;
      const timer = setTimeout(() => { late = true; cancel(); }, TIMEOUT);
      try {
        const response = await (fetchFn || fetch)(url, {
          method, body, cache: "no-store", credentials: "omit", signal: controller.signal,
          headers: prepare ? await prepare(headers) : headers
        });
        const bytes = method === "HEAD" ? new Uint8Array() : new Uint8Array(await response.arrayBuffer());
        const result = { status: response.status, ok: response.ok, bytes, header: (name) => response.headers?.get?.(name) || "" };
        if ([429, 500, 502, 503, 504].includes(response.status))
          throw Object.assign(new Error(tr(`${where}暂时不可用或请求过于频繁（HTTP ${response.status}）。`, `${where} is unavailable or rate limited (HTTP ${response.status}).`)), { status: response.status, fatal: true });
        return result;
      } catch (error) {
        if (signal?.aborted) throw aborted();
        if (late) throw Object.assign(new Error(tr(`${where}没有及时响应。`, `${where} did not respond in time.`)), { fatal: true });
        if (error?.status) throw error;
        DeepRead.log?.("Cloud request failed", method, String(error?.message || error));
        throw Object.assign(new Error(tr(`连接不上${where}，请检查地址和网络。`, `Cannot reach ${where}. Check the address and network.`)), { fatal: true });
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
      }
    }
    return (method, url, options = {}) => DeepRead.Retry.run(() => once(method, url, options), { signal: options.signal });
  }

  /** Proves that files can be written, read back and removed. */
  async function roundTrip(storage, signal) {
    await storage.prepare(signal);
    const mark = utf8(String(Date.now()));
    await storage.put("check.txt", mark, { signal, overwrite: true });
    const back = await storage.get("check.txt", signal);
    if (!back || new TextDecoder().decode(back.bytes) !== new TextDecoder().decode(mark))
      throw stop(tr("能连接，但写入后读不回同样的内容。", "Connected, but the written file could not be read back."));
    await storage.remove("check.txt", signal);
    return { root: storage.root };
  }

  // ---- WebDAV --------------------------------------------------------------
  function webdav(config, { fetchFn, version }) {
    const root = `${config.url}/${FOLDER}/v${version}`;
    const send = requester(fetchFn, tr("WebDAV 服务器", "the WebDAV server"));
    const login = { Authorization: "Basic " + btoa(String.fromCharCode(...utf8(`${config.username}:${config.password}`))) };
    async function request(method, url, options = {}) {
      const response = await send(method, url, { ...options, headers: { ...options.headers, ...(config.username || config.password ? login : {}) } });
      if (response.status === 401) throw stop(/^\s*digest/iu.test(response.header("WWW-Authenticate"))
        ? tr("服务器只接受 Digest 认证，暂不支持。请在服务器上启用 Basic 认证（配合 https）。", "The server only accepts Digest authentication, which is not supported. Enable Basic authentication over https.")
        : tr("用户名或密码不对（HTTP 401）。坚果云等服务需要填「应用密码」，不是登录密码。", "Wrong user name or password (HTTP 401). Some services need an app password."), { status: 401 });
      return response;
    }
    const failed = (what, status, path) => stop(
      status === 403 ? tr(`没有权限${what}（HTTP 403）：${path}`, `Not allowed (HTTP 403): ${path}`)
        : status === 507 ? tr("WebDAV 空间已满。", "The WebDAV storage is full.")
        : tr(`${what}失败（HTTP ${status}）：${path}`, `Request failed (HTTP ${status}): ${path}`), { status });
    const exists = async (url, signal) => [200, 207].includes((await request("PROPFIND", url, { headers: { Depth: "0" }, signal })).status);
    const storage = {
      root,
      async prepare(signal) {
        let url = config.url;
        for (const part of [FOLDER, "v" + version, "papers"]) {
          url += "/" + part;
          // Servers disagree on the answer for an existing folder, so look when it is not a plain yes.
          const { status } = await request("MKCOL", url + "/", { signal });
          if (![200, 201, 204, 405].includes(status) && !(await exists(url + "/", signal)))
            throw failed(status === 409 || status === 404 ? tr("找到上级目录", "find the parent folder") : tr("创建目录", "create folder"), status, url);
        }
      },
      async get(path, signal) {
        const response = await request("GET", `${root}/${path}`, { signal });
        // 409: some servers answer this for a file inside a missing folder.
        if (response.status === 404 || response.status === 409) return null;
        if (!response.ok) throw failed(tr("读取", "read"), response.status, path);
        return { bytes: response.bytes, etag: response.header("ETag") };
      },
      async put(path, bytes, { etag = "", signal } = {}) {
        const headers = { "Content-Type": "application/octet-stream" };
        if (etag && !etag.startsWith("W/")) headers["If-Match"] = etag;
        const response = await request("PUT", `${root}/${path}`, { headers, body: bytes, signal });
        if (response.status === 412) return false;
        if (!response.ok) throw failed(tr("上传", "upload"), response.status, path);
        return true;
      },
      async remove(path, signal) { await request("DELETE", `${root}/${path}`, { signal }); },
      async test(signal) {
        if (!(await exists(config.url + "/", signal))) throw stop(tr("这个地址不是可用的 WebDAV 目录，请检查路径。", "This address is not a usable WebDAV folder."));
        return roundTrip(storage, signal);
      }
    };
    return storage;
  }

  // ---- Object storage ------------------------------------------------------
  const DIALECT = {
    aliyun: { algorithm: "OSS4-HMAC-SHA256", secret: "aliyun_v4", service: "oss", end: "aliyun_v4_request", header: "x-oss-" },
    s3: { algorithm: "AWS4-HMAC-SHA256", secret: "AWS4", service: "s3", end: "aws4_request", header: "x-amz-" }
  };
  async function hmac(key, text) {
    const imported = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    return new Uint8Array(await crypto.subtle.sign("HMAC", imported, utf8(text)));
  }
  const sha256 = async (data) => hex(await crypto.subtle.digest("SHA-256", typeof data === "string" ? utf8(data) : data));
  const encodePath = (path) => path.split("/").map((part) => encodeURIComponent(part).replace(/[!'()*]/gu, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase())).join("/");

  /**
   * The Authorization header. `path` is the path that is signed: for OSS always /bucket/object.
   * `headers` need the date and payload headers already; `extra` names further OSS headers to sign.
   */
  async function sign({ kind, method, path, query = "", headers, region, accessKeyId, accessKeySecret, extra = [] }) {
    const d = DIALECT[kind], lower = Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), String(value).trim()]));
    const time = lower[d.header + "date"], day = time.slice(0, 8), scope = `${day}/${region}/${d.service}/${d.end}`;
    const additional = extra.map((name) => name.toLowerCase()).sort();
    const names = Object.keys(lower).filter((name) => kind === "s3" || name.startsWith(d.header) || name === "content-type" || name === "content-md5" || additional.includes(name)).sort();
    const listed = kind === "s3" ? names.join(";") : additional.join(";");
    const canonical = [method, path, query, names.map((name) => `${name}:${lower[name]}\n`).join(""), listed, lower[d.header + "content-sha256"]].join("\n");
    const text = [d.algorithm, time, scope, await sha256(canonical)].join("\n");
    let key = utf8(d.secret + accessKeySecret);
    for (const part of [day, region, d.service, d.end]) key = await hmac(key, part);
    const signature = hex(await hmac(key, text));
    const list = kind === "s3" ? `SignedHeaders=${listed}, ` : listed ? `AdditionalHeaders=${listed},` : "";
    return kind === "s3" ? `${d.algorithm} Credential=${accessKeyId}/${scope}, ${list}Signature=${signature}`
      : `${d.algorithm} Credential=${accessKeyId}/${scope},${list}Signature=${signature}`;
  }

  function objectStorage(config, { fetchFn, version }) {
    const { kind, bucket } = config, d = DIALECT[kind];
    const folder = `${config.prefix || FOLDER}/v${version}/`;
    const region = config.region || "us-east-1";
    let base = config.endpoint, pathStyle = false;
    if (kind === "aliyun") base ||= `https://${bucket}.oss-${region}.aliyuncs.com`;
    // Tencent COS and similar put the bucket into the host name; R2 and MinIO take it in the path.
    else pathStyle = !base.replace(/^https?:\/\//iu, "").toLowerCase().startsWith(bucket.toLowerCase() + ".");
    if (kind === "aliyun" && config.endpoint) {
      // A plain OSS endpoint was entered instead of a custom domain: the bucket goes in front of it.
      const host = config.endpoint.replace(/^https?:\/\//iu, "");
      if (/^(?:s3\.)?oss-[^.]+\.aliyuncs\.com$/iu.test(host)) base = config.endpoint.replace(host, `${bucket}.${host.replace(/^s3\./iu, "")}`);
    }
    const send = requester(fetchFn, tr("对象存储", "the object storage"));

    function explain(code, message, status) {
      const known = {
        PublicEndpointForbidden: tr("阿里云限制：2025-03-20 之后开通的账号，中国内地 Bucket 不能用默认域名读写。请给 Bucket 绑定自定义域名（含 HTTPS 证书），填到「访问域名」。",
          "Alibaba Cloud blocks the default domain for mainland buckets of accounts opened after 2025-03-20. Bind a custom domain to the bucket and enter it as the endpoint."),
        SignatureDoesNotMatch: tr("AccessKey Secret 不对，或地域填错了。", "Wrong AccessKey secret or region."),
        InvalidAccessKeyId: tr("AccessKey ID 不存在或已停用。", "The AccessKey ID does not exist or is disabled."),
        NoSuchBucket: tr("没有这个 Bucket，请检查名称和地域。", "No such bucket. Check the name and region."),
        AccessDenied: tr("这个 AccessKey 没有权限。需要该 Bucket 的 GetObject、PutObject、DeleteObject、ListObjects 权限。", "This key is not allowed to use the bucket. It needs GetObject, PutObject, DeleteObject and ListObjects."),
        RequestTimeTooSkewed: tr("本机时间和服务器相差超过 15 分钟，请校准系统时间。", "This computer's clock is off by more than 15 minutes."),
        UserDisable: tr("云账号已欠费或停用。", "The cloud account is suspended or overdue.")
      };
      return stop((known[code] || message || tr("请求被拒绝", "Request refused")) + `（HTTP ${status}${code ? " " + code : ""}）`, { status, code });
    }
    async function request(method, path, { body, signal } = {}) {
      const key = encodePath(folder + path);
      const prepare = async () => {
        const now = new Date().toISOString().replace(/[-:]|\.\d+/gu, "");
        const headers = {
          [d.header + "date"]: now,
          [d.header + "content-sha256"]: kind === "aliyun" ? "UNSIGNED-PAYLOAD" : await sha256(body || new Uint8Array()),
          ...(body ? { "content-type": "application/octet-stream" } : {})
        };
        const signed = kind === "s3" ? { ...headers, host: base.replace(/^https?:\/\//iu, "") } : headers;
        const signedPath = kind === "aliyun" || pathStyle ? `/${bucket}/${key}` : `/${key}`;
        return { ...headers, Authorization: await sign({ ...config, region, method, path: signedPath, headers: signed }) };
      };
      const response = await send(method, `${base}/${pathStyle ? bucket + "/" : ""}${key}`, { body, signal, prepare });
      if (response.ok) return response;
      const text = new TextDecoder().decode(response.bytes), tag = (name) => new RegExp(`<${name}>([^<]*)</${name}>`, "u").exec(text)?.[1] || "";
      const code = tag("Code") || response.header("x-oss-err-code");
      if (response.status === 404 && code !== "NoSuchBucket") return null;
      throw explain(code, tag("Message"), response.status);
    }
    const storage = {
      root: `${base}/${pathStyle ? bucket + "/" : ""}${folder}`.replace(/\/$/u, ""),
      async prepare() {},
      async get(path, signal) {
        const response = await request("GET", path, { signal });
        return response && { bytes: response.bytes, etag: response.header("ETag") };
      },
      // Not every service honours If-Match on upload, so compare right before writing.
      async put(path, bytes, { etag = "", signal, overwrite = false } = {}) {
        if (!overwrite) {
          const current = await request("HEAD", path, { signal });
          if ((current?.header("ETag") || "") !== etag) return false;
        }
        if (!(await request("PUT", path, { body: bytes, signal }))) throw stop(tr("上传失败：找不到目标位置。", "Upload failed: the target does not exist."), { status: 404 });
        return true;
      },
      async remove(path, signal) { await request("DELETE", path, { signal }); },
      test: (signal) => roundTrip(storage, signal)
    };
    return storage;
  }

  function open(config = resolveConfig(), { fetchFn = null, version = 2 } = {}) {
    const problem = missing(config);
    if (problem) throw stop(problem);
    return config.provider === "webdav" ? webdav(config, { fetchFn, version }) : objectStorage(config, { fetchFn, version });
  }

  DeepRead.CloudStorage = { resolveConfig, missing, open, sign };
})();
