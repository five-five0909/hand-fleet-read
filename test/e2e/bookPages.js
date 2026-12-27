/* Book pages at a Windows display scaling of 125%: a contents page without dots, formulas the model
 * writes out as TeX, and an overlay that has to cover the PDF's ink to the last pixel. */
E2E.run = async function () {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  async function wait(fn, label) {
    for (let i = 0; i < 400; i++) {
      if (fn()) return;
      await sleep(30);
    }
    throw Error(label);
  }
  function check(name, ok, detail) {
    E2E.result.steps.push({ name, ok: !!ok, ...(detail === undefined ? {} : { detail }) });
    if (!ok) throw Error(name);
  }
  await wait(() => Zotero.DeepRead?.prefPaneID, "plugin");
  const D = Zotero.DeepRead, win = Zotero.getMainWindow();
  Services.prefs.setStringPref("layout.css.devPixelsPerPx", "1.25");
  D.prefs.set("parser.provider", "builtin");
  D.prefs.set("translation.promptPreset", "academic");
  const pdf = await D.ParallelPDF.create(), roman = await pdf.embedFont("Times-Roman"), italic = await pdf.embedFont("Times-Italic");
  const sheet = () => { const page = pdf.addPage(); page.setSize(499.2, 709.2); return page; };
  const contents = [["Preface", "ix"], ["1 Introduction", "3"], ["1.1 The Purpose of Evaluation", "5"], ["1.2 Goals of This Book", "11"],
    ["2 Statistics Overview", "27"], ["2.1 Random Variables", "28"], ["2.2 Distributions", "31"], ["2.3 Confidence Intervals", "36"], ["References", "390"], ["Index", "401"]];
  const toc = sheet();
  toc.drawText("Contents", { x: 215, y: 620, size: 14, font: roman });
  contents.forEach(([title, number], i) => {
    const y = 590 - i * 15;
    toc.drawText(title, { x: /^\d\.\d/.test(title) ? 72 : 60, y, size: 10, font: roman });
    toc.drawText(number, { x: 440 - roman.widthOfTextAtSize(number, 10), y, size: 10, font: roman });
  });
  const body = sheet();
  // Set to the right and bottom margins, where a rounding error of the page box shows most.
  const lines = [
    [["A probability distribution, denoted "], ["P", 1], ["("], ["x", 1], [") when "], ["x", 1], [" is discrete, gives every possible value"]],
    [["of the variable its probability. The training algorithm uses all "], ["k", 1], [" subsets of the data in"]],
    [["turn, and the results of the separate runs are averaged into "], ["one estimate", 1], [" of the error."]]
  ];
  for (let block = 0; block < 6; block++) lines.forEach((line, i) => {
    let x = 60;
    for (const [text, slanted] of line) {
      const font = slanted ? italic : roman;
      body.drawText(text, { x, y: 640 - block * 110 - i * 13, size: 11, font });
      x += font.widthOfTextAtSize(text, 11);
    }
  });
  const path = PathUtils.join(E2E.env("DEEPREAD_E2E_SHOTS"), "book-pages.pdf");
  await IOUtils.write(path, Uint8Array.from(await pdf.save()));
  const item = await Zotero.Attachments.importFromFile({ file: Zotero.File.pathToFile(path), libraryID: Zotero.Libraries.userLibraryID });
  const reader = await Zotero.Reader.open(item.id);
  await reader._initPromise;
  const s = D.Session.forReader(reader);
  await s.init();
  const original = D.LLM.complete;
  let calls = 0;
  D.LLM.complete = async (args) => {
    calls++;
    const text = args.messages.map((m) => m.content).join("\n");
    const ids = new Map([...text.matchAll(/\{"id":"([^"]+)","kind":[^\n]*?"source_text":"((?:[^"\\]|\\.)*)"[^\n]*?(?=,\{"id":"\d|\]\s*(?:\n|$))/gu)]
      .map((m) => [m[1], { source: JSON.parse('"' + m[2] + '"'), row: m[0] }]));
    // Like a model that follows "write mathematics as $...$" and "no Markdown" to the letter.
    return { content: JSON.stringify({ translations: [...ids].map(([id, { source, row }]) => {
      const shown = new Map([...row.matchAll(/"id":"(⟦D+\d+⟧)","source":"[^"]*","meaning":"([^"]*)"/gu)].map((m) => [m[1], m[2]]));
      const han = "概率分布给出变量每个可能取值的概率并在训练中轮流使用全部数据子集".repeat(20).slice(0, Math.max(4, Math.round(source.length / 2.6)));
      const tokens = [...shown.values()].map((label) => "$" + label + "$").join("、");
      return { id, translation: han + (tokens ? "，其中 " + tokens + " 与 $n$ 如上所述" : "") + (source.length > 60 ? "。" : "") };
    }) }) };
  };
  try {
    s.overlay.readerDoc.querySelector(".dr-parallel-button").click();
    await wait(() => s.comparison?.page?.units && s.comparison.native?.ready, "comparison opens");
    const c = s.comparison, n = c.native, right = n.right.pdfViewer;
    await D.Store.saveComparisonData(s.key, c.page.fingerprint, "terms:v1:zh", []);
    check("each contents entry is a line of its own", c.page.units.length === contents.length + 1 &&
      c.page.units.slice(1).every((u) => u.placed && u.layoutPart === "contents"), c.page.units.map((u) => u.source));
    const result = await c.translateBook();
    check("formulas written as TeX do not leave a passage untranslated", result !== false &&
      c.page.units.every((u) => u.translation));
    n.left.pdfViewer.currentPageNumber = 2;
    await wait(() => c.pageIndex === 1 && c.page.units.length && n.pages.get(1)?.page?.units, "second page");
    check("whole answers are used, with the printed formulas put back", c.page.units.every((u) =>
      /其中 (?:\*?⟦D\d⟧\*?、){2}/u.test(u.translation || "")), c.page.units.map((u) => u.translation?.slice(0, 60)));
    let rounded = 0;
    for (const scale of [0.83, 1.07, 1.31]) {
      n.left.pdfViewer.currentScale = scale;
      await wait(() => Math.abs(right.currentScale - n.left.pdfViewer.currentScale) < 0.001, "zoom " + scale);
      await sleep(900);
      const view = right.getPageView(1), stage = n.pages.get(1).target.stage;
      const scaled = Number(/scale\(([\d.]+)\)/.exec(stage.style.transform)[1]) * n.pages.get(1).page.width;
      rounded = Math.max(rounded, view.viewport.width - view.div.clientWidth);
      check("overlay follows the ink at zoom " + scale, Math.abs(scaled - view.viewport.width) < 0.1,
        { overlay: scaled, ink: view.viewport.width, box: view.div.clientWidth });
    }
    // Zotero 7's PDF.js rounds to the nearest pixel and stays below one.
    check("the page box was rounded, as on Windows at 125%",
      rounded > (Number.parseInt(Zotero.version, 10) >= 10 ? 0.5 : 0), rounded);
    E2E.result.ok = true;
  } finally {
    D.LLM.complete = original;
    Services.prefs.clearUserPref("layout.css.devPixelsPerPx");
    try {
      const bitmap = await win.browsingContext.currentWindowGlobal.drawSnapshot(null, 2, "white");
      const canvas = win.document.createElementNS("http://www.w3.org/1999/xhtml", "canvas");
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      canvas.getContext("2d").drawImage(bitmap, 0, 0);
      await IOUtils.write(PathUtils.join(E2E.env("DEEPREAD_E2E_SHOTS"), "book-pages.png"),
        Uint8Array.from(win.atob(canvas.toDataURL("image/png").split(",")[1]), (ch) => ch.charCodeAt(0)));
    } catch {}
  }
};
