/*
 * The AI outline inside Zotero's own outline sidebar.
 *
 * The entries are handed to Zotero's reader, which draws, searches, folds and follows them like bookmarks
 * stored in the PDF. Only a small bar above the list is ours. The PDF file itself is not changed.
 *
 * License: AGPL-3.0-or-later
 */
/* global DeepRead, Zotero, Components */

(function () {
  const NS = "http://www.w3.org/1999/xhtml";
  const tr = (zh, en) => DeepRead.bilingual(zh, en);
  const waived = (value) => (value ? Components.utils.waiveXrays(value) : value);
  const CSS = `
.deepread-outline-bar { position: sticky; top: 0; z-index: 2; display: flex; flex-wrap: wrap; align-items: center; gap: 6px; padding: 6px 8px;
  background: var(--material-sidepane, var(--dr-surface)); border-bottom: 1px solid var(--dr-border); color: var(--dr-muted); font: 12px/1.4 var(--dr-font); }
.deepread-outline-bar[hidden] { display: none; }
.deepread-outline-bar button, .deepread-outline-bar select { box-sizing: border-box; height: 24px; margin: 0; padding: 0 8px; border: 1px solid var(--dr-border); border-radius: var(--dr-control-radius);
  background: var(--dr-surface); color: var(--dr-text); font: inherit; }
.deepread-outline-bar select { flex: 1 1 90px; min-width: 0; padding: 0 4px; }
.deepread-outline-bar button:hover { background: var(--dr-surface-soft); }
.deepread-outline-bar button.dr-primary { flex: 1 1 auto; text-align: center; justify-content: center; border-color: transparent; background: var(--dr-accent-soft); color: var(--dr-accent); }
.deepread-outline-bar :is(button, select):focus-visible { outline: 2px solid var(--dr-accent); outline-offset: 1px; }
.deepread-outline-bar .dr-outline-text { flex: 1 1 100px; min-width: 0; overflow-wrap: anywhere; }
.deepread-outline-bar .dr-outline-error { flex-basis: 100%; color: var(--dr-danger); }
/* Jasminum's own panel: its list gives up the height our bar takes. */
.deepread-outline-guest:not(.hidden) { display: flex; flex-direction: column; }
.deepread-outline-guest > :not(#j-outline-viewer) { flex: none; }
.deepread-outline-guest > #j-outline-viewer { flex: 1 1 0; width: 100%; height: auto; min-height: 0; }
`;
  const element = (doc, tag, props = {}, ...children) => {
    const node = doc.createElementNS(NS, tag);
    for (const [name, value] of Object.entries(props)) {
      if (name.startsWith("on")) node.addEventListener(name.slice(2), value);
      else node.setAttribute(name, value);
    }
    node.append(...children);
    return node;
  };
  const aborted = () => Object.assign(new Error("Aborted"), { name: "AbortError" });

  class OutlineView {
    constructor(session, doc) {
      this.session = session;
      this.doc = doc;
      const win = doc.defaultView;
      this.saved = undefined; // undefined: not read yet, null: none
      this.mark = 0; // number of the newest tree
      this.native = null; // Zotero's own list, kept to put it back
      this.observer = new win.MutationObserver(() => this.schedule());
      this.observer.observe(doc.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });
      this.prefObserver = Zotero.Prefs.registerObserver("deepread.cache.revision", () => this.schedule());
      this.schedule();
    }

    get internal() { return waived(this.session.reader._internalReader); }

    schedule() {
      if (this.timer || this.detached) return;
      this.timer = setTimeout(() => {
        this.timer = 0;
        try { this.refresh(); } catch (error) { DeepRead.log("Outline sidebar", String(error)); }
      }, 60);
    }

    refresh() {
      if (this.detached) return;
      const list = this.doc.getElementById("outlineView"), wrapper = list?.parentNode;
      const shown = !!wrapper && !wrapper.classList.contains("hidden");
      // The Jasminum plugin has an outline panel of its own and by default hides the tab of Zotero's.
      const guest = this.doc.getElementById("j-outline-viewer")?.parentNode;
      const guestShown = !!guest && !guest.classList.contains("hidden");
      this.revealTab(shown);
      if (!shown && !guestShown) return;
      this.install();
      if (shown && (!this.bar?.isConnected || this.bar.nextSibling !== list)) {
        wrapper.querySelectorAll(".deepread-outline-bar").forEach((node) => node.remove());
        this.bar = this.newBar();
        wrapper.insertBefore(this.bar, list);
        this.drawn = "";
      }
      if (guestShown && this.guestBar?.parentNode !== guest) {
        guest.querySelectorAll(".deepread-outline-bar").forEach((node) => node.remove());
        this.guestBar = this.newBar();
        this.guestBar.hidden = true;
        guest.classList.add("deepread-outline-guest");
        guest.prepend(this.guestBar);
        this.guestDrawn = "";
      }
      const language = DeepRead.prefs.language();
      // "cache.revision" moves when a sync brought something from another computer.
      if (this.saved === undefined || this.language !== language || (this.saved === null && this.revision !== DeepRead.prefs.get("cache.revision"))) this.load(language);
      if (shown) this.apply();
      this.draw();
    }

    install() {
      DeepRead.UI?.install(this.doc);
      if (this.doc.getElementById("deepread-outline-css")) return;
      const style = this.doc.createElementNS(NS, "style");
      style.id = "deepread-outline-css";
      style.textContent = CSS;
      this.doc.head.append(style);
    }

    newBar() {
      const bar = element(this.doc, "div", { class: "deepread-outline-bar" });
      // Zotero's sidebar handles arrow keys and typing itself; the bar's own controls keep theirs.
      for (const type of ["keydown", "pointerdown", "mousedown"]) bar.addEventListener(type, (event) => event.stopPropagation());
      return bar;
    }

    /** Zotero's outline tab, hidden by Jasminum, comes back while it is open or has an AI outline to show. */
    revealTab(shown) {
      const tab = this.doc.getElementById("viewOutline"), model = this.doc.getElementById("viewThumbnail") || this.doc.getElementById("viewAnnotations");
      if (!tab || !model) return;
      const wanted = shown || !!this.saved || !!this.controller, { defaultView: win } = this.doc;
      if (this.revealed !== tab) {
        if (wanted && win.getComputedStyle(tab).display === "none") {
          tab.style.display = win.getComputedStyle(model).display;
          this.revealed = tab;
        }
      } else if (!wanted) this.hideTab();
    }

    hideTab() {
      this.revealed?.style.removeProperty("display");
      this.revealed = null;
    }

    /** From Jasminum's panel to Zotero's: the tab's own click tells both of them, also while it is hidden. */
    open() { this.doc.getElementById("viewOutline")?.click(); }

    async load(language) {
      if (this.loading === language) return;
      this.loading = language;
      this.revision = DeepRead.prefs.get("cache.revision");
      let saved = null;
      try {
        const { reader } = this.session;
        await reader._initPromise;
        const view = this.internal?._primaryView;
        await view.initializedPromise;
        await DeepRead.util.pdfReady(view, { stopped: () => this.detached });
        saved = await this.stored(language);
      } catch (error) { DeepRead.log("Saved outline unavailable", String(error)); }
      if (this.detached || this.loading !== language) return;
      this.loading = "";
      if (this.controller) return; // a new one is being made
      this.language = language;
      this.setSaved(saved);
    }

    async stored(language) {
      const saved = await DeepRead.Store.comparisonData(this.session.key, this.fingerprint, DeepRead.Outline.slot(language));
      return saved?.v === DeepRead.Outline.VERSION && saved.nodes?.length ? this.retitled(saved, language) : null;
    }

    /** Headings that are translated in the edition on the page read the same in the outline. */
    async retitled(saved, language) {
      let known = new Map();
      try {
        const { suffix, bases } = await DeepRead.Editions.shown(this.session, this.fingerprint, language);
        known = await this.knownTitles(this.fingerprint, language, [suffix, ...bases]);
      } catch (error) { DeepRead.log("Outline titles not refreshed", String(error)); }
      return { ...saved, nodes: saved.nodes.map((node) => ({ ...node, z: known.get(DeepRead.Outline.key(node.t)) || node.z })) };
    }

    /** Another edition was chosen. */
    follow() {
      if (this.saved && !this.controller && !this.detached) this.load(this.language);
    }

    setSaved(saved) {
      this.saved = saved;
      this.items = null;
      this.refresh();
    }

    get fingerprint() {
      const win = waived(this.internal?._primaryView?._iframeWindow);
      return Array.from(win?.PDFViewerApplication?.pdfDocument?.fingerprints || []).join("/");
    }

    get mode() {
      if (this.saved?.native && this.native?.length) return "native";
      const mode = DeepRead.prefs.get("outline.titles");
      return ["original", "both"].includes(mode) ? mode : "translated";
    }

    /** Give our list to Zotero, or give Zotero's own list back. */
    apply() {
      const internal = this.internal, state = internal?._state;
      // null: Zotero is still reading the PDF's bookmarks and would overwrite ours.
      if (!state?.outline || state.primaryReadingModeEnabled || state.secondaryReadingModeEnabled) return;
      const mark = state.outline[0]?.deepread || 0, ours = mark > 0;
      if (!ours) this.native = state.outline;
      const wanted = this.saved ? this.mode : "native";
      if (wanted === "native") {
        if (ours) this.show(this.native || Components.utils.cloneInto([], this.session.reader._iframeWindow));
        return;
      }
      // Zotero's list may write back the tree it drew a moment ago, so being ours is not enough.
      if (this.items && this.shown === wanted && mark === this.mark) return;
      if (!this.items || this.shown !== wanted) {
        const tree = DeepRead.Outline.tree(this.saved.nodes, { mode: wanted, mark: ++this.mark, place: (node) => [node.x, node.y] });
        this.items = Components.utils.cloneInto(tree, this.session.reader._iframeWindow);
        this.shown = wanted;
      }
      this.show(this.items);
    }

    show(outline) {
      const update = waived(Components.utils.cloneInto({}, this.session.reader._iframeWindow));
      update.outline = waived(outline);
      this.internal._updateState(update);
    }

    draw() {
      this.drawGuest();
      if (!this.bar) return;
      const own = !!this.native?.length;
      const key = JSON.stringify([this.saved === undefined, !!this.saved, !!this.controller, this.text || "", this.error || "", own, this.mode, !!this.notice]);
      if (key === this.drawn) return;
      this.drawn = key;
      const focused = this.bar.contains(this.doc.activeElement);
      const h = (...args) => element(this.doc, ...args);
      const start = () => { this.generate(); };
      const nodes = [];
      if (this.controller) {
        nodes.push(h("span", { class: "dr-outline-text", role: "status" }, this.text || ""),
          h("button", { type: "button", class: "dr-outline-stop", onclick: () => this.stop() }, tr("停止", "Stop")));
      } else if (this.saved) {
        const select = h("select", { "aria-label": tr("大纲显示方式", "Outline display"), onchange: () => this.choose(select.value) });
        for (const [value, label] of [["translated", tr("译文", "Translation")], ["original", tr("原文", "Original")], ["both", tr("译文 · 原文", "Both")],
          ...(own ? [["native", tr("原有大纲", "Zotero’s own list")]] : [])]) {
          const option = h("option", { value }, label);
          option.selected = value === this.mode;
          select.append(option);
        }
        nodes.push(select, h("button", { type: "button", class: "dr-outline-again", onclick: start,
          title: tr("用当前模型重新生成这份 PDF 的大纲", "Build the outline of this PDF again with the current model") }, tr("重新生成", "Regenerate")));
        if (this.notice) nodes.push(h("span", { class: "dr-outline-text", role: "status" }, this.notice));
      } else if (this.saved === null) {
        nodes.push(h("button", { type: "button", class: "dr-primary dr-outline-make", onclick: start,
          title: tr("由 AI 从正文标题和目录页整理出带译文的大纲，不修改 PDF 文件", "Let AI arrange the headings and contents page into a translated outline. The PDF file is not changed.") },
        this.error ? tr("重新生成 AI 大纲", "Try again") : tr("AI 生成大纲", "Generate outline with AI")));
      }
      if (this.error && !this.controller) nodes.push(h("span", { class: "dr-outline-text dr-outline-error", role: "alert" }, this.error));
      this.bar.hidden = !nodes.length;
      this.bar.replaceChildren(...nodes);
      if (focused) this.bar.querySelector("button, select")?.focus();
    }

    /** Jasminum's panel only gets the way to our outline. */
    drawGuest() {
      if (!this.guestBar) return;
      const label = this.controller ? tr("正在生成大纲，点此查看", "Building the outline, click to view") :
        this.saved ? tr("打开译文大纲", "Open the translated outline") :
        this.saved === null ? tr("AI 生成译文大纲", "Generate a translated outline") : "";
      if (label === this.guestDrawn) return;
      this.guestDrawn = label;
      this.guestBar.hidden = !label;
      this.guestBar.replaceChildren(...(label ? [element(this.doc, "button", { type: "button", class: "dr-primary dr-outline-open",
        title: tr("由 hand-fleet-read 生成，用的是它里面设置的模型", "Made by hand-fleet-read with the model set there"),
        onclick: () => {
          this.open();
          if (this.saved === null && !this.controller) this.generate();
        } }, label)] : []));
    }

    async choose(mode) {
      const native = mode === "native";
      if (!native) DeepRead.prefs.set("outline.titles", mode);
      if (!!this.saved.native !== native) {
        this.saved.native = native;
        this.save().catch((error) => DeepRead.log("Outline not saved", String(error)));
      }
      this.refresh();
    }

    save() {
      return DeepRead.Store.saveComparisonData(this.session.key, this.fingerprint, DeepRead.Outline.slot(this.language), this.saved);
    }

    stop() { this.controller?.abort(); }

    async generate() {
      if (this.controller) return;
      const controller = this.controller = new AbortController(), { signal } = controller;
      const status = (text) => { if (!signal.aborted) { this.text = text; this.draw(); } };
      this.error = this.notice = "";
      status(tr("正在准备…", "Preparing…"));
      // Stop answers at once, even while a page is still being read.
      const stopped = new Promise((_, reject) => signal.addEventListener("abort", () => reject(aborted()), { once: true }));
      stopped.catch(() => {});
      let saved = null;
      try { saved = await Promise.race([this.build(signal, status), stopped]); }
      catch (error) {
        if (!signal.aborted) {
          DeepRead.log("Outline failed", error?.stack || String(error));
          this.error = DeepRead.util.formatError(error);
        }
      }
      if (this.controller !== controller) return;
      this.controller = null;
      this.text = "";
      if (this.detached) return;
      if (saved) {
        this.language = saved.language;
        const missing = saved.nodes.filter((node) => node.untranslated).length;
        this.notice = missing ? tr(`${missing} 个标题没有译文，显示原文。`, `${missing} headings have no translation and are shown as printed.`) : "";
        this.setSaved({ ...saved, nodes: saved.nodes.map(({ untranslated, ...node }) => node) });
        await this.save().catch((error) => {
          DeepRead.log("Outline not saved", String(error));
          this.error = tr("大纲已生成，但没能保存到本机。", "The outline was made but could not be saved.");
        });
      }
      this.draw();
    }

    async build(signal, status) {
      if (!DeepRead.LLM.isConfigured()) throw Object.assign(new Error(DeepRead.t("error.noLLM")), { noRetry: true });
      const { session } = this, check = () => { if (signal.aborted) throw aborted(); };
      await session.init();
      const language = DeepRead.prefs.language(), fingerprint = this.fingerprint, pdf = session.pdfAdapter().pdfDocument, count = pdf.numPages;
      // Made on another computer already? Then it is not paid for twice.
      if (!this.saved && DeepRead.AutoSync?.enabled()) {
        status(tr("正在查看云端是否已有大纲…", "Looking for an outline in the cloud…"));
        await DeepRead.AutoSync.opened(await DeepRead.Papers.identify(session, fingerprint)).catch(() => {});
        check();
        const found = await this.stored(language);
        if (found) return { language, ...found };
      }
      const pages = await this.parsedPages(fingerprint);
      const { suffix, bases } = await DeepRead.Editions.shown(session, fingerprint, language), editions = [suffix, ...bases];
      check();
      const items = [...pages.values()].flat();
      const open = Array.from({ length: count }, (_, index) => index).filter((index) => !pages.has(index));
      // Pages without a saved layout are read from the PDF's own text, on this computer.
      let text = false;
      for (let start = 0; start < open.length; start += 30) {
        const chunk = [];
        for (const pageIndex of open.slice(start, start + 30)) {
          const { chars = [], viewBox } = await pdf.getPageData({ pageIndex });
          check();
          chunk.push({ pageIndex, chars, viewBox: Array.from(viewBox || [0, 0, 612, 792]) });
          if (chunk.length % 10 === 0) status(tr(`正在读取正文 ${start + chunk.length}/${open.length} 页…`, `Reading page ${start + chunk.length}/${open.length}…`));
        }
        text ||= chunk.some((page) => page.chars.length > 20);
        items.push(...DeepRead.TextLayerParser.buildContentList(chunk));
      }
      if (!pages.size && !text) throw Object.assign(new Error(tr("这份 PDF 是扫描件，没有可读取的文字。请先用“双栏对照”解析或翻译，再生成大纲。",
        "This PDF is a scan without text. Parse or translate it in the parallel view first.")), { noRetry: true });
      const { list, entries } = DeepRead.Outline.candidates(items, count);
      if (!list.length) throw Object.assign(new Error(tr("没有在这个 PDF 里找到章节标题。", "No section headings were found in this PDF.")), { noRetry: true });
      await this.measure(list, pdf, signal, status);
      const nodes = await DeepRead.Outline.generate({
        list, entries, language, signal, onStatus: status,
        known: await this.knownTitles(fingerprint, language, editions),
        terms: await this.terms(fingerprint, language, editions),
        request: (options) => DeepRead.LLM.complete(options),
        concurrency: Math.max(1, Number(DeepRead.prefs.get("llm.concurrency")) || 4)
      });
      check();
      const views = new Map();
      for (const page of new Set(nodes.map((node) => node.p))) views.set(page, (await pdf.getPage(page + 1)).view);
      check();
      return { v: DeepRead.Outline.VERSION, language, nodes: nodes.map((node) => {
        const view = views.get(node.p), at = (value, from, to) => Math.round((from + (to - from) * value / 1000) * 10) / 10;
        // A little air above the heading when Zotero scrolls to it.
        return { ...node, x: at(node.x, view[0], view[2]), y: at(Math.max(0, node.y - 12), view[3], view[1]) };
      }) };
    }

    /** Page index → parsed items, from everything already saved for this PDF. */
    async parsedPages(fingerprint) {
      const { key } = this.session, provider = DeepRead.RangeParser.layoutKey(), pages = new Map();
      const add = (items) => {
        const found = new Map();
        for (const item of Array.isArray(items) ? items : []) {
          if (!Number.isInteger(item?.page_idx) || pages.has(item.page_idx)) continue;
          if (!found.has(item.page_idx)) found.set(item.page_idx, []);
          found.get(item.page_idx).push(item);
        }
        for (const [index, list] of found) pages.set(index, list);
      };
      const whole = await DeepRead.Store.comparisonData(key, fingerprint, "parse:" + provider);
      add(Array.isArray(whole) ? whole : whole?.items);
      for (const [index, page] of await DeepRead.RangeParser.load(key, fingerprint, provider)) if (!pages.has(index)) pages.set(index, page.items);
      add(this.session.data?.contentList);
      return pages;
    }

    /** Font sizes only help where numbers and the printed contents do not already settle the levels. */
    async measure(list, pdf, signal, status) {
      const wanted = [...new Set(list.filter((c) => c.bbox && !c.number && !c.toc).map((c) => c.page))];
      const numbered = list.filter((c) => c.number.includes(".") || c.toc).length;
      const pages = numbered > list.length * 0.5 && wanted.length > 60 ? [] : wanted.slice(0, 400);
      for (const [i, pageIndex] of pages.entries()) {
        if (i % 10 === 0) status(tr(`正在比较标题字号 ${i}/${pages.length} 页…`, `Comparing headings ${i}/${pages.length}…`));
        const { chars = [], viewBox } = await pdf.getPageData({ pageIndex });
        if (signal.aborted) throw aborted();
        for (const c of list) {
          if (c.page !== pageIndex || !c.bbox) continue;
          const inside = DeepRead.ParallelPage.charactersIn(DeepRead.ParallelPage.fromPermille(c.bbox, viewBox), chars);
          if (inside.length < 2) continue;
          const sizes = inside.map((char) => char.fontSize || char.rect[3] - char.rect[1]).sort((a, b) => a - b);
          c.size = sizes[sizes.length >> 1];
          c.bold = inside.filter((char) => DeepRead.Typography.bold(char)).length > inside.length / 2;
        }
      }
    }

    /** `editions`: the one on the page first, then those shown where it has nothing. */
    async knownTitles(fingerprint, language, editions) {
      const known = new Map();
      try {
        const [id = ""] = await DeepRead.Papers.known(this.session, fingerprint);
        for (const suffix of editions) for (const { entry } of await DeepRead.Papers.translations(id, fingerprint, language, suffix)) {
          if (entry.text.length > 300) continue;
          let source = "";
          try { source = JSON.parse(entry.identity)[0]; } catch { continue; }
          if (typeof source !== "string" || source.length > 240) continue;
          const text = DeepRead.Outline.plainTranslation(entry), key = DeepRead.Outline.titleKey(source), before = known.get(key);
          if (key && text && (!before || (entry.manual && !before.manual))) known.set(key, { text, manual: !!entry.manual });
        }
      } catch (error) { DeepRead.log("Translated headings unavailable", String(error)); }
      return new Map([...known].map(([key, { text }]) => [key, text]));
    }

    async terms(fingerprint, language, editions) {
      const own = DeepRead.ParallelTerms.userTerms(language);
      for (const suffix of editions) {
        const paper = await DeepRead.Store.comparisonData(this.session.key, fingerprint, `terms:v1:${language}${suffix}`).catch(() => null);
        if (Array.isArray(paper)) return [...own, ...paper];
      }
      return own;
    }

    /** The plugin leaves this reader: put Zotero's own outline back. */
    detach() {
      if (this.detached) return;
      this.stop();
      this.detached = true;
      clearTimeout(this.timer);
      Zotero.Prefs.unregisterObserver(this.prefObserver);
      try {
        this.observer.disconnect();
        if (this.internal?._state?.outline?.[0]?.deepread) this.show(this.native || Components.utils.cloneInto([], this.session.reader._iframeWindow));
        this.bar?.remove();
        this.guestBar?.parentNode?.classList.remove("deepread-outline-guest");
        this.guestBar?.remove();
        this.hideTab();
        this.doc.getElementById("deepread-outline-css")?.remove();
      } catch { /* the tab is already gone */ }
    }
  }

  DeepRead.OutlineView = {
    attach(session, doc) {
      doc = Components.utils.unwaiveXrays(doc);
      if (session.outlineView?.doc === doc && !session.outlineView.detached) return session.outlineView.schedule();
      session.outlineView?.detach();
      session.outlineView = new OutlineView(session, doc);
    }
  };
})();
