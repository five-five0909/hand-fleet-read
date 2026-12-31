// The task window and the ways to it: closed and opened again, filters, order, stop and go on, menus, size, narrow comparison bar.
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
  const titles = ["甲：联邦平均", "乙：梯度压缩", "丙：鲁棒聚合", "丁：客户端采样", "戊：安全求和"], papers = [];
  for (const [i, title] of titles.entries()) {
    const item = new Zotero.Item("journalArticle");
    item.libraryID = Zotero.Libraries.userLibraryID;
    item.setField("title", title);
    await item.saveTx();
    papers.push(await Zotero.Attachments.importFromFile({ file: Zotero.File.pathToFile(PathUtils.join(E2E.env("DEEPREAD_E2E_DIR"), `paper${i + 1}.pdf`)), parentItemID: item.id }));
  }
  const task = (i) => Q.tasks().find((t) => t.key === `${papers[i].libraryID}_${papers[i].key}`);
  const button = doc.getElementById("dr-tasks-button");
  const open = async () => { const w = D.TaskUI.openWindow(win); await until(() => w.document.querySelector(".dr-tasks-bar"), "the window"); return w; };
  const row = (w, i) => w.document.querySelector(`.dr-task[data-id="${task(i).id}"]`);
  const shown = (w) => [...w.document.querySelectorAll(".dr-task .dr-task-title")].map((n) => n.textContent[0]).join("");
  const menu = (d) => d.querySelector(".deepread-card-menu");
  try {
    // 1. Nothing to show, no button. The dialog: single papers can be left out.
    check("no button while the list is empty", !!button && button.hidden);
    await D.TaskUI.preflight({ title: "批量", items: papers, win });
    const start = doc.querySelector(".dr-preflight-actions .dr-primary"), boxes = () => [...doc.querySelectorAll(".dr-preflight-row input")];
    check("every paper is ticked and Enter would start", boxes().length === 5 && boxes().every((b) => b.checked) && /5 篇/.test(start.textContent));
    doc.querySelector(".dr-preflight-summary .dr-link").click();
    check("none can be ticked with one click", start.disabled && boxes().every((b) => !b.checked));
    doc.querySelector(".dr-preflight-summary .dr-link").click();
    boxes()[4].click();
    check("a paper can be left out", /4 篇/.test(start.textContent));
    D.prefs.set("tasks.parallel", 1);
    start.click();
    await until(() => task(0)?.state === "running" && Q.getStatus().queued === 3, "running");

    // 2. The card and the button; the card folds into the button.
    await until(() => !button.hidden && button.textContent === "4", "the number on the button");
    check("the button is as wide as its content", button.getBoundingClientRect().width > 34, button.getBoundingClientRect().width);
    doc.querySelector(".dr-batch-card .dr-batch-icon-btn").click();
    check("the folded card is gone and the hint shows where", !doc.querySelector(".dr-batch-card") && !!doc.querySelector(".dr-task-hint"));
    button.doCommand();
    let list = await open();
    check("the button opens the window and is known from now on", D.prefs.get("tasks.buttonKnown") === true && !doc.querySelector(".dr-task-hint"));

    // 3. Order, filters, rows.
    await until(() => shown(list) === "甲乙丙丁", "order");
    check("a waiting paper says where it stands", /前面还有 2 篇/.test(row(list, 3).textContent) && !row(list, 1).querySelector('[data-action="promote"]'), row(list, 3).textContent);
    row(list, 3).querySelector('[data-action="promote"]').click();
    await until(() => shown(list) === "甲丁乙丙", "the promoted paper is next");
    list.document.querySelector('[data-filter="queued"]').click();
    check("a filter shows one kind", shown(list) === "丁乙丙");
    list.document.querySelector('[data-filter="queued"]').click();
    await until(() => /还剩 \d+ 页/.test(row(list, 0).textContent), "what is left");
    check("nothing technical in the row", !/批次|新译|缓存/.test(row(list, 0).textContent), row(list, 0).textContent);
    row(list, 1).querySelector('[data-action="more"]').click();
    const entry = await until(() => menu(list.document)?.querySelector('[data-action="library"]'), "the menu of a row");
    await sleep(1300); // the row is updated meanwhile
    check("the menu survives the updates", entry.isConnected);
    entry.click();
    await until(() => win.ZoteroPane.getSelectedItems()[0]?.id === papers[1].parentItemID, "the paper in the library");

    // 4. Stop everything and take it back.
    list.document.querySelector('[data-action="stop-all"]').click();
    const again = await until(() => list.document.querySelector('[data-action="resume-halted"]'), "the offer");
    check("what was stopped can be continued with one click", /继续刚停止的 [34] 篇/.test(again.textContent) && Q.getStatus().mode !== "running", again.textContent);
    delay = 5;
    D.prefs.set("tasks.parallel", 3);
    again.click();
    await until(() => Q.getStatus().mode === "done", "done", 60000);
    await until(() => /完成 4/.test(list.document.querySelector(".dr-tasks-summary").textContent), "four done");
    check("nothing marks the button: the window is open", !/✓/.test(button.textContent), button.textContent);

    // 5. The size is remembered; Escape closes.
    list.resizeTo(list.outerWidth + 80, list.outerHeight + 40);
    await sleep(400);
    const size = [list.innerWidth, list.innerHeight];
    list.document.dispatchEvent(new list.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await until(() => list.closed && D.prefs.get("tasks.window") === size.join("x"), "the size", 3000);
    list = await open();
    await until(() => Math.abs(list.innerWidth - size[0]) < 3 && Math.abs(list.innerHeight - size[1]) < 3, "the same size", 3000);

    // 6. The result waits for the user on the button; the menu tidies up only what is asked.
    list.close();
    status = 500;
    Q.enqueue([await Q.inspectAttachment(papers[4])], { win });
    await until(() => Q.getStatus().mode === "done" && task(4).state === "failed", "a failure", 40000);
    await until(() => button.textContent === "1" && button.dataset.tone === "bad", "the mark");
    check("a single failure is told once, not twice", !!doc.querySelector('.dr-task-pop[data-kind="failed"]') && !doc.querySelector(".dr-batch-card"));
    status = 0;
    list = await open();
    await until(() => !button.textContent && !doc.querySelector('.dr-task-pop[data-kind="failed"]'), "seen");
    list.document.querySelector('[data-action="clear"]').click();
    (await until(() => menu(list.document)?.querySelector('[data-action="clear-done"]'), "tidy up")).click();
    await until(() => shown(list) === "戊", "only the failure is left");
    list.close();

    // 7. In a reader tab there is no card; messages in the library stand above it instead of on it.
    delay = 900;
    Q.retry([task(4).id]);
    const card = await until(() => doc.querySelector(".dr-batch-card"), "the card");
    D.Toast.show(doc, "一条提示");
    const a = card.getBoundingClientRect(), b = doc.querySelector(".deepread-toast").getBoundingClientRect();
    check("a message does not cover the card", b.height > 0 && b.bottom <= a.top, [b.bottom, a.top]);
    await Q.openAndCompare(papers[0], win);
    await until(() => !doc.querySelector(".dr-batch-card") && !button.hidden, "the reader without the card");

    // 8. The comparison bar keeps to one row; what does not fit is behind "⋯".
    const session = D.Session.forReader(Zotero.Reader._readers.find((r) => r.itemID === papers[0].id));
    const c = await until(() => session.comparison?.page?.units?.length && session.comparison, "comparison");
    const oneRow = () => c.back.offsetTop - c.viewMode.offsetTop < 12, folded = () => c.root.querySelectorAll(".dr-folded").length;
    const before = [win.outerWidth, win.outerHeight];
    win.resizeTo(940, before[1]);
    await until(() => folded() > 0 && oneRow(), "a narrow bar", 5000).catch((e) => { throw new Error(e.message + JSON.stringify({ folded: folded(), row: c.back.offsetTop - c.viewMode.offsetTop, bar: c.root.clientWidth, win: win.outerWidth, inner: win.innerWidth, end: c.back.offsetLeft + c.back.offsetWidth, tail: c.back.parentNode.offsetLeft })); });
    const narrow = folded();
    c.moreButton.click();
    const google = await until(() => menu(c.doc)?.querySelector('[role="menuitemcheckbox"]'), "the menu of the bar");
    google.click();
    await until(() => D.prefs.get("reading.googleTypography") === true, "an entry does what its button does", 3000);
    win.resizeTo(1700, before[1]);
    await until(() => win.outerWidth < 1600 || (folded() === 0 && c.moreButton.hidden && oneRow()), "a wide bar", 5000);
    win.resizeTo(...before);
    E2E.result.steps.push({ name: "bar", ok: true, data: { narrow, width: win.outerWidth } });

    // 9. What was typed in the review is not lost by a click beside it.
    await until(() => !c.reviewButton.disabled, "review");
    c.reviewButton.click();
    const dialog = await until(() => c.reviewDialog, "the review"), draft = dialog.querySelector("textarea"), picker = dialog.querySelector('[name="passage"]');
    const change = (node, type) => node.dispatchEvent(new (c.doc.defaultView.Event)(type, { bubbles: true }));
    draft.value = "改了一半";
    change(draft, "input");
    if (picker.options.length > 1) {
      picker.value = "1"; change(picker, "change");
      picker.value = "0"; change(picker, "change");
    }
    const close = dialog.querySelector(".dr-options-actions button");
    close.click();
    check("unsaved text is kept and asked about", draft.value === "改了一半" && dialog.open && /还没保存/.test(dialog.querySelector(".dr-options-status").textContent));
    close.click();
    await until(() => !c.reviewDialog, "closed");
    c.close(false);
  } finally {
    D.prefs.set("reading.googleTypography", false);
    D.LLM.isConfigured = configured;
    D.LLM.complete = complete;
    await Q.shutdown();
  }
  return { checks: E2E.result.steps.length };
};
