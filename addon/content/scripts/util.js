/* Small shared helpers. License: AGPL-3.0-or-later */
/* global DeepRead, Zotero */

DeepRead.log = function (...args) {
  Zotero.debug(`[DeepRead] ${args.map((a) => (typeof a === "string" ? a : DeepRead.util.safeStringify(a))).join(" ")}`);
};

DeepRead.util = {
  safeStringify(value) {
    try {
      return JSON.stringify(value);
    }
    catch (e) {
      return String(value);
    }
  },

  sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  },

  // Gecko can retain a loaded chrome stylesheet in an open reader across
  // an in-place add-on update. Each release needs its own stylesheet URI.
  styleURL(href) {
    return href + "?v=" + encodeURIComponent(DeepRead.version);
  },

  /**
   * Zotero 7 (Firefox 115) refuses to download add-on fonts into the reader's documents.
   * Register them from the packaged bytes there, and swap the stylesheet for one without @font-face.
   */
  async embedFonts(doc, link) {
    if (parseInt(Services.appinfo.platformVersion, 10) >= 128 || !link.isConnected) return;
    const win = doc.defaultView, base = link.href, faces = [];
    if (!win) return;
    const css = (await (await fetch(base)).text()).replace(/@font-face\s*\{([^}]*)\}/gu, (rule, body) => {
      const value = (name) => new RegExp(`(?:^|;)\\s*${name}\\s*:\\s*([^;]+)`, "u").exec(body)?.[1].trim();
      const source = /url\(["']?([^"')]+\.woff2)["']?\)/u.exec(body)?.[1];
      if (!source) return rule;
      const options = { weight: value("font-weight") || "normal", style: value("font-style") || "normal" };
      if (value("unicode-range")) options.unicodeRange = value("unicode-range");
      faces.push({ url: new URL(source, base).href, family: value("font-family").replace(/^["']|["']$/gu, ""), options });
      return "";
    });
    const inline = doc.createElementNS("http://www.w3.org/1999/xhtml", "style");
    inline.textContent = css;
    if (link.id) {
      inline.id = link.id + "-embedded";
      doc.getElementById(inline.id)?.remove();
    }
    link.after(inline);
    link.disabled = true;
    link.embedded = inline;
    this._fontBytes ??= new Map();
    const page = win.wrappedJSObject || win, inPage = (value) => Components.utils.cloneInto(value, win);
    await Promise.all(faces.map(async ({ url, family, options }) => {
      try {
        if (!this._fontBytes.has(url)) this._fontBytes.set(url, fetch(url).then((response) => response.arrayBuffer()));
        page.document.fonts.add(new page.FontFace(family, inPage(await this._fontBytes.get(url)), inPage(options)));
      } catch (error) { DeepRead.log("packaged font unavailable", url, String(error)); }
    }));
  },

  injectStylesheet(doc, href, id) {
    if (!doc) return;
    const url=this.styleURL(href);
    const existing=doc.getElementById(id);
    if (existing) {
      if (existing.getAttribute("href")!==url) existing.setAttribute("href",url);
      return existing;
    }
    const link = doc.createElementNS("http://www.w3.org/1999/xhtml", "link");
    link.id = id;
    link.rel = "stylesheet";
    link.href = url;
    if (href.includes("/katex")) link.addEventListener("load", () => this.embedFonts(doc, link).catch((error) => DeepRead.log("math fonts", String(error))), { once: true });
    (doc.head || doc.documentElement).appendChild(link);
    return link;
  },

  /** Zotero 7 reports a reader view as initialized before PDF.js has opened the file. */
  async pdfReady(view, { stopped = () => false, timeout = 60000 } = {}) {
    const app = () => (view._iframeWindow?.wrappedJSObject || view._iframeWindow)?.PDFViewerApplication;
    for (const start = Date.now(); !app()?.pdfDocument || !app().pdfViewer?.pagesCount;) {
      if (stopped()) return;
      if (Date.now() - start > timeout) throw new Error(DeepRead.bilingual("PDF 尚未就绪。", "The PDF did not become ready."));
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
  },

  readyStylesheet(doc,href,id) {
    const link=this.injectStylesheet(doc,href,id);
    if(link.sheet)return Promise.resolve();
    return new Promise((resolve,reject)=>{
      link.addEventListener("load",resolve,{once:true});
      link.addEventListener("error",()=>reject(new Error("Could not load "+href)),{once:true});
    });
  },

  /** Create an HTML element in `doc` with attributes, properties and children. */
  h(doc, tag, props = {}, ...children) {
    const el = doc.createElementNS("http://www.w3.org/1999/xhtml", tag);
    for (const [key, value] of Object.entries(props || {})) {
      if (value === undefined || value === null || value === false) continue;
      if (key === "class") el.className = value;
      else if (key === "style" && typeof value === "object") Object.assign(el.style, value);
      else if (key.startsWith("on") && typeof value === "function") el.addEventListener(key.slice(2).toLowerCase(), value);
      else if (key === "text") el.textContent = value;
      else if (key === "dataset") Object.assign(el.dataset, value);
      else el.setAttribute(key, value === true ? "" : String(value));
    }
    for (const child of children.flat()) {
      if (child === null || child === undefined || child === false) continue;
      el.append(typeof child === "string" ? doc.createTextNode(child) : child);
    }
    return el;
  },

  /** Stable per-attachment key that survives sync: "<libraryID>_<key>". */
  attachmentKey(item) {
    return `${item.libraryID}_${item.key}`;
  },

  async copyToClipboard(text) {
    Zotero.Utilities.Internal.copyTextToClipboard(String(text ?? ""));
  },

  /**
   * What went wrong, in the user's words.
   *   kind    short name of the cause
   *   reason  what happened, hint: what to do about it
   *   action  "settings" when the fix is in the plugin's settings
   *   hold    every other paper would fail the same way until the user changes something
   */
  describeError(error) {
    const tr = (zh, en) => (typeof DeepRead !== "undefined" && DeepRead.bilingual ? DeepRead.bilingual(zh, en) : zh);
    const msg = !error ? "" : typeof error === "string" ? error : String(error.message || error);
    const code = Number(error?.status) || Number(/\bHTTP (\d{3})\b/.exec(msg)?.[1]) || 0;
    const parser = /^(?:PaddleOCR|MinerU|Self-hosted parse|GROBID)/i.test(msg);
    const body = `${msg} ${error?.body || ""}`;
    const make = (kind, reason, hint = "", more = {}) => ({ kind, reason, hint, action: "", hold: false, status: code, ...more });
    const settings = { action: "settings", hold: true };
    if (error?.kind === "file") return make("file", tr("本地找不到这个 PDF 文件。", "The PDF file is not on this computer."),
      tr("请先在 Zotero 里双击打开它，确认已经下载，再重试。", "Open it in Zotero first so that it is downloaded, then retry."));
    if (error?.kind === "open") return make("open", tr("打开 PDF 超时。", "Opening the PDF timed out."),
      tr("文件可能很大或已损坏。请先手动打开确认能正常显示，再重试。", "The file may be very large or damaged. Check that it opens by itself, then retry."));
    if (error?.kind === "closed" || /dead object/i.test(msg)) return make("closed", tr("翻译用的 PDF 标签页被关闭了。", "The PDF tab used for the translation was closed."),
      tr("重试会接着翻，已译好的页不会重来。", "A retry continues; finished pages are kept."));
    if (error?.kind === "stalled") return make("stalled", tr("长时间没有任何进展，已自动结束这一篇。", "Nothing happened for a long time, so this paper was ended."),
      tr("已译好的页都保存了，重试会接着翻。", "Finished pages are saved; a retry continues from there."));
    if (error?.setup) return make("setup", msg, "", settings);
    if (error?.futile && !error.incomplete) return make("futile", tr("模型在连续几页上一段也没有译成，已停止，避免白白消耗额度。", "The model did not translate a single passage on several pages in a row, so the run was stopped to save your quota."),
      tr("请换一个模型后再翻译；已译好的页都保留。", "Choose another model and go on; finished pages are kept."));
    if (error?.incomplete) return make("incomplete", tr("模型的回复缺少部分段落。", "The model left out some passages. ") + (error.passages?.length ? msg : ""),
      tr("重试只补翻缺的段落；反复出现时，换一个模型通常能解决。", "A retry only translates what is missing. If it keeps happening, try another model."));
    if (!parser) {
      if (code === 402 || ([400, 403, 429].includes(code) && /insufficient[ _-]?(?:user[ _-]?)?(?:quota|balance)|exceeded your current quota|余额不足|欠费|arrear/i.test(body)))
        return make("balance", tr(`账户余额不足或额度已用完 (${code})。`, `Insufficient balance or quota (${code}).`), tr("请到服务商充值，或换一个服务配置。", "Top up with your provider, or switch to another profile."), settings);
      if (code === 401) return make("key", tr("API Key 无效或已过期 (401)。", "Invalid or expired API key (401)."), tr("请在设置中核对密钥。", "Check your key in settings."), settings);
      if (code === 404 || (code === 400 && /model[^"]{0,40}(?:not exist|not found|不存在)/i.test(body)))
        return make("model", tr(`接口地址或模型不存在 (${code})。`, `Endpoint or model not found (${code}).`), tr("请确认接口以 /v1 结尾且模型 ID 正确。", "Check Base URL and model ID."), settings);
      if (code === 403) return make("access", tr("无权访问该接口或模型 (403)。", "Access denied (403)."), tr("请检查权限和模型名称。", "Check permissions and model availability."), settings);
      if (code === 429) return make("limit", tr("请求过于频繁，被服务商限流 (429)。", "Rate limited (429)."), tr("请稍后重试，或在设置中调低并发数。", "Retry shortly or lower concurrency in settings."), { action: "settings" });
      if (code === 400 && /context[ _]?length|maximum context|too many tokens|上下文/i.test(body))
        return make("context", tr("单次请求超出了模型的上下文长度 (400)。", "The request is longer than the model's context (400)."), tr("请在设置里把这个模型的「上下文」改小，或换模型。", "Lower this model's context setting, or use another model."), { action: "settings" });
      if ((code === 400 || code === 422) && /content[ _-]?(?:filter|policy)|content exists risk|sensitive|敏感/i.test(body))
        return make("blocked", tr("服务商的内容审核拦截了这段文字。", "The provider's content filter blocked this text."), tr("可以换一个模型或服务商重试。", "Try another model or provider."), { action: "settings" });
      if (code >= 500) return make("server", tr(`模型服务暂时出错 (${code})。`, `The model service failed (${code}).`), tr("这是服务商一侧的问题，请稍后重试。", "This is on the provider's side. Retry later."));
      if (error?.name === "TimeoutError" || /request timeout/i.test(msg))
        return make("timeout", tr("请求超时：模型响应过慢。", "Request timed out: the model is too slow."), tr("可重试，或调低思考强度、换更快的模型。", "Retry, lower the reasoning effort, or use a faster model."), { action: "settings" });
      if (/^LLM network error:/i.test(msg))
        return make("network", tr("网络连接失败：无法访问接口地址。", "Network error: could not reach the API endpoint."), tr("请检查网络、代理或接口地址。", "Check network, proxy, or URL."));
      if (code >= 400) return make("request", tr(`模型接口拒绝了请求 (${code})。`, `The model endpoint rejected the request (${code}).`), tr("请核对模型和接口设置，原始信息可用「复制详情」查看。", "Check the model settings. Use Copy details for the original message."), { action: "settings" });
    } else {
      if (code === 401 || code === 403) return make("parser-key", tr(`解析服务的 Token 无效或无权限 (${code})。`, `The parser token is invalid (${code}).`), tr("请在设置中核对解析服务的 Token。", "Check the parser token in settings."), settings);
      if (code === 429) return make("parser-limit", tr("解析服务限流或当天额度已用完 (429)。", "The parser is rate limited or out of quota (429)."), tr("请稍后再试，或在设置里换一个解析服务。", "Retry later or choose another parser."), { action: "settings" });
      if (code >= 500 || /network/i.test(msg)) return make("parser-server", tr("解析服务暂时不可用。", "The parsing service is unavailable."), tr("请稍后重试，或在设置里换一个解析服务。", "Retry later or choose another parser."), { action: "settings" });
    }
    if (/NetworkError|Failed to fetch/i.test(msg)) return make("network", tr("网络连接失败。", "Network error."), tr("请检查网络或代理。", "Check your network or proxy."));
    if (/password/i.test(error?.name || "") || /PasswordException/i.test(msg)) return make("password", tr("这个 PDF 有密码保护，无法翻译。", "This PDF is password protected."), tr("请先去掉密码再试。", "Remove the password first."));
    // Text in Chinese was written for the user; anything else stays readable but short.
    const text = msg.replace(/\s+/g, " ").trim().slice(0, 200) || tr("未知错误", "Unknown error");
    return make("other", /[。.!！?？…]$/.test(text) ? text : text + tr("。", "."));
  },

  formatError(error) {
    const { reason, hint } = this.describeError(error);
    return hint ? reason + hint : reason;
  },

  /** The original message for a bug report, without keys, tokens or signed addresses. */
  errorDetail(error, context = {}) {
    let text = [error?.name, error?.message || error, error?.body].filter(Boolean).map(String).join("\n").slice(0, 3000);
    const prefs = DeepRead.prefs;
    const secrets = [prefs?.get?.("llm.apiKey"), prefs?.get?.("parser.paddleToken"), prefs?.get?.("parser.mineruToken"), prefs?.get?.("parser.selfHostToken"),
      ...Object.values(prefs?.llmConfig?.().extraHeaders || {})];
    for (const secret of secrets) if (String(secret || "").length >= 6) text = text.replaceAll(String(secret), "[redacted]");
    text = text.replace(/\b(?:Bearer\s+|sk-)[\w.\-]{6,}/gi, "[redacted]").replace(/(https?:\/\/[^\s"'<>?]+)\?[^\s"'<>]*/g, "$1?[redacted]");
    return [`hand-fleet-read ${DeepRead.version || ""}`, ...Object.entries(context).filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`), text].join("\n");
  },

  /** Dismiss a modal <dialog> when clicking its blank backdrop outside the dialog box. */
  wireDialogBackdrop(dialog, onDismiss) {
    if (!dialog || typeof onDismiss !== "function") return;
    let downInside = false;
    const outside = (event) => {
      if (event.target !== dialog) return false;
      if (!event.clientX && !event.clientY) return false;
      const rect = dialog.getBoundingClientRect?.();
      if (!rect || (!rect.width && !rect.height)) return false;
      return event.clientX < rect.left || event.clientX > rect.right ||
        event.clientY < rect.top || event.clientY > rect.bottom;
    };
    dialog.addEventListener("pointerdown", (event) => {
      downInside = !outside(event);
    });
    dialog.addEventListener("click", (event) => {
      const shouldDismiss = !downInside && outside(event);
      downInside = false;
      if (shouldDismiss) onDismiss();
    });
  },
};
