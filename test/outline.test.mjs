// AI outline: headings and contents pages of the PDF, the model's levels and translations, the finished tree.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const scope = vm.createContext({ DeepRead: { bilingual: (zh) => zh, PARSE_LANGUAGES: { zh: { instruction: "Simplified Chinese" } } }, setTimeout, clearTimeout });
for (const file of ["services/retry.js", "services/outline.js"])
  vm.runInContext(readFileSync(new URL("../addon/content/scripts/" + file, import.meta.url), "utf8"), scope);
const O = scope.DeepRead.Outline;
const plain = (value) => JSON.parse(JSON.stringify(value));
const test = async (name, fn) => { await fn(); console.log("ok - " + name); };
const title = (page_idx, y, text, extra = {}) => ({ page_idx, type: "text", text_level: 1, text, bbox: [100, y, 600, y + 20], ...extra });
const body = (page_idx, text) => ({ page_idx, type: "text", text, bbox: [100, 300, 900, 600] });

// Printed page 1 is the 5th page of the file, "iii" the 3rd.
const book = [
  title(0, 100, "MACHINE LEARNING"),
  title(1, 80, "Contents"),
  body(1, "Preface iii\nPart I First Things\n1 Introduction 1\n1.1 Why This Book 2\n2 Statistics 4\n2.1 An Evaluation Framework for In-Laboratory\nUse 5\nReferences 7"),
  title(2, 100, "Preface"),
  title(4, 90, "Introduction"), { page_idx: 4, type: "header", text: "1", bbox: [100, 60, 120, 80] },
  title(5, 200, "1.1 Why This Book"), title(5, 500, "A Note"),
  { page_idx: 7, type: "header", text: "2 Statistics", bbox: [100, 70, 400, 95] },
  title(8, 120, "2.1 An Evaluation Framework for In-Laboratory Use"), title(8, 400, "2.1.1 The $ \\chi^{2} $ Test"),
  title(9, 300, "Figure 3. A picture"),
  title(10, 100, "References")
];

await test("headings are matched with the printed contents page", () => {
  const { list } = O.candidates(book, 11);
  assert.deepEqual(plain(list.map((c) => [c.page, c.title, c.toc])), [
    [0, "MACHINE LEARNING", false], [1, "Contents", false], [2, "Preface", true], [4, "Part I First Things", true], [4, "1 Introduction", true],
    [5, "1.1 Why This Book", true], [5, "A Note", false], [7, "2 Statistics", true],
    [8, "2.1 An Evaluation Framework for In-Laboratory Use", true], [8, "2.1.1 The χ² Test", false], [10, "References", true]
  ]);
  assert.equal(list.find((c) => c.number === "2").y, 70, "a title the parser only saw as page header is still found");
});

await test("a part with a page of its own leads to that page", () => {
  const { list } = O.candidates([title(0, 80, "Contents"), body(0, "1 One 1\nPart II Second Things\n2 Two 5\n3 Three 7"), title(1, 80, "1 One"),
    { page_idx: 3, type: "text", text: "Part II", bbox: [400, 80, 600, 110] }, title(5, 80, "2 Two"), title(7, 80, "3 Three")], 9);
  assert.deepEqual(plain(list.map((c) => [c.page, c.title])).slice(2, 4), [[3, "Part II Second Things"], [5, "2 Two"]]);
});

await test("an appendix is listed once", () => {
  const { list } = O.candidates([title(0, 80, "Contents"), body(0, "1 One 1\n2 Two 3\nA Tables 5\nB More Topics 7"), title(1, 80, "1 One"), title(3, 80, "2 Two"),
    title(5, 80, "Appendix A"), title(5, 120, "Tables"), title(7, 80, "Appendix B")], 9);
  assert.deepEqual(plain(list.map((c) => c.title)), ["Contents", "1 One", "2 Two", "A Tables", "B More Topics"]);
});

await test("a list of figures is not a list of sections", () => {
  const { entries } = O.candidates([title(0, 80, "Contents"), body(0, "1 One 1\n2 Two 3\n3 Three 5"), title(1, 80, "Figures"), body(1, "1.1 A plot 2\n1.2 A map 3\n1.3 A box 5")], 9);
  assert.equal(entries.length, 3);
});

await test("a contents entry never points outside the file", () => {
  const { list } = O.candidates([title(0, 80, "Contents"), body(0, "1 One 1\n2 Two 3\n3 Three 900"), title(1, 80, "1 One"), title(3, 80, "2 Two")], 5);
  assert.deepEqual(plain(list.map((c) => c.page)), [0, 1, 3]);
});

await test("levels: numbers decide, odd answers are refused", () => {
  const { list } = O.candidates(book, 11);
  const levels = O.readLevels("0:0 1:0 2:1 3:1 4:1 5:2 6:3 7:1 8:1 9:2 10:1", 0, 11);
  assert.deepEqual(plain(O.settle(list, levels)), [0, 0, 1, 1, 2, 3, 4, 2, 3, 4, 1]);
  assert.equal(O.readLevels("I cannot do that", 0, 11), null);
  assert.equal(O.readLevels("0:1 1:1", 0, 11), null);
  assert.deepEqual(plain(O.readLevels('{"levels":"400:1, 401 = 2 7:3"}', 400, 2)), [1, 2]);
});

const levelsFor = "0:0 1:0 2:1 3:1 4:2 5:3 6:4 7:2 8:3 9:4 10:1";
await test("generate: saved translations are used first, the rest is asked for once", async () => {
  const { list, entries } = O.candidates(book, 11), asked = [];
  const nodes = await O.generate({ list, entries, language: "zh", known: new Map([[O.titleKey("**1 Introduction**"), "引言"]]),
    terms: [{ source: "Statistics", target: "统计学" }, { source: "Quantum", target: "量子" }],
    request: async ({ system, messages, responseFormat }) => {
      if (responseFormat.json_schema.name === "outline_levels") return { content: JSON.stringify({ levels: levelsFor }) };
      const rows = JSON.parse(messages[0].content);
      asked.push(rows.map((row) => row.text));
      if (asked.length === 1) assert.ok(system.includes("Statistics = 统计学") && !system.includes("量子"));
      // The first answer forgets one heading.
      return { content: "```json\n" + JSON.stringify({ titles: rows.filter((row) => asked.length > 1 || row.text !== "References").map((row) => ({ id: row.id, title: "译" + row.text + "。" })) }) + "\n```" };
    } });
  assert.equal(nodes.length, 9);
  assert.ok(!asked[0].includes("Introduction") && asked[0].includes("Why This Book"), "numbers and known titles are not sent");
  assert.deepEqual(plain(asked[1]), ["References"]);
  assert.equal(O.titleOf(nodes[2], "translated"), "1 引言");
  assert.equal(O.titleOf(nodes[2], "both"), "1 引言 · Introduction");
  assert.equal(O.titleOf(nodes[2], "original"), "1 Introduction");
  assert.ok(nodes.every((node) => node.z && !node.untranslated));
  const tree = O.tree(nodes, { mode: "original", place: (node) => [node.x, node.y] });
  assert.deepEqual(plain(tree.map((item) => item.title)), ["Preface", "Part I First Things", "References"]);
  assert.deepEqual(plain(tree[1].items.map((item) => [item.title, item.items.length, item.expanded])), [["1 Introduction", 1, true], ["2 Statistics", 1, true]]);
  assert.deepEqual(plain(tree[1].items[0].location), { position: { pageIndex: 4, rects: [[350, 90, 350, 90]] } });
});

await test("a heading the model does not translate keeps its printed title", async () => {
  const { list, entries } = O.candidates(book, 11);
  const nodes = await O.generate({ list, entries, language: "zh", request: async ({ responseFormat }) => ({
    content: responseFormat.json_schema.name === "outline_levels" ? levelsFor : "sorry" }) });
  assert.ok(nodes.every((node) => node.untranslated));
  assert.equal(O.titleOf(nodes[0], "translated"), "Preface");
});

await test("stopping ends the work", async () => {
  const { list, entries } = O.candidates(book, 11), controller = new AbortController();
  await assert.rejects(O.generate({ list, entries, language: "zh", signal: controller.signal,
    request: async () => { controller.abort(); return { content: levelsFor }; } }), { name: "AbortError" });
});

await test("saved translations are turned into plain titles", () => {
  assert.equal(O.plainTranslation({ text: "**2.1.1 ⟦D1⟧ 检验**", contract: JSON.stringify(["x", [["a", "b", "c"], ["⟦D1⟧", "χ²"]]]) }), "χ² 检验");
  assert.equal(O.plainTranslation({ text: "⟦D9⟧ 检验", contract: "[\"x\",[]]" }), "");
});
await test("a large outline opens folded", () => {
  const nodes = Array.from({ length: 300 }, (_, i) => ({ t: "T" + i, n: "", z: "", l: i % 25 ? 2 : 1, p: i, x: 0, y: 0 }));
  const tree = O.tree(nodes, { place: () => [0, 0] });
  assert.equal(tree.length, 12);
  assert.ok(tree.every((item) => !item.expanded && item.items.length === 24));
});
