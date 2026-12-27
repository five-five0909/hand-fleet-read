// Parsing pages again: what is in the database afterwards, and what the pages show.
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { DBConnection } from './zoteroDB.mjs';
const addon = new URL('../addon/content/', import.meta.url);
const nothing = new Proxy(function () {}, { get: (t, k) => (k === Symbol.toPrimitive ? () => '' : k === 'then' ? undefined : nothing), apply: () => nothing, construct: () => nothing, set: () => true });
const FP = 'aaaaaaaa11112222/one', KEY = '1_A', view = [0, 0, 600, 800];
const json = (value) => JSON.parse(JSON.stringify(value));
const print = (...lines) => lines.flatMap(([text, x, y, end = false]) => [...text].map((u, i) => ({ u, rect: [x + i * 4, y, x + i * 4 + 4, y + 9], fontName: 'Times', fontSize: 9, baseline: y + 1,
  lineBreakAfter: i === text.length - 1, paragraphBreakAfter: i === text.length - 1 && end })));
const frame = (x0, y0, x1, y1) => [x0 / 0.6, (800 - y1) / 0.8, x1 / 0.6, (800 - y0) / 0.8];
const texts = ['Alpha speaks of a learning system that matters to everyone who relies on it.', 'Beta explains why a careful evaluation of the method is worth the effort.', 'Gamma is the third page and tells how the data were collected by hand.'];
const item = (i, text = texts[i], more) => ({ id: 'o' + i, type: 'text', page_idx: i, bbox: frame(28, 598, 34 + 4 * 80, 611), text, ...more });

async function setup({ provider = 'paddleocr', store = async () => {}, chars = texts.map((t) => print([t, 30, 600, true])), suffix = '', bases = [], library = null } = {}) {
  const db = DBConnection(), cfg = { provider, paddleModel: 'PaddleOCR-VL-1.8', paddleToken: 'x', mineruToken: 'x' };
  const prefs = { language: () => 'zh', get: () => undefined, set() {}, parserConfig: () => cfg };
  const scope = vm.createContext({ DeepRead: { bilingual: (zh) => zh, log() {}, prefs, util: { formatError: (e) => e.message } }, console, URL, TextEncoder, TextDecoder, setTimeout, clearTimeout, AbortController, crypto,
    Services: nothing, Components: nothing, ChromeUtils: nothing, IOUtils: { write: async () => {}, remove: async () => {} }, PathUtils: { join: (...a) => a.join('/'), tempDir: '/x' },
    Zotero: { DBConnection: function () { return db; }, addShutdownListener() {} } });
  const load = (file) => vm.runInContext(readFileSync(new URL(file, addon), 'utf8'), scope, { filename: file });
  load('lib/retainpdf/rendering/rects.js');
  const modules = /MODULES = \[([\s\S]*?)\];/.exec(readFileSync(new URL('scripts/index.js', addon), 'utf8'))[1].match(/"[^"]+"/g).map((s) => s.slice(1, -1));
  for (const file of modules) if (/paperCache|typography|translationLayout|editions|parallel|paperStyles|continuations|textLayerParser|rangeParser|pageRange|overlay|pageLayout|paddleOCR|nativeParallel|services\/store/.test(file) && !/PDF|Export/.test(file)) load('scripts/' + file);
  const D = scope.DeepRead, own = (value) => (value === undefined ? undefined : vm.runInContext('(' + JSON.stringify(value) + ')', scope));
  D.prefs = prefs;
  D.ParallelTypeset ||= {};
  D.ParallelTypeset.engine = () => scope.RetainPdfRendering;
  D.Parser = { isConfigured: () => true };
  D.ParallelPDF = { sourceSlices: async () => async () => new Uint8Array(1) };
  await D.Store.init();
  D.Store.resultRoot = () => '/x';
  const layout = D.RangeParser.layoutKey(), put = (slot, data) => D.Store.saveComparisonData(KEY, FP, slot, own(data)), read = (slot) => D.Store.comparisonData(KEY, FP, slot);
  await store(put, layout);
  const pages = new Map(), whole = await read('parse:' + layout);
  const reader = Object.assign(Object.create(D.ParallelReader.prototype), {
    session: { key: KEY, continuationFor: () => null, userState: {}, item: { getFilePathAsync: async () => '/p.pdf' },
      pdfAdapter: () => ({ pdfDocument: { numPages: 3, getPage() {}, getPageData: async ({ pageIndex }) => ({ chars: chars[pageIndex] }) } }) },
    count: 3, root: {}, fingerprint: FP, cacheSuffix: suffix, cacheBases: bases, kept: new Map(), native: { ready: true, pages, schedule() {} }, bookButton: {}, status: { dataset: {}, textContent: '' },
    parsed: whole ? own({ provider: layout, items: whole.items, rest: whole.rest, fallback: false, fingerprint: FP }) : null,
    setAuto() {}, refreshExport() {}, updateStatus() {}, paint() {}, paintSurface() {}, keepAdopted() {}, addPassages() {}, settingsChanged: () => false,
    async loadPaper() { return (this.paper = { library, suffix, layouts: await D.Papers.layouts('', KEY, FP, layout) }); }
  });
  Object.defineProperty(reader, 'translationScope', { value: {} });
  const open = async () => {
    reader.scopedParse = null;
    pages.clear();
    await reader.loadPaper();
    const partials = await reader.partialLayouts({ fingerprint: FP });
    for (let i = 0; i < 3; i++) {
      const page = Object.assign(own({ index: i, view, chars: chars[i], language: 'zh', transform: [1, 0, 0, -1, 0, 800], rasterLabels: [] }), { fingerprint: FP, ...(await reader.savedPage(FP, i, 'zh')) });
      page.styleProfile = D.PaperStyles.make(9, null, 'zh', 'academic', 1);
      await reader.reuseLayouts([page], partials);
      page.partial = partials.get(i);
      reader.prepareUnits(page);
      pages.set(i, { page });
    }
    reader.page = pages.get(0).page;
  };
  await open();
  let calls = 0;
  const answers = (fn) => { calls = 0; D.Parser.parsePDF = async () => fn(calls++); };
  const saved = async () => [...(await D.RangeParser.load(KEY, FP, layout))].map(([, page]) => page.items.map((i) => i.text).join('|'));
  return { D, own, put, read, reader, layout, open, answers, saved };
}
const perPage = (put, layout) => Promise.all([0, 1, 2].map((i) => put(`range-parse:${layout}:${i}`, { items: [item(i, 'OLD ' + texts[i])], fallback: false })));
const inOne = (put, layout) => put('parse:' + layout, { version: 3, items: [0, 1, 2].map((i) => item(i)), fallback: false });
const labelled = (i, text) => ({ contentList: [item(i, text, { id: 0, label: 'text' })] });

// ---- All pages or none -------------------------------------------------------
for (const [name, provider, answer] of [
  ['the second upload fails', 'paddleocr', (n) => { if (n) throw new Error('HTTP 503'); return labelled(0, 'NEW page one'); }],
  ['stopped during the second upload', 'paddleocr', (n, x) => { if (n) x.reader.book.abort(); return labelled(0, 'NEW page one'); }],
  ['the service gives back the text layer only', 'mineru', () => ({ contentList: [item(0, 'text layer')], fallback: true })],
  ['nothing comes back for a page', 'paddleocr', () => { throw new Error('PaddleOCR: failed'); }]
]) {
  const x = await setup({ provider, store: perPage }), before = await x.saved();
  assert.equal(before.length, 3);
  x.answers((n) => answer(n, x));
  assert.equal(await x.reader.reparse([0, 2]), false, name);
  assert.deepEqual(await x.saved(), before, name + ': the saved layout is as it was');
  assert.match(x.reader.status.textContent, /仍使用原来的版面/u);
}
{
  const x = await setup({ store: perPage });
  x.answers((n) => labelled(0, 'NEW page ' + n));
  assert.equal(await x.reader.reparse([0, 2]), true);
  assert.deepEqual(await x.saved(), ['NEW page 0', 'OLD ' + texts[1], 'NEW page 1']);
}
{
  // Stopped while the result is being written: it is there, so it is shown and said.
  const x = await setup({ store: inOne }), save = x.D.Store.saveComparisonData;
  x.answers(() => labelled(0, 'NEW page one with enough words to be a passage of its own.'));
  x.D.Store.saveComparisonData = async function (key, fp, slot, data) { const done = await save.call(this, key, fp, slot, data); if (slot.startsWith('parse:')) x.reader.book?.abort(); return done; };
  assert.equal(await x.reader.reparse([0]), true);
  assert.match(x.reader.status.textContent, /已重新解析 1 页/u);
  assert.ok(x.reader.page.units.some((u) => u.source.startsWith('NEW page')) || (await x.read('parse:' + x.layout)).items[0].text.startsWith('NEW page'));
}
{
  // Only the older edition has text here, laid out by the built-in parser.
  const x = await setup({ suffix: ':profile:new', bases: [':profile:old'], store: async (put, layout) => {
    await inOne(put, layout);
    await put('page:0:zh:profile:old', { layout: 'builtin', translations: [{ identity: JSON.stringify([texts[0], null, [30, 600, 334, 609], '']), contract: JSON.stringify([texts[0], []]), text: '旧版本的译文。', at: 3 }] });
  } });
  assert.equal(x.reader.page.saved.layout, 'builtin');
  x.answers(() => labelled(0, texts[0]));
  assert.equal(await x.reader.reparse([0]), true);
  assert.equal(x.reader.page.saved.layout, x.layout, 'the page is laid out by the new parse');
  assert.equal((await x.read('page:0:zh:profile:old')).layout, 'builtin', 'the older edition is left alone');
  assert.deepEqual(json(x.reader.page.units.map((u) => u.translation || u.earlier?.translation)), ['旧版本的译文。']);
}

// ---- A passage that reads the same is not due, also on a page that was translated anew ----
for (const resetAt of [0, 1000]) {
  const x = await setup({ store: inOne }), [unit] = x.reader.page.units;
  unit.translation = '一段完整的旧译文，说明学习系统对每个依赖它的人都很重要。';
  const rows = json(x.D.ParallelPage.records([unit])).map((row) => JSON.parse(JSON.stringify(row).replaceAll('relies on it.', 'relies on it:')));
  await x.put('page:0:zh', resetAt ? { generation: 'g', resetAt, layout: x.layout, translations: rows } : rows);
  await x.open();
  x.answers(() => labelled(0, texts[0].replace(/\.$/u, ':')));
  assert.equal(await x.reader.reparse([0]), true);
  assert.ok(!/新的或有变化/u.test(x.reader.status.textContent), `nothing to translate again, resetAt ${resetAt}`);
}

// ---- Translated in one piece: never cut, wherever the translation comes from ----
{
  const a = ['The mapping adds the input and lets σ denote the unit which', 'parts of the signal are kept when several clients take part and'], b = ['is applied after the sum while the biases are left out here so that', 'every reader can follow the short derivation given in this place.'];
  const text = [...a, ...b].join(' ').replace('σ', '$ \\sigma $'), chars = [print([a[0], 30, 72], [a[1], 30, 60, true], [b[0], 320, 740], [b[1], 320, 728, true]), print([texts[1], 30, 600, true]), print([texts[2], 30, 600, true])];
  const store = (put, layout) => put('parse:' + layout, { version: 3, items: [{ id: 3, type: 'text', page_idx: 0, bbox: frame(28, 58, 290, 84), text }], fallback: false });
  const x = await setup({ store, chars }), split = x.D.TextLayerParser.splitContinued, long = () => x.reader.page.units.some((u) => u.source.length > 240);
  assert.equal(long(), false, 'nothing is translated yet: one part for each column');
  x.D.TextLayerParser.splitContinued = (items) => items;
  x.reader.page.comparisonLayout = null;
  x.reader.prepareUnits(x.reader.page);
  const unit = x.reader.page.units.find((u) => u.source.length > 240);
  unit.translation = unit.tokens.map((t) => t.id).join('') + '这是一段已经翻译好的中文译文，长度合适，意思完整，读者可以直接阅读它，而不需要再回头去看原文。';
  const rows = json(x.D.ParallelPage.records([unit]));
  x.D.TextLayerParser.splitContinued = split;
  const show = (more, library = null) => {
    const { reader } = x;
    Object.assign(reader.page, { saved: null, older: [], backup: null }, x.own(more));
    reader.paper = { library, suffix: '' };
    reader.prepareUnits(reader.page);
    return long();
  };
  const lib = x.D.ParallelPage.library(x.own(rows.map((entry) => ({ entry, at: 5, page: 0, sameCopy: false }))));
  assert.ok(show({ saved: rows }), 'on this page');
  assert.ok(show({}, lib), 'in another copy of the paper');
  assert.ok(show({ older: [rows] }), 'in an older edition');
  assert.ok(!show({ saved: { generation: 'g', resetAt: 9e14, translations: [] }, backup: rows }, lib), 'being translated anew: one part for each column');
  assert.ok(x.reader.page.units.every((u) => u.earlier), '… and the old text is shown until then');
  assert.ok(show({ saved: { generation: 'h', translations: rows } }), 'the backup was brought back: in one piece again on the same open page');
  assert.ok(x.reader.page.units.find((u) => u.source.length > 240).translation);
  assert.ok(!show({ saved: { translations: [{ identity: JSON.stringify([b.join(' '), null, [320, 728, 592, 749], '']), contract: JSON.stringify([b.join(' '), []]), text: '后半段。', at: 6 }] } }, lib), 'translated in two parts here: that counts more');
}
console.log('Parsing again: all pages or none, stops, older layouts, unchanged passages and passages in one piece passed');
