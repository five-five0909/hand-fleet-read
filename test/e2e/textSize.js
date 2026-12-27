/* The size of the translated text: relative to what is printed, changed from the toolbar, never clipped, same in the exported PDF. */
E2E.run = async function () {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const wait = async (fn, label, seconds = 20) => {
    for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(40)) if (await fn()) return;
    throw Error("timeout: " + label);
  };
  const check = (name, ok, detail) => {
    E2E.result.steps.push({ name, ok: !!ok, ...(detail === undefined ? {} : { detail }) });
    if (!ok) throw Error(name);
  };
  await wait(() => Zotero.DeepRead?.prefPaneID, "plugin");
  const D = Zotero.DeepRead, win = Zotero.getMainWindow(), shots = E2E.env("DEEPREAD_E2E_SHOTS");
  const snapshot = async (name) => {
    const bitmap = await win.browsingContext.currentWindowGlobal.drawSnapshot(null, 1.5, "white").catch(() => null);
    if (!bitmap) return;
    const canvas = win.document.createElementNS("http://www.w3.org/1999/xhtml", "canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    canvas.getContext("2d").drawImage(bitmap, 0, 0);
    await IOUtils.write(PathUtils.join(shots, name + ".png"), Uint8Array.from(win.atob(canvas.toDataURL("image/png").split(",")[1]), (ch) => ch.charCodeAt(0)));
  };
  D.bilingual = (zh) => zh;
  D.prefs.set("parser.provider", "paddleocr");
  D.prefs.set("reading.textScale", 100);
  const pdf = await D.ParallelPDF.create(), roman = await pdf.embedFont("Times-Roman"), page = pdf.addPage();
  page.setSize(500, 760);
  const prose = (name, n) => name + " " + Array.from({ length: n }, () => "the evaluation of a learning system matters to everyone who relies on it in daily work").join(" and ") + ".";
  // name, printed size, top, width in characters, text
  const parts = [
    ["Abstract", 12, 60, 66, prose("Abstract", 5)],
    ["Date", 9, 190, 90, "Published on the first day of July in this year."],
    ...[230, 330, 430, 530, 630].map((top, i) => ["Body" + i, 9, top, 90, prose("Body" + i, 6)])
  ];
  const boxes = parts.map(([, size, top, chars, text]) => {
    const lines = [""];
    for (const word of text.split(" ")) {
      if ((lines.at(-1) + " " + word).length > chars) lines.push("");
      lines[lines.length - 1] = (lines.at(-1) + " " + word).trim();
    }
    lines.forEach((line, n) => page.drawText(line, { x: 60, y: 760 - top - size - n * size * 1.2, size, font: roman }));
    return [120, top / .76, 900, (top + lines.length * size * 1.2 + 2) / .76];
  });
  // A rule right below the one-line date: a second line would cross it.
  page.drawRectangle({ x: 60, y: 760 - 204, width: 380, height: 1 });
  const path = PathUtils.join(shots, "text-size.pdf");
  await IOUtils.write(path, Uint8Array.from(await pdf.save()));
  const raw = (value) => Components.utils.waiveXrays(value);
  const openPDF = async (file) => {
    const item = await Zotero.Attachments.importFromFile({ file: Zotero.File.pathToFile(file), libraryID: Zotero.Libraries.userLibraryID });
    const zotero = await Zotero.Reader.open(item.id);
    await zotero._initPromise;
    const session = D.Session.forReader(zotero);
    await session.init();
    await raw(zotero._internalReader)._primaryView.initializedPromise;
    return { zotero, session };
  };
  const original = D.LLM.complete;
  let requests = 0;
  const sentence = "评估一个学习系统对每个在日常工作中依赖它的人来说都很重要，";
  D.LLM.complete = async (options) => {
    requests++;
    const text = options.messages[0].content, rows = JSON.parse(text.slice(text.indexOf("\n") + 1));
    return { content: JSON.stringify({ translations: rows.map((r) => ({ id: r.id, translation:
      r.source_text.startsWith("Published") ? "发表于今年七月的第一天，这一行在默认字号下刚好放得下，不应折行。" :
        r.source_text.split(" ")[0] + sentence.repeat(r.source_text.startsWith("Body3") ? 11 : 6) + "全文完。" })) }) };
  };
  try {
    const { zotero, session } = await openPDF(path);
    const fingerprint = Array.from(raw(raw(zotero._internalReader)._primaryView._iframeWindow).PDFViewerApplication.pdfDocument.fingerprints).join("/");
    await D.Store.saveComparisonData(session.key, fingerprint, "parse:" + D.RangeParser.layoutKey(), { version: 3, fallback: false,
      items: parts.map(([, , , , text], i) => ({ type: "text", page_idx: 0, bbox: boxes[i], text })) });
    const reader = session.comparison ||= new D.ParallelReader(session);
    await reader.open(zotero._iframeWindow.document.querySelector(".dr-parallel-button"));
    await wait(() => reader.page?.units?.length, "page");
    const sizes = () => Object.fromEntries([...reader.target.stage.querySelectorAll(".dr-parallel-text[data-source-unit]")].map((b) => {
      const unit = reader.page.units[Number(b.dataset.sourceUnit)];
      const k = Math.hypot(reader.page.transform[0], reader.page.transform[1]);
      return [unit.source.split(" ")[0], { size: parseFloat(b.style.fontSize) / k, lines: b.querySelectorAll(".dr-parallel-line-ink").length, over: !!b.dataset.overflow,
        end: b.dataset.overflow ? 0 : b.getBoundingClientRect().bottom, top: b.getBoundingClientRect().top }];
    }));
    const bar = reader.root, control = (name) => bar.querySelector(".dr-size-" + name);
    check("the size buttons wait for the page's text", control("reset").textContent === "100%");
    await reader.translatePage();
    await wait(() => reader.page.units.every((u) => u.translation) && Object.keys(sizes()).length === parts.length, "translation");
    const asked = requests, plain = sizes();
    E2E.result.plain = plain;
    await snapshot("size-100");
    check("ordinary prose is a little larger than the print", plain.Body0.size >= 9.25 && plain.Body0.size <= 9.75, plain.Body0.size);
    check("an abstract printed larger stays larger", plain.Abstract.size / plain.Body0.size > 1.25, plain.Abstract.size);
    check("a printed line stays one line", plain.Published.lines === 1, plain.Published);
    check("a passage short of room is smaller, not cut", !plain.Body3.over && plain.Body3.size >= 8.5, plain.Body3);
    check("smaller and larger are offered, the default is not", !control("down").disabled && !control("up").disabled && control("reset").disabled);

    const click = async (name, times = 1) => {
      const before = reader._sizeTurn || 0;
      for (let i = 0; i < times; i++) control(name).click();
      await wait(() => reader._sizeTurn >= before + times && /译文字号/.test(reader.status.textContent), "size " + name);
      await sleep(400);
    };
    await click("up", 2);
    const large = sizes();
    E2E.result.large = large;
    await snapshot("size-120");
    check("two quick clicks give 120%", control("reset").textContent === "120%" && D.prefs.get("reading.textScale") === 120);
    check("text with room grows", large.Body0.size > plain.Body0.size * 1.1, [plain.Abstract.size, large.Abstract.size, plain.Body0.size, large.Body0.size]);
    check("nothing gets smaller or cut", Object.keys(large).every((k) => large[k].size >= plain[k].size - .3 && !large[k].over), large);
    const order = Object.values(large).sort((a, b) => a.top - b.top);
    check("passages don't run into each other", order.every((b, i) => !i || b.top >= order[i - 1].end - .1), order.map((b) => [Math.round(b.top), Math.round(b.end)]));
    check("the printed line is still one line", large.Published.lines === 1);
    check("the status names the size", reader.status.textContent.startsWith("译文字号 120%"), reader.status.textContent);

    const out = PathUtils.join(shots, "text-size-export.pdf");
    await reader.savePDF("page", out);
    const printed = await openPDF(out);
    const data = await printed.session.pdfAdapter().pdfDocument.getPageData({ pageIndex: 0 });
    const view = await printed.session.pdfAdapter().pdfDocument.getPage(1);
    const count = new Map();
    for (const c of raw(data).chars) if (/\p{Script=Han}/u.test(c.u || c.c)) {
      const size = Math.round(c.fontSize * Math.hypot(...view.getViewport({ scale: 1 }).transform.slice(0, 2)) * 4) / 4;
      count.set(size, (count.get(size) || 0) + 1);
    }
    E2E.result.pdf = [...count];
    check("the exported PDF has the same sizes", [large.Abstract.size, large.Body0.size].every((n) => [...count.keys()].some((s) => Math.abs(s - n) < .3)), [...count]);
    printed.zotero.close?.();
    win.Zotero_Tabs.select(zotero.tabID);

    await click("up");
    check("130% is the largest", control("up").disabled && control("reset").textContent === "130%");
    reader.close();
    await reader.open(zotero._iframeWindow.document.querySelector(".dr-parallel-button"));
    await wait(() => reader.page?.units?.every((u) => u.translation) && Object.keys(sizes()).length === parts.length, "reopened");
    check("the size is remembered", reader.root.querySelector(".dr-size-reset").textContent === "130%" && sizes().Body0.size >= large.Body0.size - .3);
    reader.root.querySelector(".dr-size-reset").click();
    await wait(() => Math.abs(sizes().Body0.size - plain.Body0.size) < .05, "default");
    check("a click on the percentage brings the default back", D.prefs.get("reading.textScale") === 100);
    D.prefs.set("reading.textScale", 80);
    await wait(() => sizes().Body0.size < plain.Body0.size * .85, "changed from outside");
    check("80% is the smallest", reader.root.querySelector(".dr-size-down").disabled);
    check("no size asked the model for anything", requests === asked, [asked, requests]);
    E2E.result.ok = true;
  } finally {
    D.LLM.complete = original;
    if (E2E.result.steps.some((s) => !s.ok) || !E2E.result.ok) await snapshot("size-failed").catch(() => {});
  }
};
