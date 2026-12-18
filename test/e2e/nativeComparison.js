/* Exercise real scrolling, zoom, inline math and split ownership in Zotero. */
E2E.run = async function () {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  async function wait(fn, label) {
    for (let i = 0; i < 300; i++) {
      if (fn()) return;
      await sleep(30);
    }
    throw Error(label);
  }
  function check(name, ok) {
    E2E.result.steps.push({ name, ok: !!ok });
    if (!ok) throw Error(name);
  }
  await wait(() => Zotero.DeepRead?.prefPaneID, "plugin");
  const D = Zotero.DeepRead;
  D.prefs.set("parser.provider", "builtin");
  D.prefs.set("llm.concurrency", 6);
  // PDF.js rejects a paint after a jump removes the page from the viewport.
  const abortedSurface = { controller: new (Zotero.getMainWindow().AbortController)(), index: 0 };
  let rejectPaint;
  const disposedSource = new D.NativeParallelView({
    makeSurface: () => abortedSurface,
    compose: () =>
      new Promise((_, reject) => {
        rejectPaint = reject;
      })
  });
  disposedSource.right = { pdfViewer: { pagesRotation: 0, getPageView: () => null } };
  const cancelled = disposedSource.ensure(0);
  abortedSurface.controller.abort();
  rejectPaint({ name: "RenderingCancelledException" });
  check("discarding a virtual PDF page does not reject the comparison opening", (await cancelled) === null);
  check("cancelled surface is removed so the page can be retried", !disposedSource.pages.has(0));
  const pdf = await D.ParallelPDF.create(),
    italic = await pdf.embedFont("Times-Italic"),
    roman = await pdf.embedFont("Times-Roman");
  const path = PathUtils.join(E2E.env("DEEPREAD_E2E_SHOTS"), "scroll-fixture.pdf");
  for (let i = 0; i < 13; i++) {
    const page = pdf.addPage();
    page.setSize(480, 640);
    page.drawText("Section " + (i + 1), { x: 52, y: 565, size: 14, font: roman });
    page.drawText("The value is", { x: 52, y: 532, size: 11, font: roman });
    page.drawText("p", { x: 104, y: 532, size: 11, font: italic });
    page.drawText("k", { x: 110, y: 530, size: 8, font: italic });
    page.drawText(" in this experiment.", { x: 115, y: 532, size: 11, font: roman });
  }
  const bytes = await pdf.save();
  await IOUtils.write(path, Uint8Array.from(bytes));
  const a = await Zotero.Attachments.importFromFile({
    file: Zotero.File.pathToFile(path),
    libraryID: Zotero.Libraries.userLibraryID
  });
  const reader = await Zotero.Reader.open(a.id);
  await reader._initPromise;
  const s = D.Session.forReader(reader);
  await s.init();
  const internal = reader._internalReader.wrappedJSObject || reader._internalReader;
  const doc = s.overlay.readerDoc,
    button = doc.querySelector(".dr-parallel-button");
  const original = D.LLM.complete;
  let calls = 0,
    inFlight = 0,
    peak = 0,
    resume;
  let gate = new Promise((resolve) => {
    resume = resolve;
  });
  D.LLM.complete = async (args) => {
    const rows = JSON.parse(args.messages[0].content.split("\n").slice(1).join("\n"));
    calls++;
    peak = Math.max(peak, ++inFlight);
    await gate;
    inFlight--;
    return {
      content: JSON.stringify({
        translations: rows.map((row) => ({
          id: row.id,
          translation: "本次实验" + (row.source_text.match(/⟦D+\d+⟧/gu) || []).join(" ") + "。"
        }))
      })
    };
  };
  let c;
  try {
    button.click();
    await wait(() => s.comparison?.page?.units, "native first page");
    c = s.comparison;
    const n = c.native,
      left = n.left.pdfViewer,
      right = n.right.pdfViewer;
    check(
      "opening the native reader incurs no model requests",
      calls === 0 && internal._state.splitType === "vertical"
    );
    await D.Store.saveComparisonData(s.key, c.page.fingerprint, "terms:v1:zh", []);
    c.pageButton.click();
    await wait(() => inFlight > 0, "page translation starts");
    check("page progress counts source units", !c.progress.hidden && c.progress.max === c.page.units.length);
    resume();
    await wait(() => !c.page.busy && c.page.units.every(u => u.translation), "page button finishes");
    const firstCalls = calls;
    c.autoButton.click();
    left.currentPageNumber = 3;
    await wait(() => c.pageIndex === 2 && right.currentPageNumber === 3 && !c.page.busy &&
      c.page.units.length && c.page.units.every(u => u.translation), "follow current page");
    check("auto translates the new visible page", calls > firstCalls && c.progress.hidden);
    const followCalls = calls;
    left.currentPageNumber = 1;
    await wait(() => c.pageIndex === 0, "return to cached first page");
    await sleep(700);
    check("cached page incurs no extra requests", calls === followCalls);
    c.autoButton.click();
    gate = new Promise(resolve => { resume = resolve; });
    const translation = c.translateBook();
    await wait(() => inFlight === 6, "six page requests run together");
    check("document progress counts pages", !c.progress.hidden && c.progress.max === 13);
    check("whole translation can fill the configured request budget across short pages", peak === 6);
    left.currentPageNumber = 5;
    await wait(
      () => right.currentPageNumber === 5 && n.pages.get(4)?.page?.units,
      "scroll during translation"
    );
    check(
      "Zotero navigation stays usable while translation is running",
      !!c.book && right.currentPageNumber === 5
    );
    resume();
    const result = await translation;
    check("document progress clears when finished", c.progress.hidden);
    await wait(
      () => c.pageIndex === 4 && c.target.stage.querySelector(".dr-parallel-text"),
      "new translations arrive in the visible native page"
    );
    await c.showPage(0);
    check("one action translates the whole paper", result && calls > 0);
    const before = calls;
    const scroll = (viewer, amount) => viewer.container.scrollBy(0, amount);
    const same = () => Math.abs(left.container.scrollTop - right.container.scrollTop) < 2;
    scroll(left, 95);
    await wait(() => same() && right.container.scrollTop > 60, "left to right scroll");
    check("both native panes scroll a fraction of a page", left.currentPageNumber === 1 && same());
    const rv = right.container;
    rv.dispatchEvent(new n.rightDoc.defaultView.WheelEvent("wheel", { deltaY: 300, bubbles: true }));
    scroll(right, Math.round(right.getPageView(0).div.clientHeight * 4.8));
    await wait(
      () => same() && c.pageIndex >= 4 && c.native.pages.get(c.pageIndex)?.page?.units,
      "scroll across cached pages"
    );
    const index = c.pageIndex;
    check(
      "scrolling the translation crosses multiple pages without navigation clicks",
      index >= 4 && calls === before
    );
    await wait(() => !!c.target.stage.querySelector("canvas[data-math-crop]"), "formula on later page");
    const atom = c.target.stage.querySelector("[role=math]"),
      bitmap = atom.querySelector("canvas"),
      css = c.surface.doc.defaultView;
    const measured = () => ({
      frame: atom.getBoundingClientRect(),
      bitmap: bitmap.getBoundingClientRect(),
      em:
        parseFloat(css.getComputedStyle(atom).fontSize) * parseFloat(c.target.stage.style.transform.slice(6))
    });
    const metric = measured();
    check(
      "an inline subscript has one graphic with a baseline-sized box",
      metric.frame.height <= metric.em * 1.5 &&
        Math.abs(metric.frame.width - metric.bitmap.width) < 0.1 &&
        atom.getAttribute("aria-label").includes("k") &&
        !atom.textContent.match(/_\{|\^\{/u)
    );
    const fraction = c.surface.doc.querySelector('link[href*="/styles/paper.css"]');
    fraction.disabled = true;
    check(
      "losing the paper stylesheet cannot expose TeX or enlarge the bitmap",
      css.getComputedStyle(atom).display === "inline-block" &&
        Math.abs(measured().bitmap.width - metric.bitmap.width) < 1 &&
        atom.textContent === ""
    );
    fraction.disabled = false;
    right.currentScale = 2.8;
    await wait(
      () =>
        Math.abs(left.currentScale - right.currentScale) < 0.001 &&
        bitmap.width /
          Math.max(1, parseFloat(atom.style.width) * parseFloat(css.getComputedStyle(atom).fontSize)) >
          2.6,
      "sharp zoomed formula"
    );
    const large = measured();
    check(
      "high-resolution glyphs still fit the same em box",
      Math.abs(large.frame.height / large.em - metric.frame.height / metric.em) < 0.035 &&
        Math.abs(large.frame.width - large.bitmap.width) < 0.1 &&
        calls === before
    );
    const dims = c.surface.page;
    const htmlDoc = c.surface.doc,
      frag = htmlDoc.createDocumentFragment();
    const display = D.Markdown.render(htmlDoc, String.raw`$$\begin{aligned}A &= B+C \\ &= D+E\end{aligned}$$`);
    const mathBox = htmlDoc.createElementNS("http://www.w3.org/1999/xhtml", "div");
    mathBox.className = "dr-parallel-text";
    mathBox.style.cssText = "width:320px;height:180px;visibility:hidden";
    c.target.stage.append(mathBox);
    D.ParallelTypeset.draw(mathBox, { size:10, rects:[], language:"zh" }, display, 10);
    const aligned = mathBox.querySelector(".katex-display .katex .mtable");
    check("display math survives PDF line layout", aligned && aligned.getBoundingClientRect().height > 0);
    mathBox.remove();
    frag.append("⟦D0⟧");
    const copied = D.ParallelInk.materialize(
      htmlDoc,
      frag,
      { tokens: [{ kind: "tex", id: "⟦D0⟧", display: "$p_k \\in [0,1]$" }] },
      dims,
      null,
      null
    );
    check(
      "OCR-only math uses native MathML with a true subscript",
      !!copied.querySelector("math msub") &&
        !copied.querySelector("annotation") &&
        !copied.textContent.includes("_")
    );
    await c.showPage(11);
    await wait(() => c.pageIndex === 11 && n.active === 11, "virtualized pages");
    const cachedPage = n.pages.get(11);
    await c.showPage(10);
    await wait(() => n.active === 10 && c.pageIndex === 10, "previous page");
    await c.showPage(11);
    check("returning to a nearby page reuses its translated surface without model calls",
      n.pages.get(11) === cachedPage && c.surface === cachedPage && calls === before);
    check("translated page cache remains bounded", n.pages.size <= 12);
    const nativePage = left.currentPageNumber;
    c.close();
    await wait(() => !internal._state.splitType, "close split");
    check(
      "closing leaves the original PDF at the current page",
      !c.root && Math.abs(left.currentPageNumber - nativePage) <= 1
    );
    internal.toggleHorizontalSplit(true);
    await internal._secondaryView.initializedPromise;
    const previous = internal._secondaryView;
    button.click();
    await wait(() => c.native?.ready && c.page?.units, "reuse existing split");
    c.close();
    check(
      "an existing split is restored without replacing its reader",
      internal._state.splitType === "horizontal" && internal._secondaryView === previous
    );
    button.click();
    await wait(() => c.native?.ready && c.page?.units, "reopen");
    internal.disableSplitView();
    await wait(() => !c.root, "native unsplit");
    check(
      "Zotero can end comparison through its own split menu",
      !doc.querySelector(".dr-native-tools") && !internal._state.splitType
    );
    return { checks: E2E.result.steps.length, calls, peak };
  } finally {
    resume();
    D.LLM.complete = original;
    if (c?.root) c.close(false);
  }
};
