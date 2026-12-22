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

  formatError(error) {
    if (!error) return "Unknown error";
    const msg = typeof error === "string" ? error : (error.message || String(error));
    const tr = (zh, en) => (typeof DeepRead !== "undefined" && DeepRead.bilingual ? DeepRead.bilingual(zh, en) : zh);
    const status = typeof error === "object" && Number.isFinite(Number(error.status)) ? Number(error.status)
      : (/LLM HTTP (\d{3})/.exec(msg) ? Number(/LLM HTTP (\d{3})/.exec(msg)[1]) : 0);
    if (status === 401) return tr("API Key 无效或已过期 (401)，请在设置中核对密钥。", "Invalid or expired API key (401). Check your key in settings.");
    if (status === 402) return tr("账户余额不足或额度已用完 (402)，请检查服务商配额。", "Insufficient balance or quota (402). Check your provider account.");
    if (status === 403) return tr("无权访问该接口或模型 (403)，请检查权限和模型名称。", "Access denied (403). Check permissions and model availability.");
    if (status === 404) return tr("接口地址或模型不存在 (404)，请确认接口以 /v1 结尾且模型 ID 正确。", "Endpoint or model not found (404). Check Base URL and model ID.");
    if (status === 429) return tr("请求过于频繁或触发限流 (429)，请稍后重试或在设置中调低并发数。", "Rate limited (429). Retry shortly or lower concurrency in settings.");
    if (error?.name === "TimeoutError" || /request timeout/i.test(msg)) {
      return tr("请求超时：模型响应过慢，可重试或调低思考强度/并发数。", "Request timed out. Retry or lower reasoning effort / concurrency.");
    }
    if (/^LLM network error:/i.test(msg)) {
      return tr("网络连接失败：无法访问接口地址，请检查网络、代理或地址配置。", "Network error: could not reach the API endpoint. Check network, proxy, or URL.");
    }
    return msg;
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
