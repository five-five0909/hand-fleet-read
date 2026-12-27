/* Changing the model never touches the translation on the page; only "Retranslate" starts a new edition, and the old one stays.
 * Run: E2E_SKIP_SERVICES=1 scripts/e2e.sh test/e2e/editionSwitch.js (generates its own PDF, no real model) */
/* global E2E, Zotero, ChromeUtils, Components, IOUtils, PathUtils, setTimeout */

E2E.run = async function () {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const wait = async (fn, label, seconds = 15) => {
    for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(40)) if (await fn()) return;
    throw Error("timeout: " + label);
  };
  const started = Date.now();
  const check = (name, ok, detail) => {
    E2E.result.steps.push({ name, ok: !!ok, at: Math.round((Date.now() - started) / 100) / 10, ...(detail === undefined ? {} : { detail }) });
    if (!ok) throw Error(name);
  };
  await wait(() => Zotero.DeepRead?.prefPaneID, "plugin");
  let D = Zotero.DeepRead;
  D.bilingual = (zh) => zh;
  const win = Zotero.getMainWindow(), shots = E2E.env("DEEPREAD_E2E_SHOTS");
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
  const MODELS = ["model-a", "model-b", "model-c"];
  D.prefs.set("parser.provider", "paddleocr");
  D.prefs.set("cache.separateModels", true);
  D.prefs.set("reading.prefetchNext", false);
  D.prefs.set("llm.models", JSON.stringify(MODELS));
  D.prefs.set("llm.model", "model-a");

  // Four pages with two passages each. A passage is named by its first word.
  const words = ["Apple", "Bread", "Cloud", "Drift", "Eagle", "Flame", "Grape", "House"];
  const texts = words.map((word) => `${word} explains why the careful evaluation of a learning system matters to everyone who relies on it.`);
  const pdf = await D.ParallelPDF.create(), roman = await pdf.embedFont("Times-Roman"), boxes = [];
  for (let i = 0; i < 4; i++) {
    const page = pdf.addPage();
    page.setSize(500, 700);
    [0, 1].forEach((n) => {
      const top = 600 - n * 200, lines = [""];
      for (const word of texts[i * 2 + n].split(" ")) {
        if ((lines.at(-1) + " " + word).length > 60) lines.push("");
        lines[lines.length - 1] = (lines.at(-1) + " " + word).trim();
      }
      lines.forEach((line, k) => page.drawText(line, { x: 60, y: top - k * 16, size: 12, font: roman }));
      boxes.push([120, (700 - top - 12) / 0.7, 900, (700 - top + (lines.length - 1) * 16 + 5) / 0.7]);
    });
  }
  const path = PathUtils.join(shots, "editions.pdf");
  await IOUtils.write(path, Uint8Array.from(await pdf.save()));
  const item = await Zotero.Attachments.importFromFile({ file: Zotero.File.pathToFile(path), libraryID: Zotero.Libraries.userLibraryID });
  const raw = (value) => Components.utils.waiveXrays(value);

  // The stand-in model signs its answers, so that the page shows which one wrote what.
  const asked = [], pageDone = [];
  let gate = null;
  const answers = (complete) => async (options) => {
    if (/canonical translation/u.test(options.system)) { return { content: '{"terms":[]}' }; }
    const text = options.messages[0].content, rows = JSON.parse(text.slice(text.indexOf("\n") + 1));
    const model = (options.config || D.prefs.llmConfig()).model;
    asked.push(...rows.map((row) => ({ word: String(row.source_text).split(" ")[0], model })));
    await sleep(30);
    if (gate) await gate(rows, model);
    if (options.signal?.aborted) throw Object.assign(new Error("Aborted"), { name: "AbortError" });
    return { content: JSON.stringify({ translations: rows.map((row) => ({ id: row.id, translation: `${row.source_text.split(" ")[0]}由${model}译出，说明为什么认真评价学习系统对依赖它的人很重要。` })) }) };
  };
  D.LLM.complete = answers();
  const sent = () => asked.map((r) => r.word + ":" + r.model.slice(-1)).sort().join();

  let zotero, session, c, fingerprint;
  const open = async () => {
    zotero = await Zotero.Reader.open(item.id);
    await zotero._initPromise;
    session = D.Session.forReader(zotero);
    await session.init();
    await raw(zotero._internalReader)._primaryView.initializedPromise;
    fingerprint = Array.from(raw(raw(zotero._internalReader)._primaryView._iframeWindow).PDFViewerApplication.pdfDocument.fingerprints).join("/");
    const layout = "parse:" + D.RangeParser.layoutKey();
    if (!(await D.Store.comparisonData(session.key, fingerprint, layout)))
      await D.Store.saveComparisonData(session.key, fingerprint, layout, { version: 3, fallback: false,
        items: texts.map((text, i) => ({ type: "text", page_idx: i >> 1, bbox: boxes[i], text })) });
    session.comparison ||= new D.ParallelReader(session);
    c = session.comparison;
    if (!c.root) await c.open(zotero._iframeWindow.document.querySelector(".dr-parallel-button"));
    await wait(() => c.page?.units?.length === 2, "page");
  };
  const reopen = async () => { c.close(false); await sleep(200); await open(); };
  const idle = () => wait(() => !c.book && !c.pageJob && !c.page?.busy, "job finished");
  // The renderer puts thin spaces between Latin and Chinese.
  const blocks = (stage) => [...stage.querySelectorAll(".dr-parallel-text")].map((b) => b.textContent.replace(/\s+/gu, ""));
  /** What stands on the paper, per page: the letters of the models, "?" for a passage in English, "!" for a corrected one. */
  const onPage = async (index) => {
    await c.showPage(index);
    await wait(() => c.pageIndex === index && c.surface?.page?.units?.length === 2, "page " + index);
    const { stage } = c.surface.target;
    const read = () => [0, 1].map((n) => {
      const text = blocks(stage).find((t) => t.includes(words[index * 2 + n]));
      return !text ? "?" : /亲手校过/u.test(text) ? "!" : /由model-(.)/u.exec(text)?.[1] || "?";
    }).join("");
    // Painting waits for the page's bitmap; nothing may be missing after that.
    let now = read();
    for (let i = 0; i < 8 && (now.includes("?") || now !== (await sleep(40), read())); i++) { await sleep(60); now = read(); }
    return now;
  };
  const paper = async () => { const list = []; for (let i = 0; i < 4; i++) list.push(await onPage(i)); await c.showPage(0); return list.join(" "); };
  const rowsIn = async (suffix) => {
    const list = [];
    for (let i = 0; i < 4; i++) {
      const data = await D.Store.comparisonData(session.key, fingerprint, `page:${i}:zh${suffix}`);
      list.push((data?.translations ?? data ?? []).map((row) => `${words.find((w) => row.text.includes(w))}:${row.manual ? "!" : /由model-(.)/u.exec(row.text)?.[1]}`).sort().join());
    }
    return list.join(" ");
  };
  const pickModel = (value) => {
    const { Event } = Components.utils.unwaiveXrays(c.doc.defaultView);
    c.modelPick.value = value;
    c.modelPick.dispatchEvent(new Event("change", { bubbles: true }));
  };
  const editionBox = () => c.root.querySelector(".dr-parallel-edition");
  const editionPick = () => editionBox()?.querySelector("select");
  const pickEdition = async (label) => {
    const select = editionPick(), { Event } = Components.utils.unwaiveXrays(c.doc.defaultView);
    select.value = [...select.options].find((o) => o.textContent.includes(label)).value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
    await wait(() => !c.switching && c.cacheSuffix === select.value, "edition " + label);
  };
  const unit = (word) => c.page.units.find((u) => u.source.includes(word));

  try {
    // ---- 1. Another model: nothing changes, nothing is sent -----------------------------------
    await open();
    check("the paper opens in one edition", c.cacheMode && !editionBox()?.checkVisibility?.());
    await c.translateBook([0, 1]);
    const first = c.cacheSuffix;
    { const now = await paper(); check("two pages are translated", now === "aa aa ?? ??", now); }
    await c.reviseTranslation(await (async () => { await onPage(1); return c.page; })(), unit("Drift"), "Drift是我亲手校过的一句，说明为什么认真评价学习系统很重要。");
    await c.showPage(0);
    asked.length = 0;
    pickModel("model-b");
    await sleep(900);
    check("another model leaves every word on the page and sends nothing", (await paper()) === "aa a! ?? ??" && !asked.length, { paper: await paper(), sent: sent() });
    pickModel("model-a");
    await sleep(120);
    pickModel("model-b");
    await sleep(120);
    check("the status says what the new model is for", /之后的翻译用 model-b；已有译文不变，想重译请点「重新翻译…」/.test(c.status.textContent), c.status.textContent);
    D.prefs.useModel("model-b", { effort: "high" });
    D.prefs.set("translation.promptPreset", "faithful");
    await sleep(900);
    check("neither do the reasoning level and the prompt, changed in the settings", (await paper()) === "aa a! ?? ??" && !asked.length, sent());
    await reopen();
    await sleep(300);
    { const now = await paper(); check("the same after closing and opening again", now === "aa a! ?? ??" && !asked.length && !editionBox()?.checkVisibility?.(), now); }

    // ---- 2. Filling in ------------------------------------------------------------------------
    let release;
    gate = async () => { if (!release) await new Promise((r) => { release = r; }); };
    D.prefs.set("reading.prefetchNext", true);
    c.autoEnabled = true;
    const ahead = c.prefetchNextPage(2);
    await wait(() => release, "the next page is translated ahead");
    pickModel("model-c");
    await sleep(200);
    release();
    await ahead;
    c.autoEnabled = false;
    gate = null;
    D.prefs.set("reading.prefetchNext", false);
    check("a page translated ahead is finished with the model it began with", sent() === "Eagle:b,Flame:b" && c.modelPick.value === "model-c", sent());
    pickModel("model-b");
    c.bookButton.click();
    await wait(() => c.book, "whole paper started");
    await idle();
    check("translating the paper asks for the missing passages only, with the new model", sent() === "Eagle:b,Flame:b,Grape:b,House:b", sent());
    { const now = await paper(); check("they join the edition on the page", now === "aa a! bb bb" && c.cacheSuffix === first, now); }
    const saved = await D.Store.comparisonData(session.key, fingerprint, "page:2:zh" + first);
    check("each passage remembers its model", (saved.translations ?? saved).every((row) => row.by === "model-b"), (saved.translations ?? saved).map((r) => r.by));
    check("one edition needs no extra control", !editionBox()?.checkVisibility?.());
    asked.length = 0;

    // ---- 3. Retranslating, stopped halfway ----------------------------------------------------
    const before = await rowsIn(first);
    let seen = "";
    release = null;
    // The first page is answered, the others have to wait for the Stop button.
    D.prefs.set("llm.concurrency", 1);
    gate = async (rows) => { if (!/Apple|Bread/.test(rows[0].source_text)) await new Promise((r) => { release = r; }); };
    const run = c.translateBook([0, 1, 2, 3], { restart: true });
    await wait(() => release, "second page is asked for");
    seen = await (async () => { await c.native.ensure(1); await sleep(300); return [0, 1].map((i) => blocks(c.native.pages.get(i).target.stage).map((t) => t.slice(0, 16)).join("|")); })();
    check("pages that wait for the new model keep the old text", /model-b.*model-b/.test(seen[0]) && /model-a/.test(seen[1]) && /亲手校过/.test(seen[1]), seen);
    c.book.abort();
    release();
    gate = null;
    await run;
    await idle();
    const second = c.cacheSuffix;
    check("stopping leaves a new edition over a complete old one", second !== first && (await rowsIn(first)) === before && (await paper()) === "bb a! bb bb", { paper: await paper(), old: await rowsIn(first), fresh: await rowsIn(second) });
    check("nothing of the old edition is saved in the new one", /^Apple:b,Bread:b\s*$/.test(await rowsIn(second)), await rowsIn(second));
    await wait(() => editionBox()?.checkVisibility(), "edition control");
    check("now there is a choice of editions", editionPick().options.length === 2 && editionPick().value === second, [...editionPick().options].map((o) => o.textContent));
    await snapshot("editions-toolbar");

    // ---- 4. Continuing, also after closing ----------------------------------------------------
    await reopen();
    check("the half finished edition opens again without a gap", c.cacheSuffix === second && (await paper()) === "bb a! bb bb", await paper());
    await onPage(1);
    await c.reviseTranslation(c.page, unit("Cloud"), "Cloud也是我亲手校过的一句，说明为什么认真评价学习系统很重要。");
    check("a passage shown from the old edition can be corrected", (await onPage(1)) === "!!" && /Cloud:!/.test(await rowsIn(second)) && (await rowsIn(first)) === before, await rowsIn(second));
    await c.reviseTranslation(c.page, unit("Cloud"), "", true);
    check("undoing that brings the old edition's text back and leaves the passage to do", (await onPage(1)) === "a!" && !unit("Cloud").translation, await onPage(1));
    await c.showPage(0);
    asked.length = 0;
    c.bookButton.click();
    await wait(() => c.book, "whole paper started");
    await idle();
    check("going on asks for the rest only, and never for a corrected passage", sent() === "Cloud:b,Eagle:b,Flame:b,Grape:b,House:b", sent());
    { const now = await paper(); check("the correction stays on the page", now === "bb b! bb bb", now); }

    // ---- 5. Switching editions ----------------------------------------------------------------
    asked.length = 0;
    await pickEdition("model-a");
    check("the first edition is back, nothing is sent", c.cacheSuffix === first && (await paper()) === "aa a! bb bb" && !asked.length, { paper: await paper(), sent: sent() });
    await pickEdition("model-b");
    check("and forward again", c.cacheSuffix === second && (await paper()) === "bb b! bb bb" && !asked.length, await paper());
    await pickEdition("model-a");
    await reopen();
    check("the choice is remembered", c.cacheSuffix === first && (await paper()) === "aa a! bb bb", await paper());

    // ---- 6. Another model while a job runs ----------------------------------------------------
    pickModel("model-c");
    await sleep(120);
    release = null;
    gate = async () => { if (!release) await new Promise((r) => { release = r; }); };
    const job = c.translateBook([1], { restart: true });
    await wait(() => release, "job is running");
    check("the model can be chosen while a job runs", !c.modelPick.disabled);
    pickModel("model-a");
    await sleep(400);
    check("the job goes on and the choice stays", !!c.book && c.modelPick.value === "model-a" && /model-c/.test(c.jobNote.textContent) && /model-a/.test(c.jobNote.textContent), c.jobNote?.textContent);
    await snapshot("editions-running");
    release();
    await job;
    check("the job ends with the model it began with", sent() === "Cloud:c" && (await onPage(1)) === "c!", sent());
    check("the note is gone", c.jobNote.hidden);
    const third = c.cacheSuffix;
    check("only one page was redone, the others keep their text", third !== first && (await paper()) === "aa c! bb bb", await paper());
    asked.length = 0;
    await c.translateBook();
    await onPage(2);
    await c.translatePage();
    check("pages nobody asked to redo are not paid for again", !asked.length && (await paper()) === "aa c! bb bb", sent());

    // ---- 7. Redoing an edition with its own model ----------------------------------------------
    await pickEdition("model-b");
    D.prefs.useModel("model-b");
    await sleep(200);
    await onPage(1);
    await c.reviseTranslation(c.page, unit("Cloud"), "Cloud也是我亲手校过的一句，说明为什么认真评价学习系统很重要。");
    asked.length = 0;
    await c.translateBook([0, 1], { restart: true });
    check("the same model replaces its own edition, with a backup", c.cacheSuffix === second && (await D.Store.hasComparisonBackup(session.key, fingerprint, "page:0:zh" + second)), c.cacheSuffix);
    check("corrected passages survive that too", sent() === "Apple:b,Bread:b" && (await paper()) === "bb !! bb bb" && /Cloud:!/.test(await rowsIn(second)), { sent: sent(), paper: await paper(), rows: await rowsIn(second) });
    check("the first edition was never touched", (await rowsIn(first)) === before, await rowsIn(first));

    // ---- 8. One passage, and proofreading, where an older edition is shown -----------------------
    await pickEdition("model-c");
    check("corrections hold in every edition", (await paper()) === "aa !! bb bb", await paper());
    pickModel("model-b");
    asked.length = 0;
    await onPage(0);
    const surface = c.native.pages.get(0);
    await D.PassageMenu.translate(c, { surface, unit: unit("Bread") });
    check("one passage goes into the edition on the page", sent() === "Bread:b" && c.cacheSuffix === third && (await onPage(0)) === "ab" && /^Bread:b /.test(await rowsIn(third)), await rowsIn(third));
    await c.showPage(0);
    D.TranslationReview.open(c);
    { const list = c.reviewDialog.querySelectorAll("[name=passage] option"), draft = c.reviewDialog.querySelector("[name=translation]").value;
      check("proofreading lists the older text as well", list.length === 2 && /Apple由model-a/.test(draft), draft); }
    c.reviewDialog.close();

    // ---- 9. A retranslation from the task list, stopped and taken up again ------------------------
    D.prefs.set("translation.promptPreset", "fluent");
    pickModel("model-a");
    await sleep(200);
    asked.length = 0;
    release = null;
    gate = async (rows) => { if (!/Apple|Bread/.test(rows[0].source_text)) await new Promise((r) => { release = r; }); };
    const since = Date.now(), redone = new Set(), stop = new win.AbortController();
    const queued = c.runBackgroundBook({ restart: true, since, signal: stop.signal, onPage: (i) => redone.add(i) }).catch((error) => error);
    await wait(() => release && redone.has(0), "first page of the background run");
    stop.abort();
    release();
    gate = null;
    await queued;
    await idle();
    const fourth = c.cacheSuffix;
    check("stopped in the background: a new edition, nothing in English", ![first, second, third].includes(fourth) && (await paper()) === "aa !! bb bb", { paper: await paper(), rows: await rowsIn(fourth) });
    // Meanwhile the reader looks at another edition and at another model.
    await pickEdition("model-c");
    pickModel("model-c");
    c.close(false);
    asked.length = 0;
    pageDone.length = 0;
    const result = await c.runBackgroundBook({ restart: true, since, redone, onPage: (i) => pageDone.push(i) });
    check("taken up again it asks for the rest only, in its own edition", sent() === "Eagle:c,Flame:c,Grape:c,House:c" && c.cacheSuffix === fourth && result.status === "done", { sent: sent(), result, rows: await rowsIn(fourth) });
    await open();
    check("and that edition is on the page", (await paper()) === "aa !! cc cc", await paper());

    // ---- 10. A second tab of the same paper -------------------------------------------------------
    const other = await Zotero.Reader.open(item.id, null, { allowDuplicate: true, openInBackground: false });
    if (other && other !== zotero) {
      await other._initPromise;
      const twin = D.Session.forReader(other);
      await twin.init();
      await raw(other._internalReader)._primaryView.initializedPromise;
      twin.comparison ||= new D.ParallelReader(twin);
      await twin.comparison.open(other._iframeWindow.document.querySelector(".dr-parallel-button"));
      await wait(() => twin.comparison.page?.units?.length === 2, "second tab");
      await twin.comparison.selectEdition(first);
      check("each tab keeps the edition it shows", twin.comparison.cacheSuffix === first && c.cacheSuffix === fourth);
      twin.comparison.close(false);
      other.close();
      await sleep(300);
      win.Zotero_Tabs.select(zotero.tabID);
      asked.length = 0;
      await onPage(0);
      await D.PassageMenu.translate(c, { surface: c.native.pages.get(0), unit: unit("Apple") });
      check("and writes into that one", sent() === "Apple:c" && /Apple:c/.test(await rowsIn(fourth)) && (await rowsIn(first)) === before, { sent: sent(), rows: await rowsIn(fourth) });
    } else E2E.result.steps.push({ name: "a second tab could not be opened here", ok: true });

    // ---- 11. One cache for all --------------------------------------------------------------------
    const kept = [await rowsIn(first), await rowsIn(second), await rowsIn(third), await rowsIn(fourth)].join("|");
    D.prefs.set("cache.separateModels", false);
    await wait(() => c.cacheMode === false && c.page?.units?.length === 2, "one cache");
    await sleep(300);
    asked.length = 0;
    check("with one cache there is no choice and nothing in English", !editionBox()?.checkVisibility() && c.cacheSuffix === "" && !(await paper()).includes("?") && !asked.length, await paper());
    await c.translateBook([1, 2], { restart: true });
    check("retranslating replaces the text, keeps a backup and the corrections", c.cacheSuffix === "" && sent() === "Eagle:c,Flame:c" && (await onPage(1)) === "!!" && (await onPage(2)) === "cc" && (await D.Store.hasComparisonBackup(session.key, fingerprint, "page:2:zh")), { sent: sent(), paper: await paper() });
    D.prefs.set("cache.separateModels", true);
    await wait(() => c.cacheMode === true && c.page?.units?.length === 2, "editions again");
    await sleep(300);
    const now = [await rowsIn(first), await rowsIn(second), await rowsIn(third), await rowsIn(fourth)].join("|");
    check("all editions are still there", now === kept, { kept, now });

    // ---- 12. A correction taken back, where it was made and where it is only shown ----------------
    if (c.cacheSuffix !== first) await c.selectEdition(first);
    check("both corrections show in the first edition", (await onPage(1)) === "!!");
    await c.reviseTranslation(c.page, unit("Cloud"), "", true);
    check("undone where it is only shown: this edition's own text is back", (await onPage(1)) === "a!" && /Cloud:a/.test(await rowsIn(first)), await rowsIn(first));
    await c.reviseTranslation(c.page, unit("Drift"), "", true);
    check("undone where it was made", (await onPage(1)) === "aa", await onPage(1));
    await c.selectEdition(second);
    check("that reaches the other editions, and each keeps its own corrections", (await onPage(1)) === "!a", await onPage(1));

    // ---- 13. A background retranslation that still looks in the cloud when the view is opened ------
    const { enabled, opened } = D.AutoSync;
    c.close(false);
    c = session.comparison = new D.ParallelReader(session);
    D.prefs.set("translation.promptPreset", "fluent");
    D.prefs.set("llm.model", "model-b");
    const waiting = [], arrived = () => waiting.splice(0).forEach((go) => go());
    D.AutoSync.enabled = () => true;
    D.AutoSync.opened = () => new Promise((r) => { waiting.push(r); });
    release = null;
    gate = async () => { if (!release) await new Promise((r) => { release = r; }); };
    const halt = new win.AbortController(), late = c.runBackgroundBook({ restart: true, since: Date.now(), signal: halt.signal }).catch((error) => error);
    await wait(() => waiting.length, "looking in the cloud");
    await c.open(zotero._iframeWindow.document.querySelector(".dr-parallel-button"));
    const seenPages = () => [...c.native.pages.values()].filter((surface) => surface.page?.units?.length);
    await wait(() => seenPages().length, "a page behind the background run");
    check("a view opened meanwhile shows the edition chosen last", c.cacheSuffix === second && seenPages().every(({ page }) => page.suffix === second), c.cacheSuffix);
    arrived();
    let ended = null;
    late.then((result) => { ended = String(result?.stack || JSON.stringify(result)); });
    await wait(() => release || ended, "the background run translates");
    check("the background run is under way", !ended, ended);
    await wait(() => seenPages().length, "pages of the new edition");
    const fifth = c.cacheSuffix;
    check("then the pages follow into the new edition, with the old text", ![first, second, third, fourth].includes(fifth) &&
      seenPages().every(({ page }) => page.suffix === fifth && page.units.every((u) => u.translation || u.earlier)), seenPages().map(({ page }) => [page.index, page.suffix === fifth, page.units.map((u) => !!(u.translation || u.earlier))]));
    halt.abort();
    release();
    gate = null;
    await late;
    Object.assign(D.AutoSync, { enabled, opened });
    await idle();
    await wait(() => c.page?.units?.length === 2, "page after the background run");
    check("nothing turned English", !(await paper()).includes("?"), await paper());

    // ---- 14. One cache: Zotero ends right after a page was emptied ----------------------------------
    D.prefs.set("cache.separateModels", false);
    await wait(() => c.cacheMode === false && c.page?.units?.length === 2, "one cache again");
    pickModel("model-b");
    await onPage(3);
    await c.reviseTranslation(c.page, unit("Grape"), "Grape是我亲手校过的一句，说明为什么认真评价学习系统很重要。");
    const plainPage = await onPage(3);
    await c.resetPage(fingerprint, "zh", 3, { backup: true });
    const newSession = async () => { c.close(false); session.comparison = null; await sleep(100); await open(); };
    await newSession();
    asked.length = 0;
    check("the page still shows its old text", (await onPage(3)) === plainPage && plainPage[0] === "!" && !asked.length, { was: plainPage, is: await onPage(3) });
    c.bookButton.click();
    await wait(() => c.book, "whole paper started");
    await idle();
    check("going on translates the rest and keeps the correction", sent() === "House:b" && (await onPage(3)) === "!b" && /Grape:!,House:b/.test(await rowsIn("")), { sent: sent(), rows: await rowsIn("") });
    await c.translateBook([3], { restart: true });
    check("also through the next retranslation", (await onPage(3)) === "!b" && /Grape:!/.test(await rowsIn("")), await rowsIn(""));

    // ---- 15. A passage that failed the checks, corrected by hand ------------------------------------
    { const u = unit("House"), { page } = c;
      Object.assign(u, { translation: u.source, retainedOriginal: true, review: "placeholders" });
      page.saved = await D.Store.mergeComparisonTranslations(session.key, fingerprint, "page:3:zh", D.ParallelPage.records([u]), page.saved);
      await c.reviseTranslation(page, u, "House是我亲手校过的一句，说明为什么认真评价学习系统很重要。");
      check("a corrected passage needs no more checking", !u.review && !c.reviewSpots().length, u.review); }
    await newSession();
    await onPage(3);
    asked.length = 0;
    await c.translatePage();
    check("and Translate page leaves it alone", !asked.length && (await onPage(3)) === "!!" && !unit("House").review, { sent: sent(), page: await onPage(3) });
    await c.reviseTranslation(c.page, unit("House"), "", true);
    check("undoing it brings the mark back", unit("House").review === "placeholders" && unit("House").retainedOriginal);
    await c.reviseTranslation(c.page, unit("House"), "House是我亲手校过的一句，说明为什么认真评价学习系统很重要。");
    D.prefs.set("cache.separateModels", true);
    await wait(() => c.cacheMode === true && c.page?.units?.length === 2, "editions at the end");
    await sleep(200);
    const last = c.cacheSuffix, end = await paper();

    // ---- 16. The plugin starts again ------------------------------------------------------------
    c.close(false);
    const { AddonManager } = ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");
    const addon = await AddonManager.getAddonByID("deepread@lsy-aia.github.io");
    await addon.disable();
    await wait(() => !Zotero.DeepRead, "plugin stopped");
    await addon.enable();
    await wait(() => Zotero.DeepRead?.prefPaneID, "plugin after restart");
    D = Zotero.DeepRead;
    D.bilingual = (zh) => zh;
    D.LLM.complete = answers();
    asked.length = 0;
    await sleep(500);
    await open();
    await wait(() => editionBox()?.checkVisibility(), "editions after restart");
    check("after a restart everything is still there", c.cacheSuffix === last && (await paper()) === end && editionPick().options.length >= 4 && !asked.length, { paper: await paper(), sent: sent() });
  } finally {
    await snapshot("editions-end").catch(() => {});
  }
};
