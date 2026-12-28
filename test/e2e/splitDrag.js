/* The line between the original and the translation, dragged with real mouse events: both pages follow their
 * pane, the place that is read stays, nothing is requested, and Zotero's own split is left as it was. */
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
  const raw = (value) => Components.utils.waiveXrays(value);
  const snapshot = async (name) => {
    const bitmap = await win.browsingContext.currentWindowGlobal.drawSnapshot(null, 1, "white").catch(() => null);
    if (!bitmap) return;
    const canvas = win.document.createElementNS("http://www.w3.org/1999/xhtml", "canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    canvas.getContext("2d").drawImage(bitmap, 0, 0);
    await IOUtils.write(PathUtils.join(shots, name + ".png"), Uint8Array.from(win.atob(canvas.toDataURL("image/png").split(",")[1]), (ch) => ch.charCodeAt(0)));
  };
  win.resizeTo(1600, 1000);
  D.prefs.set("parser.provider", "builtin");
  D.prefs.set("reading.splitSize", 50);
  D.prefs.set("reading.splitSizeStacked", 50);
  const pdf = await D.ParallelPDF.create(), font = await pdf.embedFont("Times-Roman");
  for (let n = 1; n <= 4; n++) {
    const page = pdf.addPage();
    page.setSize(500, 760);
    for (let part = 0; part < 5; part++) for (let line = 0; line < 6; line++)
      page.drawText(`Page ${n} part ${part + 1}: reading systems matter to everyone who relies on them`.slice(0, line === 5 ? 40 : 90), { x: 60, y: 690 - part * 130 - line * 13, size: 10, font });
  }
  const path = PathUtils.join(shots, "split-drag.pdf");
  await IOUtils.write(path, Uint8Array.from(await pdf.save()));
  const complete = D.LLM.complete, configured = D.LLM.isConfigured;
  let requests = 0;
  D.LLM.isConfigured = () => true;
  D.LLM.complete = async ({ messages }) => {
    requests++;
    const text = messages[0].content, at = text.indexOf("["), rows = at >= 0 ? JSON.parse(text.slice(at)) : [];
    if (!rows[0]?.id) return { content: JSON.stringify({ terms: [] }) };
    return { content: JSON.stringify({ translations: rows.map((r) => ({ id: r.id, translation: "阅读系统对依赖它的每个人都很重要，" .repeat(5) + (r.source_text.match(/\d+/g) || []).join("、") + "。" })) }) };
  };
  try {
    const item = await Zotero.Attachments.importFromFile({ file: Zotero.File.pathToFile(path), libraryID: Zotero.Libraries.userLibraryID });
    const zotero = await Zotero.Reader.open(item.id);
    await zotero._initPromise;
    const session = D.Session.forReader(zotero), internal = raw(zotero._internalReader), doc = zotero._iframeWindow.document;
    await session.init();
    await internal._primaryView.initializedPromise;
    internal.setSplitViewSize("64%");
    const host = doc.getElementById("split-view"), button = doc.querySelector(".dr-parallel-button");
    let reader, views;
    const open = async () => {
      if (session.comparison?.root) session.comparison.close();
      reader = session.comparison ||= new D.ParallelReader(session);
      await reader.open(button);
      await wait(() => reader.native?.ready && reader.page?.units?.length, "comparison");
      views = [reader.native.left.pdfViewer, reader.native.right.pdfViewer];
      await sleep(300);
    };
    const divider = () => doc.querySelector(".dr-split-divider");
    // Where the reader's own document lies in the window.
    const origin = () => {
      const inner = doc.defaultView;
      return { x: inner.mozInnerScreenX - win.mozInnerScreenX, y: inner.mozInnerScreenY - win.mozInnerScreenY };
    };
    const mouse = (type, x, y, clicks = 1) => {
      const at = origin();
      const clickCount = type === "mousemove" ? 0 : clicks;
      if (win.synthesizeMouseEvent) win.synthesizeMouseEvent(type, at.x + x, at.y + y, { button: 0, clickCount });
      else win.windowUtils.sendMouseEvent(type, at.x + x, at.y + y, 0, clickCount, 0);
    };
    const spot = () => { const r = divider().getBoundingClientRect(); return { x: r.left + 4, y: r.top + 4, box: r }; };
    const frame = () => new Promise((r) => win.requestAnimationFrame(() => win.requestAnimationFrame(r)));
    const press = async () => { const { x, y } = spot(), at = { x: x + 1, y: y + (divider().dataset.split === "vertical" ? 200 : 0) }; mouse("mousemove", at.x, at.y); mouse("mousedown", at.x, at.y); await sleep(20); return at; };
    const drag = async (dx, dy = 0, steps = 8) => {
      const at = await press();
      for (let i = 1; i <= steps; i++) { mouse("mousemove", at.x + dx * i / steps, at.y + dy * i / steps); await frame(); }
      return () => mouse("mouseup", at.x + dx, at.y + dy);
    };
    const pane = (side) => {
      const v = views[side], number = v._getVisiblePages().first.id, div = v.getPageView(number - 1).div, page = div.getBoundingClientRect(), box = v.container, area = box.getBoundingClientRect();
      return { room: box.clientWidth, page: page.width, left: page.left - area.left, number, y: (area.top - page.top) / page.height, overflow: box.scrollWidth - box.clientWidth, scale: v.currentScale, value: v.currentScaleValue };
    };
    const state = () => [pane(0), pane(1)];
    const fits = (p) => Math.abs(p.room - p.page - 40) < 3 && Math.abs(p.left - 20) < 2 && p.overflow <= 1;
    const near = (a, b, by) => Math.abs(a - b) <= by;
    const share = () => host.querySelector(".secondary-view").getBoundingClientRect().width / host.getBoundingClientRect().width * 100;

    await open();
    await reader.translatePage();
    const texts = JSON.stringify(reader.page.units.map((u) => u.translation)), asked = requests;
    check("the page is translated", asked > 0 && reader.page.units.some((u) => u.translation), { asked });

    // The line itself
    const { box } = spot(), hit = [];
    for (let x = box.left - 6; x < box.right + 6; x++) if (doc.elementFromPoint(x, box.top + 100) === divider()) hit.push(x);
    check("the line can be grabbed on 12 pixels", hit.length >= 11, hit.length);
    check("the line of Zotero is put away, ours starts below the toolbar", doc.querySelector(".split-view-resizer").getBoundingClientRect().width === 0
      && box.top >= reader.root.getBoundingClientRect().bottom - 1);
    const line = box.left + 3, edge = host.querySelector(".secondary-view").getBoundingClientRect().left;
    check("it is drawn on the edge between the panes", near(line, edge, 1.5), { line, edge });
    const equal = state();
    check("two equal panes start with the same zoom", fits(equal[0]) && fits(equal[1]) && equal[0].scale === equal[1].scale, equal);

    // Dragging while reading in the middle of a page
    views[0].container.dispatchEvent(new (views[0].container.ownerDocument.defaultView.WheelEvent)("wheel", { bubbles: true }));
    views[0].container.scrollTop += 420;
    await sleep(400);
    const before = state();
    let drawn = 0;
    const count = () => drawn++;
    views[1].eventBus.on("pagerendered", Components.utils.exportFunction(count, views[1].container.ownerDocument.defaultView));
    let release = await drag(-320);
    const during = state(), drawnDuring = drawn;
    // How far the pages could be scrolled does not matter here, only that no scrollbar shows.
    check("while dragging both pages already fit their panes", during.every((p) => fits({ ...p, overflow: 0 })) && during[1].page > 1000
      && views.every((v) => v.container.offsetHeight === v.container.clientHeight), during);
    check("while dragging the place that is read does not move", during.every((p, i) => p.number === before[i].number && near(p.y, before[i].y, .004)), [before, during]);
    check("while dragging the pages are not drawn anew", drawnDuring === 0, drawnDuring);
    release();
    await sleep(900);
    const after = state();
    check("the translation has 70 % and its page is larger, the original smaller", near(share(), 70, .5) && fits(after[0]) && fits(after[1]) && after[1].page > before[1].page * 1.35 && after[0].page < before[0].page * .65, [share(), after]);
    check("the pages are drawn sharp again", drawn > 0 && !views.some((v) => v.viewer.style.transform || v.viewer.style.width) && after[0].value === "page-width");
    check("the place that is read has not moved", after.every((p, i) => p.number === before[i].number && near(p.y, before[i].y, .004)), [before.map((p) => p.y), after.map((p) => p.y)]);
    check("nothing was requested and no translation changed", requests === asked && JSON.stringify(reader.page.units.map((u) => u.translation)) === texts);
    const surface = reader.native.pages.get(views[1].currentPageNumber - 1), sheet = surface.target.stage.getBoundingClientRect();
    check("the translated sheet covers its page", near(sheet.width, after[1].page, 2), [sheet.width, after[1].page]);
    await snapshot("split-70");

    // Both panes still belong together
    views[1].container.dispatchEvent(new (views[1].container.ownerDocument.defaultView.WheelEvent)("wheel", { bubbles: true }));
    views[1].container.scrollTop += 700;
    await sleep(500);
    const rolled = state();
    check("scrolling one side moves the other to the same place", rolled[0].number === rolled[1].number && near(rolled[0].y, rolled[1].y, .006) && rolled[1].y !== after[1].y, rolled);
    const block = surface.target.stage.querySelector(".dr-parallel-text[data-source-rect]");
    reader.native.navigate(0);
    await sleep(400);
    const first = reader.native.pages.get(0).target.stage.querySelector(".dr-parallel-text[data-source-rect]"), at = first.getBoundingClientRect();
    first.dispatchEvent(new (first.ownerDocument.defaultView.MouseEvent)("click", { bubbles: true, clientX: at.left + 20, clientY: at.top + 6 }));
    const lit = reader.native.outlines || [];
    const place = (o) => { const p = o.closest(".page").getBoundingClientRect(), r = o.getBoundingClientRect(); return [(r.left - p.left) / p.width, (r.top - p.top) / p.height]; };
    const [one, two] = [lit[0], lit.at(-1)].map((o) => o && place(o));
    check("the highlight marks the same place on both sides", !!block && lit.length >= 2 && lit[0].ownerDocument !== lit.at(-1).ownerDocument && near(one[0], two[0], .02) && near(one[1], two[1], .02), [lit.length, one, two]);

    // Limits, Escape, double click
    release = await drag(-900);
    release();
    await sleep(500);
    check("neither pane can be dragged away", near(share(), 80, .3) && fits(pane(0)), share());
    release = await drag(400);
    doc.dispatchEvent(new doc.defaultView.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    release();
    await sleep(500);
    check("Escape brings the line back", near(share(), 80, .3) && fits(pane(1)) && !divider().classList.contains("dragging"), share());
    const mid = spot();
    for (const clicks of [1, 2]) { mouse("mousedown", mid.x, mid.y + 200, clicks); mouse("mouseup", mid.x, mid.y + 200, clicks); }
    await sleep(500);
    const halves = state();
    check("a double click makes equal halves", near(share(), 50, .1) && halves[0].scale === halves[1].scale && fits(halves[0]), [share(), halves]);
    check("dragging leaves the focus where it was", doc.activeElement !== divider());
    divider().focus();
    divider().dispatchEvent(new doc.defaultView.KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }));
    check("the arrow keys move it too", near(share(), 52, .1) && doc.activeElement === divider(), share());
    divider().dispatchEvent(new doc.defaultView.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));

    // A zoom chosen by hand
    reader.native.driver = 0;
    views[0].currentScale = 1.5;
    await sleep(400);
    const zoomed = state();
    release = await drag(-240);
    release();
    await sleep(700);
    const grown = state();
    check("with a zoom of one's own each page grows and shrinks with its pane", zoomed[1].scale === 1.5 && near(grown[1].scale, 1.5 * 1.3, .02) && near(grown[0].scale, 1.5 * .7, .02), [zoomed, grown]);
    reader.native.driver = 1;
    views[1].currentScale = 1.3;
    await sleep(400);
    check("zooming one side takes the other along", near(pane(0).scale, 1.3 * .7 / 1.3, .01), state());
    reader.native.setMode("translated");
    await sleep(500);
    const alone = pane(1);
    check("the translation alone has no line and the zoom of two equal panes", divider().getBoundingClientRect().width === 0 && near(alone.scale, 1, .01), alone);
    reader.native.setMode("parallel");
    await sleep(500);
    check("back in the comparison all is as before", near(pane(1).scale, 1.3, .01) && near(pane(0).scale, .7, .01) && near(share(), 65, .3), state());
    reader.native.driver = 0;
    views[0].currentScaleValue = "page-width";
    await sleep(400);
    check("page width fits both panes again", fits(pane(0)) && fits(pane(1)), state());

    // It is remembered, and Zotero's own split stays as it was
    reader.close();
    await sleep(300);
    check("Zotero's own split size is given back", internal._state.splitSize === "64%" && !internal._state.splitType && !divider() && doc.querySelector(".split-view-resizer").style.display === "", internal._state.splitSize);
    check("the size is remembered", D.prefs.get("reading.splitSize") === 65, D.prefs.get("reading.splitSize"));
    await open();
    check("and used the next time", near(share(), 65, .3) && fits(pane(0)) && fits(pane(1)), [share(), state()]);
    reader.native.driver = 0;
    views[0].currentScale = 1.2;
    await sleep(400);
    release = await drag(-160);
    release();
    await sleep(700);
    const scaled = pane(0).scale;
    release = await drag(160);
    release();
    await sleep(700);
    const left = views[0];
    // The zoom chosen in unequal panes stands for equal ones, and for the page alone.
    const alike = left.currentScale / .7;
    reader.native.primaryState.scale = "1.2";
    reader.close();
    await sleep(400);
    check("closing gives the original the zoom without the split", scaled < 1 && near(left.currentScale, alike, .01), [scaled, left.currentScale, alike]);
    left.currentScaleValue = "page-width";
    await open();

    // One above the other in a narrow window
    host.style.width = "800px";
    await wait(() => reader.native.split === "horizontal", "stacked panes");
    await sleep(500);
    const height = () => host.querySelector(".secondary-view").getBoundingClientRect().height;
    const lower = height(), top = host.querySelector(".secondary-view").getBoundingClientRect().top;
    check("in a narrow window the line lies between the two rows", near(spot().box.top + 3, top, 1.5) && divider().dataset.split === "horizontal", [spot().box.top, top]);
    release = await drag(0, -120);
    release();
    await sleep(600);
    check("and can be dragged there too, with a size of its own", near(height(), lower + 120, 3) && D.prefs.get("reading.splitSize") === 65 && D.prefs.get("reading.splitSizeStacked") > 60 && pane(0).scale === pane(1).scale, [lower, height()]);
    await snapshot("split-stacked");
    host.style.removeProperty("width");
    await wait(() => reader.native.split === "vertical", "side by side");
    await sleep(500);
    check("side by side has its own size again", near(share(), 65, .3) && fits(pane(0)) && fits(pane(1)), [share(), state()]);

    // Another window size after reading on the side of the translation
    views[1].container.dispatchEvent(new (views[1].container.ownerDocument.defaultView.WheelEvent)("wheel", { bubbles: true }));
    host.style.width = "1300px";
    await sleep(900);
    check("page width goes on fitting both panes when the window changes", fits(pane(0)) && fits(pane(1)) && near(share(), 65, .3), [share(), state()]);
    host.style.removeProperty("width");
    await sleep(700);

    // Right to left
    doc.documentElement.dir = "rtl";
    await sleep(300);
    const mirrored = spot().box, second = host.querySelector(".secondary-view").getBoundingClientRect();
    check("in a right-to-left Zotero the line lies on the other edge", near(mirrored.right - 3, second.right, 2), [mirrored.right, second.right]);
    release = await drag(-160);
    release();
    await sleep(400);
    check("and follows the mouse", near(share(), 55, .6), share());
    doc.documentElement.dir = "ltr";
    check("still nothing was requested", requests === asked, [asked, requests]);
    reader.close();
    return { ok: true };
  } finally {
    D.LLM.complete = complete;
    D.LLM.isConfigured = configured;
  }
};
