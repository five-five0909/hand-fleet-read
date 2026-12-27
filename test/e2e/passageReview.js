/* A passage the model never gets right: its page is finished all the same, the passage is marked, found and done again. */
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
  D.Retry.DELAYS.fill(20);
  const pdf = await D.ParallelPDF.create(), roman = await pdf.embedFont("Times-Roman");
  const texts = [
    ["Alpha The first paragraph explains why the evaluation of a learning system matters to everyone who relies on it in daily work.",
      "Beta The second paragraph comes back from the model in English every time, however often somebody asks for it to be translated.",
      "Gamma The third paragraph reports an accuracy of 95.5 percent on the images that were collected for the evaluation in daily work."],
    ["Delta The fourth paragraph is an ordinary one, and nothing about it is difficult for a model that translates it into Chinese."],
    ["Omega The last paragraph never comes back from the model at all, so that there is nothing which could be shown in its place."]
  ];
  const boxes = texts.map((list) => {
    const page = pdf.addPage();
    page.setSize(500, 700);
    return list.map((text, i) => {
      const top = 620 - i * 150, lines = [""];
      for (const word of text.split(" ")) {
        if ((lines.at(-1) + " " + word).length > 60) lines.push("");
        lines[lines.length - 1] = (lines.at(-1) + " " + word).trim();
      }
      lines.forEach((line, n) => page.drawText(line, { x: 60, y: top - n * 16, size: 12, font: roman }));
      return [120, (700 - top - 12) / 0.7, 900, (700 - top + (lines.length - 1) * 16 + 5) / 0.7];
    });
  });
  const path = PathUtils.join(shots, "review.pdf");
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
        items: texts.flatMap((list, n) => list.map((text, i) => ({ type: "text", page_idx: n, bbox: boxes[n][i], text }))) });
    session.comparison ||= new D.ParallelReader(session);
    reader = session.comparison;
    await reader.open(zotero._iframeWindow.document.querySelector(".dr-parallel-button"));
    await wait(() => reader.page?.units?.length, "page");
    await sleep(500);
  };
  /** Right-click there, like a mouse does, and read Zotero's menu. */
  const menu = async (side, y, { x = 200, windows = false } = {}) => {
    const view = [reader.native.left, reader.native.right][side].pdfViewer.getPageView(reader.page.index), box = view.div.getBoundingClientRect(), scale = view.viewport.width / 500;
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
  const unit = (name) => reader.page.units.find((u) => u.source.startsWith(name));
  const middle = (i) => { const r = reader.page.units[i].rect; return 700 - (r[1] + r[3]) / 2; };
  const status = () => reader.status.textContent;
  const marks = () => [...reader.native.right.pdfViewer.getPageView(0).div.querySelectorAll(".dr-review-mark")];
  const good = "的译文，完整地说明了原文的意思，长度也足够通过完整性检查，不会被当成遗漏，读者可以放心地读下去。";
  // Asked for in pieces between its numbers, the third paragraph gets no answer.
  const whole = (name) => ["Alpha", "Beta", "Gamma", "Delta", "Omega"].includes(name) && name !== "Gamma";
  let answer = (name, text) => name === "Beta" ? text : name === "Gamma" && text.includes("images") ? name + good : whole(name) && name !== "Omega" ? name + good : null;
  const asked = [], original = D.LLM.complete;
  D.LLM.complete = async (options) => {
    const text = options.messages[0].content, at = text.indexOf("[{"), rows = at < 0 ? [] : JSON.parse(text.slice(at));
    if (!rows[0]?.source_text) return { content: JSON.stringify({ terms: [] }) };
    for (const r of rows) asked.push(r.source_text.split(" ")[0]);
    return { content: JSON.stringify({ translations: rows.map((r) => ({ id: r.id, translation: answer(r.source_text.split(" ")[0], r.source_text) })).filter((r) => r.translation !== null) }) };
  };
  const about = (name) => asked.filter((n) => n === name).length;
  try {
    await open();
    await reader.translateBook();
    E2E.result.asked = [...asked];
    check("the page with two bad passages is finished", reader.page.index === 0 && reader.page.units.every((u) => u.translation), reader.page.units.map((u) => [u.translation.slice(0, 20), u.review]));
    check("the echoed passage stays in the original", unit("Beta").retainedOriginal && unit("Beta").review === "source_echo" && unit("Beta").translation === unit("Beta").source);
    check("the one without its number is shown and marked", unit("Gamma").translation.startsWith("Gamma的译文") && unit("Gamma").review === "number_lost:95.5", unit("Gamma").review);
    check("requests are limited", about("Beta") <= 6 && about("Gamma") <= 6, { Beta: about("Beta"), Gamma: about("Gamma"), all: asked.length });
    check("the message names the passage that failed", /以下页仍有待译段落.*3/u.test(status()) && /「Omega The last paragraph.*…」模型没有返回/u.test(status()), status());
    check("and says how many to check", /2 处待核对，点这里/u.test(status()));
    await wait(() => marks().length === 2, "marks");
    await sleep(500);
    await snapshot("review-marks");
    const box = marks()[0].getBoundingClientRect(), text = [...reader.native.right.pdfViewer.getPageView(0).div.querySelectorAll(".dr-parallel-text")].map((n) => n.getBoundingClientRect());
    check("the marks stand beside the text", text.every((t) => t.right <= box.left + 1 || t.left >= box.right - 1 || t.bottom <= box.top || t.top >= box.bottom), [box, ...text].map((r) => [r.left, r.top, r.right, r.bottom].map(Math.round)));
    check("and say why", /原样还了回来.*右键/u.test(marks()[0].title) && /漏了数字（95\.5）/u.test(marks()[1].title), marks().map((m) => m.title));

    const outlined = () => reader.native.right.pdfViewer.container.querySelector(".dr-native-outline")?.closest(".page")?.dataset.pageNumber;
    const jumped = [];
    for (let i = 0; i < 4; i++) {
      reader.status.click();
      await wait(() => outlined(), "outline", 5);
      await sleep(500);
      if (i === 1) {
        const at = [reader.native.left, reader.native.right].map((v) => Math.round(v.pdfViewer.container.scrollTop));
        check("both panes are at the same place", at[0] > 0 && Math.abs(at[0] - at[1]) < 3, at);
        await snapshot("review-jump");
      }
      jumped.push(outlined() + ":" + reader.page.index);
    }
    check("a click on the status line goes through them", jumped.join() === "1:0,1:0,3:2,1:0", jumped);
    const pane = reader.native.right.pdfViewer.container, inner = Components.utils.unwaiveXrays(pane.ownerDocument.defaultView);
    Components.utils.unwaiveXrays(pane).dispatchEvent(new inner.WheelEvent("wheel", { deltaY: 40, bubbles: true }));
    pane.scrollTop += 40;
    await wait(() => !outlined(), "the outline to go when the reader scrolls", 5);

    // Everything that could be done is done: only the page that failed is asked for.
    asked.length = 0;
    answer = (name, text) => name === "Beta" ? text : name + good;
    await reader.translateBook();
    check("translating all again asks for the failed passage only", asked.join() === "Omega", asked);
    await reader.showPage(0);
    await wait(() => reader.page?.index === 0 && !reader.page.busy && !reader.pageJob, "first page");
    asked.length = 0;
    await reader.translatePage(false, true);
    check("reading on does not ask again", !asked.length, asked);
    check("the page counts what to check", /已译 2\/3 处 · 待核对 2 处/u.test(status()), status());
    reader.pageButton.click();
    await wait(() => asked.length && !reader.pageJob && !reader.page.busy, "page by hand");
    await sleep(200);
    check("asked for by hand the original is tried again", about("Beta") > 0 && about("Beta") <= 6 && !about("Gamma") && unit("Beta").review === "source_echo", asked);

    const file = PathUtils.join(shots, "review-export.pdf");
    await reader.savePDF("page", file);
    check("the page can be exported", await IOUtils.exists(file), status());

    answer = (name) => name + "重译" + good;
    const entry = await menu(1, middle(1), { windows: true });
    check("the menu offers it again", /翻译这一段/u.test(entry?.label || ""), entry?.label);
    entry.pick();
    await wait(() => /重译/u.test(unit("Beta").translation), "again");
    await reader.passageQueue;
    await wait(() => marks().length === 1, "the mark is gone", 5);
    check("a good translation takes the mark away", !unit("Beta").review && !unit("Beta").retainedOriginal && !unit("Beta").loose);
    await sleep(400);
    await snapshot("review-done");

    asked.length = 0;
    await win.Zotero_Tabs.close(zotero.tabID);
    await sleep(500);
    await open();
    await wait(() => unit("Gamma")?.translation, "saved passages");
    await wait(() => marks().length === 1, "the saved mark", 5);
    check("reopening keeps the translation and the mark", !asked.length && /重译/u.test(unit("Beta").translation) && unit("Gamma").review === "number_lost:95.5", status());
  } finally {
    D.LLM.complete = original;
    if (E2E.result.steps.some((s) => !s.ok) || E2E.result.steps.length < 17) await snapshot("review-failed").catch(() => {});
  }
};
