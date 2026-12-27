/* Parsing a paper again by hand: says what it costs, calls no model, keeps every translation on the page. */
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
  const D = Zotero.DeepRead, shots = E2E.env("DEEPREAD_E2E_SHOTS"), raw = (value) => Components.utils.waiveXrays(value);
  D.bilingual = (zh) => zh;
  D.prefs.set("parser.provider", "paddleocr");
  D.prefs.set("parser.paddleToken", "not-a-real-token");
  const pdf = await D.ParallelPDF.create(), roman = await pdf.embedFont("Times-Roman");
  const prose = (name) => name + " " + Array.from({ length: 3 }, () => "the evaluation of a learning system matters to everyone who relies on it").join(" and ") + ".";
  const W = 612, H = 792, permille = (x0, top, x1, bottom) => [x0 / W * 1000, top / H * 1000, x1 / W * 1000, bottom / H * 1000];
  const put = (page, text, x, top, chars = 52) => {
    const lines = [""];
    for (const word of text.split(" ")) {
      if ((lines.at(-1) + " " + word).length > chars) lines.push("");
      lines[lines.length - 1] = (lines.at(-1) + " " + word).trim();
    }
    lines.forEach((line, n) => page.drawText(line, { x, y: H - top - 10 - n * 12, size: 10, font: roman }));
    return permille(x - 2, top - 1, x + 250, top + lines.length * 12 + 2);
  };
  // Page 1: two passages, one that turns into the next column, and one the first parse did not find.
  const one = pdf.addPage(), two = pdf.addPage();
  for (const page of [one, two]) page.setSize(W, H);
  const alpha = prose("Alpha"), beta = prose("Beta"), extra = "Short note.";
  const head = "Gamma opens at the foot of the first column, and since the sentence is long it", tail = "continues at the top of the second column, where it says why the method works.";
  const at = { alpha: put(one, alpha, 40, 60), beta: put(one, beta, 40, 200), head: put(one, head, 40, 700), tail: put(one, tail, 320, 60), extra: put(one, extra, 320, 300), second: put(two, prose("Delta"), 40, 60) };
  const path = PathUtils.join(shots, "reparse.pdf");
  await IOUtils.write(path, Uint8Array.from(await pdf.save()));
  const text = (id, page_idx, bbox, value, more) => ({ id, type: "text", page_idx, bbox, text: value, ...more });
  // As 1.0.11 saved it: no labels, and a word read wrongly.
  const old = [text(0, 0, at.alpha, alpha), text(1, 0, at.beta, beta.replace("matters", "rnatters")), text(2, 0, at.head, head + " " + tail), text(3, 1, at.second, prose("Delta"))];
  const label = (item, block, more) => ({ ...item, label: "text", block, order: block, ...more });
  const fresh = [label(text(0, 0, at.alpha, alpha), 0), label(text(0, 0, at.beta, beta + " A sentence the first parse had missed is here as well, and it is not a short one."), 1),
    label(text(0, 0, at.head, head + " " + tail), 2, { group: 2 }), label(text(0, 0, at.tail, ""), 3, { group: 2, part: true }), label(text(0, 0, at.extra, extra), 4), label(text(0, 1, at.second, prose("Delta")), 0)];

  const complete = D.LLM.complete, parse = D.PaddleOCR.parse, asked = [], parses = [];
  D.LLM.complete = async (options) => {
    const content = options.messages[0].content, rows = JSON.parse(content.slice(content.indexOf("\n") + 1));
    asked.push(...rows.map((row) => row.source_text));
    return { content: JSON.stringify({ translations: rows.map((row) => ({ id: row.id, translation: `${row.source_text.split(" ")[0]}说明了为什么认真评价一个学习系统对依赖它的每个人都很重要，并给出理由，说明这种方法为何有效。` })) }) };
  };
  let answer = null;
  D.PaddleOCR.parse = async ({ filePath, pageCount }) => {
    parses.push(pageCount ?? filePath);
    const items = answer(pageCount);
    if (items instanceof Error) throw items;
    return { contentList: items.filter((item) => !item.part).map(({ id, ...item }) => item), markdown: "",
      rest: [{ page_idx: 0, bbox: [1, 1, 9, 9], label: "number", text: "1" }, ...items.filter((item) => item.part).map(({ id, type, ...item }) => item)] };
  };
  try {
    const item = await Zotero.Attachments.importFromFile({ file: Zotero.File.pathToFile(path), libraryID: Zotero.Libraries.userLibraryID });
    const zotero = await Zotero.Reader.open(item.id);
    await zotero._initPromise;
    const session = D.Session.forReader(zotero);
    await session.init();
    await raw(zotero._internalReader)._primaryView.initializedPromise;
    const fingerprint = Array.from(raw(raw(zotero._internalReader)._primaryView._iframeWindow).PDFViewerApplication.pdfDocument.fingerprints).join("/");
    const slot = "parse:" + D.RangeParser.layoutKey(), stored = () => D.Store.comparisonData(session.key, fingerprint, slot);
    await D.Store.saveComparisonData(session.key, fingerprint, slot, { version: 3, fallback: false, items: old });
    const reader = session.comparison ||= new D.ParallelReader(session);
    await reader.open(zotero._iframeWindow.document.querySelector(".dr-parallel-button"));
    await wait(() => reader.page?.units?.length, "page");
    await reader.translateBook();
    const shown = () => reader.page.units.filter((u) => u.translation || u.earlier), painted = () => reader.target.stage.textContent;
    check("the old layout is translated", reader.page.units.length && shown().length === reader.page.units.length, reader.page.units.map((u) => u.source.slice(0, 40)));
    const requests = asked.length;
    const ids = JSON.stringify((await stored()).items);
    check("opening an old parse changes nothing in it and parses nothing", JSON.stringify(old) === ids && !parses.length);

    const dialog = async (scope) => {
      await wait(() => !reader.retranslateButton.disabled, "ready");
      reader.retranslateButton.click();
      const panel = reader.optionsDialog, again = panel.querySelector('[name="reparse"]');
      panel.querySelector('[name="scope"]').value = scope;
      panel.querySelector('[name="scope"]').dispatchEvent(new (reader.doc.defaultView.Event)("change", { bubbles: true }));
      check("the dialog offers to parse again: " + scope, again && !again.hidden && !again.disabled, again?.textContent);
      again.click();
      const note = panel.querySelector(".dr-options-status").textContent;
      check("it says what that costs, and starts nothing yet: " + scope, /解析额度/.test(note) && /不调用翻译模型/.test(note) && !reader.book, note);
      return { panel, again };
    };

    // The service fails: everything stays as it was.
    answer = () => new Error("PaddleOCR HTTP 503");
    let { panel, again } = await dialog("all");
    again.click();
    await wait(() => parses.length === 1 && !reader.book, "failed parse");
    check("a failed parse leaves the layout and the text", JSON.stringify((await stored()).items) === ids && shown().length === reader.page.units.length && /仍使用原来的版面/.test(reader.status.textContent), reader.status.textContent);
    panel.querySelector('[name="close"]').click();
    await wait(() => !reader.optionsDialog, "closed");

    answer = () => fresh;
    ({ panel, again } = await dialog("all"));
    again.click();
    await wait(() => parses.length === 2 && !reader.book, "parse");
    panel.querySelector('[name="close"]').click();
    await wait(() => !reader.optionsDialog, "closed");
    const units = reader.page.units, unit = (start) => units.find((u) => u.source.startsWith(start));
    E2E.result.after = units.map((u) => [u.source.slice(0, 30), u.placed, !!u.translation, u.earlier ? (u.earlier.stale ? "stale" : "near") : ""]);
    check("no model was called", asked.length === requests, asked.slice(requests));
    check("a passage that reads the same keeps its translation", unit("Alpha")?.translation);
    check("a passage that changed shows its old text until it is redone", !unit("Beta").translation && unit("Beta").earlier?.stale && painted().replace(/\s/gu, "").includes("Beta说明了"), [E2E.result.after, painted().slice(0, 600)]);
    check("only the passage nobody had found is still in the original", units.filter((u) => !u.translation && !u.earlier).map((u) => u.source).join() === extra, E2E.result.after);
    check("the status counts what is left", /待译 1 处|是新的或有变化/.test(reader.status.textContent), reader.status.textContent);
    const saved = await stored();
    check("labels and the blocks left out are saved with the parse", saved.items.every((i) => i.label) && saved.rest?.[0]?.label === "number");

    await wait(() => !reader.pageButton.disabled, "page button");
    await reader.translatePage();
    const done = () => reader.page.units.every((u) => u.translation || (u.earlier && !u.earlier.stale));
    await wait(done, "rest");
    const sent = asked.slice(requests);
    check("translating the page asks for the changed and the new passage only", sent.length === 2 && sent.some((s) => s.startsWith("Beta")) && sent.includes(extra), sent);

    // One page: the other one's layout is not touched.
    answer = () => fresh.filter((i) => i.page_idx === 0);
    const second = JSON.stringify((await stored()).items.filter((i) => i.page_idx === 1)), before = asked.length;
    ({ panel, again } = await dialog("current"));
    again.click();
    await wait(() => parses.length === 3 && !reader.book, "one page");
    panel.querySelector('[name="close"]').click();
    const layoutNow = await stored(), now = layoutNow.items;
    check("one page is uploaded and replaced, the rest stays", parses[2] === 1 && JSON.stringify(now.filter((i) => i.page_idx === 1)) === second && now.filter((i) => i.page_idx === 0).length === 4 && layoutNow.rest.filter((i) => i.part && i.page_idx === 0).length === 1 &&
      new Set(now.map((i) => i.id)).size === now.length, [parses, now.map((i) => [i.id, i.page_idx])]);
    check("its translations are all still there, without a request", done() && asked.length === before);
    reader.close();
    E2E.result.ok = true;
  } finally {
    D.LLM.complete = complete;
    D.PaddleOCR.parse = parse;
  }
};
