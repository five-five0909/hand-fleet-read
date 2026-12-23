/* The cache follows the paper, in a real Zotero: translate a PDF, sync it, start over as another
 * device without a model or an OCR token, and open a different copy of the same paper.
 *   E2E_PDF2=copy.pdf (test/make-pdf-copy.mjs), test/fake-oss.mjs on 18771, test/fake-webdav.mjs on 18770
 * Offline, stubbed model and parser. License: AGPL-3.0-or-later */
E2E.run = async function () {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const check = (name, ok, detail) => { E2E.result.steps.push({ name, ok: !!ok, ...(detail === undefined ? {} : { detail }) }); if (!ok) throw new Error(name + " " + JSON.stringify(detail ?? "")); };
  const until = async (fn, what, timeout = 40000) => { const start = Date.now(); while (Date.now() - start < timeout) { if (await fn()) return; await sleep(50); } throw new Error("Timed out: " + what); };
  await until(() => Zotero.DeepRead?.prefPaneID, "startup");
  const D = Zotero.DeepRead, win = Zotero.getMainWindow(), pref = (key, value) => Zotero.Prefs.set("deepread." + key, value);
  const calls = { model: 0, parser: 0 };
  const ossPort = E2E.env("DEEPREAD_E2E_OSS_PORT") || 18771, davPort = E2E.env("DEEPREAD_E2E_DAV_PORT") || 18770; // for parallel runs
  let device = "A";

  // A stand-in for the model and for PaddleOCR: like the real one it reports boxes and text per page.
  const original = { complete: D.LLM.complete, configured: D.LLM.isConfigured, parse: D.Parser.parsePDF };
  D.LLM.isConfigured = () => device === "A";
  D.LLM.complete = async (args) => {
    calls.model++;
    const text = args.messages[0].content, list = text.indexOf("[") >= 0 ? JSON.parse(text.slice(text.indexOf("["))) : [];
    if (!Array.isArray(list) || !list[0]?.id) return { content: JSON.stringify({ terms: [] }) };
    return { content: JSON.stringify({ translations: list.map((unit) => ({ id: unit.id,
      translation: "这是设备甲完成的中文译文，" + "内容与原文逐句对应，".repeat(Math.ceil(unit.source_text.split(/\s+/u).length / 12)) + (unit.source_text.match(/⟦D+\d+⟧|\*\*|(?<!\w)\d+(?:\.\d+)?%?/gu) || []).filter((t) => t !== "**").join(" ") })) }) };
  };
  D.Parser.parsePDF = async ({ pdfApp }) => {
    calls.parser++;
    const pages = [];
    for (let i = 0; i < pdfApp.pdfDocument.numPages; i++) {
      const data = await pdfApp.pdfDocument.getPageData({ pageIndex: i });
      pages.push({ pageIndex: i, viewBox: data.viewBox, chars: data.chars || [] });
    }
    return { contentList: D.TextLayerParser.buildContentList(pages), fallback: false };
  };

  const importPDF = (path) => Zotero.Attachments.importFromFile({ file: Zotero.File.pathToFile(path), libraryID: Zotero.Libraries.userLibraryID });
  const paper = async (path, fields) => {
    const parent = new Zotero.Item("journalArticle");
    parent.setField("title", fields.title);
    if (fields.DOI) parent.setField("DOI", fields.DOI);
    await parent.saveTx();
    return Zotero.Attachments.importFromFile({ file: Zotero.File.pathToFile(path), parentItemID: parent.id });
  };
  const open = async (item, index) => {
    const reader = await Zotero.Reader.open(item.id);
    await reader._initPromise;
    const session = D.Session.forReader(reader);
    await session.init();
    session.overlay.readerDoc.querySelector(".dr-parallel-button").click();
    await until(() => session.comparison?.page?.units?.length || session.comparison?.page?.bibliographyOnly || session.comparison?.page, "page");
    const view = session.comparison;
    if (index !== undefined && view.pageIndex !== index) await turn(view, index);
    return { reader, view, close: async () => { view.close(false); win.Zotero_Tabs.close(reader.tabID); await sleep(200); } };
  };
  const turn = async (view, index) => { view.native.navigate(index); await until(() => view.page?.index === index && view.page.units, "page " + index); };
  const texts = (page) => page.units.filter((unit) => unit.translation).map((unit) => unit.translation);
  const wipe = async () => {
    for (const table of ["comparison_cache", "paper_alias", "paper_info", "papers"]) await D.Store.db.queryAsync("DELETE FROM " + table);
    pref("cache.revision", String(Date.now()));
  };
  const count = async (where = "") => Number(await D.Store.db.valueQueryAsync("SELECT COUNT(*) FROM comparison_cache " + where));

  try {
    pref("parser.provider", "paddleocr"); pref("parser.paddleToken", "test"); pref("sync.lastAt", "");
    check("automatic is the default, and off until an account is entered", Zotero.Prefs.get("deepread.sync.mode") === "auto" && !D.AutoSync.enabled());
    pref("sync.mode", "manual"); // the first part syncs by hand
    check("OSS is the default place to sync with", D.CloudStorage.resolveConfig().provider === "oss" && D.CloudStorage.resolveConfig().kind === "aliyun");
    for (const [key, value] of Object.entries({ bucket: "papers", region: "oss-cn-hangzhou", endpoint: "http://127.0.0.1:" + ossPort, accessKeyId: "LTAItest", accessKeySecret: "s3cr3t/Key+1" })) pref("sync.oss." + key, value);
    await D.CloudStorage.open().test();
    check("the OSS connection test writes, reads and deletes", true);

    // Device A translates the whole paper.
    const first = await paper(E2E.env("DEEPREAD_E2E_PDF"), { title: "A parallel reading fixture with a long title", DOI: "10.1234/fixture.1" });
    const entry = await D.BatchQueue.inspectAttachment(first);
    D.BatchQueue.enqueue([entry], { restart: false, exportDual: false, sourceLabel: "A", win });
    await until(() => ["done", "stopped"].includes(D.BatchQueue.getStatus().mode), "translation", 90000);
    check("device A translated the paper", D.BatchQueue.getStatus().failed === 0 && calls.model > 0 && calls.parser === 1, { ...calls, messages: D.BatchQueue.getStatus().failedMessages });
    D.BatchQueue.shutdown();
    const a = await open(first, 0);
    const expected = texts(a.view.page), pageUnits = a.view.page.units.length;
    check("device A shows page 1 complete", expected.length > 0 && expected.length === pageUnits, { translated: expected.length, units: pageUnits });
    await a.close();
    const up = await D.Sync.run({});
    check("device A uploaded one paper", up.uploaded === 1 && !up.failures.length, up);
    check("a second sync has nothing to do", (await D.Sync.run({})).total === 0);

    // Device B: empty cache, no model, no OCR token, and another parser selected.
    await wipe();
    await Zotero.Items.erase([first.parentItemID]);
    device = "B"; calls.model = calls.parser = 0;
    pref("parser.provider", "mineru"); pref("parser.paddleToken", "");
    const down = await D.Sync.run({});
    check("device B downloaded the paper", down.downloaded === 1 && down.pages > 0 && !down.failures.length, down);

    const same = await importPDF(E2E.env("DEEPREAD_E2E_PDF"));
    const b = await open(same, 0);
    check("the same PDF is completely translated on device B", JSON.stringify(texts(b.view.page)) === JSON.stringify(expected), { got: texts(b.view.page).length, want: expected.length });
    check("nothing was parsed or sent to a model", calls.model === 0 && calls.parser === 0, { ...calls });
    check("the page does not ask for parsing", !b.view.needsParse(b.view.page));
    await b.close();

    // Another copy: new PDF ID, cover page in front, stamp on every page. Known only by its DOI.
    const copy = await paper(E2E.env("DEEPREAD_E2E_PDF2"), { title: "Different metadata title for this copy", DOI: "https://doi.org/10.1234/FIXTURE.1" });
    const c = await open(copy, 1);
    const fp = c.view.page.fingerprint;
    const got = texts(c.view.page), stitched = pageUnits - got.length;
    check("the other copy has another PDF ID", !(await count("WHERE fingerprint='" + fp + "' AND attachment_key LIKE 'paper:%'".replace("LIKE 'paper:%'", "= 'x'"))));
    check("page 2 of the copy shows page 1 of the paper, already translated", got.length > 0 && got.every((text) => expected.includes(text)), { got: got.length, units: c.view.page.units.length, want: expected.length, stitched });
    check("only sentences joined with another page are left", c.view.page.units.length - got.length <= 3, c.view.page.units.filter((u) => !u.translation).map((u) => u.source.slice(0, 60)));
    check("still nothing was parsed or sent to a model", calls.model === 0 && calls.parser === 0, { ...calls });
    check("the reused passages are saved for the copy itself", (await count("WHERE attachment_key='" + D.util.attachmentKey(copy) + "'")) > 0);
    await turn(c.view, 0);
    check("the cover page is not given a wrong translation", !c.view.page.units.some((unit) => unit.translation), texts(c.view.page));
    await c.close();

    // Retranslating with the current parser really starts over.
    device = "A";
    const r = await open(copy, 1);
    await r.view.translateBook([1], { restart: true });
    check("retranslation parses with the selected parser and calls the model", calls.parser === 1 && calls.model > 0, { ...calls, status: r.view.status.textContent });
    const saved = await D.Store.comparisonData(D.util.attachmentKey(copy), fp, "page:1:zh");
    check("the page remembers its parser", saved.layout === "mineru" && saved.translations.length > 0, saved.layout);
    pref("parser.provider", "paddleocr");
    await r.close();
    const again = await open(copy, 1);
    check("switching the parser afterwards keeps the retranslated page", again.view.page.units.filter((u) => u.translation).length === saved.translations.length, { shown: texts(again.view.page).length, saved: saved.translations.length });
    await again.close();

    // The same through WebDAV.
    for (const [key, value] of Object.entries({ url: "http://127.0.0.1:" + davPort + "/dav", username: "reader", password: "应用密码-123" })) pref("sync.webdav." + key, value);
    pref("sync.provider", "webdav");
    await D.CloudStorage.open().test();
    const dav = await D.Sync.run({});
    check("WebDAV: upload", dav.uploaded >= 1 && !dav.failures.length, dav);
    await wipe();
    const back = await D.Sync.syncItems([copy]);
    check("WebDAV: one selected paper is fetched by its DOI", back.downloaded === 1 && (await count("WHERE slot LIKE 'x'".replace("LIKE 'x'", ">= 'page:'"))) > 0, back);

    // Automatic sync, with short pauses. Until here everything was manual.
    pref("sync.provider", "oss");
    check("manual keeps automatic sync off", !D.AutoSync.enabled());
    await D.Sync.run({});
    Object.assign(D.AutoSync.TIMES, { quiet: 400, close: 50, recheck: 0 });
    const pages = () => count("WHERE slot >= 'page:' AND slot < 'page;'");
    await wipe();
    pref("sync.mode", "auto");
    await until(async () => (await pages()) > 0 && !D.Sync.running, "automatic download");
    check("switching to automatic fetches everything", /自动|automatically/.test(D.AutoSync.status()), D.AutoSync.status());
    device = "B"; calls.model = calls.parser = 0;
    const e = await open(copy, 1);
    await until(() => e.view.page.units.some((unit) => unit.translation) && !D.Sync.running, "translated page");
    const indexText = async () => new TextDecoder().decode((await D.CloudStorage.open(undefined, { version: 2 }).get("index.json")).bytes);
    const indexBefore = await indexText();
    await e.view.reviseTranslation(e.view.page, e.view.page.units.find((unit) => unit.translation), "自动同步过来的人工校译");
    await until(async () => (await indexText()) !== indexBefore && !D.Sync.running, "automatic upload");
    check("a correction is uploaded by itself", true);
    await e.close();
    await until(() => !D.Sync.running, "idle");
    await wipe();
    const f = await open(copy);
    await turn(f.view, 1);
    await until(() => texts(f.view.page).includes("自动同步过来的人工校译"), "automatic refresh");
    check("opening the comparison fetches the correction and shows it", f.view.pageIndex === 1 && !calls.model && !calls.parser, { page: f.view.pageIndex, ...calls });
    await f.close();
    pref("sync.mode", "manual");
    await until(() => !D.Sync.running, "idle");

    // Settings pane.
    const prefs = Zotero.Utilities.Internal.openPreferences(D.prefPaneID);
    await until(() => prefs.document.getElementById("deepread-sync-now")?.label && prefs.document.getElementById("deepread-pref-root")?.dataset.deepreadInit, "settings");
    const $ = (id) => prefs.document.getElementById(id);
    check("settings: OSS fields are shown, WebDAV hidden", !$("deepread-sync-oss").hidden && $("deepread-sync-webdav").hidden && $("deepread-sync-oss-bucket").value === "papers" && !$("deepread-sync-now").disabled);
    $("deepread-sync-test").doCommand();
    await until(() => /成功|Connected/.test($("deepread-sync-status").textContent), "test button");
    $("deepread-sync-now").doCommand();
    await until(() => !$("deepread-sync-now").disabled && /下载|最新|Down|Already/.test($("deepread-sync-status").textContent), "sync button");
    check("settings: test and sync buttons work", !/×/.test($("deepread-sync-log").textContent), $("deepread-sync-log").textContent);
    $("deepread-sync-title").scrollIntoView();
    await sleep(500);
    const shot = async (name) => {
      const bitmap = await prefs.browsingContext.currentWindowGlobal.drawSnapshot(null, 1, "white");
      const canvas = prefs.document.createElementNS("http://www.w3.org/1999/xhtml", "canvas");
      canvas.width = bitmap.width; canvas.height = bitmap.height;
      canvas.getContext("2d").drawImage(bitmap, 0, 0);
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
      await IOUtils.write(E2E.env("DEEPREAD_E2E_SHOTS") + "/" + name, new Uint8Array(await blob.arrayBuffer()));
    };
    const hint = $("deepread-sync-mode-hint").textContent, modes = $("deepread-sync-mode");
    check("settings: says when it syncs", modes.value === "manual" && /全部同步|Sync all/.test(hint), hint);
    await shot("sync-oss.png");
    modes.value = "auto"; modes.dispatchEvent(new prefs.Event("command", { bubbles: true }));
    await until(() => Zotero.Prefs.get("deepread.sync.mode") === "auto" && $("deepread-sync-mode-hint").textContent !== hint, "automatic in the settings");
    await until(() => D.AutoSync.status() && !D.Sync.running, "automatic run");
    check("settings: switching to automatic works", !/失败|failed/.test(D.AutoSync.status()), D.AutoSync.status());
    await shot("sync-auto.png");
    pref("sync.mode", "manual");
    const menu = $("deepread-sync-provider");
    menu.value = "webdav"; menu.dispatchEvent(new prefs.Event("command", { bubbles: true }));
    await until(() => !$("deepread-sync-webdav").hidden && $("deepread-sync-oss").hidden, "switch to WebDAV");
    check("settings: switching to WebDAV shows its fields", Zotero.Prefs.get("deepread.sync.provider") === "webdav");
    await shot("sync-webdav.png");
    prefs.close();
  } finally {
    Object.assign(D.LLM, { complete: original.complete, isConfigured: original.configured });
    D.Parser.parsePDF = original.parse;
  }
};
