/* Facing-page translation in Zotero. Both sheets use the same PDF.js viewport,
 * original raster and scale. Only translated text frames are repainted.
 * License: AGPL-3.0-or-later */
(function () {
  const tr = (zh, en) => DeepRead.bilingual(zh, en);
  const h = (doc, tag, cls, text) => DeepRead.util.h(doc, tag, { class: cls }, text);
  const raw = (obj) => obj?.wrappedJSObject || obj;
  const slotFor = (page, language, suffix = "") => `page:${page}:${language}${suffix}`;
  const PLAN = DeepRead.ParallelPage;
  const whyBeside = ({ unplaced }) => ({
    nowhere: tr("没有放回原位：在这一页的文字里对不上它的位置。", "Not in its place: its position was not found in the text of this page."),
    mixed: tr("没有放回原位：这一段和公式、图混排，盖上去会挡住它们。", "Not in its place: it is interwoven with formulas or figures that it would cover."),
    overlap: tr("没有放回原位：它的位置和旁边的内容重叠。", "Not in its place: it overlaps its neighbours.")
  })[unplaced] || "";

  /** A saved parse, read with the present rules. */
  const storedLayout = (stored, provider, fingerprint) => {
    const legacy = Array.isArray(stored), items = legacy ? stored : stored.items;
    return { provider, items: provider.startsWith("paddleocr:") && DeepRead.PaddleOCR ? DeepRead.PaddleOCR.reread(items) : items,
      rest: stored.rest, legacy, fallback: !!stored.fallback, downloadJob: stored.downloadJob, fingerprint };
  };
  const rowsOf = (data) => (Array.isArray(data) ? data : data?.translations || []);

  // `earlier` is what the edition this one was started from says in the same place. It is shown until the
  // passage is translated here, and never saved as this edition's own.
  const shows = (unit) => !!(unit.translation || unit.earlier);
  const shown = (unit) => (unit.translation || !unit.earlier ? unit : { ...unit, ...unit.earlier });
  // Still to translate: nothing to show, or its page was asked to be redone. A correction by hand stands for good.
  // `own`: translated for this edition, only the words around it moved a little.
  const isDue = (page, unit) => !unit.translation &&
    !(unit.earlier && (unit.earlier.manual || (!unit.earlier.stale && (unit.earlier.own || !page.saved?.resetAt))));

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

  /**
   * Sends translation requests, at most `limit` at a time. `gate` belongs to a task in the task list: it knows
   * what is still being waited for. For a paper of the queue it also holds requests back while that is paused,
   * and keeps all papers together to the limit.
   */
  function translationTransport(limit, signal, gate = null) {
    let slots = limit;
    const config = DeepRead.prefs.llmConfig();
    const waiting = [];
    const once = async (options) => {
      if (slots) slots--;
      else await new Promise((resolve) => waiting.push(resolve));
      let sent = 0;
      try {
        sent = await gate?.begin(signal);
        if (signal.aborted) throw Object.assign(new Error("Aborted"), { name: "AbortError" });
        return await DeepRead.LLM.complete({ ...options, config, ...(gate?.slower ? { onLimited: gate.slower } : {}) });
      } finally {
        if (sent) gate.end(sent);
        const next = waiting.shift();
        if (next) next();
        else slots++;
      }
    };
    // Several papers at a time can be too much for a service that would have managed one. That is no reason
    // to give up pages: fewer requests leave, and the refused one is sent again.
    const request = async (options) => {
      for (let tries = 1; ; tries++) {
        try { return await once(options); } catch (error) {
          if (error?.status !== 429 || !gate?.slower || tries > 8 || signal.aborted || DeepRead.util.describeError(error).hold || !gate.slower()) throw error;
          await DeepRead.Retry.pause(Math.min(10, tries * 2) * 1000, signal);
        }
      }
    };
    // A job keeps the settings it began with. Whatever changes meanwhile is for the next one.
    Object.assign(request, { config, limits: DeepRead.LLM.batchLimits(config), prompt: promptText(), label: settingsName(), signature: translationSignature() });
    jobs.set(signal, request);
    return request;
  }
  /**
   * How many pages are translated side by side. A few more than there are requests at a time: a page also
   * reads, checks and saves, and its place is used by the next one meanwhile. The request limit itself is
   * kept by the transport.
   */
  const pagesAtOnce = (limit, pages) => (limit <= 1 ? 1 : Math.min(24, pages, limit + Math.ceil(limit / 4)));
  /** Into how many requests a page is spread. The last pages share the limit among fewer, so nothing long is left at the end. */
  const requestsPerPage = (limit, pages) => (limit <= 1 ? 1 : Math.max(2, Math.ceil(limit / Math.max(1, pages))));
  const jobs = new WeakMap(); // abort signal of a job → its request function

  /** Collects failed pages. One bad page does not end the run; a cause that hits every page does. */
  function failureLog() {
    const log = { pages: [], error: null, stop: null };
    let inARow = 0, futile = 0;
    // The model answers, but no passage of three pages in a row could be used: the next ones would cost requests for nothing.
    const nothing = (page) => {
      if (++futile < 3 || log.stop) return;
      const error = Object.assign(new Error("No passage was translated on several pages in a row"), { futile: true });
      if (!log.error || log.error.incomplete) log.error = error;
      log.stop = { page, error };
    };
    log.ok = (page) => {
      inARow = 0;
      if (page?.futile) nothing(page.index + 1);
      else futile = 0;
      if (page) page.futile = false;
    };
    log.add = (page, error) => {
      log.pages.push(page);
      if (!log.error || (log.error.incomplete && !error.incomplete)) log.error = error;
      if (error.incomplete) {
        if (error.futile) nothing(page);
        else futile = 0;
        return;
      }
      const cause = DeepRead.util.describeError(error);
      const everywhere = cause.hold || cause.kind === "closed";
      if (everywhere || ++inARow >= 3) log.stop ||= { page, error, everywhere };
    };
    return log;
  }

  // Takes status texts while no view is open. Late steps of a job may still write one after the view was closed.
  const blankStatus = () => ({ textContent: "", title: "", dataset: {} });

  const batchLimits = () => DeepRead.LLM.batchLimits(DeepRead.prefs.llmConfig());

  const promptText = () => DeepRead.TranslationPrompts.template(DeepRead.prefs.get("translation.promptPreset"));

  // Tells whether the settings for new requests are still the same.
  function translationSignature() {
    const cfg = DeepRead.prefs.llmConfig();
    return JSON.stringify([cfg.baseURL, cfg.model, cfg.temperature, cfg.jsonMode, promptText(), cfg.reasoningEffort]);
  }

  /** The settings for new requests in a few words: "gpt-5（思考强度：高）". */
  function settingsName() {
    const { model, reasoningEffort } = DeepRead.prefs.llmConfig(), preset = DeepRead.prefs.get("translation.promptPreset") || "standard";
    const more = [];
    if (reasoningEffort) more.push(tr("思考强度：", "reasoning: ") + DeepRead.LLM.effortLabel(reasoningEffort));
    if (preset !== "standard") more.push(tr("提示词：", "prompt: ") + DeepRead.TranslationPrompts.presetLabel(preset).split(" · ")[0]);
    return model + (more.length ? tr(`（${more.join("，")}）`, ` (${more.join(", ")})`) : "");
  }

  function fillPick(doc, select, rows, value) {
    select.textContent = "";
    for (const [key, label] of rows) {
      const option = h(doc, "option", "", label);
      option.value = key;
      select.append(option);
    }
    select.value = value;
  }

  DeepRead.ParallelReader = class ParallelReader {
    constructor(session) {
      this.session = session;
      this.status = this.closedStatus = blankStatus();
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

    // ---- Editions (services/editions.js) ----
    // `cacheSuffix` is the edition on the page. Everything is read from it and written into it, whichever
    // model translates. `cacheBases` are the older ones behind it; they fill the places it has no text for yet.

    /** `keep`: stay with the edition on the page as long as it has any text. `unless`: says that a job has chosen meanwhile. */
    async readEdition({ keep = false, unless = null, fingerprint = this.fingerprint, language = DeepRead.prefs.language() } = {}) {
      const { Editions } = DeepRead, mode = DeepRead.prefs.get("cache.separateModels") === true;
      let suffix = "";
      if (mode) {
        const stay = keep && this.cacheMode && (await Editions.list(this.session, fingerprint, language)).some((e) => e.suffix === this.cacheSuffix);
        suffix = stay ? this.cacheSuffix : await Editions.resolve(this.session, fingerprint, language);
      }
      await this.useEdition(suffix, mode, fingerprint, language, unless);
      return mode === (DeepRead.prefs.get("cache.separateModels") === true);
    }

    async useEdition(suffix, mode, fingerprint, language, unless = null) {
      const { Editions } = DeepRead;
      let { suffix: chosen, bases } = mode ? await Editions.shown(this.session, fingerprint, language) : { suffix, bases: [] };
      // Another tab shows a different one.
      if (chosen !== suffix) {
        bases = [];
        for (let next = suffix; (next = await Editions.base(this.session, fingerprint, language, next)) !== null && next !== suffix && !bases.includes(next);) bases.push(next);
      }
      if (!unless?.()) Object.assign(this, { cacheMode: mode, cacheSuffix: suffix, cacheBases: bases });
    }

    /** Before a job. An edition without any text yet still follows the settings. */
    async beginJob({ fingerprint, language }) {
      await DeepRead.Editions.remember();
      if (!this.cacheMode) return;
      const before = this.cacheSuffix;
      await this.readEdition({ keep: true, fingerprint, language });
      if (before !== this.cacheSuffix) await this.showEdition({ job: true });
    }

    /**
     * Before a retranslation: chooses the edition it goes into and notes in it which pages were asked for, so that
     * it can be continued after a stop or a restart. Returns the pages that need no further reset.
     * `since`: when an interrupted retranslation was asked for; it is continued in its own edition.
     */
    async startEdition(fingerprint, language, indices, { since = 0, redone = new Set() } = {}) {
      const { Store, Editions } = DeepRead, { session } = this, ready = new Set(), blank = [];
      const saved = (index, suffix = this.cacheSuffix) => Store.comparisonData(session.key, fingerprint, slotFor(index, language, suffix));
      if (this.cacheMode) {
        let suffix = null;
        if (since) for (const own of new Set([this.cacheSuffix, ...(await Editions.list(session, fingerprint, language)).map((e) => e.suffix)]))
          if (suffix === null && (await saved([...redone][0] ?? indices[0], own))?.resetAt >= since) suffix = own;
        // What counts as the old edition is what stands on this page, also when another tab shows a different one.
        await Editions.choose(session, fingerprint, language, suffix ?? this.cacheSuffix);
        suffix ??= (await Editions.begin(session, fingerprint, language)).suffix;
        await this.useEdition(suffix, true, fingerprint, language);
      }
      if (this.cacheBases?.length) {
        await Promise.all(indices.map(async (index) => {
          const data = await saved(index);
          if (since && data?.resetAt >= since) ready.add(index);
          else if (!rowsOf(data).length) blank.push(index);
        }));
        if (blank.length) {
          await Store.markPages(session.key, fingerprint, language, this.cacheSuffix, this.count, Object.fromEntries(blank.map((index) => [index, false])));
          await Store.restartComparisonTranslations(session.key, fingerprint, language, blank, this.cacheSuffix, false,
            { clearTerms: false, layout: DeepRead.RangeParser.layoutKey() });
          for (const index of blank) ready.add(index);
        }
      }
      await this.showEdition({ job: true });
      return ready;
    }

    /** Empties one page for a retranslation, except for what was corrected by hand. Its old text stays on the screen until the new one is there. */
    async resetPage(fingerprint, language, index, { backup, since = 0 }) {
      const { Store } = DeepRead, { key } = this.session, suffix = this.cacheSuffix;
      const mark = await Store.comparisonData(key, fingerprint, `status:${language}${suffix}`);
      await Store.markPages(key, fingerprint, language, suffix, this.count, { [index]: false });
      return Store.restartComparisonTranslations(key, fingerprint, language, [index], suffix, backup,
        { clearTerms: false, layout: DeepRead.RangeParser.layoutKey(), since, finished: Number.isInteger(mark?.pages?.[index]) });
    }

    /** Puts the text of the edition in use on the pages that are open. `job`: a job holds these pages, so none may go. */
    async showEdition({ job = false } = {}) {
      const { native } = this;
      this.termCache = null;
      if (!native?.ready) return;
      // A view opened during a background run has no current page yet.
      await this.loadPaper(this.page?.fingerprint || this.fingerprint, this.page?.language || DeepRead.prefs.language());
      for (const [index, surface] of [...native.pages]) {
        const { page } = surface;
        const slot = page?.units && slotFor(index, page.language, this.cacheSuffix);
        const record = slot && { ...(await this.savedPage(page.fingerprint, index, page.language)),
          hasBackup: await DeepRead.Store.hasComparisonBackup(this.session.key, page.fingerprint, slot) };
        if (!this.root || this.native !== native) return;
        if (native.pages.get(index) !== surface) continue;
        // Still being laid out for the other edition, or laid out by another parser there: made again.
        if (!record || (!job && (record.saved?.layout || "") !== (page.saved?.layout || ""))) {
          native.pages.delete(index);
          this.releaseSurface(surface);
          continue;
        }
        Object.assign(page, record, { added: null });
        this.prepareUnits(page);
        await this.keepAdopted(page);
        this.paintSurface(surface);
      }
      native.schedule();
    }

    /** The reader picked another edition. Everything needed is saved already. */
    async selectEdition(suffix) {
      const { page } = this;
      if (!page || page.busy || this.book || this.exportJob || this.pageJob || this.passages || suffix === this.cacheSuffix) return this.fillEditions();
      this.prefetchJob?.abort();
      this.prefetchJob = null;
      // Nothing may start on pages that are changing hands.
      page.busy = this.switching = true;
      this.refreshExport();
      try {
        await DeepRead.Editions.choose(this.session, page.fingerprint, page.language, suffix);
        await this.useEdition(suffix, true, page.fingerprint, page.language);
        await this.showEdition();
      } finally {
        page.busy = this.switching = false;
      }
      if (!this.root) return;
      await this.showPage(this.native?.active ?? this.pageIndex, null, true);
      await this.fillEditions();
      this.native?.schedule();
    }

    /** The choice of editions. It is there only when the paper has more than one. */
    async fillEditions() {
      const pick = this.editionPick, { fingerprint } = this;
      if (!pick) return;
      this._editionsAt = Date.now();
      const list = this.cacheMode ? await DeepRead.Editions.list(this.session, fingerprint, DeepRead.prefs.language()).catch(() => []) : [];
      if (!this.root || this.editionPick !== pick) return;
      const rows = this.cacheMode ? list.map(({ suffix, label }) => [suffix, label]) : [];
      if (rows.length && !rows.some(([suffix]) => suffix === this.cacheSuffix)) rows.push([this.cacheSuffix, tr("新版本（还没有译文）", "New edition (empty so far)")]);
      const key = JSON.stringify(rows);
      if (pick.dataset.rows !== key) fillPick(this.doc, pick, rows, this.cacheSuffix);
      pick.dataset.rows = key;
      pick.value = this.cacheSuffix;
      pick.title = tr("现在看的译文版本：", "Edition on the page: ") + (rows.find(([suffix]) => suffix === this.cacheSuffix)?.[1] || "");
      pick.parentNode.hidden = rows.length < 2;
    }

    slotOf(page) {
      return slotFor(page.index, page.language, page.suffix ?? this.cacheSuffix);
    }

    /**
     * What is saved for a page: in the edition on the page, and in the older ones behind it. `backup`: the text
     * from before a retranslation; it fills the gaps of a page that was not finished, also after a restart.
     */
    async savedPage(fingerprint, index, language) {
      const { cacheSuffix: suffix, cacheBases: bases = [] } = this;
      const [own, ...older] = await Promise.all([suffix, ...bases].map((edition) =>
        DeepRead.Store.comparisonData(this.session.key, fingerprint, slotFor(index, language, edition))));
      const backup = own?.resetAt
        ? await DeepRead.Store.comparisonData(this.session.key, fingerprint, "backup:" + slotFor(index, language, suffix), { shared: false }) : null;
      // A page without own text is laid out as it was for the older text.
      const layout = older.find(Boolean)?.layout;
      return { suffix, older, backup, saved: own ?? (layout ? { layout, translations: [] } : null) };
    }

    /** Whether the layout of this paper comes from a parsing service that can be asked again. */
    get canReparse() {
      return !!this.page?.fingerprint && DeepRead.RangeParser.layoutKey() !== "builtin" && !this.legacyData?.contentList?.length &&
        (!!this.parsed || !!this.page.partial);
    }

    /**
     * Parses these pages again, at the user's request only: it costs quota of the parsing service. No model is
     * called and nothing saved is removed. Passages that read the same keep their translation, others show it
     * until they are translated again.
     */
    async reparse(indices) {
      const current = this.page;
      if (!this.canReparse || current.busy || this.book || this.exportJob || !this.root || this.settingsChanged(current)) return false;
      const selected = DeepRead.PageRange.normalized(indices, this.count), chosen = new Set(selected);
      const provider = DeepRead.RangeParser.layoutKey(), cfg = DeepRead.prefs.parserConfig(), { Store } = DeepRead, { key } = this.session;
      const token = (this.book = new AbortController()), { signal } = token;
      this.setAuto(false);
      this.prefetchJob?.abort();
      this.prefetchJob = null;
      this.bookButton.textContent = tr("停止解析", "Stop parsing");
      this.refreshExport();
      // `written`: the new layout is in the database. From there on the rest is done, also when asked to stop.
      let message = "", tone = "error", written = false;
      try {
        if (!DeepRead.Parser.isConfigured(cfg)) throw Object.assign(new Error(tr("请先在设置中填好解析服务。", "Configure the parsing service in settings first.")), { setup: true });
        const whole = this.parsed?.provider === provider && !this.parsed.fallback && !this.parsed.legacy ? this.parsed : null;
        if (selected.length === this.count) written = await this.parseDocument(current, signal, true);
        else {
          const fresh = new Map();
          await DeepRead.RangeParser.fill(this, current, selected, fresh, signal, true, true);
          if (signal.aborted) return false;
          if (selected.some((i) => !fresh.get(i)))
            throw new Error(tr("解析服务没有返回结果，仍使用原来的版面。", "The parsing service returned nothing. The saved layout is still used."));
          if (whole) {
            const stamp = "again:" + Date.now().toString(36) + ":";
            const items = Array.from({ length: this.count }, (_, i) => chosen.has(i)
              ? fresh.get(i).items.map((item) => ({ ...item, id: stamp + item.id })) : whole.items.filter((item) => item.page_idx === i)).flat();
            const rest = [...(whole.rest || []).filter((item) => !chosen.has(item.page_idx)), ...selected.flatMap((i) => fresh.get(i).rest || [])];
            await Store.db.executeTransaction(async () => {
              await Store.saveComparisonData(key, current.fingerprint, `parse:${provider}`, { version: 3, items, fallback: false, rest });
              await Store.deleteRangeParses(key, current.fingerprint, provider);
            });
            this.parsed = { ...whole, items, rest };
          } else await Store.db.executeTransaction(async () => {
            for (const index of selected) await DeepRead.RangeParser.save(key, current.fingerprint, provider, index, fresh.get(index));
          });
          written = true;
        }
        if (!written) return false;
        for (const index of selected) {
          // Laid out by another parser until now, also when only the older edition has text there.
          const { saved } = await this.savedPage(current.fingerprint, index, current.language);
          if (saved?.layout && saved.layout !== provider) await Store.saveComparisonData(key, current.fingerprint,
            slotFor(index, current.language, this.cacheSuffix), { ...saved, layout: provider });
        }
        this.scopedParse = null;
        this.paper = null;
        const partials = this.needsDocumentParse() ? await this.partialLayouts(current) : null;
        for (const { page } of [...(this.native?.pages.values() || []), { page: current }])
          if (page && chosen.has(page.index)) page.partial = partials?.get(page.index);
        await this.showEdition({ job: true });
        const kept = current.units.filter(shows).length, open = current.units.filter((u) => isDue(current, u)).length;
        message = tr(`已重新解析 ${selected.length} 页，没有调用翻译模型`, `Parsed ${selected.length} page(s) again; the model was not called`) +
          (chosen.has(current.index) ? tr(`。本页 ${kept} 处有译文`, `. ${kept} passages of this page have a translation`) +
            (open ? tr(`，${open} 处是新的或有变化，点「翻译本页」补上`, `; ${open} are new or changed, use Translate page`) : "") : "") + tr("。", ".");
        tone = "ok";
        return true;
      } catch (error) {
        message = (written ? tr("新的版面已保存，但页面没有刷新，请重新打开对照阅读：", "The new layout is saved, but the pages were not refreshed. Reopen the comparison: ")
          : tr("重新解析未完成，仍使用原来的版面：", "Parsing did not finish; the saved layout is still used: ")) + DeepRead.util.formatError(error);
        return false;
      } finally {
        if (this.book === token) {
          this.book = null;
          this.bookButton.textContent = tr("翻译全文", "Translate all pages");
          if (this.root) {
            this.refreshExport();
            if (this.page?.units) this.updateStatus();
            const stopped = signal.aborted && !written;
            this.setStatus(stopped ? tr("已停止解析，仍使用原来的版面。", "Parsing stopped. The saved layout is still used.") : message, stopped ? "" : tone);
            this.native?.schedule();
          }
        }
      }
    }

    /** Where this edition has no text yet, the older one is shown. */
    showOlder(page, paper) {
      // Saved for this very place, but the passage reads differently since the PDF was parsed again.
      for (const [unit, earlier] of PLAN.nearby(page.units, rowsOf(page.saved))) unit.earlier = { ...earlier, own: true };
      const sources = [...(page.backup ? [[page.backup]] : []), ...(page.older || []).map((data, i) => [data, paper?.older?.[i]])];
      let rest = sources.length ? page.units.filter((unit) => !unit.translation && !(unit.earlier && !unit.earlier.stale)).map((unit) => ({ unit, copy: { ...unit } })) : [];
      for (const [data, library] of sources) {
        const rows = rowsOf(data), copies = rest.map(({ copy }) => copy);
        PLAN.hydrate(copies, rows);
        PLAN.adopt(copies, library, { index: page.index, resetAt: data?.resetAt, entries: rows });
        rest = rest.filter(({ unit, copy }) => {
          if (!copy.translation || (copy.review && copy.retainedOriginal)) return true;
          const { translation, bridge, manual, revisions, termBase, loose, codeVerbatim, retainedOriginal, review, by } = copy;
          unit.earlier = { translation, bridge, manual, revisions, termBase, loose, codeVerbatim, retainedOriginal, review, by };
          return false;
        });
        // The older edition's text for a passage that reads differently now.
        const near = PLAN.nearby(rest.map(({ copy }) => copy), rows);
        if (near.size) rest = rest.filter(({ unit, copy }) => {
          if (!near.has(copy)) return true;
          unit.earlier ||= near.get(copy);
          return false;
        });
      }
    }

    // ---- The paper's cache (services/paperCache.js) ----
    /** Finds the paper this PDF belongs to and loads what was saved for it, from any copy of it. */
    async loadPaper(fingerprint, language) {
      const { cacheSuffix: suffix = "", cacheBases: bases = [] } = this;
      const key = JSON.stringify([fingerprint, language, suffix, bases, DeepRead.prefs.get("cache.revision") || "",
        DeepRead.prefs.get("cache.shareByFingerprint") !== false, DeepRead.RangeParser.layoutKey()]);
      if (this.paper?.key === key) return this.paper.promise;
      const load = async () => {
        const id = fingerprint ? await DeepRead.Papers.identify(this.session, fingerprint) : "";
        // Not awaited: the page shows at once and reloads if the cloud has something newer.
        void DeepRead.AutoSync?.opened(id);
        if (fingerprint) await this.mendPaper(fingerprint, language).catch((error) => DeepRead.log("Joined sentences not checked", String(error)));
        const provider = DeepRead.RangeParser.layoutKey();
        const [layouts, entries, ...older] = fingerprint ? await Promise.all([
          DeepRead.Papers.layouts(id, this.session.key, fingerprint, provider),
          ...[suffix, ...bases].map((edition) => DeepRead.Papers.translations(id, fingerprint, language, edition))
        ]) : [[], []];
        return { id, library: PLAN.library(entries), older: older.map(PLAN.library), layouts };
      };
      const promise = load().catch((error) => {
        DeepRead.log("Paper cache unavailable", String(error));
        return { id: "", library: null, layouts: [] };
      });
      const paper = this.paper = { key, promise, suffix };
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
          redo ? null : this.savedPage(reference.fingerprint, index, reference.language)
        ]);
        await this.reuseLayouts([{ index, chars: data.chars || [], view: data.viewBox || reference.view, saved: saved?.saved }], partials, { redo });
      }
      return partials;
    }

    /** Saves passages taken over from another copy as this page's own. */
    async keepAdopted(page) {
      const list = page.adopted?.filter((item) => !item.borrowed);
      if (!list?.length || !page.fingerprint) return;
      page.adopted = null;
      try {
        const at = new Map(list.map((item) => [item.unit, item.at]));
        const units = page.units.filter((unit) => at.has(unit));
        const saved = await DeepRead.Store.mergeComparisonTranslations(this.session.key, page.fingerprint,
          this.slotOf(page), PLAN.records(units).map((row, i) => ({ ...row, at: at.get(units[i]) })), page.saved);
        if (saved) page.saved = saved;
      } catch (error) { DeepRead.log("Could not keep reused translations", String(error)); }
    }

    /** Records whether this page is fully translated, for the task list and the library menu. */
    async markPage(page) {
      const complete = page.bibliographyOnly || !page.units.some((u) => isDue(page, u));
      await DeepRead.Store.markPages(this.session.key, page.fingerprint, page.language, page.suffix ?? this.cacheSuffix, this.count,
        { [page.index]: complete && (page.units.some(shows) ? page.units.length : 0) })
        .catch((error) => DeepRead.log("Could not record the page state", String(error)));
      return complete;
    }

    /** `spots`: passages the text is about, [{ index, unit }]. A click on the status line goes to them in turn. */
    setStatus(text, tone = "", spots = []) {
      if (!this.status) return;
      this.status.textContent = text;
      this.spots = spots;
      this.spotAt = -1;
      if (spots.length) this.status.dataset.jump = "true";
      else delete this.status.dataset.jump;
      delete this.status.dataset.tasks;
      if (tone) this.status.dataset.tone = tone;
      else delete this.status.dataset.tone;
    }

    async nextSpot() {
      if (!this.spots?.length || !this.root) return;
      const { spots } = this, at = this.spotAt = (this.spotAt + 1) % spots.length, { index, unit } = spots[at];
      const text = this.status.textContent, tone = this.status.dataset.tone || "";
      this.native?.reveal(index, unit.rect);
      await this.showPage(index, null, true);
      if (!this.root || this.book || this.exportJob) return;
      // Showing another page writes its own status. Keep the list until every passage was visited.
      this.setStatus(text, tone, spots);
      this.spotAt = at;
    }

    /** Passages whose translation has to be checked, or that stayed in the original. */
    reviewSpots(page = this.page) {
      return (page?.units || []).filter((unit) => (unit.translation ? unit.review : unit.earlier?.manual && unit.earlier.review)).map((unit) => ({ index: page.index, unit }));
    }

    sayBackground() {
      this.setStatus(tr("正在后台翻译这篇文献，已译好的页会直接显示。点这里打开任务列表，可以查看进度或停止。",
        "This paper is being translated in the background; finished pages appear here. Click to see its progress or stop it in the task list."), "busy");
      this.status.dataset.tasks = "true";
      const { done = 0, total = 0 } = this.backgroundAt || {};
      if (total) this.showProgress(done, total, tr("页", "pages"));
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
      // An open view of a paper translated in the background shows how many pages are done, not which passage of which page.
      if (text && this.status && !(this.background && this.root)) this.status.textContent = text;
      this._onStage?.(event);
    }

    // The ticked models and the reasoning level of the one in use.
    fillModelPicks() {
      if (!this.modelPick) return;
      const { model } = DeepRead.prefs.llmConfig();
      const options = DeepRead.prefs.modelOptions();
      const fill = (select, rows, value) => fillPick(this.doc, select, rows, value);
      const models = DeepRead.prefs.enabledModels();
      fill(this.modelPick, models.map((id) => {
        const size = DeepRead.LLM.formatTokens(options[id]?.context || options[id]?.detected);
        return [id, size ? `${id} · ${size}` : id];
      }), model);
      this.modelPick.hidden = !models.length;
      const activeSize = DeepRead.LLM.formatTokens(options[model]?.context || options[model]?.detected);
      this.modelPick.title = tr("之后的翻译用：", "For new translations: ") + (activeSize ? `${model} (${activeSize})` : model);
      const effort = options[model]?.effort || "";
      fill(this.effortPick, ["", ...DeepRead.LLM.EFFORTS].map((level) =>
        [level, tr("思考：", "Reasoning: ") + DeepRead.LLM.effortLabel(level)]), effort);
      this.effortPick.hidden = !model;
      this.effortPick.title = model
        ? tr(`${model} · 思考强度：${DeepRead.LLM.effortLabel(effort)}`, `${model} · Reasoning: ${DeepRead.LLM.effortLabel(effort)}`)
        : "";
    }

    /** Only for new requests: neither the page nor a running job changes. */
    async useModel(model, patch) {
      this._writingPrefs = true;
      try {
        DeepRead.prefs.useModel(model, patch);
      } finally {
        this._writingPrefs = false;
      }
      this.fillModelPicks();
      this.noteSettings();
    }

    /** Says what a changed model, reasoning level or prompt applies to. Returns whether anything changed. */
    noteSettings() {
      const signature = translationSignature(), before = this.settingsSeen;
      this.settingsSeen = signature;
      this.noteJob();
      if (signature === before) return false;
      if (this.root && !this.book && !this.pageJob && !this.exportJob && !this.passages && !this.page?.busy) this.setStatus(tr(
        `之后的翻译用 ${settingsName()}；已有译文不变，想重译请点「重新翻译…」`,
        `New translations will use ${settingsName()}. What is translated stays as it is; use Retranslate… to redo it.`), "ok");
      return true;
    }

    /** Beside the progress of a job, as long as the next one would run with other settings. */
    noteJob() {
      if (!this.jobNote) return;
      const job = jobs.get((this.book || this.pageJob)?.signal);
      const differs = !!job && job.signature !== translationSignature();
      this.jobNote.hidden = !differs;
      const { model } = DeepRead.prefs.llmConfig();
      const [now, next] = !differs || job.config.model !== model ? [job?.config.model, model] : [job.label, settingsName()];
      this.jobNote.textContent = differs ? tr(`这次仍用 ${now} 译完，下次起用 ${next}`, `This run finishes with ${now}; ${next} is used from the next one`) : "";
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

    syncTextSize() {
      if (!this.sizeGroup) return;
      const { SCALES, textScale } = DeepRead.PaperStyles, scale = textScale();
      const busy = !!this.book || !!this.exportJob || !!this.page?.busy || !this.page?.units;
      this.sizeReset.textContent = Math.round(scale * 100) + "%";
      this.sizeDown.disabled = busy || scale <= SCALES.least + .001;
      this.sizeUp.disabled = busy || scale >= SCALES.most - .001;
      this.sizeReset.disabled = busy || scale === 1;
    }

    /** direction: -1 smaller, 1 larger, 0 back to the default. */
    async stepTextSize(direction) {
      if (this.book || this.exportJob || this.page?.busy) return;
      const { SCALES, textScale } = DeepRead.PaperStyles;
      const next = direction ? Math.min(SCALES.most, Math.max(SCALES.least, textScale() + direction * SCALES.step)) : 1;
      this._writingPrefs = true;
      try {
        DeepRead.prefs.set("reading.textScale", Math.round(next * 100));
      } finally {
        this._writingPrefs = false;
      }
      this._textScale = textScale();
      this.syncTextSize();
      // Quick clicks end in one repaint at the last size.
      const turn = this._sizeTurn = (this._sizeTurn || 0) + 1;
      await new Promise((done) => setTimeout(done, 90));
      if (turn !== this._sizeTurn || !this.root) return;
      await this.applyTypographyChange();
      if (turn !== this._sizeTurn || !this.root) return;
      const size = Math.round(textScale() * 100) + "%", shrunk = textScale() > 1 && this.page?.shrunk || 0;
      this.setStatus(tr(`译文字号 ${size}`, `Translation size ${size}`) + (shrunk
        ? tr(`；本页较满，${shrunk} 段只放大到放得下为止`, `; this page is full, ${shrunk} passages grow only as far as they fit`) : ""), "ok");
    }

    async applyTypographyChange(announce = false) {
      if (!this.root) return;
      this.syncGoogleButton();
      this.syncTextSize();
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
          if (s.page.units.some(shows)) {
            await this.ensureSurfaceRaster(s);
            if (!this.root || this.native !== native) return;
            if (s.controller.signal.aborted) continue;
          }
          this.paintSurface(s);
        }
      } else if (this.page) {
        this.page.styleProfile = profile;
        if (this.page.units?.some(shows) && this.surface) {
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
      this.syncTextSize();
      const noted = this.noteSettings();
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
      const nextLayout = DeepRead.RangeParser.layoutKey();
      const nextLanguage = DeepRead.prefs.language();
      const cacheInvalidated = nextRev !== this._cacheRevision || nextShare !== this._cacheShare;
      const nextScale = DeepRead.PaperStyles.textScale();
      const typographyChanged = nextTypography !== this._googleTypography || nextScale !== this._textScale;
      const modeChanged = nextCacheMode !== this.cacheMode;
      const languageChanged = !!this.page && this.page.language !== nextLanguage;
      const needsReload = cacheInvalidated || modeChanged || languageChanged || (!!this.page && this.page.layoutKey !== nextLayout);
      this._cacheShare = nextShare;
      this._cacheRevision = nextRev;
      this._googleTypography = nextTypography;
      this._textScale = nextScale;
      if (needsReload) {
        this.prefetchJob?.abort();
        this.prefetchJob = null;
      }
      const native = this.native;
      if (needsReload && (!await this.readEdition({ keep: !modeChanged && !languageChanged }) || !this.root || this.native !== native)) return;
      if (needsReload) void this.fillEditions();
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
      } else if (this.page && !noted) {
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
      this._cacheShare = DeepRead.prefs.get("cache.shareByFingerprint") !== false;
      this._cacheRevision = String(DeepRead.prefs.get("cache.revision") || "");
      this._googleTypography = DeepRead.prefs.get("reading.googleTypography") === true;
      this._textScale = DeepRead.PaperStyles.textScale();
      this.fingerprint = Array.from(app.pdfDocument.fingerprints || []).join("/");
      this.settingsSeen = translationSignature();
      // A job in the background already holds the edition it writes into, unless it is still looking in the cloud.
      const taken = () => this.background && !this.choosing;
      if (!taken() && !await this.readEdition({ unless: taken })) return;
      if (taken()) {
        await this.settled?.catch(() => {});
        if (this.cacheSuffix === undefined && !await this.readEdition()) return;
      }
      if (this.root || !this.session.overlay.attached || this.session.destroyed) return;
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
      this.status.addEventListener("pointerenter", () => {
        this.status.title = this.status.textContent + (this.status.dataset.jump ? tr("\n点一下跳到这一段。", "\nClick to go to the passage.") : "");
      });
      this.status.addEventListener("click", () => {
        if (this.status.dataset.jump) void this.nextSpot();
        else if (this.status.dataset.tasks) DeepRead.TaskUI.openWindow(this.session.reader._window);
      });
      metaRow.append(this.status);
      this.progress = h(doc, "progress", "dr-translation-progress");
      this.progress.setAttribute("aria-label", tr("翻译进度", "Translation progress"));
      this.progressText = h(doc, "span", "dr-progress-text");
      this.progress.hidden = this.progressText.hidden = true;
      this.jobNote = h(doc, "span", "dr-job-note");
      this.jobNote.setAttribute("role", "status");
      this.jobNote.hidden = true;
      metaRow.append(this.jobNote, this.progress, this.progressText);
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
      this.sizeGroup = h(doc, "span", "dr-parallel-size");
      this.sizeGroup.setAttribute("role", "group");
      this.sizeGroup.setAttribute("aria-label", tr("译文字号", "Translation text size"));
      const sized = (cls, label, title, direction) => {
        const node = button(this.sizeGroup, cls, label, () => this.stepTextSize(direction));
        node.title = title;
        if (direction) node.setAttribute("aria-label", title);
        return node;
      };
      this.sizeDown = sized("dr-size-down", "A−", tr("缩小译文字号", "Smaller translation text"), -1);
      this.sizeReset = sized("dr-size-reset", "100%", tr("译文字号，点击恢复默认", "Translation text size. Click for the default"), 0);
      this.sizeUp = sized("dr-size-up", "A+", tr("放大译文字号。立即生效，不会重新翻译；放不下的段落只放大到放得下为止。",
        "Larger translation text. Applies at once without retranslating; passages short of room grow only as far as they fit."), 1);
      this.sizeUp.setAttribute("aria-label", tr("放大译文字号", "Larger translation text"));
      actionsRow.append(this.sizeGroup);
      this.syncTextSize();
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
        // Another tab, the task list or a sync may have added an edition.
        if (Date.now() - (this._editionsAt || 0) > 3000 && doc.activeElement !== this.editionPick) void this.fillEditions();
      });
      this._prefObservers = [];
      if (typeof Zotero !== "undefined" && Zotero.Prefs?.registerObserver) {
        const watched = [
          "llm.model", "llm.models", "llm.modelOptions", "llm.profiles", "llm.activeProfile",
          "llm.baseURL", "llm.temperature", "llm.jsonMode",
          "cache.separateModels", "cache.shareByFingerprint", "cache.revision",
          "reading.prefetchNext", "reading.googleTypography", "reading.textScale", "translation.promptPreset",
          "translation.prompt.academic", "translation.prompt.faithful", "translation.prompt.fluent", "translation.prompt.custom",
          "parser.provider", "parser.paddleModel", "language"
        ];
        for (const key of watched) {
          this._prefObservers.push(Zotero.Prefs.registerObserver(`deepread.${key}`, () => this.schedulePrefSync()));
        }
      }
      actionsRow.append(this.modelPick, this.effortPick);
      const edition = h(doc, "label", "dr-parallel-edition", tr("译文版本", "Edition"));
      this.editionPick = h(doc, "select", "");
      this.editionPick.addEventListener("change", () => this.selectEdition(this.editionPick.value)
        .catch((error) => { if (this.root) this.setStatus(DeepRead.util.formatError(error), "error"); }));
      edition.append(this.editionPick);
      edition.hidden = true;
      this.viewMode.after(edition);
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
        else if (this.background) DeepRead.TaskUI.openWindow(this.session.reader._window);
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
      this.moreButton = button(tail, "dr-parallel-more", "⋯", () => this.openMore());
      this.moreButton.title = tr("更多", "More");
      this.moreButton.setAttribute("aria-label", this.moreButton.title);
      this.moreButton.setAttribute("aria-haspopup", "menu");
      this.moreButton.hidden = true;
      this.settingsButton = button(tail, "dr-parallel-settings", "⚙", () => DeepRead.TaskUI.openSettings());
      this.settingsButton.title = tr("打开 hand-fleet-read 设置", "Open hand-fleet-read settings");
      this.settingsButton.setAttribute("aria-label", this.settingsButton.title);
      this.back = button(tail, "dr-parallel-close", tr("退出对照", "Close comparison"), () => this.close());
      actionsRow.append(tail);
      bar.append(actionsRow, metaRow);
      root.append(bar);
      host.append(root);
      host.classList.add("dr-native-active");
      this.actionsRow = actionsRow;
      this.barObserver = new doc.defaultView.ResizeObserver(() => {
        this.foldBar();
        host.style.setProperty("--dr-native-bar", root.offsetHeight + "px");
      });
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
          void this.fillEditions();
        }
      } catch (error) {
        if (this.native === native) this.close();
        throw error;
      }
    }

    /**
     * The bar keeps to one row. In a narrow window the buttons used least move to the menu behind "⋯";
     * they stay in place without being shown, so nothing else has to know about it.
     */
    foldBar() {
      const row = this.actionsRow;
      if (!row?.clientWidth) return;
      const wraps = () => this.back.offsetTop - this.viewMode.offsetTop > 12;
      const last = [this.googleButton, this.settingsButton, this.reviewButton, this.exportControl, this.restoreButton, this.autoButton, this.retranslateButton];
      for (const button of last) button.classList.remove("dr-folded");
      this.moreButton.hidden = true;
      for (const button of last) {
        if (!wraps()) break;
        this.moreButton.hidden = false;
        button.classList.add("dr-folded");
      }
      if (this.moreButton.hidden) DeepRead.UI.closeMenu(this.doc, this.moreButton);
    }

    openMore() {
      const folded = [this.autoButton, this.retranslateButton, this.reviewButton, this.exportControl, this.restoreButton, this.googleButton, this.settingsButton]
        .filter((button) => button.classList.contains("dr-folded") && !button.hidden);
      DeepRead.UI.openMenu(this.moreButton, folded.map((button) => ({
        id: button.className.split(" ")[0], label: button.getAttribute("aria-label") || button.textContent, title: button.title, disabled: button.disabled,
        checked: button.hasAttribute("aria-pressed") ? button.getAttribute("aria-pressed") === "true" : undefined, action: () => button.click()
      })), { label: this.moreButton.title });
    }

    /** After a dialog: back to the button that opened it, or to the menu it is in now. */
    focusControl(button) {
      (button.classList.contains("dr-folded") ? this.moreButton : button).focus({ preventScroll: true });
    }

    close(navigate = true, restore = true) {
      if (!this.root) return;
      DeepRead.UI.closeMenu(this.doc);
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
      // A background run belongs to the task list and goes on without the view.
      const background = !!this.background;
      if (!background) {
        this.book?.abort();
        this.book = null;
      }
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
      this.status = this.closedStatus;
      this.surface = null;
      this.page = null;
      this.source = null;
      this.target = null;
      if (!background) this.scopedParse = this.termCache = this.paper = null;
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
        if (this.background && !this.page) {
          this.sayBackground();
          this.nameBookButton();
          this.bookButton.disabled = false;
        }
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
          for (const b of this.sizeGroup?.children || []) b.disabled = true;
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
        (async () => {
          // A job may choose another edition meanwhile.
          for (;;) {
            await this.loadPaper(fingerprint, language);
            const found = await this.savedPage(fingerprint, index, language);
            if (found.suffix === this.cacheSuffix) return found;
          }
        })(),
        DeepRead.Store.hasComparisonBackup(this.session.key, fingerprint, slot),
        DeepRead.PaperStyles.resolve(this.session),
        DeepRead.PaperType.ready(surface.doc, language),
        enrichTask
      ]);
      if (token.signal.aborted) return;
      if (storedParse && !this.parsed && !(provider.startsWith("paddleocr:") && storedParse.fallback)) {
        this.parsed = storedLayout(storedParse, provider, fingerprint);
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
        ...saved,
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
      if (forExport || page.units.some(shows)) {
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

    /**
     * Passages that go on in the next column and are translated in one piece, here or in a version whose text is
     * shown here. They are not cut in two, or the translation would no longer fit. On a page that is being
     * translated anew only what was made since counts, and what was corrected by hand.
     */
    wholePassages(page, items, paper) {
      const { letters } = DeepRead.TextLayerParser, since = page.saved?.resetAt || 0;
      // Parsed anew, a passage that had no place on the page before is put into its two columns after all.
      const labelled = items.some((item) => item.label);
      const texts = (rows) => rows.map((row) => { try { const [text, , rect] = JSON.parse(row.identity); return (rect || !labelled) && text || ""; } catch { return ""; } })
        .filter((text) => text.length >= 40);
      const own = texts(rowsOf(page.saved)), behind = [page.backup, ...(page.older || [])].flatMap(rowsOf);
      const others = texts(since ? behind.filter((row) => row.manual) : behind);
      const libraries = [paper?.library, ...(since ? [] : paper?.older || [])].filter((library) => library?.size);
      if (libraries.length) for (const item of items) {
        if (item.type !== "text" || !(item.text?.length >= 40)) continue;
        const text = letters(item.text);
        if (libraries.some((library) => PLAN.wholeIn(library, letters).get(text)?.some((row) => (row.manual || row.at >= since) && (row.placed || !labelled)))) others.push(item.text);
      }
      if (!others.length) return own;
      // Translated in two parts on this page already: that counts more.
      const parts = own.map(letters);
      return [...own, ...others.filter((text) => { const whole = letters(text); return !parts.some((part) => part !== whole && whole.includes(part)); })];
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
      const paper = page.suffix === undefined || this.paper?.suffix === page.suffix ? this.paper : null;
      let printed;
      if (provider.startsWith("paddleocr:") && source?.length) {
        const known = this.wholePassages(page, items, paper), key = known.join("\0");
        if (page.comparisonLayout?.source !== source || page.comparisonLayout.key !== key) {
          const rest = usePartial ? page.partial.rest : source === this.parsed?.items ? this.parsed.rest : null;
          const repaired = DeepRead.TextLayerParser.splitContinued(DeepRead.TextLayerParser.repairColumns(items, page), page, known,
            (rest || []).filter((item) => item.part && item.page_idx === page.index));
          page.comparisonLayout = { source, key, items: repaired };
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
        reuse: !page.older?.length && !page.saved?.generation && !page.saved?.resetAt && (!oldData?.language || oldData.language === page.language), continuationFor: (p) => s.continuationFor(p) });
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
            if (page.units.some(v => v.rect && u.rect && v.rect[0]<u.rect[2] && v.rect[2]>u.rect[0] && v.rect[1]<u.rect[3] && v.rect[3]>u.rect[1])) Object.assign(u, { placed: false, unplaced: "overlap" });
          }
          page.units.push(...recovered);
          PLAN.hydrate(page.units, saved);
        }
      }
      this.addPassages(page, saved);
      page.adopted = PLAN.adopt(page.units, paper?.library, {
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
      this.showOlder(page, paper);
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
      // Asked for by hand: the text layer is no replacement for a parse that is there.
      if (force && (parsed.fallback || !parsed.contentList?.length)) throw new Error(tr("解析服务没有返回结果，仍使用原来的版面。", "The parsing service returned nothing. The saved layout is still used."));
      const items = parsed.contentList.map(({ id, page_idx, type, sub_type, text_level, bbox, text, list_items,
        image_caption, table_caption, chart_caption, code_caption, code_body, table_body, captionFrames, physicalParts,
        label, block, order, group }) =>
        ({ id, page_idx, type, sub_type, text_level, bbox, text, list_items, image_caption, table_caption, chart_caption,
          code_caption, code_body, table_body, captionFrames, physicalParts, label, block, order, group }));
      const layout = { provider, items, rest:parsed.rest, fallback:!!parsed.fallback, downloadJob:parsed.downloadJob, fingerprint: page.fingerprint };
      if (!force) this.parsed = layout;
      await DeepRead.Store.saveComparisonData(session.key, page.fingerprint, `parse:${provider}`, {version:3,items,fallback:!!parsed.fallback,downloadJob:parsed.downloadJob,rest:parsed.rest});
      if (!parsed.fallback) await DeepRead.Store.deleteRangeParses(session.key, page.fingerprint, provider);
      this.parsed = layout;
      session.hasComparisonCache = !!page.fingerprint;
      return true;
    }

    /** Saves and shows new translations. What comes in while the page is being saved goes along with the next time. */
    checkpoint(page, changed, signal, by = jobs.get(signal)?.config.model) {
      if (signal.aborted) return Promise.resolve();
      if (by) for (const unit of changed) if (!unit.manual && unit.review !== "older") unit.by = by;
      const saves = (page.saves ??= { last: null, next: null });
      if (saves.next?.signal === signal) {
        for (const unit of changed) saves.next.units.add(unit);
        return saves.next.done;
      }
      const job = { signal, units: new Set(changed) }, before = saves.last;
      const run = () => {
        if (saves.next === job) saves.next = null;
        return this.savePassages(page, [...job.units], signal);
      };
      job.done = before ? before.then(run, run) : run();
      if (before) saves.next = job;
      saves.last = job.done;
      const clear = () => { if (saves.last === job.done) saves.last = null; };
      job.done.then(clear, clear);
      return job.done;
    }

    async savePassages(page, changed, signal) {
      // Also when the job was stopped meanwhile: these passages were complete before that.
      const saved = await DeepRead.Store.mergeComparisonTranslations(this.session.key, page.fingerprint,
        this.slotOf(page), PLAN.records(changed), page.saved);
      if (!saved) {
        if (signal.aborted) return;
        throw new Error(tr("另一阅读窗口已重新翻译本页。", "Translation of this page restarted in another reader."));
      }
      page.saved = saved;
      const reviewed = (saved.translations ?? saved).filter(row => row.manual);
      if (reviewed.length) for (const unit of changed) {
        const record = PLAN.records([unit])[0];
        const before = reviewed.find(row => row.identity === record?.identity);
        if (before) PLAN.hydrate([unit],[before]);
      }
      this.session.hasComparisonCache = !!page.fingerprint;
      await this.showPassages(page);
    }

    /** Whether this page is on the screen. During a run the reader can be anywhere, while `page` stays where the run began. */
    onScreen(index) {
      if (!this.root) return false;
      return this.native?.wanted ? this.native.mode !== "original" && this.native.wanted.has(index) : this.page?.index === index;
    }

    /**
     * Paints new translations. A page is painted as a whole, and nothing else can happen meanwhile: a page on
     * the screen gets its first text at once and then a few times a second, the ones next to it now and then.
     * Further away a page is painted when the reader comes near (native.sync), or when it is finished.
     * `rest`: it is, so whatever is still to be painted, now.
     */
    async showPassages(page, rest = false) {
      if (page.unseen || !this.root) return;
      const { index } = page, states = (this.paintings ??= new Map());
      // By number: a run, the view and a neighbour's sentence each hold the page in an object of their own.
      if (!states.has(index)) states.set(index, { at: -Infinity, took: 0, timer: null, left: null });
      const state = states.get(index), own = () => this.page === page && !!this.root;
      if (rest ? !state.timer && !state.left : state.timer) return;
      clearTimeout(state.timer);
      state.timer = state.left = null;
      const surface = this.native?.pages?.get(index);
      if (!own() && !surface) return;
      const seen = this.onScreen(index);
      if (!seen && this.native?.wanted && ![...this.native.wanted].some((other) => Math.abs(other - index) <= 1) &&
          // A page object of its own is handed over at the end anyway (native.accept).
          !(rest && (own() || surface?.page === page))) {
        state.left = page;
        return;
      }
      const wait = rest ? 0 : state.at + (seen ? Math.max(250, state.took * 4) : 1500) - Date.now();
      if (wait > 0) {
        state.timer = setTimeout(() => {
          state.timer = null;
          state.at = -Infinity;
          this.showPassages(page).catch((error) => DeepRead.log("New translations not shown", String(error)));
        }, wait);
        return;
      }
      state.at = Date.now();
      if (own() && this.surface && page.units.some((u) => u.translation)) {
        await this.ensureSurfaceRaster(this.surface);
        if (!this.root) return;
      }
      const began = Date.now();
      if (own()) this.paint();
      else this.native?.refresh(page);
      state.at = Date.now();
      state.took = state.at - began;
    }

    async reviseTranslation(page, unit, value, undo = false) {
      if (page !== this.page || !page.units.includes(unit) || !page.fingerprint || page.busy || this.book || this.exportJob)
        throw new Error(tr("当前页已变更，请重新打开校译。", "The page changed. Reopen translation review."));
      const now = shown(unit);
      const revisions = [...(now.revisions || [])];
      // `older`: the text corrected here is still the older edition's.
      const flags = ({review,retainedOriginal,loose,codeVerbatim}) => ({review,retainedOriginal:!!retainedOriginal,loose:!!loose,codeVerbatim:!!codeVerbatim});
      const previous = undo ? revisions.pop() : {text:now.translation,manual:!!now.manual,...(now === unit ? {} : {older:true}),
        ...Object.fromEntries(Object.entries(flags(now)).filter(([,value]) => value))};
      if (!previous) return;
      const text = undo ? previous.text : value.trim().replace(/\s*[\r\n\u2028\u2029]+\s*/gu," ");
      // Saved as it is: the corrected text also fits the source as it reads now.
      if (!undo && text === now.translation && now.review !== "changed") return;
      // What stood there before was accepted then.
      const issue = !undo && DeepRead.ParallelInline.issue(now,text);
      if (issue) {
        if (issue === "placeholders" || issue === "placeholder_markup") throw new Error(tr(
          "请将每个受保护的标记保留一次，并放在公式、代码和 HTML 标记之外。",
          "Keep every protected marker once, outside math, code and HTML delimiters."
        ));
        throw new Error(tr("请核对译文和原文中的数字、术语及比较关系。", "Check the translation against the source values, terms and comparisons."));
      }
      if (!undo) revisions.push(previous);
      // A correction made in another edition gives way to this one's own text, not to the other's.
      const own = undo && unit.borrowed && rowsOf(page.saved).find(row => row.identity === PLAN.records([now])[0].identity && !row.lost);
      const updated = {...now,...flags(undo ? previous : {}),translation:text,manual:undo ? previous.manual : true,revisions,
        termBase:now.termBase || now.translation};
      const back = undo && !previous.manual && (!!previous.older || unit.borrowed) && !own;
      page.busy = true;
      try {
        const saved = await DeepRead.Store.mergeComparisonTranslations(this.session.key, page.fingerprint,
          this.slotOf(page),
          // Taking back a correction must also win over the corrected copy on other devices.
          own ? [{...own,at:0,undone:true}] : PLAN.records([updated]).map(row => undo && !row.manual ? {...row,undone:true,...(back ? {lost:true} : {})} : row), page.saved, {review:true});
        if (!saved) throw new Error(tr("这段译文已在另一窗口更新，请重新打开校译。", "This passage was updated in another reader. Reopen translation review."));
        Object.assign(unit,updated,{borrowed:false},back || own ? {...flags({}),translation:"",manual:false,bridge:null,revisions:[],termBase:undefined} : {});
        page.saved = saved;
        if (own) PLAN.hydrate([unit],rowsOf(saved));
        if (back && !unit.earlier) this.showOlder(page,this.paper);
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
            isDue(page, u) &&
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
          limits: request.limits || batchLimits(),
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
      // Passages filled in between older ones use the same words.
      for (const base of (!restart && this.cacheBases) || []) {
        if (Array.isArray(entries)) break;
        entries = await DeepRead.Store.comparisonData(session.key, page.fingerprint, "terms:v1:" + page.language + base);
      }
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
            ? terms.preview(page.units.filter((u) => u.translation || isDue(page, u)), candidates).filter(unit => !terms.constrain(unit,fixed))
            : [];
        const [extracted, preview] = await Promise.allSettled([
          terms.extract(candidates, page.language, request, signal, (request.config || DeepRead.prefs.llmConfig()).concurrency - (early.length ? 1 : 0)),
          PLAN.translate(early, {
            request,
            limits: request.limits || batchLimits(),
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
      const items = new Map([saved, page.backup, ...(page.older || [])].flatMap(rowsOf).map((row) => row.added).concat(page.added || []).filter(Boolean).map((item) => [item.id, item]));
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
      const artwork = this.translationScope.figures && DeepRead.FigureOCR.recognize(this, page, signal)
        .then(() => page.rasterLabels !== hadLabels && page.rasterLabels?.length ? this.translateLabels(page, signal, concurrency, glossary, selection, request) : null)
        .catch((error) => {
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
      await this.showPassages(page, true);
      if (signal.aborted) return;
      if (text.status === "rejected" && !text.reason?.incomplete) throw text.reason;
      if (page.rasterLabels !== hadLabels && (page.rasterLabels?.length || hadLabels?.length)) {
        this.prepareUnits(page);
        if (page.rasterReady) await page.restoreLabels?.(signal);
        if (signal.aborted) return;
        try { await this.translatePageText(page, signal, concurrency, glossary, selection, request, partials); }
        finally {
          // Laid out anew, also when the words in the figures were all translated already.
          await this.showPassages(page);
          await this.showPassages(page, true);
        }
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
        this.savedPage(referencePage.fingerprint, index, referencePage.language)
      ]);
      if (!partials && this.paper?.layouts?.length) partials = await this.partialLayouts(referencePage);
      if (partials) await this.reuseLayouts([{ index, chars: data?.chars || [], view: geometry.view, saved: saved.saved }], partials);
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
        ...saved,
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
      const open = (unit) => unit && isDue(page, unit) && !unit.bridge?.kind;
      const single = (unit) => ({ ...unit, translation: "", bridge: null });
      // 1. Same-page cross-column broken sentences (e.g. foot of left column -> head of right column).
      for (const seam of BRIDGE.findCrossColumnSeams(page.units, { pageIndex: page.index, pageHeight: height(page) }))
        if ([seam.left, seam.right].some((u) => isDue(page, u)) && [seam.left, seam.right].every((u) => u.translation || isDue(page, u))) found.push({ seam, peerPage: null, left: seam.left, right: seam.right, own: [seam.left, seam.right] });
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
        const { bridge, manual } = peer ? shown(peer) : {};
        if (!peer || manual) continue;
        // The neighbour was joined with this passage before. Its half has to follow, also outside the chosen pages.
        const tied = !!bridge?.kind && bridge.peerPage === page.index && /^(?:prev|next)$/u.test(bridge.dir) && (bridge.dir === "prev") === (step > 0);
        // Otherwise a neighbour that nobody asked to redo keeps the text it shows.
        const stays = !peer.translation && !isDue(peerPage, peer);
        if (!tied && (stays || peer.bridge?.kind || (selection && !selection.has(index)))) continue;
        const [left, right] = step > 0 ? [page, peerPage] : [peerPage, page];
        const units = (p) => (p === peerPage ? p.units.map((unit) => (unit === peer ? single(unit) : unit)) : p.units);
        const seam = BRIDGE.findCrossPageSeam(units(left), units(right), {
          leftPageIndex: left.index, rightPageIndex: right.index, leftHeight: height(left), rightHeight: height(right)
        });
        const needy = tied && (stays || !!peer.translation) && ["absorbed", "prefix", "suffix"].includes(bridge.kind);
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

    /**
     * The words read in a figure are translated while the text of the page is still under way. They are only
     * saved here: afterwards the page is laid out with them, and whatever is missing is asked for again.
     */
    async translateLabels(page, signal, concurrency, glossary, selection, request) {
      glossary ??= await this.paperTerms(page, signal, false, request);
      if (signal.aborted) return;
      const id = (unit) => PLAN.records([{ ...unit, translation: unit.translation || "-" }])[0]?.identity;
      const known = new Set(page.units.map(id)), twin = { ...page, units: [], saves: undefined, unseen: true };
      this.prepareUnits(twin);
      twin.units = twin.units.filter((unit) => unit.role === "figure_label" && isDue(twin, unit) && !known.has(id(unit)));
      if (!twin.units.length) return;
      await this.translatePassages(twin, twin.units, { signal, concurrency, glossary, selection, request, context: twin.context, totals: { translated: 0, kept: 0 }, quiet: true })
        .catch((error) => { if (!signal.aborted) DeepRead.log("Figure text is asked for again with the page", String(error)); });
      // Saved beside the text of the page, which may have been saved before or after.
      const rows = rowsOf(twin.saved), have = new Set(rowsOf(page.saved).map((row) => row.identity));
      const added = rows.filter((row) => !have.has(row.identity));
      if (added.length && !signal.aborted) page.saved = Array.isArray(page.saved) || !page.saved ? [...rowsOf(page.saved), ...added] : { ...page.saved, translations: [...rowsOf(page.saved), ...added] };
    }

    async translatePageText(page, signal, concurrency, glossary, selection, request, partials = null) {
      if (!page.units.some((u) => isDue(page, u)) && !glossary?.length) return;
      const totalUnits = page.units.length;
      const pendingUnits = page.units.filter((u) => isDue(page, u)).length;
      const cachedUnits = totalUnits - pendingUnits;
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
      if (page.units.some((u) => isDue(page, u))) {
        this.emitStage(page, "bridge", tr("检查跨页/跨栏断句…", "Checking cross-page/column seams…"));
        found = await this.findPageSeams(page, signal, selection, partials);
        if (signal.aborted) return;
      }
      const held = new Set(found.flatMap((f) => f.own));
      const pass = (units, quiet) => this.translatePassages(page, units, { signal, concurrency, glossary, selection, request, context, totals, quiet });
      const body = page.units.filter((u) => !held.has(u) && (u.translation || isDue(page, u)));
      const waiting = body.some((u) => !u.translation);
      const join = async (seams) => {
        await this.stitchPageSeams(page, seams, signal, request, (other, unit) =>
          this.translatePassages(other, [unit], { signal, concurrency: 1, glossary, selection, request, context: other.context, totals, quiet: true }));
        // Whatever could not be joined is translated on its own.
        if (!signal.aborted) await pass([...new Set(seams.flatMap((f) => f.own))], waiting);
      };
      // Sentences that share a passage are joined one after the other, the rest side by side.
      const chains = [];
      for (const seam of found) {
        const linked = chains.filter((chain) => chain.some((f) => [f.left, f.right].some((u) => u === seam.left || u === seam.right)));
        for (const chain of linked) chains.splice(chains.indexOf(chain), 1);
        chains.push([...linked.flat(), seam]);
      }
      const settled = await Promise.allSettled([...chains.map(join), pass(body)]);
      const errors = settled.filter((r) => r.status === "rejected").map((r) => r.reason);
      if (errors.length) throw errors.find((e) => !e?.incomplete) || errors[0];
      if (signal.aborted || (!totals.translated && !totals.kept)) return;
      const sec = ((Date.now() - pageStartedAt) / 1000).toFixed(1);
      this.emitStage(page, "done", tr(`译完，用时 ${sec} 秒`, `Done in ${sec} s`), { translated: totals.translated, cached: cachedUnits, kept: totals.kept });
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
      if (local.length) await this.checkpoint(page, local, signal, "");
      if (signal.aborted || !work.some((u) => !u.translation)) return;
      if (!DeepRead.LLM.isConfigured()) {
        if (units.every((u) => u.translation)) {
          this.termWarning = true;
          return;
        }
        throw new Error(DeepRead.t("error.noLLM"));
      }
      const modelName = (request.config || DeepRead.prefs.llmConfig()).model || "LLM";
      const translated = () => page.units.filter((u) => u.translation && !u.retainedOriginal && !u.verbatim);
      page.futile = false;
      await PLAN.translate(work, {
        limits: request.limits || batchLimits(),
        language: page.language,
        signal,
        context,
        concurrency,
        request,
        // Someone is looking at this page: its passages appear one by one.
        live: () => this.onScreen(page.index),
        free: true,
        settle: (refused) => {
          // Labels such as (a) stay as they are without the model.
          page.futile = !translated().some((u) => u.translation !== (u.modelText || u.source));
          // One stubborn passage must not hold up its page. A page with hardly any translation points to
          // the model or its settings: that stays a failure.
          return refused.length <= Math.max(translated().length, refused.some((r) => r.reason !== "missing") ? 1 : 0);
        },
        onStage: (ev) => {
          if (ev.step === "done") {
            totals.translated += ev.translated;
            totals.kept += ev.codeSkipped + ev.retained;
          } else if (quiet) {
            // The main pass already reports its batches.
          } else if (ev.step === "code-skip") {
            this.emitStage(page, "code-skip", tr(`识别代码块 ${ev.count} 处，原样保留`, `Kept ${ev.count} code block(s) verbatim`));
          } else if (ev.step === "batch") {
            this.emitStage(page, "batch", tr(`正在翻译第 ${ev.index}/${ev.total} 批`, `Translating batch ${ev.index}/${ev.total}`), { units: ev.units, model: modelName });
          } else if (ev.step === "repair") {
            this.emitStage(page, "repair", tr(`校验修复 ${ev.count} 段…`, `Repairing ${ev.count} unit(s)…`));
          } else if (ev.step === "retain") {
            this.emitStage(page, "retain", tr(`代码/注释 ${ev.count} 处静默保留原文`, `Retained ${ev.count} code/comment unit(s)`));
          }
        },
        onProgress: (changed) => {
          const accepted = changed.filter((u) => !(u.review && originals.get(u)?.unit.translation)).map((u) => {
            const entry = originals.get(u);
            // A new answer that failed the checks does not take the place of the older text on the page.
            const own = entry ? entry.unit : u, { earlier } = own;
            if (u.review && earlier && !earlier.review && !earlier.bridge) return Object.assign(own, { loose: false, retainedOriginal: false }, earlier, { review: "older" });
            if (!entry) return u;
            if (entry.restore) entry.unit.termBase ||= entry.unit.translation;
            entry.unit.translation = entry.restore ? entry.restore(u.translation) : u.translation;
            if (u.loose || entry.unit.loose) entry.unit.loose = !!u.loose;
            if (u.review || entry.unit.review) Object.assign(entry.unit, { review: u.review, retainedOriginal: !!u.retainedOriginal });
            return entry.unit;
          });
          if (accepted.length) return this.checkpoint(page, accepted, signal);
        }
      }).catch((error) => {
        // A passage asked for again only because of a term keeps the translation it has.
        const open = error?.passages?.map((p) => ({ ...p, unit: originals.get(p.unit)?.unit || p.unit })).filter((p) => !p.unit.translation);
        if (!open) throw error;
        if (open.length) throw Object.assign(error, { futile: page.futile,
          // A model that only repeats the English does so again on the next try.
          noRetry: page.futile && open.every((p) => p.reason === "source_echo"), passages: open.map((p) => ({ ...p, index: page.index })) });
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
        if (this.needsParse(page) || page.units.some(u => isDue(page, u)) || this.needsFigureScan(page))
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
      if (mountedNext?.units?.length && !mountedNext.units.some((u) => isDue(mountedNext, u)) && !this.needsParse(mountedNext)) return;
      this.prefetchJob?.abort();
      const job = this.prefetchJob = new AbortController();
      this.prefetchIndex = nextIndex;
      const signal = job.signal;
      try {
        await DeepRead.Editions.remember();
        const adapter = this.session.pdfAdapter();
        const [geometry, data, saved, partials] = await Promise.all([
          adapter.pdfDocument.getPage(nextIndex + 1),
          adapter.pdfDocument.getPageData({ pageIndex: nextIndex }),
          this.savedPage(current.fingerprint, nextIndex, current.language),
          this.needsDocumentParse() || this.parsed?.legacy || this.parsed?.fallback || this.paper?.layouts?.length
            ? this.partialLayouts(current) : null
        ]);
        if (signal.aborted || !this.root) return;
        if (partials) await this.reuseLayouts([{ index: nextIndex, chars: data.chars || [], view: geometry.view, saved: saved.saved }], partials);
        const nextPage = {
          index: nextIndex,
          language: current.language,
          fingerprint: current.fingerprint,
          view: geometry.view,
          chars: data.chars || [],
          ...saved,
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
        if (!nextPage.units.some((u) => isDue(nextPage, u))) return;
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
        const saved = await DeepRead.Store.restoreComparisonBackup(this.session.key, page.fingerprint, this.slotOf(page));
        if (!saved) {
          page.hasBackup = false;
          this.refreshExport();
          this.setStatus(tr("本页没有可恢复的备份。", "No backup exists for this page."));
          return;
        }
        if (!this.root || this.page !== page) return;
        Object.assign(page, { saved, backup: null, hasBackup: false });
        this.prepareUnits(page);
        this.paint();
        this.setStatus(tr("已恢复本页备份。", "Page backup restored."), "ok");
      } catch (error) { if (this.root) this.setStatus(DeepRead.util.formatError(error), "error"); }
    }

    settingsChanged(page) {
      const sameCache = this.cacheMode === (DeepRead.prefs.get("cache.separateModels") === true);
      if (sameCache && page.layoutKey === DeepRead.RangeParser.layoutKey() && page.language === DeepRead.prefs.language()) return false;
      this.setAuto(false);
      this.status.textContent = tr("缓存方式、解析器或语言已变更，请退出并重新打开对照。", "Cache mode, parser or language changed. Reopen comparison.");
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
      // Asked for by hand: also try again what stayed in the original.
      if (!automatic) for (const u of page.units) if (!u.manual && u.review && u.retainedOriginal)
        Object.assign(u, { translation: "", retainedOriginal: false, review: undefined, redo: true });
      if (!forceParse && !this.needsParse(page) && !(this.parsed?.legacy && !page.partial) &&
          page.units.length > 0 && !page.units.some((u) => isDue(page, u)) && !this.needsFigureScan(page)) {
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
        await this.beginJob(page);
        if (signal.aborted || !this.alive(token)) return;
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
            "error", error.passages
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
          void this.fillEditions();
          if (signal.aborted && this.autoEnabled) this.queueAuto();
          else if (!signal.aborted && this.autoEnabled && this.alive(token) && !page.units.some((u) => isDue(page, u)))
            this.prefetchNextPage(page.index + 1);
        }
      }
    }

    /** The "translate all" button: a finished paper gets a choice instead of a silent no-op. */
    async translateAll() {
      const { page } = this;
      if (!this.book && page?.fingerprint && !page.busy) {
        const done = await this.allTranslated(page).catch(() => false);
        if (!this.root || this.page !== page) return;
        if (done && !this.book) {
          const answer = await DeepRead.TaskUI.askDone(this.session.reader._window, { title: DeepRead.BatchQueue.displayTitle(this.session.item), pages: this.count, reading: true });
          if (answer === "again" && this.root) DeepRead.TranslationOptions.open(this, { retranslate: true });
          return;
        }
      }
      await this.translateBook();
    }

    /** Older editions count for pages nobody asked to redo. An interrupted retranslation can be continued. */
    async allTranslated({ fingerprint, language }) {
      const { Store, Editions } = DeepRead, { key } = this.session;
      const known = this.cacheMode ? await Editions.progress(this.session, fingerprint, language)
        : await Store.comparisonProgress(key, language, this.cacheSuffix);
      if (!known.complete || known.totalPages !== this.count) return false;
      const mark = await Store.comparisonData(key, fingerprint, `status:${language}${this.cacheSuffix}`);
      return !Object.values(mark?.pages || {}).includes(false);
    }

    async translateBook(indices, { restart = false } = {}) {
      if (this.book) {
        if (this.background) this.sayBackground();
        else this.book.abort();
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
      const failures = failureLog(), spots = [];
      const backedUp = new Map();
      let ready = new Set();
      const doBackup = DeepRead.prefs.get("cache.backupOnRetranslate") !== false;
      const rollbackEmptyPages = async () => {
        let restoredCount = 0;
        for (const [idx, generation] of backedUp) {
          try {
            const slot = slotFor(idx, current.language, this.cacheSuffix);
            const restored = await DeepRead.Store.restoreComparisonBackup(this.session.key, current.fingerprint, slot, generation);
            if (!restored || this.book !== token) continue;
            restoredCount++;
            if (idx === current.index) {
              Object.assign(current, { saved: restored, backup: null, hasBackup: false });
              this.prepareUnits(current);
              this.paint();
            } else {
              this.native?.accept({ index: idx, ...(await this.savedPage(current.fingerprint, idx, current.language)), hasBackup: false });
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
        await this.beginJob(current);
        const cfg = DeepRead.prefs.parserConfig();
        const partials = await this.collectLayouts(current, selected, { redo: restart });
        if (signal.aborted) return false;
        if (cfg.provider === "paddleocr" && this.needsDocumentParse() && !cfg.paddleToken) {
          if (selected.some(i => !partials.has(i))) throw Object.assign(new Error(tr("请先在设置中填写 PaddleOCR 的 AI Studio Token。", "Enter the PaddleOCR AI Studio token in settings.")), { setup: true });
        }
        if (restart) {
          if (!DeepRead.LLM.isConfigured()) throw Object.assign(new Error(DeepRead.t("error.noLLM")), { setup: true });
          this.status.textContent = tr("正在准备重新翻译所选页…", "Preparing to retranslate the selected pages…");
          ready = await this.startEdition(current.fingerprint, current.language, selected);
          void this.fillEditions();
          if (signal.aborted) return false;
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
            const rest = selected.flatMap((i) => partials.get(i).rest || []);
            this.parsed = { provider, items, rest, fallback, fingerprint: current.fingerprint };
            await DeepRead.Store.saveComparisonData(this.session.key, current.fingerprint, `parse:${provider}`,
              { version: 3, items, fallback, rest });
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
        const workers = pagesAtOnce(limit, order.length);
        let next = 0;
        const run = async () => {
          while (next < order.length && !signal.aborted && !failures.stop) {
            const index = order[next++];
            const pageConcurrency = requestsPerPage(limit, Math.min(workers, order.length - next + 1));
            let shownPage = null;
            try {
              // A page that fails or stays incomplete is retried automatically (3 tries in total). The first
              // try resets the page when retranslating; later tries continue from what was already saved.
              await DeepRead.Retry.run(async (attempt) => {
                this.status.textContent = tr(
                  `已处理 ${visited}/${selected.length} 页 · 正在翻译第 ${index + 1} 页`,
                  `Translating page ${index + 1} · ${visited} of ${selected.length} processed`
                );
                const reset = restart && attempt === 1 && !ready.has(index);
                let page = current;
                if (reset) {
                  const cleared = await this.resetPage(current.fingerprint, current.language, index, { backup: doBackup });
                  if (cleared.backedUp?.length) backedUp.set(index, cleared.generation);
                  if (signal.aborted || this.book !== token) return;
                  if (index === current.index) {
                    Object.assign(current, await this.savedPage(current.fingerprint, index, current.language), { hasBackup: backedUp.has(index) });
                    this.prepareUnits(current);
                    this.paint();
                  } else {
                    const [geometry, data, saved] = await Promise.all([
                      adapter.pdfDocument.getPage(index + 1),
                      adapter.pdfDocument.getPageData({ pageIndex: index }),
                      this.savedPage(current.fingerprint, index, current.language)
                    ]);
                    if (signal.aborted) return;
                    page = {
                      index,
                      language: current.language,
                      fingerprint: current.fingerprint,
                      view: geometry.view,
                      chars: data.chars || [],
                      ...saved,
                      partial: partials?.get(index), hasBackup: backedUp.has(index)
                    };
                    if (!figures && tables) await DeepRead.FigureOCR.restoreCached(this, page);
                    this.prepareUnits(page);
                    this.native?.accept(page);
                  }
                } else if (index === current.index) {
                  // Laid out by the parser the page is redone with.
                  if (restart && attempt === 1) this.prepareUnits(current);
                } else {
                  const [geometry, data, saved] = await Promise.all([
                    adapter.pdfDocument.getPage(index + 1),
                    adapter.pdfDocument.getPageData({ pageIndex: index }),
                    this.savedPage(current.fingerprint, index, current.language)
                  ]);
                  if (signal.aborted) return;
                  page = {
                    index,
                    language: current.language,
                    fingerprint: current.fingerprint,
                    view: geometry.view,
                    chars: data.chars || [],
                    ...saved,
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
                spots.push(...this.reviewSpots(page));
                shownPage = page;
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
              failures.ok(shownPage);
              task?.page(index);
            } catch (error) {
              if (signal.aborted) return;
              failures.add(index + 1, error);
              spots.push(...(error.passages || []));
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
        spots.sort((a, b) => a.index - b.index);
        const toCheck = spots.filter((spot) => shown(spot.unit).review).length;
        const checkNote = toCheck ? tr(` · ${toCheck} 处待核对，点这里逐处查看`, ` · ${toCheck} to check; click here to go through them`) : "";
        if (outcome.idle) {
          this.setStatus(tr(`这 ${visited} 页之前已经全部译完，本次没有调用模型。如需换模型或重译，请点「重新翻译…」。`,
            `These ${visited} pages were already translated; the model was not called. Use Retranslate… to redo them.`) + checkNote, "ok", spots);
          return true;
        }
        this.setStatus(
          tr(`已处理 ${visited} 页`, `Processed ${visited} pages`) +
          (originals ? tr(`，其中 ${originals} 页沿用原页`, ` · ${originals} original-only pages`) : "") +
          (fallbackPages
            ? tr(` · ${fallbackPages} 页使用了 PDF 文字层`, ` · ${fallbackPages} pages used the PDF text layer`)
            : "") +
          (incomplete
            ? tr(
                ` · 以下页仍有待译段落${failureNote}，可再次翻译所选页：${incomplete}`,
                ` · Pending passages on pages ${incomplete}${failureNote}. Select those pages to resume.`
              ) + (failures.error.passages ? tr("。", ". ") + failures.error.message : "")
            : "") + checkNote, "", spots);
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
            "error", spots
          );
      } finally {
        task?.finish(signal.aborted ? { state: "stopped" } : outcome || { state: "stopped" });
        if (this.book === token) {
          const message = this.status.textContent;
          const tone = this.status.dataset.tone || "", places = this.spots;
          this.book = null;
          if (restart) this.paper = null; // Layouts and translations were just redone.
          this.hideProgress();
          this.bookButton.textContent = tr("翻译全文", "Translate all pages");
          this.updateStatus();
          this.native?.schedule();
          void this.fillEditions();
          this.setStatus(
            signal.aborted ? tr(`已停止，已处理 ${visited} 页`, `Stopped after processing ${visited} pages`) +
              (restart && this.cacheBases?.length ? tr("；其余先显示旧译文，点「翻译全文」接着重译", "; the rest keeps the old text. Use Translate all pages to go on.") : "") : message,
            signal.aborted ? "" : tone, signal.aborted ? [] : places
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
      if (this.modelPick) this.modelPick.disabled = this.effortPick.disabled = !units;
      if (this.editionPick) this.editionPick.disabled = !units || busy || !!this.pageJob || !!this.passages;
      this.noteJob();
      this.nameBookButton();
      if (this.reviewButton) {
        this.reviewButton.disabled = !units || busy;
      }
      if (this.googleButton) {
        this.googleButton.disabled = !units || busy;
        this.syncTextSize();
      }
      this.restoreButton.hidden = !this.page?.hasBackup;
      this.restoreButton.disabled = !units || busy;
      this.retranslateButton.disabled = this.exportControl.disabled = !units || busy;
    }

    /** While the task list does the work, the button leads there. */
    nameBookButton() {
      const elsewhere = tr("查看任务", "Show task");
      if (this.background) this.bookButton.textContent = elsewhere;
      else if (this.bookButton.textContent === elsewhere) this.bookButton.textContent = tr("翻译全文", "Translate all pages");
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
          if (this.needsParse() || !this.page.units.every(shows))
            throw new Error(
              tr(
                `第 ${i + 1} 页还有待译内容，请先翻译再保存。`,
                `Page ${i + 1} has untranslated content. Translate it before saving.`
              )
            );
          this.bookButton.disabled = false;
          this.status.textContent = tr(`正在保存第 ${i + 1} 页…`, `Saving page ${i + 1}…`);
          if (toLibrary) signatures.push(await exporter.digest([this.page.index, this.page.view, this.page.transform,
            this.page.styleProfile?.roles, PLAN.records(this.page.units.map(shown))]));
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
      const hasTranslations = page.units.some(shows);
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
      for (const [sourceIndex, unit] of page.units.entries()) {
        const u = shown(unit);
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
      if (surface.nativeLayer) for (const u of page.units) {
        const { review, translation } = shown(u);
        if (!review || !translation || !u.rect) continue;
        // Beside the passage, not in its text: the mark is neither laid out, copied nor exported with it.
        const at = project(u.rect, page.transform), mark = h(hdoc, "span", "dr-review-mark", tr("待核对", "Check"));
        mark.title = DeepRead.ParallelInline.reasonText(review) + tr("。请对照原文；在这一段上点右键可以重新翻译。", ". Compare with the original; right-click the passage to translate it again.");
        Object.assign(mark.style, { left: `${at.left - 11}px`, top: `${at.top}px`, height: `${at.height}px` });
        target.stage.append(mark);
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
          const original = h(hdoc, "div", "", u.source);
          original.title = original.dataset.why = whyBeside(u);
          row.append(original, translated); detail.append(row);

        }
        extra.append(detail);
      }
      page.unplaced=notes.length;
      this.native?.painted(surface);
    }

    updateStatus() {
      const page=this.page, notes=page.unplaced || 0, artwork=page.originalArtwork || 0;
      const spots = this.reviewSpots(page), total = page.units.length;
      const translated = page.units.filter((u) => shows(u) && !(u.review && u.retainedOriginal)).length, pending = page.units.filter((u) => !shows(u)).length;
      const redo = page.units.filter((u) => u.earlier && isDue(page, u)).length;
      const older = page.units.filter((u) => !u.translation && u.earlier && !u.earlier.manual).length - redo;
      this.refreshExport();
      this.retryParse.hidden = !(page.partial ? page.partial.fallback : this.parsed?.fallback) || !!this.legacyData?.contentList?.length;
      const pendingDownload = (page.partial || this.parsed)?.downloadJob;
      this.retryParse.textContent = pendingDownload ? tr("重试结果下载","Retry result download") : tr("重试解析服务","Retry parser");
      this.retryParse.disabled = !!this.book || !!this.exportJob || !!page.busy;
      const parse = this.needsParse();
      this.bookButton.disabled = !!page.busy;
      // Nothing is left to do here, so the button need not stand out.
      this.pageButton.toggleAttribute("data-done", !parse && !pending && !redo);
      if (this.pageJob) this.showProgress(translated - redo, total, tr("处", "units"));
      const position = tr(`第 ${page.index + 1} / ${this.count} 页`, `Page ${page.index + 1} / ${this.count}`);
      const parser = DeepRead.prefs.parserConfig();
      const used = page.partial?.provider;
      const label = used && used !== DeepRead.RangeParser.layoutKey()
        ? tr(`沿用本文已有版面（${decodeURIComponent(used.replace(/^paddleocr:/u, ""))}）`, `Using this paper's saved layout (${decodeURIComponent(used.replace(/^paddleocr:/u, ""))})`)
        : parser.provider === "paddleocr" ? parser.paddleModel : { builtin: tr("内置文字层", "Built-in text layer"), grobid: "GROBID" }[parser.provider] || "MinerU";
      this.setStatus(
        position + " · " + label + " · " + (parse ? tr("待解析", "Awaiting parsing")
          : total ? tr(`已译 ${translated}/${total} 处`, `${translated}/${total} translated`)
            + (pending ? tr(` · 待译 ${pending} 处`, ` · ${pending} pending`) : "")
            + (redo ? tr(` · ${redo} 处待重译，先显示旧译文`, ` · ${redo} to redo, old text shown`) : "")
            + (older ? tr(` · ${older} 处沿用旧版本`, ` · ${older} from the older edition`) : "")
            + (spots.length ? tr(` · 待核对 ${spots.length} 处`, ` · ${spots.length} to check`) : "")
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
        this.pageJob ? "busy" : "", spots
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
      const pending = page.units.filter(u => !shows(u));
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
          const why = !u.placed && whyBeside(u);
          if (why) card.append(h(doc, "small", "dr-passage-why", why));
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
      this.fingerprint = fingerprint;
      this.count = count;
      if (this.parsed?.fingerprint !== fingerprint || this.parsed?.provider !== provider) this.parsed = null;
      const controller = new AbortController();
      const onExternalAbort = () => controller.abort();
      if (externalSignal) {
        if (externalSignal.aborted) return { status: "aborted", visited: 0, total: count, failedPages: [], skipped: false };
        externalSignal.addEventListener("abort", onExternalAbort, { once: true });
      }
      const signal = controller.signal;
      this.book = this.background = controller;
      this.choosing = true; // the edition is not settled yet
      const prevOnStage = this._onStage;
      this._onStage = (ev) => {
        if (ev?.text) onStatus?.(ev.text, { step: true });
      };
      const sink = {
        _text: "",
        dataset: {},
        get textContent() { return this._text; },
        set textContent(v) { this._text = String(v || ""); onStatus?.(this._text, { step: true }); }
      };
      // The view can be opened and closed at any time meanwhile; an open one keeps its own status line.
      this.closedStatus = sink;
      if (!this.root) this.status = sink;
      else if (this.page?.units) {
        this.refreshExport();
        this.sayBackground();
      }
      const report = (progress) => {
        this.backgroundAt = progress;
        onProgress?.(progress);
        if (this.root) this.showProgress(progress.done, progress.total, tr("页", "pages"));
      };
      const backedUp = new Map();
      const doBackup = DeepRead.prefs.get("cache.backupOnRetranslate") !== false;
      const rollbackEmptyPages = async () => {
        for (const [idx, generation] of backedUp) {
          try {
            const slot = slotFor(idx, language, this.cacheSuffix);
            const restored = await DeepRead.Store.restoreComparisonBackup(this.session.key, fingerprint, slot, generation, { fill: true });
            if (restored && this.native?.ready) this.native.accept({ index: idx, ...(await this.savedPage(fingerprint, idx, language)), hasBackup: false });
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
        const allIndices = Array.from({ length: count }, (_, i) => i);
        this.choosing = false;
        this.settled = (async () => {
          await DeepRead.Editions.remember();
          const before = this.cacheSuffix;
          await this.readEdition({ keep: !!this.root, fingerprint, language });
          if (restart) return this.startEdition(fingerprint, language, allIndices, { since, redone });
          if (before !== this.cacheSuffix) await this.showEdition({ job: true });
          return new Set();
        })();
        const ready = await this.settled;
        const suffix = this.cacheSuffix, fresh = restart && !redone.size;
        // Load any existing document parse cache for the active provider.
        if (provider !== "builtin" && !this.legacyData?.contentList && !this.parsed) {
          const storedParse = await DeepRead.Store.comparisonData(this.session.key, fingerprint, `parse:${provider}`);
          if (storedParse && !(provider.startsWith("paddleocr:") && storedParse.fallback)) {
            this.parsed = storedLayout(storedParse, provider, fingerprint);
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
            const rest = allIndices.flatMap((i) => partials.get(i)?.rest || []);
            this.parsed = { provider, items, rest, fallback, fingerprint };
            await DeepRead.Store.saveComparisonData(
              this.session.key, fingerprint, `parse:${provider}`, { version: 3, items, fallback, rest }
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
        onPhase?.("terms");
        this.termWarning = false;
        const glossary = await this.paperTerms(refPage, signal, true, request, fresh);
        onPhase?.("translate");
        if (this.root) this.sayBackground();
        if (signal.aborted) return { status: "aborted", visited: 0, total: count, failedPages: [], skipped: false };
        const { figures, tables } = this.translationScope;
        const workers = pagesAtOnce(limit, count);
        let next = 0;
        const run = async () => {
          while (next < count && !signal.aborted && !failures.stop) {
            await gate?.wait(signal);
            if (signal.aborted || next >= count) return;
            const index = next++;
            const pageConcurrency = requestsPerPage(limit, Math.min(workers, count - next + 1));
            try {
              // A page that fails or stays incomplete is retried automatically (3 tries in total). The first
              // try resets the page when retranslating; later tries continue from what was already saved.
              await DeepRead.Retry.run(async (attempt) => {
                report({ done: visited, total: count, pageIndex: index });
                onStatus?.(tr(`第 ${index + 1}/${count} 页`, `Page ${index + 1}/${count}`), { step: true });
                let saved, cached = true;
                const again = restart && attempt === 1 && !redone.has(index) && !ready.has(index);
                const reset = again ? await this.resetPage(fingerprint, language, index, { backup: doBackup, since }) : null;
                if (reset?.backedUp?.length) backedUp.set(index, reset.generation);
                saved = await this.savedPage(fingerprint, index, language);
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
                  ...saved,
                  partial: partials?.get(index) || null,
                  hasBackup: backedUp.has(index)
                };
                if (!figures && tables) await DeepRead.FigureOCR.restoreCached(this, page);
                this.prepareUnits(page);
                await this.keepAdopted(page);
                if (!page.units.length) {
                  originals++;
                } else if (!restart && !page.units.some((u) => isDue(page, u))) {
                  skippedPages++;
                } else if (restart && !again && !page.units.some((u) => isDue(page, u))) {
                  // An earlier try already finished this page.
                } else {
                  cached = false;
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
                failures.ok(page);
                onPage?.(index);
                report({ done: visited, total: count, pageIndex: index, cached });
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
        this.closedStatus = blankStatus();
        if (this.status === sink) this.status = this.closedStatus;
        this.book = this.background = this.settled = this.backgroundAt = null;
        this.choosing = false;
        if (restart) this.paper = null;
        // A view opened meanwhile has no current page yet.
        if (this.root) {
          this.hideProgress();
          this.nameBookButton();
          if (this.page?.units) this.updateStatus();
          this.native?.schedule();
          void this.fillEditions();
        }
      }
    }

  };

  Object.assign(DeepRead.ParallelReader, { transport: translationTransport, shown });
})();
