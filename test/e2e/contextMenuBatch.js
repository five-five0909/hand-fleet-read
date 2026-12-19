/* End-to-end check for right-click context menus and silent background batch translation. */
E2E.run = async function () {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const check = (name, ok) => { E2E.result.steps.push({ name, ok: !!ok }); if (!ok) throw new Error(name); };
  async function until(fn, timeoutMs = 15000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (fn()) return;
      await sleep(50);
    }
    throw new Error("Timed out waiting for condition");
  }
  await until(() => Zotero.DeepRead?.prefPaneID);
  const D = Zotero.DeepRead;
  const win = Zotero.getMainWindow();
  const doc = win.document;

  // 1. Verify XUL context menus are mounted on the main window.
  const itemMenu = doc.getElementById("dr-ctx-item-menu");
  const colMenu = doc.getElementById("dr-ctx-col-menu");
  check("context submenus mount on item and collection menus", !!itemMenu && !!colMenu);
  check("item submenu has open, translate, retranslate, export, and batch entries",
    !!doc.getElementById("dr-ctx-open") &&
    !!doc.getElementById("dr-ctx-translate") &&
    !!doc.getElementById("dr-ctx-retranslate") &&
    !!doc.getElementById("dr-ctx-export") &&
    !!doc.getElementById("dr-ctx-batch"));

  // Import test PDF inside a test collection.
  const col = new Zotero.Collection();
  col.libraryID = Zotero.Libraries.userLibraryID;
  col.name = "Batch Test Collection";
  await col.saveTx();

  const item = await Zotero.Attachments.importFromFile({
    file: Zotero.File.pathToFile(E2E.env("DEEPREAD_E2E_PDF")),
    libraryID: Zotero.Libraries.userLibraryID,
    collections: [col.id]
  });

  // Mock LLM + built-in text layer parser so silent background translation runs offline.
  const origLLM = D.LLM.complete;
  const origParser = D.prefs.parserConfig;
  const origCfg = D.LLM.isConfigured;
  let llmCalls = 0;
  D.LLM.isConfigured = () => true;
  D.prefs.parserConfig = () => ({ provider: "builtin" });
  D.LLM.complete = async (args) => {
    llmCalls++;
    const payload = args.messages[0].content;
    const start = payload.indexOf("[");
    const list = start >= 0 ? JSON.parse(payload.slice(start)) : [];
    if (Array.isArray(list) && list.length && list[0]?.id) {
      return {
        content: JSON.stringify({
          translations: list.map((u) => ({ id: u.id, translation: "测试后台译文：" + String(u.source_text || "").slice(0, 18) }))
        })
      };
    }
    return { content: JSON.stringify({ terms: [] }) };
  };

  try {
    // 2. Stay on the library tab and test Pre-flight dialog for the collection.
    const tabs = win.Zotero_Tabs;
    const libraryTabID = tabs.selectedID;
    const initialTabCount = tabs._tabs.length;

    const dialogTask = D.BatchQueue.showPreflightDialog({
      title: `批量翻译：${col.name}`,
      collection: col,
      win
    });
    await until(() => doc.querySelector(".dr-preflight-dialog"), 5000);
    await dialogTask;
    const summaryText = doc.querySelector(".dr-preflight-summary")?.textContent || "";
    check("pre-flight dialog scans collection PDF count accurately",
      summaryText.includes("共 1 篇 PDF") || summaryText.includes("1 PDF(s)"));
    const rows = doc.querySelectorAll(".dr-preflight-row");
    check("pre-flight dialog lists PDF status rows", rows.length === 1 && doc.querySelector(".dr-preflight-dialog input[type=checkbox]"));

    // 3. Click Start -> runs silently in background while staying on library tab!
    const startBtn = doc.querySelector(".dr-preflight-actions .dr-primary");
    check("pre-flight start button is enabled for untranslated PDF", !!startBtn && !startBtn.disabled);
    startBtn.click();

    await until(() => doc.querySelector(".dr-batch-card"), 5000);
    check("floating progress card appears in main window", !!doc.querySelector(".dr-batch-card"));

    // Wait for silent background translation to finish.
    await until(() => {
      const s = D.BatchQueue.getStatus();
      return s.mode === "done" || s.mode === "stopped";
    }, 60000);

    const status = D.BatchQueue.getStatus();
    check("silent background translation finishes cleanly without errors",
      status.mode === "done" && status.completed === 1 && status.failed === 0 && llmCalls > 0);
    check("library tab stayed selected and temporary reader tab auto-closed",
      tabs.selectedID === libraryTabID && tabs._tabs.length === initialTabCount);

    // 4. Verify SQLite progress cache reflects translated pages.
    const info = await D.BatchQueue.inspectAttachment(item);
    check("SQLite cache progress updated after background run", info.translatedPages > 0 && !!info.fingerprint);

    // 4b. Cache maintenance queries must pass Zotero's strict "LIKE needs bindings" SQLite check.
    const stats = await D.Store.cacheStats();
    check("cacheStats counts translated pages with bound LIKE parameters", stats.translatedPages > 0 && stats.bytes > 0);
    const snapshot = await D.Store.exportCacheSnapshot();
    check("exportCacheSnapshot keeps page rows and skips backups",
      snapshot.rows.some((r) => /^page:/.test(r.slot)) && !snapshot.rows.some((r) => /^backup:/.test(r.slot)));

    // 5. Verify item context menu dynamically updates on single PDF selection.
    const itemPopup = doc.getElementById("zotero-itemmenu");
    const origSelected = win.ZoteroPane.getSelectedItems;
    win.ZoteroPane.getSelectedItems = () => [item];
    try {
      const ev = new win.Event("popupshowing", { bubbles: false });
      itemPopup.dispatchEvent(ev);
      await until(() => !itemMenu.hidden && !doc.getElementById("dr-ctx-open").hidden, 3000);
      await sleep(150);
      const trLabel = doc.getElementById("dr-ctx-translate").getAttribute("label") || "";
      check("single-item context menu adapts label to existing cache",
        trLabel.includes("继续翻译") || trLabel.includes("补译") || trLabel.includes("Resume") || trLabel.includes("missing pages"));
    } finally {
      win.ZoteroPane.getSelectedItems = origSelected;
    }

    // 5a. Items without a PDF (a book with only an EPUB attachment, or no attachment at all) must keep the
    // entry visible and explain why nothing can be run, instead of silently hiding the whole submenu.
    const book = new Zotero.Item("book");
    book.libraryID = Zotero.Libraries.userLibraryID;
    book.setField("title", "Tabular foundation models");
    await book.saveTx();
    const bare = new Zotero.Item("book");
    bare.libraryID = Zotero.Libraries.userLibraryID;
    bare.setField("title", "Book without attachment");
    await bare.saveTx();
    try {
      const epub = await Zotero.Attachments.importFromFile({
        file: Zotero.File.pathToFile(E2E.env("DEEPREAD_E2E_PDF")),
        libraryID: Zotero.Libraries.userLibraryID,
        parentItemID: book.id
      });
      epub.attachmentContentType = "application/epub+zip";
      await epub.saveTx();
      const actionIDs = ["dr-ctx-open", "dr-ctx-translate", "dr-ctx-retranslate", "dr-ctx-export", "dr-ctx-batch"];
      const prevSelected = win.ZoteroPane.getSelectedItems;
      try {
        for (const [label, picked] of [["a book that only has an EPUB attachment", [book]], ["a book without attachments", [bare]]]) {
          win.ZoteroPane.getSelectedItems = () => picked;
          itemPopup.dispatchEvent(new win.Event("popupshowing", { bubbles: false }));
          await sleep(800);
          const hint = doc.getElementById("dr-ctx-nopdf");
          check(`${label}: the submenu stays visible`, !itemMenu.hidden);
          check(`${label}: a disabled hint explains that no PDF is attached`,
            !!hint && !hint.hidden && hint.disabled && /PDF/.test(hint.getAttribute("label") || ""));
          check(`${label}: no translate action is offered`, actionIDs.every((id) => doc.getElementById(id).hidden));
        }
        // A real PDF still gets the normal actions and no hint.
        win.ZoteroPane.getSelectedItems = () => [item];
        itemPopup.dispatchEvent(new win.Event("popupshowing", { bubbles: false }));
        await until(() => !doc.getElementById("dr-ctx-open").hidden, 3000);
        check("a PDF item hides the hint and shows the actions", doc.getElementById("dr-ctx-nopdf").hidden && !doc.getElementById("dr-ctx-translate").hidden);
      } finally {
        win.ZoteroPane.getSelectedItems = prevSelected;
      }
    } finally {
      await book.eraseTx().catch(() => {});
      await bare.eraseTx().catch(() => {});
    }

    // 5b. clearCache deletes translated pages through bound LIKE parameters (runs last: it empties the cache).
    const cleared = await D.Store.clearCache({ keepParse: true });
    const afterClear = await D.Store.cacheStats();
    check("clearCache(keepParse) removes translated pages with bound LIKE parameters",
      cleared.removedRows > 0 && afterClear.translatedPages === 0);

    // 6. Clean up floating card.
    const closeBtn = [...doc.querySelectorAll(".dr-batch-actions button")].find((b) => b.textContent === "关闭" || b.textContent === "Close");
    closeBtn?.click();
    check("floating summary card closes cleanly", !doc.querySelector(".dr-batch-card"));
  } finally {
    D.LLM.complete = origLLM;
    D.LLM.isConfigured = origCfg;
    D.prefs.parserConfig = origParser;
    D.BatchQueue.shutdown();
    await item.eraseTx().catch(() => {});
    await col.eraseTx().catch(() => {});
  }

  return { checks: E2E.result.steps.length, llmCalls };
};
