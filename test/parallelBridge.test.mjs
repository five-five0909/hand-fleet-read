import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

function loadEnv() {
  const scope = {
    DeepRead: {
      log() {},
      bilingual: (zh) => zh,
      PARSE_LANGUAGES: { zh: { instruction: "Simplified Chinese" } }
    },
    console,
    setTimeout,
    clearTimeout,
    URL,
    AbortController,
    Intl
  };
  vm.createContext(scope);
  for (const rel of [
    "addon/content/scripts/services/parallelSentences.js",
    "addon/content/scripts/services/parallelInline.js",
    "addon/content/scripts/services/translationLayout.js",
    "addon/content/scripts/services/continuations.js",
    "addon/content/scripts/services/parallelPage.js"
  ]) {
    const code = fs.readFileSync(rel, "utf8");
    vm.runInContext(code, scope, { filename: rel });
  }
  return scope.DeepRead;
}

const D = loadEnv();
const B = D.ParallelBridge;
const P = D.ParallelPage;

const unit = (text, rect, extra = {}) => ({
  source: text,
  modelText: text,
  styled: text,
  rect,
  size: 10,
  role: "text",
  language: "zh",
  tokens: [],
  translation: "",
  ...extra
});

// 1. Hyphenation join & seam detection
assert.equal(B.joinFragments("learned represen-", "tation across tasks."), "learned representation across tasks.");
assert.equal(B.joinFragments("In our experiments,", "we scale compute."), "In our experiments, we scale compute.");

// 2. Short tail on page 1 absorbed into page 2 -> page 1 shows "↓ 接下页"
{
  const left = unit("In our experiments,", [50, 40, 260, 80]);
  const right = unit("we demonstrate that scaling compute improves accuracy by twelve percent across all benchmarks.", [50, 700, 260, 760]);
  const seam = B.findCrossPageSeam([left], [right], { leftPageIndex: 0, rightPageIndex: 1, leftHeight: 800, rightHeight: 800 });
  assert.ok(seam, "expected cross-page seam");
  assert.deepEqual({ ...B.chooseMode(seam) }, { mode: "absorb", owner: "right" });
  let captured = "";
  const request = async ({ messages }) => {
    captured = messages[0].content;
    return {
      content: JSON.stringify({
        translations: [
          { id: "owner:u0", translation: "在我们的实验中，扩大计算规模可将所有基准测试的准确率提高百分之十二。" }
        ]
      })
    };
  };
  const res = await B.stitch(seam, { language: "zh", request });
  assert.equal(res.applied, true);
  assert.equal(res.owner, "right");
  assert.ok(captured.includes("In our experiments, we demonstrate"), "joined sentence sent to model");
  assert.equal(left.translation, "↓ 接下页");
  assert.equal(left.bridge.kind, "absorbed");
  assert.equal(left.bridge.dir, "next");
  assert.equal(right.bridge.kind, "owner");
  assert.ok(right.translation.includes("在我们的实验中"));

  // Persistence round-trip via records() + hydrate()
  const savedLeft = P.records([left]);
  const savedRight = P.records([right]);
  const freshLeft = unit("In our experiments,", [50, 40, 260, 80]);
  const freshRight = unit("we demonstrate that scaling compute improves accuracy by twelve percent across all benchmarks.", [50, 700, 260, 760]);
  P.hydrate([freshLeft], savedLeft);
  P.hydrate([freshRight], savedRight);
  assert.equal(freshLeft.translation, "↓ 接下页");
  assert.equal(freshLeft.bridge.kind, "absorbed");
  assert.equal(freshRight.bridge.kind, "owner");
  assert.equal(freshRight.translation, right.translation);
}

// 3. Short head on page 2 absorbed into page 1 -> page 2 shows "↑ 接上页"
{
  const left = unit("We evaluate the proposed transformer architecture on three challenging robotics benchmarks", [50, 40, 260, 100]);
  const right = unit("in most cases.", [50, 720, 260, 750]);
  const seam = B.findCrossPageSeam([left], [right], { leftPageIndex: 0, rightPageIndex: 1, leftHeight: 800, rightHeight: 800 });
  assert.ok(seam);
  assert.deepEqual({ ...B.chooseMode(seam) }, { mode: "absorb", owner: "left" });
  const request = async () => ({
    content: JSON.stringify({
      translations: [{ id: "owner:u0", translation: "我们在大多数情况下于三个具有挑战性的机器人基准上评估所提出的 Transformer 架构。" }]
    })
  });
  const res = await B.stitch(seam, { language: "zh", request });
  assert.equal(res.applied, true);
  assert.equal(right.translation, "↑ 接上页");
  assert.equal(right.bridge.kind, "absorbed");
  assert.equal(right.bridge.dir, "prev");
  assert.equal(left.bridge.kind, "owner");
}

// 4. Paragraph with complete sentence(s) + short broken tail -> suffix marker on page 1
{
  const left = unit("Prior work focused on small synthetic tasks. In our setup,", [50, 40, 260, 100]);
  const right = unit("we directly optimize trajectories under real-world contact constraints. This yields faster convergence.", [50, 680, 260, 760]);
  const seam = B.findCrossPageSeam([left], [right], { leftPageIndex: 0, rightPageIndex: 1, leftHeight: 800, rightHeight: 800 });
  assert.ok(seam);
  const request = async ({ messages }) => {
    const src = messages[0].content;
    assert.ok(src.includes("In our setup, we directly optimize"));
    assert.ok(src.includes("Prior work focused on small synthetic tasks."));
    return {
      content: JSON.stringify({
        translations: [
          { id: "owner:u0", translation: "在我们的设置中，我们直接在真实接触约束下优化轨迹。这带来了更快的收敛速度。" },
          { id: "rest:u0", translation: "先前的工作主要关注小型合成任务。" }
        ]
      })
    };
  };
  const res = await B.stitch(seam, { language: "zh", request });
  assert.equal(res.applied, true);
  assert.equal(left.bridge.kind, "suffix");
  assert.equal(left.bridge.label, "↓ 接下页");
  assert.equal(left.translation, "先前的工作主要关注小型合成任务。");
  assert.equal(right.bridge.kind, "owner");
}

// 5. Split mode with colliding ⟦D0⟧ placeholders on BOTH sides
{
  const leftText = "Although our method achieves lower tracking error than baseline ⟦D0⟧ across every single long-horizon manipulation benchmark evaluated in this study";
  const rightText = "under severe external disturbances and partial sensor observations recorded with hardware setup ⟦D0⟧ in repeated laboratory trials.";
  const left = unit(leftText, [50, 40, 260, 120], {
    tokens: [{ id: "⟦D0⟧", kind: "math", source: "x_0", display: "x_0" }]
  });
  const right = unit(rightText, [50, 660, 260, 750], {
    tokens: [{ id: "⟦D0⟧", kind: "math", source: "y_0", display: "y_0" }]
  });
  const seam = B.findCrossPageSeam([left], [right], { leftPageIndex: 0, rightPageIndex: 1, leftHeight: 800, rightHeight: 800 });
  assert.ok(seam);
  assert.deepEqual({ ...B.chooseMode(seam) }, { mode: "split", fallbackOwner: null });
  let seenPayload = null;
  const request = async ({ messages }) => {
    seenPayload = JSON.parse(messages[0].content);
    return {
      content: JSON.stringify({
        joint: "尽管我们的方法在本研究评估的每项长时程操作基准上均比基线 ⟦L0⟧ 取得了更低的跟踪误差，但在使用硬件平台 ⟦R0⟧ 于重复实验中记录的剧烈外部扰动与部分观测条件下依然稳定。",
        left: "尽管我们的方法在本研究评估的每项长时程操作基准上均比基线 ⟦L0⟧ 取得了更低的跟踪误差，",
        right: "但在使用硬件平台 ⟦R0⟧ 于重复实验中记录的剧烈外部扰动与部分观测条件下依然稳定。"
      })
    };
  };
  const res = await B.stitch(seam, { language: "zh", request });
  assert.equal(res.applied, true);
  assert.equal(res.mode, "split");
  assert.ok(seenPayload.left_source.includes("⟦L0⟧") && seenPayload.right_source.includes("⟦R0⟧"));
  assert.ok(left.translation.includes("⟦D0⟧") && !left.translation.includes("⟦L0⟧"));
  assert.ok(right.translation.includes("⟦D0⟧") && !right.translation.includes("⟦R0⟧"));
}

// 6. Safety guards: finished sentence, manual lock, heading start
{
  const finished = unit("This sentence is already completely finished.", [50, 40, 260, 80]);
  const next = unit("Another sentence starts here clearly.", [50, 720, 260, 760]);
  assert.equal(B.findCrossPageSeam([finished], [next], { leftPageIndex: 0, rightPageIndex: 1, leftHeight: 800, rightHeight: 800 }), null);

  const locked = unit("In our experiments,", [50, 40, 260, 80], { manual: true });
  const tail = unit("we demonstrate scaling improves accuracy.", [50, 720, 260, 760]);
  assert.equal(B.findCrossPageSeam([locked], [tail], { leftPageIndex: 0, rightPageIndex: 1, leftHeight: 800, rightHeight: 800 }), null);

  const open = unit("In this section we describe", [50, 40, 260, 80]);
  const heading = unit("2. Method Overview", [50, 720, 260, 760]);
  assert.equal(B.findCrossPageSeam([open], [heading], { leftPageIndex: 0, rightPageIndex: 1, leftHeight: 800, rightHeight: 800 }), null);
}

// 7. Same-page cross-column seam
{
  const colL = unit("Because the controller updates actions at high frequency,", [40, 60, 270, 120]);
  const colR = unit("it reacts smoothly to unexpected contacts.", [310, 680, 540, 740]);
  const seams = B.findCrossColumnSeams([colL, colR], { pageIndex: 2, pageHeight: 800 });
  assert.equal(seams.length, 1);
  assert.equal(seams[0].kind, "column");
  assert.equal(B.labelFor("next-col", "zh"), "→ 接右栏");
  assert.equal(B.labelFor("prev-col", "zh"), "← 接左栏");
}

console.log("PASS parallelBridge: cross-page/column seam detection, hyphenation, absorb/split modes, faint markers, token isolation, guards, and cache round-trip passed");

// ---- Two pages translated side by side share one joined sentence ----
{
  const { D: R } = await import("./translationSpeed.test.mjs");
  const FORWARD = {
    0: ["We first describe the data and how it was collected over several years.", "Then the random variable of interest that we defined above in this chapter for later use"],
    1: ["is such that its distribution converges to a normal distribution.", "The next paragraph is complete and has nothing to do with the previous page."]
  };
  const BACKWARD = {
    0: ["We first describe the data and how it was collected over several years.", "Then the random variable"],
    1: ["of interest that we defined above in this chapter for later use has a distribution that converges to a normal distribution.", FORWARD[1][1]]
  };
  const make = (PAGES, index) => ({ index, language: "zh", fingerprint: "f", view: [0, 0, 600, 800], units: PAGES[index].map((text, i) =>
    unit(text, index ? [50, 720 - i * 60, 500, 760 - i * 60] : [50, 100 - i * 60, 500, 140 - i * 60], { id: `${index}.${i}` })) });
  const scenario = async (pages, { delay = [0, 0], restart = false } = {}) => {
    const at = (index) => make(pages, index);
    const saved = new Map();
    const key = (u) => u.id;
    const reader = Object.create(R.ParallelReader.prototype);
    Object.defineProperty(reader, "legacyData", { value: null });
    const load = (page) => { for (const u of page.units) Object.assign(u, saved.get(key(u)) || {}); return page; };
    Object.assign(reader, { count: 2, status: {}, session: { pdfAdapter: () => ({ pdfDocument: { getPageData: async () => ({ chars: [] }) } }) }, stageLog: [], parsed: { items: [] },
      async checkpoint(page, units) { await new Promise((r) => setTimeout(r, 1)); for (const u of units) if (u.translation) saved.set(key(u), { translation: u.translation, bridge: u.bridge }); },
      async loadNeighbourPage(index) { return load(at(index)); } });
    const request = async ({ messages }) => {
      const text = messages[0].content, rows = JSON.parse(text.slice(text.indexOf("\n") + 1));
      await new Promise((r) => setTimeout(r, rows.some((r) => String(r.id).startsWith("owner")) ? 12 : 3));
      return { content: JSON.stringify({ translations: rows.map((r) => ({ id: r.id, translation: /random variable/.test(r.source_text) && /converges/.test(r.source_text)
        ? "整句：随机变量的分布收敛于正态分布，这里给出它的完整说明和用途。" : "单独的一段译文，内容足够长，可以通过完整性检查，不会被拒绝。" })) }) };
    };
    const signal = new AbortController().signal;
    await Promise.all([0, 1].map(async (index) => {
      await new Promise((r) => setTimeout(r, delay[index]));
      // Retranslating empties a page right before its turn, also of what the neighbour just wrote.
      if (restart) for (const u of at(index).units) saved.delete(key(u));
      await reader.translatePageText(restart ? at(index) : load(at(index)), signal, 4, [], null, request);
    }));
    return saved;
  };
  for (const pages of [FORWARD, BACKWARD]) for (const options of [{}, { delay: [0, 5] }, { delay: [5, 0] }, { delay: [0, 60] }, { delay: [60, 0] },
    { restart: true }, { restart: true, delay: [0, 8] }, { restart: true, delay: [8, 0] }, { restart: true, delay: [0, 60] }, { restart: true, delay: [60, 0] }]) {
    const saved = await scenario(pages, options), left = saved.get("0.1"), right = saved.get("1.0");
    const joined = /^整句/.test(left.translation) || /^整句/.test(right.translation);
    const pointer = [left, right].some((row) => row.bridge?.kind === "absorbed");
    assert.ok(!pointer || joined, "half a sentence was lost: " + JSON.stringify({ options, left, right }));
    assert.ok(joined && pointer && [left, right].some((row) => row.bridge?.kind === "owner"), "a half may only point to the other page when that page has the sentence: " + JSON.stringify({ options, left, right }));
  }
}

// ---- Halves lost by earlier versions ----
{
  const row = (id, text, extra = {}) => ({ identity: id, contract: id, text, at: 1000, ...extra });
  const link = (kind, peerPage, extra = {}) => ({ kind, dir: "prev", peerPage, label: "↑ 接上页", version: 1, ...extra });
  const mend = (pages, options) => B.mend(new Map(Object.entries(pages).map(([k, v]) => [Number(k), v])), options);
  const lone = [row("a", "上一页自己译的")];
  assert.equal(mend({ 0: [row("a", "整句", { bridge: link("owner", 1) })], 1: [row("b", "↑ 接上页", { bridge: link("absorbed", 0) })] }).size, 0, "an intact pair stays");
  let out = mend({ 0: lone, 1: [row("b", "↑ 接上页", { bridge: link("absorbed", 0) })] }).get(1)[0];
  assert.ok(out.lost && out.at > 1000 && out.identity === "b");
  const fresh = unit("b text long enough", [0, 0, 10, 10]);
  const [record] = P.records([{ ...fresh, translation: "x" }]);
  P.hydrate([fresh], [{ ...record, text: "↑ 接上页", bridge: link("absorbed", 0), lost: true }]);
  assert.equal(fresh.translation, "", "a lost half counts as untranslated");
  out = mend({ 0: lone, 1: [row("b", "其实已经译好的半句", { bridge: link("absorbed", 0), replaces: "↑ 接上页" })] }).get(1)[0];
  assert.ok(out.text === "其实已经译好的半句" && !out.bridge && !out.lost && !out.replaces, "a translation hidden behind the pointer comes back");
  out = mend({ 0: [row("a", "只有本页", { bridge: link("owner", 1), replaces: "拼好的整句" })], 1: [row("b", "↑ 接上页", { bridge: link("absorbed", 0) })] });
  assert.ok(out.get(0)[0].text === "拼好的整句" && out.get(0)[0].bridge.version === 2 && !out.has(1));
  assert.equal(mend({ 1: [row("b", "↑ 接上页", { bridge: link("absorbed", 0), at: 5000 })] }, { before: 4000 }).size, 0, "a page being translated right now is left alone");
  assert.equal(mend({ 0: [row("a", "手改过", { manual: true })], 1: [row("b", "↑ 接上页", { bridge: link("absorbed", 0) })] }).size, 0);
  assert.ok(mend({ 1: [row("b", "前半段", { bridge: link("suffix", 2) })] }).get(1)[0].lost);
}
console.log("parallelBridge: shared and lost halves ok");
