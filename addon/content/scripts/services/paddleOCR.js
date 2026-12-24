/* AI Studio PaddleOCR-VL jobs. AGPL-3.0-or-later */
(function () {
  const jobs = "https://paddleocr.aistudio-app.com/api/v2/ocr/jobs";
  const tr = (zh, en) => DeepRead.bilingual(zh, en);
  const types = new Map([
    ["image", "image"], ["chart", "chart"], ["table", "table"],
    ["display_formula", "equation"], ["formula", "equation"], ["equation", "equation"],
    ["header", "header"], ["footer", "footer"], ["footnote", "page_footnote"],
    ["reference", "ref_text"], ["code", "code"]
  ]);

  function decode(jsonl, count) {
    const contentList = [], pages = [];
    for (const line of jsonl.split("\n")) {
      if (!line.trim()) continue;
      let results;
      try { results = JSON.parse(line).result.layoutParsingResults; } catch {}
      if (!Array.isArray(results)) throw new Error("PaddleOCR: invalid JSONL");
      for (const page of results) {
        const { width, height, parsing_res_list: blocks } = page.prunedResult || {};
        const page_idx = pages.length;
        const markdown = page.markdown?.text || "";
        pages.push(markdown);
        if (!(width > 0 && height > 0 && Array.isArray(blocks))) {
          throw new Error(tr("PaddleOCR 未返回版面坐标", "PaddleOCR returned no layout coordinates"));
        }
        for (const { block_label: label, block_content, block_bbox: box } of blocks) {
          if (["number", "header_image", "footer_image", "seal", "formula_number"].includes(label)) continue;
          if (!Array.isArray(box) || box.length !== 4 || !box.every(Number.isFinite)) continue;
          // The reader expects top-left page coordinates in thousandths, not raster pixels.
          const bbox = box.map((x, i) => Math.max(0, Math.min(1000, x * 1000 / (i % 2 ? height : width))));
          if (bbox[0] >= bbox[2] || bbox[1] >= bbox[3]) continue;
          const type = types.get(label) || "text";
          const item = { type, page_idx, bbox };
          const text = String(block_content || "").trim();
          if (type === "table") item.table_body = text;
          else if (type === "code") item.code_body = text;
          else if (type !== "image" && type !== "chart") {
            if (!text) continue;
            item.text = text;
            if (label === "doc_title") item.text_level = 1;
            if (label === "paragraph_title") item.text_level = 2;
          }
          contentList.push(item);
        }
      }
    }
    if (!pages.length || (count && pages.length !== count)) throw new Error(tr(
      "PaddleOCR 返回页数不匹配，已停止以避免错页", "PaddleOCR page count mismatch"));
    return { contentList, markdown: pages.join("\n\n") };
  }

  async function parse({ cfg, filePath, bytes, status, signal, pageCount }) {
    const parser = DeepRead.Parser;
    const deadline = parser._deadline(signal);
    const options = { signal: deadline.signal, credentials: "omit", redirect: "error" };
    async function request(path, body) {
      const response = await fetch(jobs + path, {
        ...options, method: body ? "POST" : "GET", body,
        headers: { Authorization: "bearer " + cfg.paddleToken }
      });
      if (!response.ok) throw new Error("PaddleOCR HTTP " + response.status);
      const json = await response.json();
      if (!json.data || Number(json.code || 0) !== 0) throw new Error("PaddleOCR: " + (json.msg || json.code || "invalid response"));
      return json.data;
    }
    try {
      parser._throwIfAborted(signal);
      status("upload", tr("正在上传 PDF 至 PaddleOCR…", "Uploading PDF to PaddleOCR…"));
      const form = new FormData();
      form.append("model", cfg.paddleModel);
      form.append("optionalPayload", JSON.stringify({ useDocOrientationClassify: false, useDocUnwarping: false, useChartRecognition: false }));
      form.append("file", new Blob([bytes || await IOUtils.read(filePath)], { type: "application/pdf" }), "document.pdf");
      const { jobId } = await request("", form);
      if (!jobId) throw new Error("PaddleOCR: missing jobId");
      // A single page is often ready within seconds: look early, then settle at 5 s.
      const waits = [1500, 2000, 3000];
      for (;;) {
        const job = await request("/" + encodeURIComponent(jobId));
        if (job.state === "done") {
          const url = new URL(job.resultUrl?.jsonUrl);
          if (url.protocol !== "https:") throw new Error("PaddleOCR: invalid result URL");
          status("extract", tr("正在读取 PaddleOCR 版面…", "Reading PaddleOCR layout…"));
          // The signed object store URL must never receive the AI Studio token.
          const response = await fetch(url.href, options);
          if (!response.ok) throw new Error("PaddleOCR JSONL HTTP " + response.status);
          return decode(await response.text(), pageCount || job.extractProgress?.totalPages);
        }
        if (job.state === "failed") throw new Error("PaddleOCR: " + (job.errorMsg || "failed"));
        if (!["pending", "running"].includes(job.state)) throw new Error("PaddleOCR: unexpected job state");
        const progress = job.extractProgress;
        status(job.state, job.state === "pending" ? tr("PaddleOCR 排队中…", "PaddleOCR queued…") :
          tr("PaddleOCR 识别中 ", "PaddleOCR processing ") + (progress?.totalPages ? `${progress.extractedPages || 0}/${progress.totalPages}` : "…"));
        await parser._sleep(waits.shift() || 5000, deadline.signal);
      }
    } catch (error) {
      if (signal?.aborted) throw parser._abortError();
      if (deadline.timedOut) throw new Error(tr("PaddleOCR 识别超时", "PaddleOCR timed out"));
      throw new Error(String(error.message).replaceAll(cfg.paddleToken, "[redacted]").replace(/https?:\/\/\S+/g, "[URL]"));
    } finally {
      deadline.clear();
    }
  }

  async function testConnection(cfg) {
    if (!cfg.paddleToken) return { ok: false, message: tr("请填写 AI Studio Token", "Enter an AI Studio token") };
    const pdf = await DeepRead.ParallelPDF.create();
    pdf.addPage([360, 200]).drawText("hand-fleet-read OCR test 2026", { x: 30, y: 112, size: 20 });
    const result = await parse({ cfg, bytes: await pdf.save(), pageCount: 1, status() {} });
    const ok = result.contentList.some(item => item.text?.includes("2026"));
    return { ok, message: ok ? cfg.paddleModel + " OK" : tr("未识别出测试文字", "Test text not recognized") };
  }
  DeepRead.PaddleOCR = { parse, testConnection };
})();
