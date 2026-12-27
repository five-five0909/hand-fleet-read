/* AI outline in Zotero's outline sidebar: make, follow, switch titles, reopen, fail, stop, unload.
 * With E2E_BOOK_DIR and E2E_BOOK (a PDF and its <name>.items.json) it runs on a real book instead. */
E2E.run = async function () {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  async function wait(fn, label, seconds = 15) {
    for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(40)) if (await fn()) return;
    throw Error("timeout: " + label);
  }
  function check(name, ok, detail) {
    E2E.result.steps.push({ name, ok: !!ok, ...(detail === undefined ? {} : { detail }) });
    if (!ok) throw Error(name);
  }
  await wait(() => Zotero.DeepRead?.prefPaneID, "plugin");
  const D = Zotero.DeepRead, win = Zotero.getMainWindow(), shots = E2E.env("DEEPREAD_E2E_SHOTS");
  const snapshot = async (name) => {
    // Right after a large page is drawn Gecko sometimes refuses; pictures are only for looking at.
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
  const bookDir = E2E.env("E2E_BOOK_DIR"), book = E2E.env("E2E_BOOK");
  D.prefs.set("parser.provider", "builtin");
  let path = book && PathUtils.join(bookDir, book + ".pdf");
  if (!book) {
    const pdf = await D.ParallelPDF.create(), roman = await pdf.embedFont("Times-Roman"), bold = await pdf.embedFont("Times-Bold");
    const heads = { 0: [["1 Introduction", 14], ["1.1 Why Evaluate", 12]], 1: [["1.2 Goals", 12]], 2: [["2 Statistics", 14], ["2.1 Random Variables", 12]], 3: [["References", 14]] };
    for (let i = 0; i < 4; i++) {
      const page = pdf.addPage();
      page.setSize(500, 700);
      heads[i].forEach(([text, size], n) => {
        const top = 640 - n * 280;
        page.drawText(text, { x: 60, y: top, size, font: bold });
        for (let line = 0; line < 12; line++) page.drawText("The evaluation of a learning system asks how well it will do on data it has never", { x: 60, y: top - 26 - line * 14, size: 10, font: roman });
      });
    }
    path = PathUtils.join(shots, "outline.pdf");
    await IOUtils.write(path, Uint8Array.from(await pdf.save()));
  }
  const item = await Zotero.Attachments.importFromFile({ file: Zotero.File.pathToFile(path), libraryID: Zotero.Libraries.userLibraryID });
  let reader, doc, session;
  const raw = (value) => Components.utils.waiveXrays(value);
  const internal = () => raw(reader._internalReader);
  const $ = (selector) => doc.querySelector(selector);
  const titles = () => [...doc.querySelectorAll("#outlineView .title")].map((node) => node.textContent);
  const page = () => raw(internal()._primaryView._iframeWindow).PDFViewerApplication.pdfViewer.currentPageNumber;
  async function open() {
    reader = await Zotero.Reader.open(item.id);
    await reader._initPromise;
    await internal()._primaryView.initializedPromise;
    doc = reader._iframeWindow.document;
    session = D.Session.forReader(reader);
    internal().toggleSidebar(true);
    internal().setSidebarView("outline");
    await wait(() => $(".deepread-outline-bar button, .deepread-outline-bar select"), "outline bar");
  }
  D.bilingual = (zh) => zh;
  const view = () => session.outlineView;
  const select = () => $(".deepread-outline-bar select");
  const original = D.LLM.complete;
  let requests = 0, behave = null;
  const fake = async (options) => {
    requests++;
    if (behave) return behave(options);
    const text = options.messages[0].content;
    if (options.responseFormat.json_schema.name === "outline_levels") {
      const rows = text.slice(text.indexOf("Detected headings:")).split("\n").slice(1).map((row) => row.split(" | "));
      return { content: JSON.stringify({ levels: rows.map(([id, at, , toc, title]) => id + ":" + (/^(References|Index|Preface|Part )/.test(title) ? 1 :
        /^\d+(\.\d+)* /.test(title) ? title.split(" ")[0].split(".").length : toc === "toc" ? 1 : at.slice(1) > 21 && book ? 4 : 0)).join(" ") }) };
    }
    return { content: JSON.stringify({ titles: JSON.parse(text).map((row) => ({ id: row.id, title: "译名" + row.text.length })) }) };
  };
  D.LLM.complete = fake;
  try {
    await open();
    if (book) {
      const items = JSON.parse(await IOUtils.readUTF8(PathUtils.join(bookDir, book + ".items.json")));
      await D.Store.saveComparisonData(session.key, session.outlineView.fingerprint, "parse:builtin", { items });
      const known = await IOUtils.readUTF8(PathUtils.join(bookDir, book + ".pages.json")).catch(() => null);
      for (const [index, rows] of Object.entries(known ? JSON.parse(known) : {}))
        await D.Store.saveComparisonData(session.key, session.outlineView.fingerprint, `page:${index}:zh`, rows);
    }
    await sleep(500);
    // Zotero 11 guesses an outline by itself; before that the list is empty.
    const guessed = titles();
    check("a PDF without bookmarks offers to make an outline", /AI 生成大纲/.test($(".dr-outline-make").textContent) &&
      (guessed.length === 0 || Number.parseInt(Zotero.version, 10) >= 11), guessed.slice(0, 40));
    await snapshot("outline-0");

    behave = async () => { throw Object.assign(new Error("LLM request failed: 401"), { status: 401 }); };
    $(".dr-outline-make").click();
    await wait(() => $(".dr-outline-error"), "error shown", 60);
    check("a failure is explained and can be tried again", $(".dr-outline-make") && $(".dr-outline-error").textContent.length > 5, $(".dr-outline-error").textContent);

    let asked = false;
    behave = () => { asked = true; return new Promise(() => {}); };
    $(".dr-outline-make").click();
    await wait(() => asked, "request running", 60);
    check("progress is shown", $(".dr-outline-text").textContent.length > 3, $(".dr-outline-text").textContent);
    $(".dr-outline-stop").click();
    await wait(() => $(".dr-outline-make"), "stopped", 2);
    check("Stop works at once and leaves no error", !$(".dr-outline-error"));

    // One made on another computer arrives while the sidebar is open.
    await D.Store.saveComparisonData(session.key, view().fingerprint, "outline:zh",
      { v: 1, language: "zh", nodes: [{ t: "From afar", n: "", z: "来自另一台电脑", l: 1, p: 0, x: 60, y: 600 }] });
    D.prefs.set("cache.revision", String(Date.now()));
    await wait(() => titles().join() === "来自另一台电脑", "synced outline", 5);
    await D.Store.saveComparisonData(session.key, view().fingerprint, "outline:zh", null);
    view().setSaved(null);
    await wait(() => $(".dr-outline-make"), "nothing saved again", 5);
    check("an outline synced from another computer shows up by itself", true);

    behave = null;
    requests = 0;
    const began = Date.now();
    $(".dr-outline-make").click();
    await wait(() => select() && titles().length, "outline", 60);
    check("the outline appears in Zotero's sidebar", titles().length >= (book ? 10 : 6), { ms: Date.now() - began, requests, titles: titles().slice(0, 60) });
    if (book) { await snapshot("outline-1"); }
    else check("numbers are kept, titles are translated, sections are nested", titles().join("|") === "1 译名12|1.1 译名12|1.2 译名5|2 译名10|2.1 译名16|译名10" &&
      internal()._state.outline[0].items.length === 2, titles());
    check("the notes of the bar", !$(".dr-outline-error"), $(".deepread-outline-bar").textContent);

    const choose = (value) => { select().value = value; select().dispatchEvent(new (doc.defaultView.Event)("change", { bubbles: true })); };
    choose("original");
    await wait(() => titles().some((title) => /1 Introduction$/.test(title)), "printed titles");
    choose("both");
    await wait(() => titles().some((title) => /1 .+ · Introduction$/.test(title)), "both");
    await snapshot("outline-2");
    const stale = internal()._state.outline;
    choose("translated");
    await wait(() => !titles().some((title) => /Introduction/.test(title)), "translated again");
    // Zotero may write the list it drew before back into its state.
    view().show(stale);
    const newest = () => internal()._state.outline[0].deepread === view().mark;
    check("the old list was written back", !newest());
    await wait(() => newest() && !titles().some((title) => /Introduction/.test(title)), "newest list wins");

    const target = internal()._state.outline[book ? 4 : 1], node = [...doc.querySelectorAll("#outlineView .title")].find((n) => n.textContent === target.title);
    // Zotero follows an entry on pointerdown.
    node.dispatchEvent(new (doc.defaultView.PointerEvent)("pointerdown", { bubbles: true, button: 0 }));
    const goal = target.location.position.pageIndex + 1;
    await wait(() => page() === goal, "jump");
    check("an entry leads to its page", goal > 1, { goal });
    if (book) { await sleep(2500); await snapshot("outline-3"); }

    internal().setSidebarView("thumbnails");
    await sleep(300);
    internal().setSidebarView("outline");
    await sleep(700);
    check("the outline is still there after switching sidebar tabs", titles().length && select() && doc.querySelectorAll(".deepread-outline-bar").length === 1);
    internal().toggleSidebar(false);
    await sleep(200);
    internal().toggleSidebar(true);
    await wait(() => select() && titles().length, "after closing the sidebar");

    const before = titles().join("|");
    requests = 0;
    await win.Zotero_Tabs.close(reader.tabID);
    await sleep(500);
    await open();
    await wait(() => select() && titles().length, "saved outline");
    check("reopening shows the saved outline without asking the model", requests === 0 && titles().join("|") === before);

    // The same PDF with bookmarks of its own: they stay one click away.
    const own = Components.utils.cloneInto([{ title: "Own bookmark", items: [], location: { position: { pageIndex: 0, rects: [[0, 0, 0, 0]] } } }], reader._iframeWindow);
    view().show(own);
    await wait(() => select()?.querySelector('[value="native"]'), "own outline offered");
    await wait(() => titles().join("|") === before, "ours instead of a list Zotero sends later");
    check("a list Zotero sends later does not replace ours", true);
    choose("native");
    await wait(() => titles().join() === "Own bookmark", "own outline shown");
    choose("translated");
    await wait(() => titles().join("|") === before, "ours again");

    await D.Store.deletePaperCache(session.key, { keepParse: true });
    check("clearing translations also clears the outline", !(await D.Store.comparisonData(session.key, view().fingerprint, "outline:zh")));
    view().detach();
    await wait(() => titles().join() === "Own bookmark" && !$(".deepread-outline-bar"), "unloaded");
    check("unloading gives Zotero its own outline back", true);
    E2E.result.ok = true;
  } finally {
    D.LLM.complete = original;
    if (!E2E.result.ok) await snapshot("outline-failed").catch(() => {});
  }
};
