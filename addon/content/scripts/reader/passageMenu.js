/*
 * Right-click in the parallel view: translate just the passage under the pointer.
 * For text the parser left out, answers the checks refused, and halves of a sentence shown as a pointer.
 *
 * License: AGPL-3.0-or-later
 */
/* global DeepRead, Zotero */

(function () {
  const tr = (zh, en) => DeepRead.bilingual(zh, en);
  const NS = "http://www.w3.org/1999/xhtml";
  const inside = (x, y, r, pad = 0) => r && x >= r[0] - pad && x <= r[2] + pad && y >= r[1] - pad && y <= r[3] + pad;
  const area = (r) => (r[2] - r[0]) * (r[3] - r[1]);
  const shown = (unit) => DeepRead.ParallelReader.shown(unit);

  /** Page coordinates (top left, as painted) → PDF coordinates. */
  function toPDF([a, b, c, d, e, f], x, y) {
    const k = a * d - b * c;
    return [(d * (x - e) - c * (y - f)) / k, (a * (y - f) - b * (x - e)) / k];
  }

  /** The paragraph at this point that no passage of the page covers. */
  function missedText(page, x, y) {
    const free = page.chars.filter((c) => c.rect && !page.units.some((u) => (u.rects?.length ? u.rects : [u.rect]).some((r) =>
      inside((c.rect[0] + c.rect[2]) / 2, (c.rect[1] + c.rect[3]) / 2, r, 1))));
    const items = DeepRead.TextLayerParser.buildContentList([{ pageIndex: page.index, viewBox: page.view, chars: free }], { includePublicationNotes: true });
    const item = items.filter((it) => it.bbox && it.text && /\p{L}{2}/u.test(it.text))
      .find((it) => inside(x, y, DeepRead.ParallelPage.fromPermille(it.bbox, page.view), 2));
    if (!item) return null;
    const { type, text, bbox, text_level } = item;
    return { type: type === "page_footnote" ? type : "text", text, bbox, page_idx: page.index, ...(text_level ? { text_level } : {}),
      id: `added:${page.index}:${bbox.map(Math.round).join(":")}` };
  }

  /** What a right-click there is about: { surface, unit } or { surface, item }, or null. */
  function target(native) {
    const { found } = native?.menuTarget || {};
    const surface = found?.s, page = surface?.page;
    if (!page?.units || !page.fingerprint) return null;
    const usable = (unit) => (unit && !unit.verbatim && !shown(unit).manual && unit.role !== "ref_text" ? { surface, unit } : null);
    const painted = found.block && page.units[Number(found.block.dataset.sourceUnit)];
    if (painted) return usable(painted);
    const [x, y] = toPDF(page.transform, found.x, found.y);
    const unit = page.units.filter((u) => inside(x, y, u.rect, 2)).sort((a, b) => area(a.rect) - area(b.rect))[0];
    if (unit) return usable(unit);
    const item = missedText(page, x, y);
    return item && { surface, item };
  }

  /** "Translating…" over the passage, in both panes. */
  function badge(reader, page, rect) {
    const views = [reader.native?.left, reader.native?.right].map((app) => app?.pdfViewer.getPageView(page.index)?.div);
    const box = DeepRead.ParallelInk.project(rect, page.transform);
    const nodes = views.filter(Boolean).map((div) => {
      const node = div.ownerDocument.createElementNS(NS, "div");
      node.className = "dr-passage-busy";
      node.textContent = tr("正在翻译…", "Translating…");
      Object.assign(node.style, {
        position: "absolute", zIndex: "6", pointerEvents: "none", boxSizing: "border-box", borderRadius: "3px", overflow: "hidden",
        left: `${box.left / page.width * 100}%`, top: `${box.top / page.height * 100}%`,
        width: `${box.width / page.width * 100}%`, height: `${box.height / page.height * 100}%`, minHeight: "18px",
        display: "flex", alignItems: "center", justifyContent: "center", font: "12px/1.4 system-ui, sans-serif",
        color: "#24557d", background: "rgba(226, 238, 248, 0.82)", outline: "1.5px solid rgba(56, 122, 178, 0.55)"
      });
      div.append(node);
      return node;
    });
    return () => nodes.forEach((node) => { try { node.remove(); } catch { /* the tab is gone */ } });
  }

  /** One passage, on its own. Resolves to { translation, bridge, loose, review }. */
  async function request(reader, page, unit, signal, send) {
    const PLAN = DeepRead.ParallelPage, { language } = page;
    const joined = unit.bridge?.kind === "owner" ? unit.bridge : null;
    const work = { ...unit, translation: "", termBase: undefined, codeVerbatim: false, retainedOriginal: false, loose: false, review: undefined, bridge: joined,
      ...(joined ? { modelText: joined.ownedText, context: undefined, before: undefined, after: undefined, foreignNumbers: undefined } : {}) };
    const bound = DeepRead.ParallelTerms.constrain(work, await reader.paperTerms(page, signal, false, send));
    if (bound?.ready) return { translation: bound.ready, bridge: joined };
    const item = bound?.work || work;
    try {
      await PLAN.translate([item], { language, signal, context: joined ? undefined : page.context, concurrency: 1, request: send });
      return { translation: bound?.restore ? bound.restore(item.translation) : item.translation, bridge: joined, loose: !!item.loose, review: item.review };
    } catch (error) {
      if (!error?.incomplete || signal.aborted) throw error;
    }
    // Every answer failed a check, mostly a formula the model rewrote. The reader asked for this passage,
    // so take a translation with the formulas written out instead of leaving it in the original.
    const alone = joined?.ownedText && !unit.tokens?.length ? { ...unit, bridge: null, modelText: joined.ownedText } : { ...unit, bridge: null };
    let why = "";
    const free = await PLAN.translateFreely({ ...alone, translation: "", loose: false, retainedOriginal: false }, { language, signal, request: send, any: true, heard: (found) => { why = found.refused; } });
    if (!free) throw new Error(tr(`${DeepRead.ParallelInline.reasonText(why)}。请再试一次或换一个模型。`, `${DeepRead.ParallelInline.reasonText(why)}. Try again or use another model.`));
    return { ...free, bridge: null };
  }

  async function run(reader, { surface, unit, item }) {
    const PLAN = DeepRead.ParallelPage, { page } = surface, { signal } = surface.controller;
    if (signal.aborted || !reader.root || surface.page !== page) return;
    if (!DeepRead.LLM.isConfigured()) throw new Error(DeepRead.t("error.noLLM"));
    if (reader.settingsChanged(page)) return;
    await reader.beginJob(page);
    if (signal.aborted || !reader.root || surface.page !== page) return;
    const send = DeepRead.ParallelReader.transport(1, signal);
    const identity = unit && unit.source + JSON.stringify(unit.rect);
    const find = () => page.units.find((u) => (item ? u.added?.id === item.id : u === unit || u.source + JSON.stringify(u.rect) === identity));
    if (item && !find()) {
      page.added = [...(page.added || []), item];
      reader.prepareUnits(page);
    }
    let done = false;
    const undo = () => {
      if (!item || done) return;
      page.added = page.added.filter((other) => other.id !== item.id);
      reader.prepareUnits(page);
    };
    const current = find();
    if (!current) { undo(); throw new Error(tr("这一处没有可以单独翻译的文字。", "There is no text here that can be translated by itself.")); }
    const clear = badge(reader, page, current.rect);
    try {
      const answer = await request(reader, page, shown(current), signal, send);
      if (signal.aborted) return;
      // The page may have been laid out again meanwhile.
      const now = find();
      if (!now) return;
      Object.assign(now, { termBase: undefined, codeVerbatim: false, retainedOriginal: false, loose: false, review: undefined }, answer, { by: send.config.model });
      const saved = await DeepRead.Store.mergeComparisonTranslations(reader.session.key, page.fingerprint, reader.slotOf(page), PLAN.records([now]), page.saved);
      if (!saved) throw new Error(tr("这一页刚在别处重新翻译过，请重新打开对照。", "This page was just translated again elsewhere. Reopen the comparison."));
      page.saved = saved;
      done = true;
      reader.session.hasComparisonCache = true;
      await reader.markPage(page);
      if (signal.aborted || !reader.root) return;
      await reader.ensureSurfaceRaster(surface);
      reader.native?.refresh(page);
      if (reader.page === page && !reader.book && !reader.exportJob) reader.updateStatus();
    } finally {
      clear();
      undo();
    }
  }

  /** Several passages can be asked for one after the other; they are translated in turn. */
  function translate(reader, wanted) {
    const queue = reader.passageQueue || Promise.resolve();
    const count = (by) => {
      reader.passages = (reader.passages || 0) + by;
      if (reader.root) reader.refreshExport();
    };
    count(1);
    const job = queue.then(() => run(reader, wanted)).catch((error) => {
      if (error?.name === "AbortError" || wanted.surface.controller.signal.aborted || !reader.root) return;
      DeepRead.log("Passage not translated", error?.stack || String(error));
      reader.setStatus(tr("这一段没有译成：", "Passage not translated: ") + DeepRead.util.formatError(error), "error");
    }).finally(() => {
      count(-1);
      if (reader.root) void reader.fillEditions();
    });
    reader.passageQueue = job;
    return job;
  }

  function onMenu({ reader: zoteroReader, append }) {
    const reader = DeepRead.Session.forReader(zoteroReader)?.comparison, native = reader?.native;
    if (!native?.ready || Date.now() - (native.menuTarget?.at || 0) > 2000) return;
    const wanted = target(native);
    if (!wanted) return;
    const unit = wanted.unit && shown(wanted.unit), page = wanted.surface.page;
    const again = unit?.translation && unit.bridge?.kind !== "absorbed" && !unit.retainedOriginal;
    append({
      label: again ? tr("重新翻译这一段", "Translate this passage again") : tr("翻译这一段", "Translate this passage"),
      persistent: true, // Zotero leaves out disabled entries otherwise
      disabled: !!(reader.book || reader.exportJob || page.busy),
      onCommand: () => { translate(reader, wanted); }
    });
  }

  DeepRead.PassageMenu = {
    register(pluginID) {
      Zotero.Reader.registerEventListener("createViewContextMenu", (event) => {
        try { onMenu(event); } catch (error) { DeepRead.log("Passage menu failed", error?.stack || String(error)); }
      }, pluginID);
    },
    target, translate, missedText
  };
})();
