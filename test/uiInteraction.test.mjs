/*
 * Interaction, blank-space, XUL menulist and two-way preference linkage tests.
 * Run with: node test/uiInteraction.test.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const ROOT = path.resolve(import.meta.dirname, "..");

function makePrefStore(initial = {}) {
  const store = new Map(Object.entries(initial));
  const observers = new Map();
  let nextObserverId = 1;
  return {
    store,
    api: {
      get(key, global) {
        const full = global ? key : "extensions.zotero." + key;
        return store.has(full) ? store.get(full) : undefined;
      },
      set(key, value, global) {
        const full = global ? key : "extensions.zotero." + key;
        const prev = store.get(full);
        store.set(full, value);
        if (prev !== value) {
          for (const entry of [...observers.values()]) {
            if (entry.pref === full) entry.fn(value);
          }
        }
      },
      registerObserver(pref, fn, global) {
        const id = nextObserverId++;
        const full = global ? pref : "extensions.zotero." + pref;
        observers.set(id, { pref: full, fn });
        return id;
      },
      unregisterObserver(id) {
        observers.delete(id);
      },
    },
    observerCount() {
      return observers.size;
    },
  };
}

class MiniNode {
  constructor(doc, ns, tag) {
    this.ownerDocument = doc;
    this.namespaceURI = ns;
    this.localName = tag.toLowerCase();
    this.tagName = tag;
    this.children = [];
    this.parentNode = null;
    this.attrs = new Map();
    this.dataset = {};
    this.style = {
      props: {},
      setProperty(k, v) { this.props[k] = v; },
      removeProperty(k) { delete this.props[k]; },
    };
    this.listeners = new Map();
    this._text = "";
    this._value = "";
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.scrollTop = 0;
    this.rect = { left: 100, top: 100, right: 400, bottom: 300, width: 300, height: 200 };
    this.classList = {
      add: (...cls) => {
        const set = new Set((this.className || "").split(/\s+/).filter(Boolean));
        cls.forEach((c) => set.add(c));
        this.className = [...set].join(" ");
      },
      remove: (...cls) => {
        const set = new Set((this.className || "").split(/\s+/).filter(Boolean));
        cls.forEach((c) => set.delete(c));
        this.className = [...set].join(" ");
      },
      contains: (c) => (this.className || "").split(/\s+/).includes(c),
    };
  }
  get parentElement() { return this.parentNode; }
  get id() { return this.attrs.get("id") || ""; }
  set id(v) { this.setAttribute("id", v); }
  get className() { return this.attrs.get("class") || ""; }
  set className(v) { this.setAttribute("class", v); }
  get value() { return this._value; }
  set value(v) { this._value = v; }
  get textContent() {
    return this.children.length ? this.children.map((c) => c.textContent).join("") : this._text;
  }
  set textContent(v) {
    this.children.forEach((c) => { c.parentNode = null; });
    this.children = [];
    this._text = String(v ?? "");
  }
  get firstElementChild() { return this.children[0] || null; }
  setAttribute(k, v) {
    const s = String(v);
    this.attrs.set(k, s);
    if (k === "id") this.ownerDocument._byId.set(s, this);
    if (k === "hidden") this.hidden = s !== "false";
    if (k === "value") this._value = s;
  }
  getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
  removeAttribute(k) {
    this.attrs.delete(k);
    if (k === "hidden") this.hidden = false;
  }
  hasAttribute(k) { return this.attrs.has(k); }
  append(...nodes) {
    for (const n of nodes) {
      if (typeof n === "string") {
        const t = new MiniNode(this.ownerDocument, this.namespaceURI, "#text");
        t._text = n;
        t.parentNode = this;
        this.children.push(t);
      } else if (n) {
        if (n.parentNode) n.remove();
        n.parentNode = this;
        this.children.push(n);
      }
    }
  }
  appendChild(n) { this.append(n); return n; }
  remove() {
    if (!this.parentNode) return;
    this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
    this.parentNode = null;
  }
  contains(node) {
    for (let cur = node; cur; cur = cur.parentNode) if (cur === this) return true;
    return false;
  }
  focus() {
    const prev = this.ownerDocument.activeElement;
    if (prev && prev !== this) prev.blur();
    this.ownerDocument.activeElement = this;
  }
  blur() {
    if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = null;
    this.dispatchEvent({ type: "blur", bubbles: false });
  }
  select() {}
  getBoundingClientRect() { return this.rect; }
  addEventListener(type, fn, opts) {
    const capture = typeof opts === "boolean" ? opts : !!opts?.capture;
    const once = typeof opts === "object" && !!opts?.once;
    const key = type + (capture ? ":cap" : "");
    if (!this.listeners.has(key)) this.listeners.set(key, []);
    this.listeners.get(key).push({ fn, once });
  }
  removeEventListener(type, fn, opts) {
    const capture = typeof opts === "boolean" ? opts : !!opts?.capture;
    const key = type + (capture ? ":cap" : "");
    const list = this.listeners.get(key);
    if (list) this.listeners.set(key, list.filter((h) => h.fn !== fn));
  }
  matches(sel) {
    return sel.split(",").map((s) => s.trim()).some((part) => {
      if (!part) return false;
      if (part.startsWith("#")) return this.id === part.slice(1);
      if (part.startsWith(".")) return this.classList.contains(part.slice(1));
      const attrMatch = /^\[([^=\]]+)(?:="([^"]*)")?\]$/.exec(part);
      if (attrMatch) {
        return attrMatch[2] === undefined ? this.hasAttribute(attrMatch[1]) : this.getAttribute(attrMatch[1]) === attrMatch[2];
      }
      return this.localName === part.toLowerCase();
    });
  }
  closest(sel) {
    for (let cur = this; cur; cur = cur.parentNode) {
      if (cur.matches && cur.matches(sel)) return cur;
    }
    return null;
  }
  querySelectorAll(sel) {
    const out = [];
    const walk = (node) => {
      for (const c of node.children) {
        if (c.matches(sel)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  dispatchEvent(ev) {
    const event = {
      target: this,
      bubbles: true,
      defaultPrevented: false,
      propagationStopped: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.propagationStopped = true; },
      ...ev,
    };
    const pathNodes = [];
    for (let cur = this; cur; cur = cur.parentNode) pathNodes.push(cur);
    pathNodes.push(this.ownerDocument);
    const run = (node, key) => {
      const list = [...(node.listeners.get(key) || [])];
      for (const h of list) {
        if (h.once) node.removeEventListener(event.type, h.fn, key.endsWith(":cap"));
        h.fn(event);
      }
    };
    // Capture phase
    for (let i = pathNodes.length - 1; i >= 0; i--) {
      if (event.propagationStopped) return event;
      run(pathNodes[i], event.type + ":cap");
    }
    // Target + bubble phase
    for (let i = 0; i < pathNodes.length; i++) {
      if (event.propagationStopped) return event;
      if (i > 0 && !event.bubbles) break;
      run(pathNodes[i], event.type);
    }
    return event;
  }
}

function makeDoc() {
  const doc = {
    _byId: new Map(),
    listeners: new Map(),
    activeElement: null,
    createElementNS(ns, tag) { return new MiniNode(doc, ns, tag); },
    createTextNode(t) {
      const n = new MiniNode(doc, "http://www.w3.org/1999/xhtml", "#text");
      n._text = String(t);
      return n;
    },
    getElementById(id) { return doc._byId.get(id) || null; },
    addEventListener(type, fn, opts) {
      const capture = typeof opts === "boolean" ? opts : !!opts?.capture;
      const key = type + (capture ? ":cap" : "");
      if (!doc.listeners.has(key)) doc.listeners.set(key, []);
      doc.listeners.get(key).push({ fn, once: !!opts?.once });
    },
    removeEventListener(type, fn, opts) {
      const capture = typeof opts === "boolean" ? opts : !!opts?.capture;
      const key = type + (capture ? ":cap" : "");
      const list = doc.listeners.get(key);
      if (list) doc.listeners.set(key, list.filter((h) => h.fn !== fn));
    },
  };
  return doc;
}

function buildPrefDOM(doc) {
  const XUL = "http://www.mozilla.org/keymaster/gatekeeper/there.is.only.xul";
  const HTML = "http://www.w3.org/1999/xhtml";
  const mk = (ns, tag, id, cls) => {
    const n = doc.createElementNS(ns, tag);
    if (id) n.id = id;
    if (cls) n.className = cls;
    return n;
  };
  const root = mk(XUL, "vbox", "deepread-pref-root");
  const blank = mk(XUL, "vbox", "deepread-pref-blank", "main-section");
  root.append(blank);

  const ids = [
    [HTML, "div", "deepread-pref-profiles", "deepread-cards"],
    [XUL, "button", "deepread-pref-profile-add"],
    [XUL, "button", "deepread-pref-profile-copy"],
    [XUL, "button", "deepread-pref-profile-delete"],
    [HTML, "span", "deepread-pref-current-tpl"],
    [HTML, "input", "deepread-pref-profile-name"],
    [XUL, "menulist", "deepread-pref-llm-preset"],
    [HTML, "input", "deepread-pref-llm-baseurl"],
    [HTML, "input", "deepread-pref-llm-apikey"],
    [XUL, "button", "deepread-pref-apikey-toggle", "deepread-secret-toggle"],
    [HTML, "input", "deepread-pref-llm-model"],
    [XUL, "button", "deepread-pref-model-add"],
    [XUL, "button", "deepread-pref-model-fetch"],
    [XUL, "button", "deepread-pref-model-toggle"],
    [HTML, "div", "deepread-pref-model-status"],
    [HTML, "div", "deepread-pref-model-settings"],
    [XUL, "menulist", "deepread-pref-llm-jsonmode"],
    [HTML, "input", "deepread-pref-llm-temperature"],
    [HTML, "input", "deepread-pref-llm-concurrency"],
    [HTML, "input", "deepread-pref-llm-extraheaders"],
    [XUL, "button", "deepread-pref-llm-test"],
    [XUL, "label", "deepread-pref-llm-status"],
    [HTML, "div", "deepread-pref-parser-cards"],
    [XUL, "menulist", "deepread-pref-parser-provider"],
    [XUL, "vbox", "deepread-pref-parser-paddleocr"],
    [XUL, "vbox", "deepread-pref-parser-builtin"],
    [XUL, "vbox", "deepread-pref-parser-grobid"],
    [XUL, "vbox", "deepread-pref-parser-mineru"],
    [XUL, "vbox", "deepread-pref-parser-selfhost"],
    [XUL, "button", "deepread-pref-parser-test"],
    [XUL, "label", "deepread-pref-parser-status"],
    [HTML, "div", "deepread-pref-prompts"],
    [XUL, "vbox", "deepread-pref-prompt-fields"],
    [HTML, "textarea", "deepread-pref-prompt-text"],
    [XUL, "button", "deepread-pref-prompt-reset"],
    [HTML, "span", "deepread-pref-prompt-status"],
    [HTML, "div", "deepread-cache-stats"],
    [XUL, "button", "deepread-cache-refresh"],
    [XUL, "button", "deepread-cache-prune"],
    [XUL, "button", "deepread-cache-clear-trans"],
    [XUL, "button", "deepread-cache-clear-all"],
    [XUL, "button", "deepread-cache-export"],
    [XUL, "button", "deepread-cache-import"],
    [HTML, "span", "deepread-cache-action-status"],
  ];
  for (const [ns, tag, id, cls] of ids) blank.append(mk(ns, tag, id, cls));
  doc.getElementById("deepread-pref-llm-apikey").type = "password";
  const keyToggle = doc.getElementById("deepread-pref-apikey-toggle");
  keyToggle.dataset.target = "deepread-pref-llm-apikey";
  keyToggle.setAttribute("data-target", "deepread-pref-llm-apikey");

  const picker = mk(HTML, "div", "deepread-pref-model-picker", "deepread-model-picker");
  picker.hidden = true;
  const tools = mk(XUL, "hbox", "deepread-pref-model-tools");
  tools.append(
    mk(HTML, "input", "deepread-pref-model-filter"),
    mk(XUL, "button", "deepread-pref-model-all"),
    mk(XUL, "button", "deepread-pref-model-none"),
    mk(XUL, "button", "deepread-pref-model-done"),
  );
  const list = mk(HTML, "div", "deepread-pref-model-list");
  picker.append(tools, list);
  blank.append(picker);
  doc.getElementById("deepread-pref-model-toggle").hidden = true;
  doc.getElementById("deepread-pref-model-settings").hidden = true;
  return { root, blank, picker };
}

async function runTests() {
  const prefs = makePrefStore({
    "extensions.zotero.deepread.llm.baseURL": "https://api.example.com/v1",
    "extensions.zotero.deepread.llm.apiKey": "sk-test",
    "extensions.zotero.deepread.llm.model": "deepseek-chat",
    "extensions.zotero.deepread.llm.jsonMode": "json_object",
    "extensions.zotero.deepread.llm.temperature": "0.6",
    "extensions.zotero.deepread.llm.concurrency": 8,
    "extensions.zotero.deepread.llm.extraHeaders": "",
    "extensions.zotero.deepread.llm.models": "[]",
    "extensions.zotero.deepread.llm.modelOptions": "{}",
    "extensions.zotero.deepread.llm.profiles": "[]",
    "extensions.zotero.deepread.llm.activeProfile": "",
    "extensions.zotero.deepread.parser.provider": "paddleocr",
    "extensions.zotero.deepread.parser.paddleModel": "PaddleOCR-VL-1.8",
    "extensions.zotero.deepread.language": "zh",
    "extensions.zotero.deepread.cache.separateModels": false,
    "extensions.zotero.deepread.cache.shareByFingerprint": true,
    "extensions.zotero.deepread.cache.backupOnRetranslate": true,
    "extensions.zotero.deepread.translation.promptPreset": "standard",
    "extensions.zotero.deepread.translation.glossary": "[]",
  });

  // Minimal in-memory comparison_cache DB mock to test Store v1.16–1.17+ cache features
  const dbRows = new Map(); // key + "\0" + slot -> { attachment_key, slot, fingerprint, payload, updated_at }
  let clockSeq = 1000;
  const existingItems = new Set(["1_ALIVE1"]);
  const fpMatchesPrimary = (fp, primary) => fp === primary || fp.startsWith(primary + "/");
  // Rules the real Zotero DB layer enforces and that earlier versions of the Store broke (see CHANGELOG v1.18.5).
  const zoteroSqlRules = (sql) => {
    if (/\bLIKE\s+['"]/i.test(sql)) throw new Error("Please enter a LIKE clause with bindings");
  };
  const mockDB = {
    async queryAsync(sql, params = []) {
      zoteroSqlRules(sql);
      // queryAsync only returns rows when the verb is followed by a space, not a newline.
      if (/^\s*select(?! )/i.test(sql)) return undefined;
      if (/SELECT DISTINCT attachment_key FROM comparison_cache/i.test(sql)) {
        return [...new Set([...dbRows.values()].map((r) => r.attachment_key))].map((attachment_key) => ({ attachment_key }));
      }
      if (/COUNT\(DISTINCT .*\) AS papers/i.test(sql)) {
        assert.equal(JSON.stringify(params), JSON.stringify(["page:%", "parse:%", "range-parse:%", "backup:%", "terms:%", "figure-labels:%"]));
        const vals = [...dbRows.values()];
        return [{
          papers: new Set(vals.map((r) => r.fingerprint || r.attachment_key)).size,
          totalRows: vals.length,
          translatedPages: vals.filter((r) => r.slot.startsWith("page:")).length,
          fullParses: vals.filter((r) => r.slot.startsWith("parse:")).length,
          rangeParses: vals.filter((r) => r.slot.startsWith("range-parse:")).length,
          backups: vals.filter((r) => r.slot.startsWith("backup:")).length,
          terms: vals.filter((r) => r.slot.startsWith("terms:")).length,
          figures: vals.filter((r) => r.slot.startsWith("figure-labels:")).length,
          bytes: vals.reduce((sum, r) => sum + Buffer.byteLength(r.payload, "utf8"), 0),
        }];
      }
      if (/SELECT attachment_key, slot, fingerprint, payload, updated_at FROM comparison_cache/i.test(sql)) {
        if (/attachment_key=\?/i.test(sql)) {
          return [...dbRows.values()].filter((r) => r.attachment_key === params[0] && !r.slot.startsWith("backup:") && !r.slot.startsWith("mineru-download:"));
        }
        return [...dbRows.values()].filter((r) => !r.slot.startsWith("backup:") && !r.slot.startsWith("mineru-download:"));
      }
      if (/SELECT payload, updated_at FROM comparison_cache WHERE attachment_key=\? AND slot=\?/i.test(sql)) {
        const hit = dbRows.get(`${params[0]}\0${params[1]}`);
        return hit ? [{ payload: hit.payload, updated_at: hit.updated_at }] : [];
      }
      if (/UPDATE comparison_cache SET fingerprint=\?, payload=\?, updated_at=\? WHERE attachment_key=\? AND slot=\?/i.test(sql)) {
        const [fingerprint, payload, updated_at, attachment_key, slot] = params;
        dbRows.set(`${attachment_key}\0${slot}`, { attachment_key, fingerprint, slot, payload, updated_at });
        return [];
      }
      if (/INSERT INTO comparison_cache \(attachment_key, slot, fingerprint, payload, updated_at\)/i.test(sql)) {
        const [attachment_key, slot, fingerprint, payload, updated_at] = params;
        dbRows.set(`${attachment_key}\0${slot}`, { attachment_key, slot, fingerprint, payload, updated_at });
        return [];
      }
      if (/INSERT OR REPLACE INTO comparison_cache/i.test(sql)) {
        const [attachment_key, fingerprint, slot, payload] = params;
        dbRows.set(`${attachment_key}\0${slot}`, { attachment_key, fingerprint, slot, payload, updated_at: ++clockSeq });
        return [];
      }
      if (/INSERT INTO comparison_cache/i.test(sql) && /ON CONFLICT/i.test(sql)) {
        const [attachment_key, fingerprint, slot, payload] = params;
        const k = `${attachment_key}\0${slot}`;
        if (!dbRows.has(k) || dbRows.get(k).fingerprint !== fingerprint)
          dbRows.set(k, { attachment_key, fingerprint, slot, payload, updated_at: ++clockSeq });
        return [];
      }
      if (/INSERT OR IGNORE INTO comparison_cache/i.test(sql)) {
        const [attachment_key, slot, fingerprint, payload] = params;
        const k = `${attachment_key}\0${slot}`;
        if (!dbRows.has(k)) dbRows.set(k, { attachment_key, slot, fingerprint, payload, updated_at: ++clockSeq });
        return [];
      }
      if (/DELETE FROM comparison_cache WHERE attachment_key=\? AND fingerprint=\? AND slot LIKE \?/i.test(sql)) {
        const [k, fp, like] = params;
        const prefix = like.replace(/%$/, "");
        for (const [key, r] of [...dbRows.entries()]) {
          if (r.attachment_key === k && r.fingerprint === fp && r.slot.startsWith(prefix)) dbRows.delete(key);
        }
        return [];
      }
      if (/DELETE FROM comparison_cache WHERE attachment_key=\? AND fingerprint=\? AND slot=\?/i.test(sql)) {
        const [k, fp, slot] = params;
        const entry = dbRows.get(`${k}\0${slot}`);
        if (entry && entry.fingerprint === fp) dbRows.delete(`${k}\0${slot}`);
        return [];
      }
      if (/DELETE FROM comparison_cache WHERE attachment_key=\? AND slot=\?/i.test(sql)) {
        dbRows.delete(`${params[0]}\0${params[1]}`);
        return [];
      }
      if (/DELETE FROM comparison_cache WHERE attachment_key=\?/i.test(sql)) {
        for (const [k, r] of [...dbRows.entries()]) if (r.attachment_key === params[0]) dbRows.delete(k);
        return [];
      }
      if (/DELETE FROM comparison_cache WHERE slot LIKE \? OR slot LIKE \? OR slot LIKE \?/i.test(sql)) {
        assert.equal(JSON.stringify(params), JSON.stringify(["page:%", "backup:%", "terms:%"]));
        for (const [k, r] of [...dbRows.entries()]) {
          if (r.slot.startsWith("page:") || r.slot.startsWith("backup:") || r.slot.startsWith("terms:")) dbRows.delete(k);
        }
        return [];
      }
      if (/DELETE FROM comparison_cache\s*$/i.test(sql)) {
        dbRows.clear();
        return [];
      }
      return [];
    },
    async valueQueryAsync(sql, params = []) {
      zoteroSqlRules(sql);
      if (/SELECT payload FROM comparison_cache WHERE attachment_key=\? AND fingerprint=\? AND slot=\?/i.test(sql)) {
        const r = dbRows.get(`${params[0]}\0${params[2]}`);
        return r && r.fingerprint === params[1] ? r.payload : null;
      }
      if (/SELECT payload FROM comparison_cache WHERE attachment_key=\? AND slot=\? AND \(fingerprint=\? OR fingerprint LIKE \?\)/i.test(sql)) {
        const [k, slot, primary] = params;
        const hit = [...dbRows.values()]
          .filter((r) => r.attachment_key === k && r.slot === slot && fpMatchesPrimary(r.fingerprint, primary))
          .sort((a, b) => b.updated_at - a.updated_at)[0];
        return hit ? hit.payload : null;
      }
      if (/SELECT payload FROM comparison_cache WHERE fingerprint=\? AND slot=\? AND attachment_key<>\?/i.test(sql)) {
        const hit = [...dbRows.values()]
          .filter((r) => r.fingerprint === params[0] && r.slot === params[1] && r.attachment_key !== params[2])
          .sort((a, b) => b.updated_at - a.updated_at)[0];
        return hit ? hit.payload : null;
      }
      if (/SELECT payload FROM comparison_cache WHERE slot=\? AND attachment_key<>\? AND \(fingerprint=\? OR fingerprint LIKE \?\)/i.test(sql)) {
        const [slot, k, primary] = params;
        const hit = [...dbRows.values()]
          .filter((r) => r.slot === slot && r.attachment_key !== k && fpMatchesPrimary(r.fingerprint, primary))
          .sort((a, b) => b.updated_at - a.updated_at)[0];
        return hit ? hit.payload : null;
      }
      if (/SELECT 1 FROM comparison_cache WHERE attachment_key=\? AND fingerprint=\? AND slot=\?/i.test(sql)) {
        const r = dbRows.get(`${params[0]}\0${params[2]}`);
        return r && r.fingerprint === params[1] ? 1 : null;
      }
      if (/SELECT 1 FROM comparison_cache WHERE attachment_key=\? AND slot=\? AND \(fingerprint=\? OR fingerprint LIKE \?\)/i.test(sql)) {
        const [k, slot, primary] = params;
        const hit = [...dbRows.values()].find((r) => r.attachment_key === k && r.slot === slot && fpMatchesPrimary(r.fingerprint, primary));
        return hit ? 1 : null;
      }
      if (/SELECT 1 FROM comparison_cache WHERE attachment_key=\? AND slot=\?/i.test(sql)) {
        return dbRows.has(`${params[0]}\0${params[1]}`) ? 1 : null;
      }
      if (/SELECT COUNT\(\*\) FROM comparison_cache WHERE attachment_key=\?/i.test(sql)) {
        return [...dbRows.values()].filter((r) => r.attachment_key === params[0]).length;
      }
      if (/SELECT COUNT\(\*\) FROM comparison_cache WHERE slot LIKE \? OR slot LIKE \? OR slot LIKE \?/i.test(sql)) {
        return [...dbRows.values()].filter((r) => r.slot.startsWith("page:") || r.slot.startsWith("backup:") || r.slot.startsWith("terms:")).length;
      }
      if (/SELECT COUNT\(\*\) FROM comparison_cache\s*$/i.test(sql)) {
        return dbRows.size;
      }
      return null;
    },
    async executeTransaction(fn) { return await fn(); },
  };

  const DeepRead = {
    version: "1.16.0",
    bilingual: (zh) => zh,
    log() {},
    PARSE_LANGUAGES: { zh: true, en: true },
    RangeParser: { layoutKey: () => "paddleocr:" + prefs.api.get("deepread.parser.paddleModel") },
    ParallelExport: { digest: async (s) => "sig_" + s.length },
    ParallelInk: { project: (r) => r, orientation: () => 0, materialize: (d, f) => f },
    ParallelPage: {},
  };

  const sandbox = {
    DeepRead,
    Zotero: {
      Prefs: prefs.api,
      DeepRead,
      debug() {},
      Items: {
        async getByLibraryAndKeyAsync(libID, key) {
          return existingItems.has(`${libID}_${key}`) ? { id: 1, deleted: false } : null;
        },
      },
    },
    console,
    setTimeout,
    clearTimeout,
    URL,
    AbortController,
    TextDecoder,
    crypto: globalThis.crypto,
  };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(ROOT, "addon/content/scripts/util.js"), "utf8"), sandbox);
  vm.runInContext(fs.readFileSync(path.join(ROOT, "addon/content/scripts/prefs.js"), "utf8"), sandbox);
  vm.runInContext(fs.readFileSync(path.join(ROOT, "addon/content/scripts/services/translationPrompts.js"), "utf8"), sandbox);
  vm.runInContext(fs.readFileSync(path.join(ROOT, "addon/content/scripts/services/store.js"), "utf8"), sandbox);
  vm.runInContext(fs.readFileSync(path.join(ROOT, "addon/content/scripts/services/llm.js"), "utf8"), sandbox);
  DeepRead.Store.db = mockDB;

  // Stub modelCatalog to return 3 models with contexts
  DeepRead.LLM.modelCatalog = async () => [
    { id: "vendor/gpt-5.4", context: 200000 },
    { id: "vendor/claude-4.5", context: 128000 },
    { id: "vendor/mini-8k", context: 8192 },
  ];

  // 1. Test preferences pane interactions
  const prefDoc = makeDoc();
  const { root, blank, picker } = buildPrefDOM(prefDoc);
  const winListeners = new Map();
  const prefWin = {
    confirm: () => true,
    addEventListener(t, fn) {
      if (!winListeners.has(t)) winListeners.set(t, []);
      winListeners.get(t).push(fn);
    },
    removeEventListener(t, fn) {
      if (!winListeners.has(t)) return;
      winListeners.set(t, winListeners.get(t).filter((h) => h !== fn));
    },
  };
  const prefSandbox = {
    ...sandbox,
    document: prefDoc,
    window: prefWin,
  };
  vm.createContext(prefSandbox);
  vm.runInContext(fs.readFileSync(path.join(ROOT, "addon/content/preferences.js"), "utf8"), prefSandbox);
  // Trigger pane load
  root.dispatchEvent({ type: "load", bubbles: false });

  // Initially picker is closed and settings show initial model using XUL <menulist> (never <html:select>)
  assert.equal(picker.hidden, true, "picker starts collapsed");
  const initialRows = prefDoc.getElementById("deepread-pref-model-settings").querySelectorAll(".deepread-model-row");
  assert.equal(initialRows.length, 1, "initial model row rendered");
  assert.equal(initialRows[0].querySelectorAll("select").length, 0, "must not use broken <html:select> in XUL prefs");
  assert.equal(initialRows[0].querySelectorAll("menulist").length, 2, "must use XUL <menulist> for context & reasoning");

  // Fetch models -> picker opens automatically
  prefDoc.getElementById("deepread-pref-model-fetch").dispatchEvent({ type: "command" });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(picker.hidden, false, "fetching models opens picker");
  assert.equal(prefDoc.getElementById("deepread-pref-model-toggle").hidden, false, "toggle button appears after fetch");

  // Multi-select two fetched models (placeholder deepseek-chat replaced on first real pick)
  const listEl = prefDoc.getElementById("deepread-pref-model-list");
  const chip1 = listEl.children.find((c) => c.value === "vendor/gpt-5.4");
  chip1.dispatchEvent({ type: "click" });
  const chip2 = listEl.children.find((c) => c.value === "vendor/claude-4.5");
  chip2.dispatchEvent({ type: "click" });
  assert.deepEqual([...DeepRead.prefs.enabledModels()], ["vendor/gpt-5.4", "vendor/claude-4.5"]);
  assert.equal(picker.hidden, false, "multi-select keeps picker open");

  // Filter with no match shows empty message instead of hiding box
  const filter = prefDoc.getElementById("deepread-pref-model-filter");
  filter.value = "nonexistent-xyz";
  filter.dispatchEvent({ type: "input" });
  assert.equal(listEl.querySelectorAll(".deepread-model-empty").length, 1, "empty filter state shown");

  // Pressing Escape while filter has text clears filter without closing picker
  filter.focus();
  const esc1 = filter.dispatchEvent({ type: "keydown", key: "Escape" });
  assert.equal(esc1.defaultPrevented, true);
  assert.equal(filter.value, "", "first Escape clears filter");
  assert.equal(picker.hidden, false, "first Escape keeps picker open");

  // Second Escape closes picker
  const esc2 = filter.dispatchEvent({ type: "keydown", key: "Escape" });
  assert.equal(esc2.defaultPrevented, true);
  assert.equal(picker.hidden, true, "second Escape collapses picker");

  // Toggle button re-opens picker, then clicking blank space collapses it
  prefDoc.getElementById("deepread-pref-model-toggle").dispatchEvent({ type: "command" });
  assert.equal(picker.hidden, false, "toggle button reopens picker");
  blank.dispatchEvent({ type: "mousedown" });
  assert.equal(picker.hidden, true, "clicking blank space collapses picker");

  // Manual model input: typing + Enter adds and activates model immediately
  const modelInput = prefDoc.getElementById("deepread-pref-llm-model");
  modelInput.focus();
  modelInput.value = "  custom/my-model  ";
  modelInput.dispatchEvent({ type: "keydown", key: "Enter" });
  assert.equal(DeepRead.prefs.llmConfig().model, "custom/my-model", "Enter commits trimmed manual model");
  assert.ok(DeepRead.prefs.enabledModels().includes("custom/my-model"));

  // Typing another manual model and clicking blank space blurs input and commits it!
  modelInput.focus();
  modelInput.value = "custom/blur-model";
  blank.dispatchEvent({ type: "mousedown" });
  assert.equal(prefDoc.activeElement, null, "clicking blank space blurs active text input");
  assert.equal(DeepRead.prefs.llmConfig().model, "custom/blur-model", "blur from blank click commits typed model");

  // Clicking blank area of a settings row sets that model as default
  const settingsBox = prefDoc.getElementById("deepread-pref-model-settings");
  const gptRow = settingsBox.querySelectorAll(".deepread-model-row").find((r) => r.dataset.model === "vendor/gpt-5.4");
  assert.ok(gptRow);
  gptRow.dispatchEvent({ type: "click" });
  assert.equal(DeepRead.prefs.llmConfig().model, "vendor/gpt-5.4", "clicking row sets default model");
  assert.equal(modelInput.value, "vendor/gpt-5.4", "model input syncs with default model");

  // Changing Context and Reasoning via XUL <menulist> saves without destroying settings rows
  const activeGptRow = settingsBox.querySelectorAll(".deepread-model-row").find((r) => r.dataset.model === "vendor/gpt-5.4");
  const [ctxMenu, effortMenu] = activeGptRow.querySelectorAll("menulist");
  ctxMenu.value = "400000";
  ctxMenu.dispatchEvent({ type: "command" });
  effortMenu.value = "high";
  effortMenu.dispatchEvent({ type: "command" });
  assert.equal(DeepRead.prefs.llmConfig().contextWindow, 400000);
  assert.equal(DeepRead.prefs.llmConfig().reasoningEffort, "high");
  // Same row node still connected (in-place update, no DOM rebuild!)
  assert.equal(settingsBox.contains(activeGptRow), true, "changing option does not destroy settings row");

  // Clicking × remove button removes model cleanly
  const removeBtn = settingsBox.querySelectorAll(".deepread-model-row")
    .find((r) => r.dataset.model === "custom/blur-model")
    .querySelector(".deepread-model-remove");
  removeBtn.dispatchEvent({ type: "click" });
  assert.equal(DeepRead.prefs.enabledModels().includes("custom/blur-model"), false, "remove button removes model");

  // 2. Test two-way real-time linkage with ParallelReader!
  vm.runInContext(fs.readFileSync(path.join(ROOT, "addon/content/scripts/reader/parallelReader.js"), "utf8"), sandbox);
  const readerDoc = makeDoc();
  const reader = new DeepRead.ParallelReader({ userState: {}, _emit() {} });
  reader.doc = readerDoc;
  reader.root = readerDoc.createElementNS("http://www.w3.org/1999/xhtml", "section");
  reader.status = readerDoc.createElementNS("http://www.w3.org/1999/xhtml", "span");
  reader.modelPick = readerDoc.createElementNS("http://www.w3.org/1999/xhtml", "select");
  reader.effortPick = readerDoc.createElementNS("http://www.w3.org/1999/xhtml", "select");
  reader.cacheMode = false;
  await reader.readSignature();
  reader.fillModelPicks();
  assert.equal(reader.modelPick.value, "vendor/gpt-5.4");
  assert.equal(reader.effortPick.value, "high");
  assert.equal(reader.modelPick.hidden, false);

  // Switch model & effort from reader -> Preferences window syncs live via observer (NO focus event needed!)
  await reader.useModel("vendor/claude-4.5");
  await reader.useModel("vendor/claude-4.5", { effort: "medium" });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(prefDoc.getElementById("deepread-pref-llm-model").value, "vendor/claude-4.5", "prefs input synced live from reader");
  const claudeRow = settingsBox.querySelectorAll(".deepread-model-row").find((r) => r.dataset.model === "vendor/claude-4.5");
  assert.equal(claudeRow.classList.contains("is-active"), true, "prefs active row synced live from reader");
  const [, claudeEffortMenu] = claudeRow.querySelectorAll("menulist");
  assert.equal(claudeEffortMenu.value, "medium", "prefs reasoning menulist synced live from reader");

  // Switch effort back in Preferences -> Reader syncs live via syncExternalPrefs()
  let reloaded = false;
  reader.native = { ready: true, active: 0, clearPages() { reloaded = true; }, schedule() {} };
  reader.showPage = async () => {};
  reader.page = { index: 0, units: [], layoutKey: "paddleocr:PaddleOCR-VL-1.8", language: "zh" };
  reader.updateStatus = () => {};
  // Register observer just like ParallelReader.open()
  const obsId = prefs.api.registerObserver("deepread.cache.separateModels", () => reader.schedulePrefSync());
  prefs.api.set("deepread.cache.separateModels", true);
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(reader.cacheMode, true, "reader synced cacheMode live");
  assert.equal(reloaded, true, "reader reloaded pages when cacheMode changed");
  prefs.api.unregisterObserver(obsId);

  // 3. Test dialog backdrop blank-space click helper
  const dialog = readerDoc.createElementNS("http://www.w3.org/1999/xhtml", "dialog");
  dialog.rect = { left: 100, top: 100, right: 400, bottom: 300, width: 300, height: 200 };
  let closedCount = 0;
  DeepRead.util.wireDialogBackdrop(dialog, () => { closedCount++; });
  // Inside click -> does not close
  dialog.dispatchEvent({ type: "pointerdown", clientX: 200, clientY: 200 });
  dialog.dispatchEvent({ type: "click", clientX: 200, clientY: 200 });
  assert.equal(closedCount, 0, "inside click must not close dialog");
  // Drag from inside to outside backdrop -> does not close
  dialog.dispatchEvent({ type: "pointerdown", clientX: 200, clientY: 200 });
  dialog.dispatchEvent({ type: "click", clientX: 20, clientY: 20 });
  assert.equal(closedCount, 0, "drag from inside to outside must not close dialog");
  // Keyboard click (0, 0) -> does not close
  dialog.dispatchEvent({ type: "click", clientX: 0, clientY: 0 });
  assert.equal(closedCount, 0, "keyboard click must not close dialog");
  // Blank backdrop click -> closes!
  dialog.dispatchEvent({ type: "pointerdown", clientX: 20, clientY: 20 });
  dialog.dispatchEvent({ type: "click", clientX: 20, clientY: 20 });
  assert.equal(closedCount, 1, "clicking blank backdrop closes dialog");

  // 4. Test secret show/hide toggle (including Fluent data-l10n-id), numeric clamping & friendly error formatting
  const apiKeyInput = prefDoc.getElementById("deepread-pref-llm-apikey");
  const apiKeyToggle = prefDoc.getElementById("deepread-pref-apikey-toggle");
  assert.equal(apiKeyInput.type, "password");
  apiKeyToggle.dispatchEvent({ type: "command" });
  assert.equal(apiKeyInput.type, "text", "secret toggle reveals API key");
  assert.equal(apiKeyToggle.getAttribute("data-l10n-id"), "deepread-pref-hide", "Fluent l10n id updates to hide");
  apiKeyToggle.dispatchEvent({ type: "command" });
  assert.equal(apiKeyInput.type, "password", "second toggle hides API key");
  assert.equal(apiKeyToggle.getAttribute("data-l10n-id"), "deepread-pref-show", "Fluent l10n id restores to show");
  // Concurrency clamping & temperature validation echo back to input on change
  const concInput = prefDoc.getElementById("deepread-pref-llm-concurrency");
  concInput.value = "999";
  concInput.dispatchEvent({ type: "change" });
  assert.equal(concInput.value, "64", "concurrency clamps and echoes back to input");
  const tempInput = prefDoc.getElementById("deepread-pref-llm-temperature");
  tempInput.value = "not-a-number";
  tempInput.dispatchEvent({ type: "change" });
  assert.equal(tempInput.value, "0.6", "invalid temperature resets cleanly on commit");
  const headersInput = prefDoc.getElementById("deepread-pref-llm-extraheaders");
  headersInput.value = "{bad json";
  headersInput.dispatchEvent({ type: "change" });
  assert.match(prefDoc.getElementById("deepread-pref-llm-status").className, /error/, "invalid extraHeaders shows error");
  headersInput.value = "{\"X-Test\":\"1\"}";
  headersInput.dispatchEvent({ type: "change" });
  assert.equal(prefDoc.getElementById("deepread-pref-llm-status").value, "", "valid extraHeaders clears previous error");
  const baseInput = prefDoc.getElementById("deepread-pref-llm-baseurl");
  baseInput.value = "https://other.example/v1";
  baseInput.dispatchEvent({type:"input"});
  assert.equal(prefs.api.get("deepread.llm.apiKey"), "", "changing endpoint clears old credentials");
  assert.equal(prefs.api.get("deepread.llm.extraHeaders"), "", "changing endpoint clears old headers");
  assert.equal(DeepRead.prefs.llmConfig().baseURL, "https://other.example/v1");
  assert.equal(prefDoc.getElementById("deepread-pref-prompt-reset").disabled, true, "prompt reset disabled when unmodified");
  reader.setStatus("错误测试", "error");
  assert.equal(reader.status.dataset.tone, "error", "reader error tone set");
  reader.setStatus("正常", "");
  assert.equal(reader.status.dataset.tone, undefined, "reader tone clears on normal status");
  assert.match(DeepRead.util.formatError({ status: 401, message: "LLM HTTP 401" }), /401/);
  assert.match(DeepRead.util.formatError({ status: 429, message: "LLM HTTP 429" }), /429/);
  assert.match(DeepRead.util.formatError({ name: "TimeoutError", message: "LLM request timeout" }), /超时/);

  // 5. Test cross-attachment fingerprint cache sharing, backup tracking, stats, prune, clear, export/import
  await DeepRead.Store.saveComparisonData("1_ALIVE1", "fp-same", "parse:paddleocr:PaddleOCR-VL-1.8", { version: 3, items: [{ text: "A" }] });
  await DeepRead.Store.saveComparisonData("1_ALIVE1", "fp-same", "page:0:zh", [{ identity: "u1", text: "译文一" }]);
  await DeepRead.Store.saveComparisonData("1_DEAD99", "fp-dead", "page:0:zh", [{ identity: "u2", text: "孤儿译文" }]);
  // Different attachment with same PDF fingerprint reuses cached translation!
  const sharedHit = await DeepRead.Store.comparisonData("1_NEWCOPY", "fp-same", "page:0:zh");
  assert.equal(sharedHit?.[0]?.text, "译文一", "duplicate PDF reuses translation by fingerprint");
  prefs.api.set("deepread.cache.shareByFingerprint", false);
  assert.equal(await DeepRead.Store.comparisonData("1_NEWCOPY", "fp-same", "page:0:zh"), null, "disabling share stops cross-attachment reuse");
  prefs.api.set("deepread.cache.shareByFingerprint", true);

  // Retranslate backup tracking & hasComparisonBackup
  assert.equal(await DeepRead.Store.hasComparisonBackup("1_ALIVE1", "fp-same", "page:0:zh"), false);
  const restartState = await DeepRead.Store.restartComparisonTranslations("1_ALIVE1", "fp-same", "zh", [0], "", true);
  assert.deepEqual([...restartState.backedUp], [0], "restart returns backedUp page indices");
  assert.equal(await DeepRead.Store.hasComparisonBackup("1_ALIVE1", "fp-same", "page:0:zh"), true);
  const restored = await DeepRead.Store.restoreComparisonBackup("1_ALIVE1", "fp-same", "page:0:zh");
  assert.equal(restored.translations[0].text, "译文一");
  assert.equal(await DeepRead.Store.hasComparisonBackup("1_ALIVE1", "fp-same", "page:0:zh"), false);

  const firstRun = await DeepRead.Store.restartComparisonTranslations("1_ALIVE1", "fp-same", "zh", [0], "", true);
  const secondRun = await DeepRead.Store.restartComparisonTranslations("1_ALIVE1", "fp-same", "zh", [0], "", false);
  assert.equal(await DeepRead.Store.restoreComparisonBackup("1_ALIVE1", "fp-same", "page:0:zh", firstRun.generation), null,
    "a stale rollback cannot overwrite a newer restart");
  const guarded = await DeepRead.Store.restoreComparisonBackup("1_ALIVE1", "fp-same", "page:0:zh", secondRun.generation);
  assert.equal(guarded.translations[0].text, "译文一");
  await DeepRead.Store.savePaperTerms("1_ALIVE1", "terms-old", "zh", [{ source: "a", target: "旧" }]);
  const newTerms = await DeepRead.Store.savePaperTerms("1_ALIVE1", "terms-new", "zh", [{ source: "a", target: "新" }]);
  assert.equal(newTerms[0].target, "新", "a changed PDF fingerprint can replace stale local terms");
  const sameTerms = await DeepRead.Store.savePaperTerms("1_ALIVE1", "terms-new", "zh", [{ source: "a", target: "覆盖" }]);
  assert.equal(sameTerms[0].target, "新", "concurrent terms cannot overwrite the same document");
  await DeepRead.Store.saveComparisonData("1_ALIVE1", "terms-new", "terms:v1:zh", null);
  // Stats, orphan prune, export, clear translations keeping OCR, import
  const stats1 = await DeepRead.Store.cacheStats();
  assert.equal(stats1.papers, 2);
  assert.equal(stats1.translatedPages, 2);
  assert.equal(stats1.parseEntries, 1);
  const pruned = await DeepRead.Store.pruneOrphanCache();
  assert.equal(pruned.removedPapers, 1, "deleted attachment pruned");
  const exported = await DeepRead.Store.exportCacheSnapshot();
  assert.equal(exported.format, "hand-fleet-read-cache-v2");
  assert.equal(exported.rows.length, 2);
  await DeepRead.Store.clearCache({ keepParse: true });
  const afterClearTrans = await DeepRead.Store.cacheStats();
  assert.equal(afterClearTrans.translatedPages, 0, "translations cleared");
  assert.equal(afterClearTrans.parseEntries, 1, "OCR parse cache preserved");
  const imported = await DeepRead.Store.importCacheSnapshot(exported);
  assert.equal(imported.importedRows, 1, "missing translation row imported back");
  assert.equal(imported.skippedRows, 1, "existing parse row skipped");

  // 6. Test PDF primary-ID fallback (modID changed after annotation), freshest-row ordering, corrupt JSON guard, and range-parse cleanup
  await DeepRead.Store.saveComparisonData("1_ALIVE1", "orig12345678/modA", "page:2:zh", [{ identity: "p2", text: "旧版本" }]);
  await DeepRead.Store.saveComparisonData("1_COPY2", "orig12345678/modA", "page:2:zh", [{ identity: "p2", text: "最新共享版" }]);
  // Same attachment after PDF annotation updated modID still finds its own cache!
  const annotatedHit = await DeepRead.Store.comparisonData("1_ALIVE1", "orig12345678/modB", "page:2:zh");
  assert.equal(annotatedHit?.[0]?.text, "旧版本", "annotating PDF (modID change) retains same-attachment cache via primary fingerprint");
  // New attachment prefers freshest shared copy (updated_at DESC)
  const freshestShared = await DeepRead.Store.comparisonData("1_COPY3", "orig12345678/modC", "page:2:zh");
  assert.equal(freshestShared?.[0]?.text, "最新共享版", "cross-attachment share selects freshest updated row");
  // Corrupt JSON in cache degrades gracefully to null instead of crashing page load
  dbRows.set("1_ALIVE1\0page:9:zh", { attachment_key: "1_ALIVE1", fingerprint: "orig12345678/modA", slot: "page:9:zh", payload: "{broken-json", updated_at: ++clockSeq });
  assert.equal(await DeepRead.Store.comparisonData("1_ALIVE1", "orig12345678/modA", "page:9:zh"), null, "corrupt JSON safely returns null");
  // Saving null deletes slot, and deleteRangeParses removes redundant per-page OCR entries
  await DeepRead.Store.saveComparisonData("1_ALIVE1", "orig12345678/modA", "range-parse:paddleocr:v1:0", { items: [] });
  await DeepRead.Store.deleteRangeParses("1_ALIVE1", "orig12345678/modA", "paddleocr:v1");
  assert.equal(await DeepRead.Store.comparisonData("1_ALIVE1", "orig12345678/modA", "range-parse:paddleocr:v1:0", { shared: false }), null, "deleteRangeParses removes redundant range-parse slots");
  await DeepRead.Store.saveComparisonData("1_ALIVE1", "orig12345678/modA", "page:2:zh", null);
  assert.equal(await DeepRead.Store.comparisonData("1_ALIVE1", "orig12345678/modA", "page:2:zh", { shared: false }), null, "saving null deletes slot cleanly");

  // Unload cleans up observers
  (winListeners.get("unload") || []).forEach((fn) => fn());
  assert.equal(prefs.observerCount(), 0, "all preference observers cleaned up on unload");

  console.log("PASS uiInteraction: preferences picker, blank-space blur/collapse, XUL menulist, two-way live sync, secret toggle, cache sharing/management, and dialog backdrop passed");
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
