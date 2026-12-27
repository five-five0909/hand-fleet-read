/*
 * Editions: the versions of a paper's translation ("cache.separateModels").
 *
 * The model used for new requests and the edition on the page are two different things. Changing the
 * model, prompt or reasoning effort changes neither the page nor where missing passages are saved;
 * only "retranslate" starts another edition. Where that has nothing yet, the one before is shown.
 *
 * An edition is the ending of its slots: "" or ":profile:<hash>". What was chosen is kept with the paper
 * in the slot "edition:<language>" ({ current, at, bases: { <edition>: { to, at } } }) and is synced.
 *
 * License: AGPL-3.0-or-later
 */
/* global DeepRead, Zotero */
(function () {
  const tr = (zh, en) => DeepRead.bilingual(zh, en);
  const PROFILE = ":profile:", NAMES = "cache.editionNames";
  const separate = () => DeepRead.prefs.get("cache.separateModels") === true;
  const slotOf = (language) => "edition:" + language;
  const short = (suffix) => suffix.slice(PROFILE.length, PROFILE.length + 16);

  // ---- Which settings make an edition ---------------------------------------
  function config() {
    const { baseURL, model, temperature, jsonMode, reasoningEffort: effort = "" } = DeepRead.prefs.llmConfig();
    const preset = DeepRead.prefs.get("translation.promptPreset") || "standard";
    return { baseURL, model, temperature, jsonMode, effort, preset, prompt: DeepRead.TranslationPrompts.template(preset) };
  }
  const digest = async (parts) => PROFILE + await DeepRead.ParallelExport.digest(JSON.stringify(parts));
  const idOf = ({ baseURL, model, prompt }) => digest([baseURL, model, prompt]);
  // Up to 1.0.11 every one of these settings had a cache of its own. The format must stay as it was.
  const oldIdOf = (c) => digest([c.baseURL, c.model, c.temperature, c.jsonMode, c.prompt, ...(c.effort ? [c.effort] : [])]);
  const draft = async () => (separate() ? idOf(config()) : "");

  const unique = (list) => [...new Set(list)];
  /** The current model and prompt with every effort and the known temperatures and JSON modes. */
  function variantsOf(source, profiles) {
    const efforts = unique(["", ...DeepRead.LLM.EFFORTS, source.effort]);
    const temperatures = unique([source.temperature, ...profiles.map((p) => Number(p.temperature))].filter(Number.isFinite));
    const jsonModes = unique([source.jsonMode, ...profiles.map((p) => p.jsonMode || "json_object")]);
    return efforts.flatMap((effort) => temperatures.flatMap((temperature) => jsonModes.map((jsonMode) => ({ ...source, effort, temperature, jsonMode }))));
  }
  /** Everything the settings know: all services, their models and all prompts. */
  function* knownSettings() {
    const now = config(), profiles = DeepRead.prefs.profiles();
    const prompts = new Map();
    for (const preset of [now.preset, ...DeepRead.TranslationPrompts.PRESET_KEYS]) {
      const prompt = DeepRead.TranslationPrompts.template(preset);
      if (!prompts.has(prompt)) prompts.set(prompt, preset);
    }
    const services = [{ ...now, models: [...DeepRead.prefs.enabledModels(), ...Object.keys(DeepRead.prefs.modelOptions())], of: [] },
      ...profiles.map((p) => ({ ...now, baseURL: String(p.baseURL || "").trim().replace(/\/+$/, "").replace(/\/chat\/completions$/i, ""),
        models: [p.model, ...(Array.isArray(p.models) ? p.models : []), ...Object.keys(p.modelOptions || {})], of: [p] }))];
    for (const { models, of, ...service } of services)
      for (const model of unique(models.map((m) => String(m || "").trim()).filter(Boolean)))
        for (const [prompt, preset] of prompts) yield* variantsOf({ ...service, model, prompt, preset }, of);
  }

  // ---- Names -----------------------------------------------------------------
  const names = () => DeepRead.prefs.json(NAMES, {});
  function keepNames(found) {
    const known = names(), fresh = Object.entries(found).filter(([id]) => !known[id]);
    if (fresh.length) DeepRead.prefs.set(NAMES, JSON.stringify({ ...known, ...Object.fromEntries(fresh) }));
  }
  /** `of`: the edition the same model and prompt have now; only for editions made up to 1.0.11. */
  const nameOf = ({ model, preset, effort }, of = "") => ({ model, prompt: preset, effort, ...(of ? { of: short(of) } : {}) });
  async function remember() {
    if (!separate()) return;
    const now = config();
    if (now.model) keepNames({ [short(await idOf(now))]: nameOf(now) });
  }

  let missed = { key: "", ids: new Set() }; // looked for with these settings and not found
  /** Finds out which settings made these old editions. Their ending is only a hash, so all are tried. */
  async function recognise(suffixes, settings = null) {
    const known = names(), wanted = new Set(suffixes.filter((s) => s.startsWith(PROFILE) && !known[short(s)]));
    let key = "";
    if (!settings) {
      settings = [...knownSettings()];
      key = JSON.stringify([settings.length, ...new Set(settings.flatMap((c) => [c.baseURL, c.model, c.temperature, c.jsonMode, c.prompt]))]);
      if (missed.key !== key) missed = { key, ids: new Set() };
      for (const suffix of missed.ids) wanted.delete(suffix);
    }
    const found = {};
    for (let start = 0; wanted.size && start < settings.length; start += 100) {
      const group = settings.slice(start, start + 100), ids = await Promise.all(group.map(oldIdOf));
      for (const [i, id] of ids.entries()) if (wanted.delete(id)) found[short(id)] = nameOf(group[i], await idOf(group[i]));
    }
    if (key && missed.key === key) for (const suffix of wanted) missed.ids.add(suffix);
    keepNames(found);
    return { ...known, ...found };
  }

  // ---- What the paper has ----------------------------------------------------
  async function whereOf(session, fingerprint) {
    const { Papers } = DeepRead, own = Papers.primaryOf(fingerprint), copies = new Set(own ? [own] : []);
    if (Papers.enabled()) for (const id of await Papers.known(session, fingerprint)) for (const copy of await Papers.copiesOf(id)) copies.add(copy);
    if (copies.size) return Papers.whereCopies([...copies]);
    return fingerprint ? { clause: "(attachment_key=? AND fingerprint=?)", params: [session.key, fingerprint] } : null;
  }

  async function read(session, fingerprint, language) {
    const { db } = DeepRead.Store, where = db ? await whereOf(session, fingerprint) : null, found = new Map();
    let choice = null;
    if (where) {
      // A page that is being redone, or was never finished, has a row without passages.
      const rows = await db.queryAsync(
        `SELECT slot, updated_at FROM comparison_cache WHERE ${where.clause} AND slot >= ? AND slot < ? AND instr(payload, ?) > 0`,
        [...where.params, "page:", "page;", '"identity"']);
      for (const row of rows || []) {
        const [, page, ending] = /^page:(\d+):(.+)$/u.exec(String(row.slot)) || [];
        if (!ending?.startsWith(language)) continue;
        const suffix = ending.slice(language.length);
        if (suffix && !suffix.startsWith(PROFILE)) continue;
        if (!found.has(suffix)) found.set(suffix, { suffix, indices: new Set(), at: 0 });
        const edition = found.get(suffix);
        edition.indices.add(page);
        edition.at = Math.max(edition.at, Number(row.updated_at) * 1000 || 0);
      }
      const saved = await db.queryAsync(`SELECT payload FROM comparison_cache WHERE ${where.clause} AND slot=?`, [...where.params, slotOf(language)]);
      for (const row of saved || []) choice = DeepRead.Store.mergeEditionChoice(choice, DeepRead.Store._parseJSON(row.payload, slotOf(language)));
    }
    const editions = [...found.values()].map(({ indices, ...edition }) => ({ ...edition, pages: indices.size }))
      .sort((a, b) => b.pages - a.pages || b.at - a.at || (a.suffix < b.suffix ? -1 : 1));
    return { where, editions, choice, has: (suffix) => editions.some((e) => e.suffix === suffix) };
  }

  async function currentOf({ editions, choice, has }) {
    if (!separate()) return "";
    const current = choice?.current;
    if (typeof current === "string") {
      if (has(current)) return current;
      // Just begun. With other settings by now it was given up before the first page: back to the one before.
      const base = choice.bases?.[current]?.to;
      if (base !== undefined && has(base)) return current === await draft() ? current : base;
    }
    return editions.length ? editions[0].suffix : draft();
  }

  /**
   * Edition → the one shown where it has nothing. Recorded by "retranslate"; an edition from before that
   * was recorded falls back to the fullest other one. Never runs in a circle, whatever two devices recorded.
   */
  function basesOf({ editions, choice, has }, current, asked = current) {
    const links = new Map();
    const leads = (from, to) => { for (let at = from; at !== undefined; at = links.get(at)) if (at === to) return true; return false; };
    const recorded = Object.entries(choice?.bases || {}).sort(([a, x], [b, y]) => (y?.at || 0) - (x?.at || 0) || (a < b ? -1 : 1));
    for (const [suffix, base] of recorded) if (has(base?.to) && !leads(base.to, suffix)) links.set(suffix, base.to);
    for (const suffix of [current, ...editions.map((e) => e.suffix), asked]) {
      if (links.has(suffix)) continue;
      const other = editions.find((e) => !leads(e.suffix, suffix));
      if (other) links.set(suffix, other.suffix);
    }
    return links;
  }
  function chainOf(links, suffix) {
    const chain = [];
    for (let at = links.get(suffix); at !== undefined; at = links.get(at)) chain.push(at);
    return chain;
  }

  async function save(session, fingerprint, language, choice, current, base) {
    const at = Math.max(Date.now(), (choice?.at || 0) + 1);
    const next = DeepRead.Store.mergeEditionChoice(choice, { current, at, bases: base === undefined ? {} : { [current]: { to: base, at } } });
    await DeepRead.Store.saveComparisonData(session.key, fingerprint, slotOf(language), next);
    session.outlineView?.follow?.();
  }

  // ---- For the reader, the queue and the outline -------------------------------
  async function resolve(session, fingerprint, language) {
    return separate() ? currentOf(await read(session, fingerprint, language)) : "";
  }

  /** The edition on the page and, in order, those shown where it has nothing. */
  async function shown(session, fingerprint, language) {
    if (!separate()) return { suffix: "", bases: [] };
    const state = await read(session, fingerprint, language), suffix = await currentOf(state);
    return { suffix, bases: chainOf(basesOf(state, suffix), suffix) };
  }

  async function base(session, fingerprint, language, suffix) {
    if (!separate()) return null;
    const state = await read(session, fingerprint, language);
    return basesOf(state, await currentOf(state), suffix).get(suffix) ?? null;
  }

  /** Is it done? A page counts if the reader has nothing left to translate on it, whichever edition that comes from. */
  async function progress(session, fingerprint, language) {
    const { suffix, bases } = await shown(session, fingerprint, language);
    return DeepRead.Store.comparisonProgress(session.key, language, suffix, { bases });
  }

  async function list(session, fingerprint, language) {
    const state = await read(session, fingerprint, language), current = await currentOf(state);
    const known = state.editions.length ? await recognise(state.editions.map((e) => e.suffix)) : {};
    const out = [];
    for (const { suffix, pages, at } of state.editions) {
      const name = known[short(suffix)] || { model: await writerOf(state.where, language + suffix), prompt: "", effort: "" };
      out.push({ suffix, label: "", model: name.model, prompt: name.prompt, effort: name.effort, at, pages, current: suffix === current });
    }
    const same = (a, b) => a !== b && a.model === b.model;
    for (const edition of out) {
      // One model twice: say what differs.
      const twins = out.filter((other) => same(other, edition)), extra = [];
      if (twins.some((other) => other.prompt !== edition.prompt) && edition.prompt) extra.push(DeepRead.TranslationPrompts.presetLabel(edition.prompt));
      if (twins.some((other) => other.effort !== edition.effort) && edition.prompt) extra.push(tr("思考：", "Reasoning: ") + DeepRead.LLM.effortLabel(edition.effort));
      edition.label = labelOf(edition, extra);
    }
    return out;
  }

  function labelOf({ model, at, pages }, extra) {
    const day = new Date(at), date = tr(`${day.getMonth() + 1}月${day.getDate()}日`, day.toLocaleDateString("en", { month: "short", day: "numeric" }));
    const count = tr(`${pages} 页`, pages === 1 ? "1 page" : `${pages} pages`);
    return model ? [model, ...extra, date, count].join(" · ") : tr(`旧版本（${date}，${count}）`, `Earlier version (${date}, ${count})`);
  }

  /** The model most passages of the latest page were made with; "" before 1.0.12. */
  async function writerOf(where, ending) {
    const rows = await DeepRead.Store.db.queryAsync(
      `SELECT payload FROM comparison_cache WHERE ${where.clause} AND slot LIKE ? AND instr(payload, ?) > 0 ORDER BY updated_at DESC LIMIT 1`,
      [...where.params, "page:%:" + ending, '"by":']);
    const counts = new Map();
    for (const { by } of rows?.length ? DeepRead.Papers.rowsOf(DeepRead.Store._parseJSON(rows[0].payload)) : []) if (by) counts.set(by, (counts.get(by) || 0) + 1);
    return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] || "";
  }

  async function choose(session, fingerprint, language, suffix) {
    const { choice } = await read(session, fingerprint, language);
    await save(session, fingerprint, language, choice, suffix);
  }

  async function begin(session, fingerprint, language) {
    if (!separate()) return { suffix: "", base: null };
    const state = await read(session, fingerprint, language), current = await currentOf(state);
    const suffix = await targetOf(state);
    await remember();
    if (suffix === current) {
      if (state.has(suffix)) await save(session, fingerprint, language, state.choice, suffix);
      // Begun before and stopped before its first page: it still has its base.
      return { suffix, base: state.has(suffix) ? null : basesOf(state, current).get(suffix) ?? null };
    }
    // An edition without a page has nothing to show; what it stood on is what the user saw.
    const from = state.has(current) ? current : basesOf(state, current).get(current) ?? null;
    await save(session, fingerprint, language, state.choice, suffix, from ?? undefined);
    if (from !== null) await copyTerms(session, fingerprint, language, from, suffix);
    return { suffix, base: from };
  }

  /** The edition of the current model and prompt: one made up to 1.0.11 with any effort is as good. */
  async function targetOf({ editions, has }) {
    const wanted = await draft();
    if (has(wanted) || !editions.length) return wanted;
    const suffixes = editions.map((e) => e.suffix);
    const known = await recognise(suffixes, variantsOf(config(), DeepRead.prefs.profiles()));
    return suffixes.find((suffix) => known[short(suffix)]?.of === short(wanted)) ?? wanted;
  }

  /** The same terms in both, also when only some pages are redone. */
  async function copyTerms(session, fingerprint, language, from, to) {
    const slot = "terms:v1:" + language, { Store } = DeepRead;
    if (await Store.comparisonData(session.key, fingerprint, slot + to)) return;
    const terms = await Store.comparisonData(session.key, fingerprint, slot + from);
    if (Array.isArray(terms)) await Store.saveComparisonData(session.key, fingerprint, slot + to, terms);
  }

  DeepRead.Editions = { list, resolve, shown, choose, draft, begin, base, progress, remember, slotOf };
})();
