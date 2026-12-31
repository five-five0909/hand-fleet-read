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
  const setTip = (node, text) => { if (node.title !== text) node.title = text; };
  const setWidth = (node, part) => { const width = Math.round(part * 100) + "%"; if (node.style.width !== width) node.style.width = width; };
  const show = (node, visible) => { if (node.hidden === visible) node.hidden = !visible; };
  const install = (doc) => DeepRead.util.injectStylesheet(doc, "chrome://deepread/content/styles/tasks.css", "deepread-tasks-css");
  const hostOf = (doc) => doc.body || doc.documentElement;

  /** A button that is still wanted stays the same node: it may have the focus, a menu, or a click on its way. */
  function setActions(box, actions) {
    const wanted = actions.filter(Boolean);
    box.handlers = Object.fromEntries(wanted.map((a) => [a.id, a.run]));
    const signature = wanted.map((a) => [a.id, a.label, !!a.primary].join(":")).join("|");
    if (box.getAttribute("data-set") === signature) return;
    box.setAttribute("data-set", signature);
    const old = new Map([...box.children].map((node) => [node.getAttribute("data-action"), node]));
    wanted.forEach((a, i) => {
      const node = old.get(a.id) || el(box.ownerDocument, "button", { type: "button", "data-action": a.id, title: a.tip || a.name, "aria-label": a.name,
        "aria-haspopup": a.name || a.menu ? "menu" : null, onclick: (event) => box.handlers[a.id]?.(event.currentTarget) });
      old.delete(a.id);
      setText(node, a.label);
      setClass(node, "dr-task-btn" + (a.primary ? " dr-primary" : ""));
      if (box.children[i] !== node) box.insertBefore(node, box.children[i] || null);
    });
    for (const node of old.values()) node.remove();
  }

  /** The settings, at the part a failure is about. */
  function openSettings(failure = null) {
    DeepRead.prefSection = failure ? (/^parser/.test(failure.kind) || /Token|解析|pars/i.test(failure.reason) ? "deepread-pref-parser-title" : "deepread-pref-llm-title") : "";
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
  /** A rough time, or "" when there is nothing to go by. */
  const remaining = (ms) => {
    if (!ms) return "";
    const min = ms / 60e3, hours = Math.round(min / 30) / 2;
    return min < 1 ? tr("不到 1 分钟", "less than a minute") : min < 60 ? tr(`约 ${Math.ceil(min)} 分钟`, `about ${Math.ceil(min)} min`) : tr(`约 ${hours} 小时`, `about ${hours} h`);
  };
  const clock = (at) => {
    const d = new Date(at), two = (n) => String(n).padStart(2, "0"), today = new Date().toDateString() === d.toDateString();
    return (today ? "" : `${d.getMonth() + 1}/${d.getDate()} `) + `${two(d.getHours())}:${two(d.getMinutes())}`;
  };

  // ---- One task ----------------------------------------------------------
  const STEPS = { open: ["打开中", "Opening"], parse: ["解析中", "Parsing"], terms: ["统一术语", "Terms"], translate: ["翻译中", "Translating"], export: ["导出中", "Exporting"] };
  function badge(task, paused) {
    switch (task.state) {
      case "running": return paused && task.source === "background" ? [tr("已暂停", "Paused"), "dr-paused"]
        : [task.source === "reader" ? tr("阅读器中", "In reader") : task.restart && task.phase === "translate" ? tr("重译中", "Redoing") : tr(...(STEPS[task.phase] || STEPS.translate)), ""];
      case "queued": return [task.restart ? tr("等待重译", "To redo") : tr("排队", "Waiting"), "dr-paused"];
      case "interrupted": return [tr("上次未完成", "Unfinished"), "dr-paused"];
      case "done": return [tr("已完成", "Done"), "dr-done"];
      case "partial": return [tr("部分完成", "Partial"), "dr-error"];
      case "failed": return [tr("失败", "Failed"), "dr-error"];
      default: return [tr("已停止", "Stopped"), "dr-paused"];
    }
  }

  function taskLine(task, place) {
    const took = task.finishedAt && task.startedAt ? span(task.finishedAt - task.startedAt) : "";
    const saved = task.state !== "failed" && task.pageDone && task.pageTotal ? tr(`已完成的 ${task.pageDone} 页都保存了`, `${task.pageDone} finished page(s) are saved`) : "";
    switch (task.state) {
      case "running": return Q().activityText(task) + tr(` · 已用 ${span(Date.now() - task.startedAt)}`, ` · ${span(Date.now() - task.startedAt)}`);
      case "queued": return task.failure ? task.failure.reason + tr("改好后点「继续」。", " Fix it, then resume.") : place === 1 ? tr("下一篇就是它", "Next") : tr(`前面还有 ${place - 1} 篇`, `${place - 1} before it`);
      case "interrupted": return tr("Zotero 关闭时还没翻完，继续时会接着翻。", "Zotero was closed before the end; it continues from there.");
      case "done": return [task.note, clock(task.finishedAt), took && !task.idle && tr(`用时 ${took}`, `took ${took}`)].filter(Boolean).join(" · ");
      case "stopped": return [saved, clock(task.finishedAt)].filter(Boolean).join(" · ");
      default: return Q().failureText(task) + (saved ? " " + saved + tr("。", ".") : "");
    }
  }

  /** Shows the entry in the library. */
  async function showInLibrary(task, win) {
    const item = await Q().itemOf(task), main = Q().activeWindow(win);
    if (!item) return DeepRead.Toast?.show?.(main?.document, tr("这篇文献已经不在文库里了。", "This paper is no longer in the library."), "warning");
    main.focus();
    main.Zotero_Tabs?.select?.("zotero-pane");
    await main.ZoteroPane?.selectItem?.(item.parentItemID || item.id);
  }

  function taskActions(task, doc, win, place) {
    const id = task.id, bad = ["failed", "partial"].includes(task.state), ended = bad || ["done", "stopped"].includes(task.state);
    const withItem = (run) => async () => {
      const item = await Q().itemOf(task);
      if (item) run(item);
      else DeepRead.Toast?.show?.(doc, tr("这篇文献已经不在文库里了。", "This paper is no longer in the library."), "warning");
    };
    const again = (label, primary) => !task.range && { id: "retry", label, primary, run: () => Q().retry([id]) };
    const open = { id: "open", label: tr("打开对照", "Open"), run: withItem((item) => Q().openAndCompare(item, win)) };
    const more = { id: "more", label: "⋯", name: tr("更多操作", "More actions"), run: (anchor) => DeepRead.UI.openMenu(anchor, [
      bad && { id: "copy", label: tr("复制错误详情", "Copy error details"), action: () => copyDetails(task.failure, doc) },
      bad && { ...open, action: open.run },
      ended && !task.range && { id: "redo", label: tr("重新翻译全文…", "Retranslate…"), action: withItem((item) => Q().retranslateOne(item, win)) },
      { id: "library", label: tr("在文库中显示", "Show in library"), action: () => showInLibrary(task, win) },
      ended && { separator: true },
      ended && { id: "remove", label: tr("从列表移除（译文保留）", "Remove from the list (keeps the translation)"), action: () => Q().remove(id) }
    ], { label: tr("更多操作", "More actions") }) };
    if (task.state === "running") return [open, { id: "stop", label: tr("停止", "Stop"), run: () => Q().stopTask(id) }, more];
    if (task.state === "queued") return [place > 1 && { id: "promote", label: tr("优先翻译", "Do next"), run: () => Q().promote(id) }, { id: "stop", label: tr("取消排队", "Cancel"), run: () => Q().stopTask(id) }, more];
    if (task.state === "interrupted") return [again(tr("继续翻译", "Continue"), true), { id: "stop", label: tr("不翻了", "Dismiss"), run: () => Q().stopTask(id) }, more];
    if (bad) return [again(tr("重试", "Retry"), true), task.failure?.action === "settings" && { id: "settings", label: tr("打开设置", "Settings"), run: () => openSettings(task.failure) }, more];
    return [task.state === "stopped" && again(tr("继续翻译", "Continue")), open, more];
  }

  function makeRow(doc, task, win) {
    const row = el(doc, "li", { class: "dr-task", "data-id": task.id });
    row.badge = el(doc, "span", { class: "dr-batch-badge" });
    row.title_ = el(doc, "button", { type: "button", class: "dr-task-title", onclick: async () => {
      const now = Q().find(task.id), item = now && await Q().itemOf(now);
      if (item) Q().openAndCompare(item, win);
    } });
    row.pages = el(doc, "span", { class: "dr-task-pages" });
    row.fill = el(doc, "div");
    row.bar = el(doc, "div", { class: "dr-batch-bar" }, row.fill);
    row.line = el(doc, "div", { class: "dr-task-line" });
    row.actions = el(doc, "div", { class: "dr-task-actions" });
    row.append(el(doc, "div", { class: "dr-task-head" }, row.badge, row.title_, row.pages), row.bar, el(doc, "div", { class: "dr-task-foot" }, row.line, row.actions));
    return row;
  }
  /** `place`: where a waiting paper stands, from 1. */
  function updateRow(row, task, paused, win, place) {
    const [label, tone] = badge(task, paused), running = task.state === "running", bad = ["failed", "partial"].includes(task.state);
    setClass(row, "dr-task" + (running || bad ? "" : " dr-short"));
    setText(row.badge, label);
    setClass(row.badge, ("dr-batch-badge " + tone).trim());
    const title = task.title + (task.range ? tr(`（第 ${task.range} 页）`, ` (pages ${task.range})`) : "");
    setText(row.title_, title);
    setTip(row.title_, title + tr("\n点击打开双栏对照", "\nClick to open the parallel view"));
    const parse = Q().parseProgress(task);
    setText(row.pages, parse ? tr(`解析 ${parse.done}/${parse.total} 页`, `parsed ${parse.done}/${parse.total}`) : task.pageTotal ? tr(`${task.pageDone}/${task.pageTotal} 页`, `${task.pageDone}/${task.pageTotal}`) : "");
    const share = parse ? parse.done / parse.total : task.pageTotal ? Math.min(1, task.pageDone / task.pageTotal) : 0;
    show(row.bar, running);
    // Nothing to count yet: show that something is going on instead of an empty bar.
    setClass(row.bar, "dr-batch-bar" + (parse ? " dr-parse" : "") + (running && !share && !(paused && task.source === "background") ? " dr-wait" : ""));
    setWidth(row.fill, share);
    setText(row.line, taskLine(task, place));
    setTip(row.line, running ? task.step : "");
    setClass(row.line, "dr-task-line" + (bad ? " dr-bad" : ""));
    setActions(row.actions, taskActions(task, row.ownerDocument, win, place));
  }

  // ---- The window --------------------------------------------------------
  let taskWindow = null;
  const isOpen = () => { try { return !!taskWindow && !taskWindow.closed; } catch { return false; } };
  const inView = () => isOpen() && taskWindow.windowState !== taskWindow.STATE_MINIMIZED;

  function savedSize() {
    const [, width, height] = /^(\d+)x(\d+)$/.exec(String(DeepRead.prefs?.get?.("tasks.window") || "")) || [];
    return { width: Math.max(420, Number(width) || 720), height: Math.max(300, Number(height) || 600) };
  }

  function openWindow(from = null) {
    for (const button of buttons.values()) button.hint?.remove();
    if (isOpen()) {
      if (taskWindow.windowState === taskWindow.STATE_MINIMIZED) taskWindow.restore();
      taskWindow.focus();
      return taskWindow;
    }
    const main = Q().activeWindow(from), { width, height } = savedSize();
    taskWindow = main.openDialog("chrome://deepread/content/tasks.xhtml", "deepread-tasks", `chrome,dialog=no,resizable,centerscreen,width=${width},height=${height}`);
    const opened = taskWindow;
    // Whatever the prompt says is in the list as well.
    opened.addEventListener("load", () => { mountWindow(opened, main); unseen = ""; closePop("failed"); renderCard(); }, { once: true });
    return opened;
  }

  const GROUPS = [
    { id: "running", states: ["running"], label: () => tr("正在翻译", "Running") },
    { id: "queued", states: ["queued"], label: () => tr("排队", "Waiting") },
    { id: "interrupted", states: ["interrupted"], label: () => tr("上次未完成", "Unfinished") },
    { id: "incomplete", states: ["failed", "partial"], label: () => tr("没译完", "Incomplete") },
    { id: "stopped", states: ["stopped"], label: () => tr("已停止", "Stopped") },
    { id: "done", states: ["done"], label: () => tr("完成", "Done") }
  ];

  /** One sentence about the whole queue. */
  function headline(status, tasks) {
    const eta = remaining(status.left);
    if (status.mode === "paused") return status.hold ? tr("已暂停，需要处理", "Paused, action needed") : tr("已暂停", "Paused") + (status.queued ? tr(`，还有 ${status.queued} 篇在等`, `, ${status.queued} waiting`) : "");
    if (status.mode === "running") return tr(`正在翻译 ${status.running} 篇`, `Translating ${status.running}`) + (eta ? tr(`，还需${eta}`, `, ${eta} left`) : "") + (status.slowed ? tr("（模型服务限流，已自动放慢）", " (slowed down: the service limits requests)") : "");
    if (tasks.some((task) => task.state === "running")) return tr("正在阅读器里翻译", "Translating in the reader");
    const bad = tasks.filter((task) => ["failed", "partial"].includes(task.state)).length;
    return bad ? tr(`有 ${bad} 篇没译完`, `${bad} incomplete`) : tr("没有正在进行的任务", "Nothing is running");
  }

  function mountWindow(win, main) {
    const doc = win.document;
    install(doc);
    DeepRead.UI.install(doc);
    doc.title = tr("翻译任务 · hand-fleet-read", "Translation tasks · hand-fleet-read");
    const summary = el(doc, "div", { class: "dr-tasks-headline", role: "status" });
    const actions = el(doc, "div", { class: "dr-task-actions" });
    const { min, max } = Q().PARALLEL;
    const less = el(doc, "button", { type: "button", class: "dr-task-btn", "data-action": "fewer", "aria-label": tr("少一篇", "One less"), onclick: () => Q().setPapersAtOnce(Q().papersAtOnce() - 1) }, "−");
    const more = el(doc, "button", { type: "button", class: "dr-task-btn", "data-action": "more", "aria-label": tr("多一篇", "One more"), onclick: () => Q().setPapersAtOnce(Q().papersAtOnce() + 1) }, "+");
    const number = el(doc, "span", { class: "dr-tasks-number", "aria-live": "polite" });
    const parallel = el(doc, "div", { class: "dr-tasks-parallel", role: "group" }, el(doc, "span", {}, tr("同时翻译", "At a time")), less, number, more);
    const requests = el(doc, "span", { class: "dr-tasks-requests" });
    const chips = el(doc, "div", { class: "dr-tasks-summary", role: "group", "aria-label": tr("按状态筛选", "Filter by state") });
    const search = el(doc, "input", { type: "search", class: "dr-tasks-search", placeholder: tr("搜标题", "Find a title"), "aria-label": tr("搜标题", "Find a title") });
    const holdText = el(doc, "span"), holdActions = el(doc, "div", { class: "dr-task-actions" });
    const hold = el(doc, "div", { class: "dr-tasks-hold", role: "alert" }, holdText, holdActions);
    const list = el(doc, "ul", { class: "dr-tasks-list" });
    const empty = el(doc, "div", { class: "dr-tasks-empty" });
    doc.body.replaceChildren(el(doc, "div", { class: "dr-tasks-bar" }, el(doc, "div", { class: "dr-tasks-top" }, summary, actions), el(doc, "div", { class: "dr-tasks-top" }, chips, search, requests, parallel)), hold, list, empty);
    const rows = new Map(), chip = new Map();
    const order = { running: 0, queued: 1, interrupted: 2 };
    let filter = "";
    const makeChip = (id) => {
      const node = el(doc, "button", { type: "button", class: "dr-chip", "data-filter": id || "all", onclick: () => { filter = filter === id ? "" : id; list.scrollTop = 0; render(); } });
      chip.set(id, node);
      return node;
    };
    chips.append(makeChip(""), ...GROUPS.map((group) => makeChip(group.id)));
    const render = () => {
      const all = Q().tasks(), waiting = all.filter((task) => task.state === "queued").map((task) => task.id);
      const tasks = all.map((task, i) => ({ task, i })).sort((a, b) =>
        (order[a.task.state] ?? 3) - (order[b.task.state] ?? 3) || (a.task.finishedAt && b.task.finishedAt ? b.task.finishedAt - a.task.finishedAt : 0) || a.i - b.i).map((x) => x.task);
      const status = Q().getStatus(), paused = status.mode === "paused";
      const count = (...states) => tasks.filter((t) => states.includes(t.state)).length;
      setText(summary, headline(status, tasks));
      const counts = new Map(GROUPS.map((group) => [group.id, count(...group.states)]));
      if (filter && !counts.get(filter)) filter = "";
      for (const [id, node] of chip) {
        const n = id ? counts.get(id) : tasks.length;
        setText(node, `${id ? GROUPS.find((group) => group.id === id).label() : tr("全部", "All")} ${n}`);
        node.setAttribute("aria-pressed", String(filter === id));
        show(node, n > 0 && (!!id || [...counts.values()].filter(Boolean).length > 1));
      }
      show(search, tasks.length > 12 || !!search.value);
      setText(requests, status.running ? tr(`请求 ${status.requests}/${status.requestLimit}`, `${status.requests}/${status.requestLimit} requests`) : "");
      setTip(requests, tr("正在等模型回复的请求数 / 上限。上限是设置里的「并发数」。", "Requests waiting for the model / the limit, which is the concurrency in the settings."));
      const atOnce = Q().papersAtOnce();
      setText(number, tr(`${atOnce} 篇`, String(atOnce)));
      less.disabled = atOnce <= min;
      more.disabled = atOnce >= max;
      setTip(parallel, tr(`最多同时翻译几篇。所有文献合起来仍不超过设置里的「并发数」（现在 ${status.requestLimit} 个请求），先开始的优先；每篇会占用一个 PDF 标签页的内存。`,
        `How many papers are translated at a time. Together they keep to the concurrency in the settings (now ${status.requestLimit} requests); the first one started comes first. Each takes the memory of a PDF tab.`));
      const going = status.mode === "running" || paused, bad = tasks.filter((t) => ["failed", "partial"].includes(t.state) && !t.range).length;
      setActions(actions, [
        going && (paused ? { id: "resume", label: tr("继续", "Resume"), primary: true, run: () => Q().resume() } : { id: "pause", label: tr("暂停", "Pause"), tip: tr("不再发新请求；已发出的会等它返回并保存。", "Sends nothing new; replies under way are still saved."), run: () => Q().pause() }),
        going && { id: "stop-all", label: tr("全部停止", "Stop all"), tip: tr("正在翻译和排队的都停下。已译好的页会保留，停下后可以一键继续。", "Stops everything. Finished pages stay, and one click goes on again."), run: () => Q().stop() },
        count("interrupted") > 0 && { id: "continue", label: tr("继续上次的翻译", "Continue unfinished"), primary: !going, run: () => { closePop("resume"); Q().resumeInterrupted(); } },
        status.halted > 0 && { id: "resume-halted", label: tr(`继续刚停止的 ${status.halted} 篇`, `Continue the ${status.halted} stopped`), primary: !going, run: () => Q().resumeHalted() },
        bad > 0 && { id: "retry-all", label: tr(`重试没译完的 ${bad} 篇`, `Retry ${bad} incomplete`), run: () => Q().retryFailed() },
        count("done", "failed", "partial", "stopped") > 0 && { id: "clear", label: tr("清理列表", "Tidy up"), menu: true, tip: tr("只清理这个列表，译文都保留。", "Only tidies this list. Translations are kept."), run: (anchor) => DeepRead.UI.openMenu(anchor, [
          count("done") > 0 && { id: "clear-done", label: tr(`移除已完成的 ${count("done")} 篇`, `Remove ${count("done")} done`), action: () => Q().clearFinished(["done"]) },
          count("stopped") > 0 && { id: "clear-stopped", label: tr(`移除已停止的 ${count("stopped")} 篇`, `Remove ${count("stopped")} stopped`), action: () => Q().clearFinished(["stopped"]) },
          count("failed", "partial") > 0 && { id: "clear-failed", label: tr(`移除没译完的 ${count("failed", "partial")} 篇`, `Remove ${count("failed", "partial")} incomplete`), action: () => Q().clearFinished(["failed", "partial"]) },
          { id: "clear-all", label: tr("移除所有已结束的", "Remove everything that has ended"), action: () => Q().clearFinished() }
        ], { label: tr("清理列表（译文都保留）", "Tidy up the list (translations are kept)") }) }
      ]);
      show(hold, !!status.hold);
      if (status.hold) {
        setText(holdText, tr("队列已暂停：", "Queue paused: ") + status.hold.reason + status.hold.hint);
        setActions(holdActions, [status.hold.action === "settings" && { id: "settings", label: tr("打开设置", "Settings"), run: () => openSettings(Q().getStatus().hold) },
          { id: "copy", label: tr("复制详情", "Copy details"), run: () => copyDetails(Q().getStatus().hold, doc) }]);
      }
      const words = search.value.trim().toLowerCase(), states = GROUPS.find((group) => group.id === filter)?.states;
      const shown = tasks.filter((task) => (!states || states.includes(task.state)) && (!words || task.title.toLowerCase().includes(words)));
      setText(empty, tasks.length ? tr("没有符合的任务。", "No task matches.") : tr("还没有翻译任务。在文献上点右键，选「hand-fleet-read → 翻译全文」。", "No translation tasks yet. Right-click a paper and choose hand-fleet-read → Translate PDF."));
      show(empty, !shown.length);
      show(list, !!shown.length);
      const alive = new Set(shown.map((t) => t.id));
      for (const [id, row] of rows) if (!alive.has(id)) { row.remove(); rows.delete(id); }
      shown.forEach((task, i) => {
        let row = rows.get(task.id);
        if (!row) rows.set(task.id, row = makeRow(doc, task, main));
        updateRow(row, task, paused, main, waiting.indexOf(task.id) + 1);
        if (list.children[i] !== row) list.insertBefore(row, list.children[i] || null);
      });
    };
    search.addEventListener("input", render);
    const unsubscribe = Q().subscribe(render);
    win.addEventListener("sizemodechange", () => renderCard());
    win.addEventListener("unload", () => {
      unsubscribe();
      DeepRead.UI.uninstall(doc);
      if (taskWindow !== win) return;
      if (win.windowState === win.STATE_NORMAL) DeepRead.prefs.set("tasks.window", `${win.innerWidth}x${win.innerHeight}`);
      taskWindow = null;
      renderCard();
      pointOut();
    }, { once: true });
    doc.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && search.value) { search.value = ""; render(); }
      else if (e.key === "Escape" || (e.key === "w" && (e.ctrlKey || e.metaKey))) win.close();
      else if (e.key === "f" && (e.ctrlKey || e.metaKey) && !search.hidden) { e.preventDefault(); search.focus(); }
    });
    render();
  }

  // ---- The button beside Zotero's sync button ------------------------------
  // Always there while the list has something in it, so that a closed window can be opened again.
  const buttons = new Map(); // main window -> its button
  let unseen = "";      // how the last run ended, until the user has looked
  const XUL_NS = "http://www.mozilla.org/keymaster/gatekeeper/there.is.only.xul";

  function addButton(win) {
    const doc = win?.document, box = doc?.getElementById("zotero-pq-buttons"), sync = doc?.getElementById("zotero-tb-sync");
    if (!(box || sync) || doc.getElementById("dr-tasks-button")) return;
    install(doc);
    const node = doc.createElementNS(XUL_NS, "toolbarbutton");
    node.id = "dr-tasks-button";
    node.setAttribute("class", "zotero-tb-button");
    node.setAttribute("tabindex", "-1");
    const count = el(doc, "span", { class: "dr-tasks-count" }), fill = el(doc, "span"), line = el(doc, "span", { class: "dr-tasks-line" }, fill);
    node.append(el(doc, "span", { class: "dr-tasks-icon" }), count, line);
    node.addEventListener("command", () => { DeepRead.prefs.set("tasks.buttonKnown", true); openWindow(win); });
    if (box) box.append(node);
    else sync.before(node);
    buttons.set(win, { node, count, fill, line, hint: null });
    renderButtons();
  }
  function removeButton(win) {
    const button = buttons.get(win);
    buttons.delete(win);
    try { button?.hint?.remove(); button?.node.remove(); } catch {}
  }

  function renderButtons() {
    if (!buttons.size) return;
    const tasks = Q().tasks(), status = Q().getStatus();
    const under = tasks.filter((task) => task.state === "running"), waiting = tasks.filter((task) => task.state === "queued").length, left = under.length + waiting;
    const bad = tasks.filter((task) => ["failed", "partial"].includes(task.state)).length, old = tasks.filter((task) => task.state === "interrupted").length;
    const [text, tone] = left ? [status.mode === "paused" ? "Ⅱ " + left : String(left), status.hold ? "bad" : status.mode === "paused" ? "paused" : "busy"]
      : unseen === "bad" ? [String(bad || "!"), "bad"] : unseen === "good" ? ["✓", "good"] : ["", ""];
    const tip = [tr("翻译任务", "Translation tasks") + tr("：", ": ") + (left ? headline(status, tasks) + (waiting && status.mode === "running" ? tr(`，排队 ${waiting} 篇`, `, ${waiting} waiting`) : "")
      : bad ? tr(`有 ${bad} 篇没译完`, `${bad} incomplete`) : old ? tr(`上次有 ${old} 篇没翻完`, `${old} unfinished`) : tr("都结束了", "all have ended")), tr("点击打开任务列表", "Click to open the list")].join("\n");
    for (const [win, { node, count, fill, line }] of buttons) {
      try {
        show(node, tasks.length > 0);
        setText(count, text);
        show(count, !!text);
        if (node.dataset.tone !== tone) node.dataset.tone = tone;
        setWidth(fill, left ? share(status) : 0);
        show(line, left > 0);
        if (node.getAttribute("tooltiptext") !== tip) { node.setAttribute("tooltiptext", tip); node.setAttribute("aria-label", tip.replace("\n", tr("。", ". "))); }
      } catch { buttons.delete(win); }
    }
  }

  /** The window was closed while papers are being translated: say where it went, until that is known. */
  function pointOut() {
    const { mode } = Q().getStatus();
    if (DeepRead.prefs.get("tasks.buttonKnown") === true || !["running", "paused"].includes(mode)) return;
    const win = Q().activeWindow(), button = buttons.get(win), doc = win?.document;
    if (!button || button.node.hidden) return;
    button.hint?.remove();
    const at = button.node.getBoundingClientRect();
    const hint = button.hint = el(doc, "div", { class: "dr-task-hint", role: "status", onclick: () => hint.remove() }, tr("翻译还在后台继续。点这个图标随时打开任务列表。", "The translation goes on. Click this icon to open the list at any time."));
    hint.style.top = `${Math.round(at.bottom + 8)}px`;
    hint.style.right = `${Math.max(8, Math.round(win.innerWidth - at.right - 6))}px`;
    hostOf(doc).append(hint);
    setTimeout(() => { try { hint.remove(); } catch {} }, 9000);
  }

  // ---- The card in the corner --------------------------------------------
  // It reports in the library. A reader tab needs the room; the button above says the same there.
  const card = { node: null, closed: false, timer: 0, mode: "idle" };
  const reading = (win) => { try { return !!win.Zotero_Tabs?.selectedID && win.Zotero_Tabs.selectedID !== "zotero-pane"; } catch { return false; } };

  /** Prompts, short messages and the card share one corner and never cover each other. */
  function dock(doc) {
    install(doc);
    let node = doc.querySelector(".dr-task-dock");
    if (!node) hostOf(doc).append(node = el(doc, "div", { class: "dr-task-dock" }));
    return node;
  }

  function dropCard() {
    clearTimeout(card.timer);
    card.timer = 0;
    try { card.node?.remove(); } catch {}
    card.node = null;
  }

  function buildCard(doc) {
    const node = el(doc, "div", { class: "dr-batch-card" });
    node.badge = el(doc, "span", { class: "dr-batch-badge" });
    node.name = el(doc, "button", { type: "button", class: "dr-batch-title", onclick: () => openWindow() });
    node.fold = el(doc, "button", { type: "button", class: "dr-batch-icon-btn", onclick: () => { card.closed = true; renderCard(); pointOut(); } }, "—");
    node.sub = el(doc, "div", { class: "dr-batch-sub" });
    node.fill = el(doc, "div");
    node.bar = el(doc, "div", { class: "dr-batch-bar" }, node.fill);
    node.actions = el(doc, "div", { class: "dr-batch-actions" });
    node.append(el(doc, "div", { class: "dr-batch-head" }, node.badge, node.name, node.fold), node.sub, node.bar, node.actions);
    setTip(node.fold, tr("收起。右上角的图标可以随时打开任务列表", "Hide. The icon at the top right opens the list"));
    node.fold.setAttribute("aria-label", node.fold.title);
    dock(doc).append(node);
    return node;
  }

  /** How much of the run is done, 0 to 1. One page number for several papers would jump back and forth. */
  function share(status) {
    const under = Q().tasks().filter((t) => t.state === "running" && t.source === "background");
    const ended = status.totalCount - status.queued - status.running;
    return status.totalCount ? (ended + under.reduce((sum, t) => sum + (t.pageTotal ? Math.min(1, t.pageDone / t.pageTotal) : 0), 0)) / status.totalCount : 0;
  }

  /** The result stays until somebody is there to read it, and then a little longer. */
  function endCard(mode) {
    const { node } = card, doc = node?.ownerDocument;
    if (card.timer || !node) return;
    if (!doc.hasFocus()) { doc.defaultView.addEventListener("focus", () => { if (card.node === node && card.mode === mode) endCard(mode); }, { once: true }); return; }
    card.timer = setTimeout(() => {
      card.timer = 0;
      if (card.node !== node || card.mode !== mode) return;
      if (node.matches(":hover, :focus-within")) return endCard(mode);
      card.closed = true;
      renderCard();
    }, 8000);
  }

  function renderCard() {
    const status = Q().getStatus(), { mode, current: task } = status;
    const going = mode === "running" || mode === "paused";
    if (mode !== card.mode) {
      if (going) { card.closed = false; clearTimeout(card.timer); card.timer = 0; unseen = ""; }
      else {
        if (!inView() && mode === "done") unseen = status.failed ? "bad" : "good";
        if (mode === "stopped") closePop("failed");
        else pops.get("failed")?.querySelector(".dr-others")?.remove(); // nothing goes on any more
      }
      card.mode = mode;
    }
    renderButtons();
    if (mode === "idle" || card.closed || (!going && !status.totalCount)) return dropCard();
    const win = Q().activeWindow(card.node?.ownerDocument?.defaultView), doc = win?.document;
    if (!doc) return;
    // One paper that failed: the prompt says it all.
    if (inView() || reading(win) || (!going && status.totalCount === 1 && pops.has("failed"))) return dropCard();
    if (!card.node?.isConnected) card.node = buildCard(doc);
    const { node } = card;
    const single = status.totalCount === 1, several = going && status.running > 1, ended = status.totalCount - status.queued - status.running;
    const at = Math.min(status.currentIndex + 1, status.totalCount), eta = remaining(status.left);
    const [label, tone] = mode === "paused" ? [status.hold ? tr("已暂停 · 需要处理", "Paused · action needed") : tr("已暂停", "Paused"), status.hold ? "dr-error" : "dr-paused"]
      : several ? [tr(`同时翻译 ${status.running} 篇`, `${status.running} at a time`), ""]
      : going ? [single ? tr("后台翻译", "Translating") : tr(`批量 ${at}/${status.totalCount}`, `Batch ${at}/${status.totalCount}`), ""]
        : status.failed ? [tr("有文献没译完", "Some incomplete"), "dr-error"] : mode === "stopped" ? [tr("已停止", "Stopped"), "dr-paused"] : [tr("已完成", "Done"), "dr-done"];
    setText(node.badge, label);
    setClass(node.badge, ("dr-batch-badge " + tone).trim());
    show(node.fold, going);
    show(node.bar, going);
    const idle = status.skipped - status.stopped;
    const result = [[status.completed, tr("完成", "Done")], [idle, tr("之前已译完", "Already done")], [status.stopped, tr("已停止", "Stopped")], [status.failed, tr("没译完", "Incomplete")]];
    const name = several ? tr(`已结束 ${ended}/${status.totalCount} 篇`, `${ended}/${status.totalCount} ended`) + (status.queued ? tr(` · 排队 ${status.queued} 篇`, ` · ${status.queued} waiting`) : "")
      : going ? task?.title || tr(`还有 ${status.queued} 篇在等`, `${status.queued} waiting`)
      : single ? Q().tasks().filter((t) => t.finishedAt).sort((a, b) => b.finishedAt - a.finishedAt)[0]?.title || "" : result.filter(([n]) => n).map(([n, text]) => tr(`${text} ${n} 篇`, `${text} ${n}`)).join(" · ");
    setText(node.name, name);
    setTip(node.name, name + tr("\n点击打开任务列表", "\nClick to open the task list"));
    const pages = status.pageTotal ? tr(`${status.pageDone}/${status.pageTotal} 页 · `, `${status.pageDone}/${status.pageTotal} · `) : "";
    const under = several ? Q().tasks().filter((t) => t.state === "running" && t.source === "background") : [];
    setText(node.sub, status.hold ? status.hold.reason + status.hold.hint
      : several ? [...under.slice(0, 4).map((t) => `${t.title.length > 24 ? t.title.slice(0, 23) + "…" : t.title}  ${t.phase === "translate" && t.pageTotal ? `${t.pageDone}/${t.pageTotal}` : badge(t, mode === "paused")[0]}`),
        under.length > 4 && tr(`…还有 ${under.length - 4} 篇`, `…and ${under.length - 4} more`), eta && tr(`还需${eta}`, `${eta} left`)].filter(Boolean).join("\n")
      : going ? (task ? pages + Q().activityText(task) : "")
      : single && idle ? tr("这篇之前已经全部译完，没有重复翻译。", "This paper was already complete; nothing was translated again.") : "");
    show(node.sub, !!node.sub.textContent);
    setWidth(node.fill, Math.max(.02, several || !single ? share(status) : status.pageTotal ? Math.min(1, status.pageDone / status.pageTotal) : 0));
    const list = { id: "list", label: tr("任务列表", "Task list"), run: () => openWindow() };
    const only = !going && single && Q().tasks().find((t) => t.state === "done" && t.finishedAt);
    setActions(node.actions, going ? [
      mode === "paused" ? { id: "resume", label: tr("继续", "Resume"), primary: true, run: () => Q().resume() } : { id: "pause", label: tr("暂停", "Pause"), run: () => Q().pause() },
      status.hold?.action === "settings" && { id: "settings", label: tr("打开设置", "Settings"), run: () => openSettings(Q().getStatus().hold) },
      !single && !several && task && { id: "skip", label: tr("跳过这篇", "Skip"), run: () => Q().skipCurrent() },
      { id: "stop", label: single ? tr("停止", "Stop") : tr("全部停止", "Stop all"), run: () => Q().stop() }, list
    ] : [
      status.failed > 0 && { id: "retry", label: tr("重试没译完的", "Retry incomplete"), primary: true, run: () => Q().retryFailed() },
      status.halted > 0 && { id: "resume-halted", label: status.halted > 1 ? tr(`继续这 ${status.halted} 篇`, `Continue all ${status.halted}`) : tr("继续翻译", "Continue"), run: () => Q().resumeHalted() },
      only && { id: "open", label: tr("打开对照", "Open"), primary: true, run: async () => { const item = await Q().itemOf(only); if (item) Q().openAndCompare(item, win); } }, list,
      { id: "close", label: tr("关闭", "Close"), run: () => { card.closed = true; unseen = ""; renderCard(); } }
    ]);
    if (!going && !status.failed) endCard(mode);
  }

  // ---- Prompts -----------------------------------------------------------
  const pops = new Map(); // kind -> node

  function closePop(kind) {
    const node = pops.get(kind);
    pops.delete(kind);
    try { node?.remove(); } catch {}
  }

  function pop(kind, win, { title, lines = [], actions, bad = false }) {
    closePop(kind);
    const doc = Q().activeWindow(win)?.document;
    if (!doc) return;
    const box = dock(doc);
    const line = el(doc, "div", { class: "dr-batch-actions" });
    setActions(line, [...actions, { id: "close", label: tr("关闭", "Close"), run: () => {} }].filter(Boolean).map((a) => ({ ...a, run: () => { if (!a.keep) closePop(kind); a.run(); } })));
    const node = el(doc, "div", { class: "dr-task-pop" + (bad ? " dr-bad" : ""), role: "alert", "data-kind": kind },
      el(doc, "h3", {}, title), lines.filter(Boolean).map((text) => (typeof text === "string" ? el(doc, "p", {}, text) : el(doc, "p", { class: "dr-muted" + (text.others ? " dr-others" : "") }, text.muted))), line);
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
    const goesOn = others ? { muted: tr(`其余 ${others} 篇继续翻译，不受影响。`, `The other ${others} paper(s) continue.`), others: true } : null;
    const tasks = { id: "list", label: tr("任务列表", "Task list"), run: () => openWindow(win) };
    if (list.length > 1) {
      return pop("failed", win, {
        bad: true, title: tr(`${list.length} 篇没有译完`, `${list.length} papers are incomplete`),
        lines: [...list.slice(-3).map((t) => `${quoted(t.title)}${t.failure.reason}`), goesOn],
        actions: [!list.every((t) => t.range) && { id: "retry", label: tr("全部重试", "Retry all"), primary: true, run: () => Q().retry(list.map((t) => t.id)) }, tasks]
      });
    }
    const { failure } = task;
    // Somebody is reading another paper: say it in two lines.
    if (task.source === "background" && reading(Q().activeWindow(win))) {
      return pop("failed", win, {
        bad: true, title: quoted(task.title) + (task.state === "partial" ? tr("没有全部译完", " is incomplete") : tr("翻译失败", " failed")), lines: [{ muted: failure.reason }],
        actions: [!task.range && { id: "retry", label: tr("重试", "Retry"), primary: true, run: () => Q().retry([task.id]) }, tasks]
      });
    }
    const saved = task.state === "partial" && task.pageDone && task.pageTotal;
    pop("failed", win, {
      bad: true, title: quoted(task.title) + (task.state === "partial" ? tr("没有全部译完", " is incomplete") : tr("翻译失败", " failed")),
      lines: [
        (task.failedPages.length ? tr(`第 ${Q().pageList(task.failedPages)} 页：`, `Pages ${Q().pageList(task.failedPages)}: `) : "") + failure.reason + failure.hint,
        { muted: (saved ? tr(`已完成 ${task.pageDone}/${task.pageTotal} 页，译文已保存。`, `${task.pageDone}/${task.pageTotal} pages are finished and saved.`) : tr("还没有整页译完；已经译出的段落会保留。", "No page is finished yet; passages already translated are kept.")) + failure.note.trim() }, goesOn
      ],
      actions: [!task.range && { id: "retry", label: tr("重试", "Retry"), primary: true, run: () => Q().retry([task.id]) },
        failure.action === "settings" && { id: "settings", label: tr("打开设置", "Settings"), keep: true, run: () => openSettings(failure) },
        { id: "copy", label: tr("复制详情", "Copy details"), keep: true, run: () => copyDetails(failure, Q().activeWindow(win)?.document) }, tasks]
    });
  }

  /** The queue stopped by itself: every paper would fail for this reason. */
  function held(failure, waiting, win) {
    pop("held", win, {
      bad: true, title: tr("翻译队列已暂停", "The translation queue is paused"),
      lines: [failure.reason + failure.hint, { muted: tr(`${waiting} 篇都还在列表里，改好后点「继续」就接着翻。`, `${waiting} paper(s) are kept. Resume once it is fixed.`) }],
      actions: [failure.action === "settings" && { id: "settings", label: tr("打开设置", "Settings"), primary: true, keep: true, run: () => openSettings(failure) },
        { id: "resume", label: tr("继续", "Resume"), run: () => Q().resume() },
        { id: "copy", label: tr("复制详情", "Copy details"), keep: true, run: () => copyDetails(failure, Q().activeWindow(win)?.document) },
        { id: "list", label: tr("任务列表", "Task list"), run: () => openWindow(win) }]
    });
  }

  function notice(failure, win, { title = tr("现在还不能翻译", "Cannot translate yet"), retry = null } = {}) {
    pop("notice", win, {
      bad: true, title, lines: [failure.reason + failure.hint, failure.note && { muted: failure.note.trim() }],
      actions: [retry && { id: "retry", label: tr("重试", "Retry"), primary: true, run: retry },
        failure.action === "settings" && { id: "settings", label: tr("打开设置", "Settings"), keep: true, run: () => openSettings(failure) },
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
      (box.querySelector("button.dr-primary:enabled") || box.querySelector('[data-action="cancel"]'))?.focus();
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
    let includeSub = true, skipDone = true, exportDual = DeepRead.prefs.get("tasks.exportDual") === true, entries = [], without = 0, scan = 0, rescan;
    const left = new Set(); // papers the user does not want
    dialog(target, {
      label: title,
      build(doc, box, close) {
        const heading = el(doc, "h2", {}, title || tr("批量翻译文献", "Batch translate PDFs"));
        const meta = el(doc, "div", { class: "dr-preflight-meta" }, tr(`当前配置：${queue.currentConfigLabel()} · 可能产生解析/模型费用`, `Active: ${queue.currentConfigLabel()} · Parsing/LLM charges may apply`));
        const summaryBox = el(doc, "div", { class: "dr-preflight-summary" });
        const listBox = el(doc, "div", { class: "dr-preflight-list" });
        const checks = el(doc, "div", { class: "dr-preflight-checks" });
        const startBtn = el(doc, "button", { type: "button", class: "dr-primary", disabled: true }, tr("开始翻译", "Start"));
        const busy = (e) => queue.activeFor(e.key).find((task) => task.state !== "interrupted");
        const offered = (e) => !busy(e) && !(skipDone && e.status === "done");
        const chosen = () => entries.filter((e) => offered(e) && !left.has(e.key));
        const allBtn = el(doc, "button", { type: "button", class: "dr-link", onclick: () => {
          const free = entries.filter(offered), all = free.every((e) => !left.has(e.key));
          for (const e of free) if (all) left.add(e.key); else left.delete(e.key);
          refresh();
        } });
        const total = () => {
          const selected = chosen().length;
          allBtn.textContent = selected && selected === entries.filter(offered).length ? tr("全不选", "Select none") : tr("全选", "Select all");
          startBtn.disabled = !selected;
          startBtn.textContent = selected ? tr(`开始翻译（${selected} 篇）`, `Start (${selected})`) : tr("无可翻译文献", "Nothing to run");
        };
        const refresh = () => {
          const counts = queue.summarizeStatuses(entries), waiting = entries.filter(busy).length;
          summaryBox.textContent = counts.total
            ? tr(`共 ${counts.total} 篇 PDF：未译 ${counts.fresh} · 部分 ${counts.partial} · 已译完 ${counts.done}`, `${counts.total} PDF(s): ${counts.fresh} new · ${counts.partial} partial · ${counts.done} done`)
              + (waiting ? tr(` · 已在任务列表里 ${waiting}`, ` · ${waiting} in the task list`) : "")
            : tr("未找到可翻译的 PDF 附件。", "No PDF attachments found.");
          if (without) summaryBox.textContent += tr(`。另有 ${without} 个条目没有 PDF`, `. ${without} item(s) have no PDF`);
          if (entries.filter(offered).length > 3) summaryBox.append(allBtn);
          listBox.replaceChildren(...entries.map((e) => {
            const task = busy(e), free = offered(e);
            const input = el(doc, "input", { type: "checkbox", checked: free && !left.has(e.key), disabled: !free });
            input.addEventListener("change", () => { if (input.checked) left.delete(e.key); else left.add(e.key); total(); });
            return el(doc, "label", { class: "dr-preflight-row" + (free ? "" : " dr-off") }, input,
              el(doc, "span", { class: "dr-preflight-row-title", title: e.title }, e.title),
              el(doc, "span", { class: `dr-preflight-row-state ${e.status === "done" ? "dr-done" : e.status === "partial" ? "dr-partial" : ""}`.trim() },
                task ? (task.state === "running" ? tr("正在翻译", "Running") : tr("已在排队", "Waiting")) : queue.statusLabel(e)));
          }));
          total();
        };
        rescan = async () => {
          const mine = ++scan;
          summaryBox.textContent = tr("正在扫描文献库…", "Scanning library…");
          startBtn.disabled = true;
          try {
            const picked = collection ? queue.collectCollectionItems(collection, includeSub) : items || [], pdfs = await queue.resolveAttachments(picked);
            const found = await queue.inspectAttachments(pdfs, (n) => {
              if (mine === scan && pdfs.length > 5) summaryBox.textContent = tr(`正在检查 ${n}/${pdfs.length} 篇…`, `Checking ${n}/${pdfs.length}…`);
              return mine === scan && box.isConnected;
            });
            if (mine !== scan) return;
            entries = found;
            without = Math.max(0, picked.filter((item) => item.isRegularItem?.()).length - pdfs.length);
            refresh();
            // Nothing had the focus while the button was disabled: Enter starts now.
            if (!startBtn.disabled && (!doc.activeElement || !box.contains(doc.activeElement) || doc.activeElement.dataset.action === "cancel")) startBtn.focus();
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
        check(tr("翻译完成后自动导回双语 PDF 附件", "Auto-attach bilingual PDF when done"), exportDual, (on) => { exportDual = on; DeepRead.prefs.set("tasks.exportDual", on); });
        startBtn.addEventListener("click", () => { const list = chosen(); close("start"); queue.enqueue(list, { exportDual, win: target }); });
        box.append(heading, meta, summaryBox, checks, listBox, el(doc, "div", { class: "dr-preflight-actions" },
          el(doc, "button", { type: "button", "data-action": "cancel", onclick: () => close() }, tr("取消", "Cancel")), startBtn));
      }
    });
    await rescan();
  }

  let unsubscribe = null, tabObserver = null;
  DeepRead.TaskUI = {
    start() {
      unsubscribe ||= Q().subscribe(renderCard);
      // Another tab: the card shows in the library only.
      tabObserver ||= Zotero.Notifier?.registerObserver?.({ notify: (event, type) => { if (type === "tab" && event === "select") renderCard(); } }, ["tab"], "deepread-tasks") || null;
    },
    addButton, removeButton,
    stop() {
      unsubscribe?.();
      if (tabObserver) Zotero.Notifier.unregisterObserver(tabObserver);
      unsubscribe = tabObserver = null;
      this.shutdown();
      for (const win of [...buttons.keys()]) removeButton(win);
      for (const win of Zotero.getMainWindows?.() || []) win.document?.getElementById("deepread-tasks-css")?.remove();
    },
    openWindow, openSettings, failed, held, notice, askResume, askDone, askAgain, preflight, dismissHeld: () => closePop("held"),
    shutdown() {
      dropCard();
      unseen = "";
      Object.assign(card, { mode: "idle", closed: false });
      for (const kind of [...pops.keys()]) closePop(kind);
      if (isOpen()) taskWindow.close();
      for (const win of Zotero.getMainWindows?.() || []) {
        win.document?.querySelectorAll(".dr-preflight-backdrop, .dr-task-dock, .dr-task-hint").forEach((n) => n.remove());
      }
      renderButtons();
    }
  };
})();
