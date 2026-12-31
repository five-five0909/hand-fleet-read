> 安装约束：Zotero 10.0.10 要求 `applications.zotero` 包含 `id`、`strict_max_version` 和 `update_url`。手动更新版使用保留的 `.invalid` 域名，不指向原作者的更新源。不要直接运行历史发布脚本，它仍指向上游仓库。

# hand-fleet-read · 开发说明

运行时从 `addon/bootstrap.js` 加载 `addon/content/scripts/index.js`。实际装载的模块以 `MODULES` 为准。保留内部命名空间 `DeepRead`、旧插件 ID、偏好键和数据库名，避免用户升级后丢失配置。工具栏只注册双栏对照，旧的精读流水线、侧栏与划词功能不再注册。

## SQLite 数据结构

`services/store.js` 通过 Zotero.DBConnection 打开 `deepread.sqlite`。对照数据使用 `comparison_cache`，主键为 `(attachment_key, slot)`，另有 `fingerprint` 和 JSON 文本 `payload`。附件键由库 ID、下划线和附件 key 拼成。读取还要求 PDF.js 指纹相同。指纹不在主键里，同一附件同一槽位再次写入会替换原记录，不保存 PDF 的多个版本。没有指纹时，页面译文只在内存中合并。

| slot | 内容 |
| --- | --- |
| `page:<index>:<language>[:profile:<hash>]` | 从 0 开始的物理页译文；隔离模式带配置摘要。旧版为记录数组，重译后为带 generation 和 translations 的对象 |
| `terms:v1:<language>[:profile:<hash>]` | 全文术语，按目标语言和可选配置摘要区分 |
| `backup:page:<index>:<language>[:profile:<hash>]` | 最近一次重译前的非空页面记录；手动恢复后移除 |
| `parse:<layoutKey>` | 全文版面与回退状态 |
| `range-parse:<layoutKey>:<index>` | 选页解析结果，已映射回原文页序 |
| `mineru-download:<first>:<count>` | 可恢复下载的 MinerU 任务信息 |

`RangeParser.layoutKey` 对 PaddleOCR 使用服务名和编码后的识别模型名，其余服务使用提供方名称。默认译文槽位不区分翻译模型。启用缓存隔离后，接口地址、模型、温度、JSON 模式和提示词参与摘要；API Key 不参与。切换解析器本身不创建独立的翻译版本。

## 保存与恢复

1. `reader/parallelReader.js` 加载页面和已有记录。`services/parallelPage.js` 用原文、样式、位置和列表标记识别段落，再校验模型输入、受保护标记与上下文。旧数据仅在可校验时迁移。
2. `ParallelReader.checkpoint` 将已接受的记录交给 `Store.mergeComparisonTranslations`。事务内重新读取页面，按 identity 合并；旧版人工校译优先。中止不回滚已提交的批次。
3. 重译前可按页保存最新备份；恢复时创建新 generation 并拒绝迟到的旧请求。开启配置隔离后译文与术语槽位带模型、接口、温度和提示词的摘要；不包含 API Key。解析缓存仍共享。
4. `papers.user_state.translationScope` 保存图内文字、表格翻译开关。API Key 与 OCR Token 存储在 Zotero 偏好设置中，不应出现在示例、日志或测试夹具里。

构建用 `npm run build`。安装和缓存验证见[测试说明](../test/README.md)。

---

## 上游历史记录

以下保留原始设计和实验记录，涉及已移除的界面、旧版命令或旧版测试，不代表当前版本。现行功能以[使用说明](../README.md)和上文为准。

The independent 1:1 page reader uses `DeepRead.ParallelPage`, `ParallelTypeset`, and `ParallelReader`. The RetainPDF line breaker and fit primitives load on demand. Each rendered sheet shares one PDF.js viewport and raster. A canceled request cannot mark a partially translated page as complete. The `comparison_cache` table is keyed per attachment and slot, checked against the PDF fingerprint. The guided-reading agent was removed in v1.5.0. Existing SQLite columns and exported Zotero notes are not dropped during upgrades.

Shared interface tokens live in `styles/theme.css`; `ui.js` installs them independently in each document context. Rail styles live in `styles/rail.css`. Card action menus are reader-document portals with owner lifecycle cleanup and stable action IDs (`note`, `ask`, `more`); keep them out of the scrollable card DOM. Menu focus returns to the trigger on Escape, transfers to the summary for editing, and survives background owner rebuilds. Runtime shutdown removes themes and menus. See `docs/VISUAL_DESIGN.md` and `test/e2e/visualDesign.js`.

`userState.readingIssues` maps physical paragraph keys to `{id, originalKey, createdAt, quote, summary}` snapshots, independent of card grouping. `unmappedReadingIssues` retains unmatched snapshots on reparse. `Reading.carryState` requires unique normalized source text on both sides; do not reuse numeric paragraph IDs or collapse ambiguous old notes. Flags do not change notes, highlighting or AI requests. The questions pane keeps the local queue available when its AI module is disabled, preserving scroll and focus across updates. Native regression: `test/e2e/readingIssues.js`.

`userState.focusReading` is a per-paper, local display preference. It folds all non-current paragraph cards without changing `cards.keepOpen` or stored content. Compact cards open explicitly (not on hover); figure cards use `figureExpanded` / `figureCollapsed`. Paragraph headers expose keyboard toggles and each group member has its own source navigation action. Rail cards are height-bounded scroll containers with sticky headers; preserve their scroll position and action focus when rebuilding. Active summary/note/figure editors must not be replaced by background refreshes.

Question-pane drafts and reveal state are session-scoped; focus/selection are restored using stable control keys. IME composition postpones rendering, and a failed submission must not overwrite a newer draft. `questions.css` is loaded/unloaded alongside `panes.css`. Native regressions: `test/e2e/readingComfort.js`, `test/e2e/questionsPane.js`.

`translationLayout.js` captures source paragraphs/list items before soft-wrap normalization. `translationLayout.units` is the authoritative display contract, distinct from semantic point grouping. Keep it and `translationLayoutVersion` in compact/persisted paragraphs. Legacy repair precedes continuation detection; multi-unit and list content cannot be flattened by continuation joining. Explicit rail collapse uses `collapsed` / `dr-user-collapsed`, independent of density-driven compact cards. See `docs/TRANSLATION_LAYOUT.md`.

`services/continuations.js` nominates page/figure interruptions and requests semantic confirmation plus joint translation in batches of up to four candidate chains. `paragraph.continuation` holds `{lead, keys, translation, version}` on the lead and `{lead, version}` on followers; `continuationChecked` prevents repeated cache requests. Original paragraph IDs, points and rects stay intact. `Session.compactHierarchicalData` must retain these fields, typography and point importance_source. CardGroups can bridge visual blocks only for confirmed continuation metadata; explicit manual splits win. Legacy cache upgrades recover PDF source emphasis and cancel on rerun/clear.

Current reading-flow branch: `services/reading.js` owns goal definitions and safe carry-over of personal records on reparse; `userState.readingGoal`, `figureNotes`, `recallAnswers`, `highlightDensity` and `unmappedNotes` persist locally.

Current reading-flow branch: glossary, flashcards and code repository panels/services have been removed.
Their historical contracts below are retained as version history, not current runtime entry points.
Legacy SQLite columns/tables are preserved. New runtime helpers are `services/cardGroups.js` (AI/manual/
continuation grouping without rewriting paragraph keys) and `services/highlights.js` (sparse legacy fallback).
Current regression: `test/readingFlow.test.mjs` and offline `test/e2e/readingFlow.js`; research rationale:
`docs/READING_METHODS.md`. UI navigation opens cards explicitly; only source pointer clicks request toggling.

DeepRead is a separately maintained Zotero 7–11 plugin (bootstrapped, no build step for runtime code). Its reader
pipeline parses PDF structure, maps paragraphs to source positions, generates summaries and translations, and
renders reading aids in the PDF viewer. The current modules also include reading goals, evidence notes, structured
translation and AI chat. Service calls use the providers **the user configures with their own keys**.
Retained upstream code and design references are documented in `NOTICE.md` and the relevant file headers.

Primary test target: Zotero 10.0.6 at `~/.local/opt/zotero-10.0.6` (Gecko 140 / Firefox ESR 140 JS engine).

## Runtime code conventions (addon/content/scripts/**)

- Files are loaded with `Services.scriptloader.loadSubScript(url, scope)` in the order listed in
  `addon/content/scripts/index.js`. **No `import`/`export`, no `require`, no ES modules.**
- Every module attaches to the shared namespace object `DeepRead` (e.g. `DeepRead.LLM = {...}`,
  `DeepRead.Pipeline = class Pipeline {...}`). Do not declare top-level `const`/`let`/`class` names other than through
  `DeepRead.*` (top-level lexical names from different files share one scope and collide). Wrapping a file body in an
  IIFE is fine.
- Globals available in the scope: `Zotero, Services, Components, ChromeUtils, Cc, Ci, Cu, IOUtils, PathUtils, fetch,
  URL, URLSearchParams, TextDecoder, TextEncoder, Blob, FormData, AbortController, crypto, btoa, atob, structuredClone,
  setTimeout, clearTimeout, setInterval, clearInterval, console`. No `window`/`document` globals — get a document from
  the element you are given or `Zotero.getMainWindow()`.
- Files and dirs: use `IOUtils` / `PathUtils` (async). Zip reading: `nsIZipReader`
  (`Components.Constructor("@mozilla.org/libjar/zip-reader;1", "nsIZipReader", "open")`), files via
  `Zotero.File.pathToFile(path)`.
- Logging: `DeepRead.log(...)` (goes to Zotero debug output). User-facing strings: `DeepRead.t(key, args)`
  (`scripts/l10n.js`), add keys for both `zh` and `en`.
- Prefs: `DeepRead.prefs.get("llm.model")` etc. (keys under `extensions.zotero.deepread.*`, defaults in `addon/prefs.js`).
  Helpers `DeepRead.prefs.llmConfig({chat})` and `DeepRead.prefs.parserConfig()` return normalized config objects.
- Each file starts with a short header comment and `License: AGPL-3.0-or-later`. Code ported from Vibero keeps a note
  `Ported from Vibero (AGPL-3.0, a Zotero fork)`.
- Style: 2-space indent, double quotes in new code (ported code may keep its quoting), semicolons.
- Quick syntax check for any runtime file: `node --check <file>` (it is a script, not a module).

## Module contracts

### DeepRead.LLM — `scripts/services/llm.js`
OpenAI-compatible Chat Completions client (`POST {baseURL}/chat/completions`).

```js
DeepRead.LLM.complete({
  messages,              // [{role, content}]; content may be string or OpenAI content-parts array
  system,                // optional string, prepended as a system message
  responseFormat,        // optional: { type: "json_schema", json_schema: {name, strict, schema} } | { type: "json_object" }
  maxTokens, temperature, signal, timeoutMs, config, // config defaults to DeepRead.prefs.llmConfig()
}) → Promise<{ content: string, usage?: object, raw: object }>

DeepRead.LLM.stream({ messages, system, signal, config, temperature, maxTokens,
                      onDelta(deltaText, fullText) }) → Promise<string /* full text */>

DeepRead.LLM.testConnection(config?) → Promise<{ ok: boolean, message: string }>
DeepRead.LLM.isConfigured(config?) → boolean   // baseURL and model set (apiKey may be empty for local servers)
```
Rules:
- `config.jsonMode` (pref `llm.jsonMode`) decides what is actually sent when a caller passes `responseFormat`:
  `"json_schema"` → send as given; `"json_object"` → always send `{type:"json_object"}`; `"none"` → send nothing.
  If the server answers 400/422 and the body mentions `response_format`/`json_schema`/`json_object`, retry once
  downgraded (json_schema → json_object → none).
- Headers: `Content-Type: application/json`, `Authorization: Bearer <apiKey>` when apiKey is non-empty, plus
  `config.extraHeaders`.
- Errors: throw `Error` whose message contains the HTTP status number (the pipeline checks `message.includes("429")`),
  status text and up to 500 chars of the body; set `error.status`.
- Retries: network errors and 5xx → retry up to 2 times (1s, 3s backoff). 429 → honor `Retry-After` (cap 20s), up to
  3 retries, then throw. Never retry other 4xx.
- `content`: `choices[0].message.content` (string; if array of parts, join text parts). Strip a leading
  `<think>…</think>` block. If `content` is empty but `reasoning_content` exists, do not use reasoning as content.
- Streaming: SSE (`stream: true`), parse `data:` lines, `choices[0].delta.content`, stop on `[DONE]`; support abort.
- Default timeout 240 s for `complete`, none for `stream` (abort via signal).

### DeepRead.Parser — `scripts/services/parser.js`
```js
DeepRead.Parser.parsePDF({ filePath, attachmentKey, onStatus, signal })
  → Promise<{ resultDir: string, contentList: object[], markdown: string }>
DeepRead.Parser.testConnection(config?) → Promise<{ ok, message }>
DeepRead.Parser.isConfigured(config?) → boolean
```
- Providers (pref `parser.provider`): `"mineru"` = official mineru.net API v4 with the user's token;
  `"selfhost"` = MinerU FastAPI (`mineru-api`) or any compatible third-party deployment (`POST {selfHostURL}/file_parse`).
- `resultDir = await DeepRead.Store.resultDirFor(attachmentKey)`; empty it before writing; unzip the result there and
  flatten a single wrapping folder.
- `contentList`: parsed MinerU `*_content_list.json` (bbox values are per-mille 0–1000, top-left origin, `page_idx`
  0-based), then each item gets `id: <index>` added (`{ id: index, ...item }`).
- `markdown`: content of `full.md` (or the first `*.md`), "" if absent.
- `onStatus({ phase, message, extractedPages, totalPages })`, phases: `upload | queued | running | download | extract`.

### DeepRead.Store — `scripts/services/store.js` (done)
`getPaper(key)`, `savePaper(key, itemID, fields)`, `deletePaper(key)`, `getChat(key)`, `saveChat(key, messages)`,
`resultDirFor(key)`. Paper fields: `result_dir, language, content_list, hierarchical_data, article_summary,
block_mapping, sections, markdown, github_url, user_state`.

### DeepRead.Pipeline — `scripts/pipeline/pipeline.js` (+ `summaryManager.js`, `languages.js`, `responseFormats.js`)
PDF parsing, source alignment, LLM summaries and translation. Current extensions are described above; retained
upstream provenance and the original integration contract are recorded in `docs/PIPELINE_PORT.md` and `NOTICE.md`.

### Reader integration, panes — `scripts/reader/*`, `scripts/panes/*`
Owned by the lead; not part of delegated tasks.

## Item pane / Fluent IDs (locale/<lang>/deepread.ftl)
Section headers use `.label`, sidenav buttons and section buttons use `.tooltiptext`:
`deepread-pane-summary-header`, `deepread-pane-summary-sidenav`, `deepread-pane-outline-header`,
`deepread-pane-outline-sidenav`, `deepread-pane-chat-header`, `deepread-pane-chat-sidenav`,
`deepread-section-button-regenerate`, `deepread-section-button-clear-chat`.

## Testing
- Offline fixtures: `test/fixtures/` (demo paper + MinerU-style content list rebuilt from Vibero's demo data).
- Fake services: `test/fake-openai.mjs` (OpenAI-compatible), `test/fake-mineru.mjs` (MinerU `/file_parse`).
- A separate Zotero profile + data dir is used for testing; never touch the user's real profile
  (`~/.zotero` → `~/Applications/Zotero/profile`) or data dir (`~/Applications/Zotero/data`).

## Zotero 10 / Gecko 140 gotchas (learned the hard way)
- `applications.zotero.update_url` and `strict_max_version` are **required**; otherwise the add-on is rejected
  silently and a sideloaded XPI is deleted from the profile.
- Developer proxy files (a text file with the source path) are detected but never installed; sideload a built XPI.
- Zotero starts plugins sequentially and awaits each `startup()`; never block startup on long work.
- The bootstrap sandbox has no `console`; `bootstrap.js` injects a shim (verbose logs need pref `deepread.debug`).
- `Services.parserUtils` is gone; use `Cc["@mozilla.org/parserutils;1"].getService(Ci.nsIParserUtils)`.
  HTML fragment parsing is unavailable in the XHTML main window: sanitize → DOMParser → importNode.
- Values resolved from content promises come back as Xrays: pdf.js getters (`page.view`, `getViewport`) are
  invisible until you `.wrappedJSObject` them. Clone arguments into content with `Cu.cloneInto`.
- Listeners added by privileged code to content nodes ignore untrusted (synthetic) events.
- Close `Zotero.DBConnection`s on app quit (`Zotero.addShutdownListener`): a non-empty `-wal` makes Zotero run a
  blocking integrity check with a progress popup on the next start.
- Preference-pane scripts run before the pane fragment is inserted; Zotero then dispatches a non-bubbling
  `load` event on the pane root (listen in the capture phase).

## v0.2 contracts

### Session additions (`reader/session.js`, owned by the lead — use, don't edit)
- `session.flashcards` (array or null until loaded), `await session.loadFlashcards()`,
  `await session.saveFlashcard(card)` → saved card (upsert), `await session.deleteFlashcard(id)`,
  `await session.navigateToFlashcard(card)`, `session.flashcardContext(pageIndex)` → `{ title, abstract, pageText }`.
  Emits `"flashcards"` (payload `{ id }`) after every change.
- `session.githubRepo` ("owner/repo" or null, persisted in papers.github_url), `await session.setGitHubRepo(fullName|null)`
  (emits `"github"`), `await session.paperText(maxChars)` → abstract + parsed text (or Zotero full-text cache).
- `session.askAI({ text, pageIndex })` quotes text into the chat pane; `session.reader.navigate(location)`.
- Pane renderers: `DeepRead.Panes.renderers.<kind> = (ctx) => {}` with `ctx = { body, doc, session, event, h }`.
  Events: `change | progress | ask | chat | chat-delta | flashcards | github`. Return early for events you don't need
  (re-rendering on every progress tick destroys input focus). `h(tag, props, ...children)` = `DeepRead.util.h`.
  Shared helpers: `DeepRead.Markdown.render(doc, text, contextEl)` → sanitized fragment (marked + KaTeX),
  `DeepRead.Markdown.wireLinks(container)`, `DeepRead.Panes.reportError(session, error)`, CSS classes in
  `content/styles/panes.css` (`dr-pane`, `dr-muted`, `dr-error`, `dr-empty`, `dr-primary-button`, `dr-link-button`,
  `dr-clickable`, `dr-markdown`, `dr-chip`). Put new pane CSS in your own stylesheet file and tell the lead.

### DeepRead.Flashcards — `services/flashcards.js`
Card: `{ id, pageIndex, rects: [[x1,y1,x2,y2]] /* PDF coords */, quote, question, answer, color, source:
"selection"|"paragraph"|"manual", createdAt, updatedAt }` (ISO strings).
```js
await DeepRead.Flashcards.init()                 // CREATE TABLE IF NOT EXISTS flashcards (... ) on DeepRead.Store.db
await DeepRead.Flashcards.list(attachmentKey)    // → cards in reading order (DeepRead.Flashcards.sort)
DeepRead.Flashcards.sort(cards)                  // pageIndex asc, then top (max y) desc, then createdAt
await DeepRead.Flashcards.save(attachmentKey, card) // upsert; assigns id "fc_<12 hex>" and timestamps; returns card
await DeepRead.Flashcards.remove(attachmentKey, id)
await DeepRead.Flashcards.generate({ quote, context, signal })  // → { question, answer } via DeepRead.LLM (JSON)
await DeepRead.Flashcards.answer({ question, quote, context, signal }) // → markdown answer string
await DeepRead.Flashcards.exportToNote(parentItem, cards, { title }) // → new child note (HTML) in Zotero
```
`context` = `session.flashcardContext(pageIndex)`; answer language = `DeepRead.PARSE_LANGUAGES[DeepRead.prefs.language()]`.

### DeepRead.GitHub — `services/github.js`
```js
DeepRead.GitHub.parseRepo(urlOrFullName)   // → { owner, repo, fullName, url } | null
DeepRead.GitHub.findReposInText(text)      // → [{ fullName, url, count, firstIndex }] most relevant first
await DeepRead.GitHub.search(title, { signal })  // → [{ fullName, url, description, stars, language, updatedAt }]
await DeepRead.GitHub.getRepo(fullName)    // → { fullName, url, description, stars, forks, language, license, updatedAt, defaultBranch, topics, homepage, archived }
await DeepRead.GitHub.getReadme(fullName)  // → { markdown, htmlURL } | null
await DeepRead.GitHub.listDir(fullName, path = "", ref)   // → [{ name, path, type: "file"|"dir", size }]
await DeepRead.GitHub.getFile(fullName, path, ref)        // → { text, size, truncated, binary, htmlURL }
```
Optional token pref `github.token` (Bearer). Errors name the step, include status; rate limit → message with reset time.

### DeepRead.DeepWiki — `services/deepwiki.js`
Client for DeepWiki's public MCP server (pref `deepwiki.endpoint`, default `https://mcp.deepwiki.com/mcp`):
`callTool(name, args, { signal })` → text; `readWikiStructure(fullName)`, `readWikiContents(fullName)`,
`askQuestion(fullName, question, { signal })`. Handles MCP initialize/session id and JSON or SSE responses.

## v0.3 parser providers (lightweight / local)

`DeepRead.Parser.parsePDF` dispatches on pref `parser.provider`:
`"builtin"` (new default) | `"grobid"` | `"mineru"` | `"selfhost"`. Every provider must return a **MinerU-style
content list**: items in reading order, each `{ type: "text"|"image"|"table"|"equation", text?, text_level? (1 for
titles/headings), bbox: [x0, y0, x1, y1] (per-mille 0–1000 of the page box, TOP-LEFT origin), page_idx (0-based) }`;
images `{ type:"image", img_path:"", image_caption:[...], image_footnote:[] }`, tables `{ type:"table", img_path:"",
table_caption:[...], table_body:"", table_footnote:[] }`, equations `{ type:"equation", text, text_format:"latex"|"text" }`.
Headers, footers, page numbers and marginal stamps (e.g. the rotated arXiv id) are omitted. `Parser` adds `id`.
Per-mille conversion from a PDF rect `[x1,y1,x2,y2]` (bottom-left origin) on a page with view box `[vx0,vy0,vx1,vy1]`:
`x = (X - vx0) / (vx1 - vx0) * 1000`, `y = (vy1 - Y) / (vy1 - vy0) * 1000` (so y0 comes from the rect's top).

### DeepRead.TextLayerParser — `services/textLayerParser.js` (provider "builtin", no service)
```js
await DeepRead.TextLayerParser.parse({ pdfApp, onStatus, signal }) // → { contentList, markdown }
DeepRead.TextLayerParser.buildContentList(pages)                    // pure function (unit-testable)
//   pages = [{ pageIndex, viewBox: [x0,y0,x1,y1], chars: [...] }] as returned by pdfApp.pdfDocument.getPageData
```
`pdfApp` is the session's pdf adapter (`pdfDocument.numPages`, `pdfDocument.getPageData({pageIndex})` → `{ chars,
viewBox }`). Chars (Zotero's structured text): `{ c, u, rect:[x1,y1,x2,y2], fontSize, fontName, bold, italic, baseline,
rotation, spaceAfter, lineBreakAfter, paragraphBreakAfter, inlineRect }`, in reading order (columns handled).

### DeepRead.GrobidParser — `services/grobidParser.js` (provider "grobid", local Docker service)
```js
await DeepRead.GrobidParser.parse({ filePath, config, onStatus, signal }) // → { contentList, markdown }
DeepRead.GrobidParser.teiToContentList(teiXmlString, { DOMParser })       // pure function (unit-testable)
await DeepRead.GrobidParser.testConnection(config)                        // → { ok, message }
```
Config: `parser.grobidURL` (default `http://127.0.0.1:8070`). `POST {url}/api/processFulltextDocument` with
`teiCoordinates` for head, p, s, figure, formula, title; page sizes from `<facsimile><surface>`.

v0.4–v0.5 (ReadFlow client, built-in full-document translation, translated-PDF export) were removed in v0.6; see git tag v0.5.0.

## v0.6: reading interactions

- **Hover → in-place translation.** `overlay._setHover(p)` draws the outline at once and, after
  `TRANSLATION_DELAY` (160 ms) on the same paragraph, sets `overlay.trPara = p` and paints the paragraph's point
  translations (`_paragraphTranslation`) over its bbox (`.dr-translation`, transient sublayer). Layout comes from
  the paragraph's own line rects (`_lineMetrics`: rects on one line merged; font size = median line-box height,
  line height = median line pitch, first-line indent), shrunk together only when the text overflows. Text goes
  through `DeepRead.Overlay.inlineMarkdown(doc, text)` (marked + KaTeX, sanitized), so `$…$` renders; KaTeX CSS is
  injected into the PDF and reader documents. Titles (`paragraphType === "title"`) are bold, left-aligned.
  Original instead of translation when: Alt is held (`altDown`), pref `view.translationPopup` is off, the
  paragraph is an equation, or it was pressed / drag-selected (`_suppressPara`, cleared when the pointer leaves it).
- **Click → open the card.** Capture-phase `pointerdown`/`pointerup` on the PDF window; a press that moved
  < `CLICK_SLOP` px, without modifiers, not on a link, calls `overlay.openParagraph(p | null)`:
  rail active → `rail.openParagraph(p)` (sets `rail.focusKey`; `rail.isOpen(key)` = expanded or focused; the card
  gets `.dr-open`, is never compact, is stacked anchored at its paragraph — cards above stack upwards — and the
  PDF scrolls so the card is fully visible: `_revealFocus`). Rail off → the floating card is shown and pinned
  (`overlay.cardPinned`) until a blank click or scroll. A click on blank page area closes.
- Synthetic events don't reach these privileged listeners; `test/e2e/interact.js` calls the handlers directly.
- Split rails: a page uses the left rail only if it has narrow body-text blocks on both halves
  (`rail._isTwoColumn`), so headings on one-column pages stay on the right.
- Reader toolbar and in-place updates: the reader dispatches `renderToolbar` only when its toolbar mounts
  (CustomSections effect), and `registerEventListener` does not re-dispatch for open readers. After an
  in-place update (auto-update / 检查更新) open tabs kept the previous version's buttons, wired to unloaded code.
  `Toolbar.register` therefore draws a fresh toolbar into every open reader (`div.end > div.custom-sections`,
  replacing any older `.deepread-toolbar`), and `Toolbar.unregister` (shutdown) removes ours.
  Test: `E2E_BASE_XPI=<released.xpi> E2E_UPDATE_XPI=<new.xpi> scripts/e2e.sh test/e2e/upgrade.js`;
  `test/e2e/restart.js` covers disable/enable.

## v0.7: cards built around the AI explanation

- `DeepRead.Explainer` (`services/explainer.js`): per-page batches → `{"explanations":[{key, explanation}]}`; keys
  `p_<page>_<para>`; `eligible()` = text / text_with_equation ≥ 40 chars. Stored in `papers.explanations`
  ({ key: { text, at } }, column added by a migration in `Store.init`). Session: `explanations`, `explaining`,
  `explainAll({ only })` (auto after `run()` unless pref `cards.autoExplain` is false; `onPage` fills cards
  progressively), `explainParagraph(key)` (card "讲", and on open when missing), `missingExplanations()`.
- Card order: summary · explanation (Markdown + KaTeX) · key points · folded translation (`▸ 译文`, default from
  pref `cards.translationOpen`, per-card flips in `rail.trToggled`) · 我的理解 · attached flashcards.
- Sizing: CSS vars `--dr-rail-width` / `--dr-card-font` from prefs `view.railWidth` (200–520) / `view.cardFontSize`
  (10–18), updated live by pref observers; `.dr-resize` drag handle on the rail edge facing the PDF; −/+ rows
  in the ▾ menu. Card CSS sizes are in em so everything scales with the font.
- Hover translation is now a panel below the paragraph (above when the page has no room), paragraph outlined.
- Chat: system prompt gets "# Paragraph blocks" (label `[p. 3 ¶2]`, summary, AI explanation, reader's note; ≤30% of
  `chat.maxContextChars`); quotes from cards carry `block`. `linkPageRefs` links `p. 3 ¶2` →
  `session.openBlock(page, para)`. `DeepRead.ChatPane.systemPrompt(session)` is exposed for tests.
- e2e: `test/e2e/cards.js`.

## v0.8: feature modules, roles, section bar, figure cards, three channels

- **Modules** (`reader/modules.js`). `DeepRead.Modules.LIST` = cards / hoverTranslation / highlights / structureBar /
  figureCards, each backed by a global pref (`view.*`). Effective state: `session.userState.modules[key]` (per-paper
  override, saved with the user state) if boolean, else the pref. `Modules.set(session, key, value, "paper"|"default")`
  — "default" writes the pref and drops this paper's override. Everything that draws asks `Modules.enabled(session, key)`;
  `session.applyModules()` pushes the state to overlay / rail / structure bar and emits `"modules"`. New modules
  (v0.9: question-led reading, hover check, skim layers) are added to `LIST` and nothing else in the toolbar.
- **Toolbar 「功能 n/m ▾」** (`reader/toolbar.js`, `openMenu`): scope switch 仅本文 / 设为默认, one
  `.dr-feature[role=menuitemcheckbox]` row per module (re-renders in place, menu stays open), card font / width rows,
  then 重新精读 · 生成 AI 讲解 · 显示隐藏的卡片 · 设置 · 删除本文精读结果.
- **Paragraph roles.** The explainer asks for one role per paragraph (`Explainer.ROLES`: background, gap, prior,
  contribution, method, result, limitation; unknown values dropped). `explanations[key] = { text, role, at }`;
  `session.paragraphRole(key)`. Cards: `.dr-para[data-role]`, a `.dr-role` pill (`Rail.roleLabel`), tinted
  `.dr-phead`, importance dot; compact cards show `.dr-badges` (闪卡 N / 理解).
- **Section bar** (`reader/structureBar.js`, `services/structure.js`). `Structure.sections(contentList)` →
  `[{ id, title, label, number, role, start, end }]` with `start`/`end` as fractional page positions
  (page index + y‰/1000); roles front / intro / background / method / experiment / discussion / references /
  appendix. The bar is `#deepread-bar` in the reader document at `top: 41px` (under the toolbar); while it is shown,
  `body.deepread-has-bar` moves `#split-view` to `top: 71px`. Segment flex = section length; read part drawn as a
  hard-stop gradient from `userState.readUpTo` (max position seen at 85% of the viewport). "Current" uses a reading
  line 20% down the viewport. Click scrolls `viewerContainer` so the heading sits 24 px below the top —
  `reader.navigate({position})` would centre it.
- **Figure cards** (`services/figures.js`). `Figures.list(contentList)` → `{ id: "fig_3"|"tab_I", kind, label: "图 3",
  title, caption, pageIndex, bbox }`; `Figures.mentions(figures, contentList)`; `Figures.explain(figures, {…})` →
  `Map(id → { title, steps: [{ text, panel }] })`, stored in `papers.figure_guides`. Session: `figures()` (cached),
  `figureMentionCount(id)`, `figureGuide(id)`, `explainFigures({ force })` (after `run()` when the module is on, and once
  lazily from the rail). Rail items `g_<id>` (`kind: "figure"`) anchored at `overlay.permilleRect(page, bbox)`: label,
  title, mention count, a thumbnail copied from the rendered page canvas (`_drawThumb`, redrawn on `pagerendered`),
  numbered steps. Clicking a paragraph that mentions the figure (`Rail.figureMention`) links the card and highlights
  the step for the mentioned panel.
- **Parser fallback.** For any provider other than builtin, a non-abort failure reports status "fallback" and
  reruns with the built-in text layer (`{ …result, fallback: true }`).
- **Settings.** ① 精读 API — provider profiles in the CC Switch style: `llm.profiles` (JSON list of
  `{ id, name, preset, baseURL, apiKey, model, chatModel, jsonMode, temperature, concurrency, extraHeaders }`) and
  `llm.activeProfile`; the active profile is mirrored into the flat `llm.*` prefs, which the runtime keeps reading
  (`prefs.profiles()` / `activeProfile()` are read-only helpers). ② 文档解析 — radio cards over `parser.provider`.
- e2e: `test/e2e/v08.js` (fallback, roles, bar + jump, figure card, refreshed cards, 功能 menu scopes).

## v0.8.1: reading feedback

- **Hover translation** (`overlay._drawTranslation`): the panel has the paragraph's width and (min-)height; its font
  scale is binary-searched in `FIT_MIN`–`FIT_MAX` × the original's line-box size so the text fills the box (cached per
  paragraph and page width in `overlay._trFit`). On a two-column page (`overlay.isTwoColumn(page)`, moved here from the
  rail) a narrow paragraph's panel is mirrored into the other column at the same top (`data-side` right/left); otherwise
  below/above as before.
- **Merged cards.** `Explainer.explainPages(…, { group })` (session passes pref `cards.groupParagraphs`) lets the model
  return `{"cards":[{keys, role, title, explanation}]}`; keys of a card are consecutive within a page batch (≤ 4).
  Result: Map(lead → text) + `.roles` (all members), `.groups` (lead → keys), `.titles`; `onPage(page, map, roles,
  { groups, titles })`. Session stores `explanations[lead] = { text, role, at, members, title }` and
  `explanations[member] = { lead, role, at }` (`_storeExplanations`); `groupLead(key)`, `groupMembers(key)`,
  `groupTitle(key)`, `groupLabel(key)` ("p. 3 ¶2–4"). The rail makes one item per lead (`item.members`), skips
  followers, opens the lead for a click on any member, outlines all members on hover (`overlay.outlineParagraphs`).
  `explainParagraph(key)` re-explains a merged card as a group (`explainAll({ only: members })`). Chat blocks list a
  merged card once under its range label.
- **Keep open** (pref `cards.keepOpen`, default true): `rail.openParagraph` moves the previously focused card into
  `rail.expanded`; a blank click no longer folds it. `rail.collapseAll()`, `rail.openCount`.
- **Highlighter** (pref `highlight.colors`, JSON list of 1–6 "#rrggbb"; `prefs.highlightColors()` /
  `setHighlightColors()`): point level 1 = none, level n ≥ 2 = colour n−1 (beyond the list: last colour);
  `session.nextPointLevel(point)` cycles back to 1 after the last colour; `session.levelColor(level)`. Cards set
  `li.dr-hl` + `--dr-hl`; PDF rects use the colour at `HIGHLIGHT_ALPHA`. The session observes the pref and redraws.
- **Folding rails** (prefs `view.railCollapsedLeft/Right`): `.dr-collapse` button per rail, `.dr-collapsed` = 24 px
  strip (click to unfold); `_layout` skips folded sides.
- **Figures** (`Figures.list`): visual types image/table/chart/figure; caption = first line in any caption field
  (`image_caption`, `table_caption`, `chart_caption`, `img_caption`, `caption`) that starts like a caption, earlier
  lines are panel labels; uncaptioned parts within `MERGE_GAP` (30‰) join the nearest captioned figure (repeated, so
  rows of panels chain); leftover clusters try a nearby caption text block; unused caption text blocks become
  `captionOnly` figures (no thumbnail). Cards carry `data-kind` figure (amber) / table (teal).
- e2e: `test/e2e/v081.js` (needs `E2E_PARSER=builtin E2E_PDF2=<two-column pdf>`).

## v0.9: skim layers, hover lookup, question-led reading

Three more entries in `DeepRead.Modules.LIST` (prefs `view.skim`, `view.lookup`, `view.questions`).

- **Skim** (`services/skim.js`, pure): `Skim.tiers(hierarchicalData, { role })` → `{ tier: Map(key → key|normal|minor),
  keyPoints }` from the paragraph role (weights in `ROLE_WEIGHT`, no role = neutral) plus the LLM point importance
  bonus; references / acknowledgements are minor; titles, equations, figures get no tier. `readingTime(paragraphs,
  { tier, mode })`, `nextKey/prevKey(entries, from)`. Session: `skimDepth` (per paper in `userState.skimDepth`, default
  pref `skim.depth`), `setSkimDepth()` (emits "skim"), `skimTiers()` (cached until change / explanations).
  Overlay `_renderPage` draws `.dr-dim` (minor; all text in margin mode, `.dr-dim-strong`) and `.dr-keyline` under the
  key points; the rail folds minor cards (all in margin mode). The section strip hosts the depth switch, reading time
  and "next key" (`structureBar.goKey(±1)`, keys N / Shift+N in the PDF window); the strip shows when either the
  section bar or skim is on.
- **Lookup** (`reader/lookup.js`, `services/references.js`, `services/glossary.js`): `DeepRead.Lookup` per session
  listens to pointermove in the PDF window, after a 280 ms dwell reads the page's chars
  (`pdfDocument.getPageData` → `{ u, rect, spaceAfter, lineBreakAfter }`), rebuilds the line under the pointer
  (`Lookup.lineAt`) and classifies the text at the offset (`find`): citation (`References.citationAt` + `resolve`
  against `session.references()`), figure/table reference (→ `session.figures()`), term (`Glossary.termAt`), symbol
  (`Glossary.matchSymbol` on the non-space run). Popover `.deepread-lookup` in the reader document; library match
  via `Lookup.findInLibrary(ref)` (DOI, then title) with "open" → best attachment. `References.list(contentList)` reads
  `ref_text` items (new MinerU) or the text after the References heading (split on "[n]" / numbered starts).
  Glossary: one request after the deep read (`session.buildGlossary()`, column `papers.glossary`).
- **Questions** (`services/questions.js`, `panes/questionsPane.js`): `Questions.generate({ blocks, … })` answers the
  five standard questions with block keys; `ask(question, …)` for the reader's own. Session: `questions = { items:
  [{ id, question, answer, keys, custom? }] }` (column `papers.questions`), `generateQuestions()` (waits for the
  explanations after a run), `askQuestion()`, `removeQuestion()`, `questionsForKey(key)` (card badges `.dr-q`),
  `questionReached(q)` (all answer paragraphs above `userState.readUpTo`), `questionProgress()`. The strip draws
  `.dr-qmark` per question; the toolbar shows `.dr-questions-button` ("问题 n/m", opens the section). The strip keeps
  tracking `readUpTo` even when it is hidden, while the questions module is on, and emits "questions" when the
  reached count changes. Pref `questions.hideAnswers` hides answers until reached.
- `session._autoGenerate()` writes the glossary / questions once per session for papers read before v0.9 and after
  every deep read (flags reset by `run()` / `clearResults()`); `blocks()` is the shared prompt input.
- Store: columns `questions`, `glossary` (migration loop in `Store.init`).
- e2e: `test/e2e/v09.js` (`E2E_PARSER=builtin`, so the demo paper's references are parsed from the PDF).

## Translation tasks

`services/batchQueue.js` holds the list and runs it, `reader/taskUI.js` shows it (window `content/tasks.xhtml`, card,
prompts, dialogs). States and their exits are listed at the top of `batchQueue.js`.

- **Tabs**: `openQuietly()` opens a paper with `openInBackground` (that is the name of the option; Zotero ignores `background`), so
  nothing has to be selected back. `Zotero.Reader.open()` selects an unloaded tab and returns `undefined`: after a restart all tabs are
  like that. In the background such a tab is filled in place like Zotero does it; `openAndCompare` waits for its reader.
- **A stopped run ends later than its task**: `nextTask()` passes over a paper that still has an entry in `runs`.
- **Ways to the window**: `TaskUI.addButton(win)` puts `#dr-tasks-button` into Zotero's own box for closed progress windows
  (`#zotero-pq-buttons`, beside the sync button), shown while the list is not empty. Do not store references on that node:
  `toolbarbutton` has an `icon` property of its own. The card (`renderCard`) steps aside for the window, for reader tabs and for the
  prompt of a single failed paper. Prompts, toasts and the card are children of `.dr-task-dock`.
- **Rows are updated in place** and `setActions` keeps every button that is still wanted: a waiting paper that moves up
  loses one button, and rebuilding the rest closed the menu opened from it.
- **What a paper says**: `onStatus(text, { step: true })` is ordinary progress and only a tooltip while pages are translated;
  without `step` it is a remark (a retry) that stays readable for `TIMES.said`. `timeLeft()` divides the pages left by the pace of the
  last 60 pages that were not in the cache; it is 0 (nothing is shown) after a pause and until 6 pages took 45 s.
- **Comparison bar**: `foldBar()` gives the least used buttons the class `dr-folded` until the bar fits into one row. They stay in the
  document; `openMore()` lists them and clicks them. Use `focusControl(button)` to give the focus back.
- **Requests** of a task pass its `gate` (`translationTransport(limit, signal, gate)`): `wait()` holds the page loop while the
  queue is paused, `begin()/end()` take and return a place in the pool that all papers of the queue share, and count
  for the "waiting for the model" line and the stall check. The pool never exceeds `llm.concurrency` and serves the paper
  that was started first. A 429 halves it (`slower`), 10 s without one adds a quarter.
- **Several papers** (`tasks.parallel`, 3 by default). Six papers of 9-15 pages, a model of the usual speed, 64 requests: 121 s one
  after the other (18 requests in use on average), 71 s with 2, 57 s with 3, 53 s with 5, 49 s with 8; memory at most 1.4, 1.6, 1.8,
  2.5 and 2.3 GB. Pages of figures share the OCR workers, exports run one at a time, and a second entry with the same PDF waits
  for the first (`alone`). When the queue is held, the other runs finish the requests under way and go back to the queue
  (`requeue`): they would go on with the old settings.
- **Connections**: Gecko opens 6 to a server, and over HTTP/1.1 (`http://`, or no ALPN) each carries one request.
  `LLM.allowConnections` raises that in the default branch while the plugin runs.
- **Pause between requests, not between pages.** Simulated with 4 pages side by side and 8 requests at a time: 0 more
  requests after a pause and quiet after 7 s, against 34 more requests and 34 s when only the page loop waits.
- **Time limits** (`TIMES`): opening took 0.6 s for both a 4 page and a 1500 page PDF, so 60 s is generous. The stall limit
  (300 s) must stay above the 240 s limit of one request.
- **Complete or not** comes from the slot `status:<language><suffix>` = `{ count, pages: { index: passages | false } }`,
  written after each page (`Store.markPages`). Comparing parsed blocks with saved passages on demand is as fast (500 papers
  in 0.27 s either way) but wrong: the built-in parser stores no layout, and blocks are not passages. Without the
  slot (older versions, other computers) a paper is "to verify"; running it once fills it in without model calls.
- **The tab** a run reads from is pinned (`pin(reader)`): `Zotero_Tabs.unload` passes over it (Zotero keeps 3 or 5 PDF tabs
  and unloads the rest on every tab change; `timeUnselected` cannot protect a tab, the selected one has none and upsets the
  sort) and its docShell stays active (PDF.js draws one step per animation frame, which Gecko makes rarer and rarer in the
  background: 46 pages of a 227 page book after 82 s and almost at a standstill, against 91 pages after 87 s). If the tab goes
  anyway (`isGone`), pages already read are finished, then the paper is opened again. Promises from a closed PDF window
  never settle; `Session._gone` rejects instead.
- **Errors** are put into words only in `util.describeError` (`hold` = every paper would fail) and `util.errorDetail`
  (redacted original).
- Tests: `test/taskQueue.test.mjs`; `test/e2e/taskQueue.js`, `test/e2e/parallelQueue.js`, `test/e2e/taskWindow.js` (no server needed) and `test/e2e/tabUnload.js` with `node test/build-task-pdfs.mjs DIR` (`DEEPREAD_E2E_DIR`) and
  `node test/fake-faults.mjs --port N` (`E2E_LLM_URL=http://127.0.0.1:N/v1`).
