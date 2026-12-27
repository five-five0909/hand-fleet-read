/*
 * The cache belongs to the paper, not to an attachment, a Zotero library or the
 * current parser/model settings.
 *
 * Two separate questions are answered here, deliberately in this order:
 *   1. Which PDFs could be the same paper? (loose: PDF ID, DOI, arXiv ID, title)
 *   2. Does this saved piece really fit what is printed on this page? (strict)
 * A wrong answer to 1 is harmless, because nothing is reused without passing 2.
 *
 * License: AGPL-3.0-or-later
 */
/* global DeepRead, Zotero, crypto, TextEncoder */
(function () {
  const store = () => DeepRead.Store;
  const letters = (text) => DeepRead.ParallelInline.geometryText(text);
  const enabled = () => DeepRead.prefs?.get?.("cache.shareByFingerprint") !== false;

  // ---- 1. Identity -------------------------------------------------------
  function cleanDOI(text) {
    const match = /\b(10\.\d{4,9}\/[^\s"<>{}|\\^`\[\]]+)/iu.exec(String(text || ""));
    return match ? match[1].replace(/[.,;:)\]]+$/u, "").toLowerCase() : "";
  }
  function arxivID(text) {
    const match = /arxiv(?:\.org\/(?:abs|pdf|html)\/|\s*:\s*|\.)((?:\d{4}\.\d{4,5})|(?:[a-z-]+(?:\.[a-z]{2})?\/\d{7}))/iu.exec(String(text || ""));
    return match ? match[1].toLowerCase() : "";
  }
  function titleKey(title) {
    const key = letters(title);
    return key.length >= 20 ? key.slice(0, 200) : "";
  }
  const primaryOf = (fingerprint) => store()._primaryFingerprint(fingerprint);

  /** Every name this PDF's paper is known by, strongest first. */
  function aliasesFor({ fingerprint, item, firstPage = "" }) {
    const field = (name) => { try { return String(item?.getField?.(name) || "").trim(); } catch { return ""; } };
    const isPaper = !!item && !item.isAttachment?.();
    const title = isPaper ? field("title") : "";
    const extra = isPaper ? field("extra") : "";
    let doi = isPaper ? cleanDOI(field("DOI")) || cleanDOI(/^\s*doi\s*:\s*(\S+)/imu.exec(extra)?.[1]) || cleanDOI(field("url")) : "";
    let arxiv = isPaper ? arxivID(doi) || arxivID(field("url")) || arxivID(field("archiveID")) || arxivID(extra) : "";
    // Only an entry without identifiers is identified by its own first page:
    // a printed DOI there can also belong to a cited work.
    if (!doi && !arxiv && !title) {
      arxiv = arxivID(firstPage);
      if (!arxiv) doi = cleanDOI(firstPage);
    }
    const aliases = [];
    if (doi && !arxivID(doi)) aliases.push("doi:" + doi);
    if (arxiv) aliases.push("arxiv:" + arxiv);
    if (titleKey(title)) aliases.push("title:" + titleKey(title));
    const primary = primaryOf(fingerprint);
    if (primary) aliases.push("pdf:" + primary);
    return { aliases, title };
  }

  async function idFor(alias) {
    const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(alias)));
    return Array.from(bytes.slice(0, 12), (b) => b.toString(16).padStart(2, "0")).join("");
  }

  /**
   * Papers cut out of one proceedings PDF keep the same PDF ID. Different
   * identifiers together with different titles are different papers.
   */
  function conflicting(a, b) {
    const values = (list, type) => list.filter((alias) => alias.startsWith(type));
    const shared = (type) => values(a, type).some((alias) => b.includes(alias));
    if (shared("title:") || shared("doi:") || shared("arxiv:")) return false;
    return ["doi:", "arxiv:"].some((type) => values(a, type).length && values(b, type).length);
  }
  const samePaper = (a, b) => a.some((alias) => b.includes(alias)) && !conflicting(a, b);

  async function idsOf(aliases) {
    if (!aliases.length) return [];
    const rows = await store().db.queryAsync(
      `SELECT DISTINCT paper_id FROM paper_alias WHERE alias IN (${aliases.map(() => "?").join(",")}) ORDER BY paper_id`, aliases);
    const ids = [];
    for (const row of rows || []) {
      const id = String(row.paper_id);
      if (!conflicting(aliases, await aliasesOf(id))) ids.push(id);
    }
    return ids;
  }

  /** Records that all these names mean one paper and returns its id. */
  async function link(aliases, { title = "", preferred = "" } = {}) {
    const { db } = store();
    if (!db || !aliases.length) return "";
    const fresh = await idFor(aliases[0]);
    let id = "";
    await db.executeTransaction(async () => {
      const known = await idsOf(aliases);
      id = preferred || known[0] || fresh;
      for (const other of known) if (other !== id) await rename(other, id);
      // Everything still owned by another paper at this point belongs to a conflicting one.
      for (const alias of aliases)
        await db.queryAsync("INSERT OR IGNORE INTO paper_alias (alias, paper_id) VALUES (?, ?)", [alias, id]);
      await db.queryAsync("INSERT OR IGNORE INTO paper_info (paper_id, title) VALUES (?, '')", [id]);
      if (title) await db.queryAsync("UPDATE paper_info SET title=? WHERE paper_id=?", [title, id]);
    });
    return id;
  }

  async function rename(from, to) {
    const { db } = store();
    const old = await info(from);
    await db.queryAsync("UPDATE paper_alias SET paper_id=? WHERE paper_id=?", [to, from]);
    await db.queryAsync("INSERT OR IGNORE INTO paper_info (paper_id, title) VALUES (?, ?)", [to, old.title]);
    await db.queryAsync("DELETE FROM paper_info WHERE paper_id=?", [from]);
    await db.queryAsync("UPDATE OR IGNORE comparison_cache SET attachment_key=? WHERE attachment_key=?", [cloudKey(to), cloudKey(from)]);
  }

  async function info(id) {
    const rows = await store().db.queryAsync("SELECT title, state FROM paper_info WHERE paper_id=?", [id]);
    let state = {};
    try { state = JSON.parse(rows?.[0]?.state || "{}") || {}; } catch {}
    return { title: String(rows?.[0]?.title || ""), state };
  }
  async function setState(id, state) {
    await store().db.queryAsync("UPDATE paper_info SET state=? WHERE paper_id=?", [JSON.stringify(state), id]);
  }
  async function aliasesOf(id) {
    const rows = await store().db.queryAsync("SELECT alias FROM paper_alias WHERE paper_id=? ORDER BY alias", [id]);
    return (rows || []).map((row) => String(row.alias));
  }
  /** Rows fetched from the cloud for a paper that has no local attachment (yet). */
  const cloudKey = (id) => "paper:" + id;

  /** SQL for all rows of the PDFs with these IDs. "0" is the character after "/". */
  function whereCopies(primaries) {
    return {
      clause: "(" + primaries.map(() => "(fingerprint >= ? AND fingerprint < ?)").join(" OR ") + ")",
      params: primaries.flatMap((primary) => [primary, primary + "0"])
    };
  }
  async function copiesOf(id, fingerprint = "") {
    const own = primaryOf(fingerprint);
    const list = (id ? await aliasesOf(id) : []).filter((alias) => alias.startsWith("pdf:")).map((alias) => alias.slice(4));
    if (own && !list.includes(own)) list.unshift(own);
    return list;
  }

  const firstPageText = (chars) => (chars || []).map((c) => (c.u ?? c.c ?? "") + (c.spaceAfter || c.lineBreakAfter ? " " : "")).join("").slice(0, 6000);

  /** `session`: a reader session, or only { key } or { key, item }. */
  async function parentOf(session) {
    try {
      const [, library, key] = /^(\d+)_(.+)$/u.exec(session.key || "") || [];
      const item = session.item || (library && await Zotero.Items.getByLibraryAndKeyAsync(Number(library), key));
      return item?.parentItemID ? session.parentItem || await Zotero.Items.getAsync(item.parentItemID) : null;
    } catch { return null; }
  }
  async function firstPageOf(session) {
    try { return firstPageText((await session.pdfAdapter().pdfDocument.getPageData({ pageIndex: 0 })).chars); } catch { return ""; }
  }

  /** The papers a PDF belongs to, without recording anything; also before it was ever linked. */
  async function known(session, fingerprint) {
    const item = await parentOf(session);
    const ids = await idsOf(aliasesFor({ fingerprint, item }).aliases);
    return ids.length || item ? ids : idsOf(aliasesFor({ fingerprint, firstPage: await firstPageOf(session) }).aliases);
  }

  /** Links an open PDF to its paper. */
  async function identify(session, fingerprint) {
    const { item } = session;
    const parent = await parentOf(session);
    const { aliases, title } = aliasesFor({ fingerprint, item: parent, firstPage: parent ? "" : await firstPageOf(session) });
    return link(aliases, { title: title || (await titleOf(aliases)) || String(item?.attachmentFilename || "").replace(/\.pdf$/iu, "") });
  }
  async function titleOf(aliases) {
    const [id] = await idsOf(aliases);
    return id ? (await info(id)).title : "";
  }

  /** Links cached PDFs that were translated before papers were tracked. */
  async function identifyAll() {
    const rows = await store().db.queryAsync(
      "SELECT attachment_key, MAX(fingerprint) AS fingerprint FROM comparison_cache WHERE fingerprint<>'' GROUP BY attachment_key");
    for (const row of rows || []) {
      const key = /^(\d+)_([A-Z0-9]+)$/iu.exec(String(row.attachment_key));
      if (!key) continue;
      let parent = null, item = null;
      try {
        item = await Zotero.Items.getByLibraryAndKeyAsync(Number(key[1]), key[2]);
        if (item?.parentItemID) parent = await Zotero.Items.getAsync(item.parentItemID);
      } catch {}
      const { aliases, title } = aliasesFor({ fingerprint: String(row.fingerprint), item: parent });
      if (!aliases.length) continue;
      const kept = title || (await titleOf(aliases)) || String(item?.attachmentFilename || "").replace(/\.pdf$/iu, "");
      await link(aliases, { title: kept });
    }
  }

  // ---- 2a. Translations --------------------------------------------------
  /** Which of two saved versions of one passage to keep. Same answer on every device. */
  function prefer(a, b) {
    if (!a || !b) return a || b;
    if (!!a.manual !== !!b.manual) {
      const [manual, other] = a.manual ? [a, b] : [b, a];
      return other.undone && (other.at || 0) > (manual.at || 0) ? other : manual;
    }
    // Taken back to the text of an older version: any text of this version is better.
    const gone = (row) => !!(row.undone && row.lost);
    if (gone(a) !== gone(b)) return gone(a) ? b : a;
    // A passage still to be checked gives way to one that passed, also when it is the newer one.
    // Of two corrections the later one counts, whatever is noted on it.
    if (!a.manual && !!a.review !== !!b.review) return a.review ? b : a;
    if ((a.at || 0) !== (b.at || 0)) return (a.at || 0) > (b.at || 0) ? a : b;
    // Which model wrote it says nothing about which one is right.
    const [x, y] = [content(a), content(b)];
    return (x === y ? String(a.by || "") >= String(b.by || "") : x > y) ? a : b;
  }
  /** A saved passage without the note who wrote it, for comparing. */
  const content = ({ by, ...row }) => JSON.stringify(row);

  const rowsOf = (payload) => (Array.isArray(payload) ? payload : Array.isArray(payload?.translations) ? payload.translations : []);

  /**
   * Every saved translation of the paper, whichever PDF copy or parser it was made from. Of the other
   * editions only what the user corrected by hand, which holds in all of them (`otherEdition`).
   */
  async function translations(id, fingerprint, language, suffix = "") {
    const copies = enabled() ? await copiesOf(id, fingerprint) : [primaryOf(fingerprint)].filter(Boolean);
    if (!copies.length) return [];
    const { clause, params } = whereCopies(copies);
    const separate = DeepRead.prefs?.get?.("cache.separateModels") === true;
    const rows = await store().db.queryAsync(
      `SELECT slot, fingerprint, payload, updated_at FROM comparison_cache WHERE ${clause} AND slot >= ? AND slot < ?` +
        (separate ? " AND (slot LIKE ? OR instr(payload, ?) > 0 OR instr(payload, ?) > 0)" : ""),
      [...params, "page:", "page;", ...(separate ? ["page:%:" + language + suffix, '"manual":true', '"undone":'] : [])]);
    const own = primaryOf(fingerprint), entries = [], pages = [];
    for (const row of rows || []) {
      const match = /^page:(\d+):(.+)$/u.exec(String(row.slot));
      const ending = match?.[2], mine = ending === language + suffix;
      if (!mine && ending !== language && !ending?.startsWith(language + ":profile:")) continue;
      const payload = store()._parseJSON(row.payload, row.slot);
      const saved = Number(row.updated_at) * 1000 || 0;
      pages.push({ index: Number(match[1]), copy: primaryOf(String(row.fingerprint)), undone: store()._undoneAt(payload) });
      for (const entry of rowsOf(payload)) {
        if (typeof entry?.text !== "string" || typeof entry.contract !== "string" || (separate && !mine && !entry.manual)) continue;
        entries.push({ entry, at: entry.at || saved, page: Number(match[1]), copy: primaryOf(String(row.fingerprint)), sameCopy: primaryOf(String(row.fingerprint)) === own, ...(!mine ? { otherEdition: true } : {}) });
      }
    }
    // A correction taken back in one edition is not offered to the others any more.
    const undone = undoneIn(pages);
    return entries.filter(({ entry, at, page, copy }) => !(entry.manual && at < undone(entry.identity, page, copy)));
  }

  /** When a correction of this passage was taken back, also if its frame has moved since: parsed again, or another copy. */
  function undoneIn(pages) {
    const split = (identity) => { try { const [source, , rect, marker] = JSON.parse(identity); return { source, rect, key: JSON.stringify([source, marker || ""]) }; } catch { return { source: "", key: identity }; } };
    const places = new Map();
    for (const { index, copy, undone } of pages) for (const [identity, at] of undone) {
      const place = split(identity);
      places.set(place.key, [...(places.get(place.key) || []), { ...place, identity, index, copy, at }]);
    }
    const near = (a, b) => Array.isArray(a) && Array.isArray(b) && a.every((x, i) => Math.abs(x - b[i]) <= 6);
    return (identity, index, copy) => {
      if (!places.size) return 0;
      // The same words on another page of this PDF are another passage. A short label can also stand twice on one page.
      const here = split(identity), same = (places.get(here.key) || []).filter((place) => (place.copy !== copy || place.index === index) &&
        (place.identity === identity || String(here.source).length >= 24 || near(place.rect, here.rect)));
      return Math.max(0, ...same.map((place) => place.at));
    };
  }

  // ---- 2b. Page layouts --------------------------------------------------
  /** Parsed layouts of the paper: this PDF first, then other copies. */
  async function layouts(id, key, fingerprint, provider) {
    const own = primaryOf(fingerprint);
    const copies = enabled() ? await copiesOf(id, fingerprint) : [own].filter(Boolean);
    if (!copies.length) return [];
    const { clause, params } = whereCopies(copies);
    const rows = await store().db.queryAsync(
      `SELECT attachment_key, slot, fingerprint, payload, updated_at FROM comparison_cache WHERE ${clause} AND ((slot >= ? AND slot < ?) OR (slot >= ? AND slot < ?))`,
      [...params, "parse:", "parse;", "range-parse:", "range-parse;"]);
    const sources = new Map();
    for (const row of rows || []) {
      const slot = String(row.slot), stored = String(row.fingerprint);
      const match = /^(?:parse:(.+)|range-parse:(.+):(\d+))$/u.exec(slot);
      const payload = match && store()._parseJSON(row.payload, slot);
      if (!payload || payload.fallback || !Array.isArray(payload.items)) continue;
      const name = match[1] || match[2];
      if (name.startsWith("paddleocr:") && DeepRead.PaddleOCR) payload.items = DeepRead.PaddleOCR.reread(payload.items);
      const sourceKey = [row.attachment_key, stored, name].join("\0");
      let source = sources.get(sourceKey);
      if (!source) sources.set(sourceKey, source = {
        provider: name, pages: new Map(), rest: new Map(), updated: 0,
        // The same file, or this very attachment after annotations changed its second ID.
        sameFile: stored === fingerprint || (row.attachment_key === key && primaryOf(stored) === own),
        samePrimary: primaryOf(stored) === own
      });
      source.updated = Math.max(source.updated, Number(row.updated_at) || 0);
      // As for the items below, what the whole parse says counts.
      for (const item of payload.rest || []) if (match[3] === undefined || !source.full?.has(item.page_idx)) {
        const own = source.rest.get(item.page_idx);
        if (own?.slot === slot) own.items.push(item);
        else if (!own || match[3] === undefined) source.rest.set(item.page_idx, { slot, items: [item] });
      }
      if (match[3] !== undefined) source.pages.set(Number(match[3]), payload.items);
      else for (const item of payload.items) {
        if (!Number.isInteger(item?.page_idx)) continue;
        if (!source.full) source.full = new Map();
        if (!source.full.has(item.page_idx)) source.full.set(item.page_idx, []);
        source.full.get(item.page_idx).push(item);
      }
    }
    const list = [...sources.values()];
    for (const source of list) {
      if (source.full) source.pages = new Map([...source.pages, ...source.full]);
      source.document = [...source.pages.entries()].sort((a, b) => a[0] - b[0]).flatMap(([, items]) => items);
      source.last = Math.max(-1, ...source.pages.keys());
    }
    const rank = (s) => (s.provider === provider ? 0 : 2) + (s.sameFile ? 0 : 1);
    return list.sort((a, b) => rank(a) - rank(b) || b.updated - a.updated);
  }

  const slices = (text, size = 14, count = 8) => {
    if (text.length <= size) return [text];
    const step = Math.max(1, Math.floor((text.length - size) / (count - 1)));
    return Array.from({ length: count }, (_, i) => text.substr(Math.min(i * step, text.length - size), size));
  };
  const share = (text, region) => {
    const parts = slices(text);
    return parts.filter((part) => region.includes(part)).length / parts.length;
  };

  /**
   * Does this parsed layout describe this printed page? Each parsed paragraph
   * must be found inside its own box, and the boxes must account for the page.
   * true / false, or null when the page has no text layer to check against.
   */
  function layoutFits(items, page) {
    const chars = (page.chars || []).filter((c) => c.rect && /[\p{L}\p{N}]/u.test(c.u ?? c.c ?? ""));
    if (chars.length < 80) return null;
    const boxes = items.map((item) => ({ item, box: DeepRead.ParallelPage.fromPermille(item.bbox, page.view) })).filter((b) => b.box);
    const inside = (c, box, pad) => {
      const x = (c.rect[0] + c.rect[2]) / 2, y = (c.rect[1] + c.rect[3]) / 2;
      return x >= box[0] - pad && x <= box[2] + pad && y >= box[1] - pad && y <= box[3] + pad;
    };
    let checked = 0, good = 0;
    for (const { item, box } of boxes) {
      const text = typeof item.text === "string" && !["equation", "formula", "interline_equation"].includes(item.type) ? letters(item.text) : "";
      if (text.length < 30) continue;
      const region = letters(chars.filter((c) => inside(c, box, 4)).map((c) => c.u ?? c.c).join(""));
      checked += text.length;
      if (share(text, region) >= 0.5) good += text.length;
    }
    if (checked < 60 || good < checked * 0.8) return false;
    const covered = chars.filter((c) => boxes.some(({ box }) => inside(c, box, 4))).length;
    return covered >= chars.length * 0.75;
  }

  /** Finds the saved layout for one printed page, following inserted or removed pages. */
  function layoutFor(sources, page, { count, wanted = "", only = "" }) {
    let printed = null;
    const candidates = sources.filter((s) => (!only || s.provider === only) && (!wanted || s.provider === wanted));
    for (const source of candidates) {
      const pick = (index) => {
        const shift = page.index - index;
        const move = (items) => items.map((item) => ({
          ...item, page_idx: item.page_idx + shift,
          ...(item.physicalParts ? { physicalParts: item.physicalParts.map((part) => ({ ...part, page_idx: part.page_idx + shift })) } : {})
        }));
        source.moved ??= new Map();
        if (!source.moved.has(shift)) source.moved.set(shift, shift ? move(source.document) : source.document);
        return { items: DeepRead.ParallelVisual.pageItems(source.moved.get(shift), page.index), document: source.moved.get(shift),
          rest: (source.rest.get(index)?.items || []).map((item) => ({ ...item, page_idx: page.index })),
          provider: source.provider, fallback: false, reused: !source.sameFile };
      };
      if (source.sameFile) {
        if (source.pages.has(page.index)) return pick(page.index);
        continue;
      }
      const guess = page.index - (source.shift || 0);
      const order = [...new Set([guess, page.index, ...source.pages.keys()])].filter((i) => source.pages.has(i));
      for (const index of order) {
        // A paragraph continued on the next page keeps one box per page.
        const items = DeepRead.ParallelVisual.pageItems(source.document, index);
        if (index !== guess && index !== page.index) {
          // Cheap test before the exact one: the longest paragraph is printed here.
          printed ??= letters((page.chars || []).map((c) => c.u ?? c.c ?? "").join(""));
          const longest = items.reduce((best, item) => (typeof item.text === "string" && item.text.length > best.length ? item.text : best), "");
          if (longest.length < 60 || share(letters(longest), printed) < 0.5) continue;
        }
        const fits = layoutFits(items, page);
        // A scan has nothing to compare. Accept it only for the same PDF ID and a plausible page count.
        if (fits || (fits === null && index === page.index && source.samePrimary && source.last < count && source.last >= count * 0.6)) {
          source.shift = page.index - index;
          return pick(index);
        }
      }
    }
    return null;
  }

  DeepRead.Papers = {
    enabled, samePaper, aliasesFor, cleanDOI, arxivID, titleKey, idFor, idsOf, link, info, setState, aliasesOf, copiesOf, cloudKey, whereCopies,
    identify, identifyAll, known, prefer, content, rowsOf, translations, layouts, layoutFits, layoutFor, primaryOf
  };
})();
