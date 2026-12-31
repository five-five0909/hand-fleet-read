/* The tabs of the user while papers are translated in the background: nothing is selected for them, and a tab
 * that Zotero has not loaded yet (all of them after a restart) can be translated and opened.
 * Needs the PDFs of `node test/build-task-pdfs.mjs DIR`: E2E_SKIP_SERVICES=1 DEEPREAD_E2E_DIR=DIR scripts/e2e.sh test/e2e/tabFocus.js */
/* global E2E, Zotero, PathUtils */
E2E.run = async function () {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn, label, ms = 20000) => { for (const s = Date.now(); ;) { let v; try { v = await fn(); } catch {} if (v) return v; if (Date.now() - s > ms) throw new Error("timed out: " + label); await sleep(40); } };
  await until(() => Zotero.DeepRead?.prefPaneID, "plugin");
  const D = Zotero.DeepRead, Q = D.BatchQueue, win = Zotero.getMainWindow(), doc = win.document, tabs = win.Zotero_Tabs;
  const check = (name, ok, data) => { E2E.result.steps.push({ name, ok: !!ok, data }); if (!ok) throw new Error(name + ": " + JSON.stringify(data)); };
  D.bilingual = (zh) => zh; // the wording checked below
  D.prefs.set("parser.provider", "builtin");
  D.prefs.set("llm.concurrency", 8);
  const configured = D.LLM.isConfigured, complete = D.LLM.complete;
  let delay = 700, status = 0;
  D.LLM.isConfigured = () => true;
  D.LLM.complete = async (options) => {
    await sleep(delay);
    if (status) throw Object.assign(new Error(`LLM HTTP ${status} : x`), { status, body: "x" });
    const text = options.messages[0].content;
    let rows = [];
    try { rows = JSON.parse(text.slice(text.indexOf("["))); } catch {}
    return { content: rows[0]?.source_text ? JSON.stringify({ translations: rows.map((r) => ({ id: r.id, translation: r.source_text.replace(/[A-Za-z]{3,}/gu, "译文") })) }) : JSON.stringify({ terms: [] }) };
  };
  D.Retry.DELAYS.fill(20);
  const papers = [];
  for (let i = 1; i <= 5; i++) papers.push(await Zotero.Attachments.importFromFile({ file: Zotero.File.pathToFile(PathUtils.join(E2E.env("DEEPREAD_E2E_DIR"), `paper${i}.pdf`)), libraryID: Zotero.Libraries.userLibraryID }));
  const tabOf = (item) => tabs._tabs.find((t) => t.data?.itemID === item.id);
  const add = async (...items) => { for (const item of items) Q.enqueue([await Q.inspectAttachment(item)], { win }); };
  const ended = () => until(() => Q.getStatus().mode === "done", "the end", 60000);
  const outcome = () => Q.tasks().map((t) => [t.title, t.state, t.pageDone + "/" + t.pageTotal, t.failure?.reason || ""]);
  const select = tabs.select;
  let selected = [];
  tabs.select = function (id, ...rest) { selected.push(id); return select.call(this, id, ...rest); };
  try {
    // 1. Papers start and end while the user reads another one.
    const mine = await Zotero.Reader.open(papers[4].id);
    await mine._initPromise;
    tabs.select("zotero-pane");
    D.prefs.set("tasks.parallel", 3);
    selected = [];
    await add(papers[0], papers[1]);
    await until(() => tabOf(papers[0]) || tabOf(papers[1]), "the first tab");
    tabs.select(mine.tabID);
    await add(papers[2]);
    await ended();
    check("the user stays where the user went", tabs.selectedID === mine.tabID, [tabs.selectedID, mine.tabID]);
    check("no tab is selected for them", selected.length === 1, selected);
    check("all are translated", Q.tasks().every((t) => t.state === "done") && Q.tasks().length === 3, outcome());
    await until(() => !papers.slice(0, 3).some(tabOf), "no tab is left behind", 5000);

    // 2. Stopping all and going on at once loses nothing.
    await D.Store.clearCache();
    Q.clearFinished();
    await add(papers[0], papers[1], papers[2]);
    for (let i = 0; i < 3; i++) {
      await until(() => Q.getStatus().running === 3, "three running");
      await sleep(150 + i * 250);
      Q.stop();
      check(`all three go on (${i + 1})`, Q.resumeHalted() === 3);
    }
    await ended();
    check("going on at once finishes every paper", Q.tasks().every((t) => t.state === "done"), outcome());

    // 3. A tab of the user's that is not loaded yet.
    const unloaded = async (item) => {
      const tab = tabOf(item);
      if (tab) tabs.close(tab.id);
      await until(() => !tabOf(item), "closed");
      tabs.add({ id: "tab-e2e-" + Date.now(), type: "reader-unloaded", title: "x", index: tabs._tabs.length, data: { itemID: item.id } });
    };
    await D.Store.clearCache();
    Q.clearFinished();
    await unloaded(papers[3]);
    selected = [];
    await add(papers[3]);
    await ended();
    check("a paper in an unloaded tab is translated", Q.tasks()[0].state === "done", outcome());
    check("in that tab, which stays and is not selected", !selected.length && tabs._tabs.filter((t) => t.data?.itemID === papers[3].id).length === 1 && tabOf(papers[3]).type === "reader", [[...selected], tabs._tabs.map((t) => t.type)]);
    await unloaded(papers[3]);
    await Q.openAndCompare(papers[3], win);
    check("the parallel view opens in an unloaded tab", tabs.selectedID === tabOf(papers[3]).id && !!D.Session.forReader(Zotero.Reader._readers.find((r) => r.tabID === tabs.selectedID))?.comparison?.root, doc.querySelector(".dr-task-pop")?.textContent);
    check("nothing failed", !doc.querySelector(".dr-task-pop"), doc.querySelector(".dr-task-pop")?.textContent);
  } finally {
    tabs.select = select;
    D.LLM.isConfigured = configured;
    D.LLM.complete = complete;
  }
};
