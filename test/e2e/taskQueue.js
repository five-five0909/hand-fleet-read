/* The translation task list in a real Zotero, against an HTTP endpoint that fails on request and counts
 * every request (test/fake-faults.mjs). Needs DEEPREAD_E2E_DIR (test/build-task-pdfs.mjs) and E2E_LLM_URL. */
E2E.run = async function () {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const note = (name, data) => E2E.result.steps.push({ name, data });
  const check = (name, ok, data) => { E2E.result.steps.push({ name, ok: !!ok, ...(data === undefined ? {} : { data }) }); if (!ok) throw new Error(name); };
  const until = async (fn, label, ms = 30000) => {
    for (const start = Date.now(); ;) { const v = await fn(); if (v) return v; if (Date.now() - start > ms) throw new Error("timed out: " + label); await sleep(40); }
  };
  await until(() => Zotero.DeepRead?.prefPaneID, "plugin");
  await sleep(300);
  const D = Zotero.DeepRead, Q = D.BatchQueue, win = Zotero.getMainWindow(), doc = win.document;
  const base = D.prefs.llmConfig().baseURL.replace(/\/v1$/, "");
  const ask = async (path) => (await win.fetch(base + path)).json();
  const set = (mode, delay = 0) => ask(`/__set?mode=${mode}&delay=${delay}`);
  const sent = async () => (await ask("/__count")).count;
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
  D.Retry.DELAYS.fill(50);
  const titles = ["联邦平均的收敛性分析", "分布式训练中的梯度压缩", "拜占庭鲁棒聚合方法综述", "异构数据下的客户端采样", "安全求和协议"];
  const papers = [];
  for (let i = 0; i < 5; i++) {
    const item = new Zotero.Item("journalArticle");
    item.libraryID = Zotero.Libraries.userLibraryID;
    item.setField("title", titles[i]);
    await item.saveTx();
    papers.push(await Zotero.Attachments.importFromFile({ file: Zotero.File.pathToFile(PathUtils.join(E2E.env("DEEPREAD_E2E_DIR"), `paper${i + 1}.pdf`)), parentItemID: item.id }));
  }
  const [A, B, C, E, F] = papers;
  const entry = (item) => Q.inspectAttachment(item);
  const mode = () => Q.getStatus().mode;
  const settled = () => until(() => ["done", "stopped"].includes(mode()), "queue to end", 60000);
  const task = (item) => Q.tasks().filter((t) => t.key === `${item.libraryID}_${item.key}`).at(-1);
  const add = async (items, options = {}) => Q.enqueue(await Promise.all(items.map(entry)), { win, ...options });
  const popText = (kind) => doc.querySelector(`.dr-task-pop[data-kind="${kind}"]`)?.textContent || "";
  const press = (kind, action) => doc.querySelector(`.dr-task-pop[data-kind="${kind}"] [data-action="${action}"]`).click();
  const rowsOf = async (item) => {
    const rows = await D.Store.db.queryAsync("SELECT slot, payload FROM comparison_cache WHERE attachment_key=? AND slot LIKE ?", [`${item.libraryID}_${item.key}`, "page:%"]);
    return Object.fromEntries((rows || []).map((r) => { const d = JSON.parse(r.payload); return [r.slot, (d.translations ?? d).filter((t) => t.text?.trim()).length]; }));
  };

  try {
    // 1. A clean run. The page that is only a picture counts as finished.
    await set("ok");
    await add([A]);
    await settled();
    const first = await entry(A), full = await rowsOf(A), paid = await sent();
    check("a clean run finishes; a page without text does not leave the paper unfinished", task(A).state === "done" && first.status === "done" && first.totalPages === 4, { ...first, item: undefined, full });
    check("the page of pictures has no row of its own", !Object.keys(full).some((slot) => slot.startsWith("page:1:")));

    // How the other way to decide would have answered: parsed blocks against saved passages.
    const parse = await D.Store.db.queryAsync("SELECT payload FROM comparison_cache WHERE attachment_key=? AND slot LIKE ?", [first.key, "parse:%"]);
    const blocks = {};
    for (const r of parse || []) for (const it of JSON.parse(r.payload).items || []) blocks[it.page_idx] = (blocks[it.page_idx] || 0) + 1;
    note("blocks in the layout / passages saved", { blocks, full });

    // 2. Translate again: a choice, no request.
    const pending = Q.translateOne(A, win);
    await until(() => doc.querySelector(".dr-ask"), "dialog");
    await shot(win, "ask-done");
    check("a finished paper asks before anything runs", /已经全部译完/.test(doc.querySelector(".dr-ask").textContent) && !!doc.querySelector('.dr-ask [data-action="open"]') && !!doc.querySelector('.dr-ask [data-action="again"]'));
    doc.querySelector('.dr-ask [data-action="cancel"]').click();
    await pending;
    check("cancel closes the dialog and nothing was sent", !doc.querySelector(".dr-ask") && (await sent()) === paid);

    // 2b. A paper translated by an older version has no record of its pages: checked for free, once.
    await D.Store.db.queryAsync("DELETE FROM comparison_cache WHERE slot LIKE ?", ["status:%"]);
    check("without that record the paper is not called complete", (await entry(A)).status === "partial");
    await Q.translateOne(A, win);
    await settled();
    check("checking it costs nothing and settles it", (await sent()) === paid && task(A).idle && (await entry(A)).status === "done", task(A).note);

    // 3. A wrong key: held at once, both papers under way are kept (each has sent a few requests by then); continues after the fix.
    await set("401");
    let before = await sent();
    await add([B, C]);
    await until(() => Q.getStatus().hold, "hold");
    await sleep(1200);
    const wasted = (await sent()) - before;
    check("a wrong key stops the queue instead of failing every paper", mode() === "paused" && task(B).state === "queued" && task(C).state === "queued" && wasted <= 16, { wasted });
    check("the prompt says what is wrong and where to fix it", /API Key 无效/.test(popText("held")) && !!doc.querySelector('.dr-task-pop [data-action="settings"]') && /2 篇都还在/.test(popText("held")));
    check("the key is not in the copied details", !Q.getStatus().hold.detail.includes("test-key") && Q.getStatus().hold.detail.includes("401"), Q.getStatus().hold.detail);
    await shot(win, "held");
    await set("ok");
    press("held", "resume");
    await settled();
    check("after the fix the same papers are finished", task(B).state === "done" && task(C).state === "done" && !popText("held"));

    // 4. Pause during a retranslation: nothing leaves until it is resumed.
    await set("ok", 700);
    D.prefs.set("llm.concurrency", 2); // so that some requests are still to be sent
    await add([A], { restart: true });
    before = await sent();
    await until(async () => (await sent()) > before + 1, "requests");
    Q.pause();
    const { gate } = task(A), atPause = gate.sent, saying = Q.activityText(task(A));
    await until(() => !gate.active, "requests under way to come back");
    const arrived = await sent();
    await sleep(2500);
    check("no request leaves while paused; the card says what it waits for", gate.sent === atPause && (await sent()) === arrived &&
      /正在收尾：等 \d+ 个/.test(saying) && /已暂停，没有请求/.test(Q.activityText(task(A))), { saying, atPause, now: gate.sent });

    // 5. The task window, while something is going on.
    const list = D.TaskUI.openWindow(win);
    await until(() => list.document.querySelectorAll(".dr-task").length >= 3, "rows");
    const row = (item) => list.document.querySelector(`.dr-task[data-id="${task(item).id}"]`);
    check("the task window lists every paper with its state", /已暂停/.test(row(A).textContent) && /已完成/.test(row(B).textContent) && /安全|联邦平均/.test(row(A).textContent));
    const button = list.document.querySelector('.dr-tasks-bar [data-action="resume"]');
    await sleep(1300);
    check("a button survives the updates in between", button.isConnected && list.document.querySelector('.dr-tasks-bar [data-action="resume"]') === button);
    button.click();
    check("the window controls the queue", mode() === "running");

    // 6. Stop halfway: at once, and no page loses its text.
    await sleep(400);
    let at = Date.now();
    row(A).querySelector('[data-action="stop"]').click();
    await until(() => ["done", "stopped"].includes(mode()), "stop", 2000);
    const stopMs = Date.now() - at;
    await sleep(1500);
    const kept = await rowsOf(A);
    check("stopping a retranslation answers within 2 s and keeps a complete text on every page", stopMs < 2000 && Object.entries(full).every(([slot, n]) => kept[slot] >= n), { stopMs, full, kept });
    const afterStop = await sent();
    await set("ok");
    Q.retry([task(A).id]);
    await settled();
    check("continuing finishes the retranslation", task(A).state === "done" && (await entry(A)).status === "done" && (await sent()) > afterStop);

    // 7. The model never answers.
    D.prefs.set("llm.concurrency", 8);
    await set("hang");
    before = await sent();
    await add([E]);
    await until(async () => (await sent()) > before, "a hanging request");
    task(E).gate && Object.defineProperty(task(E).gate, "oldest", { value: Date.now() - 95000, configurable: true });
    check("a long wait is explained", /正在等模型回复（\d+ 个请求，最久 9\d 秒）.*调低思考强度/.test(Q.activityText(task(E))), Q.activityText(task(E)));
    await sleep(1200);
    await shot(list, "window-running");
    at = Date.now();
    Q.stop();
    await until(() => mode() === "stopped", "stop", 2000);
    check("stop works while the model hangs", Date.now() - at < 2000 && task(E).state === "stopped", { ms: Date.now() - at });

    // 8. The model leaves out most passages: what arrived is kept, a retry only asks for the rest.
    // (With only a few left out the page is finished: test/e2e/passageReview.js.)
    await set("few");
    await add([E]);
    await settled();
    const some = await rowsOf(E);
    check("incomplete replies end as partial and are explained", task(E).state === "failed" && /还没有整页译完/.test(popText("failed")) && /模型的回复缺少部分段落/.test(popText("failed")) && /第 .+ 页/.test(popText("failed")), popText("failed"));
    check("a half translated paper is not called complete", (await entry(E)).status === "partial" && Object.values(some).some((n) => n > 0), some);
    await shot(win, "failed");
    await set("ok");
    press("failed", "retry");
    await settled();
    check("retry completes it", task(E).state === "done" && (await entry(E)).status === "done");

    // 9. Server errors in the user's words.
    await set("500");
    await add([F]);
    await until(() => ["failed", "partial"].includes(task(F)?.state), "failure", 60000);
    check("a server error is explained without raw JSON", /模型服务暂时出错 \(500\)/.test(popText("failed")) && !/upstream/.test(popText("failed")) && /upstream/.test(task(F).failure.detail), popText("failed"));
    await sleep(100);
    await shot(list, "window");

    // 10. Zotero is closed halfway.
    await set("ok", 600);
    Q.retry([task(F).id]);
    before = await sent();
    await until(async () => (await sent()) > before, "requests");
    await Q.shutdown();
    await sleep(900);
    const closed = await sent();
    const n = await Q.restore();
    if (n) D.TaskUI.askResume(n, win);
    await sleep(900);
    check("after a restart it asks and sends nothing by itself", n === 1 && /上次还有 1 篇没翻完/.test(popText("resume")) && (await sent()) === closed && task(F).state === "interrupted");
    await shot(win, "resume");
    await set("ok");
    press("resume", "resume");
    await settled();
    check("continuing after a restart finishes the paper", task(F).state === "done");

    // 11. A paper the user opens meanwhile keeps its tab.
    await set("ok", 500);
    await add([B], { restart: true });
    await until(() => task(B).phase === "translate", "translating");
    const tabs = win.Zotero_Tabs, reader = Zotero.Reader._readers.find((r) => r.itemID === B.id);
    tabs.select(reader.tabID);
    await set("ok");
    await settled();
    await sleep(300);
    check("a paper opened during its translation is not closed at the end", tabs.selectedID === reader.tabID && tabs._tabs.some((t) => t.id === reader.tabID));

    // 12. In the reader: the button on a finished paper.
    const session = D.Session.forReader(reader);
    await Q.openAndCompare(B, win);
    await until(() => session.comparison?.page?.units?.length, "comparison");
    before = await sent();
    session.comparison.bookButton.click();
    await until(() => doc.querySelector(".dr-ask"), "dialog in the reader");
    check("the reader asks too", !!doc.querySelector('.dr-ask [data-action="again"]') && !doc.querySelector('.dr-ask [data-action="open"]'));
    doc.querySelector('.dr-ask [data-action="cancel"]').click();
    await session.comparison.translateBook([0]);
    check("chosen pages that are complete say so and cost nothing", /已经全部译完/.test(session.comparison.status.textContent) && (await sent()) === before, session.comparison.status.textContent);
    session.comparison.close(false);
    tabs.close(reader.tabID);
    check("tools menu opens the list", !!doc.getElementById("dr-tools-tasks"));

    // 13. How long opening takes: the basis for the limit.
    if (E2E.env("DEEPREAD_E2E_BIG")) {
      const big = await Zotero.Attachments.importFromFile({ file: Zotero.File.pathToFile(PathUtils.join(E2E.env("DEEPREAD_E2E_DIR"), "big.pdf")), libraryID: Zotero.Libraries.userLibraryID });
      const times = {};
      for (const [name, item] of [["4 pages", C], ["big", big]]) {
        at = Date.now();
        const r = await Zotero.Reader.open(item.id, null, { openInWindow: false, background: true });
        await until(() => { const w = r._iframeWindow; return (w?.wrappedJSObject || w)?.PDFViewerApplication?.pdfDocument?.numPages > 0; }, "open " + name, 60000);
        times[name] = Date.now() - at;
        tabs.close(r.tabID);
      }
      note("opening time in ms", { ...times, bigMB: Math.round((await IOUtils.stat(await big.getFilePathAsync())).size / 1e5) / 10 });
    }
  } finally {
    await set("ok").catch(() => {});
    await Q.shutdown();
  }
  return { checks: E2E.result.steps.length };
};
