/* Settings and native comparison smoke test in an isolated Zotero profile.
 * Run: scripts/e2e.sh test/e2e/ui.js */
/* global E2E, Zotero, IOUtils, PathUtils, setTimeout */

E2E.run = async function () {
  const steps = E2E.result.steps;
  const step = (name, data) => steps.push({ name, data });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const waitFor = async (fn, ms = 20000, label = "condition") => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const v = await fn();
      if (v) return v;
      await sleep(200);
    }
    throw new Error(`timeout waiting for ${label}`);
  };
  async function shot(win, name) {
    const bitmap = await win.browsingContext.currentWindowGlobal.drawSnapshot(null, 1, "white");
    const canvas = win.document.createElementNS("http://www.w3.org/1999/xhtml", "canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    canvas.getContext("2d").drawImage(bitmap, 0, 0);
    const data = canvas.toDataURL("image/png").split(",")[1];
    const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
    const path = PathUtils.join(E2E.env("DEEPREAD_E2E_SHOTS"), `${name}.png`);
    await IOUtils.write(path, bytes);
    step("screenshot", path);
  }

  const DR = await waitFor(() => Zotero.DeepRead?.prefPaneID && Zotero.DeepRead, 15000, "plugin preferences");
  const main = Zotero.getMainWindow();
  main.resizeTo(1600, 1000);

  // --- Settings pane ---
  const prefsWin = Zotero.Utilities.Internal.openPreferences(DR.prefPaneID);
  const win = prefsWin || await waitFor(() => Services.wm.getMostRecentWindow("zotero:pref"), 10000, "prefs window");
  await waitFor(() => win.document.getElementById("deepread-pref-root"), 15000, "pref pane");
  win.resizeTo(1000, 1100);
  await sleep(1500);
  const doc = win.document;
  const root = doc.getElementById("deepread-pref-root");
  const unlocalized = [...root.querySelectorAll("[data-l10n-id]")]
    .filter((el) => !el.textContent.trim() && !el.getAttribute("label") && !el.getAttribute("value")
      && !el.getAttribute("placeholder") && !el.getAttribute("title") && !el.getAttribute("tooltiptext")
      && el.tagName !== "html:link")
    .map((el) => `${el.tagName}#${el.id}:${el.dataset.l10nId}`);
  const baseInput = doc.getElementById("deepread-pref-llm-baseurl");
  if (!baseInput || baseInput.value !== DR.prefs.llmConfig().baseURL) throw Error("Wrong active endpoint");
  step("prefs", {
    l10nElements: root.querySelectorAll("[data-l10n-id]").length,
    unlocalized: unlocalized.slice(0, 20),
    baseURLValue: baseInput?.value,
    baseURLPref: Zotero.Prefs.get("deepread.llm.baseURL"),
    providerVisible: [...root.querySelectorAll("[id*='mineru'], [id*='selfhost']")].filter((e) => !e.hidden).map((e) => e.id).slice(0, 8),
  });
  const concurrency = doc.getElementById("deepread-pref-llm-concurrency");
  const offered = () => [...concurrency.querySelectorAll("menuitem")].map((item) => item.getAttribute("value")).join();
  if (concurrency.value !== "8" || offered() !== "1,2,4,8,16,32,64") throw Error("Wrong concurrency menu: " + concurrency.value + " of " + offered());
  concurrency.value = "16";
  concurrency.dispatchEvent(new win.Event("command", { bubbles: true }));
  if (DR.prefs.llmConfig().concurrency !== 16) throw Error("Concurrency choice not applied");
  // A number typed in an older version, or synced from another computer, stays selectable.
  const profiles = JSON.parse(DR.prefs.get("llm.profiles"));
  profiles.find((p) => p.id === DR.prefs.get("llm.activeProfile")).concurrency = 12;
  DR.prefs.set("llm.concurrency", 12);
  DR.prefs.set("llm.profiles", JSON.stringify(profiles));
  await waitFor(() => concurrency.value === "12" && offered() === "1,2,4,8,12,16,32,64" && concurrency.label === "12", 5000, "saved concurrency in the menu");
  step("concurrency", { label: concurrency.label });
  await shot(win, "prefs-top");
  const prompt = doc.getElementById("deepread-pref-prompt-text");
  root.querySelector('[data-value="academic"]').click();
  if (!prompt.value.includes("${sourceText}")) throw Error("Missing academic prompt");
  root.querySelector('[data-value="standard"]').click();
  step("prompt presets", true);
  {
    // Profiles: migration, add (same path as the button), switch, switch back.
    const click = (id) => doc.getElementById(id).click();
    const profs = () => JSON.parse(Zotero.Prefs.get("deepread.llm.profiles") || "[]");
    const initial = profs();
    const firstId = Zotero.Prefs.get("deepread.llm.activeProfile");
    const firstModel = Zotero.Prefs.get("deepread.llm.model");
    if (initial.length !== 1 || initial[0].id !== firstId) throw new Error("profile migration failed");
    click("deepread-pref-profile-add");
    await sleep(300);
    const secondId = Zotero.Prefs.get("deepread.llm.activeProfile");
    const modelInput = doc.getElementById("deepread-pref-llm-model");
    modelInput.value = "e2e-model-b";
    modelInput.dispatchEvent(new win.Event("input", { bubbles: true }));
    click("deepread-pref-model-add");
    await sleep(400);
    const afterAdd = profs();
    const cards = [...doc.querySelectorAll("#deepread-pref-profiles .deepread-card")];
    cards.find((c) => c.dataset.value === firstId).click();
    await sleep(300);
    const backModel = Zotero.Prefs.get("deepread.llm.model");
    doc.querySelector(`#deepread-pref-profiles [data-value="${secondId}"]`).click();
    await sleep(300);
    const bModel = Zotero.Prefs.get("deepread.llm.model");
    doc.querySelectorAll("#deepread-pref-profiles .deepread-card")[0].click();
    await sleep(300);
    const ok = initial.length === 1 && afterAdd.length === 2 && secondId !== firstId
      && backModel === firstModel && bModel === "e2e-model-b" && Zotero.Prefs.get("deepread.llm.model") === firstModel
      && afterAdd.find((p) => p.id === secondId).model === "e2e-model-b";
    step("prefs-profiles", { initial: initial.length, afterAdd: afterAdd.length, firstModel, backModel, bModel, ok });
    if (afterAdd[1].apiKey || afterAdd[1].extraHeaders) throw Error("New profile inherited credentials");
    if (!ok) throw new Error("profile switching failed");
    // Parser cards and upgrade to the simplified settings pane
    doc.querySelector('#deepread-pref-parser-cards .deepread-card[data-value="selfhost"]').click();
    await sleep(200);
    const prov = Zotero.Prefs.get("deepread.parser.provider");
    doc.querySelector('#deepread-pref-parser-cards .deepread-card[data-value="builtin"]').click();
    const agentRemoved = !doc.getElementById("deepread-pref-agent-cards") && !doc.getElementById("deepread-pref-mod-guided");
    step("prefs-cards", { provider: prov, agentRemoved });
    if (!agentRemoved) throw new Error("obsolete agent controls are still present");
    if (prov !== "selfhost") throw new Error("parser card did not set provider");
    await sleep(200);
  }
  if (DR.prefs.parserConfig().provider !== "builtin") throw Error("Wrong parser after switching");
  root.scrollIntoView?.({ block: "end" });
  await sleep(500);
  await shot(win, "prefs-bottom");
  win.close();

  // --- Toolbar menu ---
  let item = (await Zotero.Items.getAll(Zotero.Libraries.userLibraryID)).find((i) => i.isPDFAttachment() && !i.deleted && i.attachmentFilename === "demo-paper.pdf");
  if (!item) {
    item = await Zotero.Attachments.importFromFile({ file: Zotero.File.pathToFile(E2E.env("DEEPREAD_E2E_PDF")), libraryID: Zotero.Libraries.userLibraryID });
  }
  await Zotero.Reader.open(item.id);
  const reader = Zotero.Reader._readers.find((r) => r.itemID === item.id);
  await reader._initPromise;
  const session = DR.Session.forReader(reader);
  await session.init();
  await sleep(1500);
  const rdoc = reader._iframeWindow.document;
  const button = await waitFor(() => rdoc.querySelector(".deepread-toolbar .dr-parallel-button"), 10000, "toolbar");
  button.click();
  await waitFor(() => session.comparison?.page?.units, 10000, "comparison");
  await shot(main, "toolbar-comparison");
  session.comparison.close();
  step("comparison opened and closed", true);
  return { ok: true };
};
