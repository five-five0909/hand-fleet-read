/* Several papers of the task list at a time, against an HTTP endpoint that counts what reaches it
 * (test/fake-faults.mjs). Needs DEEPREAD_E2E_DIR (test/build-task-pdfs.mjs) and E2E_LLM_URL. */
E2E.run = async function () {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const check = (name, ok, data) => { E2E.result.steps.push({ name, ok: !!ok, ...(data === undefined ? {} : { data }) }); if (!ok) throw new Error(name); };
  const until = async (fn, label, ms = 30000) => {
    for (const start = Date.now(); ;) { const v = await fn(); if (v) return v; if (Date.now() - start > ms) throw new Error("timed out: " + label); await sleep(30); }
  };
  await until(() => Zotero.DeepRead?.prefPaneID, "plugin");
  await sleep(300);
  const D = Zotero.DeepRead, Q = D.BatchQueue, win = Zotero.getMainWindow(), doc = win.document, tabs = win.Zotero_Tabs;
  const base = D.prefs.llmConfig().baseURL.replace(/\/v1$/, "");
  const ask = async (path) => (await win.fetch(base + path)).json();
  const set = (mode, { delay = 0, cap = 0 } = {}) => ask(`/__set?mode=${mode}&delay=${delay}&cap=${cap}`);
  const shot = async (w, name) => {
    await sleep(250);
    const bitmap = await w.browsingContext.currentWindowGlobal.drawSnapshot(null, 1, "white");
    const canvas = w.document.createElementNS("http://www.w3.org/1999/xhtml", "canvas");
    canvas.width = bitmap.width; canvas.height = bitmap.height;
    canvas.getContext("2d").drawImage(bitmap, 0, 0);
    await IOUtils.write(PathUtils.join(E2E.env("DEEPREAD_E2E_SHOTS"), name + ".png"), Uint8Array.from(atob(canvas.toDataURL("image/png").split(",")[1]), (c) => c.charCodeAt(0)));
  };
  D.bilingual = (zh) => zh; // the wording checked below
  D.prefs.set("parser.provider", "builtin");
  D.prefs.set("llm.concurrency", 6);
  const titles = ["联邦平均的收敛性分析", "分布式训练中的梯度压缩", "拜占庭鲁棒聚合方法综述", "异构数据下的客户端采样", "安全求和协议"];
  const add = async (file, title) => {
    const item = new Zotero.Item("journalArticle");
    item.libraryID = Zotero.Libraries.userLibraryID;
    item.setField("title", title);
    await item.saveTx();
    return Zotero.Attachments.importFromFile({ file: Zotero.File.pathToFile(PathUtils.join(E2E.env("DEEPREAD_E2E_DIR"), file)), parentItemID: item.id });
  };
  const papers = [];
  for (let i = 0; i < 5; i++) papers.push(await add(`paper${i + 1}.pdf`, titles[i]));
  const twin = await add("paper1.pdf", "同一个 PDF 的另一个条目");
  const start = async (items, options = {}) => Q.enqueue(await Promise.all(items.map((item) => Q.inspectAttachment(item))), { win, ...options });
  const task = (item) => Q.tasks().filter((t) => t.key === `${item.libraryID}_${item.key}`).at(-1);
  const states = (items = papers) => items.map((item) => task(item)?.state).join();
  const settled = () => until(() => ["done", "stopped"].includes(Q.getStatus().mode), "queue to end", 60000);
  const texts = async (item) => {
    const rows = await D.Store.db.queryAsync("SELECT payload FROM comparison_cache WHERE attachment_key=? AND slot LIKE ?", [`${item.libraryID}_${item.key}`, "page:%"]);
    return (rows || []).reduce((n, r) => { const d = JSON.parse(r.payload); return n + (d.translations ?? d).filter((t) => t.text?.trim()).length; }, 0);
  };

  try {
    // 1. Three at a time by default, no more requests than set, and the library stays in front.
    await set("ok", { delay: 700 });
    const front = tabs.selectedID;
    await start(papers);
    await until(() => Q.getStatus().running === 3 && Q.getStatus().requests >= 4, "three papers at work");
    check("three papers are translated at a time, the others wait", states() === "running,running,running,queued,queued", states());
    let list = D.TaskUI.openWindow(win);
    await until(() => list.document.querySelectorAll(".dr-task").length === 5, "rows");
    const button = (action) => list.document.querySelector(`.dr-tasks-parallel [data-action="${action}"]`);
    const summary = () => list.document.querySelector(".dr-tasks-bar").textContent;
    check("the window says how many and how many requests", /正在翻译 3 篇/.test(summary()) && /排队 2/.test(summary()) && /请求 \d\/6/.test(summary()) && /3 篇/.test(list.document.querySelector(".dr-tasks-parallel").textContent), summary());
    // The card steps aside while the window is open. Closed, the button beside Zotero's sync button stays.
    check("no card beside the open window", !doc.querySelector(".dr-batch-card"));
    list.close();
    const card = await until(() => doc.querySelector(".dr-batch-card"), "the card");
    const shortcut = doc.getElementById("dr-tasks-button");
    check("the closed window leaves a button with the number of papers and a hint", !shortcut.hidden && /^5$/.test(shortcut.textContent) && /正在翻译 3 篇/.test(shortcut.getAttribute("tooltiptext")) && /点这个图标/.test(doc.querySelector(".dr-task-hint")?.textContent), shortcut.textContent);
    check("so does the card in the corner", /同时翻译 3 篇/.test(card.textContent) && titles.slice(0, 3).every((t) => card.textContent.includes(t)) && !card.querySelector('[data-action="skip"]'), card.textContent);
    await shot(win, "card");
    shortcut.doCommand();
    list = D.TaskUI.openWindow(win);
    await until(() => list.document.querySelectorAll(".dr-task").length === 5, "rows again");
    check("the button opens it again", !doc.querySelector(".dr-task-hint"));
    await shot(list, "window");

    // 2. The number is changed in the window, while they run.
    button("more").click();
    await until(() => Q.getStatus().running === 4, "a fourth paper");
    await until(() => /4 篇/.test(list.document.querySelector(".dr-tasks-number").textContent), "the number in the window", 1000);
    check("one more starts at once and the number is remembered", D.prefs.get("tasks.parallel") === 4, states());
    for (let i = 0; i < 3; i++) button("fewer").click();
    await sleep(120);
    check("with fewer nobody is thrown out", Q.papersAtOnce() === 1 && button("fewer").disabled && Q.getStatus().running >= 3, states());
    button("more").click(); button("more").click();
    await settled();
    const seen = await ask("/__count");
    check("all are finished; together they never sent more than the limit", states() === "done,done,done,done,done" && seen.most <= 6 && seen.most >= 5, seen);
    await sleep(300);
    check("their tabs are closed again and the library is still in front", tabs.selectedID === front && !tabs._tabs.some((t) => papers.some((p) => p.id === t.data?.itemID)), tabs._tabs.map((t) => t.type));
    const full = await Promise.all(papers.map(texts));
    check("every paper has its text", full.every((n) => n > 0), full);

    // 3. A second entry with the same PDF is not paid for.
    const before = (await ask("/__count")).count;
    await start([twin]);
    await settled();
    check("the same PDF in another entry costs nothing", (await ask("/__count")).count === before && task(twin).state === "done", task(twin).note);

    // 3b. Over HTTP/1.1 Zotero itself sends 6 at a time unless the plugin asks for more.
    const connections = () => Services.prefs.getIntPref("network.http.max-persistent-connections-per-server");
    D.prefs.set("llm.concurrency", 16);
    await set("ok", { delay: 700 });
    await start(papers, { restart: true });
    await settled();
    const wide = await ask("/__count");
    check("a concurrency above 6 reaches the service, and is not exceeded", wide.most > 6 && wide.most <= 16 && connections() >= 16, { ...wide, connections: connections() });
    D.LLM.shutdown();
    check("the setting of Zotero is put back and never written to the profile", connections() === 6 && !Services.prefs.prefHasUserValue("network.http.max-persistent-connections-per-server"));

    // 4. The service takes two requests at a time: slower, but nothing fails.
    await set("ok", { delay: 250, cap: 2 });
    await start(papers, { restart: true });
    let slowed = "";
    const watch = Q.subscribe(() => { if (Q.getStatus().slowed) slowed ||= `${Q.getStatus().requestLimit}`; });
    await settled();
    watch();
    const limited = await ask("/__count");
    check("a service that limits requests makes it slower, not fail", states() === "done,done,done,done,done" && limited.refused > 0 && slowed !== "", { ...limited, slowed, failed: Q.getStatus().failedMessages });
    const again = await Promise.all(papers.map(texts));
    check("and no passage is lost", again.every((n, i) => n >= full[i]), { full, again });

    // 5. Stop all, with several under way.
    await set("ok", { delay: 900 });
    await start(papers, { restart: true });
    await until(() => Q.getStatus().requests > 3, "requests");
    const at = Date.now();
    list.document.querySelector('.dr-tasks-bar [data-action="stop-all"]').click();
    await until(() => Q.getStatus().mode === "stopped", "stop", 2000);
    await sleep(1500);
    check("stopping all answers at once; the old text stays", Date.now() - at < 4000 && states() === "stopped,stopped,stopped,stopped,stopped" && (await Promise.all(papers.map(texts))).every((n, i) => n >= full[i]) && Q.getStatus().requests === 0);
    list.close();
  } finally {
    await set("ok").catch(() => {});
    await Q.shutdown();
  }
  return { checks: E2E.result.steps.length };
};
