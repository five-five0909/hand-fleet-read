/* The AI outline next to the Jasminum plugin, which hides Zotero's outline tab behind a panel of its own.
 * Needs its released XPI: E2E_EXTRA_XPI=/path/jasminum.xpi E2E_EXTRA_ID=jasminum@linxzh.com */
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
  await wait(() => Zotero.DeepRead?.prefPaneID && Zotero.Jasminum, "both plugins", 30);
  const D = Zotero.DeepRead, win = Zotero.getMainWindow(), raw = (value) => Components.utils.waiveXrays(value);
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
    await IOUtils.write(PathUtils.join(E2E.env("DEEPREAD_E2E_SHOTS"), name + ".png"), Uint8Array.from(win.atob(canvas.toDataURL("image/png").split(",")[1]), (ch) => ch.charCodeAt(0)));
  };
  D.bilingual = (zh) => zh;
  D.prefs.set("parser.provider", "builtin");
  const pdf = await D.ParallelPDF.create(), bold = await pdf.embedFont("Times-Bold"), roman = await pdf.embedFont("Times-Roman");
  for (const title of ["1 Introduction", "2 Statistics", "3 Results"]) {
    const page = pdf.addPage();
    page.setSize(500, 700);
    page.drawText(title, { x: 60, y: 640, size: 14, font: bold });
    for (let line = 0; line < 12; line++) page.drawText("The evaluation of a learning system asks how well it will do on data it has never", { x: 60, y: 610 - line * 14, size: 10, font: roman });
  }
  const path = PathUtils.join(E2E.env("DEEPREAD_E2E_SHOTS"), "jasminum.pdf");
  await IOUtils.write(path, Uint8Array.from(await pdf.save()));
  const item = await Zotero.Attachments.importFromFile({ file: Zotero.File.pathToFile(path), libraryID: Zotero.Libraries.userLibraryID });
  const original = D.LLM.complete;
  let requests = 0, reader, doc;
  D.LLM.complete = async (options) => {
    requests++;
    const text = options.messages[0].content;
    if (options.responseFormat.json_schema.name === "outline_levels")
      return { content: JSON.stringify({ levels: text.slice(text.indexOf("Detected headings:")).split("\n").slice(1).map((row) => row.split(" | ")[0] + ":1").join(" ") }) };
    return { content: JSON.stringify({ titles: JSON.parse(text).map((row) => ({ id: row.id, title: "译名" + row.text.length })) }) };
  };
  const $ = (selector) => doc.querySelector(selector);
  const visible = (selector) => { const node = $(selector); return !!node && !!node.getClientRects().length; };
  const titles = () => [...doc.querySelectorAll("#outlineView .title")].map((node) => node.textContent).join("|");
  const open = async () => {
    reader = await Zotero.Reader.open(item.id);
    await reader._initPromise;
    await raw(reader._internalReader)._primaryView.initializedPromise;
    doc = reader._iframeWindow.document;
    raw(reader._internalReader).toggleSidebar(true);
    await wait(() => $("#j-outline-button"), "Jasminum's tab");
  };
  try {
    await open();
    await sleep(300);
    if (visible("#viewOutline")) $("#viewThumbnail").click();
    await wait(() => !visible("#viewOutline"), "Jasminum hides Zotero's tab while there is no AI outline");
    $("#j-outline-button").click();
    await wait(() => visible("#jasminum-outline .dr-outline-open"), "way to the AI outline in Jasminum's panel");
    await sleep(300);
    await snapshot("jasminum-1");
    const panel = $("#jasminum-outline").getBoundingClientRect(), bottom = $("#jasminum-outline > .jasminum-sidebar-bottom").getBoundingClientRect();
    check("Jasminum's panel keeps its size and offers the AI outline", bottom.bottom <= panel.bottom + 1 && requests === 0, { panel: panel.bottom, bottom: bottom.bottom, text: $("#jasminum-outline .dr-outline-open").textContent });

    $("#jasminum-outline .dr-outline-open").click();
    await wait(() => visible("#outlineView") && titles() === "1 译名12|2 译名10|3 译名7", "outline", 40);
    await sleep(300);
    await snapshot("jasminum-2");
    check("one click there makes the outline and shows it", !visible("#jasminum-outline") && !visible("#j-outline-toolbar") && visible("#viewOutline") && !$("#j-outline-button").classList.contains("active"), titles());

    $("#j-outline-button").click();
    await wait(() => visible("#jasminum-outline") && !visible("#outlineView"), "back to Jasminum");
    check("both tabs stay available", visible("#viewOutline") && $("#jasminum-outline .dr-outline-open").textContent === "打开译文大纲" && doc.querySelectorAll("#jasminum-outline .deepread-outline-bar").length === 1);
    $("#viewOutline").click();
    await wait(() => visible("#outlineView") && !visible("#jasminum-outline") && titles().startsWith("1 译名"), "Zotero's tab");
    $("#j-outline-button").click();
    await wait(() => visible("#jasminum-outline"), "Jasminum again");

    requests = 0;
    await win.Zotero_Tabs.close(reader.tabID);
    await sleep(500);
    await open();
    $("#j-outline-button").click();
    await wait(() => $("#jasminum-outline .dr-outline-open")?.textContent === "打开译文大纲", "saved outline offered");
    await wait(() => visible("#viewOutline"), "tab of the saved outline");
    $("#jasminum-outline .dr-outline-open").click();
    await wait(() => visible("#outlineView") && titles().startsWith("1 译名"), "saved outline");
    check("reopening offers the saved outline without asking the model", requests === 0);

    $("#j-outline-button").click();
    D.Session.forReader(reader).outlineView.detach();
    check("unloading leaves Jasminum as it was", !$(".deepread-outline-bar") && !$(".deepread-outline-guest") && !visible("#viewOutline") && visible("#j-outline-viewer"));
  } finally {
    D.LLM.complete = original;
    if (E2E.result.steps.length < 5) await snapshot("jasminum-failed").catch(() => {});
  }
};
