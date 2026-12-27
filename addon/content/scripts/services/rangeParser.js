/* Parse selected pages in original page coordinates. AGPL-3.0-or-later */
(function () {
  const tr = (zh, en) => DeepRead.bilingual(zh, en);
  function layoutKey(cfg = DeepRead.prefs.parserConfig()) {
    return cfg.provider === "paddleocr" ? "paddleocr:" + encodeURIComponent(cfg.paddleModel) : cfg.provider;
  }
  const prefix = (provider) => "range-parse:" + provider + ":";
  const save = (key, fingerprint, provider, index, page) =>
    DeepRead.Store.saveComparisonData(key, fingerprint, prefix(provider) + index, page);
  async function load(key, fingerprint, provider) {
    if (!fingerprint) return new Map();
    const start = prefix(provider);
    // Only this file's own pages. Layouts of other copies are checked page by page in DeepRead.Papers.
    const primary = DeepRead.Store._primaryFingerprint?.(fingerprint) || "";
    const rows = await DeepRead.Store.db.queryAsync(
      `SELECT slot, payload FROM comparison_cache WHERE ((attachment_key=? AND (fingerprint=? OR fingerprint LIKE ?)) OR (fingerprint=? AND ?)) AND slot LIKE ? ORDER BY CASE WHEN attachment_key=? THEN 0 ELSE 1 END, CASE WHEN fingerprint=? THEN 0 ELSE 1 END, updated_at DESC`,
      [key, fingerprint, (primary || fingerprint) + "/%", fingerprint,
        DeepRead.prefs?.get?.("cache.shareByFingerprint") !== false ? 1 : 0, start + "%", key, fingerprint]
    );
    const pages = new Map();
    for (const row of rows || []) {
      if (!row.slot.startsWith(start)) continue;
      const index = Number(row.slot.slice(start.length));
      if (pages.has(index)) continue;
      const page = DeepRead.Store._parseJSON
        ? DeepRead.Store._parseJSON(row.payload, row.slot)
        : (() => { try { return JSON.parse(row.payload); } catch { return null; } })();
      if (!page) continue;
      if (provider.startsWith("paddleocr:") && page?.fallback) continue;
      if (!Number.isInteger(index) || !Array.isArray(page?.items)) continue;
      pages.set(index, provider.startsWith("paddleocr:") && DeepRead.PaddleOCR ? { ...page, items: DeepRead.PaddleOCR.reread(page.items) } : page);
    }
    return pages;
  }

  // A scan can have no text-layer fallback. Keep the batch separately in
  // that case, so the next request for these pages can still resume it.
  async function parse(reader, page, options) {
    if (DeepRead.prefs.parserConfig().provider !== "mineru") return DeepRead.Parser.parsePDF(options);
    const { key } = reader.session,
      { fingerprint } = page;
    const first = options.pdfApp.firstPhysicalPage || 0,
      count = options.pdfApp.pdfDocument.numPages;
    const slot = "mineru-download:" + first + ":" + count;
    const pending = await DeepRead.Store.comparisonData(key, fingerprint, slot);
    try {
      const result = await DeepRead.Parser.parsePDF({
        ...options,
        resumeDownload: options.resumeDownload || pending
      });
      if (pending) await DeepRead.Store.saveComparisonData(key, fingerprint, slot, null);
      return result;
    } catch (error) {
      if (error.downloadJob && !options.signal.aborted)
        await DeepRead.Store.saveComparisonData(key, fingerprint, slot, error.downloadJob);
      throw error;
    }
  }

  /**
   * Parses the pages that `cache` lacks and saves them. `again`: pages that have a layout are parsed anew. They
   * are only put into `cache`: the caller saves them once all of them are there, and never the text layer instead.
   */
  async function fill(reader, page, indices, cache, signal, force = false, again = false) {
    const session = reader.session,
      cfg = DeepRead.prefs.parserConfig();
    const missing = indices.filter((i) => force || !cache.has(i));
    if (!missing.length) return;
    const adapter = session.pdfAdapter().pdfDocument;
    const source = await session.item.getFilePathAsync();
    let slice;
    try {
      slice = await DeepRead.ParallelPDF.sourceSlices(reader, source);
    } catch {
      /* Password-protected PDFs may still have an accessible reader text layer. */
    }
    for (const run of DeepRead.PageRange.runs(missing)) {
      if (signal.aborted) return;
      const id = session.key + "-range-" + crypto.randomUUID(),
        file = PathUtils.join(PathUtils.tempDir, id + ".pdf");
      const scratch = PathUtils.join(DeepRead.Store.resultRoot(), id);
      const local = {
        firstPhysicalPage: run[0],
        pdfDocument: {
          numPages: run.length,
          getPage: (n) => adapter.getPage(run[n - 1] + 1),
          getPageData: async ({ pageIndex }) => {
            const data = await adapter.getPageData({ pageIndex: run[pageIndex] });
            return { ...data, chars: (data.chars || []).map((c) => ({ ...c, pageIndex })) };
          }
        }
      };
      let parsed;
      try {
        reader.status.textContent =
          tr("正在解析所选页 ", "Parsing selected pages ") + DeepRead.PageRange.format(run);
        const resumeDownload = force && (cache.get(run[0])?.downloadJob || reader.parsed?.downloadJob);
        if (slice || resumeDownload) {
          if (slice) await IOUtils.write(file, await slice(run));
          if (signal.aborted) return;
          parsed = await parse(reader, page, {
            filePath: file,
            attachmentKey: id,
            pdfApp: local,
            signal,
            resumeDownload,
            onStatus: (e) => {
              if (!signal.aborted) reader.status.textContent = e.message;
            }
          });
        } else {
          if (cfg.provider === "paddleocr") throw new Error(tr(
            "无法提取选定页面，未上传 PDF。请检查文件权限或选择内置解析。",
            "Could not extract selected pages. No PDF uploaded. Check permissions or select built-in parsing."));
          parsed = again ? { fallback: true } : { ...(await DeepRead.TextLayerParser.parse({ pdfApp: local, signal })), fallback: true };
          if (!again && !parsed.contentList.length)
            throw new Error(
              tr(
                "无法从所选页面读取文字或提取可供解析的 PDF。",
                "Cannot read the selected text layer or extract these pages for parsing."
              )
            );
        }
        if (signal.aborted) return;
        if (again && parsed.fallback) throw new Error(tr("解析服务没有返回结果，仍使用原来的版面。", "The parsing service returned nothing. The saved layout is still used."));
        const origin = parsed.origin;
        const physical =
          origin?.count && origin.first >= 0 && origin.first + origin.count <= reader.count
            ? Array.from({ length: origin.count }, (_, i) => origin.first + i)
            : run;
        const items = DeepRead.PageRange.remap(parsed.contentList, physical), rest = DeepRead.PageRange.remap(parsed.rest || [], physical);
        for (const index of run) {
          if (signal.aborted) return;
          const result = {
            items: DeepRead.ParallelVisual.pageItems(items, index),
            ...(rest.length ? { rest: rest.filter((item) => item.page_idx === index) } : {}),
            fallback: !!parsed.fallback,
            downloadJob: parsed.downloadJob
          };
          if (!again) await save(session.key, page.fingerprint, layoutKey(cfg), index, result);
          cache.set(index, result);
        }
        session.hasComparisonCache = !!page.fingerprint;
      } finally {
        await IOUtils.remove(file, { ignoreAbsent: true });
        await IOUtils.remove(scratch, { recursive: true, ignoreAbsent: true });
      }
    }
  }
  DeepRead.RangeParser = { layoutKey, load, save, fill, parse };
})();
