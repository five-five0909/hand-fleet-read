/* Zotero keeps only a few PDF tabs loaded (3 or 5) and drops the least recently used. A paper being translated in the
 * background must survive that, and also its tab being closed by hand. Same setup as test/e2e/taskQueue.js. */
E2E.run = async function () {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const check = (name, ok, data) => { E2E.result.steps.push({ name, ok: !!ok, ...(data === undefined ? {} : { data }) }); if (!ok) throw new Error(name); };
  const until = async (fn, label, ms = 40000) => {
    for (const start = Date.now(); ;) { const v = await fn(); if (v) return v; if (Date.now() - start > ms) throw new Error("timed out: " + label); await sleep(30); }
  };
  await until(() => Zotero.DeepRead?.prefPaneID, "plugin");
  await sleep(300);
  const D = Zotero.DeepRead, Q = D.BatchQueue, win = Zotero.getMainWindow(), tabs = win.Zotero_Tabs;
  const base = D.prefs.llmConfig().baseURL.replace(/\/v1$/, "");
  const ask = async (path) => (await win.fetch(base + path)).json();
  const set = (mode, delay = 0) => ask(`/__set?mode=${mode}&delay=${delay}`);
  const sent = async () => (await ask("/__count")).count;
  D.bilingual = (zh) => zh;
  D.prefs.set("parser.provider", "builtin");
  D.prefs.set("llm.concurrency", 2);
  const file = (name) => Zotero.Attachments.importFromFile({ file: Zotero.File.pathToFile(PathUtils.join(E2E.env("DEEPREAD_E2E_DIR"), name)), libraryID: Zotero.Libraries.userLibraryID });
  const long = await file("long.pdf"), others = [];
  for (let i = 1; i <= 5; i++) others.push(await file(`paper${i}.pdf`));
  for (let i = 1; i <= 3; i++) others.push(await file(`paper${i}.pdf`));
  const task = () => Q.tasks().filter((t) => t.key === `${long.libraryID}_${long.key}`).at(-1);
  const tabOf = (item) => tabs._tabs.find((t) => t.data?.itemID === item.id);
  const browse = async () => {
    for (const item of others) {
      const reader = await Zotero.Reader.open(item.id); // nothing for a tab that is loaded already
      await reader?._initPromise;
      tabs.select(tabOf(item).id);
      await sleep(150);
    }
  };
  const run = async (options) => { Q.enqueue([await Q.inspectAttachment(long)], { win, ...options }); };
  const outcome = () => ({ state: task().state, pages: task().pageDone + "/" + task().pageTotal, failure: task().failure?.reason });
  const ended = () => until(() => ["done", "stopped"].includes(Q.getStatus().mode), "queue to end", 60000);
  try {
    await set("ok");
    await run();
    await ended();
    const full = await sent();
    check("baseline", task().state === "done", outcome());
    await D.Store.clearCache();

    // 1. The user opens eight other papers while the translation runs.
    await set("ok", 900);
    await run();
    await until(() => task().pageDone >= 2, "first pages");
    await browse();
    await sleep(500);
    const kinds = tabs._tabs.map((t) => t.type);
    check("Zotero unloads other tabs meanwhile, but not this one", kinds.includes("reader-unloaded") && (!tabOf(long) || tabOf(long).type === "reader"), kinds);
    await set("ok");
    await ended();
    check("browsing other papers does not end the translation", task().state === "done" && (await Q.inspectAttachment(long)).status === "done", outcome());
    await sleep(200);
    check("the temporary tab is gone afterwards", !tabOf(long));
    check("Zotero's own unloading is back to normal", !/isPinned/.test(String(tabs.unload)));

    // 2. The tab is closed, or unloaded, by whatever: it goes on, and pages already paid for are not sent again.
    for (const how of ["close", "unload"]) {
      await D.Store.clearCache();
      await set("ok", 900);
      const before = await sent();
      await run();
      await until(() => task().phase === "translate" && task().pageDone >= 3, "some pages");
      const { tab } = tabs._getTab(tabOf(long).id);
      tabs.select("zotero-pane");
      const { id, title, data } = tab;
      tabs.close(id);
      // What Zotero leaves in place of a tab that it unloads.
      if (how === "unload") tabs.add({ id, type: "reader-unloaded", title, index: tabs._tabs.length, data });
      check(`${how}: the tab is really gone`, tabOf(long)?.type !== "reader");
      await sleep(600);
      await set("ok");
      await ended();
      const used = (await sent()) - before;
      check(`${how}: the translation goes on in a new tab`, task().state === "done" && (await Q.inspectAttachment(long)).status === "done", { ...outcome(), used, full });
      check(`${how}: hardly anything is sent twice`, used <= full + 4, { used, full });
      await sleep(200);
      check(`${how}: no tab is left behind`, !tabOf(long));
    }

    // 3. A retranslation interrupted like this keeps what it has redone.
    await set("ok", 900);
    const before = await sent();
    await run({ restart: true });
    await until(() => task().redone.length >= 3, "redone pages");
    tabs.close(tabOf(long).id);
    await sleep(400);
    await set("ok");
    await ended();
    check("a retranslation goes on without starting over", task().state === "done" && (await sent()) - before <= full + 6, { ...outcome(), used: (await sent()) - before, full });

    // 4. The same for a run in the reader while the user looks at other papers.
    await D.Store.clearCache();
    await Q.openAndCompare(long, win);
    const session = D.Session.forReader(Zotero.Reader._readers.find((r) => r.itemID === long.id));
    await until(() => session.comparison?.page?.units?.length, "comparison");
    await set("ok", 900);
    session.comparison.translateBook();
    await until(() => task().pageDone >= 1, "reader run");
    await browse();
    await set("ok");
    await until(() => task().state !== "running", "reader run to end", 60000);
    check("a run in the reader survives browsing other papers", task().state === "done", outcome());
  } finally {
    await set("ok").catch(() => {});
    await Q.shutdown();
  }
  return { checks: E2E.result.steps.length };
};
