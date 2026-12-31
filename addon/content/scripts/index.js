/*
 * hand-fleet-read for Zotero — runtime entry.
 * Every module attaches itself to the shared `DeepRead` namespace; files are
 * loaded in dependency order into the bootstrap-provided scope object.
 *
 * License: AGPL-3.0-or-later
 */
/* global DeepRead, Zotero, Services */

(function () {
  const MODULES = [
    "util.js",
    "prefs.js",
    "l10n.js",
    "ui.js",
    "services/store.js",
    "services/paperCache.js",
    "services/editions.js",
    "services/cloudStorage.js",
    "services/sync.js",
    "services/autoSync.js",
    "services/settings.js",
    "services/llm.js",
    "services/typography.js",
    "services/translationPrompts.js",
    "services/translationLayout.js",
    "services/parallelSentences.js",
    "services/paperStyles.js",
    "services/printGrid.js",
    "services/parallelTypeset.js",
    "services/parallelInline.js",
    "services/parallelVisual.js",
    "services/parallelFrames.js",
    "services/parallelPage.js",
    "services/pageRange.js",
    "services/rangeParser.js",
    "services/parallelTerms.js",
    "services/outline.js",
    "services/continuations.js",
    "services/textLayerParser.js",
    "services/grobidParser.js",
    "services/paddleOCR.js",
    "services/parser.js",
    "services/cardGroups.js",
    "services/retry.js",
    "pipeline/languages.js",
    "reader/paperType.js",
    "reader/overlay.js",
    "reader/parallelInk.js",
    "reader/figureOCR.js",
    "reader/parallelFlow.js",
    "reader/parallelDetail.js",
    "reader/parallelPDF.js",
    "reader/parallelExport.js",
    "reader/translationOptions.js",
    "reader/translationReview.js",
    "reader/nativeParallelView.js",
    "reader/parallelReader.js",
    "reader/passageMenu.js",
    "reader/session.js",
    "reader/outlineView.js",
    "reader/toolbar.js",
    "services/batchQueue.js",
    "reader/taskUI.js",
    "reader/contextMenu.js",
    "panes/common.js",
  ];

  for (const file of MODULES) {
    Services.scriptloader.loadSubScript(`${DeepRead.rootURI}content/scripts/${file}`, this);
  }

  const PLUGIN_ID = DeepRead.id;
  const windows = new Set();

  DeepRead.startup = async function () {
    DeepRead.log(`starting ${DeepRead.version}`);
    await DeepRead.Store.init();
    await DeepRead.Settings.start().catch((e) => DeepRead.log("Settings file unavailable", String(e)));

    DeepRead.prefPaneID = await Zotero.PreferencePanes.register({
      pluginID: PLUGIN_ID,
      src: `${DeepRead.rootURI}content/preferences.xhtml`,
      scripts: [`${DeepRead.rootURI}content/preferences.js`],
      stylesheets: [`${DeepRead.rootURI}content/styles/preferences.css`],
      label: "hand-fleet-read",
      image: `${DeepRead.rootURI}content/icons/deepread.svg`,
    });

    DeepRead.Toolbar.register(PLUGIN_ID);
    DeepRead.ContextMenu.register(PLUGIN_ID);
    DeepRead.PassageMenu.register(PLUGIN_ID);

    for (const win of Zotero.getMainWindows()) {
      DeepRead.onMainWindowLoad(win);
    }
    DeepRead.AutoSync.start();
    DeepRead.TaskUI.start();
    const unfinished = await DeepRead.BatchQueue.restore().catch((e) => { DeepRead.log("Task list unavailable", String(e)); return 0; });
    if (unfinished) DeepRead.TaskUI.askResume(unfinished);
  };

  DeepRead.onMainWindowLoad = function (win) {
    if (windows.has(win)) return;
    windows.add(win);
    win.MozXULElement.insertFTLIfNeeded("deepread.ftl");
    DeepRead.ContextMenu?.onWindowLoad(win);
    DeepRead.TaskUI?.addButton(win);
  };

  DeepRead.onMainWindowUnload = function (win) {
    windows.delete(win);
    DeepRead.TaskUI?.removeButton(win);
  };

  DeepRead.shutdown = async function () {
    DeepRead.log("shutting down");
    await DeepRead.BatchQueue?.shutdown();
    DeepRead.TaskUI?.stop();
    DeepRead.ContextMenu?.unregister();
    DeepRead.Session.destroyAll();
    DeepRead.LLM?.shutdown();
    DeepRead.UI.closeAll();
    DeepRead.Toolbar.unregister();
    for (const win of windows) {
      win.document.querySelector('link[href="deepread.ftl"]')?.remove();
    }
    windows.clear();
    await DeepRead.AutoSync?.stop();
    await DeepRead.Settings?.stop();
    await DeepRead.Store.close();
  };
}).call(this);
