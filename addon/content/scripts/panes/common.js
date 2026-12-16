/*
 * Sanitized markdown and math for translated text.
 *
 * License: AGPL-3.0-or-later
 */
/* global DeepRead, Zotero, Services, Cc, Ci */

(function () {

  /* ---------------- Markdown + math rendering ---------------- */

  DeepRead.Markdown = {
    _libs: null,

    libs() {
      if (!this._libs) {
        const scope = {};
        Services.scriptloader.loadSubScript(`${DeepRead.rootURI}content/lib/marked/marked.js`, scope);
        Services.scriptloader.loadSubScript(`${DeepRead.rootURI}content/lib/katex/katex.min.js`, scope);
        this._libs = {
          marked: scope.marked || globalThis.marked,
          katex: scope.katex || globalThis.katex,
        };
      }
      return this._libs;
    },

    _renderMath(tex, displayMode) {
      try {
        return this.libs().katex.renderToString(tex, { displayMode, throwOnError: false, output: "html" });
      }
      catch (e) {
        return null;
      }
    },

    toHTML(text, pdfEmphasis = false) {
      const { marked } = this.libs();
      const maths = [];
      const stash = (tex, display) => {
        const html = this._renderMath(tex.trim(), display);
        if (html === null) return display ? `$$${tex}$$` : `$${tex}$`;
        maths.push(html);
        return `@@DRMATH${maths.length - 1}@@`;
      };
      // Leave fenced/inline code untouched; extract math from the rest.
      const segments = String(text || "").split(/(```[\s\S]*?```|`[^`\n]*`)/g);
      const processed = segments.map((seg, i) => {
        if (i % 2 === 1) return seg;
        const prose = seg
          .replace(/\$\$([\s\S]+?)\$\$/g, (_, tex) => stash(tex, true))
          .replace(/\\\[([\s\S]+?)\\\]/g, (_, tex) => stash(tex, true))
          .replace(/\\\(([\s\S]+?)\\\)/g, (_, tex) => stash(tex, false))
          .replace(/(?<![\\$])\$(?![\s$])((?:\\\$|[^\n$])+?)(?<!\s)\$(?!\d)/g, (_, tex) => stash(tex, false));
        // The PDF translator returns explicit style runs. CommonMark can pair
        // different runs across Chinese words and punctuation, particularly
        // around the protected panel labels in “**⟦D1⟧**和**⟦D2⟧**”.
        if (!pdfEmphasis || !/\p{Script=Han}/u.test(seg)) return prose;
        return prose.replace(/(?<![\\*])(\*{1,3})(?!\*)([^*\n]+?)(?<!\\)\1(?!\*)/gu,
          (match, marker, body) => {
            // Models sometimes place a neighboring ASCII space inside a
            // delimiter. Leave ordinary spaced multiplication in plain text.
            if (!body.trim() || (/^\s/u.test(body) && /\s$/u.test(body))) return match;
            const tag = marker.length === 1 ? "em" : "strong";
            const inner = marker.length === 3 ? "<em>" + body + "</em>" : body;
            return "<" + tag + ">" + inner + "</" + tag + ">";
          });
      }).join("");
      let html = marked.parse(processed, { gfm: true, breaks: true });
      html = html.replace(/@@DRMATH(\d+)@@/g, (_, i) => maths[Number(i)] ?? "");
      return html;
    },

    /** Returns a sanitized DocumentFragment for `doc`. */
    render(doc, text, options) {
      let html;
      try {
        html = this.toHTML(text, options?.pdfEmphasis === true);
      }
      catch (e) {
        DeepRead.log("markdown render failed", String(e));
        const frag = doc.createDocumentFragment();
        frag.append(doc.createTextNode(String(text || "")));
        return frag;
      }
      // Sanitize (drops scripts, event handlers, forms), then parse in an inert HTML document and
      // import the nodes: the main window is XHTML, where HTML fragment parsing is not available.
      const flags = Ci.nsIParserUtils.SanitizerAllowStyle | Ci.nsIParserUtils.SanitizerDropForms;
      const parserUtils = Cc["@mozilla.org/parserutils;1"].getService(Ci.nsIParserUtils);
      const clean = parserUtils.sanitize(html, flags);
      const parsed = new doc.defaultView.DOMParser().parseFromString(clean, "text/html");
      // No remote images in privileged UI (tracking pixels, layout blow-ups): turn them into links.
      for (const img of [...parsed.body.querySelectorAll("img")]) {
        const src = img.getAttribute("src") || "";
        const alt = img.getAttribute("alt") || "image";
        if (/^https?:\/\//i.test(src)) {
          const a = parsed.createElement("a");
          a.setAttribute("href", src);
          a.textContent = `[${alt}]`;
          img.replaceWith(a);
        }
        else {
          img.remove();
        }
      }
      const frag = doc.createDocumentFragment();
      for (const node of [...parsed.body.childNodes]) {
        frag.append(doc.importNode(node, true));
      }
      return frag;
    },

    /** Turn "(p. 3)" / "p. 3" / "p. 3 ¶2" references into clickable links: onPage(page, paragraph?) (1-based). */
    linkPageRefs(container, onPage) {
      const doc = container.ownerDocument;
      const walker = doc.createTreeWalker(container, 4 /* SHOW_TEXT */);
      const nodes = [];
      while (walker.nextNode()) {
        const node = walker.currentNode;
        if (node.parentElement?.closest("a, code, pre, .katex")) continue;
        if (/\bp(?:p|age)?\.?\s*\d+/i.test(node.nodeValue)) nodes.push(node);
      }
      const re = /\b(p(?:p|age)?\.?\s*)(\d+)(?:\s*¶\s*(\d+))?/gi;
      for (const node of nodes) {
        const text = node.nodeValue;
        const frag = doc.createDocumentFragment();
        let last = 0;
        for (const match of text.matchAll(re)) {
          frag.append(text.slice(last, match.index));
          const link = DeepRead.util.h(doc, "a", { href: "#", class: "dr-page-ref" }, match[0]);
          const page = Number(match[2]);
          const paragraph = match[3] ? Number(match[3]) : undefined;
          link.addEventListener("click", (e) => {
            e.preventDefault();
            onPage(page, paragraph);
          });
          frag.append(link);
          last = match.index + match[0].length;
        }
        frag.append(text.slice(last));
        node.replaceWith(frag);
      }
    },

    wireLinks(container) {
      container.addEventListener("click", (event) => {
        const a = event.target.closest?.("a[href]");
        if (!a || a.classList.contains("dr-page-ref")) return;
        event.preventDefault();
        const href = a.getAttribute("href");
        if (/^https?:\/\//i.test(href)) Zotero.launchURL(href);
      });
    },
  };
})();
