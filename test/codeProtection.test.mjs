import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

function loadEnv() {
  const scope = {
    DeepRead: {
      log() {},
      bilingual: (zh) => zh,
      PARSE_LANGUAGES: { zh: { instruction: "Simplified Chinese" } },
      Typography: { monospace: () => false }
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
    vm.runInContext(fs.readFileSync(rel, "utf8"), scope, { filename: rel });
  }
  return scope.DeepRead;
}

const D = loadEnv();
const P = D.ParallelPage;
const I = D.ParallelInline;
const TL = D.TranslationLayout;

// 1. Multi-language code detection (positive cases)
assert.equal(P.isCodeExcerpt("def forward(self, x):\n    h = self.encoder(x)\n    return self.head(h)"), true);
assert.equal(P.isCodeExcerpt("from torch import nn\nclass Net(nn.Module):\n    pass"), true);
assert.equal(P.isCodeExcerpt("const run = async (cfg) => {\n  const res = await fetch(url);\n  return res.json();\n};"), true);
assert.equal(P.isCodeExcerpt("SELECT item_id, title FROM items\nWHERE library_id = 1;"), true);
assert.equal(P.isCodeExcerpt('{\n  "model": "gpt-4o",\n  "temperature": 0.1,\n  "max_tokens": 2048\n}'), true);
assert.equal(P.isCodeExcerpt("learning_rate: 1e-4\nbatch_size: 32\noptimizer: adamw\nwarmup_steps: 500"), true);
assert.equal(P.isCodeExcerpt("$ pip install torch torchvision --upgrade"), true);
assert.equal(P.isCodeExcerpt("python train.py --epochs 100\npython eval.py --ckpt best.pt", { monoRatio: 1 }), true);

// 2. Monospace prose & academic English prose (negative cases — must NOT be treated as code!)
assert.equal(P.isCodeExcerpt(
  "You are a helpful research assistant. Read the provided passage carefully and answer the user's question concisely without adding unsupported claims.",
  { monoRatio: 1 }
), false);
assert.equal(P.isCodeExcerpt(
  "We propose a new transformer architecture for robotic manipulation. In this paper, we evaluate our method across twelve simulation benchmarks and observe consistent accuracy gains over strong baselines.",
  { monoRatio: 0 }
), false);
assert.equal(P.isCodeExcerpt(
  "Our training script reads hyperparameters from config.yaml and evaluates checkpoints in the same way as prior work. This ensures a fair comparison across all methods.",
  { monoRatio: 0 }
), false);

// 3. Comment extraction (standalone + inline, ignores URLs/directives/assignments)
assert.equal(P.extractCommentFromLine("# initialize the encoder weights")?.comment, "initialize the encoder weights");
assert.equal(P.extractCommentFromLine("x = load_model(cfg)  # initialize the encoder weights")?.comment, "initialize the encoder weights");
assert.equal(P.extractCommentFromLine("return out; // normalize final output vector")?.comment, "normalize final output vector");
assert.equal(P.extractCommentFromLine("-- filter out deleted rows")?.comment, "filter out deleted rows");
assert.equal(P.extractCommentFromLine('url = "https://example.com/a#section one"'), null);
assert.equal(P.extractCommentFromLine("#!/usr/bin/env bash"), null);
assert.equal(P.extractCommentFromLine("#include <vector>"), null);
assert.equal(P.extractCommentFromLine("x = 1 # foo = bar"), null);

// 4. Placeholder self-healing in TranslationLayout.requestUnits()
{
  const items = [{ id: "0:u0", source_text: "Use ⟦D0⟧ and ⟦D1⟧." }];
  const healed = await TL.requestUnits(items, {
    targetLang: "zh",
    request: async () => ({
      content: JSON.stringify({ translations: [{ id: "0:u0", translation: "使用 `⟦D0⟧` 和 $⟦D1⟧$。" }] })
    })
  });
  assert.equal(healed[0].translation, "使用 ⟦D0⟧ 和 ⟦D1⟧。");
  // Genuinely corrupted mixed expression must still be caught by ParallelInline.issue()
  assert.equal(I.issue({ language: "zh", modelText: "Use ⟦D0⟧.", tokens: [{ id: "⟦D0⟧", kind: "math", source: "x", display: "x" }] }, "使用 $y + ⟦D0⟧$。"), "placeholder_markup");
}

// 5. Code-aware coversProse / copiedEnglish
{
  const mixed = {
    source: "Configure batch_size, learning_rate, warmup_steps, weight_decay, gradient_clip, and eval_interval in train_config.yaml using --use_amp, --save_best, model.load_state_dict(ckpt), and optimizer.zero_grad() before running the training loop.",
    modelText: "Configure batch_size, learning_rate, warmup_steps, weight_decay, gradient_clip, and eval_interval in train_config.yaml using --use_amp, --save_best, model.load_state_dict(ckpt), and optimizer.zero_grad() before running the training loop.",
    role: "text",
    language: "zh",
    tokens: []
  };
  assert.equal(P.translationIssue(mixed, "在 train_config.yaml 中配置 batch_size、learning_rate、warmup_steps、weight_decay、gradient_clip 与 eval_interval，使用 --use_amp、--save_best、model.load_state_dict(ckpt) 和 optimizer.zero_grad() 后开始训练循环。"), "");
  assert.equal(I.issue({ language: "zh", role: "code_comment", modelText: "load model", source: "load model", tokens: [] }, "加载 model"), "");
  assert.equal(I.issue({ language: "zh", role: "text", modelText: "The model is trained with standard loss functions on all tasks.", source: "The model is trained with standard loss functions on all tasks.", tokens: [] }, "The model is trained with standard loss functions on all tasks."), "source_echo");
}

// 6. translate() skips codeVerbatim (0 LLM calls) and gracefully falls back for code_comment
{
  let calls = 0;
  const codeUnit = {
    source: "def foo(x):\n    return x + 1",
    modelText: "def foo(x):\n    return x + 1",
    styled: "def foo(x):\n    return x + 1",
    rect: [10, 10, 200, 50],
    role: "text",
    language: "zh",
    verbatim: true,
    codeVerbatim: true,
    tokens: [],
    translation: ""
  };
  const commentUnit = {
    source: "initialize the model with input",
    modelText: "initialize the model with input",
    styled: "initialize the model with input",
    rect: [10, 60, 200, 75],
    role: "code_comment",
    language: "zh",
    tokens: [],
    translation: ""
  };
  await P.translate([codeUnit], {
    language: "zh",
    request: async () => { calls++; throw new Error("should not be called"); }
  });
  assert.equal(calls, 0);
  assert.equal(codeUnit.translation, codeUnit.modelText);

  // Code comment fails validation -> retained original cleanly without throwing error.incomplete
  await P.translate([commentUnit], {
    language: "zh",
    request: async () => {
      calls++;
      return { content: JSON.stringify({ translations: [{ id: "0:u0", translation: "initialize the model with input" }] }) };
    }
  });
  assert.equal(commentUnit.retainedOriginal, true);
  assert.equal(commentUnit.translation, commentUnit.modelText);

  // Round-trip through records() + hydrate()
  const saved = P.records([codeUnit, commentUnit]);
  const freshCode = { ...codeUnit, translation: "" };
  const freshComment = { ...commentUnit, translation: "", retainedOriginal: false };
  P.hydrate([freshCode, freshComment], saved);
  assert.equal(freshCode.codeVerbatim, true);
  assert.equal(freshCode.translation, codeUnit.modelText);
  assert.equal(freshComment.retainedOriginal, true);
  assert.equal(freshComment.translation, commentUnit.modelText);
}

console.log("PASS codeProtection: multi-signal detection, prose safety, comments, placeholder healing, validators, graceful fallback, and cache round-trip passed");
