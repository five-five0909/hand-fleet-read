/*
 * Single PDF toolbar entry. Load the document only on demand.
 *
 * License: AGPL-3.0-or-later
 */
/* global DeepRead, Zotero */

(function () {
  const HTML_NS = "http://www.w3.org/1999/xhtml";

  const CSS = `
.deepread-toolbar { display: flex; align-items: center; gap: 3px; }
.deepread-toolbar .toolbar-button { border-radius: var(--dr-control-radius, 6px); color: var(--dr-muted, #526075); }
.deepread-toolbar .toolbar-button:hover { background: var(--dr-surface-soft, #f4f6fa); color: var(--dr-text, #202939); }
.deepread-toolbar .toolbar-button:focus-visible { outline: 2px solid var(--dr-accent, #2459a9); outline-offset: 1px; }
.deepread-toolbar .dr-parallel-button { width:auto; padding:0 9px; font-size:12px; white-space:nowrap; }
.deepread-toolbar .dr-parallel-button[aria-pressed="true"] { color:var(--dr-accent,#2459a9); background:var(--dr-accent-soft,#eaf1fc); }
.deepread-toast { position: fixed; right: 16px; bottom: 16px; z-index: 2147483002; max-width: min(380px, calc(100vw - 32px)); box-sizing: border-box; padding: 10px 14px;
  border-radius: var(--dr-radius, 10px); background: #202939; color: #fff; font: 12.5px/1.5 -apple-system, BlinkMacSystemFont, sans-serif;
  box-shadow: 0 6px 20px rgba(20,35,55,0.2); white-space: pre-wrap; overflow-wrap: anywhere; cursor: pointer; }
.deepread-toast.dr-error { background: #9f2b27; }
.deepread-toast.dr-warning { background: #8b5710; }
`;

  function h(doc, tag, props = {}, ...children) {
    const node = doc.createElementNS(HTML_NS, tag);
    for (const [k, v] of Object.entries(props)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === "class") node.className = v;
      else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, v === true ? "" : String(v));
    }
    node.append(...children.flat().filter((c) => c !== null && c !== undefined));
    return node;
  }

  function injectCSS(doc) {
    DeepRead.UI?.install(doc);
    if (doc.getElementById("deepread-toolbar-css")) return;
    const style = doc.createElementNS(HTML_NS, "style");
    style.id = "deepread-toolbar-css";
    style.textContent = CSS;
    (doc.head || doc.documentElement).append(style);
  }

  DeepRead.Toast = {
    show(doc, message, type = "info", ms = 4500) {
      if (!doc || !message) return;
      injectCSS(doc);
      doc.querySelector(".deepread-toast")?.remove();
      const text = String(message);
      const toast = h(doc, "div", { class: `deepread-toast dr-${type}`, role: type === "error" ? "alert" : "status", title: DeepRead.bilingual("点击关闭", "Click to dismiss"), onclick: () => toast.remove() }, text);
      // In the main window it stands above the progress card instead of covering it.
      (doc.querySelector(".dr-task-dock") || doc.body || doc.documentElement).append(toast);
      // Long enough to be read: about 12 Chinese characters a second, and not while the pointer is on it.
      const gone = () => { if (toast.matches(":hover")) setTimeout(gone, 1000); else toast.remove(); };
      setTimeout(gone, Math.max(type === "error" ? 8000 : 0, ms, text.length * 85 + 1500));
    },
  };

  function render(event) {
    const { reader, doc, append } = event;
    const session = DeepRead.Session.forReader(reader);
    if (!session) return;
    injectCSS(doc);
    doc.querySelectorAll(".deepread-toolbar").forEach((node) => node.remove());

    const parallelButton = h(doc, "button", {
      class: "toolbar-button dr-parallel-button", "aria-controls":"deepread-native-controls",
      title: DeepRead.bilingual("在原生阅读器中连续对照原文与译文", "Read continuously in Zotero’s split PDF view"),
      onclick: () => {
        session.comparison ||= new DeepRead.ParallelReader(session);
        session.comparison.open(parallelButton).catch((error) => DeepRead.Toast.show(doc, DeepRead.util.formatError(error), "error"));
      },
    }, DeepRead.bilingual("双栏对照", "Parallel view"));
    const container = h(doc, "div", { class: "deepread-toolbar" }, parallelButton);
    const update = () => {
      parallelButton.disabled = session.status === "loading";
      parallelButton.setAttribute("aria-pressed", String(!!session.comparison?.root));
    };
    const unsubscribe = session.on(() => container.isConnected ? update() : unsubscribe());
    update();
    append(container);
    DeepRead.OutlineView?.attach(session, doc);
  }

  DeepRead.Toolbar = {
    register(pluginID) {
      Zotero.Reader.registerEventListener("renderToolbar", (event) => {
        try {
          render(event);
        }
        catch (e) {
          DeepRead.log("renderToolbar failed", e?.stack || String(e));
        }
      }, pluginID);
      // Readers that were already open when the plugin started (e.g. after an in-place update)
      // never re-dispatch renderToolbar: their section is empty or still holds the previous
      // version's buttons (wired to unloaded code). Draw a fresh toolbar into each.
      for (const reader of Zotero.Reader._readers || []) {
        if (reader.type !== "pdf") continue;
        renderIntoOpenReader(reader);
      }
    },

    /** Plugin shutdown: take our buttons out of open readers (Zotero only drops the listener). */
    unregister() {
      for (const reader of Zotero.Reader._readers || []) {
        const doc = reader._iframeWindow?.document;
        if (!doc) continue;
        removeToolbars(doc);
        doc.getElementById("deepread-toolbar-css")?.remove();
      }
    },
  };

  function removeToolbars(doc) {
    for (const node of doc.querySelectorAll(".deepread-toolbar")) {
      const section = node.parentNode;
      node.remove();
      if (section?.classList?.contains("section") && !section.childNodes.length) section.remove();
    }
  }

  /** Same as Zotero's CustomSections append for the toolbar ("div.end > div.custom-sections"). */
  function renderIntoOpenReader(reader) {
    try {
      const win = reader._iframeWindow;
      const doc = (win?.wrappedJSObject || win)?.document;
      if (!doc) return;
      const sections = doc.querySelector(".toolbar .end > .custom-sections") || doc.querySelector(".end > .custom-sections");
      if (!sections) return; // toolbar not mounted yet: it will dispatch renderToolbar itself
      removeToolbars(doc);
      doc.getElementById("deepread-toolbar-css")?.remove(); // may be an older version's styles
      render({
        reader,
        doc,
        append: (...nodes) => {
          const section = doc.createElement("div");
          section.className = "section";
          section.append(...nodes);
          sections.append(section);
        },
      });
    }
    catch (e) {
      DeepRead.log("toolbar render into open reader failed", e?.stack || String(e));
    }
  }
})();
