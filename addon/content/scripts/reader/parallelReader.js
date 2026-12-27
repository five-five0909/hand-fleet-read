/* Facing-page translation in Zotero. Both sheets use the same PDF.js viewport,
 * original raster and scale. Only translated text frames are repainted.
 * License: AGPL-3.0-or-later */
(function () {
  const tr = (zh, en) => DeepRead.bilingual(zh, en);
  const h = (doc, tag, cls, text) => DeepRead.util.h(doc, tag, { class: cls }, text);
  const raw = (obj) => obj?.wrappedJSObject || obj;
  const slotFor = (page, language, suffix = "") => `page:${page}:${language}${suffix}`;
  const PLAN = DeepRead.ParallelPage;

  const { project, orientation, materialize } = DeepRead.ParallelInk;

  // Sample the paper immediately outside a source line. Keep irregular picture
  // backgrounds intact; those units are available in the page's transcript.
  function paperColor(pixels, r, kx, ky) {
    const colors = new Map();
    for (const dy of [-0.6, r.height + 0.6]) for (const fraction of [0, 0.2, 0.4, 0.6, 0.8, 1]) {
      const x = Math.max(0, Math.min(pixels.width - 1, Math.round((r.left + r.width * fraction) * kx)));
      const y = Math.max(0, Math.min(pixels.height - 1, Math.round((r.top + dy) * ky)));
      const index = 4 * (y * pixels.width + x);
      const rgb = pixels.data.slice(index, index + 3);
      const key = Array.from(rgb, (n) => n >> 4).join(",");
      if (!colors.has(key)) colors.set(key, { count: 0, rgb });
      colors.get(key).count++;
    }
    const best = [...colors.values()].sort((a, b) => b.count - a.count)[0];
    return best.count >= 7 ? best.rgb : null;
  }

  /**
   * Sends translation requests, at most `limit` at a time. `gate` belongs to a task in the task list:
   * it holds requests back while the queue is paused and knows what is still being waited for.
   */
  /** The strips between the printed lines of one passage. Tips of letters reach into them. */
  function lineGaps(rects, angle) {
    if (angle !== 0 || rects.length < 2) return [];
    const lines = [...rects].sort((a, b) => a.top - b.top), gaps = [];
    for (const [i, below] of lines.entries()) {
      const above = lines.slice(0, i).reverse().find((r) => r.left < below.left + below.width && r.left + r.width > below.left);
      if (!above) continue;
      const top = above.top + above.height, height = below.top - top;
      if (height <= 0 || height > Math.min(above.height, below.height) * 0.8) continue;
      const left = Math.min(above.left, below.left);
      gaps.push({ left, top, width: Math.max(above.left + above.width, below.left + below.width) - left, height, of: rects.indexOf(below) });
    }
    return gaps;
  }

  function translationTransport(limit, signal, gate = null) {
    let slots = limit;
    const config = DeepRead.prefs.llmConfig();
    const waiting = [];
    const signature = translationSignature();
    return async (options) => {
      if (slots) slots--;
      else await new Promise((resolve) => waiting.push(resolve));
      let sent = null;
      try {
        await gate?.wait(signal);
        if (signal.aborted) throw Object.assign(new Error("Aborted"), { name: "AbortError" });
        if (signature !== translationSignature()) throw Object.assign(new Error(tr(
          "翻译设置已更改，请重新开始翻译。", "Translation settings changed. Restart translation.")), { settingsChanged: true, noRetry: true });
        sent = gate?.begin();
        return await DeepRead.LLM.complete({ ...options, config });
      } finally {
        if (sent) gate.end(sent);
        const next = waiting.shift();
        if (next) next();
        else slots++;
      }
    };
  }

  /** Collects failed pages. One bad page does not end the run; a cause that hits every page does. */
  function failureLog() {
    const log = { pages: [], error: null, stop: null };
    let inARow = 0;
    log.ok = () => { inARow = 0; };
    log.add = (page, error) => {
      log.pages.push(page);
      if (!log.error || (log.error.incomplete && !error.incomplete)) log.error = error;
      if (error.incomplete) return;
      const cause = DeepRead.util.describeError(error);
      const everywhere = error.settingsChanged || cause.hold || cause.kind === "closed";
      if (everywhere || ++inARow >= 3) log.stop ||= { page, error, everywhere };
    };
    return log;
  }

  const batchLimits = () => DeepRead.LLM.batchLimits(DeepRead.prefs.llmConfig());

  // What makes a translation distinct when the cache is split by model and prompt.
  function translationSignature() {
    const cfg = DeepRead.prefs.llmConfig();
    const prompt = DeepRead.TranslationPrompts.template(DeepRead.prefs.get("translation.promptPreset"));
    const parts = [cfg.baseURL, cfg.model, cfg.temperature, cfg.jsonMode, prompt];
    if (cfg.reasoningEffort) parts.push(cfg.reasoningEffort);
    return JSON.stringify(parts);
  }

  DeepRead.ParallelReader = class ParallelReader {
    constructor(session) {
      this.session = session;
    }

    static async computeCacheSuffix() {
      if (DeepRead.prefs.get("cache.separateModels") !== true) return "";
      return ":profile:" + await DeepRead.ParallelExport.digest(translationSignature());
    }

    get translationScope() {
      return this.session.userState.translationScope || { figures: true, tables: true };
    }

    async setTranslationScope(scope) {
      const before = this.translationScope;
      if (before.figures === scope.figures && before.tables === scope.tables) return;
      this.session.userState.translationScope = scope;
      this.session._saveUserStateSoon();
      const native = this.native;
      if (!native?.ready) return;
      native.clearPages();
      await this.showPage(native.active ?? this.pageIndex, null, true);
      native.schedule();
    }

    // Older deep-read layouts must not suppress explicitly selected OCR.
    get legacyData() {
      return DeepRead.prefs.parserConfig().provider === "mineru" ? this.session.data : null;
    }

    async readSignature() {
      const signature = translationSignature();
      const suffix = this.cacheMode ? ":profile:" + await DeepRead.ParallelExport.digest(signature) : "";
      if (this.cacheMode !== !!suffix || signature !== translationSignature()) return false;
      this.cacheSignature = signature;
      this.cacheSuffix = suffix;
      return true;
    }

    // ---- The paper's cache (services/paperCache.js) ----
    /** Finds the paper this PDF belongs to and loads what was saved for it, from any copy of it. */
    async loadPaper(fingerprint, language) {
      const key = JSON.stringify([fingerprint, language, this.cacheSuffix || "", DeepRead.prefs.get("cache.revision") || "",
        DeepRead.prefs.get("cache.shareByFingerprint") !== false, DeepRead.RangeParser.layoutKey()]);
      if (this.paper?.key === key) return this.paper.promise;
      const load = async () => {
        const id = fingerprint ? await DeepRead.Papers.identify(this.session, fingerprint) : "";
        // Not awaited: the page shows at once and reloads if the cloud has something newer.
        void DeepRead.AutoSync?.opened(id);
        if (fingerprint) await this.mendPaper(fingerprint, language).catch((error) => DeepRead.log("Joined sentences not checked", String(error)));
        const provider = DeepRead.RangeParser.layoutKey();
        const [entries, layouts] = fingerprint ? await Promise.all([
          DeepRead.Papers.translations(id, fingerprint, language, this.cacheSuffix || ""),
          DeepRead.Papers.layouts(id, this.session.key, fingerprint, provider)
        ]) : [[], []];
        return { id, library: PLAN.library(entries), layouts };
      };
      const promise = load().catch((error) => {
        DeepRead.log("Paper cache unavailable", String(error));
        return { id: "", library: null, layouts: [] };
      });
      const paper = this.paper = { key, promise };
      const loaded = await promise;
      if (this.paper === paper) Object.assign(paper, loaded);
      return loaded;
    }

    /** Sentences lost between two pages by earlier versions: brought back, or shown as still to translate. */
    async mendPaper(fingerprint, language) {
      if (this.book || this.pageJob) return;
      const suffix = this.cacheSuffix || "", { key } = this.session;
      const pages = await DeepRead.Store.joinedPages(key, fingerprint, language + suffix);
      if (!pages.size) return;
      const rowsOf = (data) => (Array.isArray(data) ? data : data.translations || []);
      const changed = PLAN.bridge.mend(new Map([...pages].map(([index, data]) => [index, rowsOf(data)])), { before: Date.now() - 600000 });
      const lost = {};
      for (const [index, rows] of changed) {
        await DeepRead.Store.mergeComparisonTranslations(key, fingerprint, slotFor(index, language, suffix), rows, pages.get(index));
        if (rows.some((row) => row.lost)) lost[index] = false;
      }
      if (Object.keys(lost).length && this.count) await DeepRead.Store.markPages(key, fingerprint, language, suffix, this.count, lost);
      if (changed.size) DeepRead.log("Joined sentences checked", `${changed.size} page(s) corrected`);
    }

    /**
     * Uses a layout already saved for this paper instead of parsing the page again. The result is
     * put into `partials` like a freshly parsed page. `redo`: the page is being redone with the
     * current parser, so only layouts of that parser count.
     */
    async reuseLayouts(pages, partials, { redo = false } = {}) {
      const sources = this.paper?.layouts;
      if (!sources?.length || this.legacyData?.contentList?.length) return;
      const own = DeepRead.RangeParser.layoutKey();
      for (const page of pages) {
        const wanted = redo ? "" : page.saved?.layout || "";
        const current = partials.get(page.index);
        if (wanted === "builtin") continue;
        if (current && !current.fallback && (!wanted || wanted === (current.provider || own))) continue;
        // The page already has its own layout from the current parser.
        if (!wanted && this.parsed?.provider === own && !this.parsed.fallback && !this.parsed.legacy) continue;
        const found = DeepRead.Papers.layoutFor(sources, page, { count: this.count, wanted, only: redo ? own : "" });
        if (found && !(wanted && wanted === own && this.parsed?.provider === own)) partials.set(page.index, { ...found, follow: !!wanted });
      }
    }

    /** Layouts for these pages that need no parsing: this file's own pages, then the paper's other copies. */
    async collectLayouts(reference, indices, { redo = false } = {}) {
      const sources = this.paper?.layouts?.length;
      if (!sources && !this.needsDocumentParse() && !this.parsed?.legacy && !this.parsed?.fallback) return null;
      const partials = await this.partialLayouts(reference);
      const own = DeepRead.RangeParser.layoutKey();
      if (redo) for (const index of indices) if ((partials.get(index)?.provider || own) !== own) partials.delete(index);
      if (!sources) return partials;
      const pdf = this.session.pdfAdapter().pdfDocument;
      for (const index of indices) {
        const [data, saved] = await Promise.all([
          pdf.getPageData({ pageIndex: index }),
          redo ? null : DeepRead.Store.comparisonData(this.session.key, reference.fingerprint, slotFor(index, reference.language, this.cacheSuffix))
        ]);
        await this.reuseLayouts([{ index, chars: data.chars || [], view: data.viewBox || reference.view, saved }], partials, { redo });
      }
      return partials;
    }

    /** Saves passages taken over from another copy as this page's own. */
    async keepAdopted(page) {
      const list = page.adopted;
      if (!list?.length || !page.fingerprint) return;
      page.adopted = null;
      try {
        const at = new Map(list.map((item) => [item.unit, item.at]));
        const units = page.units.filter((unit) => at.has(unit));
        const saved = await DeepRead.Store.mergeComparisonTranslations(this.session.key, page.fingerprint,
          slotFor(page.index, page.language, this.cacheSuffix), PLAN.records(units).map((row, i) => ({ ...row, at: at.get(units[i]) })), page.saved);
        if (saved) page.saved = saved;
      } catch (error) { DeepRead.log("Could not keep reused translations", String(error)); }
    }

    /** Records whether this page is fully translated, for the task list and the library menu. */
    async markPage(page) {
      const complete = page.bibliographyOnly || !page.units.some((u) => !u.translation);
      await DeepRead.Store.markPages(this.session.key, page.fingerprint, page.language, this.cacheSuffix, this.count,
        { [page.index]: complete && (page.units.some((u) => u.translation) ? page.units.length : 0) })
        .catch((error) => DeepRead.log("Could not record the page state", String(error)));
      return complete;
    }

    setStatus(text, tone = "") {
      if (!this.status) return;
      this.status.textContent = text;
      if (tone) this.status.dataset.tone = tone;
      else delete this.status.dataset.tone;
    }

    emitStage(page, step, detail = "", extra = {}) {
      const total = this.count || 0;
      const prefix = page && Number.isInteger(page.index)
        ? (total ? tr(`第 ${page.index + 1}/${total} 页`, `Page ${page.index + 1}/${total}`) : tr(`第 ${page.index + 1} 页`, `Page ${page.index + 1}`))
        : "";
      const text = [prefix, detail].filter(Boolean).join(" · ");
      const event = { pageIndex: page?.index, totalPages: total, step, detail, text, at: Date.now(), ...extra };
      this.stageLog ??= [];
      this.stageLog.push(event);
      if (this.stageLog.length > 40) this.stageLog.shift();
      if (text && this.status) this.status.textContent = text;
      this._onStage?.(event);
    }

    // The ticked models and the reasoning level of the one in use.
    fillModelPicks() {
      if (!this.modelPick) return;
      const { model } = DeepRead.prefs.llmConfig();
      const options = DeepRead.prefs.modelOptions();
      const fill = (select, rows, value) => {
        select.textContent = "";
        for (const [key, label] of rows) {
          const option = h(this.doc, "option", "", label);
          option.value = key;
          select.append(option);
        }
        select.value = value;
      };
      const models = DeepRead.prefs.enabledModels();
      fill(this.modelPick, models.map((id) => {
        const size = DeepRead.LLM.formatTokens(options[id]?.context || options[id]?.detected);
        return [id, size ? `${id} · ${size}` : id];
      }), model);
      this.modelPick.hidden = !models.length;
      const activeSize = DeepRead.LLM.formatTokens(options[model]?.context || options[model]?.detected);
      this.modelPick.title = activeSize ? `${model} (${activeSize})` : model;
      const effort = options[model]?.effort || "";
      fill(this.effortPick, ["", ...DeepRead.LLM.EFFORTS].map((level) =>
        [level, tr("思考：", "Reasoning: ") + DeepRead.LLM.effortLabel(level)]), effort);
      this.effortPick.hidden = !model;
      this.effortPick.title = model
        ? tr(`${model} · 思考强度：${DeepRead.LLM.effortLabel(effort)}`, `${model} · Reasoning: ${DeepRead.LLM.effortLabel(effort)}`)
        : "";
    }

    async useModel(model, patch) {
      // A running job reads the model per request, so it must not change underneath it.
      if (this.book || this.exportJob || this.pageJob || this.page?.busy) return this.fillModelPicks();
      this.prefetchJob?.abort();
      this.prefetchJob = null;
      this._writingPrefs = true;
      try {
        DeepRead.prefs.useModel(model, patch);
      } finally {
        this._writingPrefs = false;
      }
      this.fillModelPicks();
      if (this.cacheMode) {
        if (!await this.readSignature()) return;
        const native = this.native;
        if (native?.ready) {
          this.termCache = null;
          native.clearPages();
          await this.showPage(native.active ?? this.pageIndex, null, true);
          native.schedule();
        }
      }
      if (this.root) {
        this.setStatus(
          patch && "effort" in patch
            ? tr(`思考强度：${DeepRead.LLM.effortLabel(patch.effort)}（${model}）`,
              `Reasoning: ${DeepRead.LLM.effortLabel(patch.effort)} (${model})`)
            : tr(`翻译模型：${model}`, `Translation model: ${model}`),
          "ok"
        );
      }
    }

    schedulePrefSync() {
      if (!this.root || this._writingPrefs) return;
      clearTimeout(this._prefSyncTimer);
      this._prefSyncTimer = setTimeout(() => {
        this._prefSyncTimer = 0;
        this.syncExternalPrefs().catch((error) => DeepRead.log("Preference sync failed", String(error)));
      }, 60);
    }

    syncGoogleButton() {
      if (!this.googleButton) return;
      const on = DeepRead.prefs.get("reading.googleTypography") === true;
      this.googleButton.setAttribute("aria-pressed", String(on));
      this.googleButton.textContent = on ? tr("谷歌排版：开", "Google style: on") : tr("谷歌排版", "Google style");
    }

    async applyTypographyChange(announce = false) {
      if (!this.root) return;
      this.syncGoogleButton();
      const native = this.native;
      const profile = await DeepRead.PaperStyles.resolve(this.session);
      if (!this.root || this.native !== native) return;
      if (this.native?.pages?.size) {
        const visible = this.native.wanted || new Set();
        for (const [idx, s] of [...native.pages]) {
          if (!s?.page?.units || s.controller.signal.aborted) continue;
          s.page.styleProfile = profile;
          // Repaint visible pages immediately; drop off-screen cached pages so
          // they re-compose lazily in the new typography style on demand.
          if (!visible.has(idx) && s !== this.surface) {
            this.native.pages.delete(idx);
            this.releaseSurface(s);
            continue;
          }
          if (s.page.units.some((u) => u.translation)) {
            await this.ensureSurfaceRaster(s);
            if (!this.root || this.native !== native) return;
            if (s.controller.signal.aborted) continue;
          }
          this.paintSurface(s);
        }
      } else if (this.page) {
        this.page.styleProfile = profile;
        if (this.page.units?.some((u) => u.translation) && this.surface) {
          await this.ensureSurfaceRaster(this.surface);
          if (!this.root) return;
        }
        this.paint();
      }
      if (announce) {
        const on = DeepRead.prefs.get("reading.googleTypography") === true;
        this.setStatus(
          on
            ? tr("已开启谷歌文档柔和排版（无衬线 · 柔和灰墨 · 0.03em 字距）", "Google Docs quiet typography enabled")
            : tr("已切回默认学术印刷排版（黑体标题 · 宋体正文）", "Switched back to academic print typography"),
          "ok"
        );
      }
    }

    async toggleGoogleTypography() {
      if (this.book || this.exportJob || this.page?.busy) return;
      const next = DeepRead.prefs.get("reading.googleTypography") !== true;
      this._googleTypography = next;
      this._writingPrefs = true;
      try {
        DeepRead.prefs.set("reading.googleTypography", next);
      } finally {
        this._writingPrefs = false;
      }
      await this.applyTypographyChange(true);
    }

    async syncExternalPrefs() {
      if (!this.root || this._writingPrefs) return;
      const activeEl = this.doc?.activeElement;
      if (activeEl !== this.modelPick && activeEl !== this.effortPick) this.fillModelPicks();
      this.syncGoogleButton();
      if (DeepRead.prefs.get("reading.prefetchNext") !== true && this.prefetchJob) {
        this.prefetchJob.abort();
        this.prefetchJob = null;
      }
      if (this.book || this.exportJob || this.pageJob || this.page?.busy) {
        this._deferredPrefs = true;
        return;
      }
      const nextCacheMode = DeepRead.prefs.get("cache.separateModels") === true;
      const nextShare = DeepRead.prefs.get("cache.shareByFingerprint") !== false;
      const nextRev = String(DeepRead.prefs.get("cache.revision") || "");
      const nextTypography = DeepRead.prefs.get("reading.googleTypography") === true;
      const nextSignature = translationSignature();
      const nextLayout = DeepRead.RangeParser.layoutKey();
      const nextLanguage = DeepRead.prefs.language();
      const cacheInvalidated = nextRev !== this._cacheRevision || nextShare !== this._cacheShare;
      const typographyChanged = nextTypography !== this._googleTypography;
      const needsReload = cacheInvalidated || nextCacheMode !== this.cacheMode ||
        (nextCacheMode && nextSignature !== this.cacheSignature) ||
        (!!this.page && (this.page.layoutKey !== nextLayout || this.page.language !== nextLanguage));
      this.cacheMode = nextCacheMode;
      this._cacheShare = nextShare;
      this._cacheRevision = nextRev;
      this._googleTypography = nextTypography;
      if (needsReload) {
        this.prefetchJob?.abort();
        this.prefetchJob = null;
      }
      const native = this.native;
      if (!await this.readSignature() || !this.root || this.native !== native) return;
      if (needsReload && this.native?.ready) {
        if (cacheInvalidated) {
          this.parsed = null;
          this.scopedParse = null;
        }
        this.termCache = null;
        this.native.clearPages();
        await this.showPage(this.native.active ?? this.pageIndex, null, true);
        native.schedule();
      } else if (typographyChanged) {
        await this.applyTypographyChange(false);
      } else if (this.page) {
        this.updateStatus();
        if (this.autoEnabled) this.queueAuto();
      }
    }

    async open(trigger) {
      if (this.root) {
        this.close();
        return;
      }
      await this.session.init();
      if (this.root || !this.session.overlay.attached) return;
      const { readerDoc: doc, app } = this.session.overlay;
      this.doc = doc;
      this.trigger = trigger;
      this.cacheMode = DeepRead.prefs.get("cache.separateModels") === true;
      this._cacheShare = DeepRead.prefs.get("cache.shareByFingerprint") !== false;
      this._cacheRevision = String(DeepRead.prefs.get("cache.revision") || "");
      this._googleTypography = DeepRead.prefs.get("reading.googleTypography") === true;
      if (!await this.readSignature() || this.root || !this.session.overlay.attached || this.session.destroyed) return;
      this.count = app.pdfDocument.numPages;
      const sheet=DeepRead.util.readyStylesheet(
        doc,
        "chrome://deepread/content/styles/parallel.css",
        "deepread-parallel-css"
      );
      const host = doc.getElementById("split-view");
      const root = (this.root = h(doc, "section", "deepread-parallel dr-native-tools"));
      root.id = "deepread-native-controls";
      // Keep the command bar out of Zotero's flex split on its first layout.
      Object.assign(root.style,{position:"absolute",inset:"0 0 auto"});
      root.setAttribute("aria-label", tr("原版对照", "Parallel reading"));
      const bar = h(doc, "div", "dr-parallel-bar");
      const actionsRow = h(doc, "div", "dr-bar-actions");
      const metaRow = h(doc, "div", "dr-bar-meta");
      const sep = () => {
        const s = h(doc, "span", "dr-bar-sep");
        s.setAttribute("aria-hidden", "true");
        actionsRow.append(s);
      };
      const button = (parent, cls, label, action) => {
        const b = h(doc, "button", cls, label);
        b.type = "button";
        b.addEventListener("click", action);
        parent.append(b);
        return b;
      };
      this.status = h(doc, "span", "dr-parallel-status");
      this.status.setAttribute("role", "status");
      this.status.addEventListener("pointerenter", () => { this.status.title = this.status.textContent; });
      metaRow.append(this.status);
      this.progress = h(doc, "progress", "dr-translation-progress");
      this.progress.setAttribute("aria-label", tr("翻译进度", "Translation progress"));
      this.progressText = h(doc, "span", "dr-progress-text");
      this.progress.hidden = this.progressText.hidden = true;
      metaRow.append(this.progress, this.progressText);
      this.viewMode = h(doc, "select", "dr-parallel-mode");
      this.viewMode.setAttribute("aria-label", tr("阅读视图", "Reading view"));
      for (const [mode, label] of [
        ["original", tr("原文", "Original")],
        ["translated", tr("译文", "Translation")],
        ["parallel", tr("对照", "Comparison")]
      ]) {
        const option = h(doc, "option", "", label);
        option.value = mode;
        this.viewMode.append(option);
      }
      const savedView = DeepRead.prefs.get("reading.defaultView");
      const initialView = savedView === "translated" ? "translated" : "parallel";
      this.viewMode.value = initialView;
      this.viewMode.title = tr("切换原文、译文或双栏对照；按住 Alt 键可在译文页临时透视英文原稿。",
        "Switch between Original, Translation, and Comparison; hold Alt to peek at the original PDF.");
      this.viewMode.disabled = true;
      this.viewMode.addEventListener("change", () => {
        if (this.viewMode.value === "translated" || this.viewMode.value === "parallel") {
          DeepRead.prefs.set("reading.defaultView", this.viewMode.value);
        }
        this.native?.setMode(this.viewMode.value);
      });
      actionsRow.append(this.viewMode);
      this.googleButton = button(actionsRow, "dr-parallel-google", tr("谷歌排版", "Google style"), () =>
        this.toggleGoogleTypography());
      this.googleButton.title = tr("按 Google Docs / Quiet Notes 规范美化译文排版（统一无衬线、柔和灰墨、0.03em 字距、舒展行距）；即时生效，无需重译。",
        "Apply Google Docs / Quiet Notes quiet sans typography (soft charcoal ink, 0.03em tracking, airy leading) without retranslating.");
      this.syncGoogleButton();
      this.googleButton.disabled = true;
      this.modelPick = h(doc, "select", "dr-parallel-model");
      this.modelPick.setAttribute("aria-label", tr("翻译模型", "Translation model"));
      this.modelPick.addEventListener("change", () => this.useModel(this.modelPick.value));
      this.effortPick = h(doc, "select", "dr-parallel-effort");
      this.effortPick.setAttribute("aria-label", tr("思考强度", "Reasoning effort"));
      this.effortPick.addEventListener("change", () =>
        this.useModel(DeepRead.prefs.llmConfig().model, { effort: this.effortPick.value }));
      this.fillModelPicks();
      this.modelPick.disabled = this.effortPick.disabled = true;
      // Settings may have changed in the preferences window since the bar was built.
      bar.addEventListener("pointerenter", () => {
        if (!bar.contains(doc.activeElement)) this.fillModelPicks();
      });
      this._prefObservers = [];
      if (typeof Zotero !== "undefined" && Zotero.Prefs?.registerObserver) {
        const watched = [
          "llm.model", "llm.models", "llm.modelOptions", "llm.profiles", "llm.activeProfile",
          "llm.baseURL", "llm.temperature", "llm.jsonMode",
          "cache.separateModels", "cache.shareByFingerprint", "cache.revision",
          "reading.prefetchNext", "reading.googleTypography", "translation.promptPreset",
          "translation.prompt.academic", "translation.prompt.faithful", "translation.prompt.fluent", "translation.prompt.custom",
          "parser.provider", "parser.paddleModel", "language"
        ];
        for (const key of watched) {
          this._prefObservers.push(Zotero.Prefs.registerObserver(`deepread.${key}`, () => this.schedulePrefSync()));
        }
      }
      actionsRow.append(this.modelPick, this.effortPick);
      sep();
      this.pageButton = button(actionsRow, "dr-parallel-translate", tr("翻译本页", "Translate page"), () => {
        if (this.pageJob) {
          this.setAuto(false);
          this.pageJob.abort();
        } else this.translatePage();
      });
      this.pageButton.disabled = true;
      this.autoButton = button(actionsRow, "dr-parallel-auto", tr("跟随翻译", "Auto-translate"), () =>
        this.setAuto(!this.autoEnabled));
      this.autoButton.title = tr("停留在当前页后自动补译，可能调用付费模型和解析服务。退出对照时关闭。",
        "Translate after pausing on a page. Model and parser charges may apply. Resets on closing.");
      this.autoButton.setAttribute("aria-pressed", "false");
      this.autoButton.disabled = true;
      this.bookButton = button(actionsRow, "dr-parallel-book", tr("翻译全文", "Translate all pages"), () => {
        if (this.exportJob) this.exportJob.abort();
        else this.translateAll();
      });
      this.bookButton.disabled = true;
      this.bookButton.title = tr(
        "英译中时按论文统一术语，补译缺失或用词不一致的段落",
        "For Chinese, choose paper-specific terms and translate missing or inconsistent passages"
      );
      this.retryParse = button(actionsRow, "dr-parallel-reparse", tr("重试解析服务", "Retry parser"), () =>
        this.translatePage(true)
      );
      this.retryParse.hidden = true;
      sep();
      this.retranslateButton = button(actionsRow, "dr-parallel-retranslate", tr("重新翻译…", "Retranslate…"), () =>
        DeepRead.TranslationOptions.open(this, { retranslate: true })
      );
      this.retranslateButton.disabled = true;
      this.reviewButton = button(actionsRow, "dr-parallel-review", tr("校译", "Review"), () =>
        DeepRead.TranslationReview?.open(this)
      );
      this.reviewButton.title = tr("修订本页单段译文或管理个人术语表（修改后锁定不被覆盖）",
        "Edit a passage on this page or manage your personal glossary");
      this.reviewButton.disabled = true;
      this.exportControl = button(actionsRow, "dr-parallel-export", tr("页码与导出…", "Pages and export…"), () =>
        DeepRead.TranslationOptions.open(this)
      );
      this.exportControl.disabled = true;
      this.restoreButton = button(actionsRow, "dr-cache-restore", tr("恢复本页备份", "Restore page backup"), () => this.restorePageBackup());
      this.restoreButton.title = tr("恢复最近一次重译前的本页译文；当前页译文将被替换。", "Replace this page with its latest pre-retranslation backup.");
      this.restoreButton.hidden = true;
      const tail = h(doc, "span", "dr-bar-tail");
      this.settingsButton = button(tail, "dr-parallel-settings", "⚙", () => {
        try {
          if (typeof Zotero !== "undefined" && Zotero.Utilities?.Internal?.openPreferences) {
            Zotero.Utilities.Internal.openPreferences(DeepRead.prefPaneID);
          }
        } catch (error) {
          DeepRead.log("Could not open preferences", String(error));
        }
      });
      this.settingsButton.title = tr("打开 hand-fleet-read 设置", "Open hand-fleet-read settings");
      this.settingsButton.setAttribute("aria-label", this.settingsButton.title);
      this.back = button(tail, "dr-parallel-close", tr("退出对照", "Close comparison"), () => this.close());
      actionsRow.append(tail);
      bar.append(actionsRow, metaRow);
      root.append(bar);
      host.append(root);
      host.classList.add("dr-native-active");
      this.barObserver = new doc.defaultView.ResizeObserver(() =>
        host.style.setProperty("--dr-native-bar", root.offsetHeight + "px")
      );
      this.barObserver.observe(root);
      host.style.setProperty("--dr-native-bar", root.offsetHeight + "px");
      this.status.textContent = tr("正在打开原生对照…", "Opening parallel views…");
      this.session._emit("comparison");
      const native = (this.native = new DeepRead.NativeParallelView(this));
      try {
        await sheet;
        if(this.native!==native)return;
        await native.open();
        if (this.root && this.native === native) {
          this.viewMode.disabled = false;
          if (this.viewMode.value !== "parallel") native.setMode(this.viewMode.value);
          await this.showPage(native.active ?? app.pdfViewer.currentPageNumber - 1, null, true);
        }
      } catch (error) {
        if (this.native === native) this.close();
        throw error;
      }
    }

    close(navigate = true, restore = true) {
      if (!this.root) return;
      DeepRead.AutoSync?.closed(this.page?.fingerprint);
      this.setAuto(false);
      clearTimeout(this._prefSyncTimer);
      this._prefSyncTimer = 0;
      this._deferredPrefs = false;
      for (const id of this._prefObservers?.splice(0) || []) {
        try { Zotero.Prefs.unregisterObserver(id); } catch {}
      }
      this.pageJob?.abort();
      this.pageJob = null;
      this.autoJob = null;
      this.prefetchJob?.abort();
      this.prefetchJob = null;
      this.optionsDialog?.close();
      this.passageDialog?.close();
      this.reviewDialog?.close();
      this.book?.abort();
      this.book = null;
      this.exportJob?.abort();
      this.exportJob = null;
      this.native?.close(restore);
      this.native = null;
      this.releaseSurface(this.exportSurface);
      this.exportSurface = null;
      this.barObserver?.disconnect();
      const host = this.root.parentNode;
      host?.classList.remove("dr-native-active");
      host?.style.removeProperty("--dr-native-bar");
      this.root.remove();
      this.root = null;
      this.surface = null;
      this.page = null;
      this.source = null;
      this.target = null;
      this.scopedParse = null;
      this.termCache = null;
      this.paper = null;
      this.controller = null;
      this.following = null;
      this.doc.getElementById("deepread-parallel-css")?.remove();
      if (navigate) this.trigger?.focus({ preventScroll: true });
      this.trigger = null;
      this.session._emit("comparison");
    }

    alive(token) {
      return this.root && this.controller === token && !token?.signal.aborted;
    }

    makeSurface(doc, index, rotation) {
      const host = h(doc, "div", "dr-native-page"),
        stage = h(doc, "div", "dr-parallel-stage");
      // PDF.js installs its embedded fonts in the source iframe.
      const source = { canvas: h(this.session.overlay.pdfDoc, "canvas") };
      const target = { stage, canvas: h(doc, "canvas") };
      source.canvas.width = source.canvas.height = target.canvas.width = target.canvas.height = 0;
      host.append(stage);
      const extra = h(doc, "div", "dr-parallel-extra");
      return {
        index,
        rotation,
        doc,
        host,
        source,
        target,
        extra,
        controller: new AbortController(),
        session: this.session
      };
    }

    releaseSurface(surface) {
      if (!surface) return;
      surface.controller.abort();
      if (!Components.utils.isDeadWrapper(surface.doc)) {
        DeepRead.ParallelDetail.release(surface.page);
        surface.host.remove();
        surface.extra.replaceChildren();
        surface.source.canvas.width =
          surface.source.canvas.height =
          surface.target.canvas.width =
          surface.target.canvas.height =
            0;
      }
      surface.page = null;
    }

    followPage(index) {
      if (this.following === index || this.book || this.exportJob || this.page?.busy) return;
      this.following = index;
      this.showPage(index, null, true)
        .catch((error) => {
          if (this.root && this.native?.active === index)
            this.status.textContent = DeepRead.util.formatError(error);
        })
        .finally(() => {
          if (this.following === index) this.following = null;
        });
    }

    async showPage(index, exportJob = null, fromViewer = false) {
      if (
        !this.root ||
        !Number.isInteger(index) ||
        index < 0 ||
        index >= this.count ||
        (this.exportJob && this.exportJob !== exportJob)
      )
        return;
      let s;
      if (exportJob) {
        this.releaseSurface(this.exportSurface);
        s = this.exportSurface = this.makeSurface(
          this.doc,
          index,
          this.session.overlay.app.pdfViewer.pagesRotation || 0
        );
        s.host.classList.add("dr-native-print-work");
        this.doc.body.append(s.host);
        const abort = () => s.controller.abort();
        exportJob.signal.addEventListener("abort", abort, { once: true });
        try {
          await this.compose(s, { forExport: true });
        } finally {
          exportJob.signal.removeEventListener("abort", abort);
        }
      } else {
        const native = this.native;
        if (!native?.ready) return;
        if (!fromViewer) native.navigate(index);
        if (this.book || this.page?.busy) return;
        if (this.pageIndex !== index || !this.surface?.page) {
          if (this.prefetchJob) {
            this.prefetchJob.abort();
            this.prefetchJob = null;
          }
          this.pageButton.disabled =
            this.bookButton.disabled =
            this.retryParse.disabled =
            this.retranslateButton.disabled =
            this.exportControl.disabled =
            this.restoreButton.disabled =
              true;
          if (this.reviewButton) this.reviewButton.disabled = true;
          if (this.googleButton) this.googleButton.disabled = true;
          if (this.modelPick) this.modelPick.disabled = this.effortPick.disabled = true;
          this.setStatus(tr(`正在显示第 ${index + 1} 页…`, `Loading page ${index + 1}…`), "busy");
        }
        s = await native.ensure(index);
        if (native !== this.native || native.active !== index || this.book || this.exportJob) return;
      }
      if (!s?.page?.units || s.controller.signal.aborted || !this.root) return;
      this.surface = s;
      this.controller = s.controller;
      this.pageIndex = index;
      this.page = s.page;
      this.source = s.source;
      this.target = s.target;
      this.extra = s.extra;
      if (!exportJob) {
        this.updateStatus();
        this.queueAuto();
      }
      return s;
    }

    releaseSourceRaster(surface) {
      if (!surface?.source?.canvas || surface._rasterPromise) return;
      if (surface.source.canvas.width || surface.source.canvas.height) {
        surface.source.canvas.width = surface.source.canvas.height = 0;
      }
      if (surface.page) surface.page.rasterReady = false;
    }

    async ensureSurfaceRaster(surface, { forExport = false } = {}) {
      const page = surface?.page;
      if (!page || surface.controller.signal.aborted) return false;
      const bitmap = surface.source.canvas;
      const targetScale = forExport
        ? Math.min(2, 4096 / Math.max(page.width, page.height), Math.sqrt(4500000 / (page.width * page.height)))
        : Math.min(1.5, 3072 / Math.max(page.width, page.height), Math.sqrt(2600000 / (page.width * page.height)));
      if (surface._rasterPromise) {
        const ok = await surface._rasterPromise;
        if (!ok || !forExport || surface.controller.signal.aborted) return ok && !surface.controller.signal.aborted;
      }
      if (page.rasterReady && bitmap.width > 0 && bitmap.height > 0 && (!forExport || (page.rasterScale || 0) >= targetScale - 0.01)) {
        return true;
      }
      const job = (async () => {
        const signal = surface.controller.signal;
        bitmap.width = Math.max(1, Math.ceil(page.width * targetScale));
        bitmap.height = Math.max(1, Math.ceil(page.height * targetScale));
        const task = page.renderInto(bitmap, targetScale);
        const cancel = () => task.cancel();
        signal.addEventListener("abort", cancel, { once: true });
        try {
          await task.promise;
        } finally {
          signal.removeEventListener("abort", cancel);
        }
        if (signal.aborted) return false;
        page.rasterScale = targetScale;
        page.rasterReady = true;
        await this.preparePanelColors(page, signal);
        if (signal.aborted) return false;
        if (page.restoreLabels && !page.labelsRestored) {
          await page.restoreLabels(signal);
          if (!signal.aborted) page.labelsRestored = true;
        }
        return !signal.aborted;
      })();
      surface._rasterPromise = job;
      try {
        return await job;
      } finally {
        if (surface._rasterPromise === job) {
          surface._rasterPromise = null;
        }
      }
    }

    async compose(surface, { forExport = false } = {}) {
      const { index, controller: token, source, target } = surface;
      const overlay = this.session.overlay,
        win = overlay.pdfWin,
        doc = overlay.app.pdfDocument;
      const pdfPage = raw(await doc.getPage(index + 1));
      if (token.signal.aborted) return;
      const rotation = ((pdfPage.rotate || 0) + surface.rotation) % 360;
      const viewportAt = (scale) =>
        raw(pdfPage.getViewport(Components.utils.cloneInto({ scale, rotation }, win)));
      const viewport = viewportAt(1);
      const width = viewport.width,
        height = viewport.height;
      const bitmap = source.canvas;
      const renderInto = (canvas, scale, filter) => {
        const params = raw(Components.utils.createObjectIn(win));
        params.canvasContext = raw(canvas.getContext("2d", { willReadFrequently: true }));
        params.viewport = viewportAt(scale);
        if (filter) params.operationsFilter = Components.utils.exportFunction(filter, win);
        return raw(pdfPage.render(params));
      };
      const fingerprint = Array.from(doc.fingerprints || []).join("/");
      const language = DeepRead.prefs.language();
      const provider = DeepRead.RangeParser.layoutKey();
      const existing = this.legacyData;
      const annotationsTask = pdfPage.getAnnotations
        ? Promise.resolve(pdfPage.getAnnotations(Components.utils.cloneInto({ intent: "display" }, win))).catch(
            () => []
          )
        : [];
      const enrichTask = existing?.resultDir && existing.contentList?.length
        ? (this.enriched?.source === existing.contentList
            ? this.enriched.promise
            : (this.enriched = {
                source: existing.contentList,
                promise: DeepRead.Parser.enrichLayout(existing.resultDir, existing.contentList)
              }).promise)
        : null;
      if (this.parsed?.fingerprint !== fingerprint || this.parsed?.provider !== provider) this.parsed = null;
      const parseLoadTask = provider !== "builtin" && !existing?.contentList && !this.parsed
        ? DeepRead.Store.comparisonData(this.session.key, fingerprint, `parse:${provider}`)
        : null;
      const slot = slotFor(index, language, this.cacheSuffix);
      // Run page geometry, annotations, SQLite cache reads, and font/style prep in parallel
      // BEFORE deciding whether this page needs an expensive PDF bitmap rasterization.
      const [pageData, annotations, storedParse, saved, hasBackup, styleProfile] = await Promise.all([
        this.session.pdfAdapter().pdfDocument.getPageData({ pageIndex: index }),
        annotationsTask,
        parseLoadTask,
        this.loadPaper(fingerprint, language).then(() => DeepRead.Store.comparisonData(this.session.key, fingerprint, slot)),
        DeepRead.Store.hasComparisonBackup(this.session.key, fingerprint, slot),
        DeepRead.PaperStyles.resolve(this.session),
        DeepRead.PaperType.ready(surface.doc, language),
        enrichTask
      ]);
      if (token.signal.aborted) return;
      if (storedParse && !this.parsed && !(provider.startsWith("paddleocr:") && storedParse.fallback)) {
        this.parsed = {
          provider,
          items: Array.isArray(storedParse) ? storedParse : storedParse.items,
          legacy: Array.isArray(storedParse),
          fallback: !!storedParse.fallback,
          downloadJob: storedParse.downloadJob,
          fingerprint
        };
      }
      const page = (surface.page = {
        index,
        width,
        height,
        renderInto,
        transform: Array.from(viewport.transform),
        view: Array.from(pdfPage.view),
        chars: pageData.chars || [],
        fingerprint,
        language,
        layoutKey: provider,
        saved,
        hasBackup,
        styleProfile
      });
      const pageAnnotations = JSON.parse(win.JSON.stringify(annotations));
      page.hasAnnotationArtwork = pageAnnotations.some((a) => a.subtype !== "Link" && a.subtype !== "Popup");
      page.hasHighlightAnnotations = pageAnnotations.some(a => a.subtype === "Highlight");
      page.links = pageAnnotations.filter(
        (a) => a.subtype === "Link" && a.rect && (a.dest || /^(?:https?:\/\/|mailto:)/i.test(a.url || ""))
      );
      target.stage.style.width = width + "px";
      target.stage.style.height = height + "px";
      const { figures, tables } = this.translationScope;
      const [partials] = await Promise.all([
        this.needsDocumentParse() || this.parsed?.legacy || this.parsed?.fallback || this.paper?.layouts?.length
          ? this.partialLayouts(page)
          : null,
        figures
          ? DeepRead.FigureOCR.discover(this, page, { browseOnly: !forExport })
          : tables ? DeepRead.FigureOCR.restoreCached(this, page) : null
      ]);
      if (token.signal.aborted) return;
      if (partials) {
        await this.reuseLayouts([page], partials);
        page.partial = partials.get(index);
      }
      this.prepareUnits(page);
      await this.keepAdopted(page);
      if (token.signal.aborted) return;
      page.restoreLabels = async signal => {
        try {
          const lib = raw(win).pdfjsLib, replay = (canvas, filter) => renderInto(canvas, page.rasterScale || 1.5, filter);
          // operationsFilter indexes the display stream, which may differ
          // from getOperatorList() when PDF.js optimizes a transparency group.
          const intent = pdfPage._transport?.getRenderingIntent?.("display", lib?.AnnotationMode?.ENABLE);
          const list = pdfPage._intentStates?.get(intent?.cacheKey)?.operatorList;
          if (page.clippedLabels === undefined) {
            page.clippedLabels = await DeepRead.ParallelInk.clippedLabels(page, bitmap, list, lib?.OPS, replay, signal);
            if (page.clippedLabels) this.prepareUnits(page);
          }
          page.stageNoteInks = DeepRead.ParallelInk.stageNoteInks(page.units,list,lib?.OPS);
          if (!signal.aborted) await DeepRead.ParallelInk.restoreNativeLabels(page, bitmap, list, lib?.OPS, replay, signal);
        } catch (error) {
          if (!signal.aborted) DeepRead.log("Figure label background unavailable", String(error));
        }
      };
      // Untranslated browsing fast path: skip PDF bitmap rasterization, getImageData,
      // panel color probing, and label background replay until a translation exists.
      if (forExport || page.units.some((u) => u.translation)) {
        const ok = await this.ensureSurfaceRaster(surface, { forExport });
        if (!ok || token.signal.aborted) return;
      }
      this.paintSurface(surface);
    }

    async openReference(index, old=this.page) {
      const link = old?.links?.[index];
      if (!link) return;
      if (/^(?:https?:\/\/|mailto:)/i.test(link.url || "")) {
        Zotero.launchURL(link.url);
        return;
      }
      const { app, pdfWin } = this.session.overlay;
      const pdf = app.pdfDocument;
      const dest = typeof link.dest === "string" ? raw(await pdf.getDestination(link.dest)) : link.dest;
      if (!dest?.length) return;
      const number = Number.isInteger(dest[0])
        ? dest[0]
        : await pdf.getPageIndex(Components.utils.cloneInto({ num: dest[0].num, gen: dest[0].gen }, pdfWin));
      if (this.root) { this.native.navigate(number); this.native.schedule(); }
    }

    needsDocumentParse() {
      const provider = DeepRead.RangeParser.layoutKey();
      const old = this.legacyData;
      return provider !== "builtin" && !old?.contentList?.length && !old?.hierarchicalData?.length && this.parsed?.provider !== provider;
    }

    needsParse(page=this.page) {
      return this.needsDocumentParse() && !page?.partial && page?.saved?.layout !== "builtin" && (!page?.bibliographyOnly || DeepRead.prefs.parserConfig().provider === "paddleocr");
    }

    partialLayouts(page) {
      const provider = DeepRead.RangeParser.layoutKey();
      const key=JSON.stringify([page.fingerprint,provider]);
      if (this.scopedParse?.key !== key) {
        const promise = DeepRead.RangeParser.load(this.session.key,page.fingerprint,provider);
        this.scopedParse = {key,promise};
        promise.catch(()=>{if (this.scopedParse?.promise === promise) this.scopedParse = null;});
      }
      return this.scopedParse.promise;
    }

    prepareUnits(page) {
      const s = this.session;
      const oldData = this.legacyData;
      const builtin = page.saved?.layout === "builtin" && !oldData?.contentList?.length;
      let provider = builtin ? "builtin" : DeepRead.RangeParser.layoutKey();
      let source = oldData?.contentList;
      if (!source?.length && !builtin && this.parsed?.provider === provider) source = this.parsed.items;
      const usePartial = page.partial && !builtin && !oldData?.contentList?.length &&
        (page.partial.follow || !source?.length || this.parsed?.legacy || this.parsed?.fallback);
      if (usePartial) {
        source = page.partial.items;
        provider = page.partial.provider || provider;
      }
      let paragraphs = (oldData?.hierarchicalData?.find((p) => p.pageIndex === page.index)?.paragraphs || []).map((p) => ({ ...p, pageIndex: page.index }));
      const { figures, tables } = this.translationScope;
      let items = [];
      if (source?.length) items = DeepRead.ParallelVisual.pageItems(source,page.index);
      else if (!paragraphs.length && !usePartial) items = DeepRead.TextLayerParser.buildContentList(
        [{ pageIndex: page.index, viewBox: page.view, chars: page.chars }], {includePublicationNotes:true});
      if (!oldData?.contentList?.length && (usePartial ? page.partial.fallback : this.parsed?.fallback))
        items = DeepRead.TextLayerParser.restoreCachedParagraphs(items, page);
      const nativeParser = !source?.length || (usePartial ? page.partial.fallback : !!this.parsed?.fallback) || provider === "builtin";
      let printed;
      if (provider.startsWith("paddleocr:") && source?.length) {
        if (page.comparisonLayout?.source !== source) {
          const repaired = DeepRead.TextLayerParser.repairColumns(items, page);
          page.comparisonLayout = {source, items: repaired};
        }
        items = page.comparisonLayout.items;
      }
      if (provider === "mineru" && !nativeParser) {
        if (page.comparisonLayout?.source !== source)
          page.comparisonLayout = { source, items: DeepRead.TextLayerParser.comparisonLayout(items, page) };
        printed = page.comparisonLayout.items;
        if (printed) {
          const aligned = [];
          items = printed.map((item, i) => {
            if (item.type !== "text" && item.type !== "page_footnote") return item;
            const normalized = item.text.normalize("NFKC");
            const old = paragraphs.filter(p => p.paragraphText?.normalize("NFKC") === normalized);
            if (old.length !== 1 || printed.some(other => other !== item && other.text === item.text)) return item;
            const id = old[0].minerUid ?? `printed:${page.index}:${i}`;
            aligned.push({...old[0],minerUid:id,paragraphType:item.type,bbox:item.bbox});
            return {...item,id};
          });
          paragraphs = aligned;
        }
      }
      const styles = DeepRead.PaperStyles;
      const documentItems = oldData?.contentList?.length ? oldData.contentList
        : usePartial && page.partial.document?.length ? page.partial.document
        : !builtin && this.parsed?.items?.length ? this.parsed.items : items;
      const structure = styles.documentStructure(documentItems);
      const cover = documentItems.some(it=>it.page_idx===0 && it.text_level===1) ? documentItems : styles.cover(s);
      items = PLAN.restoreRunningTitle(page,items,cover);
      page.vectorPanelRegions = items.filter(item=>item.type==="image" && item.bbox &&
        item.image_caption?.some(text=>/^Fig(?:ure)?\.?\s+\d+/iu.test(text)));
      const saved = page.saved?.translations ?? page.saved;
      page.units = PLAN.plan({ paragraphs, items, nativeParser:nativeParser || !!printed, chars: page.chars, view: page.view, language: page.language, rasterLabels:page.rasterLabels, figureLabels:figures, clippedLabels:page.clippedLabels, panelColors:page.panelColors, saved,
        reuse: !page.saved?.generation && !page.saved?.resetAt && (!oldData?.language || oldData.language === page.language), continuationFor: (p) => s.continuationFor(p) });
      const count = page.units.filter(u=>u.layoutPart!=="runningTitle").length;
      const bibliography = (structure?.referenceBoxes.get(page.index) || [])
        .map(bbox => PLAN.fromPermille(bbox, page.view)).filter(Boolean);
      page.units = page.units.filter(unit => {
        if (unit.role === "ref_text" || (unit.title && styles.referenceHeading(unit.source))) return false;
        return !unit.rect || !bibliography.some(([left, bottom, right, top]) => {
          const [l, b, r, t] = unit.rect;
          return (l+r)/2 >= left-1 && (l+r)/2 <= right+1 && (b+t)/2 >= bottom-1 && (b+t)/2 <= top+1;
        });
      });
      const hasBody = page.units.some(u=>u.layoutPart!=="runningTitle");
      page.bibliographyOnly = count > 0 && !hasBody;
      if (!hasBody) page.units = [];
      page.localItems = source?.length && !printed ? null : items;
      page.context = PLAN.interruptedContext(page.localItems || source, page.index);
      if (provider.startsWith("paddleocr:") && source?.length) {
        const columns = PLAN.interruptedContext(items, page.index);
        for (const key of columns.columnSources) {
          page.context.set(key, columns.get(key));
          page.context.columnSources.add(key);
        }
      }
      PLAN.setContext(page.units,page.context);
      PLAN.hydrate(page.units, saved);
      // After OCR planning, compare actual PDF lines with the frames that will
      // be painted. Recover retained English lines BEFORE style classification
      // so recovered prose inherits the exact same unified body typography.
      if (provider.startsWith("paddleocr:") && source?.length && !page.bibliographyOnly) {
        const uncovered = DeepRead.TextLayerParser.uncoveredLines(page, page.units, items);
        if (uncovered.length) {
          const recovered = PLAN.plan({items:uncovered, chars:page.chars, view:page.view, language:page.language, paragraphs:[]});
          for (const u of recovered) {
            u.recoveredProse = true;
            // Avoid painting over OCR blocks, artwork or neighbouring text.
            if (page.units.some(v => v.rect && u.rect && v.rect[0]<u.rect[2] && v.rect[2]>u.rect[0] && v.rect[1]<u.rect[3] && v.rect[3]>u.rect[1])) u.placed = false;
          }
          page.units.push(...recovered);
          PLAN.hydrate(page.units, saved);
        }
      }
      this.addPassages(page, saved);
      page.adopted = PLAN.adopt(page.units, this.paper?.library, {
        index: page.index, resetAt: page.saved?.resetAt, entries: Array.isArray(saved) ? saved : [] });
      if (page.styleProfile) {
        const userUnit = Math.hypot(page.transform[0],page.transform[1]);
        styles.classify(page.units,page.styleProfile,structure,page.view,userUnit);
        const bodyFloor = (page.styleProfile.base / userUnit) * 0.85;
        for (const u of page.units) {
          if (u.recoveredProse && !u.typeRole && u.role === "text" && !u.verifiedLabel && u.size >= bodyFloor) {
            u.typeRole = "body";
          }
        }
        page.equations=items.filter(it=>["equation","formula","interline_equation"].includes(it.type))
          .map(it=>PLAN.fromPermille(it.bbox,page.view)).filter(Boolean).map(rect=>project(rect,page.transform));
      }
      page.units = page.units.filter(unit =>
        (figures || unit.role !== "figure_label") && (tables || unit.role !== "table_label"));
    }

    async parseDocument(page, signal, force = false) {
      if (!force && !this.needsDocumentParse() && !this.parsed?.legacy) return;
      const session = this.session;
      const provider = DeepRead.RangeParser.layoutKey();
      const path = await session.item.getFilePathAsync();
      if (signal.aborted) return;
      // The parser empties its output directory. Use a private working directory
      // so that cancellation never overwrites existing MinerU or newer results.
      const scratch = `${session.key}-comparison-${crypto.randomUUID()}`;
      const scratchPath = PathUtils.join(DeepRead.Store.resultRoot(), scratch);
      let parsed;
      try {
        parsed = await DeepRead.RangeParser.parse(this,page,{ filePath: path, attachmentKey: scratch, pdfApp: session.pdfAdapter(), signal,
          onStatus: (progress) => { if (!signal.aborted) this.status.textContent = progress.message; } });
      }
      finally { await IOUtils.remove(scratchPath, { recursive: true, ignoreAbsent: true }); }
      if (signal.aborted) return;
      const items = parsed.contentList.map(({ id, page_idx, type, sub_type, text_level, bbox, text, list_items,
        image_caption, table_caption, chart_caption, code_caption, code_body, table_body, captionFrames, physicalParts }) =>
        ({ id, page_idx, type, sub_type, text_level, bbox, text, list_items, image_caption, table_caption, chart_caption,
          code_caption, code_body, table_body, captionFrames, physicalParts }));
      this.parsed = { provider, items, fallback:!!parsed.fallback, downloadJob:parsed.downloadJob, fingerprint: page.fingerprint };
      await DeepRead.Store.saveComparisonData(session.key, page.fingerprint, `parse:${provider}`, {version:3,items,fallback:!!parsed.fallback,downloadJob:parsed.downloadJob});
      if (!parsed.fallback) await DeepRead.Store.deleteRangeParses(session.key, page.fingerprint, provider);
      session.hasComparisonCache = !!page.fingerprint;
    }

    async checkpoint(page, changed, signal) {
      if (signal.aborted) return;
      const saved = await DeepRead.Store.mergeComparisonTranslations(this.session.key, page.fingerprint,
        slotFor(page.index, page.language, this.cacheSuffix), PLAN.records(changed), page.saved);
      if (signal.aborted) return;
      if (!saved) throw new Error(tr("另一阅读窗口已重新翻译本页。", "Translation of this page restarted in another reader."));
      page.saved = saved;
      const reviewed = (saved.translations ?? saved).filter(row => row.manual);
      if (reviewed.length) for (const unit of changed) {
        const record = PLAN.records([unit])[0];
        const before = reviewed.find(row => row.identity === record?.identity);
        if (before) PLAN.hydrate([unit],[before]);
      }
      this.session.hasComparisonCache = !!page.fingerprint;
      if (this.page === page && this.root) {
        if (this.surface && page.units.some((u) => u.translation)) {
          await this.ensureSurfaceRaster(this.surface);
          if (signal.aborted || !this.root || this.page !== page) return;
        }
        this.paint();
      } else this.native?.refresh(page);
    }

    async reviseTranslation(page, unit, value, undo = false) {
      if (page !== this.page || !page.units.includes(unit) || !page.fingerprint || page.busy || this.book || this.exportJob)
        throw new Error(tr("当前页已变更，请重新打开校译。", "The page changed. Reopen translation review."));
      const revisions = [...(unit.revisions || [])];
      const previous = undo ? revisions.pop() : {text:unit.translation,manual:!!unit.manual};
      if (!previous) return;
      const text = undo ? previous.text : value.trim().replace(/\s*[\r\n\u2028\u2029]+\s*/gu," ");
      if (!undo && text === unit.translation) return;
      const issue = DeepRead.ParallelInline.issue(unit,text);
      if (issue) {
        if (issue === "placeholders" || issue === "placeholder_markup") throw new Error(tr(
          "请将每个受保护的标记保留一次，并放在公式、代码和 HTML 标记之外。",
          "Keep every protected marker once, outside math, code and HTML delimiters."
        ));
        throw new Error(tr("请核对译文和原文中的数字、术语及比较关系。", "Check the translation against the source values, terms and comparisons."));
      }
      if (!undo) revisions.push(previous);
      const updated = {...unit,translation:text,manual:undo ? previous.manual : true,revisions,
        termBase:unit.termBase || unit.translation};
      page.busy = true;
      try {
        const saved = await DeepRead.Store.mergeComparisonTranslations(this.session.key, page.fingerprint,
          slotFor(page.index,page.language,this.cacheSuffix),
          // Taking back a correction must also win over the corrected copy on other devices.
          PLAN.records([updated]).map(row => undo && !row.manual ? {...row,undone:true} : row), page.saved, {review:true});
        if (!saved) throw new Error(tr("这段译文已在另一窗口更新，请重新打开校译。", "This passage was updated in another reader. Reopen translation review."));
        Object.assign(unit,updated);
        page.saved = saved;
        this.session.hasComparisonCache = true;
      } finally {
        page.busy = false;
      }
      if (this.page === page && this.root) this.paint();
    }

    async translateWhileParsing(page, parse, signal, request, restricted = false) {
      // Never submit provisional PDF text before the selected OCR job succeeds.
      if (DeepRead.prefs.parserConfig().provider === "paddleocr") return parse();
      // Start with a small, verified piece of the open page. The corrected
      // geometry will reuse this translation if the source contract matches.
      const terms = DeepRead.ParallelTerms;
      const fixed = terms.compile([],terms.userTerms(page.language));
      const visible = page.units
        .filter(
          (u) =>
            u.placed &&
            u.matched &&
            !u.translation &&
            !u.caption &&
            !u.title &&
            !u.marker &&
            u.source.length >= 100 && !terms.constrain(u,fixed)
        )
        .sort((a, b) => b.rect[3] - a.rect[3])
        .slice(0, 2);
      const originals = new Map();
      const work = visible.map((unit) => {
        const copy = { ...unit };
        if (restricted)
          Object.assign(copy, {
            context: undefined,
            before: undefined,
            after: undefined,
            foreignNumbers: undefined
          });
        originals.set(copy, unit);
        return copy;
      });
      const [parsed, preview] = await Promise.allSettled([
        parse(),
        PLAN.translate(work, {
          limits: batchLimits(),
          language: page.language,
          signal,
          request,
          context: restricted ? null : page.context,
          preview: true,
          onProgress: (changed) =>
            this.checkpoint(
              page,
              changed.map((copy) => {
                const unit = originals.get(copy);
                unit.translation = copy.translation;
                return unit;
              }),
              signal
            )
        })
      ]);
      if (signal.aborted) return;
      if (preview.status === "rejected")
        DeepRead.log("Current-page preview unavailable", String(preview.reason));
      if (parsed.status === "rejected") throw parsed.reason;
    }

    async paperTerms(page, signal, build = false, request = (args) => DeepRead.LLM.complete(args), restart = false) {
      const terms = DeepRead.ParallelTerms,
        session = this.session;
      const preferred = terms.userTerms(page.language);
      const compile = (entries = []) => terms.compile(entries,preferred);
      if (!terms.supported(page.language) || !page.fingerprint || this.count < 2) return compile();
      const key = JSON.stringify([session.key, page.fingerprint, page.language, this.cacheSuffix]);
      if (this.termCache?.key === key) return compile(this.termCache.entries);
      let entries = await DeepRead.Store.comparisonData(
        session.key,
        page.fingerprint,
        "terms:v1:" + page.language + this.cacheSuffix, { shared: !restart }
      );
      if (signal.aborted) return [];
      if (!Array.isArray(entries)) {
        if (!build || !DeepRead.LLM.isConfigured()) return compile();
        this.status.textContent = tr("正在读取本文的重复术语…", "Finding recurring terms in this paper…");
        const parsed = this.legacyData?.contentList?.length ? this.legacyData.contentList : this.parsed?.items;
        const { figures, tables } = this.translationScope;
        const sampleLabels = figures && tables;
        const items = parsed?.length ? parsed : [],
          labels = [];
        const pdf = session.pdfAdapter().pdfDocument;
        // Parsed text already covers every page. Sample PDF-only chart labels
        // across the article instead of delaying the model for a second full scan.
        let indices = [];
        if (!parsed?.length) indices = Array.from({ length: this.count }, (_, index) => index);
        else if (sampleLabels) indices = [
              ...new Set([
                page.index,
                0,
                1,
                2,
                3,
                Math.floor(this.count * 0.33),
                Math.floor(this.count * 0.55),
                Math.floor(this.count * 0.78)
              ])
            ].filter((index) => index < this.count);
        for (let start = 0; start < indices.length; start += 6) {
          if (signal.aborted) return [];
          const group = indices.slice(start, start + 6);
          const samples = await Promise.allSettled(group.map((pageIndex) => pdf.getPageData({ pageIndex })));
          for (const [i, sample] of samples.entries()) {
            if (sample.status === "rejected") {
              DeepRead.log("Could not inspect labels on page " + (group[i] + 1), String(sample.reason));
              continue;
            }
            const { chars = [], viewBox } = sample.value;
            if (sampleLabels) labels.push(...terms.shortLabels(chars));
            if (!parsed?.length)
              items.push(
                ...DeepRead.TextLayerParser.buildContentList([{ pageIndex: group[i], viewBox, chars }])
              );
          }
        }
        if (signal.aborted) return [];
        const candidates = terms.candidates(items, labels);
        if (candidates.length)
          this.status.textContent = tr(
            "正在统一本文反复出现的术语…",
            "Choosing consistent terms for this paper…"
          );
        const fixed = compile();
        const early =
          !restart && candidates.length && DeepRead.prefs.llmConfig().concurrency > 1
            ? terms.preview(page.units, candidates).filter(unit => !terms.constrain(unit,fixed))
            : [];
        const [extracted, preview] = await Promise.allSettled([
          terms.extract(candidates, page.language, request, signal),
          PLAN.translate(early, {
            request,
            limits: batchLimits(),
            language: page.language,
            signal,
            context: page.context,
            preview: true,
            onProgress: (changed) => this.checkpoint(page, changed, signal)
          })
        ]);
        if (signal.aborted) return [];
        if (preview.status === "rejected" && !preview.reason?.incomplete) throw preview.reason;
        if (extracted.status === "rejected") {
          this.termWarning = true;
          DeepRead.log("Paper terminology unavailable", String(extracted.reason));
          return compile();
        }
        entries = extracted.value;
        entries = await DeepRead.Store.savePaperTerms(session.key, page.fingerprint, page.language, entries, this.cacheSuffix);
        if (signal.aborted) return [];
        session.hasComparisonCache = true;
      }
      if (!signal.aborted) this.termCache = { key, entries };
      return compile(entries);
    }

    async preparePanelColors(page, signal) {
      if (page.panelColors || !page.units.some(u => u.panelHeading)) return;
      const key = page.fingerprint + ":" + page.index;
      this.panelInkPages ??= new Map();
      try {
        const ranges = this.panelInkPages.get(key) || await DeepRead.ParallelInk.panelColors(this,page,signal);
        if (!ranges || signal.aborted) return;
        this.panelInkPages.set(key,ranges);
        page.panelColors = ranges;
        if (ranges.size) this.prepareUnits(page);
      } catch (error) {
        if (!signal.aborted) DeepRead.log("Panel heading colour unavailable",String(error));
      }
    }

    /** Text the parser left out, which the reader asked for with the right-click menu. */
    addPassages(page, saved) {
      const items = new Map([...(Array.isArray(saved) ? saved : []).map((row) => row.added), ...(page.added || [])].filter(Boolean).map((item) => [item.id, item]));
      for (const item of items.values()) {
        const hits = (a, b) => a && b && a[0] < b[2] - 1 && a[2] > b[0] + 1 && a[1] < b[3] - 1 && a[3] > b[1] + 1;
        const units = PLAN.plan({ items: [item], chars: page.chars, view: page.view, language: page.language, paragraphs: [], nativeParser: true });
        for (const unit of units) {
          if (page.units.some((other) => (other.rects || [other.rect]).some((rect) => (unit.rects || [unit.rect]).some((own) => hits(own, rect))))) continue;
          unit.added = item;
          unit.recoveredProse = true;
          page.units.push(unit);
          PLAN.hydrate([unit], saved);
        }
      }
    }

    async translateUnits(page, signal, concurrency, glossary, selection, request, partials = null) {
      if (page.bibliographyOnly) return;
      await this.preparePanelColors(page,signal);
      if (signal.aborted) return;
      const hadLabels = page.rasterLabels;
      const artwork = this.translationScope.figures && DeepRead.FigureOCR.recognize(this, page, signal).catch((error) => {
        if (!signal.aborted) {
          page.figureError = true;
          DeepRead.log("Figure text unavailable; retaining original artwork", String(error));
        }
      });
      // Artwork is drawn in the PDF's own window and would be waited for forever once that is closed.
      const [text] = await Promise.allSettled([
        this.translatePageText(page, signal, concurrency, glossary, selection, request, partials),
        artwork && Promise.race([artwork, this.session._gone])
      ]);
      if (signal.aborted) return;
      if (text.status === "rejected" && !text.reason?.incomplete) throw text.reason;
      if (page.rasterLabels !== hadLabels && (page.rasterLabels?.length || hadLabels?.length)) {
        this.prepareUnits(page);
        if (page.rasterReady) await page.restoreLabels?.(signal);
        if (signal.aborted) return;
        await this.translatePageText(page, signal, concurrency, glossary, selection, request, partials);
      } else if (text.status === "rejected") throw text.reason;
    }

    async loadNeighbourPage(index, referencePage, partials) {
      if (!Number.isInteger(index) || index < 0 || index >= this.count) return null;
      const mounted = this.native?.pages?.get(index)?.page;
      if (mounted?.units?.length) return mounted;
      const adapter = this.session.pdfAdapter();
      const [geometry, data, saved] = await Promise.all([
        adapter.pdfDocument.getPage(index + 1),
        adapter.pdfDocument.getPageData({ pageIndex: index }),
        DeepRead.Store.comparisonData(
          this.session.key,
          referencePage.fingerprint,
          slotFor(index, referencePage.language, this.cacheSuffix)
        )
      ]);
      if (!partials && this.paper?.layouts?.length) partials = await this.partialLayouts(referencePage);
      if (partials) await this.reuseLayouts([{ index, chars: data?.chars || [], view: geometry.view, saved }], partials);
      const partial = partials?.get(index) || null;
      const hasParsed = !!(partial?.items?.length ||
        this.parsed?.items?.some((it) => it.page_idx === index) ||
        this.legacyData?.contentList?.some((it) => it.page_idx === index));
      if (!hasParsed && !(data?.chars?.length)) return null;
      const neighbour = {
        index,
        language: referencePage.language,
        fingerprint: referencePage.fingerprint,
        view: geometry.view,
        chars: data.chars || [],
        saved,
        partial
      };
      this.prepareUnits(neighbour);
      await this.keepAdopted(neighbour);
      return neighbour.units?.length ? neighbour : null;
    }

    /** Sentences of this page broken across a column or page, found locally: [{ seam, peerPage, own }]. */
    async findPageSeams(page, signal, selection, partials) {
      const BRIDGE = DeepRead.ParallelBridge, found = [];
      if (!BRIDGE || !DeepRead.LLM.isConfigured() || page.bibliographyOnly || !page.units?.length) return found;
      const height = (p) => p.height || p.view?.[3] || 0;
      const open = (unit) => unit && !unit.translation && !unit.bridge?.kind;
      const single = (unit) => ({ ...unit, translation: "", bridge: null });
      // 1. Same-page cross-column broken sentences (e.g. foot of left column -> head of right column).
      for (const seam of BRIDGE.findCrossColumnSeams(page.units, { pageIndex: page.index, pageHeight: height(page) }))
        if (!seam.left.translation || !seam.right.translation) found.push({ seam, peerPage: null, left: seam.left, right: seam.right, own: [seam.left, seam.right] });
      // 2. Current page tail -> next page head. 3. Previous page tail -> current page head
      // (also heals a previous page translated on its own).
      const lastBody = (units) => [...units].reverse().find(BRIDGE.isBody);
      for (const step of [1, -1]) {
        const index = page.index + step;
        const own = step > 0 ? lastBody(page.units) : page.units.find(BRIDGE.isBody);
        if (!open(own) || index < 0 || index >= this.count) continue;
        const peerPage = await this.loadNeighbourPage(index, page, partials).catch(() => null);
        if (signal.aborted) return found;
        const peer = peerPage && (step > 0 ? peerPage.units.find(BRIDGE.isBody) : lastBody(peerPage.units));
        if (!peer || peer.manual) continue;
        // The neighbour was joined with this passage before. Its half has to follow, also outside the chosen pages.
        const tied = !!peer.bridge?.kind && peer.bridge.peerPage === page.index && /^(?:prev|next)$/u.test(peer.bridge.dir) && (peer.bridge.dir === "prev") === (step > 0);
        if (!tied && (peer.bridge?.kind || (selection && !selection.has(index)))) continue;
        const [left, right] = step > 0 ? [page, peerPage] : [peerPage, page];
        const units = (p) => (p === peerPage ? p.units.map((unit) => (unit === peer ? single(unit) : unit)) : p.units);
        const seam = BRIDGE.findCrossPageSeam(units(left), units(right), {
          leftPageIndex: left.index, rightPageIndex: right.index, leftHeight: height(left), rightHeight: height(right)
        });
        const needy = tied && ["absorbed", "prefix", "suffix"].includes(peer.bridge.kind);
        if (seam || needy) found.push({ seam, peerPage, own: [own], needy, ...(step > 0 ? { left: own, right: peer } : { left: peer, right: own }) });
      }
      return found;
    }

    /**
     * Joins each broken sentence once per run. Pages are translated side by side, and both pages of a
     * seam come here: the first one asks the model, the other one waits for that answer and uses it.
     * A page that goes its own way instead would overwrite the sentence and lose half of it.
     */
    async stitchPageSeams(page, seams, signal, request, alone) {
      const runs = (this._seams ??= new WeakMap());
      if (!runs.has(request)) runs.set(request, new Map());
      const jobs = runs.get(request);
      const state = ({ translation, bridge }) => ({ translation, bridge, termBase: undefined, loose: false });
      for (const { seam, peerPage, own, left, right, needy } of seams) {
        if (signal.aborted) return;
        // An earlier seam may have finished this passage already.
        if (own.every((unit) => unit.translation || unit.bridge?.kind)) continue;
        const peer = peerPage && (own[0] === left ? right : left);
        let done = null, first = false;
        if (seam) {
          const id = `${page.fingerprint}:${seam.leftPageIndex}:${seam.rightPageIndex}:${seam.kind}:${seam.left.source.slice(-24)}:${seam.right.source.slice(0, 24)}`;
          if (!jobs.has(id)) {
            first = true;
            const job = (async () => {
              const copy = { ...seam, left: { ...seam.left }, right: { ...seam.right } };
              const result = await DeepRead.ParallelBridge.stitch(copy, { language: page.language, request, signal });
              return result?.applied ? { left: state(copy.left), right: state(copy.right) } : null;
            })();
            job.catch(() => {});
            jobs.set(id, job);
          }
          try { done = await jobs.get(id); }
          catch (error) {
            if (error?.name === "AbortError" || signal.aborted) throw error;
            DeepRead.log("Cross-page bridge skipped; falling back to context", String(error));
          }
          if (signal.aborted) return;
        }
        if (done) {
          Object.assign(left, done.left);
          Object.assign(right, done.right);
          await this.checkpoint(page, own, signal);
          // The other page saves its own half when it comes here. This is for pages that do not.
          if (peer && first) await this.checkpoint(peerPage, [peer], signal)
            .catch((error) => DeepRead.log("Other half of a sentence not saved", String(error)));
        } else if (needy && alone) {
          // No longer joined: the neighbour only holds a pointer to words this page will not repeat.
          Object.assign(peer, { translation: "", bridge: null, termBase: undefined });
          await alone(peerPage, peer).catch((error) => {
            if (signal.aborted) throw error;
            DeepRead.log("Other half of a sentence not translated", String(error));
          });
        }
      }
    }

    async translatePageText(page, signal, concurrency, glossary, selection, request, partials = null) {
      if (!page.units.some((u) => !u.translation) && !glossary?.length) return;
      const totalUnits = page.units.length;
      const cachedUnits = page.units.filter((u) => u.translation).length;
      const pendingUnits = totalUnits - cachedUnits;
      const pageStartedAt = Date.now();
      this.emitStage(
        page,
        "prepare",
        tr(`命中缓存 ${cachedUnits}/${totalUnits} 段，待译 ${pendingUnits} 段`, `Cache hit ${cachedUnits}/${totalUnits} · pending ${pendingUnits}`)
      );
      if (this.count > 1) {
        const pdf = this.session.pdfAdapter().pdfDocument;
        const neighbours = [page.index - 1, page.index + 1].filter(
          (index) => index >= 0 && index < this.count && (!selection || selection.has(index))
        );
        const parsedAll = this.legacyData?.contentList?.length
          ? this.legacyData.contentList
          : this.parsed?.items || [];
        const edges = await Promise.all(
          neighbours.map(async (index) => {
            const parsedItems = parsedAll.length
              ? DeepRead.ParallelVisual.pageItems(parsedAll, index)
              : (partials?.get(index)?.items || selection?.get?.(index)?.items || []);
            if (parsedItems.length) return parsedItems;
            // Lightweight local text-layer peek (zero cloud OCR upload) so
            // PaddleOCR/MinerU single-page translations still see neighbour seams.
            const info = await pdf.getPageData({ pageIndex: index });
            if (!info?.chars?.length) return [];
            return DeepRead.TextLayerParser.buildContentList([
              { pageIndex: index, viewBox: info.viewBox, chars: info.chars }
            ]);
          })
        );
        if (signal.aborted) return;
        const currentItems = page.localItems?.length
          ? page.localItems
          : (parsedAll.length ? DeepRead.ParallelVisual.pageItems(parsedAll, page.index) : (page.partial?.items || []));
        const ordered = [...currentItems, ...edges.flat()].sort((a, b) => a.page_idx - b.page_idx);
        if (ordered.length) {
          page.context = PLAN.interruptedContext(ordered, page.index);
          PLAN.setContext(page.units, page.context);
          PLAN.hydrate(page.units, page.saved?.translations ?? page.saved);
        }
      }
      glossary ??= await this.paperTerms(page, signal, false, request);
      if (signal.aborted) return;
      let context = page.context;
      if (selection && !page.localItems?.length) {
        const source = this.legacyData?.contentList?.length
          ? this.legacyData.contentList
          : this.parsed?.items || [];
        const nearby = [page.index - 1, page.index, page.index + 1]
          .filter((i) => selection.has(i))
          .flatMap((i) =>
            source.length ? DeepRead.ParallelVisual.pageItems(source, i) : selection.get(i)?.items || []
          );
        context = PLAN.interruptedContext(nearby, page.index);
      }
      const totals = { translated: 0, kept: 0 };
      // Join and translate broken cross-page / cross-column sentences once,
      // absorbing short stubs into the dominant page with a faint gray pointer.
      // Only the passages at a seam wait for that; the rest of the page starts right away.
      let found = [];
      if (page.units.some((u) => !u.translation)) {
        this.emitStage(page, "bridge", tr("检查跨页/跨栏断句…", "Checking cross-page/column seams…"));
        found = await this.findPageSeams(page, signal, selection, partials);
        if (signal.aborted) return;
      }
      const held = new Set(found.flatMap((f) => f.own));
      const pass = (units, quiet) => this.translatePassages(page, units, { signal, concurrency, glossary, selection, request, context, totals, quiet });
      const body = page.units.filter((u) => !held.has(u));
      const seams = async () => {
        await this.stitchPageSeams(page, found, signal, request, (other, unit) =>
          this.translatePassages(other, [unit], { signal, concurrency: 1, glossary, selection, request, context: other.context, totals, quiet: true }));
        // Whatever could not be joined is translated on its own.
        if (!signal.aborted) await pass([...held], body.some((u) => !u.translation));
      };
      const settled = await Promise.allSettled(held.size ? [seams(), pass(body)] : [pass(body)]);
      const errors = settled.filter((r) => r.status === "rejected").map((r) => r.reason);
      if (errors.length) throw errors.find((e) => !e?.incomplete) || errors[0];
      if (signal.aborted || (!totals.translated && !totals.kept)) return;
      const sec = ((Date.now() - pageStartedAt) / 1000).toFixed(1);
      const parts = [tr(`新译 ${totals.translated}`, `new ${totals.translated}`), tr(`缓存 ${cachedUnits}`, `cached ${cachedUnits}`)];
      if (totals.kept) parts.push(tr(`代码保留 ${totals.kept}`, `code kept ${totals.kept}`));
      this.emitStage(page, "done", tr(`完成（${parts.join(" · ")} · ${sec}s）`, `Done (${parts.join(" · ")} · ${sec}s)`));
    }

    async translatePassages(page, units, { signal, concurrency, glossary, selection, request, context, totals, quiet }) {
      const originals = new Map(),
        local = [];
      const work = units.map((unit) => {
        const bound = DeepRead.ParallelTerms.constrain(unit, glossary);
        if (!bound && !selection) return unit;
        if (bound?.ready) {
          unit.termBase ||= unit.translation;
          unit.translation = bound.ready;
          local.push(unit);
          return unit;
        }
        const item = bound?.work || { ...unit };
        if (selection)
          Object.assign(item, {
            context: undefined,
            before: undefined,
            after: undefined,
            foreignNumbers: undefined
          });
        originals.set(item, { unit, restore: bound?.restore });
        return item;
      });
      if (local.length) await this.checkpoint(page, local, signal);
      if (signal.aborted || !work.some((u) => !u.translation)) return;
      if (!DeepRead.LLM.isConfigured()) {
        if (units.every((u) => u.translation)) {
          this.termWarning = true;
          return;
        }
        throw new Error(DeepRead.t("error.noLLM"));
      }
      const modelName = DeepRead.prefs.llmConfig().model || "LLM";
      await PLAN.translate(work, {
        limits: batchLimits(),
        language: page.language,
        signal,
        context,
        concurrency,
        request,
        free: true,
        onStage: (ev) => {
          if (ev.step === "done") {
            totals.translated += ev.translated;
            totals.kept += ev.codeSkipped + ev.retained;
          } else if (quiet) {
            // The main pass already reports its batches.
          } else if (ev.step === "code-skip") {
            this.emitStage(page, "code-skip", tr(`识别代码块 ${ev.count} 处，原样保留`, `Kept ${ev.count} code block(s) verbatim`));
          } else if (ev.step === "batch") {
            this.emitStage(page, "batch", tr(`批次 ${ev.index}/${ev.total}（${ev.units} 段 · ${modelName}）`, `Batch ${ev.index}/${ev.total} (${ev.units} units · ${modelName})`));
          } else if (ev.step === "repair") {
            this.emitStage(page, "repair", tr(`校验修复 ${ev.count} 段…`, `Repairing ${ev.count} unit(s)…`));
          } else if (ev.step === "retain") {
            this.emitStage(page, "retain", tr(`代码/注释 ${ev.count} 处静默保留原文`, `Retained ${ev.count} code/comment unit(s)`));
          }
        },
        onProgress: (changed) => {
          const accepted = changed.map((u) => {
            const entry = originals.get(u);
            if (!entry) return u;
            if (entry.restore) entry.unit.termBase ||= entry.unit.translation;
            entry.unit.translation = entry.restore ? entry.restore(u.translation) : u.translation;
            if (u.loose || entry.unit.loose) entry.unit.loose = !!u.loose;
            return entry.unit;
          });
          return this.checkpoint(page, accepted, signal);
        }
      });
    }

    setAuto(enabled) {
      this.autoEnabled = enabled;
      if (!enabled) {
        this.prefetchJob?.abort();
        this.prefetchJob = null;
      }
      this.autoButton.setAttribute("aria-pressed", String(enabled));
      this.autoButton.textContent = enabled ? tr("跟随翻译：开", "Auto: on") : tr("跟随翻译", "Auto-translate");
      this.queueAuto();
    }

    queueAuto() {
      clearTimeout(this.autoTimer);
      const page = this.page;
      const visible = this.autoEnabled && this.native?.mode !== "original" && this.native?.active === page?.index;
      if (!visible && this.autoJob) this.autoJob.abort();
      if (!visible && this.prefetchJob) { this.prefetchJob.abort(); this.prefetchJob = null; }
      if (!visible || !page || page.busy || this.book || this.exportJob || this.optionsDialog || this.reviewDialog || this.passageDialog) return;
      this.autoTimer = setTimeout(() => {
        if (!this.autoEnabled || !this.root || this.page !== page || this.native?.active !== page.index ||
            this.native.mode === "original" || this.optionsDialog || this.reviewDialog || this.passageDialog || this.book || this.exportJob || page.busy) return;
        if (this.needsParse(page) || page.units.some(u => !u.translation) || this.needsFigureScan(page))
          this.translatePage(false, true);
        else
          this.prefetchNextPage(page.index + 1);
      }, 550);
    }

    async prefetchNextPage(nextIndex) {
      if (!this.root || !this.autoEnabled || DeepRead.prefs.get("reading.prefetchNext") !== true) return;
      if (!Number.isInteger(nextIndex) || nextIndex < 0 || nextIndex >= this.count) return;
      if (this.book || this.exportJob || this.pageJob || this.page?.busy || this.optionsDialog || this.reviewDialog || this.passageDialog) return;
      if (!DeepRead.LLM.isConfigured()) return;
      if (this.prefetchJob && this.prefetchIndex === nextIndex) return;
      const current = this.page;
      if (!current?.fingerprint) return;
      const mountedNext = this.native?.pages?.get(nextIndex)?.page;
      if (mountedNext?.units?.length && !mountedNext.units.some((u) => !u.translation) && !this.needsParse(mountedNext)) return;
      this.prefetchJob?.abort();
      const job = this.prefetchJob = new AbortController();
      this.prefetchIndex = nextIndex;
      const signal = job.signal;
      try {
        const adapter = this.session.pdfAdapter();
        const [geometry, data, saved, partials] = await Promise.all([
          adapter.pdfDocument.getPage(nextIndex + 1),
          adapter.pdfDocument.getPageData({ pageIndex: nextIndex }),
          DeepRead.Store.comparisonData(this.session.key, current.fingerprint, slotFor(nextIndex, current.language, this.cacheSuffix)),
          this.needsDocumentParse() || this.parsed?.legacy || this.parsed?.fallback || this.paper?.layouts?.length
            ? this.partialLayouts(current) : null
        ]);
        if (signal.aborted || !this.root) return;
        if (partials) await this.reuseLayouts([{ index: nextIndex, chars: data.chars || [], view: geometry.view, saved }], partials);
        const nextPage = {
          index: nextIndex,
          language: current.language,
          fingerprint: current.fingerprint,
          view: geometry.view,
          chars: data.chars || [],
          saved,
          partial: partials?.get(nextIndex)
        };
        if (this.needsParse(nextPage) && partials) {
          const cfg = DeepRead.prefs.parserConfig();
          if (cfg.provider === "paddleocr" && !cfg.paddleToken) return;
          // Use a silent status sink so background parsing never overwrites the current page's status bar.
          const silentReader = Object.create(this, { status: { value: { textContent: "" } } });
          await DeepRead.RangeParser.fill(silentReader, nextPage, [nextIndex], partials, signal);
          if (signal.aborted || !this.root) return;
          nextPage.partial = partials.get(nextIndex);
        }
        this.prepareUnits(nextPage);
        await this.keepAdopted(nextPage);
        if (!nextPage.units.some((u) => !u.translation)) return;
        const limit = Math.max(1, Math.min(4, Math.floor(DeepRead.prefs.llmConfig().concurrency)));
        const request = translationTransport(limit, signal);
        await this.translateUnits(nextPage, signal, limit, undefined, null, request, partials);
        if (!signal.aborted && this.root) this.native?.accept(nextPage);
      } catch (error) {
        if (!signal.aborted) DeepRead.log("Prefetch next page skipped", String(error));
      } finally {
        if (this.prefetchJob === job) {
          this.prefetchJob = null;
          this.prefetchIndex = -1;
        }
      }
    }

    showProgress(done, total, unit) {
      const label = total ? done + "/" + total + " " + unit + " · " + Math.floor(done * 100 / total) + "%" : tr("准备中", "Preparing");
      this.progressText.textContent = label;
      this.progressText.hidden = false;
      for (const bar of [this.progress, this.optionsDialog?.querySelector("progress")]) {
        if (!bar) continue;
        bar.hidden = false;
        if (total) { bar.max = total; bar.value = done; }
        else bar.removeAttribute("value");
        bar.setAttribute("aria-valuetext", label);
      }
    }

    hideProgress() {
      this.progress.hidden = this.progressText.hidden = true;
      const dialogBar = this.optionsDialog?.querySelector("progress");
      if (dialogBar) dialogBar.hidden = true;
    }

    async restorePageBackup() {
      const page = this.page;
      if (!page || page.busy || this.book || this.exportJob || this.settingsChanged(page)) return;
      if (!Services.prompt.confirm(this.session.reader._window || null, "hand-fleet-read", tr("恢复本页重译前的备份？当前页译文将被替换。", "Restore the previous page? Current translations will be replaced."))) return;
      try {
        const saved = await DeepRead.Store.restoreComparisonBackup(this.session.key, page.fingerprint, slotFor(page.index,page.language,this.cacheSuffix));
        if (!saved) {
          page.hasBackup = false;
          this.refreshExport();
          this.setStatus(tr("本页没有可恢复的备份。", "No backup exists for this page."));
          return;
        }
        if (!this.root || this.page !== page) return;
        page.saved = saved;
        page.hasBackup = false;
        this.prepareUnits(page);
        this.paint();
        this.setStatus(tr("已恢复本页备份。", "Page backup restored."), "ok");
      } catch (error) { if (this.root) this.setStatus(DeepRead.util.formatError(error), "error"); }
    }

    settingsChanged(page) {
      const sameCache = this.cacheMode === (DeepRead.prefs.get("cache.separateModels") === true) &&
        (!this.cacheMode || this.cacheSignature === translationSignature());
      if (sameCache && page.layoutKey === DeepRead.RangeParser.layoutKey() && page.language === DeepRead.prefs.language()) return false;
      this.setAuto(false);
      this.status.textContent = tr("缓存、模型、提示词、解析器或语言已变更，请退出并重新打开对照。", "Cache, model, prompt, parser or language changed. Reopen comparison.");
      return true;
    }

    needsFigureScan(page) {
      return this.translationScope.figures && !page.bibliographyOnly && !page.figureLabelsCached &&
        (page.imageCandidates === undefined || page.imageCandidates.length > 0);
    }

    async translatePage(forceParse = false, automatic = false) {
      const page = this.page,
        token = this.controller;
      if (!page || !this.alive(token) || page.busy || this.book || this.exportJob) return;
      if (this.settingsChanged(page)) return;
      if (!forceParse && !this.needsParse(page) && !(this.parsed?.legacy && !page.partial) &&
          page.units.length > 0 && !page.units.some((u) => !u.translation) && !this.needsFigureScan(page)) {
        if (!automatic) {
          this.setStatus(
            tr(`第 ${page.index + 1} 页已全部译完（共 ${page.units.length} 处）。如需换模型或重译，请点「重新翻译…」。`,
              `Page ${page.index + 1} is already translated (${page.units.length} units). Use Retranslate… to redo it.`),
            "ok"
          );
        }
        return;
      }
      const limit = Math.floor(DeepRead.prefs.llmConfig().concurrency);
      clearTimeout(this.autoTimer);
      this.prefetchJob?.abort();
      this.prefetchJob = null;
      const job = this.pageJob = new AbortController();
      if (automatic) this.autoJob = job;
      const cancel = () => job.abort();
      token.signal.addEventListener("abort", cancel, { once: true });
      const signal = job.signal;
      const request = translationTransport(limit, signal);
      this.pageButton.textContent = tr("停止本页", "Stop page");
      page.busy = true;
      this.bookButton.disabled = this.retryParse.disabled = true;
      this.refreshExport();
      this.showProgress(0, 0);
      this.setStatus(tr(`正在准备第 ${page.index + 1} 页…`, `Preparing page ${page.index + 1}…`), "busy");
      try {
        let partials = null;
        if (forceParse || this.needsParse(page) || (this.parsed?.legacy && !page.partial)) {
          if (!DeepRead.LLM.isConfigured()) throw new Error(DeepRead.t("error.noLLM"));
          partials = await this.partialLayouts(page);
          const parse = () =>
            DeepRead.RangeParser.fill(this, page, [page.index], partials, signal, forceParse);
          if (forceParse) await parse();
          else await this.translateWhileParsing(page, parse, signal, request, true);
          if (signal.aborted || !this.alive(token)) return;
          page.partial = partials.get(page.index);
          this.prepareUnits(page);
        }
        if (signal.aborted || !this.alive(token)) return;
        this.updateStatus();
        this.setStatus(tr(`正在翻译第 ${page.index + 1} 页…`, `Translating page ${page.index + 1}…`), "busy");
        // A failed or incomplete page is retried by itself; work saved by an earlier try is kept.
        await DeepRead.Retry.run(
          () => this.translateUnits(page, signal, limit, undefined, null, request, partials),
          {
            signal,
            onRetry: (next, total) => {
              if (!this.alive(token) || signal.aborted) return;
              this.setStatus(
                tr(`第 ${page.index + 1} 页未译完，正在自动重试（${next}/${total}）…`,
                  `Page ${page.index + 1} incomplete; retrying automatically (${next}/${total})…`),
                "busy"
              );
            }
          }
        );
        if (!signal.aborted) await this.markPage(page);
        if (this.alive(token) && !signal.aborted) this.paint();
      } catch (error) {
        if (!signal.aborted && page.units.length) await this.markPage(page);
        if (automatic && !signal.aborted && this.alive(token)) this.setAuto(false);
        if (!signal.aborted) DeepRead.BatchQueue?.pageFailed(this.session, page.index, error, () => {
          if (this.root && this.page === page) this.translatePage();
        });
        if (this.alive(token) && !signal.aborted)
          this.setStatus(
            tr("本页翻译失败：", "Page translation failed: ") + DeepRead.util.formatError(error) + DeepRead.Retry.note(error),
            "error"
          );
      } finally {
        token.signal.removeEventListener("abort", cancel);
        page.busy = false;
        if (this.pageJob === job) {
          this.pageJob = this.autoJob = null;
          this.pageButton.textContent = tr("翻译本页", "Translate page");
          this.hideProgress();
          if (this.alive(token)) {
            this.bookButton.disabled = this.retryParse.disabled = false;
            this.refreshExport();
            if (signal.aborted) this.status.textContent = tr("本页翻译已停止", "Page translation stopped");
          }
          this.native?.schedule();
          if (signal.aborted && this.autoEnabled) this.queueAuto();
          else if (!signal.aborted && this.autoEnabled && this.alive(token) && !page.units.some((u) => !u.translation))
            this.prefetchNextPage(page.index + 1);
        }
      }
    }

    /** The "translate all" button: a finished paper gets a choice instead of a silent no-op. */
    async translateAll() {
      const { page } = this;
      if (!this.book && page?.fingerprint && !page.busy) {
        const known = await DeepRead.Store.comparisonProgress(this.session.key, page.language, this.cacheSuffix).catch(() => null);
        if (!this.root || this.page !== page) return;
        if (known?.complete && known.totalPages === this.count && !this.book) {
          const answer = await DeepRead.TaskUI.askDone(this.session.reader._window, { title: DeepRead.BatchQueue.displayTitle(this.session.item), pages: this.count, reading: true });
          if (answer === "again" && this.root) DeepRead.TranslationOptions.open(this, { retranslate: true });
          return;
        }
      }
      await this.translateBook();
    }

    async translateBook(indices, { restart = false } = {}) {
      if (this.book) {
        this.book.abort();
        return;
      }
      const current = this.page;
      if (!current || current.busy || !this.root || this.exportJob) return;
      if (this.settingsChanged(current)) return;
      const selected = indices
        ? DeepRead.PageRange.normalized(indices, this.count)
        : Array.from({ length: this.count }, (_, i) => i);
      const restricted = selected.length < this.count;
      const token = (this.book = new AbortController());
      this.setAuto(false);
      this.showProgress(0, selected.length, tr("页", "pages"));
      const signal = token.signal;
      const limit = Math.floor(DeepRead.prefs.llmConfig().concurrency);
      const { figures, tables } = this.translationScope;
      // Also shown in the task list, where it can be stopped.
      const task = DeepRead.BatchQueue?.track(this.session, {
        range: restricted ? DeepRead.PageRange.format(selected) : "", restart, total: selected.length, stop: () => token.abort()
      });
      const request = translationTransport(limit, signal, task?.gate);
      this.bookButton.textContent = tr("停止翻译", "Stop translation");
      this.retryParse.disabled = true;
      this.refreshExport();
      let visited = 0,
        originals = 0,
        fallbackPages = 0;
      let outcome = null;
      const failures = failureLog();
      const backedUp = new Map();
      const suffix = this.cacheSuffix;
      const doBackup = DeepRead.prefs.get("cache.backupOnRetranslate") !== false;
      const rollbackEmptyPages = async () => {
        let restoredCount = 0;
        for (const [idx, generation] of backedUp) {
          try {
            const slot = slotFor(idx, current.language, suffix);
            const restored = await DeepRead.Store.restoreComparisonBackup(this.session.key, current.fingerprint, slot, generation);
            if (!restored || this.book !== token) continue;
            restoredCount++;
            if (idx === current.index) {
              current.saved = restored;
              current.hasBackup = false;
              this.prepareUnits(current);
              this.paint();
            } else {
              this.native?.accept({ index: idx, saved: restored, hasBackup: false });
            }
          } catch (rollbackError) {
            DeepRead.log("Auto-rollback failed", String(rollbackError));
          }
        }
        return restoredCount;
      };
      this.prefetchJob?.abort();
      this.prefetchJob = null;
      try {
        const cfg = DeepRead.prefs.parserConfig();
        const partials = await this.collectLayouts(current, selected, { redo: restart });
        if (signal.aborted) return false;
        if (cfg.provider === "paddleocr" && this.needsDocumentParse() && !cfg.paddleToken) {
          if (selected.some(i => !partials.has(i))) throw Object.assign(new Error(tr("请先在设置中填写 PaddleOCR 的 AI Studio Token。", "Enter the PaddleOCR AI Studio token in settings.")), { setup: true });
        }
        if (restart) {
          if (!DeepRead.LLM.isConfigured()) throw Object.assign(new Error(DeepRead.t("error.noLLM")), { setup: true });
          this.status.textContent = tr("正在准备重新翻译所选页…", "Preparing to retranslate the selected pages…");
          // Only clear paper-level terms on full-document restart; per-page caches are
          // backed up and reset lazily right before each page actually begins translating
          // so stopping early or hitting an error never wipes untouched pages.
          if (!restricted && current.fingerprint) {
            await DeepRead.Store.saveComparisonData(
              this.session.key, current.fingerprint, "terms:v1:" + current.language + this.cacheSuffix, null
            );
            this.termCache = null;
          }
        }
        if (signal.aborted) return false;
        const missingDocument = this.needsDocumentParse() || this.parsed?.legacy;
        if (missingDocument && !DeepRead.LLM.isConfigured()) throw Object.assign(new Error(DeepRead.t("error.noLLM")), { setup: true });
        if (restart && selected.includes(current.index)) current.partial = partials?.get(current.index);
        if (missingDocument) task?.phase("parse");
        if (missingDocument && (restricted || partials.size)) {
          const parse = () => DeepRead.RangeParser.fill(this, current, selected, partials, signal);
          if (!restart && selected.includes(current.index) && !partials.has(current.index))
            await this.translateWhileParsing(current, parse, signal, request, restricted);
          else await parse();
          if (signal.aborted) return false;
          if (selected.includes(current.index)) {
            current.partial = partials.get(current.index);
            this.prepareUnits(current);
            this.paint();
          }
          const provider = DeepRead.RangeParser.layoutKey();
          // Pages taken over from another parser stay separate: each parser's boxes are read differently.
          if (!restricted && selected.every((i) => (partials.get(i).provider || provider) === provider)) {
            const items = selected.flatMap((i) => partials.get(i).items);
            const fallback = selected.some((i) => partials.get(i).fallback);
            this.parsed = { provider, items, fallback, fingerprint: current.fingerprint };
            await DeepRead.Store.saveComparisonData(
              this.session.key,
              current.fingerprint,
              `parse:${provider}`,
              { version: 3, items, fallback }
            );
            if (!fallback) await DeepRead.Store.deleteRangeParses(this.session.key, current.fingerprint, provider);
          }
        } else if (!restricted && missingDocument) {
          if (restart) await this.parseDocument(current, signal);
          else await this.translateWhileParsing(current, () => this.parseDocument(current, signal), signal, request);
          if (!signal.aborted) {
            this.prepareUnits(current);
            this.paint();
          }
        }
        if (signal.aborted) return false;
        this.termWarning = false;
        task?.phase("translate");
        const glossary = await this.paperTerms(current, signal, !restricted, request, restart && !restricted);
        if (signal.aborted) return false;
        const adapter = this.session.pdfAdapter();
        const order = selected.includes(current.index)
          ? [current.index, ...selected.filter((i) => i !== current.index)]
          : selected;
        const selection = restricted ? new Map(selected.map((i) => [i, partials?.get(i)])) : null;
        const workers = Math.min(12, limit, order.length);
        const pageConcurrency = workers === 1 ? limit : Math.max(2, Math.ceil(limit / workers));
        let next = 0;
        const run = async () => {
          while (next < order.length && !signal.aborted && !failures.stop) {
            const index = order[next++];
            try {
              // A page that fails or stays incomplete is retried automatically (3 tries in total). The first
              // try resets the page when retranslating; later tries continue from what was already saved.
              await DeepRead.Retry.run(async (attempt) => {
                this.status.textContent = tr(
                  `已处理 ${visited}/${selected.length} 页 · 正在翻译第 ${index + 1} 页`,
                  `Translating page ${index + 1} · ${visited} of ${selected.length} processed`
                );
                const reset = restart && attempt === 1;
                let page = current;
                if (reset) {
                  await DeepRead.Store.markPages(this.session.key, current.fingerprint, current.language, suffix, this.count, { [index]: false });
                  const cleared = await DeepRead.Store.restartComparisonTranslations(
                    this.session.key, current.fingerprint, current.language, [index], suffix, doBackup,
                    { clearTerms: false, layout: DeepRead.RangeParser.layoutKey() }
                  );
                  if (cleared.backedUp?.length) backedUp.set(index, cleared.generation);
                  if (signal.aborted || this.book !== token) return;
                  if (index === current.index) {
                    current.saved = cleared;
                    current.hasBackup = backedUp.has(index);
                    this.prepareUnits(current);
                    this.paint();
                  } else {
                    const [geometry, data] = await Promise.all([
                      adapter.pdfDocument.getPage(index + 1),
                      adapter.pdfDocument.getPageData({ pageIndex: index })
                    ]);
                    if (signal.aborted) return;
                    page = {
                      index,
                      language: current.language,
                      fingerprint: current.fingerprint,
                      view: geometry.view,
                      chars: data.chars || [],
                      saved: cleared,
                      partial: partials?.get(index), hasBackup: backedUp.has(index)
                    };
                    if (!figures && tables) await DeepRead.FigureOCR.restoreCached(this, page);
                    this.prepareUnits(page);
                    this.native?.accept(page);
                  }
                } else if (index !== current.index) {
                  const [geometry, data, saved] = await Promise.all([
                    adapter.pdfDocument.getPage(index + 1),
                    adapter.pdfDocument.getPageData({ pageIndex: index }),
                    DeepRead.Store.comparisonData(
                      this.session.key,
                      current.fingerprint,
                      slotFor(index, current.language, this.cacheSuffix)
                    )
                  ]);
                  if (signal.aborted) return;
                  page = {
                    index,
                    language: current.language,
                    fingerprint: current.fingerprint,
                    view: geometry.view,
                    chars: data.chars || [],
                    saved,
                    partial: partials?.get(index),
                    hasBackup: backedUp.has(index)
                  };
                  if (!figures && tables) await DeepRead.FigureOCR.restoreCached(this, page);
                  this.prepareUnits(page);
                  await this.keepAdopted(page);
                }
                try {
                  await this.translateUnits(page, signal, pageConcurrency, glossary, selection, request, partials);
                } finally {
                  if (!signal.aborted) await this.markPage(page);
                }
                if (signal.aborted) return;
                if (page.saved?.translations?.length) backedUp.delete(index);
                this.native?.accept(page);
                if (!page.units.length) originals++;
                if (page.partial ? page.partial.fallback : this.parsed?.fallback) fallbackPages++;
                visited++;
              }, {
                signal,
                onRetry: (next, total) => {
                  if (this.book !== token || signal.aborted) return;
                  this.status.textContent = tr(
                    `第 ${index + 1} 页未译完，正在自动重试（${next}/${total}）…`,
                    `Page ${index + 1} incomplete; retrying automatically (${next}/${total})…`
                  );
                }
              });
              if (signal.aborted) return;
              failures.ok();
              task?.page(index);
            } catch (error) {
              if (signal.aborted) return;
              failures.add(index + 1, error);
            } finally {
              if (this.book === token && !signal.aborted)
                this.showProgress(visited, selected.length, tr("页", "pages"));
            }
          }
        };
        await Promise.all(Array.from({ length: workers }, run));
        if (signal.aborted) {
          if (backedUp.size) await rollbackEmptyPages();
          return;
        }
        if (failures.stop) throw failures.stop.error;
        const autoRestored = backedUp.size ? await rollbackEmptyPages() : 0;
        const incomplete = failures.pages.sort((a, b) => a - b).join(", ");
        const failureNote = DeepRead.Retry.note(failures.error);
        outcome = failures.error
          ? { state: "partial", error: failures.error, failedPages: failures.pages }
          : { state: "done", idle: !!task && !task.gate.sent };
        if (outcome.idle) {
          this.setStatus(tr(`这 ${visited} 页之前已经全部译完，本次没有调用模型。如需换模型或重译，请点「重新翻译…」。`,
            `These ${visited} pages were already translated; the model was not called. Use Retranslate… to redo them.`), "ok");
          return true;
        }
        this.status.textContent =
          tr(`已处理 ${visited} 页`, `Processed ${visited} pages`) +
          (originals ? tr(`，其中 ${originals} 页沿用原页`, ` · ${originals} original-only pages`) : "") +
          (fallbackPages
            ? tr(` · ${fallbackPages} 页使用了 PDF 文字层`, ` · ${fallbackPages} pages used the PDF text layer`)
            : "") +
          (incomplete
            ? tr(
                ` · 以下页仍有待译段落${failureNote}，可再次翻译所选页：${incomplete}`,
                ` · Pending passages on pages ${incomplete}${failureNote}. Select those pages to resume.`
              )
            : "");
        if (autoRestored) this.status.textContent += tr(` · 已恢复 ${autoRestored} 页旧译文`, ` · Restored ${autoRestored} previous pages`);
        if (this.termWarning)
          this.status.textContent += tr(" · 本次术语提取未完成", " · Paper terminology unavailable");
        return !failures.error;
      } catch (error) {
        const autoRestored = backedUp.size ? await rollbackEmptyPages() : 0;
        outcome = { state: visited > originals ? "partial" : "failed", error, failedPages: failures.pages };
        if (!signal.aborted && this.root)
          this.setStatus(
            (failures.stop
              ? tr(`第 ${failures.stop.page} 页未完成：`, `Page ${failures.stop.page} failed: `)
              : tr("翻译未完成：", "Translation incomplete: ")) + DeepRead.util.formatError(error) + DeepRead.Retry.note(error) +
            (autoRestored ? tr(` · 已自动保留 ${autoRestored} 页原译文`, ` · Auto-restored ${autoRestored} previous page(s)`) : ""),
            "error"
          );
      } finally {
        task?.finish(signal.aborted ? { state: "stopped" } : outcome || { state: "stopped" });
        if (this.book === token) {
          const message = this.status.textContent;
          const tone = this.status.dataset.tone || "";
          this.book = null;
          if (restart) this.paper = null; // Layouts and translations were just redone.
          this.hideProgress();
          this.bookButton.textContent = tr("翻译全文", "Translate all pages");
          this.updateStatus();
          this.native?.schedule();
          this.setStatus(
            signal.aborted ? tr(`已停止，已处理 ${visited} 页`, `Stopped after processing ${visited} pages`) : message,
            signal.aborted ? "" : tone
          );
        }
      }
    }

    refreshExport() {
      const units = this.page?.units;
      const busy = !!this.book || !!this.exportJob || !!this.page?.busy;
      if (!busy && !this.pageJob && this._deferredPrefs) {
        this._deferredPrefs = false;
        this.schedulePrefSync();
      }
      this.pageButton.disabled = !units || !!this.book || !!this.exportJob || (!!this.page?.busy && !this.pageJob);
      this.autoButton.disabled = !units || !!this.book || !!this.exportJob;
      if (this.modelPick) this.modelPick.disabled = this.effortPick.disabled =
        !units || busy || !!this.pageJob;
      if (this.reviewButton) {
        this.reviewButton.disabled = !units || busy;
      }
      if (this.googleButton) {
        this.googleButton.disabled = !units || busy;
      }
      this.restoreButton.hidden = !this.page?.hasBackup;
      this.restoreButton.disabled = !units || busy;
      this.retranslateButton.disabled = this.exportControl.disabled = !units || busy;
    }

    async savePDF(scope = "page", path, options = {}) {
      const current = this.page;
      if (!current?.units || current.busy || this.book || this.exportJob || !this.root) return false;
      if (this.settingsChanged(current)) return false;
      const start = this.pageIndex;
      const whole = scope === "all" || scope === "dual-all";
      const indices = options.indices ? DeepRead.PageRange.normalized(options.indices,this.count)
        : whole ? Array.from({length:this.count}, (_,i) => i) : [start];
      const layout = options.layout || (scope.startsWith("dual-") ? "parallel" : "mono");
      const bilingual = layout !== "mono", translationFirst = bilingual && !!options.translationFirst;
      const toLibrary = options.destination === "library";
      const exporter = DeepRead.ParallelExport;
      const output = exporter.description(this,indices,layout,translationFirst);
      const token = this.exportJob = new AbortController(), signal = token.signal;
      this.prefetchJob?.abort();
      this.prefetchJob = null;
      this.refreshExport();
      const signatures = [];
      let tmpPath, libraryPath, message = "";
      try {
        if (toLibrary) {
          const lib = Zotero.Libraries.get(this.session.item.libraryID);
          if (!lib.editable || !lib.filesEditable)
            throw new Error(tr("当前文库不能添加附件，请选择保存文件。", "This library cannot accept files. Choose Save to file."));
          path = libraryPath = PathUtils.join(PathUtils.tempDir, "deepread-export-"+crypto.randomUUID()+".pdf");
        } else if (!path) {
          path = await exporter.choose(this,output.name);
          if (!path) return false;
        }
        const source = await this.session.item.getFilePathAsync();
        if (source && Zotero.File.pathToFile(source).equals(Zotero.File.pathToFile(path)))
          throw new Error(
            tr("请选择新的文件名，以保留原论文。", "Choose a new file name to keep the source PDF.")
          );
        if (signal.aborted) return false;
        this.exportControl.disabled = true;
        this.bookButton.textContent = tr("停止导出", "Stop export");
        const pdf = await DeepRead.ParallelPDF.create();
        pdf.setTitle((this.session.item.attachmentFilename || "hand-fleet-read") + ` · ${current.language}` +
          (bilingual ? tr(" · 双语对照"," · Bilingual") : ""));
        const facing = await DeepRead.ParallelPDF.facingDocument(pdf,this,source,{layout,translationFirst});
        for (const i of indices) {
          if (signal.aborted) return false;
          await this.showPage(i, token);
          if (signal.aborted) return false;
          if (!this.page?.units) throw new Error(this.status.textContent);
          if (this.needsParse() || this.page.units.some((u) => !u.translation))
            throw new Error(
              tr(
                `第 ${i + 1} 页还有待译内容，请先翻译再保存。`,
                `Page ${i + 1} has untranslated content. Translate it before saving.`
              )
            );
          this.bookButton.disabled = false;
          this.status.textContent = tr(`正在保存第 ${i + 1} 页…`, `Saving page ${i + 1}…`);
          if (toLibrary) signatures.push(await exporter.digest([this.page.index, this.page.view, this.page.transform,
            this.page.styleProfile?.roles, PLAN.records(this.page.units)]));
          await DeepRead.ParallelPDF.append(pdf, this, signal, facing);
        }
        if (signal.aborted) return false;
        if (facing) await facing.finish(signal);
        if (signal.aborted) return false;
        const bytes = await pdf.save();
        if (signal.aborted) return false;
        tmpPath = `${path}.${crypto.randomUUID()}.tmp`;
        await IOUtils.write(path, Uint8Array.from(bytes), { tmpPath });
        if (toLibrary) {
          if (signal.aborted) return false;
          const item = await exporter.attach(this,path,output,current.fingerprint,[current.language,layout,translationFirst,signatures]);
          message = tr("译稿已加入 Zotero 文库", "PDF added to the Zotero library");
          return item;
        }
        message = bilingual ? tr("已保存双语对照 PDF","Bilingual PDF saved") : tr("已保存译文 PDF", "Translated PDF saved");
        return true;
      } finally {
        if (tmpPath) await IOUtils.remove(tmpPath, { ignoreAbsent: true });
        if (libraryPath) await IOUtils.remove(libraryPath, { ignoreAbsent: true });
        if (this.exportJob === token) {
          this.releaseSurface(this.exportSurface);this.exportSurface=null;this.exportJob=null;
          this.bookButton.textContent=tr("翻译全文","Translate all pages");
          await this.showPage(this.native.active ?? start,null,true);
          if (this.root) { this.refreshExport(); this.native?.schedule(); }
          if (this.root && (message || signal.aborted)) this.status.textContent = message || tr("已停止导出","Export stopped");
        }
      }
    }

    paint() {
      if(!this.surface?.page)return;
      this.paintSurface(this.surface);
      if(!this.book && !this.exportJob)this.updateStatus();
    }

    paintSurface(surface) {
      if(surface.nativeLayer)this.native?.mount(surface);
      const {page, source, target, extra, doc:hdoc}=surface, canvas=target.canvas;
      surface._blocks = null;
      page.sharpened = null;
      page.supplements = [];
      page.dirtyRects = [];
      page.originalArtwork = 0;
      const hasTranslations = page.units.some((u) => u.translation);
      if (!hasTranslations) {
        if (!surface.nativeLayer && page.rasterReady && source.canvas.width && source.canvas.height) {
          canvas.width = source.canvas.width;
          canvas.height = source.canvas.height;
          canvas.getContext("2d", { willReadFrequently: true }).drawImage(source.canvas, 0, 0);
        } else if (canvas.width && canvas.height) {
          canvas.getContext("2d", { willReadFrequently: true }).clearRect(0, 0, canvas.width, canvas.height);
        }
        target.stage.replaceChildren(canvas);
        extra.replaceChildren();
        page.unplaced = 0;
        this.native?.painted(surface);
        return;
      }
      if (!page.rasterReady || !source.canvas.width || !source.canvas.height) {
        this.ensureSurfaceRaster(surface)
          .then((ok) => {
            if (ok && this.root && surface.page === page && !surface.controller.signal.aborted) {
              this.paintSurface(surface);
              if (this.surface === surface && !this.book && !this.exportJob) this.updateStatus();
            }
          })
          .catch((error) => DeepRead.log("Lazy surface raster failed", String(error)));
        return;
      }
      if (canvas.width !== source.canvas.width || canvas.height !== source.canvas.height) {
        canvas.width = source.canvas.width;
        canvas.height = source.canvas.height;
      }
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      ctx.drawImage(source.canvas, 0, 0);
      target.stage.replaceChildren(canvas); extra.replaceChildren();
      const kx = canvas.width / page.width, ky = canvas.height / page.height;
      const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const notes = [], frames=[];
      const eraseGaps = (rects, patches, colors, angle) => {
        if (patches.some(Boolean)) return;
        for (const gap of lineGaps(rects, angle)) {
          const x = Math.floor(gap.left * kx), y = Math.floor(gap.top * ky);
          ctx.fillStyle = `rgb(${colors[gap.of].join(",")})`;
          ctx.fillRect(x, y, Math.ceil((gap.left + gap.width) * kx) - x, Math.ceil((gap.top + gap.height) * ky) - y);
          page.dirtyRects.push(gap);
        }
      };
      for (const [sourceIndex, u] of page.units.entries()) {
        if (!u.translation) continue;
        // A fully protected native unit (for example a file tree) already
        // has its exact source spelling, alignment and connectors on canvas.
        if (u.codeVerbatim || u.retainedOriginal) continue;
        if (u.matched && u.verbatim && u.translation === u.modelText &&
            u.tokens.every(t => (t.display ?? t.source) === t.source)) continue;
        if (u.matched && u.rects.length && u.rects.every(rect => DeepRead.ParallelInk.flatSource(rect,page,pixels))) continue;
        const artwork = ["figure_label", "table_label", "image", "figure", "chart", "table"].includes(u.role);
        const type=DeepRead.PaperStyles.styleFor(u,page.styleProfile);
        const chinese = /^zh(?:-|$)/i.test(page.language);
        const rects = u.placed ? u.masks.map((r) => project(r, page.transform)) : [];
        const colors = rects.map(r => u.verifiedLabel ? null : paperColor(pixels, r, kx, ky));
        const patches = rects.map((_, i) => {
          if (!u.verifiedLabel && ((!u.typewriterHeading && colors[i]) || !u.matched || rects.length !== 1)) return null;
          const patch = DeepRead.ParallelInk.labelPatch(pixels, u.masks[i], page, u.size);
          // A horizontal rule can occupy all samples along one edge of a
          // one-line header. Use its near-white interior and preserve the rule.
          if (patch && (u.verifiedLabel || Math.min(...patch.color) >= (u.typewriterHeading ? 205 : 230))) {
            colors[i] = patch.color;
            return patch;
          }
          return null;
        });
        const isAbsorbedStub = u.bridge?.kind === "absorbed";
        if (isAbsorbedStub) {
          if (!rects.length || colors.some((c) => !c)) continue;
          const originalRect = project(u.rect, page.transform);
          const block = h(hdoc, "div", "dr-parallel-text");
          const angle = orientation(u, page);
          block.style.transformOrigin = "0 0";
          block.style.transform = `rotate(${angle * 90}deg)`;
          block.style.left = `${originalRect.left + (angle === 1 || angle === 2 ? originalRect.width : 0)}px`;
          block.style.top = `${originalRect.top + (angle === 2 || angle === 3 ? originalRect.height : 0)}px`;
          block.style.width = `${angle % 2 ? originalRect.height : originalRect.width}px`;
          block.style.height = `${angle % 2 ? originalRect.width : originalRect.height}px`;
          block.style.overflow = "visible";
          const note = h(hdoc, "div", "dr-bridge-note dr-bridge-absorbed");
          note.dataset.dir = u.bridge.dir || "next";
          note.textContent = u.bridge.label || DeepRead.ParallelBridge?.labelFor(u.bridge.dir, page.language) || u.translation;
          Object.assign(note.style, {
            color: "rgba(110, 118, 129, 0.72)",
            fontSize: `${Math.max(8, Math.min(12, u.size * Math.hypot(page.transform[0], page.transform[1]) * 0.86))}px`,
            fontWeight: "400",
            fontStyle: "normal",
            userSelect: "none",
            pointerEvents: "none"
          });
          block.append(note);
          target.stage.append(block);
          const masks = rects.map(r => [Math.floor(r.left*kx), Math.floor(r.top*ky),
            Math.ceil((r.left+r.width)*kx)-Math.floor(r.left*kx), Math.ceil((r.top+r.height)*ky)-Math.floor(r.top*ky)]);
          page.dirtyRects.push(...rects);
          for (let i = 0; i < masks.length; i++) {
            if (patches[i]) { patches[i].erase(ctx); continue; }
            ctx.fillStyle = `rgb(${colors[i].join(",")})`;
            ctx.fillRect(...masks[i]);
          }
          eraseGaps(rects, patches, colors, angle);
          continue;
        }
        const originalFragment = hdoc.importNode(this.session.overlay._translationContent(u, u.translation, page.language), true);
        let fragment = materialize(hdoc,originalFragment,u,page,source.canvas,pixels);
        // A template often uses italics for the entire English abstract.
        // Set Chinese prose upright while keeping inline math in its original face.
        if (chinese && type?.role === "body" && u.allItalic) {
          for (const mark of fragment.querySelectorAll("em, i"))
            if (!mark.closest("[role=math]")) mark.replaceWith(...mark.childNodes);
        }
        if (type?.role.endsWith("Caption")) DeepRead.PaperStyles.captionLabel(fragment);
        if(!u.title && !u.caption && /^zh(?:-|$)/i.test(page.language)) DeepRead.PaperType.separateLead(fragment,u.modelText);
        if (u.bridge?.kind === "suffix" || u.bridge?.kind === "prefix") {
          const tag = h(hdoc, "span", "dr-bridge-note");
          const label = u.bridge.label || DeepRead.ParallelBridge?.labelFor(u.bridge.dir, page.language) || "";
          if (label) {
            tag.textContent = u.bridge.kind === "prefix" ? `${label}　` : `　${label}`;
            tag.style.color = "rgba(110, 118, 129, 0.72)";
            if (u.bridge.kind === "prefix") fragment.prepend(tag);
            else fragment.append(tag);
          }
        }
        if (!rects.length || colors.some((c) => !c)) {
          if (artwork) page.originalArtwork++;
          else { notes.push([u, fragment]); page.supplements.push(u); }
          continue;
        }
        const originalRect = project(u.rect, page.transform), r = {...originalRect};
        const block = h(hdoc, "div", "dr-parallel-text");
        DeepRead.PaperType.apply(block, page.language);
        // Rotate the translated line with the source's writing direction, including
        // PDF /Rotate and the reader's own rotation. The source canvas uses this viewport too.
        const angle = orientation(u,page);
        let layoutUnit=u;
        if(angle===0 && u.titleInsets) {
          const k=Math.hypot(page.transform[0],page.transform[1]);
          r.top-=u.titleInsets[0]*k;r.height+=(u.titleInsets[0]+u.titleInsets[1])*k;
        }
        if(angle===0 && !u.panelCaption && ["table_label","figure_label","algorithm_step"].includes(u.role) && patches.length===1 && patches[0]) {
          const mask=rects[0];
          const left=patches[0].left+Math.max(0,r.left-mask.left);
          const right=patches[0].right+Math.max(0,mask.left+mask.width-r.left-r.width);
          // The marker is redrawn from the source at its original position.
          // Keep the translated heading beside it even when there is open
          // white space at both ends of the printed line.
          const printedPanelMarker = u.role === "figure_label" && u.markerRect && /^\([a-z]\)$/iu.test(u.marker);
          if(u.flushRight) {
            r.left-=left;r.width+=left;
          } else if(!u.flushLeft && !printedPanelMarker && u.role!=="algorithm_step" && Math.min(left,right)>1 && Math.abs(left-right)<u.size*.8) {
            r.left-=left;r.width+=left+right;layoutUnit={...u,centered:true};
          } else r.width+=right;
        }
        if (angle % 2 && u.verifiedLabel && patches.length === 1 && patches[0]) {
          // Keep the word's endpoint next to its axis tick or attention line.
          // A rotated label can grow lengthwise in the verified blank strip.
          const {above=0,below=0} = patches[0];
          if (above || below) {
            const up = above >= below;
            if (up) r.top -= above;
            r.height += up ? above : below;
            layoutUnit = {...u,flushRight:up ? angle === 1 : angle === 3};
          }
        }
        block.style.transformOrigin = "0 0";
        block.style.transform = `rotate(${angle * 90}deg)`;
        block.style.left = `${r.left + (angle === 1 || angle === 2 ? r.width : 0)}px`;
        block.style.top = `${r.top + (angle === 2 || angle === 3 ? r.height : 0)}px`;
        block.style.width = `${angle % 2 ? r.height : r.width}px`;
        block.style.height = `${(angle % 2 ? r.width : r.height) + (angle===0 && !u.title ? u.clearance || 0 : 0)}px`;
        if (u.labelBold) block.style.fontWeight = "700";
        const typographyStyle = page.styleProfile?.style || DeepRead.PaperStyles.typographyMode?.() || "academic";
        const googleMode = typographyStyle === "google";
        // In Google mode, keep unified charcoal ink across prose/headings/captions
        // and only preserve original source ink on verified diagram labels or dark backgrounds.
        const allowSourceInk = !u.lightInk && (!googleMode || u.role === "figure_label");
        const sourceInk = allowSourceInk && (page.stageNoteInks?.get(u.owner) || (u.styleSamples && DeepRead.ParallelInk.inkColor(
          {samples:u.styleSamples,mutedCredit:u.creditLabel},page,pixels)));
        if (u.lightInk) block.style.color = "white";
        else if (sourceInk) block.style.color = sourceInk;
        else if (colors[0][0] * 0.21 + colors[0][1] * 0.72 + colors[0][2] * 0.07 < 115) block.style.color = "white";
        if (u.title && u.boldTitle) block.classList.add("dr-parallel-title");
        if (u.role === "figure_label" || (!type && u.title) || googleMode) block.classList.add("dr-paper-sans");
        if (googleMode) block.classList.add("dr-paper-google");
        DeepRead.PaperStyles.applyLabelFace(block, u, page.language, typographyStyle);
        if (!type && !["figure_label", "table_label"].includes(u.role) && chinese) {
          block.style.fontWeight = u.title ? "700" : (googleMode ? "400" : "500");
        }
        if (!type && u.allItalic && !chinese) block.style.fontStyle='italic';
        target.stage.append(block);
        if (type) layoutUnit={...layoutUnit,allItalic:false,title:type.weight===700,
          boldTitle:type.weight===700,caption:type.role.endsWith("Caption"),centered:["documentTitle","heading","subheading","metadata","runningTitle"].includes(type.role) && u.centered};
        const metrics=DeepRead.ParallelTypeset.draw(block, layoutUnit, fragment,
          u.size*Math.hypot(page.transform[0],page.transform[1]),type);
        // Keep the original chart or table when the complete label cannot fit.
        // Erase the source only after the replacement layout is ready.
        if (artwork && block.dataset.overflow) {
          block.remove();
          page.originalArtwork++;
          continue;
        }
        const masks = rects.map(r => [Math.floor(r.left*kx), Math.floor(r.top*ky),
          Math.ceil((r.left+r.width)*kx)-Math.floor(r.left*kx), Math.ceil((r.top+r.height)*ky)-Math.floor(r.top*ky)]);
        page.dirtyRects.push(...rects);
        for (let i = 0; i < masks.length; i++) {
          if(patches[i]) { patches[i].erase(ctx);continue; }
          ctx.fillStyle = `rgb(${colors[i].join(",")})`;
          ctx.fillRect(...masks[i]);
        }
        if (!artwork) eraseGaps(rects, patches, colors, angle);
        if (u.markerRect && !type) {
          const m=project(u.markerRect,page.transform), x=Math.max(0,Math.floor(m.left*kx)-1), y=Math.max(0,Math.floor(m.top*ky)-1);
          const w=Math.ceil((m.left+m.width)*kx)-x+1, ht=Math.ceil((m.top+m.height)*ky)-y+1;
          ctx.drawImage(source.canvas,x,y,w,ht,x,y,w,ht);
        }
        const keepOriginal = artwork ? () => {
          for (const mask of masks) ctx.drawImage(source.canvas,...mask,...mask);
          block.remove();
          page.originalArtwork++;
        } : null;
        frames.push({unit:u,block,angle,sourceRect:originalRect,rect:{...r,height:r.height+(angle===0&&!u.title?u.clearance||0:0)},style:type,metrics,keepOriginal});
        if (block.dataset.overflow) page.supplements.push(u);
        block.dataset.sourceUnit = String(sourceIndex);
        block.dataset.sourceRect=[originalRect.left,originalRect.top,originalRect.width,originalRect.height].join(" ");
      }
      DeepRead.ParallelFlow.render(frames,page,canvas);
      // A frame may fit initially but overflow after column reflow. Make the
      // complete translation available rather than silently clipping it.
      for (const frame of frames) {
        if (!frame.keepOriginal && frame.block.dataset.overflow && !page.supplements.includes(frame.unit))
          page.supplements.push(frame.unit);
      }
      if (notes.length) {
        const detail = h(hdoc, "details", "dr-parallel-unplaced"); detail.open = true;
        detail.append(h(hdoc, "summary", "", tr(`单独显示的译文（${notes.length}）`, `Translations outside the page (${notes.length})`)));
        for (const [u, frag] of notes) {
          const row = h(hdoc, "div", "dr-parallel-passage");
          const translated = h(hdoc, "div");
          DeepRead.PaperType.apply(translated, page.language);
          const type=DeepRead.PaperStyles.styleFor(u,page.styleProfile);
          if (type) DeepRead.PaperStyles.apply(translated,type,4/3);
          DeepRead.PaperStyles.applyLabelFace(translated,u,page.language);
          translated.append(frag);
          row.append(h(hdoc, "div", "", u.source), translated); detail.append(row);

        }
        extra.append(detail);
      }
      page.unplaced=notes.length;
      this.native?.painted(surface);
    }

    updateStatus() {
      const page=this.page, notes=page.unplaced || 0, artwork=page.originalArtwork || 0;
      const total = page.units.length, translated = page.units.filter((u) => u.translation).length;
      this.refreshExport();
      this.retryParse.hidden = !(page.partial ? page.partial.fallback : this.parsed?.fallback) || !!this.legacyData?.contentList?.length;
      const pendingDownload = (page.partial || this.parsed)?.downloadJob;
      this.retryParse.textContent = pendingDownload ? tr("重试结果下载","Retry result download") : tr("重试解析服务","Retry parser");
      this.retryParse.disabled = !!this.book || !!this.exportJob || !!page.busy;
      const parse = this.needsParse();
      this.bookButton.disabled = !!page.busy;
      if (this.pageJob) this.showProgress(translated, total, tr("处", "units"));
      const position = tr(`第 ${page.index + 1} / ${this.count} 页`, `Page ${page.index + 1} / ${this.count}`);
      const parser = DeepRead.prefs.parserConfig();
      const used = page.partial?.provider;
      const label = used && used !== DeepRead.RangeParser.layoutKey()
        ? tr(`沿用本文已有版面（${decodeURIComponent(used.replace(/^paddleocr:/u, ""))}）`, `Using this paper's saved layout (${decodeURIComponent(used.replace(/^paddleocr:/u, ""))})`)
        : parser.provider === "paddleocr" ? parser.paddleModel : parser.provider;
      this.setStatus(
        position + " · " + label + " · " + (parse ? tr("待解析", "Awaiting parsing")
          : total ? tr(`已译 ${translated}/${total} 处`, `${translated}/${total} translated`)
            + (total > translated ? tr(` · 待译 ${total-translated} 处`, ` · ${total-translated} pending`) : "")
            + (notes ? tr(` · 单独显示 ${notes} 处`, ` · ${notes} separate`) : '')
            + (artwork ? tr(` · ${artwork} 处图表保留原文`, ` · ${artwork} figure or table passages kept as printed`) : '')
            + (page.supplements.length>notes ? tr(` · 长段全文 ${page.supplements.length-notes} 处`, ` · ${page.supplements.length-notes} full passages`) : '')
          : page.bibliographyOnly ? tr("参考文献沿用原页版式。", "Bibliography shown as printed in the original.")
            : tr("本页保留原图。扫描正文需要可用的 OCR 解析结果。", "Original page shown. Scanned text needs OCR results."))
        + ((page.partial ? page.partial.fallback : this.parsed?.fallback) ? (pendingDownload
          ? tr(" · MinerU 结果未能下载，当前使用 PDF 文字层"," · MinerU download unavailable, using the PDF text layer")
          : tr(" · 本次使用 PDF 文字层"," · Using PDF text layer")) : "")
        + (page.figureError ? tr(" · 图内文字识别未完成，保留原图"," · Figure text unavailable, original artwork shown")
          : page.imageCandidates?.length ? tr(" · 图内文字待识别"," · Figure labels pending") : ""),
        this.pageJob ? "busy" : ""
      );
    }

    async openPassages(surface) {
      this.passageDialog?.close();
      const { page } = surface;
      if (page.supplements?.length && (!page.rasterReady || !surface.source.canvas.width || !surface.source.canvas.height)) {
        await this.ensureSurfaceRaster(surface);
        if (!this.root || surface.controller.signal.aborted) return;
      }
      const doc = this.doc,
        googleMode = DeepRead.prefs.get("reading.googleTypography") === true,
        dialog = (this.passageDialog = h(doc, "dialog", "dr-translation-options dr-native-passages" + (googleMode ? " dr-google-mode" : "")));
      const title = h(doc, "h2", "", tr("完整译文 · 第 ", "Full passages · Page ") + (surface.index + 1));
      dialog.setAttribute("aria-label", title.textContent);
      dialog.append(title);
      const canvas = surface.source.canvas;
      const pixels = canvas.width > 0 && canvas.height > 0
        ? canvas.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, canvas.width, canvas.height)
        : null;
      const pending = page.units.filter(u => !u.translation);
      if (page.supplements.length) {
        if (pending.length) {
          dialog.append(h(doc, "h3", "", tr("完整译文", "Full passages") + " (" + page.supplements.length + ")"));
        }
        for (const u of page.supplements) {
          const card = h(doc, "div", "dr-passage-item");
          const body = h(doc, "p");
          DeepRead.PaperType.apply(body, page.language);
          const fragment = doc.importNode(
            this.session.overlay._translationContent(u, u.translation, page.language),
            true
          );
          body.append(materialize(doc, fragment, u, page, canvas, pixels));
          card.append(body);
          dialog.append(card);
        }
      }
      const actions = h(doc, "div", "dr-options-actions");
      const close = h(doc, "button", "", tr("关闭", "Close"));
      close.type = "button";
      close.onclick = () => dialog.close();
      actions.append(close);
      if (pending.length) {
        dialog.append(h(doc, "h3", "", tr("待补译原文", "Pending translation") + " (" + pending.length + ")"));
        for (const u of pending) dialog.append(h(doc, "blockquote", "dr-review-original", u.source));
        const retry = h(doc, "button", "", tr("补译本页", "Translate this page"));
        retry.type = "button";
        retry.disabled = !!this.book || !!this.exportJob || !!this.page?.busy;
        retry.onclick = async () => {
          dialog.close();
          if (this.page !== page) await this.showPage(surface.index);
          if (this.page === page || this.pageIndex === surface.index) this.translatePage();
        };
        actions.append(retry);
      }
      dialog.append(actions);
      DeepRead.util.wireDialogBackdrop(dialog, () => dialog.close());
      this.root.append(dialog);
      dialog.addEventListener(
        "close",
        () => {
          dialog.remove();
          if (this.passageDialog === dialog) { this.passageDialog = null; this.queueAuto(); }
        },
        { once: true }
      );
      dialog.showModal();
      close.focus();
    }

    /**
     * Translate the entire PDF silently in the background without mounting the
     * split-view UI or stealing tab focus. Reuses the exact same parser, term
     * extraction, cross-page bridge stitching, backup and SQLite cache pipeline.
     */
    async runBackgroundBook({ restart = false, redone = new Set(), since = 0, signal: externalSignal, gate = null, onProgress, onStatus, onPhase, onPage } = {}) {
      // `redone`: pages an interrupted retranslation has finished already. They are not paid for twice.
      // `since`: when that retranslation was asked for. Backups made after it hold the text from before.
      const fresh = restart && !redone.size;
      if (this.book || this.exportJob) {
        throw Object.assign(new Error(tr("该文献正在翻译或导出中。", "This paper is already translating or exporting.")), { noRetry: true });
      }
      if (!DeepRead.LLM.isConfigured()) throw Object.assign(new Error(DeepRead.t("error.noLLM")), { noRetry: true, setup: true });
      const win = this.session.reader._iframeWindow;
      const app = raw(win)?.PDFViewerApplication;
      const pdfDoc = app?.pdfDocument;
      if (!pdfDoc) throw new Error(tr("PDF 尚未就绪。", "PDF document is not ready."));
      const adapter = this.session.pdfAdapter();
      const fingerprint = Array.from(pdfDoc.fingerprints || []).join("/");
      const count = pdfDoc.numPages;
      if (!count || !fingerprint) {
        throw Object.assign(new Error(tr("无法读取 PDF 页数或指纹。", "Could not read PDF page count or fingerprint.")), { noRetry: true });
      }
      const language = DeepRead.prefs.language();
      const provider = DeepRead.RangeParser.layoutKey();
      this.cacheMode = DeepRead.prefs.get("cache.separateModels") === true;
      this.cacheSuffix = await ParallelReader.computeCacheSuffix();
      this.cacheSignature = translationSignature();
      this.count = count;
      if (this.parsed?.fingerprint !== fingerprint || this.parsed?.provider !== provider) this.parsed = null;
      const controller = new AbortController();
      const onExternalAbort = () => controller.abort();
      if (externalSignal) {
        if (externalSignal.aborted) return { status: "aborted", visited: 0, total: count, failedPages: [], skipped: false };
        externalSignal.addEventListener("abort", onExternalAbort, { once: true });
      }
      const signal = controller.signal;
      this.book = controller;
      const prevStatus = this.status;
      const prevOnStage = this._onStage;
      this._onStage = (ev) => {
        if (ev?.text) onStatus?.(ev.text);
      };
      const sink = {
        _text: "",
        get textContent() { return this._text; },
        set textContent(v) { this._text = String(v || ""); onStatus?.(this._text); }
      };
      const hadLiveUI = !!this.root;
      if (!hadLiveUI) this.status = sink;
      const backedUp = new Map();
      const suffix = this.cacheSuffix;
      const doBackup = DeepRead.prefs.get("cache.backupOnRetranslate") !== false;
      const rollbackEmptyPages = async () => {
        for (const [idx, generation] of backedUp) {
          try {
            const slot = slotFor(idx, language, suffix);
            const restored = await DeepRead.Store.restoreComparisonBackup(this.session.key, fingerprint, slot, generation, { fill: true });
            if (restored && this.native?.ready) this.native.accept({ index: idx, saved: restored, hasBackup: false });
          } catch (rollbackError) {
            DeepRead.log("Background auto-rollback failed", String(rollbackError));
          }
        }
      };
      let visited = 0, originals = 0, skippedPages = 0;
      const failures = failureLog();
      try {
        // Another computer may have translated this paper already.
        if (DeepRead.AutoSync?.enabled()) await DeepRead.AutoSync.opened(await DeepRead.Papers.identify(this.session, fingerprint));
        // Load any existing document parse cache for the active provider.
        if (provider !== "builtin" && !this.legacyData?.contentList && !this.parsed) {
          const storedParse = await DeepRead.Store.comparisonData(this.session.key, fingerprint, `parse:${provider}`);
          if (storedParse && !(provider.startsWith("paddleocr:") && storedParse.fallback)) {
            this.parsed = {
              provider,
              items: Array.isArray(storedParse) ? storedParse : storedParse.items,
              legacy: Array.isArray(storedParse),
              fallback: !!storedParse.fallback,
              downloadJob: storedParse.downloadJob,
              fingerprint
            };
          }
        }
        await this.loadPaper(fingerprint, language);
        const cfg = DeepRead.prefs.parserConfig();
        const refPage = { index: 0, language, fingerprint, view: [0, 0, 612, 792], chars: [], saved: null, partial: null };
        const [g0, d0] = await Promise.all([
          adapter.pdfDocument.getPage(1),
          adapter.pdfDocument.getPageData({ pageIndex: 0 })
        ]);
        refPage.view = g0.view;
        refPage.chars = d0.chars || [];
        const allIndices = Array.from({ length: count }, (_, i) => i);
        const partials = await this.collectLayouts(refPage, allIndices, { redo: fresh });
        if (cfg.provider === "paddleocr" && this.needsDocumentParse() && !cfg.paddleToken) {
          if (allIndices.some((i) => !partials.has(i))) {
            throw Object.assign(new Error(tr("请先在设置中填写 PaddleOCR 的 AI Studio Token。", "Enter the PaddleOCR AI Studio token in settings.")), { noRetry: true, setup: true });
          }
        }
        if (fresh) {
          await DeepRead.Store.saveComparisonData(this.session.key, fingerprint, "terms:v1:" + language + suffix, null);
          this.termCache = null;
        }
        if (signal.aborted) return { status: "aborted", visited: 0, total: count, failedPages: [], skipped: false };
        const missingDocument = this.needsDocumentParse() || this.parsed?.legacy;
        if (missingDocument) {
          await gate?.wait(signal);
          if (signal.aborted) return { status: "aborted", visited: 0, total: count, failedPages: [], skipped: false };
          onPhase?.("parse");
        }
        if (missingDocument && partials?.size) {
          onStatus?.(tr("正在解析文档结构…", "Parsing document layout…"));
          await DeepRead.RangeParser.fill(this, refPage, allIndices, partials, signal);
          if (signal.aborted) return { status: "aborted", visited: 0, total: count, failedPages: [], skipped: false };
          if (allIndices.every((i) => (partials.get(i)?.provider || provider) === provider)) {
            const items = allIndices.flatMap((i) => partials.get(i)?.items || []);
            const fallback = allIndices.some((i) => partials.get(i)?.fallback);
            this.parsed = { provider, items, fallback, fingerprint };
            await DeepRead.Store.saveComparisonData(
              this.session.key, fingerprint, `parse:${provider}`, { version: 3, items, fallback }
            );
            if (!fallback) await DeepRead.Store.deleteRangeParses(this.session.key, fingerprint, provider);
          }
        } else if (missingDocument) {
          onStatus?.(tr("正在解析文档结构…", "Parsing document layout…"));
          await this.parseDocument(refPage, signal);
        }
        if (signal.aborted) return { status: "aborted", visited: 0, total: count, failedPages: [], skipped: false };
        refPage.partial = partials?.get(0) || null;
        this.prepareUnits(refPage);
        const limit = Math.max(1, Math.floor(DeepRead.prefs.llmConfig().concurrency));
        const request = translationTransport(limit, signal, gate);
        onPhase?.("translate");
        this.termWarning = false;
        const glossary = await this.paperTerms(refPage, signal, true, request, fresh);
        if (signal.aborted) return { status: "aborted", visited: 0, total: count, failedPages: [], skipped: false };
        const { figures, tables } = this.translationScope;
        const workers = Math.min(4, limit, count);
        const pageConcurrency = workers === 1 ? limit : Math.max(2, Math.ceil(limit / workers));
        let next = 0;
        const run = async () => {
          while (next < count && !signal.aborted && !failures.stop) {
            await gate?.wait(signal);
            if (signal.aborted || next >= count) return;
            const index = next++;
            try {
              // A page that fails or stays incomplete is retried automatically (3 tries in total). The first
              // try resets the page when retranslating; later tries continue from what was already saved.
              await DeepRead.Retry.run(async (attempt) => {
                onProgress?.({ done: visited, total: count, pageIndex: index });
                onStatus?.(tr(`第 ${index + 1}/${count} 页`, `Page ${index + 1}/${count}`));
                let saved;
                const again = restart && attempt === 1 && !redone.has(index);
                if (again) {
                  await DeepRead.Store.markPages(this.session.key, fingerprint, language, suffix, count, { [index]: false });
                  const reset = await DeepRead.Store.restartComparisonTranslations(
                    this.session.key, fingerprint, language, [index], suffix, doBackup,
                    { clearTerms: false, layout: DeepRead.RangeParser.layoutKey(), since }
                  );
                  if (reset.backedUp?.length) backedUp.set(index, reset.generation);
                  saved = reset;
                } else {
                  saved = await DeepRead.Store.comparisonData(this.session.key, fingerprint, slotFor(index, language, suffix));
                }
                if (signal.aborted) return;
                const [geometry, data] = await Promise.all([
                  adapter.pdfDocument.getPage(index + 1),
                  adapter.pdfDocument.getPageData({ pageIndex: index })
                ]);
                if (signal.aborted) return;
                const page = {
                  index,
                  language,
                  fingerprint,
                  view: geometry.view,
                  chars: data.chars || [],
                  saved,
                  partial: partials?.get(index) || null,
                  hasBackup: backedUp.has(index)
                };
                if (!figures && tables) await DeepRead.FigureOCR.restoreCached(this, page);
                this.prepareUnits(page);
                await this.keepAdopted(page);
                if (!page.units.length) {
                  originals++;
                } else if (!restart && !page.units.some((u) => !u.translation)) {
                  skippedPages++;
                } else if (restart && !again && !page.units.some((u) => !u.translation)) {
                  // An earlier try already finished this page.
                } else {
                  try {
                    await this.translateUnits(page, signal, pageConcurrency, glossary, null, request, partials);
                  } catch (error) {
                    if (!signal.aborted) await this.markPage(page);
                    throw error;
                  }
                }
                if (!signal.aborted) await this.markPage(page);
                if (signal.aborted) return;
                if (page.saved?.translations?.length) backedUp.delete(index);
                if (this.native?.ready) this.native.accept(page);
                visited++;
                failures.ok();
                onPage?.(index);
                onProgress?.({ done: visited, total: count, pageIndex: index });
              }, {
                signal,
                onRetry: (next, total) => {
                  if (!signal.aborted) {
                    onStatus?.(tr(
                      `第 ${index + 1} 页未译完，正在自动重试（${next}/${total}）…`,
                      `Page ${index + 1} incomplete; retrying automatically (${next}/${total})…`
                    ));
                  }
                }
              });
            } catch (error) {
              if (signal.aborted) return;
              failures.add(index + 1, error);
            }
          }
        };
        await Promise.all(Array.from({ length: workers }, run));
        if (signal.aborted) {
          if (backedUp.size) await rollbackEmptyPages();
          return { status: "aborted", visited, total: count, failedPages: failures.pages, skipped: false };
        }
        if (failures.stop?.everywhere) throw failures.stop.error;
        if (backedUp.size) await rollbackEmptyPages();
        return {
          status: failures.error ? "partial" : "done",
          error: failures.error,
          stoppedEarly: !!failures.stop,
          visited,
          total: count,
          originals,
          skippedPages,
          failedPages: failures.pages.sort((a, b) => a - b),
          skipped: skippedPages + originals >= count && !restart
        };
      } catch (error) {
        if (backedUp.size) await rollbackEmptyPages();
        if (signal.aborted) return { status: "aborted", visited, total: count, failedPages: failures.pages, skipped: false };
        throw error;
      } finally {
        if (externalSignal) externalSignal.removeEventListener("abort", onExternalAbort);
        this._onStage = prevOnStage;
        if (!hadLiveUI) this.status = prevStatus;
        if (this.book === controller) this.book = null;
        if (restart) this.paper = null;
      }
    }

  };
})();
