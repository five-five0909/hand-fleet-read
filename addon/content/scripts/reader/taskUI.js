/*
 * What the user sees of the translation tasks (services/batchQueue.js): the task window, the small
 * progress card, prompts about failures, and the dialogs asked before a run.
 *
 * Views are updated in place. Rebuilding them on every progress step would swallow clicks.
 *
 * License: AGPL-3.0-or-later
 */
/* global DeepRead, Zotero, setTimeout, clearTimeout */

(function () {
  const HTML_NS = "http://www.w3.org/1999/xhtml";
  const tr = (zh, en) => DeepRead.bilingual(zh, en);
  const Q = () => DeepRead.BatchQueue;

  function el(doc, tag, props = {}, ...children) {
    const node = doc.createElementNS(HTML_NS, tag);
    for (const [k, v] of Object.entries(props)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === "class") node.className = v;
      else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, v === true ? "" : String(v));
    }
    node.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
    return node;
  }
  const setText = (node, text) => { if (node.textContent !== text) node.textContent = text; };
  const setClass = (node, name) => { if (node.className !== name) node.className = name; };
  const show = (node, visible) => { if (node.hidden === visible) node.hidden = !visible; };
  const install = (doc) => DeepRead.util.injectStylesheet(doc, "chrome://deepread/content/styles/tasks.css", "deepread-tasks-css");
  const hostOf = (doc) => doc.body || doc.documentElement;

  /** Buttons are only replaced when a different set is wanted. */
  function setActions(box, actions) {
    const wanted = actions.filter(Boolean);
    const signature = wanted.map((a) => a.id + ":" + a.label).join("|");
    box.handlers = Object.fromEntries(wanted.map((a) => [a.id, a.run]));
    if (box.getAttribute("data-set") === signature) return;
    box.setAttribute("data-set", signature);
    box.replaceChildren(...wanted.map((a) => el(box.ownerDocument, "button", {
      type: "button", "data-action": a.id, class: "dr-task-btn" + (a.primary ? " dr-primary" : ""), onclick: () => box.handlers[a.id]?.()
    }, a.label)));
  }

  function openSettings() {
    try { Zotero.Utilities.Internal.openPreferences(DeepRead.prefPaneID); }
    catch (e) { DeepRead.log("Could not open preferences", String(e)); }
  }
  function copyDetails(failure, doc) {
    DeepRead.util.copyToClipboard(failure.detail);
    DeepRead.Toast?.show?.(doc, tr("已复制，密钥已去掉。", "Copied, without your keys."), "info");
  }
  const quoted = (title) => tr(`《${title}》`, `“${title}”`);
  const span = (ms) => {
    const s = Math.max(0, Math.round(ms / 1000)), m = Math.floor(s / 60);
    return m >= 60 ? tr(`${Math.floor(m / 60)} 小时 ${m % 60} 分`, `${Math.floor(m / 60)} h ${m % 60} min`)
      : m ? tr(`${m} 分 ${s % 60} 秒`, `${m} min ${s % 60} s`) : tr(`${s} 秒`, `${s} s`);
  };
  const clock = (at) => {
    const d = new Date(at), two = (n) => String(n).padStart(2, "0"), today = new Date().toDateString() === d.toDateString();
    return (today ? "" : `${d.getMonth() + 1}/${d.getDate()} `) + `${two(d.getHours())}:${two(d.getMinutes())}`;
  };

  // ---- One task ----------------------------------------------------------
  function badge(task, paused) {
    switch (task.state) {
      case "running": return paused && task.source === "background" ? [tr("已暂停", "Paused"), "dr-paused"] : [task.source === "reader" ? tr("阅读器中", "In reader") : task.restart ? tr("重译中", "Redoing") : tr("翻译中", "Running"), ""];
      case "queued": return [task.restart ? tr("等待重译", "To redo") : tr("排队", "Waiting"), "dr-paused"];
      case "interrupted": return [tr("上次未完成", "Unfinished"), "dr-paused"];
      case "done": return [tr("已完成", "Done"), "dr-done"];
      case "partial": return [tr("部分完成", "Partial"), "dr-error"];
      case "failed": return [tr("失败", "Failed"), "dr-error"];
      default: return [tr("已停止", "Stopped"), "dr-paused"];
    }
  }

  function taskLine(task) {
    const took = task.finishedAt && task.startedAt ? span(task.finishedAt - task.startedAt) : "";
    const saved = task.state !== "failed" && task.pageDone && task.pageTotal ? tr(`已完成的 ${task.pageDone} 页都保存了。`, `${task.pageDone} finished page(s) are saved.`) : "";
    switch (task.state) {
      case "running": return Q().activityText(task) + tr(` · 已用 ${span(Date.now() - task.startedAt)}`, ` · ${span(Date.now() - task.startedAt)}`);
      case "queued": return task.failure ? task.failure.reason + tr("改好后点「继续」。", " Fix it, then resume.") : Q().activityText(task);
      case "interrupted": return tr("Zotero 关闭时还没翻完，继续时会接着翻。", "Zotero was closed before the end; it continues from there.");
      case "done": return [task.note, clock(task.finishedAt), took && !task.idle && tr(`用时 ${took}`, `took ${took}`)].filter(Boolean).join(" · ");
      case "stopped": return [clock(task.finishedAt), saved].filter(Boolean).join(" · ");
      default: return Q().failureText(task) + (saved ? " " + saved : "");
    }
  }

  function taskActions(task, doc, win) {
    const id = task.id, bad = ["failed", "partial"].includes(task.state);
    const again = (label, primary) => !task.range && { id: "retry", label, primary, run: () => Q().retry([id]) };
    const open = { id: "open", label: tr("打开对照", "Open"), run: async () => { const item = await Q().itemOf(task); if (item) Q().openAndCompare(item, win); } };
    const remove = { id: "remove", label: tr("从列表移除", "Remove"), run: () => Q().remove(id) };
    if (task.state === "running" || task.state === "queued")
      return [{ id: "stop", label: task.state === "running" ? tr("停止这篇", "Stop") : tr("取消排队", "Cancel"), run: () => Q().stopTask(id) }, task.state === "running" && open];
    if (task.state === "interrupted") return [again(tr("继续翻译", "Continue"), true), { id: "stop", label: tr("不翻了", "Dismiss"), run: () => Q().stopTask(id) }];
    if (bad) return [again(tr("重试", "Retry"), true), task.failure?.action === "settings" && { id: "settings", label: tr("打开设置", "Settings"), run: openSettings },
      task.failure && { id: "copy", label: tr("复制详情", "Copy details"), run: () => copyDetails(task.failure, doc) }, open, remove];
    if (task.state === "stopped") return [again(tr("继续翻译", "Continue")), open, remove];
    return [open, !task.range && { id: "redo", label: tr("重新翻译…", "Retranslate…"), run: async () => { const item = await Q().itemOf(task); if (item) Q().retranslateOne(item, win); } }, remove];
  }

  function makeRow(doc, task) {
    const row = el(doc, "li", { class: "dr-task", "data-id": task.id });
    row.badge = el(doc, "span", { class: "dr-batch-badge" });
    row.title_ = el(doc, "span", { class: "dr-task-title" });
    row.pages = el(doc, "span", { class: "dr-task-pages" });
    row.fill = el(doc, "div");
    row.bar = el(doc, "div", { class: "dr-batch-bar" }, row.fill);
    row.line = el(doc, "div", { class: "dr-task-line" });
    row.actions = el(doc, "div", { class: "dr-task-actions" });
    row.append(el(doc, "div", { class: "dr-task-head" }, row.badge, row.title_, row.pages), row.bar, el(doc, "div", { class: "dr-task-foot" }, row.line, row.actions));
    return row;
  }
  function updateRow(row, task, paused, win) {
    const [label, tone] = badge(task, paused);
    setText(row.badge, label);
    setClass(row.badge, ("dr-batch-badge " + tone).trim());
    const title = task.title + (task.range ? tr(`（第 ${task.range} 页）`, ` (pages ${task.range})`) : "");
    setText(row.title_, title);
    if (row.title_.title !== title) row.title_.title = title;
    setText(row.pages, task.pageTotal ? tr(`${task.pageDone}/${task.pageTotal} 页`, `${task.pageDone}/${task.pageTotal}`) : "");
    show(row.bar, task.state === "running" || task.state === "queued" || task.state === "interrupted");
    const width = (task.pageTotal ? Math.min(100, Math.round(task.pageDone * 100 / task.pageTotal)) : 0) + "%";
    if (row.fill.style.width !== width) row.fill.style.width = width;
    setText(row.line, taskLine(task));
    setClass(row.line, "dr-task-line" + (["failed", "partial"].includes(task.state) ? " dr-bad" : ""));
    setActions(row.actions, taskActions(task, row.ownerDocument, win));
  }

  // ---- The window --------------------------------------------------------
  let taskWindow = null;
  const isOpen = () => { try { return !!taskWindow && !taskWindow.closed; } catch { return false; } };

  function openWindow(from = null) {
    if (isOpen()) { taskWindow.focus(); return taskWindow; }
    const main = Q().activeWindow(from);
    taskWindow = main.openDialog("chrome://deepread/content/tasks.xhtml", "deepread-tasks", "chrome,dialog=no,resizable,centerscreen,width=720,height=560");
    const opened = taskWindow;
    opened.addEventListener("load", () => mountWindow(opened, main), { once: true });
    return opened;
  }

  function mountWindow(win, main) {
    const doc = win.document;
    install(doc);
    doc.title = tr("翻译任务 · hand-fleet-read", "Translation tasks · hand-fleet-read");
    const summary = el(doc, "div", { class: "dr-tasks-summary", role: "status" });
    const actions = el(doc, "div", { class: "dr-task-actions" });
    const { min, max } = Q().PARALLEL;
    const less = el(doc, "button", { type: "button", class: "dr-task-btn", "data-action": "fewer", "aria-label": tr("少一篇", "One less"), onclick: () => Q().setPapersAtOnce(Q().papersAtOnce() - 1) }, "−");
    const more = el(doc, "button", { type: "button", class: "dr-task-btn", "data-action": "more", "aria-label": tr("多一篇", "One more"), onclick: () => Q().setPapersAtOnce(Q().papersAtOnce() + 1) }, "+");
    const number = el(doc, "span", { class: "dr-tasks-number", "aria-live": "polite" });
    const parallel = el(doc, "div", { class: "dr-tasks-parallel", role: "group" }, el(doc, "span", {}, tr("同时翻译", "At a time")), less, number, more);
    const holdText = el(doc, "span"), holdActions = el(doc, "div", { class: "dr-task-actions" });
    const hold = el(doc, "div", { class: "dr-tasks-hold", role: "alert" }, holdText, holdActions);
    const list = el(doc, "ul", { class: "dr-tasks-list" });
    const empty = el(doc, "div", { class: "dr-tasks-empty" }, tr("还没有翻译任务。在文献上点右键，选「hand-fleet-read → 翻译全文」。", "No translation tasks yet. Right-click a paper and choose hand-fleet-read → Translate PDF."));
    doc.body.replaceChildren(el(doc, "div", { class: "dr-tasks-bar" }, summary, parallel, actions), hold, list, empty);
    const rows = new Map();
    const order = { running: 0, queued: 1, interrupted: 2 };
    const render = () => {
      const tasks = Q().tasks().map((task, i) => ({ task, i })).sort((a, b) =>
        (order[a.task.state] ?? 3) - (order[b.task.state] ?? 3) || (a.task.finishedAt && b.task.finishedAt ? b.task.finishedAt - a.task.finishedAt : 0) || a.i - b.i).map((x) => x.task);
      const status = Q().getStatus(), paused = status.mode === "paused";
      const count = (...states) => tasks.filter((t) => states.includes(t.state)).length;
      const parts = [[count("running"), tr("正在翻译", "running")], [count("queued"), tr("排队", "waiting")], [count("interrupted"), tr("上次未完成", "unfinished")],
        [count("failed", "partial"), tr("没译完", "incomplete")], [count("done"), tr("完成", "done")], [count("stopped"), tr("已停止", "stopped")]];
      if (status.running) parts.push([`${status.requests}/${status.requestLimit}`, tr("请求", "requests")]);
      setText(summary, parts.filter(([n]) => n).map(([n, label]) => `${label} ${n}`).join(" · ") + (status.slowed ? tr("（模型服务限流，已自动放慢）", " (slowed down: the service limits requests)") : ""));
      const atOnce = Q().papersAtOnce();
      setText(number, tr(`${atOnce} 篇`, String(atOnce)));
      less.disabled = atOnce <= min;
      more.disabled = atOnce >= max;
      const about = tr(`最多同时翻译几篇。所有文献合起来仍不超过设置里的「并发数」（现在 ${status.requestLimit} 个请求），先开始的优先；每篇会占用一个 PDF 标签页的内存。`,
        `How many papers are translated at a time. Together they keep to the concurrency in the settings (now ${status.requestLimit} requests); the first one started comes first. Each takes the memory of a PDF tab.`);
      if (parallel.title !== about) parallel.title = about;
      const going = status.mode === "running" || paused;
      setActions(actions, [
        going && (paused ? { id: "resume", label: tr("继续", "Resume"), primary: true, run: () => Q().resume() } : { id: "pause", label: tr("暂停", "Pause"), run: () => Q().pause() }),
        going && { id: "stop-all", label: tr("全部停止", "Stop all"), run: () => Q().stop() },
        count("interrupted") > 0 && { id: "continue", label: tr("继续上次的翻译", "Continue unfinished"), run: () => { closePop("resume"); Q().resumeInterrupted(); } },
        tasks.some((t) => ["failed", "partial"].includes(t.state) && !t.range) && { id: "retry-all", label: tr("重试没译完的", "Retry incomplete"), run: () => Q().retryFailed() },
        count("done", "failed", "partial", "stopped") > 0 && { id: "clear", label: tr("清除已结束", "Clear finished"), run: () => Q().clearFinished() }
      ]);
      show(hold, !!status.hold);
      if (status.hold) {
        setText(holdText, tr("队列已暂停：", "Queue paused: ") + status.hold.reason + status.hold.hint);
        setActions(holdActions, [status.hold.action === "settings" && { id: "settings", label: tr("打开设置", "Settings"), run: openSettings },
          { id: "copy", label: tr("复制详情", "Copy details"), run: () => copyDetails(status.hold, main?.document) }]);
      }
      show(empty, !tasks.length);
      show(list, !!tasks.length);
      const alive = new Set(tasks.map((t) => t.id));
      for (const [id, row] of rows) if (!alive.has(id)) { row.remove(); rows.delete(id); }
      tasks.forEach((task, i) => {
        let row = rows.get(task.id);
        if (!row) rows.set(task.id, row = makeRow(doc, task));
        updateRow(row, task, paused, main);
        if (list.children[i] !== row) list.insertBefore(row, list.children[i] || null);
      });
    };
    const unsubscribe = Q().subscribe(render);
    win.addEventListener("unload", () => { unsubscribe(); if (taskWindow === win) taskWindow = null; }, { once: true });
    doc.addEventListener("keydown", (e) => { if (e.key === "Escape" || (e.key === "w" && (e.ctrlKey || e.metaKey))) win.close(); });
    render();
  }

  // ---- The card in the corner --------------------------------------------
  const card = { node: null, collapsed: false, closed: false, timer: 0, mode: "idle" };

  function dropCard() {
    clearTimeout(card.timer);
    card.timer = 0;
    try { card.node?.remove(); } catch {}
    card.node = null;
  }

  function buildCard(doc) {
    install(doc);
    const node = el(doc, "div", { class: "dr-batch-card" });
    node.badge = el(doc, "span", { class: "dr-batch-badge" });
    node.name = el(doc, "button", { type: "button", class: "dr-batch-title", onclick: () => openWindow() });
    node.fold = el(doc, "button", { type: "button", class: "dr-batch-icon-btn", title: tr("收起", "Collapse"), onclick: (e) => { e.stopPropagation(); card.collapsed = true; renderCard(); } }, "—");
    node.sub = el(doc, "div", { class: "dr-batch-sub" });
    node.fill = el(doc, "div");
    node.bar = el(doc, "div", { class: "dr-batch-bar" }, node.fill);
    node.actions = el(doc, "div", { class: "dr-batch-actions" });
    node.append(el(doc, "div", { class: "dr-batch-head" }, node.badge, node.name, node.fold), node.sub, node.bar, node.actions);
    node.addEventListener("click", () => { if (card.collapsed) { card.collapsed = false; renderCard(); } });
    hostOf(doc).append(node);
    return node;
  }

  function renderCard() {
    const status = Q().getStatus(), { mode, current: task } = status;
    const going = mode === "running" || mode === "paused";
    if (mode !== card.mode) {
      if (going) { card.closed = false; clearTimeout(card.timer); card.timer = 0; }
      else card.collapsed = false;
      card.mode = mode;
    }
    if (mode === "idle" || card.closed || (!going && !status.totalCount)) return dropCard();
    const doc = Q().activeWindow(card.node?.ownerDocument?.defaultView)?.document;
    if (!doc) return;
    if (!card.node?.isConnected) card.node = buildCard(doc);
    const { node } = card;
    const single = status.totalCount === 1, several = going && status.running > 1, ended = status.totalCount - status.queued - status.running;
    const at = Math.min(status.currentIndex + 1, status.totalCount);
    const [label, tone] = mode === "paused" ? [status.hold ? tr("已暂停 · 需要处理", "Paused · action needed") : tr("已暂停", "Paused"), status.hold ? "dr-error" : "dr-paused"]
      : several ? [tr(`同时翻译 ${status.running} 篇`, `${status.running} at a time`), ""]
      : going ? [single ? tr("后台翻译", "Translating") : tr(`批量 ${at}/${status.totalCount}`, `Batch ${at}/${status.totalCount}`), ""]
        : status.failed ? [tr("完成（有失败）", "Done w/ errors"), "dr-error"] : mode === "stopped" ? [tr("已停止", "Stopped"), "dr-paused"] : [tr("已完成", "Done"), "dr-done"];
    setText(node.badge, card.collapsed && several ? `${label} · ${ended}/${status.totalCount}` : card.collapsed && going && status.pageTotal ? `${label} · ${status.pageDone}/${status.pageTotal}` : label);
    setClass(node.badge, ("dr-batch-badge " + tone).trim());
    setClass(node, "dr-batch-card" + (card.collapsed ? " dr-collapsed" : ""));
    for (const part of [node.name, node.fold, node.sub, node.actions]) show(part, !card.collapsed);
    show(node.bar, !card.collapsed && going);
    if (card.collapsed) return;
    const name = several ? tr(`已结束 ${ended}/${status.totalCount} 篇 · 排队 ${status.queued} 篇`, `${ended}/${status.totalCount} ended · ${status.queued} waiting`) : going ? task?.title || tr(`还有 ${status.queued} 篇在等`, `${status.queued} waiting`)
      : tr(`完成 ${status.completed} · 跳过 ${status.skipped} · 没译完 ${status.failed}`, `Done ${status.completed} · Skipped ${status.skipped} · Incomplete ${status.failed}`);
    setText(node.name, name);
    if (node.name.title !== name) node.name.title = name;
    const pages = status.pageTotal ? tr(`${status.pageDone}/${status.pageTotal} 页 · `, `${status.pageDone}/${status.pageTotal} · `) : "";
    const last = going ? null : Q().tasks().filter((t) => t.finishedAt).sort((a, b) => b.finishedAt - a.finishedAt)[0];
    // Shares of all papers: one page number for several of them would jump back and forth.
    const under = several ? Q().tasks().filter((t) => t.state === "running" && t.source === "background") : [];
    setText(node.sub, several && !status.hold ? under.map((t) => `${t.title.length > 26 ? t.title.slice(0, 25) + "…" : t.title}${t.pageTotal ? ` ${t.pageDone}/${t.pageTotal}` : ""}`).join("\n")
      : going ? (status.hold ? status.hold.reason + status.hold.hint : task ? pages + Q().activityText(task) : "")
      : single && last ? (last.idle ? tr("这篇之前已经全部译完，没有重复翻译。", "This paper was already complete; nothing was translated again.") : "") : "");
    show(node.sub, !!node.sub.textContent);
    const whole = several && (ended + under.reduce((sum, t) => sum + (t.pageTotal ? Math.min(1, t.pageDone / t.pageTotal) : 0), 0)) / status.totalCount;
    const width = (several ? Math.max(2, Math.round(whole * 100)) : status.pageTotal ? Math.min(100, Math.round(status.pageDone * 100 / status.pageTotal)) : 4) + "%";
    if (node.fill.style.width !== width) node.fill.style.width = width;
    const list = { id: "list", label: tr("任务列表", "Task list"), run: () => openWindow() };
    setActions(node.actions, going ? [
      mode === "paused" ? { id: "resume", label: tr("继续", "Resume"), primary: true, run: () => Q().resume() } : { id: "pause", label: tr("暂停", "Pause"), run: () => Q().pause() },
      status.hold?.action === "settings" && { id: "settings", label: tr("打开设置", "Settings"), run: openSettings },
      !single && !several && task && { id: "skip", label: tr("跳过这篇", "Skip"), run: () => Q().skipCurrent() },
      { id: "stop", label: single ? tr("停止", "Stop") : tr("全部停止", "Stop all"), run: () => Q().stop() }, list
    ] : [
      status.failed > 0 && { id: "retry", label: tr("重试没译完的", "Retry incomplete"), primary: true, run: () => Q().retryFailed() }, list,
      { id: "close", label: tr("关闭", "Close"), run: () => { card.closed = true; renderCard(); } }
    ]);
    if (!going && !status.failed && !card.timer) card.timer = setTimeout(() => { card.timer = 0; if (card.mode === mode) { card.closed = true; renderCard(); } }, 8000);
  }

  // ---- Prompts -----------------------------------------------------------
  const pops = new Map(); // kind -> node

  function closePop(kind) {
    const node = pops.get(kind);
    pops.delete(kind);
    try {
      const box = node?.parentNode;
      node?.remove();
      if (box && !box.children.length) box.remove();
    } catch {}
  }

  function pop(kind, win, { title, lines = [], actions, bad = false }) {
    closePop(kind);
    const doc = Q().activeWindow(win)?.document;
    if (!doc) return;
    install(doc);
    let box = doc.querySelector(".dr-task-pops");
    if (!box) hostOf(doc).append(box = el(doc, "div", { class: "dr-task-pops" }));
    const buttons = el(doc, "div", { class: "dr-batch-actions" });
    setActions(buttons, [...actions, { id: "close", label: tr("关闭", "Close"), run: () => {} }].filter(Boolean).map((a) => ({ ...a, run: () => { if (!a.keep) closePop(kind); a.run(); } })));
    const node = el(doc, "div", { class: "dr-task-pop" + (bad ? " dr-bad" : ""), role: "alert", "data-kind": kind },
      el(doc, "h3", {}, title), lines.filter(Boolean).map((line) => (typeof line === "string" ? el(doc, "p", {}, line) : el(doc, "p", { class: "dr-muted" }, line.muted))), buttons);
    pops.set(kind, node);
    box.append(node);
  }

  const recent = []; // failed tasks named in the open prompt

  /** A paper could not be finished. The queue goes on underneath. */
  function failed(task, win) {
    if (!pops.has("failed")) recent.length = 0;
    recent.push(task.id);
    const list = recent.map((id) => Q().find(id)).filter((t) => t && ["failed", "partial"].includes(t.state));
    const now = Q().getStatus(), others = now.queued + now.running;
    const goesOn = others ? { muted: tr(`其余 ${others} 篇继续翻译，不受影响。`, `The other ${others} paper(s) continue.`) } : null;
    const tasks = { id: "list", label: tr("任务列表", "Task list"), run: () => openWindow(win) };
    if (list.length > 1) {
      return pop("failed", win, {
        bad: true, title: tr(`${list.length} 篇没有译完`, `${list.length} papers are incomplete`),
        lines: [...list.slice(-3).map((t) => `${quoted(t.title)}${t.failure.reason}`), goesOn],
        actions: [!list.every((t) => t.range) && { id: "retry", label: tr("全部重试", "Retry all"), primary: true, run: () => Q().retry(list.map((t) => t.id)) }, tasks]
      });
    }
    const { failure } = task, saved = task.state === "partial" && task.pageDone && task.pageTotal;
    pop("failed", win, {
      bad: true, title: quoted(task.title) + (task.state === "partial" ? tr("没有全部译完", " is incomplete") : tr("翻译失败", " failed")),
      lines: [
        (task.failedPages.length ? tr(`第 ${task.failedPages.join(", ")} 页：`, `Pages ${task.failedPages.join(", ")}: `) : "") + failure.reason + failure.hint,
        { muted: (saved ? tr(`已完成 ${task.pageDone}/${task.pageTotal} 页，译文已保存。`, `${task.pageDone}/${task.pageTotal} pages are finished and saved.`) : tr("还没有整页译完；已经译出的段落会保留。", "No page is finished yet; passages already translated are kept.")) + failure.note.trim() }, goesOn
      ],
      actions: [!task.range && { id: "retry", label: tr("重试", "Retry"), primary: true, run: () => Q().retry([task.id]) },
        failure.action === "settings" && { id: "settings", label: tr("打开设置", "Settings"), keep: true, run: openSettings },
        { id: "copy", label: tr("复制详情", "Copy details"), keep: true, run: () => copyDetails(failure, Q().activeWindow(win)?.document) }, tasks]
    });
  }

  /** The queue stopped by itself: every paper would fail for this reason. */
  function held(failure, waiting, win) {
    pop("held", win, {
      bad: true, title: tr("翻译队列已暂停", "The translation queue is paused"),
      lines: [failure.reason + failure.hint, { muted: tr(`${waiting} 篇都还在列表里，改好后点「继续」就接着翻。`, `${waiting} paper(s) are kept. Resume once it is fixed.`) }],
      actions: [failure.action === "settings" && { id: "settings", label: tr("打开设置", "Settings"), primary: true, keep: true, run: openSettings },
        { id: "resume", label: tr("继续", "Resume"), run: () => Q().resume() },
        { id: "copy", label: tr("复制详情", "Copy details"), keep: true, run: () => copyDetails(failure, Q().activeWindow(win)?.document) },
        { id: "list", label: tr("任务列表", "Task list"), run: () => openWindow(win) }]
    });
  }

  function notice(failure, win, { title = tr("现在还不能翻译", "Cannot translate yet"), retry = null } = {}) {
    pop("notice", win, {
      bad: true, title, lines: [failure.reason + failure.hint, failure.note && { muted: failure.note.trim() }],
      actions: [retry && { id: "retry", label: tr("重试", "Retry"), primary: true, run: retry },
        failure.action === "settings" && { id: "settings", label: tr("打开设置", "Settings"), keep: true, run: openSettings },
        { id: "copy", label: tr("复制详情", "Copy details"), keep: true, run: () => copyDetails(failure, Q().activeWindow(win)?.document) }]
    });
  }

  function askResume(count, win = null) {
    pop("resume", win, {
      title: tr(`上次还有 ${count} 篇没翻完，要继续吗？`, `${count} paper(s) were not finished last time. Continue?`),
      lines: [{ muted: tr("已译好的页不会重新翻译。你不点「继续」就不会调用模型。", "Finished pages are kept. The model is not called unless you continue.") }],
      actions: [{ id: "resume", label: tr("继续翻译", "Continue"), primary: true, run: () => Q().resumeInterrupted() },
        { id: "list", label: tr("看看是哪些", "Show them"), run: () => openWindow(win) },
        { id: "dismiss", label: tr("不翻了", "Dismiss"), run: () => Q().dismissInterrupted() }]
    });
  }

  // ---- Dialogs -----------------------------------------------------------
  function dialog(win, { label, className = "", build }) {
    const doc = Q().activeWindow(win).document;
    install(doc);
    return new Promise((resolve) => {
      const before = doc.activeElement;
      const backdrop = el(doc, "div", { class: "dr-preflight-backdrop" });
      const box = el(doc, "div", { class: ("dr-preflight-dialog " + className).trim(), role: "dialog", "aria-modal": "true", "aria-label": label });
      const close = (answer = "") => {
        doc.removeEventListener("keydown", onKey, true);
        backdrop.remove();
        try { before?.focus?.({ preventScroll: true }); } catch {}
        resolve(answer);
      };
      const onKey = (e) => {
        if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); return; }
        if (e.key !== "Tab") return;
        const stops = [...box.querySelectorAll("button, input")].filter((n) => !n.disabled), at = stops.indexOf(doc.activeElement);
        e.preventDefault();
        e.stopPropagation();
        stops[(at + (e.shiftKey ? stops.length - 1 : 1) + (at < 0 && e.shiftKey ? 1 : 0)) % stops.length]?.focus();
      };
      doc.addEventListener("keydown", onKey, true);
      backdrop.addEventListener("click", (e) => { if (e.target === backdrop) close(); });
      build(doc, box, close);
      backdrop.append(box);
      hostOf(doc).append(backdrop);
      box.querySelector("button.dr-primary")?.focus();
    });
  }

  function ask(win, { title, text, choices }) {
    return dialog(win, {
      label: title, className: "dr-ask",
      build(doc, box, close) {
        box.append(el(doc, "h2", {}, title), el(doc, "p", {}, text), el(doc, "div", { class: "dr-preflight-actions" },
          el(doc, "button", { type: "button", "data-action": "cancel", onclick: () => close() }, tr("取消", "Cancel")),
          choices.map((c) => el(doc, "button", { type: "button", "data-action": c.id, class: c.primary ? "dr-primary" : "", onclick: () => close(c.id) }, c.label))));
      }
    });
  }

  /** "Translate" on a finished paper. Resolves to "open", "again" or "". */
  const askDone = (win, { title, pages, reading = false }) => ask(win, {
    title: tr("这篇已经全部译完", "This paper is already translated"),
    text: tr(`${quoted(title)}共 ${pages} 页，译文都已保存，不需要再翻译。重新翻译会再次调用模型并产生费用，现有译文会先备份。`,
      `${quoted(title)}: all ${pages} pages are saved. Retranslating calls the model again and may cost money; the current text is backed up first.`),
    choices: [{ id: "again", label: tr("重新翻译…", "Retranslate…"), primary: reading }, !reading && { id: "open", label: tr("打开对照", "Open parallel view"), primary: true }].filter(Boolean)
  });

  const askAgain = (win, { title }) => ask(win, {
    title: tr("重新翻译全文？", "Retranslate the whole paper?"),
    text: tr(`${quoted(title)}会从头再翻译一遍，再次产生模型费用。现有译文会先备份；中途停止时，没重译到的页保留原来的译文。`,
      `${quoted(title)} will be translated from the start and may cost money again. The current text is backed up; pages not reached keep it.`),
    choices: [{ id: "again", label: tr("重新翻译", "Retranslate"), primary: true }]
  });

  /** Asked before translating several papers: what is there, what will run, with which model. */
  async function preflight({ title, collection = null, items = null, win = null }) {
    const queue = Q(), target = queue.activeWindow(win);
    if (!target?.document) return;
    if (!DeepRead.LLM.isConfigured()) {
      notice(queue.failureOf(Object.assign(new Error(DeepRead.t("error.noLLM")), { setup: true })), target);
      return;
    }
    let includeSub = true, skipDone = true, exportDual = false, entries = [], scan = 0, rescan;
    dialog(target, {
      label: title,
      build(doc, box, close) {
        const heading = el(doc, "h2", {}, title || tr("批量翻译文献", "Batch translate PDFs"));
        const meta = el(doc, "div", { class: "dr-preflight-meta" }, tr(`当前配置：${queue.currentConfigLabel()} · 可能产生解析/模型费用`, `Active: ${queue.currentConfigLabel()} · Parsing/LLM charges may apply`));
        const summaryBox = el(doc, "div", { class: "dr-preflight-summary" });
        const listBox = el(doc, "div", { class: "dr-preflight-list" });
        const checks = el(doc, "div", { class: "dr-preflight-checks" });
        const startBtn = el(doc, "button", { type: "button", class: "dr-primary", disabled: true }, tr("开始翻译", "Start"));
        const chosen = () => (skipDone ? entries.filter((e) => e.status !== "done") : entries);
        const refresh = () => {
          const counts = queue.summarizeStatuses(entries), selected = chosen();
          summaryBox.textContent = counts.total
            ? tr(`共 ${counts.total} 篇 PDF（已译完 ${counts.done} · 部分 ${counts.partial} · 未译 ${counts.fresh}）· 本次将处理 ${selected.length} 篇`,
              `${counts.total} PDF(s) (${counts.done} done · ${counts.partial} partial · ${counts.fresh} new) · Will run ${selected.length}`)
            : tr("未找到可翻译的 PDF 附件。", "No PDF attachments found.");
          listBox.replaceChildren(...entries.map((e) => el(doc, "div", { class: "dr-preflight-row" },
            el(doc, "span", { class: "dr-preflight-row-title", title: e.title }, e.title),
            el(doc, "span", { class: `dr-preflight-row-state ${e.status === "done" ? "dr-done" : e.status === "partial" ? "dr-partial" : ""}`.trim() }, queue.statusLabel(e)))));
          startBtn.disabled = !selected.length;
          startBtn.textContent = selected.length ? tr(`开始翻译（${selected.length} 篇）`, `Start (${selected.length})`) : tr("无可翻译文献", "Nothing to run");
        };
        rescan = async () => {
          const mine = ++scan;
          summaryBox.textContent = tr("正在扫描文献库…", "Scanning library…");
          startBtn.disabled = true;
          try {
            const found = await queue.inspectAttachments(await queue.resolveAttachments(collection ? queue.collectCollectionItems(collection, includeSub) : items || []));
            if (mine !== scan) return;
            entries = found;
            refresh();
          } catch (error) {
            if (mine === scan) summaryBox.textContent = tr("扫描失败：", "Scan failed: ") + DeepRead.util.formatError(error);
          }
        };
        const check = (text, checked, change) => {
          const input = el(doc, "input", { type: "checkbox", checked });
          input.addEventListener("change", () => change(input.checked));
          checks.append(el(doc, "label", {}, input, text));
        };
        if (collection) check(tr("包含子文件夹", "Include subcollections"), true, (on) => { includeSub = on; rescan(); });
        check(tr("跳过已翻译完成的文献（推荐）", "Skip completed PDFs (recommended)"), true, (on) => { skipDone = on; refresh(); });
        check(tr("翻译完成后自动导回双语 PDF 附件", "Auto-attach bilingual PDF when done"), false, (on) => { exportDual = on; });
        startBtn.addEventListener("click", () => { const list = chosen(); close("start"); queue.enqueue(list, { exportDual, win: target }); });
        box.append(heading, meta, summaryBox, checks, listBox, el(doc, "div", { class: "dr-preflight-actions" },
          el(doc, "button", { type: "button", onclick: () => close() }, tr("取消", "Cancel")), startBtn));
      }
    });
    await rescan();
  }

  let unsubscribe = null;
  DeepRead.TaskUI = {
    start() { unsubscribe ||= Q().subscribe(renderCard); },
    openWindow, failed, held, notice, askResume, askDone, askAgain, preflight, dismissHeld: () => closePop("held"),
    shutdown() {
      dropCard();
      Object.assign(card, { mode: "idle", closed: false, collapsed: false });
      for (const kind of [...pops.keys()]) closePop(kind);
      if (isOpen()) taskWindow.close();
      for (const win of Zotero.getMainWindows?.() || []) {
        win.document?.querySelectorAll(".dr-preflight-backdrop, .dr-batch-card, .dr-task-pops").forEach((n) => n.remove());
        win.document?.getElementById("deepread-tasks-css")?.remove();
      }
    }
  };
})();
