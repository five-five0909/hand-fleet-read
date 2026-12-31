/*
 * Zotero 7-10 right-click context menu integration for items and collections.
 * Attaches a single compact "hand-fleet-read" submenu with dynamic per-item
 * labels and progress-aware actions, cleanly removed on shutdown.
 *
 * License: AGPL-3.0-or-later
 */
/* global DeepRead, Zotero, Services */

(function () {
  const tr = (zh, en) => DeepRead.bilingual(zh, en);
  const MENU_ICON = "chrome://deepread/content/icons/deepread.svg";
  const XUL_NS = "http://www.mozilla.org/keymaster/gatekeeper/there.is.only.xul";

  const xulCleanup = [];

  function selectedItems(win) {
    return win?.ZoteroPane?.getSelectedItems?.() || [];
  }

  function selectedCollection(win) {
    return win?.ZoteroPane?.getSelectedCollection?.() || null;
  }

  async function runExportSingle(attachment, win) {
    try {
      await DeepRead.BatchQueue.exportItemDual(attachment, win);
    } catch (error) {
      DeepRead.Toast?.show?.(
        win?.document,
        tr("导出双语 PDF 失败：", "Dual PDF export failed: ") + DeepRead.util.formatError(error),
        "error"
      );
    }
  }

  async function syncSelected(attachments, win) {
    const show = (text, tone) => DeepRead.Toast?.show?.(win?.document, text, tone);
    if (!DeepRead.Sync.configured()) {
      show(tr("请先在「设置 → hand-fleet-read → 缓存同步」里填写 OSS 或 WebDAV。", "Set up OSS or WebDAV first: Settings → hand-fleet-read → Cache sync."), "error");
      return;
    }
    show(tr(`正在同步 ${attachments.length} 篇的译文缓存…`, `Syncing the cache of ${attachments.length} PDF(s)…`), "info");
    try {
      const result = await DeepRead.Sync.syncItems(attachments);
      show(DeepRead.Sync.describe(result) + (result.failures[0] ? ` · ${result.failures[0].error}` : ""), result.failures.length ? "error" : "info");
    } catch (error) {
      show(tr("同步失败：", "Sync failed: ") + String(error?.message || error), "error");
    }
  }

  function createXulEl(doc, tag, attrs = {}) {
    const node = doc.createElementNS(XUL_NS, tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue;
      node.setAttribute(k, v === true ? "true" : String(v));
    }
    return node;
  }

  // Regular items and attachments get the submenu; notes and annotations do not. When none of them
  // resolves to a PDF the submenu stays visible with a disabled explanation instead of vanishing.
  function hasCandidate(items) {
    return (items || []).some((item) => !!item && !item.deleted && (item.isAttachment?.() || item.isRegularItem?.()));
  }

  function tasksLabel() {
    const { running, queued } = DeepRead.BatchQueue.getStatus();
    return tr("翻译任务列表", "Translation tasks") + (running ? tr(`（正在翻译 ${running} · 排队 ${queued}）`, ` (${running} running, ${queued} waiting)`) : "") + "…";
  }

  function attachToWindow(win) {
    const doc = win?.document;
    if (!doc || doc.getElementById("dr-ctx-item-menu")) return;
    const itemMenu = doc.getElementById("zotero-itemmenu");
    if (itemMenu) {
      const menu = createXulEl(doc, "menu", {
        id: "dr-ctx-item-menu",
        label: "hand-fleet-read",
        class: "menu-iconic",
        image: MENU_ICON
      });
      const popup = createXulEl(doc, "menupopup", { id: "dr-ctx-item-popup" });
      const openItem = createXulEl(doc, "menuitem", { id: "dr-ctx-open", label: tr("打开双栏对照", "Open parallel view") });
      const trItem = createXulEl(doc, "menuitem", { id: "dr-ctx-translate", label: tr("翻译全文（后台）", "Translate PDF (background)") });
      const reItem = createXulEl(doc, "menuitem", { id: "dr-ctx-retranslate", label: tr("重新翻译全文…", "Retranslate PDF…") });
      const sep = createXulEl(doc, "menuseparator", { id: "dr-ctx-sep" });
      const expItem = createXulEl(doc, "menuitem", { id: "dr-ctx-export", label: tr("导出双语 PDF 到附件", "Attach bilingual PDF") });
      const batchItem = createXulEl(doc, "menuitem", { id: "dr-ctx-batch", label: tr("批量翻译所选文献…", "Batch translate selected…") });
      const syncItem = createXulEl(doc, "menuitem", { id: "dr-ctx-sync", label: tr("同步译文缓存（云端）", "Sync translation cache (cloud)") });
      const tasksItem = createXulEl(doc, "menuitem", { id: "dr-ctx-tasks", label: tr("翻译任务列表…", "Translation tasks…") });
      tasksItem.addEventListener("command", () => DeepRead.TaskUI.openWindow(win));
      const noPdfItem = createXulEl(doc, "menuitem", {
        id: "dr-ctx-nopdf",
        disabled: true,
        hidden: true,
        label: tr("所选条目没有 PDF 附件（仅支持 PDF，不支持 EPUB）", "No PDF attachment (PDF only, EPUB is not supported)")
      });
      const actionItems = [openItem, trItem, reItem, sep, expItem, batchItem, syncItem];

      openItem.addEventListener("command", async () => {
        const atts = await DeepRead.BatchQueue.resolveAttachments(selectedItems(win));
        if (atts[0]) DeepRead.BatchQueue.openAndCompare(atts[0], win);
      });
      let doing = null; // the task of the selected paper, as the menu showed it
      trItem.addEventListener("command", async () => {
        const now = doing && DeepRead.BatchQueue.find(doing.id);
        if (now?.state === "running") return DeepRead.TaskUI.openWindow(win);
        if (now?.state === "queued") {
          DeepRead.BatchQueue.promote(now.id);
          return DeepRead.Toast?.show?.(doc, tr("已排到最前面，空出位置就开始翻。", "It is the next one now."), "info");
        }
        const atts = await DeepRead.BatchQueue.resolveAttachments(selectedItems(win));
        if (atts[0]) await DeepRead.BatchQueue.translateOne(atts[0], win);
      });
      reItem.addEventListener("command", async () => {
        const atts = await DeepRead.BatchQueue.resolveAttachments(selectedItems(win));
        if (atts[0]) await DeepRead.BatchQueue.retranslateOne(atts[0], win);
      });
      expItem.addEventListener("command", async () => {
        const atts = await DeepRead.BatchQueue.resolveAttachments(selectedItems(win));
        if (atts[0]) runExportSingle(atts[0], win);
      });
      batchItem.addEventListener("command", async () => {
        await DeepRead.BatchQueue.showPreflightDialog({
          title: tr("批量翻译所选文献", "Batch translate selected PDFs"),
          items: selectedItems(win),
          win
        });
      });

      syncItem.addEventListener("command", async () => {
        const atts = await DeepRead.BatchQueue.resolveAttachments(selectedItems(win));
        if (atts.length) await syncSelected(atts, win);
      });

      popup.append(openItem, trItem, reItem, sep, expItem, batchItem, syncItem, noPdfItem, tasksItem);
      menu.append(popup);
      itemMenu.append(menu);

      let token = 0;
      const onShowing = async (event) => {
        if (event.target !== itemMenu) return;
        const myToken = ++token;
        const items = selectedItems(win);
        menu.hidden = !hasCandidate(items);
        if (menu.hidden) return;
        // Set immediate default visibility before async cache lookup.
        const multi = items.length >= 2;
        noPdfItem.hidden = true;
        doing = null;
        tasksItem.setAttribute("label", tasksLabel());
        syncItem.hidden = false;
        openItem.hidden = trItem.hidden = reItem.hidden = sep.hidden = expItem.hidden = multi;
        batchItem.hidden = !multi;
        const atts = await DeepRead.BatchQueue.resolveAttachments(items);
        if (myToken !== token) return;
        if (atts.length === 0) {
          for (const node of actionItems) node.hidden = true;
          noPdfItem.hidden = false;
          return;
        }
        if (atts.length === 1) {
          const info = await DeepRead.BatchQueue.inspectAttachment(atts[0]);
          if (myToken !== token) return;
          openItem.hidden = trItem.hidden = reItem.hidden = sep.hidden = expItem.hidden = false;
          batchItem.hidden = true;
          trItem.setAttribute("label", info.status === "partial" && !info.checked && info.totalPages > 0 && info.translatedPages >= info.totalPages
            ? tr(`检查并补译（后台 · 已有 ${info.translatedPages} 页）`, `Check and complete in background (${info.translatedPages} pages)`)
            : info.status === "partial"
            ? (info.totalPages > 0
                ? tr(`继续翻译（后台 · 已译 ${info.translatedPages}/${info.totalPages} 页）`, `Resume in background (${info.translatedPages}/${info.totalPages})`)
                : tr(`继续翻译（后台 · 已译 ${info.translatedPages} 页）`, `Resume in background (${info.translatedPages} pages)`))
            : info.status === "done"
              ? tr("翻译全文（已全部译完）", "Translate PDF (already complete)")
              : tr("翻译全文（后台）", "Translate PDF (background)"));
          expItem.disabled = info.translatedPages === 0;
          reItem.hidden = info.translatedPages === 0;
          doing = DeepRead.BatchQueue.activeFor(info.key).find((task) => task.state !== "interrupted") || null;
          if (doing) {
            trItem.setAttribute("label", doing.state === "queued" ? tr("正在排队 · 优先翻译这篇", "Waiting. Translate it next")
              : doing.pageTotal ? tr(`正在翻译 ${doing.pageDone}/${doing.pageTotal} 页 · 查看任务`, `Translating ${doing.pageDone}/${doing.pageTotal}. Show the task`) : tr("正在翻译 · 查看任务", "Translating. Show the task"));
            reItem.hidden = true;
            expItem.disabled = true;
          }
        } else if (atts.length >= 2) {
          openItem.hidden = trItem.hidden = reItem.hidden = sep.hidden = expItem.hidden = true;
          batchItem.hidden = false;
          batchItem.setAttribute("label", tr(`批量翻译所选文献（${atts.length} 篇 PDF）…`, `Batch translate selected (${atts.length} PDFs)…`));
        }
      };
      itemMenu.addEventListener("popupshowing", onShowing);
      xulCleanup.push(() => {
        itemMenu.removeEventListener("popupshowing", onShowing);
        menu.remove();
      });
    }

    const toolsMenu = doc.getElementById("menu_ToolsPopup");
    if (toolsMenu) {
      const node = createXulEl(doc, "menuitem", { id: "dr-tools-tasks", label: tr("hand-fleet-read 翻译任务", "hand-fleet-read translation tasks") });
      node.addEventListener("command", () => DeepRead.TaskUI.openWindow(win));
      toolsMenu.append(node);
      xulCleanup.push(() => node.remove());
    }

    const colMenu = doc.getElementById("zotero-collectionmenu");
    if (colMenu) {
      const menu = createXulEl(doc, "menu", {
        id: "dr-ctx-col-menu",
        label: "hand-fleet-read",
        class: "menu-iconic",
        image: MENU_ICON
      });
      const popup = createXulEl(doc, "menupopup", { id: "dr-ctx-col-popup" });
      const batchCol = createXulEl(doc, "menuitem", { id: "dr-ctx-col-batch", label: tr("批量翻译此文件夹…", "Batch translate collection…") });
      batchCol.addEventListener("command", async () => {
        const col = selectedCollection(win);
        if (!col) return;
        await DeepRead.BatchQueue.showPreflightDialog({
          title: tr(`批量翻译：${col.name}`, `Batch translate: ${col.name}`),
          collection: col,
          win
        });
      });
      const tasksCol = createXulEl(doc, "menuitem", { id: "dr-ctx-col-tasks", label: tr("翻译任务列表…", "Translation tasks…") });
      tasksCol.addEventListener("command", () => DeepRead.TaskUI.openWindow(win));
      popup.append(batchCol, tasksCol);
      menu.append(popup);
      colMenu.append(menu);
      const onColShowing = (event) => {
        if (event.target !== colMenu) return;
        menu.hidden = !selectedCollection(win);
        tasksCol.setAttribute("label", tasksLabel());
      };
      colMenu.addEventListener("popupshowing", onColShowing);
      xulCleanup.push(() => {
        colMenu.removeEventListener("popupshowing", onColShowing);
        menu.remove();
      });
    }
  }

  DeepRead.ContextMenu = {
    register() {
      for (const win of Zotero.getMainWindows?.() || []) {
        attachToWindow(win);
      }
    },

    onWindowLoad(win) {
      attachToWindow(win);
    },

    unregister() {
      while (xulCleanup.length) {
        const fn = xulCleanup.pop();
        try { fn(); } catch {}
      }
    }
  };
})();
