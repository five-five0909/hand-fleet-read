/* Right-click in the parallel view translates one passage: pending, missed by the parser, refused, again, reopened. */
E2E.run = async function () {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const wait = async (fn, label, seconds = 15) => {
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
    let bitmap = null;
    for (let i = 0; i < 5 && !bitmap; i++) {
      bitmap = await win.browsingContext.currentWindowGlobal.drawSnapshot(null, 1.5, "white").catch(() => null);
      if (!bitmap) await sleep(400);
    }
    if (!bitmap) return;
    const canvas = win.document.createElementNS("http://www.w3.org/1999/xhtml", "canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    canvas.getContext("2d").drawImage(bitmap, 0, 0);
    await IOUtils.write(PathUtils.join(shots, name + ".png"), Uint8Array.from(win.atob(canvas.toDataURL("image/png").split(",")[1]), (ch) => ch.charCodeAt(0)));
  };
  D.bilingual = (zh) => zh;
  D.prefs.set("parser.provider", "paddleocr");
  const pdf = await D.ParallelPDF.create(), roman = await pdf.embedFont("Times-Roman");
  const texts = [
    "Alpha The first paragraph explains why the evaluation of a learning system matters to everyone who relies on it in daily work.",
    "Beta The second paragraph was refused when the page was translated, so that it stayed in the original language until now, which is why somebody has to ask for it again by hand.",
    // Too short to be recovered as prose: only the reader can tell that it matters.
    "Gamma list of symbols"
  ];
  const page = pdf.addPage();
  page.setSize(500, 700);
  const boxes = texts.map((text, i) => {
    const words = text.split(" "), top = 620 - i * 150, lines = [""];
    for (const word of words) {
      if ((lines.at(-1) + " " + word).length > 60) lines.push("");
      lines[lines.length - 1] = (lines.at(-1) + " " + word).trim();
    }
    lines.forEach((line, n) => page.drawText(line, { x: 60, y: top - n * 16, size: 12, font: roman }));
    return [120, (700 - top - 12) / 0.7, 900, (700 - top + (lines.length - 1) * 16 + 5) / 0.7];
  });
  const path = PathUtils.join(shots, "passage.pdf");
  await IOUtils.write(path, Uint8Array.from(await pdf.save()));
  const item = await Zotero.Attachments.importFromFile({ file: Zotero.File.pathToFile(path), libraryID: Zotero.Libraries.userLibraryID });
  const raw = (value) => Components.utils.waiveXrays(value);
  let zotero, session, reader;
  const open = async () => {
    zotero = await Zotero.Reader.open(item.id);
    await zotero._initPromise;
    session = D.Session.forReader(zotero);
    await session.init();
    await raw(zotero._internalReader)._primaryView.initializedPromise;
    const fingerprint = Array.from(raw(raw(zotero._internalReader)._primaryView._iframeWindow).PDFViewerApplication.pdfDocument.fingerprints).join("/");
    if (!(await D.Store.comparisonData(session.key, fingerprint, "parse:" + D.RangeParser.layoutKey())))
      await D.Store.saveComparisonData(session.key, fingerprint, "parse:" + D.RangeParser.layoutKey(), { version: 3, fallback: false,
        items: [0, 1].map((i) => ({ type: "text", page_idx: 0, bbox: boxes[i], text: texts[i] })) });
    session.comparison ||= new D.ParallelReader(session);
    reader = session.comparison;
    await reader.open(zotero._iframeWindow.document.querySelector(".dr-parallel-button"));
    await wait(() => reader.page?.units?.length, "page");
    await sleep(500);
  };
  /** Right-click there, like a mouse does, and read Zotero's menu. */
  const menu = async (side, y, { x = 200, windows = false } = {}) => {
    const view = [reader.native.left, reader.native.right][side].pdfViewer.getPageView(0), box = view.div.getBoundingClientRect(), scale = view.viewport.width / 500;
    const doc = Components.utils.unwaiveXrays(view.div.ownerDocument), at = { clientX: box.left + x * scale, clientY: box.top + y * scale, button: 2, bubbles: true, cancelable: true };
    const node = () => doc.elementFromPoint(at.clientX, at.clientY) || view.div, { PointerEvent, MouseEvent } = doc.defaultView;
    const before = new Set(win.document.querySelectorAll("menupopup"));
    // Zotero 7 opens its menu when the button goes down, later versions on "contextmenu".
    node().dispatchEvent(new PointerEvent("pointerdown", at));
    await sleep(windows ? 120 : 0);
    node().dispatchEvent(new MouseEvent("contextmenu", at));
    let popup;
    await wait(() => (popup = [...win.document.querySelectorAll("menupopup")].find((p) => !before.has(p) && p.querySelector("menuitem"))), "Zotero's menu", 5);
    const own = [...popup.querySelectorAll("menuitem")].find((m) => /这一段/.test(m.getAttribute("label")));
    const pick = () => { own.doCommand(); popup.hidePopup(); };
    if (!own || own.disabled) popup.hidePopup();
    return own && { label: own.getAttribute("label"), disabled: own.hasAttribute("disabled") && own.getAttribute("disabled") !== "false", pick };
  };
  const unit = (word) => reader.page.units.find((u) => u.source.includes(word));
  const middle = (i) => ((boxes[i][1] + boxes[i][3]) / 2) * 0.7;
  const original = D.LLM.complete, asked = [];
  let answer = (row) => row.source_text.split(" ")[0] + "这是这一段的译文，它完整地说明了原文的意思，长度也足够通过完整性检查，不会被当成遗漏。";
  D.LLM.complete = async (options) => {
    const text = options.messages[0].content, rows = JSON.parse(text.slice(text.indexOf("\n") + 1));
    asked.push(rows.map((r) => r.source_text.split(" ")[0]).join());
    await sleep(150);
    return { content: JSON.stringify({ translations: rows.map((r) => ({ id: r.id, translation: answer(r) })) }) };
  };
  try {
    await open();
    E2E.result.units = reader.page.units.map((u) => [u.source.slice(0, 30), u.rect, !!u.recoveredProse]);
    check("two passages are known, the third is not", unit("Alpha") && unit("Beta") && !unit("Gamma"));

    let entry = await menu(0, middle(0), { windows: true });
    check("the original pane offers to translate a pending passage", entry?.label === "翻译这一段" && !entry.disabled, entry?.label);
    entry.pick();
    await wait(() => zotero && reader.native.left.pdfViewer.getPageView(0).div.querySelector(".dr-passage-busy"), "busy mark", 5);
    await snapshot("passage-busy");
    await wait(() => unit("Alpha").translation, "first passage");
    await reader.passageQueue;
    check("only that passage was sent", asked.join("|") === "Alpha" && !unit("Beta").translation, asked);
    check("the mark is gone", !reader.native.left.pdfViewer.getPageView(0).div.querySelector(".dr-passage-busy"));

    entry = await menu(1, middle(0));
    check("the translated pane offers it again", entry?.label === "重新翻译这一段", entry?.label);
    answer = () => "Alpha第二次的译文，同样完整地说明了原文的意思，长度也足够通过完整性检查，不会被当成遗漏。";
    entry.pick();
    await wait(() => /第二次/.test(unit("Alpha").translation), "again");
    await reader.passageQueue;

    // Too short for the completeness check, every time: taken as it is, because it was asked for.
    answer = () => "很短的译文。";
    entry = await menu(1, middle(1));
    check("a pending passage in the translated pane", entry?.label === "翻译这一段", entry?.label);
    entry.pick();
    await wait(() => unit("Beta").translation, "refused passage", 20);
    await reader.passageQueue;
    check("an answer the checks refuse is still shown", unit("Beta").translation === "很短的译文。" && unit("Beta").loose);

    answer = () => "Gamma解析时漏掉的一段，现在也有译文了。";
    entry = await menu(1, middle(2), { x: 100 });
    check("text the parser missed can be translated", entry?.label === "翻译这一段", entry?.label);
    entry.pick();
    await wait(() => unit("Gamma")?.translation, "missed passage");
    await reader.passageQueue;
    await sleep(400);
    await snapshot("passage-done");
    check("nothing is pending", /已译 3\/3/.test(reader.status.textContent), reader.status.textContent);
    check("no entry over an empty place", !(await menu(1, 660)));

    // Ink of the original must not remain between the lines of a shorter translation: the page is covered there.
    const { canvas } = reader.surface.target, sy = canvas.height / 700, sx = canvas.width / 500, { rect } = unit("Beta");
    const top = Math.round((700 - rect[3] + 2) * sy), height = Math.round((rect[3] - rect[1] - 4) * sy);
    const { data } = canvas.getContext("2d").getImageData(Math.round(62 * sx), top, Math.round(200 * sx), height);
    let uncovered = 0;
    for (let i = 3; i < data.length; i += 4) if (data[i] < 128) uncovered++;
    check("the original is erased completely", uncovered === 0, { uncovered, of: data.length / 4 });

    // Half a sentence whose translation stands on the previous page: translated by itself.
    const stub = unit("Alpha");
    Object.assign(stub, { translation: "↑ 接上页", bridge: { kind: "absorbed", dir: "prev", label: "↑ 接上页", peerPage: 1, version: 2 } });
    await reader.ensureSurfaceRaster(reader.surface);
    reader.native.refresh(reader.page);
    await sleep(400);
    answer = () => "Alpha第二次的译文，单独译出来的半句，长度也足够通过完整性检查，不会被当成遗漏。";
    reader.native.setMode("translated");
    await sleep(600);
    entry = await menu(1, middle(0) - 12, { x: 75 });
    check("a pointer to the previous page can be translated, also with only the translation shown", entry?.label === "翻译这一段", entry?.label);
    entry.pick();
    await wait(() => /单独译出来/.test(unit("Alpha").translation), "stub");
    await reader.passageQueue;
    check("it is an ordinary passage again", !unit("Alpha").bridge);
    reader.native.setMode("parallel");
    await sleep(600);

    const before = reader.page.units.map((u) => u.translation).join("|");
    asked.length = 0;
    await win.Zotero_Tabs.close(zotero.tabID);
    await sleep(500);
    await open();
    await wait(() => unit("Gamma")?.translation, "saved passages");
    check("reopening keeps all of them without asking the model", !asked.length && reader.page.units.map((u) => u.translation).join("|") === before, reader.status.textContent);

    reader.book = {};
    entry = await menu(1, middle(0));
    reader.book = null;
    check("the entry is shown in grey while the document is translated", entry?.disabled, entry?.label);

    answer = () => { throw Object.assign(new Error("LLM request failed: 401"), { status: 401 }); };
    entry = await menu(1, middle(0));
    entry.pick();
    await wait(() => /这一段没有译成/.test(reader.status.textContent), "failure shown");
    check("a failure keeps the old translation and says why", /第二次/.test(unit("Alpha").translation), reader.status.textContent);
  } finally {
    D.LLM.complete = original;
    if (E2E.result.steps.some((s) => !s.ok) || E2E.result.steps.length < 17) await snapshot("passage-failed").catch(() => {});
  }
};
