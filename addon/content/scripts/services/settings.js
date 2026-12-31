/*
 * All options of the add-on as one JSON document.
 *
 *   <Zotero data>/deepread/settings.json            written about a second after every change
 *   <Zotero data>/deepread/settings.previous.json   as it was before the last import or download
 *   hand-fleet-read/v2/settings.json                the synced part (services/sync.js)
 *
 * { settings: { <option>: value }, changedAt: { <option>: ms } }. Options are merged one by one and
 * the later change wins, so two computers can each change something without undoing the other.
 * Service profiles count as one option each ("llm.profile:<id>"), a deleted one stays as null.
 *
 * What opens an account (SECRET) goes to the cloud only when the user switches that on, and then
 * encrypted with the OSS secret or WebDAV password. The sync account itself never goes there.
 *
 * License: AGPL-3.0-or-later
 */
/* global DeepRead, Zotero, Services, IOUtils, PathUtils, crypto, btoa, atob, TextEncoder, TextDecoder, setTimeout, clearTimeout */

(function () {
  const tr = (zh, en) => DeepRead.bilingual(zh, en);
  const FORMAT = "hand-fleet-read-settings", VERSION = 1;
  const FILE = "settings.json", PREVIOUS = "settings.previous.json";
  const PROFILE = "llm.profile:", KEYS = "llm.profileKeys:";
  const INTERNAL = new Set(["llm.profiles", "cache.revision", "sync.lastAt", "lastVersion", "tasks.window", "tasks.buttonKnown"]);
  // The active profile is copied to these options for the runtime; with profiles they are not options of their own.
  const COPIED = ["baseURL", "apiKey", "model", "models", "modelOptions", "jsonMode", "temperature", "concurrency", "extraHeaders"];
  const isCopy = (key) => key.startsWith("llm.") && COPIED.includes(key.slice(4));
  const SECRET = /^(?:llm\.(?:profileKeys:.+|apiKey|extraHeaders)|parser\.(?:paddle|mineru|selfHost)Token|sync\.(?:oss|webdav)\..+)$/u;
  // A key belongs to the address it was entered for.
  const ADDRESS_OF = { "parser.mineruToken": "parser.mineruBaseURL", "parser.selfHostToken": "parser.selfHostURL" };
  const inCloud = (key) => !isCopy(key) && key !== "translation.glossary" && (!key.startsWith("sync.") || key === "sync.secrets");

  let options = null; // option -> default value
  let values = {}, times = {}; // what was last seen, and when each option was changed (absent: never)
  let observers = [], timer = 0, saving = Promise.resolve(), savedAt = null, note = "";
  const listeners = new Set();

  // ---- Comparing -----------------------------------------------------------
  const canonical = (value) => JSON.stringify(value, (_key, part) => (part && typeof part === "object" && !Array.isArray(part)
    ? Object.fromEntries(Object.keys(part).sort().map((key) => [key, part[key]])) : part));
  const same = (a, b) => canonical(a) === canonical(b);
  const isObject = (value) => !!value && typeof value === "object" && !Array.isArray(value);
  const origin = (url) => String(url || "").trim().toLowerCase().replace(/^([a-z]+:\/\/[^/]+).*$/u, "$1");

  // ---- Reading and writing the preferences ---------------------------------
  /** Everything declared in prefs.js, so that a new option is included without further work. */
  function declared() {
    if (options) return options;
    options = new Map();
    const branch = Services.prefs.getDefaultBranch("extensions.zotero.deepread.");
    for (const key of branch.getChildList("")) {
      if (INTERNAL.has(key)) continue;
      try {
        const type = branch.getPrefType(key);
        options.set(key, type === branch.PREF_BOOL ? branch.getBoolPref(key) : type === branch.PREF_INT ? branch.getIntPref(key) : branch.getStringPref(key));
      } catch {} // set by the user, but not one of ours
    }
    return options;
  }

  // The settings page wraps the defaults into a first profile. Until something is entered it says nothing.
  const isBlank = (p) => !values[PROFILE + p.id] && !p.apiKey && !p.extraHeaders && p.baseURL === declared().get("llm.baseURL") && p.model === declared().get("llm.model");
  const isEmptyKeys = (value) => !value?.apiKey && !value?.extraHeaders;

  function read() {
    const out = {}, profiles = DeepRead.prefs.profiles().filter((p) => !isBlank(p));
    for (const [key, fallback] of declared())
      if (!profiles.length || !isCopy(key)) out[key] = DeepRead.prefs.get(key) ?? fallback;
    if (!profiles.some((p) => p.id === out["llm.activeProfile"])) delete out["llm.activeProfile"];
    for (const { id, catalog, apiKey = "", extraHeaders = "", ...rest } of profiles) { // catalog: the fetched model list
      out[PROFILE + id] = rest;
      out[KEYS + id] = { apiKey, extraHeaders };
    }
    return out;
  }

  function cleanProfile(value) {
    const out = { ...value };
    for (const key of ["name", "preset", "baseURL", "model", "jsonMode", "temperature"]) out[key] = String(out[key] ?? "");
    out.concurrency = Number(out.concurrency) || 8;
    out.models = (Array.isArray(out.models) ? out.models : []).filter((model) => typeof model === "string");
    if (!isObject(out.modelOptions)) out.modelOptions = {};
    return out;
  }

  /** Writes the given options (null: a deleted profile). An address that changes without its key (`supplied`) clears the key. */
  function write(incoming, supplied) {
    const set = (key, value) => { if (!same(DeepRead.prefs.get(key), value)) DeepRead.prefs.set(key, value); };
    const has = (key) => Object.hasOwn(incoming, key);
    let cleared = false;
    for (const [secret, address] of Object.entries(ADDRESS_OF))
      if (has(address) && !Object.hasOwn(supplied, secret) && DeepRead.prefs.get(secret) && origin(incoming[address]) !== origin(DeepRead.prefs.get(address))) {
        set(secret, "");
        cleared = true;
      }

    const before = DeepRead.prefs.profiles();
    const arriving = Object.keys(incoming).some((key) => (key.startsWith(PROFILE) && incoming[key]) || isCopy(key));
    const list = new Map(before.filter((p) => !arriving || !isBlank(p)).map((p) => [String(p.id), p]));
    const active = String((has("llm.activeProfile") ? incoming["llm.activeProfile"] : DeepRead.prefs.get("llm.activeProfile")) || "");
    for (const [key, value] of Object.entries(incoming)) {
      if (!key.startsWith(PROFILE)) continue;
      const id = key.slice(PROFILE.length), old = list.get(id);
      if (value === null) { if (list.size > 1) list.delete(id); continue; } // one always stays
      if (!isObject(value)) continue;
      const next = cleanProfile(value), moved = !!old && origin(old.baseURL) !== origin(next.baseURL);
      if (moved && !Object.hasOwn(supplied, KEYS + id) && !isEmptyKeys(old)) cleared = true;
      const keep = !moved || Object.hasOwn(supplied, KEYS + id);
      list.set(id, { ...next, id, apiKey: (keep && old?.apiKey) || "", extraHeaders: (keep && old?.extraHeaders) || "", catalog: (!moved && old?.catalog) || [] });
    }
    for (const [key, value] of Object.entries(incoming)) {
      const profile = key.startsWith(KEYS) && isObject(value) && list.get(key.slice(KEYS.length));
      if (profile) list.set(profile.id, { ...profile, apiKey: String(value.apiKey ?? ""), extraHeaders: String(value.extraHeaders ?? "") });
    }

    for (const [key, value] of Object.entries(incoming)) {
      if (key === "llm.activeProfile" || !declared().has(key) || (isCopy(key) && list.size)) continue;
      if (typeof value !== typeof declared().get(key) || (typeof value === "number" && !Number.isInteger(value))) continue;
      set(key, value);
    }
    if (!list.size && before.length) {
      set("llm.profiles", "[]");
      set("llm.activeProfile", "");
    } else if (list.size && Object.keys(incoming).some((key) => key.startsWith("llm."))) {
      const profiles = [...list.values()], used = list.get(active) || profiles[0];
      if (!same(before, profiles)) set("llm.profiles", JSON.stringify(profiles));
      set("llm.activeProfile", String(used.id));
      for (const field of COPIED) {
        const value = used[field];
        set("llm." + field, field === "concurrency" ? Number(value) || 8 : field === "models" ? JSON.stringify(value || []) : field === "modelOptions" ? JSON.stringify(value || {}) : String(value ?? ""));
      }
    }
    return cleared;
  }

  // ---- Noticing changes ----------------------------------------------------
  /** Compares with what was seen last and returns the options that changed. */
  function take() {
    const live = read(), changed = [], now = Date.now();
    for (const key of new Set([...Object.keys(live), ...Object.keys(values)])) {
      const value = live[key], isProfile = key.startsWith(PROFILE) || key.startsWith(KEYS);
      if (value === undefined && !isProfile) { delete values[key]; delete times[key]; continue; }
      if (same(value ?? null, values[key] ?? null)) continue;
      const added = values[key] === undefined;
      values[key] = value ?? null;
      if (added && (same(value, declared().get(key)) || (key.startsWith(KEYS) && isEmptyKeys(value)))) continue; // new, but nobody chose it
      times[key] = Math.max(now, (times[key] || 0) + 1);
      changed.push(key);
    }
    return changed;
  }

  function touched() {
    clearTimeout(timer);
    timer = setTimeout(flush, DeepRead.Settings.QUIET);
  }
  function flush() {
    const changed = take();
    if (!changed.length) return;
    save();
    announce(changed);
  }
  function announce(keys) {
    if (DeepRead.prefs.get("sync.settings") && keys.some((key) => inCloud(key) || key === "sync.settings")) DeepRead.AutoSync?.settingsChanged();
  }

  /** Writes options that come from a file or the cloud. `at`: when they were changed there. */
  async function adopt(incoming, at, supplied = incoming) {
    await save(PREVIOUS);
    flush();
    const cleared = write(incoming, supplied), live = read();
    let count = 0;
    for (const key of new Set([...Object.keys(live), ...Object.keys(values), ...Object.keys(incoming)])) {
      const isProfile = key.startsWith(PROFILE) || key.startsWith(KEYS);
      if (live[key] === undefined && !isProfile) { delete values[key]; delete times[key]; continue; }
      const now = live[key] ?? null, moved = !same(now, values[key] ?? null);
      if (moved) count++;
      // A key that was cleared here says nothing about the key on other computers.
      if (moved || Object.hasOwn(incoming, key)) times[key] = at[key] ?? 0;
      values[key] = now;
      if (!times[key]) delete times[key];
    }
    await save();
    note = cleared ? tr("有服务换了地址，原来的密钥已清空，请重新填写。", "A service has a new address. Its old key was cleared; enter it again.") : "";
    for (const listener of listeners) try { listener(); } catch (error) { DeepRead.log("Settings listener failed", String(error)); }
    return count;
  }

  // ---- Files ---------------------------------------------------------------
  const sorted = (object) => Object.fromEntries(Object.keys(object).sort().map((key) => [key, object[key]]));
  const pathOf = (name) => PathUtils.join(Zotero.DataDirectory.dir, "deepread", name);
  const document = (settings, changedAt, extra = {}) => ({ format: FORMAT, version: VERSION, plugin: DeepRead.version, savedAt: new Date().toISOString(), ...extra,
    settings: sorted(settings), ...(changedAt ? { changedAt: sorted(changedAt) } : {}) });

  function parse(text) {
    let value = null;
    try { value = JSON.parse(text); } catch {}
    if (value?.format !== FORMAT || !isObject(value.settings)) throw new Error(tr("这不是 hand-fleet-read 的设置文件。", "This is not a hand-fleet-read settings file."));
    if (value.version > VERSION) throw new Error(tr("设置来自更新版本的插件，请先升级本机插件。", "These settings come from a newer version. Update the plugin first."));
    const changedAt = {};
    for (const key of Object.keys(value.settings)) changedAt[key] = Math.max(0, Number(value.changedAt?.[key]) || 0);
    return { ...value, changedAt };
  }

  function save(name = FILE) {
    const text = JSON.stringify(document(values, times), null, 2), path = pathOf(name);
    saving = saving.then(async () => {
      await IOUtils.makeDirectory(PathUtils.parent(path), { createAncestors: true, ignoreExisting: true });
      await IOUtils.writeUTF8(path, text, { tmpPath: path + ".tmp" });
      await IOUtils.setPermissions?.(path, 0o600).catch(() => {}); // contains keys
      if (name === FILE) savedAt = new Date();
    }).catch((error) => {
      note = tr("设置备份写入失败：", "Could not save the settings file: ") + String(error?.message || error);
      DeepRead.log(note);
    });
    return saving;
  }

  async function load() {
    const path = pathOf(FILE);
    if (!(await IOUtils.exists(path))) return null;
    try { return parse(await IOUtils.readUTF8(path)); }
    catch (error) {
      DeepRead.log("Settings file not usable, kept aside", String(error));
      await IOUtils.move(path, pathOf("settings.damaged.json")).catch(() => {});
      return null;
    }
  }

  // ---- Encryption ----------------------------------------------------------
  const ROUNDS = 200000;
  const toBase64 = (bytes) => btoa(Array.from(new Uint8Array(bytes), (byte) => String.fromCharCode(byte)).join(""));
  const fromBase64 = (text) => Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
  function password() {
    const config = DeepRead.CloudStorage.resolveConfig();
    return config.provider === "webdav" ? config.password : config.accessKeySecret;
  }
  async function cipherKey(salt, rounds) {
    const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(password()), "PBKDF2", false, ["deriveKey"]);
    return crypto.subtle.deriveKey({ name: "PBKDF2", hash: "SHA-256", salt, iterations: rounds }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  }
  async function lock(value) {
    const salt = crypto.getRandomValues(new Uint8Array(16)), iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await cipherKey(salt, ROUNDS), new TextEncoder().encode(JSON.stringify(value)));
    return { cipher: "PBKDF2-SHA256 AES-256-GCM", rounds: ROUNDS, salt: toBase64(salt), iv: toBase64(iv), data: toBase64(data) };
  }
  async function unlock(box) {
    const key = await cipherKey(fromBase64(box.salt), Math.min(Number(box.rounds) || ROUNDS, 5e6));
    return JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromBase64(box.iv) }, key, fromBase64(box.data))));
  }

  // ---- Sync ----------------------------------------------------------------
  /** The same service set up by hand on both computers becomes one profile instead of two. */
  function joinProfiles(remote) {
    const profiles = DeepRead.prefs.profiles(), known = new Set(profiles.map((p) => String(p.id)));
    let active = String(DeepRead.prefs.get("llm.activeProfile") || ""), joined = false;
    for (const [key, value] of Object.entries(remote)) {
      if (!key.startsWith(PROFILE) || !value || values[key] !== undefined) continue;
      const id = key.slice(PROFILE.length);
      const twin = !known.has(id) && profiles.find((p) => remote[PROFILE + p.id] === undefined && !isBlank(p) && p.name === value.name && p.baseURL === value.baseURL);
      if (!twin) continue;
      const old = String(twin.id);
      twin.id = id;
      if (active === old) active = id;
      for (const kind of [PROFILE, KEYS]) {
        values[kind + id] = values[kind + old];
        if (kind === PROFILE || !isEmptyKeys(values[kind + id])) times[kind + id] = 1; // the synced one goes first
        delete values[kind + old]; delete times[kind + old];
      }
      if (values["llm.activeProfile"] === old) values["llm.activeProfile"] = id;
      joined = true;
    }
    if (!joined) return;
    DeepRead.prefs.set("llm.profiles", JSON.stringify(profiles));
    DeepRead.prefs.set("llm.activeProfile", active);
  }

  /** Later change wins; at the same time the cloud does. `take` is what this computer lacks. */
  function merge(remote, wanted) {
    const settings = { ...remote.settings }, changedAt = { ...remote.changedAt }, incoming = {};
    for (const key of new Set([...Object.keys(values), ...Object.keys(remote.settings)])) {
      if (!wanted(key)) continue;
      const here = times[key] || 0, there = remote.changedAt[key] ?? -1;
      if (here > there && here > 0) { settings[key] = values[key]; changedAt[key] = here; }
      else if (there >= here && !same(remote.settings[key], values[key] ?? null) && (declared().has(key) || key.startsWith(PROFILE) || key.startsWith(KEYS))
        && !(remote.settings[key] === null && values[key] === undefined)) incoming[key] = remote.settings[key];
    }
    return { settings, changedAt, incoming };
  }
  const nothing = () => ({ settings: {}, changedAt: {} });

  /** Called by services/sync.js. Returns { pulled, pushed, note }. */
  async function sync(transport, { signal, dryRun = false } = {}) {
    if (!DeepRead.prefs.get("sync.settings")) return { pulled: 0, pushed: 0, note: "" };
    for (let attempt = 0; attempt < 4; attempt++) {
      if (dryRun) flush();
      else if (take().length) await save();
      const file = await transport.get(FILE, signal);
      const remote = file ? parse(new TextDecoder().decode(file.bytes)) : { ...nothing(), secrets: null };
      if (file && !dryRun) joinProfiles(remote.settings);
      const open = merge(remote, (key) => inCloud(key) && !SECRET.test(key));
      const withKeys = open.settings["sync.secrets"] === true;
      let box = null, keys = { ...nothing(), incoming: {} }, message = "", rewrite = false;
      if (withKeys) {
        let known = nothing(), readable = true;
        if (remote.secrets) try { known = await unlock(remote.secrets); } catch { readable = false; }
        // Ticking the option again on this computer replaces keys nobody can read any more.
        const replace = !readable && (times["sync.secrets"] || 0) > (remote.changedAt["sync.secrets"] || 0);
        if (!password()) { box = remote.secrets || null; message = tr("WebDAV 没有密码，无法加密，API Key 未同步。", "Without a WebDAV password there is nothing to encrypt with; API keys are not synced."); }
        else if (!readable && !replace) {
          box = remote.secrets;
          message = tr("云端的 API Key 是用另一个密码（AccessKey Secret 或 WebDAV 密码）加密的，这台电脑读不出，已保留未动。两台电脑填同一个即可；若密码已换，在这里取消再重新勾选「同步 API Key」。",
            "The API keys in the cloud were encrypted with another password (AccessKey secret or WebDAV password) and are left as they are. Use the same one on both computers, or untick and tick “Sync API keys” here to replace them.");
        } else {
          keys = merge(readable ? known : nothing(), (key) => SECRET.test(key) && inCloud(key));
          rewrite = !readable || !remote.secrets || !same([known.settings, known.changedAt], [keys.settings, keys.changedAt]);
          box = remote.secrets;
        }
      }
      const push = rewrite || !!box !== !!remote.secrets || !same([remote.settings, remote.changedAt], [open.settings, open.changedAt]);
      const incoming = { ...open.incoming, ...keys.incoming }, pulled = Object.keys(incoming).length;
      const pushed = !push ? 0 : Math.max(1, [...Object.entries(open.changedAt).filter(([key, at]) => at !== remote.changedAt[key]), ...(rewrite ? Object.keys(keys.settings) : [])].length);
      if (dryRun) return { pulled, pushed, note: message };
      if (push) {
        if (rewrite) box = await lock({ settings: keys.settings, changedAt: keys.changedAt });
        const bytes = new TextEncoder().encode(JSON.stringify(document(open.settings, open.changedAt, box ? { secrets: box } : {}), null, 2));
        if (!(await transport.put(FILE, bytes, { etag: file?.etag, signal }))) continue; // changed meanwhile: read again
      }
      flush();
      const at = { ...open.changedAt, ...keys.changedAt };
      for (const key of Object.keys(incoming)) if ((times[key] || 0) > at[key]) delete incoming[key]; // changed here meanwhile
      for (const [key, value] of Object.entries({ ...open.settings, ...keys.settings })) // so that the next change here is later, whatever the clock says
        if (times[key] !== at[key] && values[key] !== undefined && same(value, values[key]) && at[key]) times[key] = at[key];
      if (Object.keys(incoming).length) await adopt(incoming, at, { ...incoming, ...keys.settings });
      else await save();
      if (message) note = message;
      else if (!Object.keys(incoming).length) note = "";
      return { pulled, pushed, note: message };
    }
    throw new Error(tr("另一台设备正在同步设置，请稍后再试。", "Another device is syncing the settings. Try again shortly."));
  }

  DeepRead.Settings = {
    QUIET: 1000,
    listeners, sync,

    async start() {
      const file = await load(), live = read();
      const chosen = (all) => Object.entries(all).some(([key, value]) => value !== null && !same(value, declared().get(key)));
      if (file && !chosen(live) && chosen(file.settings)) {
        // A new Zotero profile on an existing data folder.
        values = live;
        await adopt(Object.fromEntries(Object.entries(file.settings).filter(([, value]) => value !== null)), file.changedAt);
        DeepRead.Toast?.show?.(Zotero.getMainWindow?.()?.document, tr("已从本机备份恢复 hand-fleet-read 的设置", "hand-fleet-read settings restored from the local backup"));
      } else if (file) {
        values = file.settings;
        times = file.changedAt;
        take(); // changed while the add-on was not running
      } else {
        values = live;
        // When these were chosen is unknown: earlier than any change from now on.
        for (const [key, value] of Object.entries(live)) if (!same(value, declared().get(key)) && !(key.startsWith(KEYS) && isEmptyKeys(value))) times[key] = 1;
      }
      await save();
      observers = [...declared().keys(), "llm.profiles"].map((key) => Zotero.Prefs.registerObserver("deepread." + key, touched));
    },
    async stop() {
      for (const id of observers) Zotero.Prefs.unregisterObserver(id);
      observers = [];
      clearTimeout(timer);
      if (take().length) save();
      await saving;
    },

    /** The text of a file for the user. `keys`: with API keys, tokens and the sync account. */
    exportText({ keys = false } = {}) {
      flush();
      const chosen = Object.entries(values).filter(([key, value]) => value !== null && (keys || !SECRET.test(key)));
      return JSON.stringify(document(Object.fromEntries(chosen), null, { includesKeys: keys }), null, 2);
    },

    /** Reads such a file. Nothing changes until apply() is called. What the file does not mention stays. */
    prepareImport(text) {
      const file = parse(text), incoming = Object.fromEntries(Object.entries(file.settings).filter(([, value]) => value !== null));
      flush();
      if (typeof incoming["translation.glossary"] === "string") {
        const list = (value) => { try { const rows = JSON.parse(value); return Array.isArray(rows) ? rows.filter((row) => row?.source && row?.target) : []; } catch { return []; } };
        const terms = new Map([...list(values["translation.glossary"]), ...list(incoming["translation.glossary"])].map((row) => [`${row.language || ""}\n${String(row.source).toLowerCase()}`, row]));
        incoming["translation.glossary"] = JSON.stringify([...terms.values()]);
      }
      const profiles = DeepRead.prefs.profiles().some((p) => !isBlank(p)) || Object.keys(incoming).some((key) => key.startsWith(PROFILE));
      const changes = Object.keys(incoming).filter((key) => !(profiles && isCopy(key)) && (declared().has(key) || key.startsWith(PROFILE) || key.startsWith(KEYS)) && !same(incoming[key], values[key]));
      return {
        count: changes.length, keys: Object.keys(incoming).some((key) => SECRET.test(key)),
        async apply() {
          const now = Date.now(), chosen = Object.fromEntries(changes.map((key) => [key, incoming[key]]));
          const count = await adopt(chosen, Object.fromEntries(changes.map((key) => [key, now])), incoming);
          announce(changes);
          return count;
        }
      };
    },

    get path() { return pathOf(FILE); },
    get previousPath() { return pathOf(PREVIOUS); },
    status: () => ({ savedAt, note })
  };
})();
