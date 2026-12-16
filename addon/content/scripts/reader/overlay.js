/* PDF geometry and translation fragments. AGPL-3.0-or-later. */

(function () {
  const HTML_NS = "http://www.w3.org/1999/xhtml";
  function apply(t, x, y) {
    return [t[0] * x + t[2] * y + t[4], t[1] * x + t[3] * y + t[5]];
  }

  function unionRect(rects) {
    let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
    for (const r of rects) {
      x1 = Math.min(x1, r[0], r[2]);
      y1 = Math.min(y1, r[1], r[3]);
      x2 = Math.max(x2, r[0], r[2]);
      y2 = Math.max(y2, r[1], r[3]);
    }
    return Number.isFinite(x1) ? [x1, y1, x2, y2] : null;
  }

  /** One line/paragraph of LLM text (may hold **bold** and $math$) as an inline fragment for `doc`. */
  function inlineMarkdown(doc, text, options) {
    try {
      let frag = DeepRead.Markdown.render(doc, text, options);
      const only = frag.childNodes.length === 1 ? frag.firstChild : null;
      if (only?.localName === "p") {
        const inner = doc.createDocumentFragment();
        inner.append(...only.childNodes);
        frag = inner;
      }
      return frag;
    }
    catch (e) {
      const frag = doc.createDocumentFragment();
      frag.append(String(text || ""));
      return frag;
    }
  }

  function el(doc, tag, cls, text) {
    const node = doc.createElementNS(HTML_NS, tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  DeepRead.Overlay = class Overlay {
    constructor(session) {
      this.session = session;
      this._trContent = new WeakMap(); // paragraph → rendered translation (DocumentFragment)
      this._cleanup = [];
      this.attached = false;
    }

    /** @param view reader._internalReader._primaryView (content object, x-ray waived) */
    attach(view) {
      this.detach();
      const pdfWin = view._iframeWindow;
      const readerWin = this.session.reader._iframeWindow;
      if (!pdfWin || !readerWin) throw new Error("reader view not ready");
      this.view = view;
      this.pdfWin = pdfWin;
      this.pdfDoc = pdfWin.document;
      this.app = (pdfWin.wrappedJSObject || pdfWin).PDFViewerApplication;
      this.readerDoc = readerWin.document;
      DeepRead.UI?.install(this.pdfDoc);
      DeepRead.UI?.install(this.readerDoc);
      for (const doc of new Set([this.pdfDoc, this.readerDoc])) {
        DeepRead.PaperType.install(doc);
        this._cleanup.push(() => DeepRead.PaperType.remove(doc));
      }
      this._cleanup.push(() => DeepRead.UI?.uninstall(pdfWin.document));

      // Translations may contain inline math rendered with KaTeX.
      DeepRead.util.injectStylesheet(this.pdfDoc, "chrome://deepread/content/lib/katex/katex.min.css", "deepread-katex-css");
      DeepRead.util.injectStylesheet(this.readerDoc, "chrome://deepread/content/lib/katex/katex.min.css", "deepread-katex-css");
      this._cleanup.push(() => {
        this.pdfDoc.getElementById("deepread-katex-css")?.remove();
        this.readerDoc.getElementById("deepread-katex-css")?.remove();
      });
      this.attached = true;
    }

    detach() {
      for (const fn of this._cleanup.splice(0)) {
        try {
          fn();
        }
        catch (e) {}
      }
      this.attached = false;
    }
    _paragraphTranslation(paragraph) {
      const joined = this.session.continuationFor?.(paragraph);
      if (joined) return joined.translation;
      const structured = DeepRead.TranslationLayout?.markdown(paragraph.translationLayout);
      if (structured) return structured;
      const parts = (paragraph.points || []).map((p) => (p.translation || "").trim()).filter(Boolean);
      return parts.join(" ");
    }

    translationsFor(paragraphs) {
      return this.translationEntriesFor(paragraphs).map((p) => p.text);
    }

    translationEntriesFor(paragraphs) {
      const seen = new Set(), parts = [];
      for (const paragraph of paragraphs || []) {
        const joined = this.session.continuationFor?.(paragraph);
        if (joined && seen.has(joined.lead)) continue;
        if (joined) seen.add(joined.lead);
        const text = this._paragraphTranslation(paragraph);
        if (text) parts.push({ paragraph, text });
      }
      return parts;
    }

    /**
     * Line metrics of a paragraph in page-div CSS px, from its line rects (sentence pieces that
     * share a line are merged): font size, line pitch, first-line indent.
     */
    _lineMetrics(geom, paragraph) {
      const k = (geom.div.clientWidth || geom.w) / geom.w;
      const boxes = [];
      for (const r of paragraph.rects || []) {
        const [ax, ay] = apply(geom.t, r[0], r[1]);
        const [bx, by] = apply(geom.t, r[2], r[3]);
        const box = { x1: Math.min(ax, bx) * k, x2: Math.max(ax, bx) * k, y1: Math.min(ay, by) * k, y2: Math.max(ay, by) * k };
        if (box.y2 - box.y1 > 1 && box.x2 - box.x1 > 1) boxes.push(box);
      }
      boxes.sort((a, b) => a.y1 - b.y1 || a.x1 - b.x1);
      const lines = [];
      for (const box of boxes) {
        const cy = (box.y1 + box.y2) / 2;
        const line = lines.find((l) => cy > l.y1 && cy < l.y2);
        if (line) {
          line.x1 = Math.min(line.x1, box.x1);
          line.x2 = Math.max(line.x2, box.x2);
        }
        else lines.push({ ...box });
      }
      const median = (values, fallback) => {
        const v = values.filter((x) => Number.isFinite(x) && x > 0).sort((a, b) => a - b);
        return v.length ? v[Math.floor(v.length / 2)] : fallback;
      };
      const visual = ["image", "table", "chart", "figure"].includes(paragraph.paragraphType);
      // A fallback image rectangle is NOT a line of text. PDF user units scale with
      // the viewport transform as well as the rendered page-div width.
      const pdfScale = Math.hypot(geom.t[0], geom.t[1]) * k;
      const sourceSize = paragraph.typography?.fontSize;
      const fallback = (visual ? 9 : 10) * pdfScale;
      const plausible = lines.filter((l) => l.y2 - l.y1 <= 24 * pdfScale);
      const height = sourceSize > 0 ? sourceSize * pdfScale
        : median(plausible.map((l) => l.y2 - l.y1), fallback);
      lines.sort((a, b) => a.y1 - b.y1);
      const pitches = [];
      for (let i = 1; i < lines.length; i++) {
        const d = (lines[i].y1 + lines[i].y2) / 2 - (lines[i - 1].y1 + lines[i - 1].y2) / 2;
        if (d > height * 0.6 && d < height * 3) pitches.push(d);
      }
      // A Latin line box (ascent + descent) is ~0.9 em; CJK glyphs fill their em, so an em of
      // about the line-box height matches the original's visual size.
      const fontSize = visual ? Math.min(height, 12 * pdfScale) : height;
      const lineHeight = Math.max(fontSize * 1.15, Math.min(fontSize * 1.6, median(pitches, fontSize * 1.2)));
      const left = Math.min(...lines.map((l) => l.x1));
      const indent = lines.length > 1 && lines[0].x1 - left > fontSize * 0.8 ? lines[0].x1 - left : 0;
      return { fontSize, lineHeight, indent, lines: lines.length };
    }

    _translationContent(paragraph, text, language = this.session.data?.language || DeepRead.prefs.language()) {
      const layout = this.session.continuationFor?.(paragraph) ? null : paragraph.translationLayout;
      const cached = this._trContent.get(paragraph);
      let frag = cached?.text === text && cached?.layout === layout && cached?.language === language ? cached.frag : null;
      if (!frag) {
        if (DeepRead.TranslationLayout?.ready(layout)) {
          frag = this.pdfDoc.createDocumentFragment();
          for (const unit of layout.units) {
            const node = el(this.pdfDoc, "div", `dr-layout-unit${unit.kind === "list-item" ? " dr-layout-list" : " dr-layout-paragraph"}`);
            node.dataset.share = String(unit.share || 1 / layout.units.length);
            if (unit.kind === "list-item") {
              node.style.marginInlineStart = `${unit.insetEm || 0}em`;
              node.style.setProperty("--dr-hang", `${unit.hangingEm || 1.2}em`);
              node.append(el(this.pdfDoc, "span", "dr-list-marker", unit.marker));
              const body = el(this.pdfDoc, "div", "dr-list-body");
              body.append(inlineMarkdown(this.pdfDoc, unit.translation, { pdfEmphasis: true }));
              node.append(body);
            }
            else { node.style.textIndent = `${unit.indentEm || 0}em`; node.append(inlineMarkdown(this.pdfDoc, unit.translation, { pdfEmphasis: true })); }
            frag.append(node);
          }
        }
        else frag = inlineMarkdown(this.pdfDoc, text, { pdfEmphasis: true });
        // CommonMark rejects closing emphasis after CJK punctuation immediately
        // followed by CJK text (e.g. **图 1：**结果). Repair literal markers in
        // sanitized text nodes only; never reinterpret HTML or formula/code nodes.
        const walker = this.pdfDoc.createTreeWalker(frag, 4);
        const nodes = [];
        while (walker.nextNode()) nodes.push(walker.currentNode);
        for (const node of nodes) {
          if (node.parentElement?.closest("code, pre, .katex, math, strong, em")) continue;
          const value = node.nodeValue;
          const re = /(?<![\\*])(\*{1,3})([^*\n]+?)\1(?!\*)/g;
          const parts = this.pdfDoc.createDocumentFragment();
          let end = 0, match;
          while ((match = re.exec(value))) {
            parts.append(value.slice(end, match.index));
            const mark = el(this.pdfDoc, match[1].length === 1 ? "em" : "strong");
            if (match[1].length === 3) mark.append(el(this.pdfDoc, "em", "", match[2]));
            else mark.textContent = match[2];
            parts.append(mark);
            end = re.lastIndex;
          }
          if (end) { parts.append(value.slice(end)); node.replaceWith(parts); }
        }
        if (!paragraph.tokens?.length && /^zh(?:-|$)/i.test(language)) DeepRead.PaperType.spaceChinese(frag);
        this._trContent.set(paragraph, { text, layout, language, frag });
      }
      return frag.cloneNode(true);
    }
  };

  DeepRead.Overlay.unionRect = unionRect;
  DeepRead.Overlay.inlineMarkdown = inlineMarkdown;
})();
