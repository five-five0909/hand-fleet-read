/*
 * Per-reader PDF adapter and cached translation state.
 *
 * License: AGPL-3.0-or-later
 */
/* global DeepRead, Zotero, Components, IOUtils, PathUtils, ChromeUtils */

(function () {
  const sessions = new Map(); // ReaderInstance → Session
  let notifierID = null;

  function waived(obj) {
    return obj?.wrappedJSObject || obj;
  }

  /**
   * Chrome-side facade over the reader's pdf.js objects. Arguments are cloned into the content
   * compartment and page data is copied out as plain JSON (much faster to iterate than x-rays).
   */
  function createPdfAdapter(view, pageDataCache = null, gone = new Promise(() => {})) {
    const win = view._iframeWindow;
    const app = waived(win).PDFViewerApplication;
    const clone = (value) => Components.utils.cloneInto(value, win);
    const copyOut = (value) => JSON.parse(win.JSON.stringify(value));
    const doc = app.pdfDocument;
    // A promise from a window that no longer exists never settles.
    const live = (promise) => Promise.race([promise, gone]);
    const fp = Array.from(doc?.fingerprints || []).join("/");
    // pageIndex → { viewport: { viewBox, originalViewBox, width, height } }; filled by prepareGeometry().
    const geometry = [];
    const pageViews = [];
    const MAX_PAGE_DATA_CACHE = 24;
    return {
      async prepareGeometry() {
        for (let i = 0; i < doc.numPages; i++) {
          if (geometry[i]) continue;
          const page = waived(await live(doc.getPage(i + 1)));
          const view = Array.from(page.view);
          const viewport = { viewBox: view, originalViewBox: view, width: view[2] - view[0], height: view[3] - view[1] };
          geometry[i] = viewport;
          pageViews[i] = { viewport, originalPage: { viewport, div: null }, div: null };
        }
      },
      pdfDocument: {
        get numPages() {
          return doc.numPages;
        },
        async getPageData(params) {
          const idx = params.pageIndex;
          const cacheKey = pageDataCache && fp ? `${fp}:${idx}` : "";
          if (cacheKey && pageDataCache.has(cacheKey)) {
            const hit = pageDataCache.get(cacheKey);
            // Refresh LRU recency
            pageDataCache.delete(cacheKey);
            pageDataCache.set(cacheKey, hit);
            return hit;
          }
          const pending = live(doc.getPageData(clone({ pageIndex: idx }))).then(copyOut);
          if (cacheKey) {
            if (pageDataCache.size >= MAX_PAGE_DATA_CACHE) {
              const oldest = pageDataCache.keys().next().value;
              if (oldest !== undefined) pageDataCache.delete(oldest);
            }
            pageDataCache.set(cacheKey, pending);
            pending.catch(() => {
              if (pageDataCache.get(cacheKey) === pending) pageDataCache.delete(cacheKey);
            });
          }
          return pending;
        },
        async getPage(pageNumber) {
          const page = waived(await live(doc.getPage(pageNumber)));
          return {
            view: Array.from(page.view),
            rotate: page.rotate,
            getViewport(params) {
              const viewport = waived(page.getViewport(clone({ scale: params?.scale ?? 1 })));
              return {
                width: viewport.width,
                height: viewport.height,
                viewBox: Array.from(viewport.viewBox),
                originalViewBox: viewport.originalViewBox ? Array.from(viewport.originalViewBox) : undefined,
                transform: Array.from(viewport.transform),
              };
            },
          };
        },
        async getOutline() {
          const outline = await doc.getOutline();
          return outline ? copyOut(outline) : null;
        },
      },
      pdfViewer: {
        get pagesCount() {
          return app.pdfViewer.pagesCount;
        },
        getPageView(index) {
          return pageViews[index] || null;
        },
        get _pages() {
          return pageViews;
        },
        get currentScale() {
          return app.pdfViewer.currentScale;
        },
      },
    };
  }

  DeepRead.Session = class Session {
    static forReader(reader) {
      if (!reader || reader.type !== "pdf") return null;
      let session = sessions.get(reader);
      if (!session) {
        session = new Session(reader);
        sessions.set(reader, session);
        Session._ensureNotifier();
      }
      return session;
    }

    static forWindow(win) {
      const tabID = win?.Zotero_Tabs?.selectedID;
      if (!tabID) return null;
      const reader = Zotero.Reader.getByTabID(tabID);
      return reader ? Session.forReader(reader) : null;
    }

    static forEachOverlay(fn) {
      for (const session of sessions.values()) fn(session.overlay);
    }

    static destroyAll() {
      for (const session of sessions.values()) session.destroy();
      sessions.clear();
      if (notifierID) {
        Zotero.Notifier.unregisterObserver(notifierID);
        notifierID = null;
      }
    }

    static _ensureNotifier() {
      if (notifierID) return;
      notifierID = Zotero.Notifier.registerObserver({
        notify(event, type, ids) {
          if (type !== "tab" || event !== "close") return;
          for (const [reader, session] of sessions) {
            if (ids.includes(reader.tabID)) {
              session.destroy();
              sessions.delete(reader);
            }
          }
        },
      }, ["tab"], "deepread");
    }

    constructor(reader) {
      this.reader = reader;
      this.status = "idle";
      this.data = null;
      this.userState = {};
      this._listeners = new Set();
      this._pageDataCache = new Map();
      this._gone = new Promise((_, reject) => { this._leave = () => reject(Object.assign(new Error("The PDF tab was closed"), { kind: "closed", noRetry: true })); });
      this._gone.catch(() => {});
      this.overlay = new DeepRead.Overlay(this);
    }

    get item() {
      return Zotero.Items.get(this.reader.itemID);
    }

    get key() {
      return DeepRead.util.attachmentKey(this.item);
    }

    get parentItem() {
      const item = this.item;
      return item?.parentItemID ? Zotero.Items.get(item.parentItemID) : item;
    }

    get hasResults() {
      return !!this.data?.hierarchicalData?.length;
    }

    on(listener) {
      this._listeners.add(listener);
      return () => this._listeners.delete(listener);
    }

    _emit(event = "change", payload = null) {
      if (event === "change" || event === "explanations") { this._cardGroups = null; this._suggestedHighlights = null; this._automaticHighlights = null; }
      for (const listener of [...this._listeners]) {
        try {
          listener(event, payload, this);
        }
        catch (e) {
          DeepRead.log("listener failed", String(e));
        }
      }
    }

    /** Idempotent: wait for the PDF view, attach overlay, load cached results. */
    init() {
      if (!this._initPromise) {
        this._initPromise = this._init().catch((e) => {
          DeepRead.log("session init failed", String(e));
          this._initPromise = null;
          this.status = "error";
          this._emit();
          throw e;
        });
      }
      return this._initPromise;
    }

    async _init() {
      this.status = "loading";
      this._emit();
      await this.reader._initPromise;
      const internal = waived(this.reader._internalReader);
      const view = internal?._primaryView;
      if (!view) throw new Error("no primary view");
      await view.initializedPromise;
      await DeepRead.util.pdfReady(view, { stopped: () => this.destroyed });
      this.view = view;

      const stored = await DeepRead.Store.getPaper(this.key);
      this.hasComparisonCache = await DeepRead.Store.hasComparisonData(this.key);
      this.userState = { pointImportance: {}, ...(stored?.user_state || {}) };
      if (stored?.hierarchical_data) {
        this.data = {
          hierarchicalData: stored.hierarchical_data,
          contentList: stored.content_list,
          resultDir: stored.result_dir,
          language: stored.language,
        };
        this.explanations = stored.explanations || {};
        this.status = "ready";
      }
      else {
        this.status = "idle";
      }
      if (this.destroyed) return;
      this.overlay.attach(view);
      this._emit();
    }

    destroy() {
      this.destroyed = true;
      this._leave();
      this.comparison?.close(false);
      this.outlineView?.detach();
      this.overlay.detach();
      DeepRead.UI?.uninstall(this.reader._iframeWindow?.document);
      this._pageDataCache?.clear();
      this._pdfAdapter = null;
      this._listeners.clear();
    }

    pdfAdapter() {
      const win = this.view?._iframeWindow;
      const doc = win && waived(win)?.PDFViewerApplication?.pdfDocument;
      if (this._pdfAdapter && this._pdfAdapterDoc === doc) return this._pdfAdapter;
      this._pdfAdapterDoc = doc;
      this._pdfAdapter = createPdfAdapter(this.view, this._pageDataCache, this._gone);
      return this._pdfAdapter;
    }

    async clearResults() {
      this.comparison?.close(false);
      this.comparison = null;
      this.explanations = {};
      await DeepRead.Store.deletePaper(this.key);
      this.hasComparisonCache = false;
      this.data = null;
      this.userState = { pointImportance: {} };
      this.status = "idle";
      this._emit();
    }

    get focusReading() {
      return this.userState.focusReading === true;
    }

    setFocusReading(enabled) {
      this.userState.focusReading = !!enabled;
      this._saveUserStateSoon();
      this.rail?.refresh();
      this._emit("reading-view");
    }

    continuationFor(paragraph) {
      const link = paragraph?.continuation;
      if (!link?.lead) return null;
      const entry = this._paragraphByKey(link.lead)?.paragraph?.continuation;
      if (!entry?.translation || !Array.isArray(entry.keys)) return null;
      if (entry.keys.some((key) => this._paragraphByKey(key)?.paragraph?.translationLayout?.units?.length > 1)) return null;
      const key = `p_${paragraph.pageIndex}_${paragraph.paragraphIndex}`;
      // Explicit manual splits take precedence over automatic translation grouping.
      const members = new Set(this.groupMembers(key));
      return entry.keys.includes(key) && entry.keys.every((k) => members.has(k)) ? entry : null;
    }

    explanation(key) {
      const seen = new Set();
      return this.groupMembers(key).map((member) => {
        const owner = this.explanations?.[member]?.lead || member;
        if (seen.has(owner)) return "";
        seen.add(owner);
        return this.explanations?.[owner]?.text || "";
      }).filter(Boolean).join("\n\n");
    }

    _cardGrouping() {
      if (!this._cardGroups) this._cardGroups = DeepRead.CardGroups.build(this.data?.hierarchicalData,
        this.explanations, this.userState.cardGroups, DeepRead.prefs.get("cards.groupParagraphs") !== false);
      return this._cardGroups;
    }

    groupLead(key) { return this._cardGrouping().leads.get(key) || key; }
    groupMembers(key) { return this._cardGrouping().groups.get(this.groupLead(key)) || [key]; }
    groupTitle(key) { return this.explanations?.[this.groupLead(key)]?.title || ""; }

    groupLabel(key) {
      const members = this.groupMembers(key).map((k) => /^p_(\d+)_(\d+)$/.exec(k)).filter(Boolean);
      if (!members.length) return key;
      const first = members[0], last = members.at(-1);
      const start = `p. ${Number(first[1]) + 1} ¶${Number(first[2]) + 1}`;
      if (first[1] !== last[1]) return `${start}–p. ${Number(last[1]) + 1} ¶${Number(last[2]) + 1}`;
      if (Number(last[2]) - Number(first[2]) + 1 !== members.length) return `p. ${Number(first[1]) + 1} ¶${members.map((m) => Number(m[2]) + 1).join(", ")}`;
      return first[2] === last[2] ? start : `${start}–${Number(last[2]) + 1}`;
    }

    previousCard(key) {
      const group = this._cardGrouping();
      const at = group.order.get(this.groupLead(key));
      const previous = group.rows[at - 1], current = group.rows[at];
      if (!DeepRead.CardGroups.textType(previous) || !DeepRead.CardGroups.textType(current)) return null;
      return this.groupLead(`p_${previous.pageIndex}_${previous.paragraphIndex}`);
    }

    mergeCardWithPrevious(key) {
      const previous = this.previousCard(key);
      if (!previous) return false;
      const members = [...this.groupMembers(previous), ...this.groupMembers(key)];
      const overrides = { ...(this.userState.cardGroups || {}) };
      for (const member of members) overrides[member] = [...members];
      this.userState.cardGroups = overrides;
      this._cardGroups = null;
      this._saveUserStateSoon();
      this.rail?.collapseAll();
      this._emit("explanations");
      return true;
    }

    splitCard(key) {
      const overrides = { ...(this.userState.cardGroups || {}) };
      for (const member of this.groupMembers(key)) overrides[member] = [member];
      this.userState.cardGroups = overrides;
      this._cardGroups = null;
      this._saveUserStateSoon();
      this.rail?.collapseAll();
      this._emit("explanations");
    }

    /** The paragraph's role in the argument (background / gap / prior / contribution / method / result / limitation). */
    paragraphRole(key) {
      return this.explanations?.[key]?.role || "";
    }

    _paragraphByKey(key) {
      const m = /^p_(\d+)_(\d+)$/.exec(key || "");
      if (!m) return null;
      const page = (this.data?.hierarchicalData || []).find((p) => p.pageIndex === Number(m[1]));
      const paragraph = page?.paragraphs?.find((p) => p.paragraphIndex === Number(m[2]));
      return paragraph ? { page, paragraph } : null;
    }

    /* ---------- user state ---------- */

    setReadingGoal(kind, text = this.userState.readingGoal?.text || "", { notify = true } = {}) {
      const changedKind = this.userState.readingGoal?.kind !== (DeepRead.Reading.goal(kind)?.key || "");
      this.userState.readingGoal = { kind: DeepRead.Reading.goal(kind)?.key || "", text: String(text).slice(0, 1000) };
      this._saveUserStateSoon();
      if (changedKind) { this._automaticHighlights = null; this.overlay.renderAllPages(); }
      if (notify) this._emit("reading");
    }

    needsReview(key) { return !!this.userState.readingIssues?.[key]; }

    /** Local, reader-authored flags belong to physical paragraphs, not mutable card groups. */
    setNeedsReview(key, needed) {
      const found = this._paragraphByKey(key);
      if (needed && !found) return false;
      const issues = { ...(this.userState.readingIssues || {}) };
      if (needed && !issues[key]) {
        const at = new Date().toISOString();
        issues[key] = { id: `${key}:${at}`, originalKey: key, createdAt: at,
          quote: found.paragraph.paragraphText || "",
          summary: this.paragraphSummary({ ...found.paragraph, pageIndex: found.page.pageIndex }) };
      }
      else if (!needed) delete issues[key];
      this.userState.readingIssues = issues;
      this._saveUserStateSoon();
      this.rail?.refresh();
      this._emit("review");
      return true;
    }

    readingIssuesList() {
      return Object.entries(this.userState.readingIssues || {}).map(([key, issue]) => {
        const found = this._paragraphByKey(key);
        return { ...issue, key, pageIndex: found?.page.pageIndex, paragraphIndex: found?.paragraph.paragraphIndex,
          summary: found ? this.paragraphSummary({ ...found.paragraph, pageIndex: found.page.pageIndex }) : issue.summary,
          note: this.paragraphNote(key), missing: !found };
      }).sort((a, b) => (a.pageIndex ?? Infinity) - (b.pageIndex ?? Infinity) || (a.paragraphIndex ?? Infinity) - (b.paragraphIndex ?? Infinity));
    }

    removeUnmappedReview(id) {
      this.userState.unmappedReadingIssues = (this.userState.unmappedReadingIssues || []).filter((issue) => issue.id !== id);
      this._saveUserStateSoon();
      this._emit("review");
    }

    get highlightDensity() {
      const d = this.userState.highlightDensity;
      return ["manual", "sparse", "standard", "detailed"].includes(d) ? d : "standard";
    }

    setHighlightDensity(value) {
      if (!["manual", "sparse", "standard", "detailed"].includes(value)) return;
      this.userState.highlightDensity = value;
      this._automaticHighlights = null;
      this._saveUserStateSoon();
      this.overlay.renderAllPages();
      this._emit("reading");
    }

    highlightLevel(point) {
      const manual = this.userState.pointImportance?.[point.id];
      if (manual !== undefined) return Number(manual);
      const data = this.data?.hierarchicalData;
      if (!this._automaticHighlights || this._highlightSelectionFor !== data) {
        this._highlightSelectionFor = data;
        this._automaticHighlights = DeepRead.Highlights.select(data, { density: this.highlightDensity,
          roleOf: (key) => this.paragraphRole(key), goal: this.userState.readingGoal?.kind });
      }
      return this._automaticHighlights.get(point.id) || 1;
    }

    _saveUserStateSoon() {
      clearTimeout(this._saveUserStateTimer);
      this._saveUserStateTimer = setTimeout(() => {
        DeepRead.Store.savePaper(this.key, this.item.id, { user_state: this.userState })
          .catch((e) => DeepRead.log("saving user state failed", String(e)));
      }, 500);
    }

    static paragraphKey(paragraph) {
      return `p_${paragraph.pageIndex}_${paragraph.paragraphIndex}`;
    }

    /** Paragraph summary with the user's inline edit applied. */
    paragraphSummary(paragraph) {
      const edit = this.userState.edits?.[DeepRead.Session.paragraphKey(paragraph)];
      return edit?.summary ?? paragraph.paragraphSummary ?? "";
    }

    paragraphNote(key) {
      return this.userState.notes?.[key]?.text || "";
    }

    pointLevel(point) {
      const override = this.userState.pointImportance?.[point.id];
      if (override !== undefined) return Number(override);
      if (point.importance_source === "model" || point.importance_level > 1) return Number(point.importance_level || 1);
      const data = this.data?.hierarchicalData;
      if (this._highlightData !== data || this._highlightExplanations !== this.explanations || !this._suggestedHighlights) {
        this._highlightData = data;
        this._highlightExplanations = this.explanations;
        this._suggestedHighlights = DeepRead.Highlights?.defaults(data, (key) => this.paragraphRole(key)) || new Set();
      }
      return this._suggestedHighlights.has(point.id) ? 2 : 1;
    }

    /**
     * Strip bulky per-character mappings before persisting; overlays only need rects.
     */
    static compactHierarchicalData(hierarchicalData) {
      return (hierarchicalData || []).map((page) => ({
        pageIndex: page.pageIndex,
        paragraphs: (page.paragraphs || []).map((p) => ({
          paragraphIndex: p.paragraphIndex,
          paragraphType: p.paragraphType,
          paragraphText: p.paragraphText,
          typography: p.typography,
          translationLayout: p.translationLayout,
          translationLayoutVersion: p.translationLayoutVersion,
          continuation: p.continuation,
          continuationChecked: p.continuationChecked === true,
          paragraphSummary: p.paragraphSummary,
          minerUid: p.minerUid,
          importance_level: p.importance_level,
          bbox: p.bbox,
          rects: p.rects,
          sentences: (p.sentences || []).map((s) => ({ id: s.id, sentenceIndex: s.sentenceIndex, text: s.text, rects: s.rects })),
          points: (p.points || []).map((pt) => ({
            id: pt.id,
            pointIndex: pt.pointIndex,
            sentenceIndices: pt.sentenceIndices,
            summary: pt.summary,
            translation: pt.translation,
            rects: pt.rects,
            importance_level: pt.importance_level,
            importance_source: pt.importance_source,
          })),
        })),
      }));
    }
  };
})();
