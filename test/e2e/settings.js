/* The settings file in a real Zotero: written in the background, exported and imported from the settings
 * page, restored for a new profile, and synced with encrypted keys. test/fake-oss.mjs on 18771
 * (or DEEPREAD_E2E_OSS_PORT). License: AGPL-3.0-or-later */
E2E.run = async function () {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const check = (name, ok, detail) => { E2E.result.steps.push({ name, ok: !!ok, ...(detail === undefined ? {} : { detail }) }); if (!ok) throw new Error(name + " " + JSON.stringify(detail ?? "")); };
  const until = async (fn, what, timeout = 20000) => { const start = Date.now(); while (Date.now() - start < timeout) { if (await fn()) return; await sleep(50); } throw new Error("Timed out: " + what + " " + (hint?.() || "")); };
  let hint = null; // what the page says, for a failure
  await until(() => Zotero.DeepRead?.prefPaneID, "startup");
  const D = Zotero.DeepRead, S = D.Settings, get = (key) => Zotero.Prefs.get("deepread." + key), pref = (key, value) => Zotero.Prefs.set("deepread." + key, value);
  const read = async (path = S.path) => JSON.parse(await IOUtils.readUTF8(path)), shots = E2E.env("DEEPREAD_E2E_SHOTS");
  const branch = Services.prefs.getBranch("extensions.zotero.deepread.");

  pref("sync.mode", "manual");
  await until(async () => (await read()).settings["sync.mode"] === "manual", "first file");
  const first = await read(), declared = branch.getChildList("").filter((key) => key !== "debug");
  check("the file is in the data folder and lists every option", S.path.startsWith(Zotero.DataDirectory.dir) && declared.length > 60
    && declared.every((key) => key in first.settings || ["llm.profiles", "llm.activeProfile", "cache.revision", "sync.lastAt", "lastVersion"].includes(key)), { path: S.path, options: declared.length });
  check("only the user can read it", Zotero.isWin || ((await IOUtils.stat(S.path)).permissions & 0o777) === 0o600);

  const openPane = async () => {
    const win = Zotero.Utilities.Internal.openPreferences(D.prefPaneID);
    await until(() => win.document.getElementById("deepread-settings-export")?.label && win.document.getElementById("deepread-pref-root")?.dataset.deepreadInit, "settings page");
    return win;
  };
  let win = await openPane(), $ = (id) => win.document.getElementById(id);
  // Typed in the page like a user would.
  const type = (id, value) => { $(id).value = value; $(id).dispatchEvent(new win.Event("input", { bubbles: true })); $(id).dispatchEvent(new win.Event("change", { bubbles: true })); };
  type("deepread-pref-llm-apikey", "sk-real-1");
  type("deepread-pref-paddle-token", "paddle-real-1");
  await until(async () => { const { settings } = await read(); const id = get("llm.activeProfile"); return settings["llm.profileKeys:" + id]?.apiKey === "sk-real-1" && settings["parser.paddleToken"] === "paddle-real-1"; }, "typed values in the file");
  check("what is typed in the settings page is saved in the background", true);

  // Export and import with the real buttons; only the system's file dialog is answered here.
  const { interfaces: Ci, manager } = Components, contract = "@mozilla.org/filepicker;1", uuid = Services.uuid.generateUUID();
  const registrar = manager.QueryInterface(Ci.nsIComponentRegistrar), original = registrar.contractIDToCID(contract);
  const dialog = { QueryInterface: ChromeUtils.generateQI(["nsIFilePicker"]), init() {}, appendFilter() {}, appendFilters() {}, open(done) { setTimeout(() => done.done ? done.done(0) : done(0), 0); },
    defaultString: "", defaultExtension: "", get file() { return Zotero.File.pathToFile(answer); } };
  const factory = { QueryInterface: ChromeUtils.generateQI(["nsIFactory"]), createInstance: (iid) => dialog.QueryInterface(iid) };
  const plainFile = PathUtils.join(shots, "settings-plain.json"), fullFile = PathUtils.join(shots, "settings-full.json");
  let answer = plainFile;
  registrar.registerFactory(uuid, "", contract, factory);
  try {
    const status = hint = () => $("deepread-settings-status").textContent;
    $("deepread-settings-export").doCommand();
    await until(() => /不含|without/.test(status()), "export");
    const plain = await IOUtils.readUTF8(plainFile);
    check("export leaves the keys out by default", !plain.includes("sk-real-1") && !plain.includes("paddle-real-1") && JSON.parse(plain).settings.language === "zh");
    answer = fullFile;
    $("deepread-settings-export-keys").checked = true;
    $("deepread-settings-export").doCommand();
    await until(() => /明文|plain/.test(status()), "export with keys");
    check("export with keys", (await IOUtils.readUTF8(fullFile)).includes("sk-real-1"));

    pref("language", "ja"); pref("translation.promptPreset", "faithful"); pref("parser.provider", "mineru"); type("deepread-pref-llm-apikey", "sk-other");
    let asked = "";
    win.confirm = (text) => { asked = text; return true; };
    $("deepread-settings-import").doCommand();
    await until(() => /已导入|Imported/.test(status()), "import");
    check("import asks first and brings everything back", /\d/.test(asked) && get("language") === "zh" && get("llm.apiKey") === "sk-real-1" && get("parser.provider") === JSON.parse(plain).settings["parser.provider"], { asked, status: status() });
    const card = (group) => win.document.querySelector(`#${group} [aria-checked="true"]`)?.dataset.value;
    await until(() => $("deepread-pref-llm-apikey").value === "sk-real-1" && $("deepread-pref-language").value === "zh", "page refresh");
    check("the open page shows the imported values", card("deepread-pref-prompts") === get("translation.promptPreset") && card("deepread-pref-parser-cards") === get("parser.provider"), { prompt: card("deepread-pref-prompts"), parser: card("deepread-pref-parser-cards") });
    check("the settings before the import are kept", (await read(S.previousPath)).settings.language === "ja");
  } finally { registrar.unregisterFactory(uuid, factory); registrar.registerFactory(original, "", contract, null); hint = null; }

  // Sync: this computer sends, then plays the other one.
  for (const [key, value] of Object.entries({ bucket: "papers", region: "cn-hangzhou", endpoint: "http://127.0.0.1:" + (E2E.env("DEEPREAD_E2E_OSS_PORT") || 18771), accessKeyId: "LTAItest", accessKeySecret: "s3cr3t/Key+1" })) pref("sync.oss." + key, value);
  const cloud = async () => new TextDecoder().decode((await D.CloudStorage.open(undefined, { version: 2 }).get("settings.json")).bytes);
  await D.Sync.run({});
  check("keys are not uploaded unless asked for", !(await cloud()).includes("sk-real-1") && !JSON.parse(await cloud()).secrets);
  const box = $("deepread-settings-secrets");
  box.checked = true; box.dispatchEvent(new win.Event("command", { bubbles: true }));
  await until(() => get("sync.secrets") === true, "checkbox");
  await D.Sync.run({});
  check("keys are uploaded encrypted", !(await cloud()).includes("sk-real-1") && JSON.parse(await cloud()).secrets?.data);
  $("deepread-settings-title").scrollIntoView();
  await sleep(400);
  const bitmap = await win.browsingContext.currentWindowGlobal.drawSnapshot(null, 1, "white");
  const canvas = win.document.createElementNS("http://www.w3.org/1999/xhtml", "canvas");
  canvas.width = bitmap.width; canvas.height = bitmap.height;
  canvas.getContext("2d").drawImage(bitmap, 0, 0);
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
  await IOUtils.write(PathUtils.join(shots, "settings.png"), new Uint8Array(await blob.arrayBuffer()));
  win.close();

  const reset = () => { for (const key of branch.getChildList("")) if (key !== "debug") branch.clearUserPref(key); };
  const account = Object.fromEntries(["bucket", "region", "endpoint", "accessKeyId", "accessKeySecret"].map((key) => ["sync.oss." + key, get("sync.oss." + key)]));
  const profile = get("llm.activeProfile");

  // Another computer: no settings file and no preferences, only the sync account.
  await S.stop(); reset();
  await IOUtils.move(S.path, S.path + ".aside");
  for (const [key, value] of Object.entries(account)) pref(key, value);
  pref("sync.mode", "manual");
  await S.start();
  check("the other computer starts empty", !get("llm.apiKey") && !get("parser.paddleToken"));
  const result = await D.Sync.run({});
  check("it receives the options and decrypts the keys", get("llm.apiKey") === "sk-real-1" && get("parser.paddleToken") === "paddle-real-1" && get("llm.activeProfile") === profile, result.settings);
  win = await openPane();
  check("its settings page shows them", $("deepread-pref-llm-apikey").value === "sk-real-1" && JSON.parse(get("llm.profiles")).length === 1);
  win.close();

  // A new Zotero profile on the same data folder.
  await S.stop(); reset();
  await S.start();
  check("a new profile is restored from the file", get("llm.apiKey") === "sk-real-1" && get("sync.oss.bucket") === "papers" && get("sync.mode") === "manual");
};
