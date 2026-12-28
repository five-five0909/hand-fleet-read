/* Continuous parallel reading inside Zotero's own split PDF views. AGPL-3.0-or-later. */
(function () {
  const raw = (object) => object?.wrappedJSObject || object;
  const tr = (zh, en) => DeepRead.bilingual(zh, en);
  const stackWidth = 840;
  const MAX_CACHED_PAGES = 12;
  // Zotero's zoom settings that follow the size of the pane, and what PDF.js leaves free around the page.
  const FITS = new Set(["page-width", "page-height", "page-fit", "auto"]);
  const FREE = { width: 40, height: 5 };
  // The share of the translation, in percent.
  const LEAST_SHARE = 20, LEAST_WIDTH = 240;
  const SHARE_PREFS = { vertical: "reading.splitSize", horizontal: "reading.splitSizeStacked" };
  const appOf = (view) => raw(view._iframeWindow).PDFViewerApplication;
  const element = (doc, tag, cls) => DeepRead.util.h(doc, tag, { class: cls });
  const stateOf = (viewer) => ({
    scrollMode: viewer.scrollMode,
    spreadMode: viewer.spreadMode,
    scale: viewer.currentScaleValue
  });
  function position(viewer) {
    if (!viewer) return null;
    const visible = viewer._getVisiblePages?.().first;
    const index = visible ? visible.id - 1 : viewer.currentPageNumber - 1;
    const div = viewer.getPageView(index)?.div;
    if (!div?.clientHeight) return null;
    const rect = div.getBoundingClientRect(),
      area = viewer.container.getBoundingClientRect();
    return {
      index,
      y: (area.top - rect.top - div.clientTop) / div.clientHeight,
      x: (area.left - rect.left - div.clientLeft) / div.clientWidth
    };
  }
  // PDF.js draws the page at the exact zoom, but rounds the page box down to
  // whole device pixels: up to 4 CSS px at a Windows scaling of 125% or 175%.
  // Everything laid over the ink has to follow the ink, not the box.
  function inkSize(view) {
    const div = view?.div, box = { width: div?.clientWidth || 0, height: div?.clientHeight || 0 };
    const { width, height } = view?.viewport || {};
    // While zooming the two can briefly belong to different scales.
    return Math.abs(width - box.width) < 8 && Math.abs(height - box.height) < 8 ? { width, height } : box;
  }
  /** The zoom at which a page of this size fits the pane, as PDF.js works it out. */
  function fitted(viewer, value, page) {
    const { clientWidth, clientHeight } = viewer.container;
    const width = (clientWidth - FREE.width) / page.width, height = (clientHeight - FREE.height) / page.height;
    if (value === "page-width") return width;
    if (value === "page-height") return height;
    return value === "page-fit" ? Math.min(width, height) : Math.min(1.25, page.width <= page.height ? width : Math.min(width, height));
  }
  /** The current page at a zoom of 1. */
  function sizeOf(viewer) {
    const { width, height, scale } = viewer.getPageView(viewer.currentPageNumber - 1)?.viewport || {};
    return scale ? { width: width / scale, height: height / scale } : null;
  }
  function align(viewer, anchor) {
    if (!anchor) return;
    const div = viewer.getPageView(anchor.index)?.div;
    if (!div?.clientHeight) return;
    const rect = div.getBoundingClientRect(),
      area = viewer.container.getBoundingClientRect(),
      box = viewer.container;
    const dy = rect.top + div.clientTop - area.top + anchor.y * div.clientHeight;
    const dx = rect.left + div.clientLeft - area.left + anchor.x * div.clientWidth;
    if (Math.abs(dy) > 0.9) box.scrollTop += dy;
    if (Math.abs(dx) > 0.9 && box.scrollWidth > box.clientWidth) box.scrollLeft += dx;
  }

  DeepRead.NativeParallelView = class NativeParallelView {
    constructor(reader) {
      this.reader = reader;
      this.ended = new Promise((resolve) => {
        this.finish = resolve;
      });
      this.cleanup = [];
      this.pages = new Map();
      this.wanted = new Set();
      this.driver = 0;
      this.mode = "parallel";
      // The side whose zoom counts, and the zoom the other side got from it.
      this.lead = 0;
      this.leadFactor = 1;
      this.given = 0;
      this.shares = {};
      this._lastScrollAt = -Infinity;
      this._scrollBurstPages = 0;
      this._lastActiveAt = -Infinity;
      this._syncingContainer = null;
      this._settleTimer = 0;
      this._prefetchTimer = 0;
      this._hoverFrame = 0;
      this._hoverTimer = 0;
      this._pendingHover = null;
    }
    async open() {
      const { reader } = this,
        outer = (this.outer = reader.doc),
        host = (this.host = outer.getElementById("split-view"));
      // Zotero 7 names the two panes only by id.
      for (const name of ["primary-view", "secondary-view"]) outer.getElementById(name)?.classList.add(name);
      const internal = (this.internal = raw(reader.session.reader._internalReader));
      const primary = internal._primaryView;
      this.left = appOf(primary);
      this.originalSplit = internal._state.splitType;
      this.originalSize = internal._state.splitSize;
      this.primaryState = stateOf(this.left.pdfViewer);
      const anchor = position(this.left.pdfViewer);
      const existing = internal._secondaryView;
      if (existing) {
        await Promise.race([existing.initializedPromise, this.ended]);
        if (this.closed) return;
        const v = appOf(existing).pdfViewer;
        this.secondaryState = { ...stateOf(v), anchor: position(v), rotation: v.pagesRotation };
      }
      this.split = host.clientWidth < stackWidth ? "horizontal" : "vertical";
      if (this.split === "horizontal") internal.toggleHorizontalSplit(true);
      else internal.toggleVerticalSplit(true);
      this.setShare(this.savedShare());
      const secondary = (this.secondary = internal._secondaryView);
      await Promise.race([secondary.initializedPromise, this.ended]);
      await DeepRead.util.pdfReady(secondary, { stopped: () => this.closed });
      if (this.closed) return;
      this.right = appOf(secondary);
      const rightDoc = (this.rightDoc = Components.utils.unwaiveXrays(secondary._iframeWindow.document));
      DeepRead.UI?.install(rightDoc);
      const sheet = DeepRead.util.readyStylesheet(
        rightDoc,
        "chrome://deepread/content/styles/parallel.css",
        "deepread-native-page-css"
      );
      DeepRead.util.injectStylesheet(
        rightDoc,
        "chrome://deepread/content/lib/katex/katex.min.css",
        "deepread-native-math-css"
      );
      await Promise.race([
        Promise.all([sheet, DeepRead.PaperType.ready(rightDoc, DeepRead.prefs.language())]),
        this.ended
      ]);
      if (this.closed) return;
      const apps = [this.left, this.right];
      for (const [side, app] of apps.entries()) {
        const view = app.pdfViewer;
        view.scrollMode = 0;
        view.spreadMode = 0;
        const win = view.container.ownerDocument.defaultView;
        const listen = (type, fn) => {
          const wrapped = Components.utils.exportFunction(fn, win);
          app.eventBus.on(type, wrapped);
          this.cleanup.push(() => app.eventBus.off(type, wrapped));
        };
        const input = () => {
          this.driver = side;
          this._syncingContainer = null;
          this.revealedPassage = null;
          this._jumped = false;
          if (!this.drag) this.hold = null;
        };
        for (const type of ["wheel", "pointerdown", "keydown", "touchstart"]) {
          view.container.addEventListener(type, input, true);
          this.cleanup.push(() => view.container.removeEventListener(type, input, true));
        }
        // PDF.js also fires page/scale events while it lays out the other
        // pane. Only user input or an actual navigation chooses the driver.
        const update = () => this.schedule();
        const onScroll = () => {
          // Ignore programmatic scrollTop adjustments performed by sync() on the mirror pane.
          if (this.closed) return;
          if (this._syncingContainer === view.container && this.visibleSide() !== side) {
            this._syncingContainer = null;
            return;
          }
          this._lastScrollAt = this.outer.defaultView.performance.now();
          if (!this._jumped) this.clearHighlight();
          this.schedule();
        };
        view.container.addEventListener("scroll", onScroll, { passive: true });
        this.cleanup.push(() => view.container.removeEventListener("scroll", onScroll));
        for (const type of ["updateviewarea", "pagechanging", "scalechanging", "rotationchanging"])
          listen(type, update);
        listen("pagerendered", () => this.schedule());
        const queueHighlight = (e) => {
          if (this.closed || this.mode !== "parallel") return;
          this._pendingHover = { side, event: e };
          const elapsed = this.outer.defaultView.performance.now() - this._lastScrollAt;
          if (elapsed < 140) {
            if (!this._hoverTimer) {
              this._hoverTimer = setTimeout(() => {
                this._hoverTimer = 0;
                const pending = this._pendingHover;
                this._pendingHover = null;
                if (pending && !this.closed && pending.event.target?.isConnected &&
                    this.outer.defaultView.performance.now() - this._lastScrollAt >= 140) {
                  this.highlight(pending.side, pending.event);
                }
              }, Math.max(16, Math.ceil(140 - elapsed)));
            }
            return;
          }
          clearTimeout(this._hoverTimer);
          this._hoverTimer = 0;
          if (this._hoverFrame) return;
          this._hoverFrame = this.outer.defaultView.requestAnimationFrame(() => {
            this._hoverFrame = 0;
            const pending = this._pendingHover;
            this._pendingHover = null;
            if (pending && !this.closed && pending.event.target?.isConnected &&
                this.outer.defaultView.performance.now() - this._lastScrollAt >= 140) {
              this.highlight(pending.side, pending.event);
            }
          });
        };
        const activate = (e) => {
          clearTimeout(this._hoverTimer);
          this._hoverTimer = 0;
          this._pendingHover = null;
          if (!e.target.closest?.("a,button,input,textarea,[role=button]")) this.highlight(side, e);
        };
        const leave = () => {
          clearTimeout(this._hoverTimer);
          this._hoverTimer = 0;
          this._pendingHover = null;
          this.clearHighlight();
        };
        // Zotero builds its menu right after these events and does not say which page it is for.
        // Zotero 7 does so when the button goes down; on Windows "contextmenu" only comes when it goes up.
        const menu = (e) => { if (e.button === 2 || e.type === "contextmenu") this.menuTarget = { found: this.locate(side, e), at: Date.now() }; };
        const menuWin = view.container.ownerDocument.defaultView;
        for (const type of ["pointerdown", "contextmenu"]) {
          menuWin.addEventListener(type, menu, true);
          this.cleanup.push(() => menuWin.removeEventListener(type, menu, true));
        }
        // Zotero's text and annotation layers can stop the bubbling event.
        view.container.addEventListener("pointermove", queueHighlight, true);
        view.container.addEventListener("click", activate, true);
        view.container.addEventListener("pointerleave", leave);
        this.cleanup.push(() => {
          view.container.removeEventListener("pointermove", queueHighlight, true);
          view.container.removeEventListener("click", activate, true);
          view.container.removeEventListener("pointerleave", leave);
        });
      }
      const leftViewer = this.left.pdfViewer;
      this.right.pdfViewer.currentScale = this.given = leftViewer.currentScale;
      this.addDivider();
      align(leftViewer, anchor);
      align(this.right.pdfViewer, anchor);
      const toolbarInput = (e) => {
        if (this.divider.contains(e.target)) return;
        this.hold = null;
        this.driver = this.mode === "parallel" ? Number(internal._lastViewPrimary === false) : this.visibleSide();
        this.revealedPassage = null;
      };
      for (const type of ["pointerdown", "keydown"]) {
        outer.addEventListener(type, toolbarInput, true);
        this.cleanup.push(() => outer.removeEventListener(type, toolbarInput, true));
      }
      // Hold Alt to temporarily peek through the translated overlay at the original PDF.
      const setPeek = (active) => {
        if (!Components.utils.isDeadWrapper(rightDoc)) {
          const on = !!active && this.mode !== "original";
          rightDoc.documentElement?.toggleAttribute("data-peek-original", on);
          if (on) {
            rightDoc.documentElement?.setAttribute("data-peek-label", tr("透视原稿（松开 Alt 恢复译文）", "Peeking original (release Alt)"));
            this.clearHighlight();
          } else {
            rightDoc.documentElement?.removeAttribute("data-peek-label");
          }
        }
      };
      const onKeyDown = (e) => {
        if (e.key === "Alt" && !e.ctrlKey && !e.metaKey && !e.shiftKey &&
            !this.reader.optionsDialog && !this.reader.reviewDialog && !this.reader.passageDialog) {
          setPeek(true);
        }
      };
      const onKeyUp = (e) => { if (e.key === "Alt") setPeek(false); };
      const onBlur = () => setPeek(false);
      this._clearPeek = () => setPeek(false);
      const keyWins = [...new Set([
        outer.defaultView,
        this.left.pdfViewer.container.ownerDocument.defaultView,
        rightDoc.defaultView
      ].filter(Boolean))];
      for (const w of keyWins) {
        w.addEventListener("keydown", onKeyDown, true);
        w.addEventListener("keyup", onKeyUp, true);
        w.addEventListener("blur", onBlur);
        this.cleanup.push(() => {
          try {
            w.removeEventListener("keydown", onKeyDown, true);
            w.removeEventListener("keyup", onKeyUp, true);
            w.removeEventListener("blur", onBlur);
          } catch {}
        });
      }
      this.cleanup.push(() => setPeek(false));
      this.ready = true;
      const observer = new outer.defaultView.MutationObserver(() => {
        if (
          !this.closed &&
          (internal._state.splitType !== this.split ||
            internal._secondaryView !== secondary)
        )
          reader.close(false, false);
      });
      observer.observe(outer.body, { attributes: true, attributeFilter: ["class"] });
      observer.observe(outer.getElementById("secondary-view"), { childList: true });
      this.cleanup.push(() => observer.disconnect());
      const resize = new outer.defaultView.ResizeObserver(() => {
        this.setMode(this.mode);
        if (!this.drag) this.setShare(this.savedShare());
      });
      resize.observe(host);
      this.cleanup.push(() => resize.disconnect());
      this.sync();
    }

    visibleSide() {
      if (this.mode === "parallel") return this.driver;
      return Number(this.mode === "translated");
    }

    setMode(mode) {
      if (!this.ready || this.closed) return;
      const split = mode === "parallel" && this.host.clientWidth < stackWidth ? "horizontal" : "vertical";
      if (mode === this.mode && split === this.split) return;
      const viewers = [this.left.pdfViewer, this.right.pdfViewer];
      const previous = viewers[this.visibleSide()];
      this.layoutAnchor ||= { anchor: position(previous), zoom: this.zoom() };
      this.mode = mode;
      if (mode === "original") this._clearPeek?.();
      this.reader.queueAuto();
      this.driver = this.visibleSide();
      this.internal._lastViewPrimary = this.driver === 0;
      this.revealedPassage = null;
      this.clearHighlight();
      this.host.dataset.readingView = mode;
      for (const [i, pane] of [...this.host.querySelectorAll(":scope > .primary-view, :scope > .secondary-view")].entries())
        pane.inert = mode !== "parallel" && i !== this.driver;
      if (split !== this.split) {
        this.split = split;
        if (split === "horizontal") this.internal.toggleHorizontalSplit(true);
        else this.internal.toggleVerticalSplit(true);
        this.setShare(this.savedShare());
      }
      this.schedule();
    }

    /** How much larger a page is drawn on this side than in two equal panes. */
    factor(side) {
      if (this.mode !== "parallel" || this.split !== "vertical") return 1;
      return (side ? this.share : 100 - this.share) / 50;
    }
    /** The zoom to keep when the panes are laid out anew: a setting that fits the pane, or the zoom for two equal panes. */
    zoom() {
      const viewer = this.leader();
      return FITS.has(viewer.currentScaleValue) ? viewer.currentScaleValue : viewer.currentScale / this.leadFactor;
    }
    leader() {
      const viewers = [this.left.pdfViewer, this.right.pdfViewer], side = this.visibleSide(), viewer = viewers[side];
      if (side !== this.lead && (FITS.has(viewer.currentScaleValue) || Math.abs(viewer.currentScale - this.given) > 0.001)) {
        this.lead = side;
        this.leadFactor = this.factor(side);
      }
      return viewers[this.lead];
    }
    /** Each page follows the width of its own pane: what fits keeps fitting, what is seen stays seen. */
    syncZoom() {
      const lead = this.leader(), other = [this.left.pdfViewer, this.right.pdfViewer][1 - this.lead];
      const factor = this.factor(this.lead), value = lead.currentScaleValue, box = lead.container;
      let ratio = this.factor(1 - this.lead) / factor;
      if (FITS.has(value)) {
        const room = box.clientWidth + "x" + box.clientHeight;
        if (this._room && this._room !== room) lead.currentScaleValue = value;
        this._room = room;
        const page = sizeOf(lead);
        // Two equal panes can differ by a pixel.
        if (ratio !== 1 && page) ratio = fitted(other, value, page) / fitted(lead, value, page);
      } else if (factor !== this.leadFactor) lead.currentScale *= factor / this.leadFactor;
      this.leadFactor = factor;
      const wanted = lead.currentScale * ratio;
      if (wanted > 0 && Math.abs(other.currentScale - wanted) > 0.001) other.currentScale = wanted;
      this.given = other.currentScale;
    }

    /** What the reader chose for this layout. A narrow window can allow less for a while. */
    savedShare() {
      return this.shares[this.split] ||= Number(DeepRead.prefs.get(SHARE_PREFS[this.split])) || 50;
    }
    /** The room both panes share, without our toolbar. */
    room() {
      const box = this.host.getBoundingClientRect(), top = parseFloat(this.outer.defaultView.getComputedStyle(this.host).paddingTop) || 0;
      return { left: box.left, right: box.right, top: box.top + top, bottom: box.bottom, width: box.width, height: box.height - top };
    }
    setShare(share) {
      const least = this.split === "vertical" ? Math.min(45, Math.max(LEAST_SHARE, LEAST_WIDTH / this.room().width * 100)) : LEAST_SHARE;
      share = Math.round(Math.min(100 - least, Math.max(least, share)) * 10) / 10;
      const size = share + "%";
      this.host.style.setProperty("--dr-split-share", share / 100);
      if (this.divider) {
        this.divider.setAttribute("aria-orientation", this.split);
        this.divider.setAttribute("aria-valuenow", Math.round(share));
        this.divider.setAttribute("aria-valuemin", Math.round(least));
        this.divider.setAttribute("aria-valuemax", Math.round(100 - least));
        this.divider.dataset.split = this.split;
      }
      if (share === this.share && this.internal._state.splitSize === size) return;
      this.share = share;
      this.internal.setSplitViewSize(size);
      if (this.ready && !this.preview) this.sync();
    }
    /** Move the line and keep the place that is being read at the top of both panes. */
    moveDivider(share) {
      if (this.closed || !this.ready || this.mode !== "parallel") return;
      clearTimeout(this._holdTimer);
      this.hold ||= position([this.left.pdfViewer, this.right.pdfViewer][this.visibleSide()]);
      const stretched = !!this.preview;
      this.endStretch();
      this.setShare(share);
      if (stretched) this.sync();
      // PDF.js answers a new size once more after its own pause.
      this._holdTimer = setTimeout(() => { this.hold = null; }, 600);
    }
    /** While the line is dragged the pages are only stretched. Drawing them anew at each step takes about 90 ms. */
    stretch(share) {
      if (this.closed || !this.ready || this.mode !== "parallel") return;
      if (this.split !== "vertical") return this.moveDivider(share);
      const viewers = [this.left.pdfViewer, this.right.pdfViewer];
      if (!this.preview) {
        const lead = this.leader(), value = FITS.has(lead.currentScaleValue) ? lead.currentScaleValue : null, page = value && sizeOf(lead);
        clearTimeout(this._holdTimer);
        this.hold ||= position(viewers[this.visibleSide()]);
        this.preview = { lead, value, page, panes: viewers.map((viewer, side) => ({ viewer, side, node: viewer.viewer,
          width: viewer.container.clientWidth, x: viewer.container.scrollLeft, y: viewer.container.scrollTop,
          fit: page ? fitted(viewer, value, page) : this.factor(side) })) };
        // Or PDF.js would fit the page to the pane at every step by itself.
        if (value) lead.currentScaleValue = String(lead.currentScale);
      }
      this.setShare(share);
      const { value, page, panes } = this.preview;
      for (const { viewer, side, node, width, x, y, fit } of panes) {
        const now = viewer.container.clientWidth, by = (page ? fitted(viewer, value, page) : this.factor(side)) / fit;
        node.style.boxSizing = "border-box";
        node.style.width = width + "px";
        // The stretched page would show a second scrollbar.
        viewer.container.style.overflowX = "hidden";
        node.style.transformOrigin = x - node.offsetLeft + "px " + (y - node.offsetTop) + "px";
        node.style.transform = `translateX(${(now - width * by) / 2}px) scale(${by})`;
      }
      // Draw the pages sharp as soon as the hand rests.
      clearTimeout(this._restTimer);
      this._restTimer = setTimeout(() => { if (this.preview) this.moveDivider(this.share); }, 160);
    }
    endStretch() {
      clearTimeout(this._restTimer);
      const preview = this.preview;
      if (!preview) return;
      this.preview = null;
      for (const { node, viewer } of preview.panes) {
        for (const name of ["box-sizing", "width", "transform", "transform-origin"]) node.style.removeProperty(name);
        viewer.container.style.removeProperty("overflow-x");
      }
      if (preview.value) {
        preview.lead.currentScaleValue = preview.value;
        this._room = null;
      }
    }
    keepShare() {
      this.shares[this.split] = this.share;
      DeepRead.prefs.set(SHARE_PREFS[this.split], Math.round(this.share));
    }
    addDivider() {
      const { outer, host } = this, win = outer.defaultView;
      const bar = this.divider = element(outer, "div", "dr-split-divider");
      const native = outer.querySelector(".split-view-resizer");
      if (native) {
        native.style.display = "none";
        this.cleanup.push(() => native.style.removeProperty("display"));
      }
      bar.append(element(outer, "span", "dr-split-grip"));
      bar.setAttribute("role", "separator");
      bar.tabIndex = 0;
      // Zotero's reader moves between the places marked like this with Tab.
      bar.dataset.tabstop = "1";
      bar.title = tr("拖动调整两栏大小，双击恢复对半", "Drag to resize the panes, double-click for equal halves");
      bar.setAttribute("aria-label", tr("调整原文与译文两栏的大小", "Resize the original and the translation"));
      const at = (e) => {
        const room = this.room();
        if (this.split === "horizontal") return (room.bottom - e.clientY) / room.height * 100;
        const rtl = win.getComputedStyle(host).direction === "rtl";
        return (rtl ? e.clientX - room.left : room.right - e.clientX) / room.width * 100;
      };
      const stop = (keep) => {
        const drag = this.drag;
        if (!drag) return;
        this.drag = null;
        if (drag.frame) win.cancelAnimationFrame(drag.frame);
        if (drag.moved) this.moveDivider(keep ? drag.share : drag.from);
        if (drag.moved && keep) this.keepShare();
        bar.classList.remove("dragging");
        try { bar.releasePointerCapture(drag.id); } catch {}
      };
      const on = (type, fn) => bar.addEventListener(type, fn);
      on("pointerdown", (e) => {
        if (e.button !== 0) return;
        // Keep the focus where it is: the arrow keys go on scrolling the page.
        e.preventDefault();
        this.drag = { id: e.pointerId, from: this.share, offset: this.share - at(e), share: this.share };
        try { bar.setPointerCapture(e.pointerId); } catch {}
        bar.classList.add("dragging");
      });
      on("pointermove", (e) => {
        const drag = this.drag;
        if (!drag || e.pointerId !== drag.id) return;
        const share = at(e) + drag.offset;
        if (!drag.moved && Math.abs(share - drag.from) < 0.05) return;
        drag.moved = true;
        drag.share = share;
        drag.frame ||= win.requestAnimationFrame(() => {
          drag.frame = 0;
          if (this.drag === drag) this.stretch(drag.share);
        });
      });
      let clicked = -Infinity;
      on("pointerup", () => {
        const click = this.drag && !this.drag.moved;
        stop(true);
        // Zotero 7 sends no "dblclick" after a captured pointer.
        const now = win.performance.now(), twice = click && now - clicked < 500;
        clicked = click && !twice ? now : -Infinity;
        if (!twice) return;
        this.moveDivider(50);
        this.keepShare();
      });
      on("pointercancel", () => stop(true));
      on("lostpointercapture", () => stop(true));
      on("keydown", (e) => {
        const step = e.shiftKey ? 10 : 2, rtl = win.getComputedStyle(host).direction === "rtl" ? -1 : 1;
        const by = this.split === "vertical" ? { ArrowLeft: step * rtl, ArrowRight: -step * rtl } : { ArrowUp: step, ArrowDown: -step };
        const share = { Home: 100, End: 0, Enter: 50 }[e.key] ?? (by[e.key] ? this.share + by[e.key] : null);
        if (share === null || e.ctrlKey || e.metaKey || e.altKey) return;
        e.preventDefault();
        e.stopPropagation();
        this.moveDivider(share);
        this.keepShare();
      });
      const escape = (e) => {
        if (e.key !== "Escape" || !this.drag) return;
        e.preventDefault();
        e.stopPropagation();
        stop(false);
      };
      const wins = [win, this.left, this.right].map((app) => app === win ? win : app.pdfViewer.container.ownerDocument.defaultView);
      for (const w of wins) w.addEventListener("keydown", escape, true);
      this.cleanup.push(() => {
        this.drag = null;
        this.endStretch();
        clearTimeout(this._holdTimer);
        bar.remove();
        host.style.removeProperty("--dr-split-share");
        for (const w of wins) try { w.removeEventListener("keydown", escape, true); } catch {}
      });
      host.append(bar);
      this.setShare(this.share);
    }

    schedule() {
      if (!this.ready || this.closed || this.frame) return;
      this.frame = this.outer.defaultView.requestAnimationFrame(() => {
        this.frame = 0;
        this.sync();
      });
    }
    sync() {
      if (this.closed || !this.ready || this.preview) return;
      const viewers = [this.left.pdfViewer, this.right.pdfViewer],
        side = this.visibleSide(),
        source = viewers[side],
        target = viewers[1 - side];
      if (this.layoutAnchor) {
        const { anchor, zoom } = this.layoutAnchor;
        this.layoutAnchor = null;
        this.lead = side;
        this.leadFactor = this.factor(side);
        if (typeof zoom === "string") source.currentScaleValue = zoom;
        else if (zoom) source.currentScale = zoom * this.leadFactor;
        if (anchor) {
          if (source._setCurrentPageNumber) source._setCurrentPageNumber(anchor.index + 1, false);
          align(source, anchor);
        }
      }
      if (source.pagesRotation !== target.pagesRotation) target.pagesRotation = source.pagesRotation;
      this.syncZoom();
      if (this.hold) align(source, this.hold);
      const reveal = this.revealedPassage;
      const anchor = reveal?.side === side ? reveal.anchor : position(source);
      const targetPage = reveal?.side === side ? reveal.anchor.index + 1 : source.currentPageNumber;
      if (target.currentPageNumber !== targetPage) {
        if (target._setCurrentPageNumber) target._setCurrentPageNumber(targetPage, false);
        else target.currentPageNumber = targetPage;
      }
      this._syncingContainer = target.container;
      // Scroll events arrive after microtasks, not during the scrollTop assignment.
      align(target, anchor);
      const v = this.right.pdfViewer,
        index = source.currentPageNumber - 1;
      const visible = this.mode === "original" ? [] : v._getVisiblePages?.().views || [];
      const ordered = [...new Set([index, ...Array.from(visible, (e) => e.id - 1)])].filter(
        (i) => i >= 0 && i < this.reader.count
      );
      this.wanted = new Set(ordered);
      // Translated while the reader was far away, and not painted yet.
      for (const [i, state] of this.reader.paintings || [])
        if (state.left && ordered.some((other) => Math.abs(other - i) <= 1)) void this.reader.showPassages(state.left).catch((error) => DeepRead.log("New translations not shown", String(error)));
      // Refresh LRU recency for currently visible pages
      for (const i of ordered) {
        const hit = this.pages.get(i);
        if (hit) {
          this.pages.delete(i);
          this.pages.set(i, hit);
        }
      }
      for (const [i, s] of [...this.pages.entries()]) {
        const working = this.reader.surface === s && (this.reader.book || this.reader.page?.busy);
        if (!working && s.rotation !== v.pagesRotation) {
          this.pages.delete(i);
          this.reader.releaseSurface(s);
          continue;
        }
        if (this.wanted.has(i)) {
          this.mount(s);
        } else if (!working && s !== this.reader.surface && s.page && !s.page.busy) {
          // Off-screen cached page: keep painted DOM + masked target.canvas for 0ms
          // scroll-back, but free the unseen ~10MB source.canvas backing bitmap.
          this.reader.releaseSourceRaster(s);
        }
      }
      // Evict oldest off-screen pages only when exceeding the LRU window
      if (this.pages.size > MAX_CACHED_PAGES) {
        for (const [i, s] of [...this.pages.entries()]) {
          if (this.pages.size <= MAX_CACHED_PAGES) break;
          const working = this.reader.surface === s && (this.reader.book || this.reader.page?.busy);
          if (working || s._rasterPromise || this.wanted.has(i) || s === this.reader.surface) continue;
          this.pages.delete(i);
          this.reader.releaseSurface(s);
        }
      }
      const now = this.outer.defaultView.performance.now();
      if (this.active !== index) {
        this._scrollBurstPages = now - this._lastActiveAt < 180 ? this._scrollBurstPages + 1 : 0;
        this._lastActiveAt = now;
        this.active = index;
        this.reader.queueAuto();
      }
      const activeCached = this.pages.has(index);
      const fastScrolling = !activeCached && this._scrollBurstPages >= 2 && now - this._lastScrollAt < 95;
      clearTimeout(this._settleTimer);
      clearTimeout(this._prefetchTimer);
      if (fastScrolling) {
        // Defer composing intermediate pages while rapidly skimming with the wheel.
        this._settleTimer = setTimeout(() => {
          this._settleTimer = 0;
          this._scrollBurstPages = 0;
          if (!this.closed && this.ready) this.sync();
        }, 90);
        return;
      }
      if (
        !this.reader.book &&
        !this.reader.exportJob &&
        !this.reader.page?.busy &&
        this.reader.surface !== this.pages.get(index)
      )
        this.reader.followPage(index);
      this.fill();
      this.scheduleNeighborPrecompose(index);
    }
    scheduleNeighborPrecompose(activeIndex) {
      clearTimeout(this._prefetchTimer);
      if (this.closed || !this.ready || this.mode === "original") return;
      if (this.reader.book || this.reader.exportJob || this.reader.pageJob || this.reader.page?.busy) return;
      this._prefetchTimer = setTimeout(() => {
        this._prefetchTimer = 0;
        if (this.closed || !this.ready || this.mode === "original" || this.active !== activeIndex) return;
        if (this.reader.book || this.reader.exportJob || this.reader.pageJob || this.reader.page?.busy) return;
        if (this.outer.defaultView.performance.now() - this._lastScrollAt < 140) return;
        this.precomposeNeighbors(activeIndex).catch((error) => {
          if (!this.closed) DeepRead.log("Neighbor precompose skipped", String(error));
        });
      }, 180);
    }
    async precomposeNeighbors(activeIndex) {
      const candidates = [activeIndex + 1, activeIndex - 1].filter(
        (i) => i >= 0 && i < this.reader.count && !this.pages.has(i)
      );
      for (const idx of candidates) {
        if (this.closed || !this.ready || this.active !== activeIndex) return;
        if (this.reader.book || this.reader.exportJob || this.reader.pageJob || this.reader.page?.busy) return;
        if (this.pages.size >= MAX_CACHED_PAGES) break;
        const s = await this.ensure(idx);
        if (s && !this.wanted.has(idx) && s !== this.reader.surface) {
          this.reader.releaseSourceRaster(s);
        }
      }
    }
    navigate(index) {
      if (!this.ready || index < 0 || index >= this.reader.count) return;
      this.revealedPassage = this.hold = null;
      this.driver = this.visibleSide();
      const apps = [this.left, this.right];
      const viewer = apps[this.driver].pdfViewer;
      if (viewer.currentPageNumber !== index + 1) viewer.currentPageNumber = index + 1;
      align(apps[1 - this.driver].pdfViewer, position(viewer));
      this.active = index;
    }
    /** Scroll to this place of a page (PDF coordinates) and outline it until the reader scrolls on. */
    reveal(index, rect) {
      if (!this.ready || this.closed || !rect) return;
      this.navigate(index);
      const views = [this.left.pdfViewer, this.right.pdfViewer], view = views[this.driver].getPageView(index);
      if (!view?.viewport) return;
      const box = DeepRead.ParallelInk.project(rect, view.viewport.transform), { width, height } = view.viewport;
      align(views[this.driver], { index, x: position(views[this.driver])?.x ?? 0, y: box.top / height - 0.15 });
      this.clearHighlight();
      // The scroll events of this jump are still to come. Only the reader's own scrolling removes the outline.
      this._jumped = true;
      this.outlines = views.map((viewer) => viewer.getPageView(index)?.div).filter(Boolean).map((div) => {
        const outline = element(div.ownerDocument, "div", "dr-native-outline");
        outline.setAttribute("aria-hidden", "true");
        Object.assign(outline.style, { position: "absolute", pointerEvents: "none", zIndex: "5", borderRadius: "3px",
          background: "rgba(56, 122, 178, 0.12)", outline: "2px solid rgba(56, 122, 178, 0.7)",
          left: box.left / width * 100 + "%", top: box.top / height * 100 + "%", width: box.width / width * 100 + "%", height: box.height / height * 100 + "%" });
        div.append(outline);
        return outline;
      });
      this.schedule();
    }
    async fill() {
      if (this.filling) return;
      this.filling = true;
      try {
        while (!this.closed) {
          const index = [...this.wanted].find((i) => !this.pages.has(i));
          if (index == null) break;
          try {
            await this.ensure(index);
          } catch (error) {
            if (!this.closed) DeepRead.log("Parallel page", index + 1, String(error));
            break;
          }
        }
      } finally {
        this.filling = false;
      }
    }
    ensure(index) {
      let surface = this.pages.get(index);
      if (surface) return surface.promise;
      surface = this.reader.makeSurface(this.rightDoc, index, this.right.pdfViewer.pagesRotation);
      surface.nativeLayer = true;
      this.pages.set(index, surface);
      this.mount(surface);
      surface.promise = this.reader.compose(surface).then(() => {
        if (surface.controller.signal.aborted) {
          if (this.pages.get(index) === surface) this.pages.delete(index);
          return null;
        }
        this.mount(surface);
        return surface;
      }, (error) => {
        // A page leaves the render window when the split changes scale or
        // the reader jumps. PDF.js rejects that render, but the split is open.
        if (surface.controller.signal.aborted) {
          if (this.pages.get(index) === surface) this.pages.delete(index);
          return null;
        }
        if (this.pages.get(index) === surface) {
          this.pages.delete(index);
          this.reader.releaseSurface(surface);
        }
        throw error;
      });
      return surface.promise;
    }
    clearPages() {
      clearTimeout(this._settleTimer);
      clearTimeout(this._prefetchTimer);
      this._settleTimer = this._prefetchTimer = 0;
      this.clearHighlight();
      for (const s of this.pages.values()) this.reader.releaseSurface(s);
      this.pages.clear();
    }
    mount(s) {
      const view = this.right.pdfViewer.getPageView(s.index),
        div = view?.div;
      if (!div || s.controller.signal.aborted) return;
      if (s.host.parentNode !== div) div.append(s.host);
      if (!s.page) return;
      const scale = inkSize(view).width / s.page.width;
      if (!(scale > 0)) return;
      s.target.stage.style.transform = "scale(" + scale + ")";
      s.page.screenDensity = scale * (this.rightDoc.defaultView.devicePixelRatio || 1);
      DeepRead.ParallelDetail.refresh(s, s.page);
    }
    painted(s) {
      if (!this.ready || this.pages.get(s.index) !== s) return;
      if (this.marked && (Components.utils.isDeadWrapper(this.marked) || !this.marked.isConnected))
        this.clearHighlight();
      // The real PDF.js page beneath the overlay owns figures, display
      // equations, annotations and zoom. Keep just the erased English ink
      // and local label patches in our backing canvas.
      const canvas = s.target.canvas,
        { page } = s;
      if (canvas.width && canvas.height) {
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        const sx = canvas.width / page.width,
          sy = canvas.height / page.height;
        if (page.dirtyRects.length) {
          ctx.save();
          ctx.globalCompositeOperation = "destination-in";
          ctx.fillStyle = "#fff";
          ctx.beginPath();
          for (const r of page.dirtyRects) {
            const x = Math.floor(r.left * sx),
              y = Math.floor(r.top * sy);
            ctx.rect(x, y, Math.ceil((r.left + r.width) * sx) - x, Math.ceil((r.top + r.height) * sy) - y);
          }
          ctx.fill();
          ctx.restore();
        } else ctx.clearRect(0, 0, canvas.width, canvas.height);
      }
      this.mount(s);
      s.host.toggleAttribute(
        "data-translated",
        s.page.units.some((u) => u.placed && (u.translation || u.earlier))
      );
      if (!s.more) {
        s.more = element(s.doc, "button", "dr-native-more");
        s.more.type = "button";
        s.more.addEventListener("click", (e) => {
          e.stopPropagation();
          this.reader.openPassages(s);
        });
        s.host.append(s.more);
        s.host.addEventListener("click", (e) => {
          const link = e.target.closest?.("a[data-source-link]");
          if (link) {
            e.preventDefault();
            e.stopPropagation();
            this.reader.openReference(Number(link.dataset.sourceLink), s.page);
          }
        });
        s.host.addEventListener("copy", (e) => {
          const selection = s.doc.getSelection();
          if (!selection?.rangeCount) return;
          const fragment = selection.getRangeAt(0).cloneContents();
          const atoms = fragment.querySelectorAll("[role=math][aria-label]");
          if (!atoms.length) return;
          for (const atom of atoms) atom.replaceWith(s.doc.createTextNode(atom.getAttribute("aria-label")));
          e.clipboardData.setData("text/plain", fragment.textContent);
          e.preventDefault();
        });
      }
      for (const block of s.target.stage.querySelectorAll("[data-overflow]")) {
        block.removeAttribute("tabindex");
        block.title = tr(
          "本段的完整文字见本页「完整译文」",
          "Read the entire passage in Full passages on this page"
        );
      }
      const pending = s.page.units.filter(u => !u.translation && !u.earlier).length;
      const count = s.page.supplements.length + pending;
      s.more.hidden = !count;
      s.more.textContent = pending ? tr("查看待译/完整译文", "Pending / full passages") + " (" + count + ")"
        : tr("完整译文", "Full passages") + " (" + count + ")";
    }
    /** Show what was just saved for this page, whichever copy of it was worked on. */
    refresh(page) {
      const surface = this.pages.get(page.index);
      if (surface?.page === page) this.reader.paintSurface(surface);
      else this.accept(page);
    }
    accept(page) {
      const surface = this.pages.get(page.index);
      if (!surface || surface.page === page) return;
      const apply = () => {
        if (!surface.page?.units || surface.controller.signal.aborted) return;
        surface.page.saved = page.saved;
        // What stands behind it belongs to the same edition.
        for (const key of ["suffix", "older", "backup"]) if (page[key] !== undefined) surface.page[key] = page[key];
        if (page.hasBackup !== undefined) surface.page.hasBackup = page.hasBackup;
        surface.page.partial = page.partial || surface.page.partial;
        if (page.rasterLabels) surface.page.rasterLabels = page.rasterLabels;
        this.reader.prepareUnits(surface.page);
        this.reader.paintSurface(surface);
      };
      if (surface.page?.units) apply();
      else surface.promise?.then(apply).catch(() => {});
    }
    clearHighlight() {
      for (const outline of this.outlines || [])
        if (!Components.utils.isDeadWrapper(outline)) outline.remove();
      this.outlines = null;
      this.marked = null;
      this.markedSentence = -1;
    }
    /** The page and the painted passage under the pointer, in page coordinates. */
    locate(side, event) {
      const node = event.target.closest?.(".page[data-page-number]");
      const index = Number(node?.dataset.pageNumber) - 1,
        s = this.pages.get(index);
      if (!s?.page || !node.clientWidth || !node.clientHeight) return null;
      const views = [this.left.pdfViewer,this.right.pdfViewer].map(v=>v.getPageView(index));
      const pages = views.map(view=>view?.div);
      if (!pages[1]) return null;
      const blocks = event.type === "click" || !s._blocks
        ? (s._blocks = [...s.target.stage.querySelectorAll(".dr-parallel-text[data-source-rect]")]) : s._blocks;
      const {width,height} = s.page;
      const ink = views.map(inkSize);
      const area = node.getBoundingClientRect();
      const x = (event.clientX - area.left - node.clientLeft) * width / ink[side].width;
      const y = (event.clientY - area.top - node.clientTop) * height / ink[side].height;
      const contains = ([l,t,w,h]) => x>=l && x<=l+w && y>=t && y<=t+h;
      const source = b => b.dataset.sourceRect.split(" ").map(Number);
      const translatedPage = pages[1], origin = translatedPage.getBoundingClientRect();
      const targetRect = element => {
        const box = element.getBoundingClientRect();
        const sx = width / ink[1].width, sy = height / ink[1].height;
        return [(box.left-origin.left-translatedPage.clientLeft)*sx, (box.top-origin.top-translatedPage.clientTop)*sy,
          box.width*sx, box.height*sy];
      };
      const painted = b => {
        if (b.dataset.paintRects) return JSON.parse(b.dataset.paintRects);
        if (b.dataset.paintRect) return [b.dataset.paintRect.split(" ").map(Number)];
        return [targetRect(b)];
      };
      let block;
      if (side === 0) block = blocks.find(b => contains(source(b)));
      else {
        // A cross-column continuation can share the first printed line with
        // the preceding paragraph. Prefer the occupied part of that line.
        block = blocks.find(b => b.dataset.paintRects && painted(b).some(contains));
        const hit = event.target.closest?.(".dr-parallel-text[data-source-rect]");
        if (!block && hit && (!hit.dataset.paintRects || painted(hit).some(contains))) block = hit;
        if (!block) block = blocks.find(b => painted(b).some(contains));
      }
      return { index, s, pages, blocks, width, height, ink, x, y, contains, source, targetRect, painted, block };
    }
    highlight(side, event) {
      if (this.mode !== "parallel") return;
      const found = this.locate(side, event);
      if (!found?.block || !found.pages.every(div => div?.clientWidth && div.clientHeight)) {
        this.clearHighlight();
        return;
      }
      const { index, s, pages, blocks, width, height, ink, contains, source, targetRect, painted, block } = found;
      const activated = event.type === "click";
      const fragments = block.dataset.sourceUnit === undefined ? [block] :
        blocks.filter(b=>b.dataset.sourceUnit===block.dataset.sourceUnit);
      let sentence = -1;
      let rectangles = [[source(block)], fragments.flatMap(painted)];
      const unit = s.page.units[Number(block.dataset.sourceUnit)];
      if (fragments.length === 1 && !block.dataset.overflow && unit?.sentenceRects) {
        const original = unit.sentenceRects.map(lines => lines.map(rect => {
          const r = DeepRead.ParallelInk.project(rect, s.page.transform);
          return [r.left, r.top, r.width, r.height];
        }));
        const translated = Array.from({ length: original.length }, () => []);
        for (const span of block.querySelectorAll("[data-parallel-sentence]"))
          translated[Number(span.dataset.parallelSentence)]?.push(targetRect(span));
        const hit = (side === 0 ? original : translated).findIndex(lines => lines.some(contains));
        if (hit >= 0 && translated[hit].length) {
          sentence = hit;
          rectangles = [original[hit], translated[hit]];
        }
      }
      if (block === this.marked && sentence === this.markedSentence && !activated &&
          this.outlines?.every(o=>o.isConnected)) return;
      this.clearHighlight();
      const outlines = [];
      for (const [sideIndex, div] of pages.entries()) {
        const kx = ink[sideIndex].width/width/div.clientWidth*100, ky = ink[sideIndex].height/height/div.clientHeight*100;
        for (const [l,t,w,h] of rectangles[sideIndex]) {
          const isSentence = sentence >= 0;
          const outline = element(div.ownerDocument, "div",
            isSentence ? "dr-native-outline dr-native-sentence-outline" : "dr-native-outline");
          outline.setAttribute("aria-hidden", "true");
          // Style inline as well as via parallel.css because the original PDF
          // iframe does not load parallel.css.
          Object.assign(outline.style, {
            position:"absolute",pointerEvents:"none",zIndex:"5",borderRadius:"3px",
            background:isSentence ? "rgba(55, 124, 192, 0.16)" : "rgba(56, 122, 178, 0.08)",
            outline:isSentence ? "1.5px solid rgba(56, 122, 178, 0.72)" : "1.5px solid rgba(56, 122, 178, 0.55)",
            left:l*kx+"%",top:t*ky+"%",width:w*kx+"%",height:h*ky+"%"
          });
          div.append(outline);
          outlines.push(outline);
        }
      }
      this.outlines = outlines;
      this.marked = block;
      this.markedSentence = sentence;
      if (!activated || (sentence < 0 && !fragments.some(b => b.hasAttribute("data-flow-fragment")))) return;
      const other = pages[1-side];
      const viewer = (side === 0 ? this.right : this.left).pdfViewer;
      const port = viewer.container.getBoundingClientRect();
      const sheet = other.getBoundingClientRect();
      const targets = rectangles[1-side];
      const top = rect => sheet.top + other.clientTop + rect[1] * other.clientHeight / height;
      const left = rect => sheet.left + other.clientLeft + rect[0] * other.clientWidth / width;
      const visibleX = rect => left(rect) >= port.left && left(rect) < port.right;
      if (targets.some(rect => top(rect) >= port.top && top(rect) < port.bottom && visibleX(rect))) return;
      const target = targets.reduce((nearest,rect) =>
        Math.abs(top(rect)-port.top) < Math.abs(top(nearest)-port.top) ? rect : nearest, targets[0]);
      this.revealedPassage = {side, anchor:{
        index,x:visibleX(target) ? position(viewer)?.x ?? 0 : target[0]/width-port.width/other.clientWidth*.08,
        y:target[1]/height-port.height/other.clientHeight*.12
      }};
      this.driver = side;
      this.schedule();
    }
    close(restore = true) {
      this.closed = true;
      this.ready = false;
      this.finish();
      clearTimeout(this._settleTimer);
      clearTimeout(this._prefetchTimer);
      clearTimeout(this._hoverTimer);
      this._settleTimer = this._prefetchTimer = this._hoverTimer = 0;
      if (this._hoverFrame) this.outer.defaultView.cancelAnimationFrame(this._hoverFrame);
      this._hoverFrame = 0;
      this._pendingHover = null;
      if (this.frame) this.outer.defaultView.cancelAnimationFrame(this.frame);
      for (const clean of this.cleanup.splice(0))
        try {
          clean();
        } catch {}
      this.clearPages();
      if (this.rightDoc && !Components.utils.isDeadWrapper(this.rightDoc)) {
        DeepRead.UI?.uninstall(this.rightDoc);
        DeepRead.PaperType.remove(this.rightDoc);
        for (const id of ["deepread-native-page-css", "deepread-native-math-css"])
          this.rightDoc.getElementById(id)?.remove();
      }
      const left = this.left?.pdfViewer,
        anchor = position([left, this.right?.pdfViewer][this.visibleSide()] || left);
      const factor = this.lead ? this.factor(0) : this.leadFactor;
      if (this.originalSize) this.internal.setSplitViewSize(this.originalSize);
      delete this.host?.dataset.readingView;
      for (const pane of this.host?.querySelectorAll(":scope > .primary-view, :scope > .secondary-view") || [])
        pane.inert = false;
      if (restore && this.internal && this.internal._secondaryView === this.secondary) {
        if (!this.originalSplit) this.internal.disableSplitView();
        else {
          if (this.originalSplit === "horizontal") this.internal.toggleHorizontalSplit(true);
          else this.internal.toggleVerticalSplit(true);
          const v = this.right?.pdfViewer,
            s = this.secondaryState;
          if (v && s) {
            v.scrollMode = s.scrollMode;
            v.spreadMode = s.spreadMode;
            v.pagesRotation = s.rotation;
            v.currentScaleValue = s.scale;
            align(v, s.anchor);
          }
        }
      }
      if (left && this.primaryState) {
        left.scrollMode = this.primaryState.scrollMode;
        left.spreadMode = this.primaryState.spreadMode;
        if (["page-width", "page-fit", "auto"].includes(this.primaryState.scale))
          left.currentScaleValue = this.primaryState.scale;
        else if (factor !== 1 && !FITS.has(left.currentScaleValue)) left.currentScale /= factor;
        align(left, anchor);
      }
    }
  };
})();
