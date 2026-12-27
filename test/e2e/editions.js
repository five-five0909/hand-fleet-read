/* Editions of a translation in a real Zotero: its database, preferences and outline sidebar. No model is called. */
E2E.run = async function () {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const check = (name, ok, detail) => { E2E.result.steps.push({ name, ok: !!ok, ...(detail === undefined ? {} : { detail }) }); if (!ok) throw Error(name); };
  const wait = async (fn, label) => { for (const end = Date.now() + 15000; Date.now() < end; await sleep(40)) if (await fn()) return; throw Error("timeout: " + label); };
  await wait(() => Zotero.DeepRead?.prefPaneID, "plugin");
  const D = Zotero.DeepRead, E = D.Editions, S = D.Store, set = (key, value) => D.prefs.set(key, value);
  D.LLM.isConfigured = () => true;
  set("parser.provider", "builtin");
  set("cache.separateModels", true);
  set("llm.models", '["fake","second"]');

  const parent = new Zotero.Item("journalArticle");
  parent.setField("title", "A paper with several editions of its translation");
  parent.setField("DOI", "10.1234/editions");
  await parent.saveTx();
  const add = () => Zotero.Attachments.importFromFile({ file: Zotero.File.pathToFile(E2E.env("DEEPREAD_E2E_PDF")), parentItemID: parent.id });
  const item = await add(), copy = await add();
  const reader = await Zotero.Reader.open(item.id);
  await reader._initPromise;
  const session = D.Session.forReader(reader);
  await session.init();
  const { pdfDocument } = Components.utils.waiveXrays(session.view._iframeWindow).PDFViewerApplication, FP = Array.from(pdfDocument.fingerprints).join("/"), count = pdfDocument.numPages;

  // What 1.0.11 saved with two reasoning efforts and another model.
  const cfg = D.prefs.llmConfig();
  const old = async (model, ...effort) => ":profile:" + await D.ParallelExport.digest(JSON.stringify([cfg.baseURL, model, cfg.temperature, cfg.jsonMode, "", ...effort]));
  const first = await old("fake", "high"), second = await old("second");
  const row = (text) => [{ identity: JSON.stringify(["Introduction", "Introduction", [0, 0, 1, 1], ""]), contract: '["Introduction",[]]', text }];
  for (let page = 0; page < count; page++) await S.saveComparisonData(session.key, FP, `page:${page}:zh${first}`, row("旧引言"));
  await S.saveComparisonData(session.key, FP, "page:0:zh" + second, row("另一个引言"));
  await S.markPages(session.key, FP, "zh", first, count, Object.fromEntries(Array.from({ length: count }, (_, i) => [i, 1])));
  await S.saveComparisonData(session.key, FP, D.Outline.slot("zh"), { v: D.Outline.VERSION, language: "zh", nodes: [{ t: "Introduction", n: "1", z: "模型写的标题", l: 1, p: 0, x: 10, y: 700 }] });

  await D.Papers.identify(session, FP); // as when the comparison opens
  const start = Date.now(), shown = await E.resolve(session, FP, "zh"), took = Date.now() - start;
  check("old translations are shown right after the update", shown === first && took < 500, { took });
  const list = await E.list(session, FP, "zh");
  check("they are named after the settings that made them", list.map((e) => e.model).join() === "fake,second" && list[0].effort === "high", list.map((e) => e.label));
  check("another attachment follows, by its item alone", await E.resolve({ key: D.util.attachmentKey(copy) }, "", "zh") === first);
  check("the queue calls it done", (await D.BatchQueue.inspectAttachment(item)).status === "done");

  const doc = reader._iframeWindow.document, titles = () => [...doc.querySelectorAll("#outlineView .title")].map((node) => node.textContent).join();
  const internal = Components.utils.waiveXrays(reader._internalReader);
  internal.toggleSidebar(true);
  internal.setSidebarView("outline");
  await wait(() => /旧引言/.test(titles()), "outline follows the edition");
  check("the outline reads like the page", true, titles());

  set("llm.modelOptions", '{"fake":{"effort":"low"}}');
  const same = await E.begin(session, FP, "zh");
  check("another effort stays in the same edition", same.suffix === first && same.base === null && await E.resolve(session, FP, "zh") === first);
  set("llm.model", "third");
  check("another model alone changes nothing", await E.resolve(session, FP, "zh") === first);
  const next = await E.begin(session, FP, "zh");
  check("retranslating starts one on top of the old", next.base === first && await E.resolve(session, FP, "zh") === next.suffix && next.suffix === await E.draft());
  check("half of it leaves the paper done", (await D.BatchQueue.inspectAttachment(item)).status === "done");
  await S.saveComparisonData(session.key, FP, "page:0:zh" + next.suffix, row("新引言"));
  await E.choose(session, FP, "zh", next.suffix);
  await wait(() => /新引言/.test(titles()), "outline follows the choice");
  await E.choose(session, FP, "zh", second);
  await wait(() => /另一个引言/.test(titles()), "outline follows an older edition");
  const names = (await E.list(session, FP, "zh")).map((e) => e.label);
  check("the new one has a name of its own", names.length === 3 && names.some((label) => label.startsWith("third")), names);
  const stats = await S.cacheStats(), exported = await S.exportCacheSnapshot();
  check("a choice is no page and is exported", stats.translatedPages === count + 2 && exported.rows.filter((r) => r.slot === "edition:zh").length === 1);
  check("with one cache for all it is as before", (set("cache.separateModels", false), await E.resolve(session, FP, "zh") === "" && (await E.begin(session, FP, "zh")).suffix === ""));
};
