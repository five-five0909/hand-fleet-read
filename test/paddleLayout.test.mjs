// What the parser of PaddleOCR-VL says about a page → passages in their printed place.
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
const scope = vm.createContext({ DeepRead: { bilingual: (zh) => zh }, URL });
const load = (file) => vm.runInContext(readFileSync(new URL('../addon/content/' + file, import.meta.url), 'utf8'), scope);
load('lib/retainpdf/rendering/rects.js');
for (const name of ['services/textLayerParser', 'services/paddleOCR', 'services/typography', 'services/translationLayout', 'services/parallelSentences', 'services/continuations',
  'reader/overlay', 'services/parallelInline', 'services/parallelVisual', 'services/parallelFrames', 'services/parallelPage']) load('scripts/' + name + '.js');
const D = scope.DeepRead, OCR = D.PaddleOCR, PLAN = D.ParallelPage, LAYER = D.TextLayerParser;
D.ParallelTypeset = { engine: () => scope.RetainPdfRendering };
const json = (value) => JSON.parse(JSON.stringify(value)), view = [0, 0, 600, 800];
const page = (blocks, size = { width: 1200, height: 1600 }) => JSON.stringify({ result: { layoutParsingResults: [{ markdown: { text: '' }, prunedResult: { ...size, parsing_res_list: blocks } }] } });
const block = (block_label, block_content, block_bbox, more = {}) => ({ block_label, block_content, block_bbox, ...more });
/** Printed lines, 4 pt a letter: [text, x, y] with y from the bottom. */
const print = (...lines) => lines.flatMap(([text, x, y, end = false]) => [...text].map((u, i) => ({ u, rect: [x + i * 4, y, x + i * 4 + 4, y + 9], fontName: 'Times', fontSize: 9, baseline: y + 1,
  lineBreakAfter: i === text.length - 1, paragraphBreakAfter: i === text.length - 1 && end })));
/** The frame of lines on the page, in thousandths from the top left. */
const frame = (x0, y0, x1, y1) => [x0 / 0.6, (800 - y1) / 0.8, x1 / 0.6, (800 - y0) / 0.8];
const plan = (items, chars, more) => PLAN.plan({ items, chars, view, language: 'zh', paragraphs: [], ...more });

// ---- Reading the answer ------------------------------------------------------
{
  const answer = page([
    block('doc_title', 'A Title', [100, 100, 900, 150], { block_id: 0, block_order: 1, group_id: 0 }),
    block('number', '3', [590, 1500, 610, 1520], { block_id: 1, block_order: null, group_id: 1 }),
    block('aside_text', 'arXiv:1905.11946v5 [cs.LG] 11 Sep 2020', [20, 400, 60, 1100], { block_id: 2, group_id: 2 }),
    block('aside_text', 'A note in the margin', [20, 1200, 60, 1400], { block_id: 3, group_id: 3 }),
    block('text', 'It goes on in the next column.', [100, 1200, 580, 1400], { block_id: 4, block_order: 2, group_id: 4 }),
    block('text', '', [620, 200, 1100, 300], { block_id: 5, block_order: 3, group_id: 4 }),
    block('text', '', [620, 400, 1100, 500], { block_id: 6, group_id: 6 }),
    block('figure_title', '(a) baseline', [620, 600, 800, 620], { block_id: 7, group_id: 7 }),
    block('image', '', [620, 640, 1100, 900], { block_id: 8, group_id: 8 }),
    block('reference_content', '[1] A. Author.', [620, 1000, 1100, 1100], { block_id: 9, group_id: 9 }),
    block('vision_footnote', 'Note: means of five runs.', [620, 1200, 1100, 1220], { block_id: 10, group_id: 10 })
  ]);
  const { contentList: items, rest } = json(OCR.decode(answer, 1));
  assert.deepEqual(items.map((i) => [i.type, i.label, i.block]), [['text', 'doc_title', 0], ['aside_text', 'aside_text', 2], ['text', 'aside_text', 3], ['text', 'text', 4],
    ['text', 'figure_title', 7], ['image', 'image', 8], ['ref_text', 'reference_content', 9], ['page_footnote', 'vision_footnote', 10]]);
  assert.deepEqual([items[0].text_level, items[0].order], [1, 1]);
  assert.deepEqual([items[3].group, items[0].group], [4, undefined], 'only a paragraph in several frames keeps its group');
  assert.deepEqual(rest.map((i) => [i.label, i.text, i.group, i.part]), [['number', '3', undefined, undefined], ['text', '', 4, true]],
    'what is no passage is kept beside the parse, also the empty frame: 1.0.11 would take it for one');
  // The same blocks read again: nothing changes, and nothing has to be uploaded for it.
  const stored = items.map((item, id) => ({ id, ...item }));
  assert.deepEqual(json(OCR.reread(stored)), stored);
  const changed = stored.map((item) => (item.label === 'reference_content' ? { ...item, type: 'text' } : item));
  assert.equal(json(OCR.reread(changed))[6].type, 'ref_text', 'a saved block follows the present rules');

  // A service that sends none of the new fields, and a parse saved before they were kept.
  const bare = json(OCR.decode(page([block('text', 'Plain text.', [100, 200, 500, 300]), block('text', '', [100, 400, 500, 500]), block('table', '<table></table>', [100, 600, 500, 900])]), 1).contentList);
  assert.deepEqual(bare.map((i) => [i.type, i.group, i.part, i.block]), [['text', undefined, undefined, undefined], ['table', undefined, undefined, undefined]]);
  const old = [{ id: 0, type: 'text', page_idx: 0, bbox: [1, 2, 3, 4], text: 'Old' }, { id: 1, type: 'table', page_idx: 0, bbox: [1, 5, 3, 9], table_body: '<table>' }];
  assert.deepEqual(json(OCR.reread(old)), old);
}

// ---- A paragraph that turns into the next column ------------------------------
const first = 'The mapping adds the input and lets σ denote the unit that', second = 'is applied after the sum and the biases are left out here.';
{
  const chars = print([first, 30, 60, true], [second, 320, 740, true]);
  const text = 'The mapping adds the input and lets  $ \\sigma $ denote the unit that is applied after the sum and the biases are left out here.';
  const head = { id: 3, type: 'text', label: 'text', page_idx: 0, bbox: frame(28, 58, 290, 72), text, group: 3 };
  const tail = { id: 4, type: 'text', label: 'text', page_idx: 0, bbox: frame(318, 738, 580, 752), text: '', group: 3, part: true };
  const pg = { index: 0, view, chars }, split = (items, known) => json(LAYER.splitContinued(items.filter((i) => !i.part), pg, known, items.filter((i) => i.part)));
  const named = split([head, tail]);
  assert.deepEqual(named.map((i) => i.text), ['The mapping adds the input and lets  $ \\sigma $ denote the unit that', second]);
  assert.ok(Math.abs(named[1].bbox[0] - tail.bbox[0]) < 0.01 && named[1].id !== named[0].id);
  // Older results do not name the second frame. The printed text tells where it is.
  const found = split([{ ...head, group: undefined }]);
  assert.deepEqual(found.map((i) => i.text), named.map((i) => i.text));
  assert.ok(found[1].bbox[0] > 500);
  assert.deepEqual(split([head, tail], [text]).map((i) => i.text), [text], 'translated in one piece before: it stays so');
  assert.deepEqual(split([{ ...head, text: first }]).map((i) => i.text), [first], 'nothing is missing in its frame');

  const units = plan(LAYER.splitContinued([head], pg, [], [tail]), chars);
  assert.deepEqual(json(units.map((u) => [u.placed, u.rect[0] > 300])), [[true, false], [true, true]]);

  // A scan has no printed letters: the areas of the frames decide, at a word, never inside a formula.
  const scan = json(LAYER.splitContinued([head], { ...pg, chars: [] }, [], [tail]));
  assert.equal(scan.length, 2);
  assert.equal(scan.map((i) => i.text).join(' ').replace(/\s+/gu, ' '), text.replace(/\s+/gu, ' '));
  for (const { text: part } of scan) assert.equal((part.match(/\$/gu) || []).length % 2, 0);

  // The turn lies inside a display formula: all of it stays with the first part.
  const lines = ['The first half ends with the loss of a client a = b + c', 'd + e and goes on with the second half of the same paragraph here.'];
  const whole = 'The first half ends with the loss of a client $$ a = b + c + d + e $$ and goes on with the second half of the same paragraph here.';
  const cut = json(LAYER.splitContinued([{ ...head, bbox: frame(28, 58, 290, 72), text: whole }], { ...pg, chars: print([lines[0], 30, 60, true], [lines[1], 320, 740, true]) }, [], [tail]));
  assert.deepEqual(cut.map((i) => (i.text.match(/\$\$/gu) || []).length), [2, 0]);
}

// ---- The place on the page ----------------------------------------------------
{
  // Letter by letter the formulas do not agree with the print. The frame still says where the passage is.
  const chars = print(['where F denotes the layer Fi repeated Li times in', 30, 700], ['stage i, (Hi, Wi, Ci) denotes its input shape.', 30, 688, true]);
  const text = 'where  $ \\mathcal{F}_{i}^{L_{i}} $ denotes the layer  $ \\mathcal{F}_{i} $ repeated  $ \\mathsf{L}_{i} $ times in stage  $ i $,  $ \\langle \\widehat{H}_{i}, \\widehat{W}_{i}, \\widehat{C}_{i} \\rangle \\in \\mathbb{R}^{3} $ denotes its input shape.';
  const item = { id: 1, type: 'text', page_idx: 0, bbox: frame(28, 686, 240, 712), text };
  const [unit] = plan([item], chars);
  assert.ok(unit.placed && unit.matched && unit.rects.length === 2, 'placed line by line');
  assert.equal(unit.tokens.length, 5, 'its formulas are protected');
  const [stranger] = plan([{ ...item, text: 'Completely different words about  $ \\alpha $ ships, harbours and weather that nobody printed in this frame at all.' }], chars);
  assert.ok(!stranger.placed && stranger.unplaced === 'nowhere', 'text that is not printed there is not put there, and the reason is noted');
}
{
  // The same passage, but its frame reaches into the display formula below: it would cover it. Its printed
  // lines are then translated one by one, as for a passage without a place.
  const first = 'where F denotes the layer Fi repeated Li times in', last = 'stage i, (Hi, Wi, Ci) denotes its input shape.', chars = print([first, 30, 700], [last, 30, 688, true]);
  const text = 'where  $ \\mathcal{F}_{i}^{L_{i}} $ denotes the layer  $ \\mathcal{F}_{i} $ repeated  $ \\mathsf{L}_{i} $ times in stage  $ i $,  $ \\langle \\widehat{H}_{i}, \\widehat{W}_{i}, \\widehat{C}_{i} \\rangle \\in \\mathbb{R}^{3} $ denotes its input shape.';
  const items = [{ id: 1, type: 'text', page_idx: 0, bbox: frame(28, 686, 240, 712), text }, { id: 2, type: 'equation', page_idx: 0, bbox: frame(28, 660, 240, 694), text: '$$ x $$' }];
  const units = plan(items, chars), unit = units.find((u) => u.source === text || u.source.startsWith('where'));
  assert.ok(!unit.placed && !unit.rect, 'no place rather than one over the formula');
  assert.ok(LAYER.uncoveredLines({ index: 0, view, chars }, units, items).some((line) => line.text.startsWith('where F')), 'its lines count as not covered');
}
{
  // A whole column read as one block, with passages that open alike. Each gets the lines that say what it says.
  const lines = ['Algorithm 3 describes the step xi that joins all experts of the first kind.', 'Algorithm 3 Joined inference of all of the experts', 'Algorithm 4 describes the step zi that tunes the size of every update.'];
  const chars = print([lines[0], 30, 700, true], [lines[1], 30, 680, true], [lines[2], 30, 640, true]);
  const text = [lines[0].replace('xi', ' $ \\mathbf{x}_{i}^{(t)} \\in \\mathbb{R}^{d} $ '), lines[2].replace('zi', ' $ \\widehat{\\mathbf{z}}_{i}^{(t)} \\in \\mathbb{R}^{d} $ ')].join('\n\n');
  const units = plan([{ id: 1, type: 'text', page_idx: 0, bbox: frame(28, 638, 330, 712), text }], chars);
  const [three, four] = ['Algorithm 3', 'Algorithm 4'].map((start) => units.find((u) => u.source.startsWith(start)));
  assert.ok(four.placed && four.rect[3] < 660, 'the later passage begins at its own first line');
  assert.ok(three.placed && three.rect[1] > 660);
}
{
  // "$ i $. Figure 2 shows …" opens with a formula. It is not the prompt of a command line.
  assert.equal(PLAN.isCodeExcerpt('$ i $. Figure 2(a) shows a network, where the size shrinks over layers.'), false);
  assert.equal(PLAN.isCodeExcerpt('$ pip install torch --upgrade'), true);
  assert.equal(PLAN.isCodeExcerpt('$ echo $HOME/bin'), true);
}
{
  // Labels of the panels, read beside or inside the picture.
  const chars = print(['(a) baseline of the network', 60, 500, true], ['(b)', 300, 500, true]);
  const image = { id: 1, type: 'image', page_idx: 0, bbox: frame(40, 495, 560, 700) };
  const units = plan([image, { id: 2, type: 'text', label: 'figure_title', page_idx: 0, bbox: frame(58, 498, 172, 511), text: '(a) baseline of the network' },
    { id: 3, type: 'text', label: 'figure_title', page_idx: 0, bbox: frame(298, 498, 316, 511), text: '(b)' }], chars);
  const [caption, letter] = ['(a) baseline', '(b)'].map((start) => units.find((u) => u.source.startsWith(start)));
  assert.ok(caption.placed && !caption.verbatim, 'translated in its place, in front of the picture');
  assert.ok(letter.verbatim && letter.translation === '(b)', 'the letter of a panel is nothing to translate');
}
{
  // One printed line, read by the parser and from the text layer.
  const line = 'Every client keeps its own copy of the data.', chars = print([line, 30, 600, true]);
  const box = frame(28, 598, 210, 611);
  const items = [{ id: 5, type: 'text', page_idx: 0, bbox: box, text: line }, { id: 'pdf-prose:0:601:30', type: 'text', page_idx: 0, bbox: box, text: line }];
  assert.deepEqual(json(plan(items, chars).map((u) => u.owner)), [5], 'it is one passage, the parser\'s');
}

// ---- Parsed again: the saved text stays on the page ----------------------------
{
  const unit = (source, y, more) => { const chars = print([source, 30, y, true]); return Object.assign(plan([{ id: y, type: 'text', page_idx: 0, bbox: frame(28, y - 2, 32 + source.length * 4, y + 11), text: source }], chars)[0], more); };
  const rowOf = (u, translation, more) => ({ ...PLAN.records([{ ...u, translation }])[0], ...more });
  const before = unit('We train the model on 3 public sets of images and report the mean.', 700);
  const row = rowOf(before, `我们在${before.tokens[0]?.id || '3'}个公开图像集上训练模型并报告均值。`);
  const same = unit('We train the model on 3 public sets of images and report the mean:', 700);
  let near = PLAN.nearby([same], [row]).get(same);
  assert.equal(near.translation, row.text);
  assert.equal(near.stale, false, 'only a mark differs: nothing to translate again');
  const longer = unit('We train the model on 3 public sets of images and report the mean of five seeds.', 700);
  near = PLAN.nearby([longer], [row]).get(longer);
  assert.ok(near.translation && near.stale, 'its text stays on the page until it is translated anew');
  const byHand = PLAN.nearby([longer], [{ ...row, manual: true, revisions: [] }]).get(longer);
  assert.deepEqual([byHand.stale, byHand.review], [false, 'changed'], 'a correction by hand stands, and is marked');
  assert.equal(PLAN.nearby([same], [{ ...row, manual: true, revisions: [] }]).get(same).review, undefined);
  // In a long passage one digit or one word is a small share of the letters, and still another statement.
  const said = 'The accuracy of the method never falls below 72 percent of the best result, '.repeat(9).trim(), at = (text) => ({ ...PLAN.records([{ ...unit(said, 700), source: text, translation: '旧译文。' }])[0] });
  for (const [was, name] of [[said.replace('72', '12'), 'a digit'], [said.replace('never ', ''), 'a word'], [said.slice(0, 300) + said.slice(340), 'a line']])
    assert.equal(PLAN.nearby([unit(said, 700)], [at(was)]).values().next().value?.stale, true, name + ' differs');
  assert.equal(PLAN.nearby([unit(before.source, 300)], [row]).size, 0, 'other places of the page do not count');
  assert.equal(PLAN.nearby([unit('Completely different words stand in this place of the page now.', 700)], [row]).size, 0);
  const translated = unit(before.source, 700, { translation: row.text });
  assert.equal(PLAN.nearby([translated, same], [row]).size, 0, 'text that is on the page is not shown twice');

  // Two passages that are one now.
  const a = 'The first half of the paragraph speaks of data', b = 'and the second half of it speaks of the model.';
  const rows = [rowOf(unit(a, 700), '段落的前半谈数据，'), rowOf(unit(b, 689), '后半谈模型。')];
  const [joined] = plan([{ id: 9, type: 'text', page_idx: 0, bbox: frame(28, 687, 220, 711), text: a + ' ' + b }], print([a, 30, 700], [b, 30, 689, true]));
  near = PLAN.nearby([joined], rows).get(joined);
  assert.deepEqual([near.translation, near.stale], ['段落的前半谈数据，后半谈模型。', true]);
  // Both halves open alike.
  {
    const x = 'The proposed method is trained on the first set, while', y = 'the proposed method is tested on the second set.', zh = '所提方法在第一个数据集上训练，而所提方法在第二个数据集上测试。';
    const old = { identity: JSON.stringify([x + ' ' + y, null, [28, 687, 260, 711], '']), contract: JSON.stringify([x + ' ' + y, []]), text: zh, at: 1 };
    const halves = [unit(x, 700), unit(y, 300)], shown = PLAN.nearby(halves, [old]);
    assert.equal(halves.map((u) => shown.get(u).translation).join(''), zh, 'nothing twice, nothing left out');
  }
  // One passage that is two now, also one that had no place: each shows its share of the old text.
  for (const rect of [[28, 687, 220, 711], null]) {
    const old = { identity: JSON.stringify([a + ' ' + b, null, rect, '']), contract: JSON.stringify([a + ' ' + b, []]), text: '段落的前半谈数据，后半谈模型。', at: 1 };
    const halves = [unit(a, 700), unit(b, 689)], shown = PLAN.nearby(halves, [old]);
    assert.deepEqual(halves.map((u) => [shown.get(u).translation, shown.get(u).stale]), [['段落的前半谈数据，', true], ['后半谈模型。', true]]);
  }
}
console.log('PaddleOCR layout: labels, missing fields, columns, places, duplicates and texts kept after parsing again passed');
