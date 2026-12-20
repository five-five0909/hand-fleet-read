/*
 * Silent background translation queue, pre-flight confirmation dialog,
 * and collapsible bottom-right floating progress card for Zotero main window.
 *
 * License: AGPL-3.0-or-later
 */
/* global DeepRead, Zotero, Services, PathUtils, IOUtils */

(function () {
  const HTML_NS = "http://www.w3.org/1999/xhtml";
  const tr = (zh, en) => DeepRead.bilingual(zh, en);

  const STYLE = `
.dr-batch-card {
  position: fixed; right: 16px; bottom: 16px; z-index: 2147483000;
  width: min(350px, calc(100vw - 32px)); box-sizing: border-box;
  border-radius: 10px; padding: 11px 13px;
  background: var(--material-background, #ffffff);
  color: var(--fill-primary, #1f2937);
  border: 1px solid var(--fill-quinary, rgba(0, 0, 0, 0.14));
  box-shadow: 0 10px 28px rgba(15, 23, 42, 0.18);
  font: 12.5px/1.45 -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif;
}
.dr-batch-card.dr-collapsed { width: auto; padding: 7px 11px; cursor: pointer; }
.dr-batch-head { display: flex; align-items: center; gap: 8px; }
.dr-batch-badge {
  flex: 0 0 auto; font-size: 11px; font-weight: 600; padding: 1px 6px;
  border-radius: 999px; background: rgba(36, 89, 169, 0.12); color: #2459a9;
}
.dr-batch-badge.dr-paused { background: rgba(180, 118, 16, 0.14); color: #9a6209; }
.dr-batch-badge.dr-error { background: rgba(180, 48, 42, 0.14); color: #a12924; }
.dr-batch-badge.dr-done { background: rgba(22, 130, 74, 0.14); color: #166534; }
.dr-batch-title {
  flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  font-weight: 600; cursor: pointer; color: inherit; background: none; border: 0; padding: 0; text-align: left; font-size: 12.5px;
}
.dr-batch-title:hover { color: #2459a9; text-decoration: underline; }
.dr-batch-icon-btn {
  flex: 0 0 auto; background: none; border: 0; color: #64748b; cursor: pointer;
  padding: 2px 5px; border-radius: 5px; font-size: 12px; line-height: 1;
}
.dr-batch-icon-btn:hover { background: rgba(100, 116, 139, 0.14); color: inherit; }
.dr-batch-sub {
  margin-top: 5px; font-size: 11.5px; color: #64748b;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.dr-batch-bar {
  margin-top: 7px; height: 4px; border-radius: 999px;
  background: rgba(100, 116, 139, 0.18); overflow: hidden;
}
.dr-batch-bar > div { height: 100%; background: #2459a9; transition: width 180ms ease; }
.dr-batch-actions {
  margin-top: 9px; display: flex; justify-content: flex-end; gap: 6px; flex-wrap: wrap;
}
.dr-batch-actions button, .dr-preflight-actions button {
  appearance: none; font: 12px/1.2 inherit; padding: 5px 10px; border-radius: 6px;
  border: 1px solid rgba(100, 116, 139, 0.28); background: transparent; color: inherit; cursor: pointer;
}
.dr-batch-actions button:hover, .dr-preflight-actions button:hover { background: rgba(100, 116, 139, 0.1); }
.dr-batch-actions button.dr-primary, .dr-preflight-actions button.dr-primary {
  background: #2459a9; border-color: #2459a9; color: #fff; font-weight: 500;
}
.dr-batch-actions button.dr-primary:hover, .dr-preflight-actions button.dr-primary:hover { background: #1d4a8e; }
.dr-batch-failures {
  margin-top: 7px; max-height: 92px; overflow: auto; font-size: 11.5px; color: #a12924;
  border-top: 1px solid rgba(100, 116, 139, 0.18); padding-top: 6px;
}
.dr-batch-failures div { margin-bottom: 3px; word-break: break-word; }
.dr-preflight-backdrop {
  position: fixed; inset: 0; z-index: 2147483001;
  background: rgba(15, 23, 42, 0.34);
  display: flex; align-items: center; justify-content: center;
}
.dr-preflight-dialog {
  width: min(440px, calc(100vw - 32px)); max-height: min(80vh, 560px);
  display: flex; flex-direction: column; box-sizing: border-box;
  padding: 16px 18px; border-radius: 12px;
  background: var(--material-background, #ffffff);
  color: var(--fill-primary, #1f2937);
  border: 1px solid var(--fill-quinary, rgba(0, 0, 0, 0.14));
  box-shadow: 0 18px 44px rgba(15, 23, 42, 0.28);
  font: 13px/1.5 -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif;
}
.dr-preflight-dialog h2 { margin: 0 0 6px; font-size: 15px; font-weight: 600; }
.dr-preflight-meta { font-size: 12px; color: #64748b; margin-bottom: 10px; }
.dr-preflight-summary {
  padding: 8px 10px; border-radius: 8px; background: rgba(36, 89, 169, 0.08);
  font-size: 12.5px; margin-bottom: 10px;
}
.dr-preflight-checks { display: grid; gap: 6px; margin-bottom: 10px; font-size: 12.5px; }
.dr-preflight-checks label { display: flex; align-items: center; gap: 7px; cursor: pointer; }
.dr-preflight-list {
  flex: 1 1 auto; min-height: 60px; max-height: 200px; overflow: auto;
  border: 1px solid rgba(100, 116, 139, 0.2); border-radius: 8px; padding: 4px 0; margin-bottom: 12px;
}
.dr-preflight-row {
  display: flex; align-items: center; justify-content: space-between; gap: 10px;
  padding: 4px 10px; font-size: 12px;
}
.dr-preflight-row + .dr-preflight-row { border-top: 1px solid rgba(100, 116, 139, 0.1); }
.dr-preflight-row-title { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dr-preflight-row-state { flex: 0 0 auto; font-size: 11px; color: #64748b; white-space: nowrap; }
.dr-preflight-row-state.dr-done { color: #166534; }
.dr-preflight-row-state.dr-partial { color: #2459a9; }
.dr-preflight-actions { display: flex; justify-content: flex-end; gap: 8px; }
@media (prefers-color-scheme: dark) {
  .dr-batch-card, .dr-preflight-dialog {
    background: var(--material-background, #1f242d);
    color: var(--fill-primary, #e5e7eb);
    border-color: rgba(255, 255, 255, 0.14);
  }
  .dr-batch-sub, .dr-preflight-meta, .dr-preflight-row-state { color: #9ca3af; }
  .dr-batch-badge { background: rgba(96, 165, 250, 0.18); color: #93c5fd; }
  .dr-batch-badge.dr-done { background: rgba(52, 211, 153, 0.16); color: #6ee7b7; }
  .dr-batch-badge.dr-error { background: rgba(248, 113, 113, 0.18); color: #fca5a5; }
  .dr-preflight-summary { background: rgba(96, 165, 250, 0.12); }
}
`;

  function el(doc, tag, props = {}, ...children) {
    const node = doc.createElementNS(HTML_NS, tag);
    for (const [k, v] of Object.entries(props)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === "class") node.className = v;
      else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, v === true ? "" : String(v));
    }
    node.append(...children.flat().filter((c) => c !== null && c !== undefined));
    return node;
  }

  function ensureStyle(doc) {
    if (!doc || doc.getElementById("deepread-batch-css")) return;
    const style = el(doc, "style", { id: "deepread-batch-css" }, STYLE);
    (doc.head || doc.documentElement).append(style);
  }

  function itemKey(item) {
    return `${item.libraryID}_${item.key}`;
  }

  function displayTitle(item) {
    if (!item) return "";
    if (item.isAttachment?.()) {
      try {
        const parentID = item.parentItemID;
        if (parentID) {
          const parent = Zotero.Items.get(parentID);
          if (parent?.getField) {
            const title = String(parent.getField("title") || "").trim();
            if (title) return title;
          }
        }
      } catch {}
      return String(item.attachmentFilename || item.getField?.("title") || item.key || "PDF").replace(/\.pdf$/iu, "");
    }
    return String(item.getField?.("title") || item.key || "PDF").trim();
  }

  function isPDFAttachment(item) {
    if (!item || item.deleted || !item.isAttachment?.()) return false;
    return item.attachmentContentType === "application/pdf";
  }

  /**
   * Resolve a list of Zotero items (regular items and/or attachments) into
   * unique PDF attachments. Regular items pick their best PDF attachment.
   */
  async function resolveAttachments(items) {
    const out = [];
    const seen = new Set();
    const push = (att) => {
      if (!isPDFAttachment(att)) return;
      const k = itemKey(att);
      if (seen.has(k)) return;
      seen.add(k);
      out.push(att);
    };
    for (const item of items || []) {
      if (!item || item.deleted) continue;
      if (item.isAttachment?.()) {
        push(item);
      } else if (item.isRegularItem?.()) {
        try {
          const best = typeof item.getBestAttachment === "function" ? await item.getBestAttachment() : null;
          if (isPDFAttachment(best)) {
            push(best);
          } else {
            const ids = item.getAttachments?.() || [];
            for (const id of ids) {
              const att = Zotero.Items.get(id);
              if (isPDFAttachment(att)) { push(att); break; }
            }
          }
        } catch (e) {
          DeepRead.log?.("resolveAttachments failed", String(e));
        }
      }
    }
    return out;
  }

  function collectCollectionItems(collection, includeSubcollections = true) {
    const items = [];
    const seenCollections = new Set();
    const seenItems = new Set();
    const visit = (col) => {
      if (!col || seenCollections.has(col.id)) return;
      seenCollections.add(col.id);
      for (const item of col.getChildItems?.() || []) {
        if (!item || item.deleted || seenItems.has(item.id)) continue;
        seenItems.add(item.id);
        items.push(item);
      }
      if (includeSubcollections) {
        for (const sub of col.getChildCollections?.() || []) visit(sub);
      }
    };
    visit(collection);
    return items;
  }

  function dedupeByFingerprint(entries) {
    const share = DeepRead.prefs?.get?.("cache.shareByFingerprint") !== false;
    if (!share) return entries;
    const seenFP = new Set();
    const out = [];
    for (const entry of entries || []) {
      const fp = entry.fingerprint ? (DeepRead.Store?._primaryFingerprint?.(entry.fingerprint) || entry.fingerprint) : "";
      if (fp && seenFP.has(fp)) continue;
      if (fp) seenFP.add(fp);
      out.push(entry);
    }
    return out;
  }

  function summarizeStatuses(entries) {
    let done = 0, partial = 0, fresh = 0;
    for (const e of entries || []) {
      if (e.status === "done") done++;
      else if (e.status === "partial") partial++;
      else fresh++;
    }
    return { total: (entries || []).length, done, partial, fresh };
  }

  function statusLabel(entry) {
    if (entry.status === "done") return tr("已译完", "Done");
    if (entry.status === "partial") {
      return entry.totalPages > 0
        ? tr(`部分 ${entry.translatedPages}/${entry.totalPages}`, `Partial ${entry.translatedPages}/${entry.totalPages}`)
        : tr(`已译 ${entry.translatedPages} 页`, `${entry.translatedPages} pages`);
    }
    return tr("未译", "New");
  }

  function currentConfigLabel() {
    const parserCfg = DeepRead.prefs?.parserConfig?.() || {};
    const llmCfg = DeepRead.prefs?.llmConfig?.() || {};
    const parserName = parserCfg.provider === "paddleocr"
      ? `PaddleOCR (${parserCfg.paddleModel || "VL"})`
      : parserCfg.provider === "builtin"
        ? tr("内置文字层", "Built-in text layer")
        : parserCfg.provider === "grobid"
          ? "GROBID"
          : "MinerU";
    const model = llmCfg.model || tr("未配置模型", "No model");
    return `${parserName} · ${model}`;
  }

  function activeWindow(preferred = null) {
    return preferred || (typeof Zotero !== "undefined" ? Zotero.getMainWindow() : null);
  }

  function findOpenReader(attachmentID) {
    for (const reader of Zotero.Reader?._readers || []) {
      if (reader.itemID === attachmentID && reader.type === "pdf") return reader;
    }
    return null;
  }

  async function waitForReaderReady(reader, timeoutMs = 25000) {
    const start = Date.now();
    if (reader._initPromise) {
      await Promise.race([
        reader._initPromise,
        new Promise((_, reject) => setTimeout(() => reject(new Error(tr("打开 PDF 超时", "Timed out opening PDF"))), timeoutMs))
      ]);
    }
    while (Date.now() - start < timeoutMs) {
      const win = reader._iframeWindow;
      const app = (win?.wrappedJSObject || win)?.PDFViewerApplication;
      if (app?.pdfDocument?.numPages > 0) return reader;
      await new Promise((r) => setTimeout(r, 120));
    }
    throw new Error(tr("PDF 尚未加载完成", "PDF did not finish loading"));
  }

  async function acquireBackgroundReader(attachment, win) {
    const existing = findOpenReader(attachment.id);
    if (existing) {
      await waitForReaderReady(existing);
      return { reader: existing, temporary: false, prevTabID: null };
    }
    const tabs = win?.Zotero_Tabs;
    const prevTabID = tabs?.selectedID || null;
    const reader = await Zotero.Reader.open(attachment.id, null, {
      openInWindow: false,
      background: true
    });
    // Ensure focus stays strictly on the library tab even on Zotero builds
    // that ignore the background flag.
    if (prevTabID && tabs?.selectedID !== prevTabID) {
      try { tabs.select(prevTabID); } catch {}
    }
    await waitForReaderReady(reader);
    if (prevTabID && tabs?.selectedID !== prevTabID) {
      try { tabs.select(prevTabID); } catch {}
    }
    return { reader, temporary: true, prevTabID };
  }

  function closeTemporaryReader(reader, win) {
    if (!reader) return;
    try {
      const tabs = win?.Zotero_Tabs;
      const tabID = reader.tabID;
      if (tabID && tabs?.close) tabs.close(tabID);
      else if (typeof reader.close === "function") reader.close();
      else if (typeof Zotero.Reader?.close === "function") Zotero.Reader.close(reader);
    } catch (e) {
      DeepRead.log?.("closeTemporaryReader failed", String(e));
    }
  }

  async function inspectAttachment(attachment) {
    const key = itemKey(attachment);
    const language = DeepRead.prefs?.language?.() || "zh";
    let suffix = "";
    try {
      suffix = (await DeepRead.ParallelReader?.computeCacheSuffix?.()) || "";
    } catch {}
    const prog = await DeepRead.Store.comparisonProgress(key, language, suffix);
    let status = "new";
    if (prog.translatedPages > 0) {
      status = prog.totalPages > 0 && prog.translatedPages >= prog.totalPages ? "done" : "partial";
    }
    return {
      item: attachment,
      key,
      title: displayTitle(attachment),
      fingerprint: prog.fingerprint,
      translatedPages: prog.translatedPages,
      totalPages: prog.totalPages,
      status
    };
  }

  async function inspectAttachments(attachments) {
    const raw = [];
    for (const att of attachments) {
      raw.push(await inspectAttachment(att));
    }
    return dedupeByFingerprint(raw);
  }

  // ---- Singleton queue state & floating widget ----
  const state = {
    mode: "idle", // idle | running | paused | done | stopped
    queue: [],
    current: null,
    currentIndex: 0,
    totalCount: 0,
    completed: 0,
    skipped: 0,
    failed: [], // { entry, error }
    pageDone: 0,
    pageTotal: 0,
    statusText: "",
    collapsed: false,
    controller: null,
    itemController: null,
    skipRequested: false,
    exportDual: false,
    restart: false,
    sourceLabel: "",
    widget: null,
    dismissTimer: 0,
    win: null
  };

  function clearWidget() {
    clearTimeout(state.dismissTimer);
    state.dismissTimer = 0;
    state.widget?.remove();
    state.widget = null;
  }

  function renderWidget() {
    const win = activeWindow(state.win);
    const doc = win?.document;
    if (!doc) return;
    if (state.mode === "idle") {
      clearWidget();
      return;
    }
    ensureStyle(doc);
    const parent = doc.body || doc.documentElement;
    if (!state.widget || !state.widget.isConnected) {
      state.widget = el(doc, "div", { class: "dr-batch-card" });
      parent.append(state.widget);
    }
    const card = state.widget;
    card.textContent = "";
    card.classList.toggle("dr-collapsed", state.collapsed);
    const isSingle = state.totalCount === 1;
    const badgeClass = state.mode === "paused"
      ? "dr-paused"
      : state.mode === "done"
        ? (state.failed.length ? "dr-error" : "dr-done")
        : state.mode === "stopped"
          ? "dr-paused"
          : "";
    const badgeText = state.mode === "paused"
      ? tr("已暂停", "Paused")
      : state.mode === "done"
        ? (state.failed.length ? tr("完成（有失败）", "Done w/ errors") : tr("已完成", "Done"))
        : state.mode === "stopped"
          ? tr("已停止", "Stopped")
          : isSingle
            ? tr("后台翻译", "Translating")
            : tr(`批量 ${Math.min(state.currentIndex + 1, state.totalCount)}/${state.totalCount}`,
                 `Batch ${Math.min(state.currentIndex + 1, state.totalCount)}/${state.totalCount}`);

    if (state.collapsed) {
      card.onclick = () => { state.collapsed = false; renderWidget(); };
      const miniText = state.mode === "running" && state.pageTotal
        ? `${badgeText} · ${state.pageDone}/${state.pageTotal}`
        : badgeText;
      card.append(el(doc, "div", { class: "dr-batch-head" },
        el(doc, "span", { class: `dr-batch-badge ${badgeClass}`.trim() }, miniText)));
      return;
    }
    card.onclick = null;
    const titleLabel = state.mode === "running" || state.mode === "paused"
      ? (state.current?.title || state.sourceLabel || "PDF")
      : tr(
          `成功 ${state.completed} · 跳过 ${state.skipped} · 失败 ${state.failed.length}`,
          `Done ${state.completed} · Skipped ${state.skipped} · Failed ${state.failed.length}`
        );
    const titleBtn = el(doc, "button", {
      type: "button",
      class: "dr-batch-title",
      title: state.current ? tr("点击打开此文献双栏对照", "Open parallel view for this paper") : "",
      onclick: () => {
        if (state.current?.item) openAndCompare(state.current.item, state.win);
      }
    }, titleLabel);
    const collapseBtn = el(doc, "button", {
      type: "button",
      class: "dr-batch-icon-btn",
      title: tr("收起", "Collapse"),
      onclick: () => { state.collapsed = true; renderWidget(); }
    }, "—");
    card.append(el(doc, "div", { class: "dr-batch-head" },
      el(doc, "span", { class: `dr-batch-badge ${badgeClass}`.trim() }, badgeText),
      titleBtn,
      collapseBtn
    ));

    if (state.mode === "running" || state.mode === "paused") {
      const sub = state.statusText || (state.pageTotal
        ? tr(`第 ${state.pageDone}/${state.pageTotal} 页`, `Page ${state.pageDone}/${state.pageTotal}`)
        : tr("准备中…", "Preparing…"));
      card.append(el(doc, "div", { class: "dr-batch-sub" }, sub));
      const pct = state.pageTotal > 0 ? Math.min(100, Math.round((state.pageDone / state.pageTotal) * 100)) : 8;
      card.append(el(doc, "div", { class: "dr-batch-bar" },
        el(doc, "div", { style: `width:${pct}%` })));
      const actions = el(doc, "div", { class: "dr-batch-actions" },
        el(doc, "button", {
          type: "button",
          onclick: () => (state.mode === "paused" ? resume() : pause())
        }, state.mode === "paused" ? tr("继续", "Resume") : tr("暂停", "Pause")),
        !isSingle ? el(doc, "button", {
          type: "button",
          onclick: () => skipCurrent()
        }, tr("跳过", "Skip")) : null,
        el(doc, "button", {
          type: "button",
          onclick: () => stop()
        }, tr("停止", "Stop"))
      );
      card.append(actions);
    } else {
      if (state.failed.length) {
        const list = el(doc, "div", { class: "dr-batch-failures" });
        for (const f of state.failed.slice(0, 6)) {
          list.append(el(doc, "div", {}, `• ${f.entry.title}: ${f.error}`));
        }
        if (state.failed.length > 6) {
          list.append(el(doc, "div", {}, tr(`… 还有 ${state.failed.length - 6} 篇失败`, `… and ${state.failed.length - 6} more failed`)));
        }
        card.append(list);
      }
      card.append(el(doc, "div", { class: "dr-batch-actions" },
        state.failed.length ? el(doc, "button", {
          type: "button",
          class: "dr-primary",
          onclick: () => retryFailed()
        }, tr("重试失败篇目", "Retry failed")) : null,
        el(doc, "button", {
          type: "button",
          onclick: () => { state.mode = "idle"; renderWidget(); }
        }, tr("关闭", "Close"))
      ));
    }
  }

  async function waitIfPaused() {
    while (state.mode === "paused" && !state.controller?.signal.aborted) {
      await new Promise((r) => setTimeout(r, 200));
    }
  }

  async function openAndCompare(attachment, preferredWin = null) {
    const win = activeWindow(preferredWin);
    const reader = await Zotero.Reader.open(attachment.id, null, { openInWindow: false });
    await waitForReaderReady(reader);
    const session = DeepRead.Session.forReader(reader);
    if (!session) return;
    await session.init();
    session.comparison ||= new DeepRead.ParallelReader(session);
    const btn = reader._iframeWindow?.document?.querySelector(".dr-parallel-button") || null;
    if (!session.comparison.root) await session.comparison.open(btn);
    if (win?.Zotero_Tabs && reader.tabID) {
      try { win.Zotero_Tabs.select(reader.tabID); } catch {}
    }
  }

  async function exportItemDual(attachment, preferredWin = null) {
    const win = activeWindow(preferredWin);
    const handle = await acquireBackgroundReader(attachment, win);
    try {
      const session = DeepRead.Session.forReader(handle.reader);
      if (!session) throw new Error(tr("无法初始化阅读器会话", "Could not initialize reader session"));
      await session.init();
      session.comparison ||= new DeepRead.ParallelReader(session);
      const comparison = session.comparison;
      const wasOpen = !!comparison.root;
      if (!wasOpen) {
        const btn = handle.reader._iframeWindow?.document?.querySelector(".dr-parallel-button") || null;
        await comparison.open(btn);
        // Keep focus on the library tab even while exporting.
        if (handle.prevTabID && win?.Zotero_Tabs?.selectedID !== handle.prevTabID) {
          try { win.Zotero_Tabs.select(handle.prevTabID); } catch {}
        }
      }
      const indices = Array.from({ length: comparison.count }, (_, i) => i);
      const desc = DeepRead.ParallelExport.description(comparison, indices, "parallel", false);
      const file = PathUtils.join(PathUtils.tempDir, `dr-export-${crypto.randomUUID()}.pdf`);
      try {
        const ok = await comparison.savePDF("dual-all", file, { layout: "parallel", translationFirst: false });
        if (!ok) throw new Error(tr("导出双语 PDF 未完成", "Dual PDF export incomplete"));
        const signature = JSON.stringify({ scope: "dual-all", language: comparison.page.language, cache: comparison.cacheSuffix });
        await DeepRead.ParallelExport.attach(comparison, file, desc, comparison.page.fingerprint, signature);
        DeepRead.Toast?.show?.(win?.document, tr(`已导回双语 PDF：${desc.title}`, `Attached bilingual PDF: ${desc.title}`), "info");
      } finally {
        await IOUtils.remove(file, { ignoreAbsent: true }).catch(() => {});
        if (!wasOpen) comparison.close(false);
      }
    } finally {
      if (handle.temporary) closeTemporaryReader(handle.reader, win);
    }
  }

  async function runQueueLoop() {
    const controller = state.controller;
    const win = activeWindow(state.win);
    for (let i = 0; i < state.queue.length; i++) {
      if (controller.signal.aborted) break;
      await waitIfPaused();
      if (controller.signal.aborted) break;
      const entry = state.queue[i];
      state.currentIndex = i;
      state.current = entry;
      state.pageDone = 0;
      state.pageTotal = entry.totalPages || 0;
      state.statusText = tr("正在打开文献（后台）…", "Opening PDF in background…");
      state.skipRequested = false;
      const itemCtrl = (state.itemController = new AbortController());
      const forwardAbort = () => itemCtrl.abort();
      controller.signal.addEventListener("abort", forwardAbort, { once: true });
      renderWidget();
      let handle = null;
      try {
        // Opening or parsing the paper is retried automatically (3 tries in total). Pages retry themselves
        // inside runBackgroundBook and are not retried again here. An error that reaches this level happened
        // before the page loop reset or translated anything, so repeating `restart` is safe, and pages that
        // are already translated are read from the cache instead of being paid for twice.
        const result = await DeepRead.Retry.run(async (attempt) => {
          if (attempt > 1 && handle?.temporary) {
            closeTemporaryReader(handle.reader, win);
            handle = null;
          }
          handle ||= await acquireBackgroundReader(entry.item, win);
          if (itemCtrl.signal.aborted) return { status: "aborted" };
          const session = DeepRead.Session.forReader(handle.reader);
          if (!session) throw new Error(tr("无法初始化阅读器会话", "Could not initialize reader session"));
          await session.init();
          session.comparison ||= new DeepRead.ParallelReader(session);
          return await session.comparison.runBackgroundBook({
            restart: state.restart,
            signal: itemCtrl.signal,
            onProgress: ({ done, total }) => {
              if (state.itemController !== itemCtrl) return;
              state.pageDone = done;
              state.pageTotal = total;
              state.statusText = tr(`第 ${done}/${total} 页`, `Page ${done}/${total}`);
              renderWidget();
            },
            onStatus: (text) => {
              if (state.itemController !== itemCtrl || !text) return;
              state.statusText = text;
              renderWidget();
            }
          });
        }, {
          signal: itemCtrl.signal,
          onRetry: (next, total) => {
            if (state.itemController !== itemCtrl) return;
            state.statusText = tr(`出错，正在自动重试（${next}/${total}）…`, `Failed; retrying automatically (${next}/${total})…`);
            renderWidget();
          }
        });
        if (itemCtrl.signal.aborted || result.status === "aborted") {
          if (state.skipRequested) state.skipped++;
          continue;
        }
        if (result.status === "partial" && result.failedPages?.length) {
          state.failed.push({
            entry,
            error: tr(`第 ${result.failedPages.join(", ")} 页未完成`, `Pages ${result.failedPages.join(", ")} incomplete`) +
              DeepRead.Retry.note({ attempts: result.attempts })
          });
        } else if (result.skipped) {
          state.skipped++;
        } else {
          state.completed++;
          if (state.exportDual && !itemCtrl.signal.aborted) {
            state.statusText = tr("正在导回双语 PDF 附件…", "Attaching bilingual PDF…");
            renderWidget();
            await exportItemDual(entry.item, win);
          }
        }
      } catch (error) {
        if (!itemCtrl.signal.aborted) {
          state.failed.push({ entry, error: DeepRead.util.formatError(error) + DeepRead.Retry.note(error) });
        } else if (state.skipRequested) {
          state.skipped++;
        }
      } finally {
        controller.signal.removeEventListener("abort", forwardAbort);
        state.itemController = null;
        if (handle?.temporary) closeTemporaryReader(handle.reader, win);
      }
    }
    if (state.controller !== controller) return;
    state.controller = null;
    state.current = null;
    state.mode = controller.signal.aborted ? "stopped" : "done";
    state.collapsed = false;
    renderWidget();
    if (state.mode === "done" && !state.failed.length) {
      state.dismissTimer = setTimeout(() => {
        if (state.mode === "done" && !state.failed.length) {
          state.mode = "idle";
          renderWidget();
        }
      }, 8000);
    }
  }

  function enqueue(entries, { restart = false, exportDual = false, sourceLabel = "", win = null } = {}) {
    if (!entries?.length) return false;
    if (!DeepRead.LLM.isConfigured()) {
      DeepRead.Toast?.show?.(activeWindow(win)?.document, DeepRead.t("error.noLLM"), "error");
      return false;
    }
    if (state.mode === "running" || state.mode === "paused") {
      // Append unique items to the active queue instead of clobbering it.
      const existingKeys = new Set(state.queue.map((e) => e.key));
      let added = 0;
      for (const e of entries) {
        if (existingKeys.has(e.key)) continue;
        existingKeys.add(e.key);
        state.queue.push(e);
        state.totalCount++;
        added++;
      }
      if (added) {
        renderWidget();
        DeepRead.Toast?.show?.(activeWindow(win)?.document, tr(`已加入后台翻译队列（+${added} 篇）`, `Queued ${added} more PDF(s)`), "info");
      }
      return true;
    }
    clearTimeout(state.dismissTimer);
    state.dismissTimer = 0;
    state.win = activeWindow(win);
    state.queue = [...entries];
    state.current = null;
    state.currentIndex = 0;
    state.totalCount = entries.length;
    state.completed = 0;
    state.skipped = 0;
    state.failed = [];
    state.pageDone = 0;
    state.pageTotal = 0;
    state.statusText = "";
    state.collapsed = false;
    state.restart = !!restart;
    state.exportDual = !!exportDual;
    state.sourceLabel = sourceLabel;
    state.mode = "running";
    state.controller = new AbortController();
    renderWidget();
    runQueueLoop().catch((e) => DeepRead.log?.("BatchQueue loop error", String(e)));
    return true;
  }

  function pause() {
    if (state.mode !== "running") return;
    state.mode = "paused";
    renderWidget();
  }

  function resume() {
    if (state.mode !== "paused") return;
    state.mode = "running";
    renderWidget();
  }

  function skipCurrent() {
    if (state.mode !== "running" && state.mode !== "paused") return;
    state.skipRequested = true;
    state.itemController?.abort();
  }

  function stop() {
    state.controller?.abort();
    state.itemController?.abort();
    if (state.mode === "paused") {
      state.mode = "stopped";
      renderWidget();
    }
  }

  function retryFailed() {
    const entries = state.failed.map((f) => f.entry);
    if (!entries.length) return;
    enqueue(entries, { restart: false, exportDual: state.exportDual, sourceLabel: tr("重试失败篇目", "Retry failed"), win: state.win });
  }

  /**
   * Show the pre-flight confirmation modal for multi-select or collection batch
   * translation. Displays exact cache status, active model/parser, and safe defaults.
   */
  async function showPreflightDialog({ title, collection = null, items = null, win = null }) {
    const targetWin = activeWindow(win);
    const doc = targetWin?.document;
    if (!doc) return;
    if (!DeepRead.LLM.isConfigured()) {
      DeepRead.Toast?.show?.(doc, DeepRead.t("error.noLLM"), "error");
      return;
    }
    ensureStyle(doc);
    let includeSub = true;
    let skipDone = true;
    let exportDual = false;
    let entries = [];

    const backdrop = el(doc, "div", { class: "dr-preflight-backdrop" });
    const dialog = el(doc, "div", { class: "dr-preflight-dialog", role: "dialog", "aria-modal": "true" });
    const heading = el(doc, "h2", {}, title || tr("批量翻译文献", "Batch translate PDFs"));
    const meta = el(doc, "div", { class: "dr-preflight-meta" }, tr(`当前配置：${currentConfigLabel()} · 可能产生解析/模型费用`, `Active: ${currentConfigLabel()} · Parsing/LLM charges may apply`));
    const summaryBox = el(doc, "div", { class: "dr-preflight-summary" }, tr("正在扫描文献库…", "Scanning library…"));
    const listBox = el(doc, "div", { class: "dr-preflight-list" });
    const checks = el(doc, "div", { class: "dr-preflight-checks" });

    const startBtn = el(doc, "button", { type: "button", class: "dr-primary", disabled: true }, tr("开始翻译", "Start"));
    const close = () => {
      doc.removeEventListener("keydown", onKey, true);
      backdrop.remove();
    };
    const onKey = (e) => {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); }
    };
    doc.addEventListener("keydown", onKey, true);
    backdrop.addEventListener("click", (e) => { if (e.target === backdrop) close(); });

    const refreshView = () => {
      const counts = summarizeStatuses(entries);
      const selected = skipDone ? entries.filter((e) => e.status !== "done") : entries;
      summaryBox.textContent = counts.total
        ? tr(
            `共 ${counts.total} 篇 PDF（已译完 ${counts.done} · 部分 ${counts.partial} · 未译 ${counts.fresh}）· 本次将处理 ${selected.length} 篇`,
            `${counts.total} PDF(s) (${counts.done} done · ${counts.partial} partial · ${counts.fresh} new) · Will run ${selected.length}`
          )
        : tr("未找到可翻译的 PDF 附件。", "No PDF attachments found.");
      listBox.textContent = "";
      for (const e of entries) {
        const cls = e.status === "done" ? "dr-done" : e.status === "partial" ? "dr-partial" : "";
        listBox.append(el(doc, "div", { class: "dr-preflight-row" },
          el(doc, "span", { class: "dr-preflight-row-title", title: e.title }, e.title),
          el(doc, "span", { class: `dr-preflight-row-state ${cls}`.trim() }, statusLabel(e))
        ));
      }
      startBtn.disabled = !selected.length;
      startBtn.textContent = selected.length
        ? tr(`开始翻译（${selected.length} 篇）`, `Start (${selected.length})`)
        : tr("无可翻译文献", "Nothing to run");
    };

    const rescan = async () => {
      summaryBox.textContent = tr("正在扫描文献库…", "Scanning library…");
      startBtn.disabled = true;
      const sourceItems = collection ? collectCollectionItems(collection, includeSub) : (items || []);
      const atts = await resolveAttachments(sourceItems);
      entries = await inspectAttachments(atts);
      refreshView();
    };

    if (collection) {
      const subBox = el(doc, "input", { type: "checkbox", checked: true });
      subBox.addEventListener("change", () => { includeSub = subBox.checked; rescan(); });
      checks.append(el(doc, "label", {}, subBox, tr("包含子文件夹", "Include subcollections")));
    }
    const skipBox = el(doc, "input", { type: "checkbox", checked: true });
    skipBox.addEventListener("change", () => { skipDone = skipBox.checked; refreshView(); });
    checks.append(el(doc, "label", {}, skipBox, tr("跳过已翻译完成的文献（推荐）", "Skip completed PDFs (recommended)")));
    const exportBox = el(doc, "input", { type: "checkbox" });
    exportBox.addEventListener("change", () => { exportDual = exportBox.checked; });
    checks.append(el(doc, "label", {}, exportBox, tr("翻译完成后自动导回双语 PDF 附件", "Auto-attach bilingual PDF when done")));

    startBtn.addEventListener("click", () => {
      const targets = skipDone ? entries.filter((e) => e.status !== "done") : entries;
      close();
      enqueue(targets, { restart: false, exportDual, sourceLabel: title || "", win: targetWin });
    });
    const cancelBtn = el(doc, "button", { type: "button", onclick: close }, tr("取消", "Cancel"));
    dialog.append(heading, meta, summaryBox, checks, listBox, el(doc, "div", { class: "dr-preflight-actions" }, cancelBtn, startBtn));
    backdrop.append(dialog);
    (doc.body || doc.documentElement).append(backdrop);
    await rescan();
  }

  function shutdown() {
    stop();
    clearWidget();
    for (const win of Zotero.getMainWindows?.() || []) {
      win.document?.getElementById("deepread-batch-css")?.remove();
      win.document?.querySelectorAll(".dr-preflight-backdrop, .dr-batch-card").forEach((n) => n.remove());
    }
  }

  DeepRead.BatchQueue = {
    resolveAttachments,
    collectCollectionItems,
    dedupeByFingerprint,
    summarizeStatuses,
    statusLabel,
    inspectAttachment,
    inspectAttachments,
    openAndCompare,
    exportItemDual,
    enqueue,
    showPreflightDialog,
    pause,
    resume,
    skipCurrent,
    stop,
    retryFailed,
    getStatus: () => ({
      mode: state.mode,
      totalCount: state.totalCount,
      completed: state.completed,
      skipped: state.skipped,
      failed: state.failed.length,
      failedMessages: state.failed.map((f) => String(f.error || "")),
      currentIndex: state.currentIndex,
      pageDone: state.pageDone,
      pageTotal: state.pageTotal
    }),
    shutdown
  };
})();
