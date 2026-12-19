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
