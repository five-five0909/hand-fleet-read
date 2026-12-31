# hand-fleet-read 测试说明

在项目根目录运行。以下 Node 测试无需真实密钥。

```bash
node test/parallelPage.test.mjs
node test/parallelTerms.test.mjs
node test/pageRange.test.mjs
node test/continuations.test.mjs
node test/llm.test.mjs
```

这些测试分别覆盖页面缓存恢复与失效、术语、页序与模拟 OCR、旧记录打开时不调用模型、模型列表与翻译请求。它们不能证明 XPI 能在 Zotero 中安装，也不能证明真实模型或特定论文不会漏译。

## 安装与持久化验收

1. 运行 `npm run build`，在隔离的 Zotero 配置中从文件安装新 XPI，核对名称、版本、启用状态及设置入口。不要只验 ZIP 完整性。
2. 翻译一页，关闭并重新打开同一附件。确认译文恢复且模型调用计数不变。退出 Zotero 再启动，检查同一页。
3. 中途停止后正常续译，确认已保存内容可用。换目标语言和附件，确认不会串用。切回原语言和附件，再核对原译文。
4. 仅在测试附件上重译一页，检查备份、恢复、新旧请求隔离、相邻页和导出。开启缓存隔离后更换模型或提示词并重新打开对照，检查不同版本不会串用。

原生脚本需要 Zotero，设置 `ZOTERO_BIN` 指向可执行程序。脚本使用隔离配置，须依次运行。下方用例使用模拟服务：`parallelTranslation` 检查译文重开与导出，`pageSelection` 检查选页重译、备份恢复和迟到请求，`nativeComparison` 检查双栏与跟随翻译。

在一次性空配置中检查设置窗口和已打开附件的升级。下列命令在生成 parallel.pdf 后运行。旧版 1.18.1 无法打开对照，因此升级测试先打开原生 PDF，覆盖安装后再打开双栏并跳页。测试正常旧版本的分屏热升级时可另设 E2E_OPEN_SPLIT=1。

```bash
export E2E_SKIP_SERVICES=1 E2E_PDF="$PWD/test/fixtures/reading/parallel.pdf"
E2E_BASE="$(mktemp -d)" bash scripts/e2e.sh test/e2e/ui.js
E2E_BASE="$(mktemp -d)" E2E_BASE_XPI="$PWD/build/hand-fleet-read-1.18.1.xpi" E2E_UPDATE_XPI="$PWD/build/hand-fleet-read-1.18.2.xpi" bash scripts/e2e.sh test/e2e/upgrade.js
```

## Self-contained reading fixtures

The original-layout reader has a three-page fixture covering two columns, lists, a protected figure and equation, a rotated crop box and an OCR-only page. Run its native end-to-end checks with:

```bash
python3 -E test/build-parallel-fixture.py
E2E_SKIP_SERVICES=1 E2E_PDF="$PWD/test/fixtures/reading/parallel.pdf" scripts/e2e.sh test/e2e/parallelTranslation.js
E2E_SKIP_SERVICES=1 E2E_PDF="$PWD/test/fixtures/reading/parallel.pdf" scripts/e2e.sh test/e2e/pageSelection.js
```

The paper cache and the cloud sync are checked with a second copy of the fixture and two local servers:

```bash
node test/make-pdf-copy.mjs test/fixtures/reading/parallel.pdf /tmp/copy.pdf
node test/fake-oss.mjs --port 18771 & node test/fake-webdav.mjs --port 18770 &
E2E_SKIP_SERVICES=1 E2E_PDF="$PWD/test/fixtures/reading/parallel.pdf" DEEPREAD_E2E_PDF2=/tmp/copy.pdf scripts/e2e.sh test/e2e/paperCache.js
```

Run `E2E_SKIP_SERVICES=1 scripts/e2e.sh test/e2e/bookPages.js` to check a book's contents page, formulas the model writes out as TeX, and the overlay at a display scaling of 125%. The test generates its own PDF. As root, set `USER` to another name: Zotero otherwise waits at a warning nobody can see.

Run `E2E_SKIP_SERVICES=1 scripts/e2e.sh test/e2e/passageMenu.js` to translate single passages with the right-click menu: pending, translated, refused by the checks, missed by the parser, and a pointer to the previous page. The test generates its own PDF.

`node test/paddleLayout.test.mjs` checks how the blocks of PaddleOCR-VL become passages: labels, missing fields, a paragraph in two columns, passages whose letters do not match the print, duplicates, and saved text after a new parse. `node test/reparse.test.mjs` checks parsing pages again against a real SQLite file: all pages or none are saved when an upload fails, is stopped or gives back only the text layer, and unchanged passages and passages translated in one piece stay as they are. Run `E2E_SKIP_SERVICES=1 scripts/e2e.sh test/e2e/reparse.js` for "只重新解析版面": the note about its cost, a failed parse, the whole paper, one page. The parsing service is simulated.

With the same PDFs, `E2E_SKIP_SERVICES=1 DEEPREAD_E2E_DIR=DIR scripts/e2e.sh test/e2e/tabFocus.js` checks the tabs of the user during background translation: none is selected for them, tabs that Zotero has not loaded yet can be translated and opened, and "stop all" followed at once by going on loses no paper.

With the PDFs of `node test/build-task-pdfs.mjs DIR`, run `E2E_SKIP_SERVICES=1 DEEPREAD_E2E_DIR=DIR scripts/e2e.sh test/e2e/taskWindow.js` to use the task window like a person: closing it and opening it with the button beside the sync button, ticking papers before a batch, filters, moving a paper to the front, stopping all and going on, menus that stay open while the rows change, the remembered size, messages above the card, no card over a reader tab, the comparison bar in a narrow window, and unsaved text in the review. The model is replaced inside Zotero.

With the PDFs of `node test/build-task-pdfs.mjs DIR` and a `node test/fake-faults.mjs --port 18866` of its own (it counts requests), run `E2E_SKIP_SERVICES=1 DEEPREAD_E2E_DIR=DIR E2E_LLM_URL=http://127.0.0.1:18866/v1 scripts/e2e.sh test/e2e/parallelQueue.js` to translate several papers at a time: the number set in the task window, one limit for the requests of all papers, more than 6 connections to one server, the same PDF twice, a service that refuses requests, and stopping all of them.

Start `node test/fake-faults.mjs --port 18866` and run `E2E_SKIP_SERVICES=1 E2E_LLM_URL=http://127.0.0.1:18866/v1 scripts/e2e.sh test/e2e/liveText.js` to check streamed replies over HTTP: a page that is being read fills up passage by passage, all of it is saved, a fast reply does not paint the page once per passage, stopping keeps what was complete, a service that does not stream still works, and closing the view in the middle is quiet. `test/translationSpeed.test.mjs` covers the stream itself: text and tool calls cut anywhere, refused, empty, broken and garbled streams.

Run `E2E_SKIP_SERVICES=1 scripts/e2e.sh test/e2e/splitDrag.js` to drag the line between the two panes with real mouse events: both pages fit their panes while dragging and afterwards, the place that is read stays, limits, Escape, double click, zoom, stacked panes, right-to-left, and Zotero's own split left as it was. It also checks that nothing is requested. The test generates its own PDF.

Run `E2E_SKIP_SERVICES=1 scripts/e2e.sh test/e2e/textSize.js` to check the size of the translated text: the default, the toolbar buttons, passages short of room, and the sizes read back from an exported PDF. The test generates its own PDF.

Run `E2E_SKIP_SERVICES=1 scripts/e2e.sh test/e2e/passageReview.js` for passages the model keeps getting wrong: the page is finished, the passage is marked 待核对, the status line jumps to it, and right-click takes the mark away. `test/e2e/backgroundView.js` opens and closes the comparison while the same paper is translated in the background. Both generate their own PDF.

Run `E2E_SKIP_SERVICES=1 scripts/e2e.sh test/e2e/outline.js` to make an AI outline in Zotero's sidebar with a stand-in model: failure, Stop, titles, jumps, reopening, and giving Zotero its own list back. Set `E2E_BOOK_DIR` and `E2E_BOOK` to run it on a real `<name>.pdf` with its parse in `<name>.items.json`.

Run `E2E_SKIP_SERVICES=1 E2E_PDF="$PWD/test/fixtures/reading/parallel.pdf" scripts/e2e.sh test/e2e/editions.js` to check the editions of a translation (`services/editions.js`) in Zotero's own database: old data, names, choice, a new edition, the task list and the outline sidebar. `REAL_DB=/path/copy.sqlite node test/editions.test.mjs` also lists the editions of a copied `deepread.sqlite`; the file is opened read-only.

Run `E2E_SKIP_SERVICES=1 E2E_TIMEOUT=110 scripts/e2e.sh test/e2e/editionSwitch.js` to use those editions in the reader, on a PDF the test makes itself and with a stand-in model that signs its answers: another model changes nothing on the page and sends nothing, missing passages are filled in, a retranslation is stopped and continued (in the reader and from the task list), editions are switched, hand corrections survive and can be taken back in every edition, a view is opened while a background run is still starting, Zotero ends in the middle of a retranslation, two tabs show different editions, and the plugin restarts.

Run `E2E_SKIP_SERVICES=1 E2E_EXTRA_XPI=/path/jasminum.xpi E2E_EXTRA_ID=jasminum@linxzh.com scripts/e2e.sh test/e2e/outlineJasminum.js` (Zotero 10 or 11) to check it beside the released Jasminum plugin, which hides Zotero's outline tab.

Run `E2E_SKIP_SERVICES=1 scripts/e2e.sh test/e2e/nativeComparison.js` to exercise both native PDF scroll containers, zoomed math, MathML, incremental full-paper translation and existing split restoration. The test generates its own 13-page paper.

For the packaged offline OCR worker, run `E2E_SKIP_SERVICES=1 scripts/e2e.sh test/e2e/rasterLabels.js`. The test draws a small raster chart, checks real OCR and the legend cache, compares its data pixels and reads the translated labels back from the exported PDF.

## 上游历史测试

以下命令包含已移除的精读、卡片和侧栏场景，仅供对照旧版，不是本版安装验收步骤。

```bash
npm test
python3 -E test/build-reading-fixture.py
python3 -E test/build-continuation-fixture.py
python3 -E test/build-layout-fixture.py
E2E_SKIP_SERVICES=1 E2E_PDF="$PWD/test/fixtures/reading/paragraph-layout.pdf" scripts/e2e.sh test/e2e/translationLayout.js
```

These fixtures do not require a downloaded demo dataset. End-to-end tests use isolated profiles under
`.test-profile/`; run them sequentially. The historical full-pipeline fixture remains available below for
reference comparisons.

Reading comfort and question-pane regressions (no external service calls):

```bash
E2E_SKIP_SERVICES=1 E2E_PDF="$PWD/test/fixtures/reading/typography.pdf" scripts/e2e.sh test/e2e/readingComfort.js
E2E_SKIP_SERVICES=1 scripts/e2e.sh test/e2e/questionsPane.js
```

These exercise explicit card folding, per-paper focus mode, source navigation, bounded card scrolling,
keyboard/focus behavior, note and question drafts, IME input, failed requests, narrow layouts and dark mode.
The question pane uses a local session stub inside the real Zotero DOM; the card tests use an isolated PDF reader.

Revisit flags, responsive section navigation and hover lookup:

```bash
E2E_SKIP_SERVICES=1 E2E_PDF="$PWD/test/fixtures/reading/typography.pdf" scripts/e2e.sh test/e2e/readingIssues.js
E2E_SKIP_SERVICES=1 E2E_PDF="$PWD/test/fixtures/reading/continuations.pdf" scripts/e2e.sh test/e2e/structureBar.js
python3 -E test/build-lookup-fixture.py
E2E_SKIP_SERVICES=1 E2E_PDF="$PWD/test/fixtures/reading/lookup.pdf" scripts/e2e.sh test/e2e/lookupUX.js
```

These use local source data and fixed results; they do not measure real reader learning outcomes.

Visual hierarchy and menus:

```bash
E2E_SKIP_SERVICES=1 E2E_PDF="$PWD/test/fixtures/reading/paragraph-layout.pdf" scripts/e2e.sh test/e2e/visualDesign.js
E2E_SKIP_SERVICES=1 E2E_PDF="$PWD/test/fixtures/reading/lookup.pdf" scripts/e2e.sh test/e2e/toolbarUI.js
```

These verify menu focus/lifecycle, scrolling and viewport bounds, a 200px rail at 18px text size,
theme installation across iframe boundaries, and effective colour contrast. Generated screenshots are UI fixtures.

## 1. Legacy demo fixture (git-ignored output in `test/fixtures/demo/`)

```
python3 test/build-fixture.py
```

Needs `.port-src/vibero/demo-paper-vibedb.json` and `demo-paper.pdf`. Produces `demo_content_list.json`
(MinerU-style content list, 99 items / 13 pages), `full.md`, `demo-paper.pdf` (import this PDF into Zotero) and
`mineru-result.zip` (files at the zip root + `images/` with 1x1 JPEG placeholders).

## 2. Fake servers

```
node test/fake-mineru.mjs [--port 18765]
node test/fake-openai.mjs [--port 18766] [--no-json-schema] [--delay-ms N]
```

- fake-mineru: self-hosted `POST /file_parse` (returns the zip), `GET /docs`, `GET /openapi.json`; official v4 emulation
  (`POST /api/v4/file-urls/batch` needs `Authorization: Bearer test-token`, `PUT /upload/b1`,
  `GET /api/v4/extract-results/batch/b1` goes waiting-file -> pending -> running x2 -> done, `GET /zip/b1`).
  Poll counter resets whenever a new batch is requested.
- fake-openai: `POST /v1/chat/completions`, `GET /v1/models`. Recognises page summary, author filter, article summary and
  outline prompts (zh and en) and returns valid JSON; anything else is a short markdown answer containing `$E=mc^2$` and
  `(p. 2)` (SSE when `stream: true`). `--no-json-schema` answers 400 (mentioning `response_format`) to `json_schema`
  requests, to test the fallback; `--delay-ms` delays each response. One log line per request.

## 3. 上游测试服务配置

- LLM: base URL `http://127.0.0.1:18766/v1`, model `fake`, API key anything.
- Parser, self-hosted: provider `selfhost`, URL `http://127.0.0.1:18765`.
- Parser, official: provider `mineru`, `parser.mineruBaseURL=http://127.0.0.1:18765`, token `test-token`
  (any other token gets `{code:-10002,msg:"token invalid"}`).
- Use the demo PDF `test/fixtures/demo/demo-paper.pdf` as the Zotero attachment.
