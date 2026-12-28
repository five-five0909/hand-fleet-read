/* Map translated source units to physical PDF frames for the facing-page reader.
 * License: AGPL-3.0-or-later */
(function () {
  const visual = new Set(["image", "figure", "chart", "table"]);
  const protectedTypes = new Set([...visual, "equation", "interline_equation", "formula", "code", "code_block"]);
  const prose = new Set(["text", "title", "list", "text_with_equation", "ref_text", "header", "footer", "footnote", "page_footnote", "caption", "algorithm_step", "table_label", "figure_label", "formula_note", "code_comment"]);
  const normalized = text => DeepRead.ParallelInline.geometryText(text);
  const valid = (r) => Array.isArray(r) && r.length === 4 && r.every(Number.isFinite) && r[2] > r[0] && r[3] > r[1];
  const union = (rects) => rects.length ? DeepRead.Overlay.unionRect(rects) : null;
  const glyphText = (c) => c.u ?? c.c ?? "";

  function fromPermille(rect, view) {
    if (!valid(rect)) return null;
    const w = (view[2] - view[0]) / 1000, h = (view[3] - view[1]) / 1000;
    return [view[0] + rect[0] * w, view[3] - rect[3] * h, view[0] + rect[2] * w, view[3] - rect[1] * h];
  }

  function inside(rect, x, y, pad = 0) {
    return rect && x >= rect[0] - pad && x <= rect[2] + pad && y >= rect[1] - pad && y <= rect[3] + pad;
  }

  function charactersIn(rect, chars) {
    if (!rect) return [];
    return chars.filter((c) => valid(c.rect) && inside(rect, (c.rect[0] + c.rect[2]) / 2, (c.rect[1] + c.rect[3]) / 2, 1));
  }

  function match(chars, source) {
    const needle = normalized(source);
    if (!needle) return [];
    const printed = normalized(chars.map(glyphText).join(""));
    if (printed === needle) return chars;
    const exact = DeepRead.Typography.match(chars, source);
    if (exact) return exact;
    // PDF accents and inline TeX often differ in their Unicode spelling. Only
    // take the entire *bounded* run when both ends and its internal text agree.
    if (
      needle.length < 24 ||
      Math.abs(printed.length - needle.length) > Math.max(4, needle.length * 0.1) ||
      !printed.startsWith(needle.slice(0, 5)) ||
      !printed.endsWith(needle.slice(-5))
    )
      return [];
    const chunks = new Map();
    for (let i = 0; i + 4 <= printed.length; i++) {
      const q = printed.slice(i, i + 4);
      chunks.set(q, (chunks.get(q) || 0) + 1);
    }
    let common = 0;
    for (let i = 0; i + 4 <= needle.length; i++) {
      const q = needle.slice(i, i + 4),
        count = chunks.get(q) || 0;
      if (count) {
        common++;
        chunks.set(q, count - 1);
      }
    }
    return (2 * common) / (printed.length + needle.length - 6) >= 0.86 ? chars : [];
  }

  const TEX = /\$\$[\s\S]*?\$\$|\$[^$\n]*\$|\\\([\s\S]*?\\\)/gu;

  const grams = (text) => { const list = []; for (let i = 0; i + 4 <= text.length; i++) list.push(text.slice(i, i + 4)); return list; };
  const share = (list, text) => list.filter((gram) => text.includes(gram)).length / Math.max(1, list.length);
  /** Letters and digits as printed: formulas count with their letters, not with the names of their commands. */
  const spelled = (source) => normalized(source.replace(/\\(?:[a-zA-Z]+|.)/gu, " "));

  /** Do these printed characters carry this text? The parser read it in this frame, so the question is only
   *  whether the frame holds something else as well, or just the first part of the text. */
  function carries(chars, source) {
    const printed = normalized(chars.map(glyphText).join("")), whole = spelled(source), prose = source.replace(TEX, " ");
    const words = (text) => (text.replace(/[-‐]\n/gu, "").normalize("NFKC").match(/\p{L}{4,}/gu) || []).map(normalized);
    const strange = words(glyphStream(chars).text), known = strange.filter((word) => whole.includes(word)).length;
    if (strange.length && known / strange.length < 0.72) return false;
    const letters = normalized(prose);
    if (letters.length < 12) return printed.length >= 3 && printed.length <= whole.length * 1.5 + 6 && words(prose).every((word) => printed.includes(word));
    // Nearly all that is printed belongs to the text, but much of the text is not printed here: it goes on elsewhere.
    return share(grams(letters), printed) >= (share(grams(printed), whole) >= 0.85 && printed.length < letters.length * 0.8 ? 0.72 : 0.5);
  }

  /** Lines of a frame shared out among the passages read from it, each from the line that opens most like it.
   *  A passage whose lines say something else gets none. */
  function linesFor(chars, texts) {
    const lines = [];
    let line = [];
    for (const c of chars) {
      line.push(c);
      if (c.lineBreakAfter || c.paragraphBreakAfter) { lines.push(line); line = []; }
    }
    if (line.length) lines.push(line);
    if (texts.length === 1) return [lines.flat()];
    const heads = lines.map((run) => normalized(run.map(glyphText).join("")));
    const starts = [0];
    for (const [i, text] of texts.entries()) {
      if (!i) continue;
      const head = spelled(text).slice(0, 28), list = grams(head);
      let best = -1, worth = 0.45;
      for (let n = starts[i - 1] + 1; n < heads.length; n++) {
        const own = heads[n].slice(0, head.length + 4), score = share(list, own) + (own.startsWith(head.slice(0, 8)) && head.length >= 3 ? 0.5 : 0);
        if (score > worth) { best = n; worth = score; }
      }
      if (best < 0) return null;
      starts.push(best);
    }
    return starts.map((at, i) => lines.slice(at, starts[i + 1]).flat()).map((run, i) => (carries(run, texts[i]) ? run : []));
  }

  function glyphStream(chars) {
    let text = "";
    const mapping = [];
    for (let i = 0; i < chars.length; i++) {
      const c = chars[i];
      const run = glyphText(c) + (c.lineBreakAfter || c.paragraphBreakAfter ? "\n" : c.spaceAfter ? " " : "");
      text += run;
      for (let j = 0; j < run.length; j++) mapping.push(i);
    }
    return { text, mapping };
  }

  function linesOf(chars) {
    const rects = [];
    let line = [];
    for (const c of chars) {
      if (valid(c.rect) && glyphText(c).trim()) {
        const last = line.at(-1);
        const height = last && Math.max(last[3] - last[1], c.rect[3] - c.rect[1], c.fontSize || 0);
        const scriptOnLine = last && c.rect[0] >= last[2] - height * 0.2 && c.rect[0] < last[2] + height &&
          c.rect[1] <= last[3] + height * 0.15 && c.rect[3] >= last[1] - height * 0.15;
        if (last && !scriptOnLine && !c.scriptContinuation && Math.abs(c.rect[1] - line[0][1]) > Math.max(2, height * 0.65)) {
          rects.push(union(line)); line = [];
        }
        line.push(c.rect);
      }
      if (line.length && (c.lineBreakAfter || c.paragraphBreakAfter)) { rects.push(union(line)); line = []; }
    }
    if (line.length) rects.push(union(line));
    return rects;
  }

  function firstBaseline(chars, line, size) {
    if (!line) return;
    // A superscript or an inline fraction may precede the first word.
    // Use normal-size glyphs on this physical line to recover its writing baseline.
    const values = chars
      .filter(
        (c) =>
          valid(c.rect) &&
          Number.isFinite(c.baseline) &&
          c.fontSize >= size * 0.84 &&
          c.fontSize <= size * 1.2 &&
          inside(line, (c.rect[0] + c.rect[2]) / 2, (c.rect[1] + c.rect[3]) / 2, 0.25)
      )
      .map((c) => c.baseline)
      .sort((a, b) => a - b);
    return values[Math.floor(values.length / 2)];
  }

  function markerLength(chars, marker) {
    if (!marker) return 0;
    let i = 0, prefix = "";
    while (i < chars.length && prefix.length < marker.length) prefix += glyphText(chars[i++]).trim();
    if (prefix !== marker) return 0;
    while (i < chars.length && !glyphText(chars[i]).trim()) i++;
    return i;
  }

  function withoutMarker(text, marker) {
    if (!marker || !text) return text;
    const prefix = text.match(/^\s*\*{0,3}/u)[0];
    const bare = text.slice(prefix.length);
    return bare.startsWith(marker) ? prefix + bare.slice(marker.length).trimStart() : text;
  }

  function sourceParagraph(item, i) {
    let text = item.text;
    const referenceList = item.type === "list" && item.sub_type === "ref_text";
    if (visual.has(item.type))
      text = item.captionFrames?.length ? [] : item.image_caption || item.table_caption || item.chart_caption || [];
    else if (item.type === "list") text = item.list_items;
    if (Array.isArray(text)) text = text.filter((x) => typeof x === "string").join("\n\n");
    return {
      paragraphText: typeof text === "string" ? text.trim() : "",
      paragraphIndex: i,
      minerUid: item.id ?? `item:${i}`,
      ...(item.label === "figure_title" && item.type === "text" ? { physicalCaption: true } : {}),
      paragraphType: referenceList ? "ref_text" : item.label === "figure_title" && item.type === "text" ? "caption" : item.text_level > 0 ? "title" : item.type,
      headingLevel:item.text_level, layoutPart:item.layoutPart,
      bbox: item.bbox,
      context: item.context,
      inlineGlyphs: item.inlineGlyphs,
      languagePairs: item.languagePairs,
      contentsLeader: item.contentsLeader,
      visualOwner: item.visualOwner,
      panelHeading: item.panelHeading,
      stageNote: item.stageNote,
      flushLeft: item.flushLeft,
      flushRight: item.flushRight,
      pageIndex: item.page_idx,
      docTitle: item.text_level === 1 && item.page_idx === 0
    };
  }

  const CODE_EXT_RE = /\b[\w.-]+\.(?:py|js|ts|jsx|tsx|json|yaml|yml|toml|sh|bash|sql|c|cpp|h|hpp|rs|go|java|rb|md|csv|xml|html|css|urdf|usd)\b/giu;
  const CODE_KEYWORD_LINE_RE = /^(?:from\s+[\w.]+\s+import\s|import\s+[\w.*{}, ]+|(?:async\s+)?def\s+\w+\s*\(|class\s+\w+(?:[\s(:]|$)|return(?:\s|$)|(?:const|let|var)\s+\w+\s*=|function\s+\w+\s*\(|(?:SELECT|INSERT\s+INTO|UPDATE|DELETE\s+FROM|CREATE\s+TABLE|ALTER\s+TABLE)\b|(?:public|private|protected)\s+(?:static\s+)?[\w<>\[\]]+\s+\w+|#include\s*<|elif\b|except(?:\s|:)|finally\s*:|try\s*:|for\s*\(|while\s*\(|if\s*\(|switch\s*\()/u;
  const CODE_OP_RE = /=>|->|::|==|!=|<=|>=|&&|\|\||\+=|-=|\*=|\/=|\{\s*|\}\s*;?|;\s*$/u;
  const CODE_IGNORE_COMMENT_RE = /^(?:!\/|include\b|define\b|pragma\b|ifdef\b|ifndef\b|endif\b|noqa\b|type:\s*ignore|eslint-|pylint:|fmt:\s*off|fmt:\s*on)/iu;

  function stripCodeTokens(text) {
    return String(text || "")
      .replace(/⟦D+\d+⟧/gu, " ")
      .replace(/`[^`\n]+`/gu, " ")
      .replace(/https?:\/\/\S+/giu, " ")
      .replace(CODE_EXT_RE, " ")
      .replace(/\s--[\w-]+/gu, " ")
      .replace(/\b[A-Za-z_]\w*\([^)\n]{0,80}\)/gu, " ")
      .replace(/\b[A-Za-z_]\w*\[[^\]\n]{0,48}\]/gu, " ")
      .replace(/\b[a-z0-9]+_[a-z0-9_]+\b/gu, " ")
      .replace(/\b[A-Za-z_]\w*(?:\.[A-Za-z_]\w+)+\b/gu, " ")
      .replace(/\b[a-z]+[A-Z][A-Za-z0-9]*\b/gu, " ");
  }

  function codeDensity(text) {
    const raw = String(text || "").replace(/⟦D+\d+⟧/gu, " ").trim();
    const total = raw.match(/[A-Za-z0-9_./:-]+/gu)?.length || 0;
    if (!total) return 0;
    const codeHits =
      (raw.match(/`[^`\n]+`/gu) || []).length * 2 +
      (raw.match(CODE_EXT_RE) || []).length +
      (raw.match(/\s--[\w-]+/gu) || []).length +
      (raw.match(/\b[A-Za-z_]\w*\([^)\n]{0,80}\)/gu) || []).length +
      (raw.match(/\b[A-Za-z_]\w*\[[^\]\n]{0,48}\]/gu) || []).length +
      (raw.match(/\b[a-z0-9]+_[a-z0-9_]+\b/gu) || []).length +
      (raw.match(/\b[A-Za-z_]\w*(?:\.[A-Za-z_]\w+)+\b/gu) || []).length +
      (raw.match(/\b[a-z]+[A-Z][A-Za-z0-9]*\b/gu) || []).length +
      (raw.match(/=>|->|::|==|!=|<=|>=|&&|\|\||\+=|-=|\*=/gu) || []).length;
    return Math.max(0, Math.min(1, codeHits / total));
  }

  function isCodeExcerpt(text, { monoRatio = 0, lines = null } = {}) {
    const raw = String(text || "").trim();
    if (!raw || raw.length < 8) return false;
    const rows = (lines?.length ? lines.map((r) => String(r.text || r).trim()) : raw.split(/\r?\n/u).map((s) => s.trim()))
      .filter(Boolean);
    if (!rows.length) return false;

    const first = rows[0], last = rows.at(-1);
    const program = /^([a-z][\w.-]*)\s+[a-z][\w./-]*(?:\s|$)/u.exec(first)?.[1];
    const shell = rows.length >= 2 && program && rows.every((r) => r.startsWith(program + " ")) &&
      rows.some((r) => /\s--[\w-]+/u.test(r));
    // "$ pip install" is a prompt; "$ i $. Figure 2 shows" is a sentence that opens with a formula.
    const commandTranscript = /^\$\s+[\w./-]+/u.test(first) && !/^\$[^$]+\$(?![\w{(])/u.test(first);
    const pythonImport = rows.some((r) => /^(?:from\s+[\w.]+\s+import\s|import\s+\w)/u.test(r)) &&
      rows.some((r) => /^[\w.]+\s*=|^\w+\(/u.test(r));
    const functionCall = /^[A-Za-z_][\w.]*\(\s*["'[{]/u.test(first) && /\)\s*;?$/u.test(last);
    if (monoRatio >= 0.65 && (shell || commandTranscript || pythonImport || functionCall)) return true;

    let signals = 0;
    const keywordRows = rows.filter((r) => CODE_KEYWORD_LINE_RE.test(r)).length;
    const assignRows = rows.filter((r) => /^[A-Za-z_][\w.]*\s*=\s*[\w"'\[({-]/u.test(r) && !/^[A-Z]\s*=\s*\d+(?:\.\d+)?$/u.test(r)).length;
    const callRows = rows.filter((r) => /^[A-Za-z_][\w.]*\([^()\n]{0,80}\)\s*[;{:,]?$/u.test(r)).length;
    const jsonLike = (/^\s*\{[\s\S]*\}\s*$/u.test(raw) && /"[\w.-]+"\s*:/u.test(raw)) ||
      rows.filter((r) => /^"[\w.-]+"\s*:\s*\S/u.test(r)).length >= 2;
    const yamlLike = rows.length >= 3 && rows.filter((r) => /^[A-Za-z_][\w.-]*:\s*(?:\S.*)?$/u.test(r)).length >= Math.max(3, Math.ceil(rows.length * 0.65));
    const opHits = (raw.match(/=>|->|::|==|!=|<=|>=|&&|\|\||\+=|-=|\*=/gu) || []).length;
    const semiEndRows = rows.filter((r) => /;\s*$/u.test(r)).length;
    const commentRows = rows.filter((r) => /^(?:#|\/\/|--)\s+/u.test(r)).length;
    const sqlStmt = /^\s*(?:SELECT\b[\s\S]*\bFROM\b|INSERT\s+INTO\b|UPDATE\b[\s\S]*\bSET\b|DELETE\s+FROM\b|CREATE\s+TABLE\b)/iu.test(raw);
    const hasCodeSyntax = keywordRows > 0 || assignRows > 0 || callRows > 0 || jsonLike || yamlLike || opHits > 0 || semiEndRows > 0 || shell || commandTranscript || commentRows > 0 || sqlStmt;

    // Monospace blocks with any concrete syntax signal are code (prose in
    // monospace appendices has no code syntax and stays translatable).
    if (monoRatio >= 0.65 && hasCodeSyntax) return true;

    if (shell || commandTranscript || pythonImport || functionCall || sqlStmt) signals += 2;
    if (keywordRows >= 2 || (keywordRows >= 1 && (assignRows >= 1 || callRows >= 1 || opHits >= 1 || semiEndRows >= 1))) signals += 2;
    else if (keywordRows >= 1) signals += 1;
    if (jsonLike || yamlLike) signals += 2;
    if (assignRows >= 2) signals += 2;
    if (callRows >= 2) signals += 1;
    if (semiEndRows >= 2) signals += 2;
    if (opHits >= 2) signals += 1;
    if (commentRows >= 1 && (keywordRows + assignRows + callRows + semiEndRows >= 1)) signals += 1;

    // Avoid misclassifying ordinary multi-sentence academic prose that happens
    // to mention a keyword or equation.
    const proseSentences = (raw.match(/\b(?:we|our|this|these|the|in|for|with)\s+[a-z][a-z\s,'()-]{18,}[.!?](?:\s|$)/giu) || []).length;
    if (monoRatio < 0.5 && proseSentences >= 2 && !jsonLike && !yamlLike && keywordRows < 2 && semiEndRows < 2) {
      return false;
    }
    if (monoRatio < 0.5 && codeDensity(raw) < 0.35 && !jsonLike && !yamlLike && !shell && !commandTranscript && !pythonImport && !sqlStmt && keywordRows < 2 && semiEndRows < 2) {
      return false;
    }
    return signals >= 2;
  }

  function extractCommentFromLine(lineText) {
    const t = String(lineText || "");
    const whole = /^\s*(?:#|\/\/|--|%)\s+(.+?)\s*$/u.exec(t);
    if (whole) {
      const comment = whole[1].trim();
      if (!CODE_IGNORE_COMMENT_RE.test(comment) && /[a-z]{2,}\s+[a-z]{2,}/iu.test(comment) && !/^\w+\s*=/u.test(comment)) {
        return { comment, markerIndex: t.search(/[#/%-]/u) };
      }
      return null;
    }
    // Trailing inline comment after whitespace (skip URLs like https:// and # in quotes).
    let quote = "";
    for (let i = 0; i < t.length; i++) {
      const ch = t[i];
      if (quote) {
        if (ch === "\\" && i + 1 < t.length) i++;
        else if (ch === quote) quote = "";
        continue;
      }
      if (ch === '"' || ch === "'") { quote = ch; continue; }
      if (i > 0 && /\s/u.test(t[i - 1])) {
        const isHash = ch === "#";
        const isSlash = ch === "/" && t[i + 1] === "/" && t[i - 1] !== ":";
        const isDash = ch === "-" && t[i + 1] === "-" && /\s/u.test(t[i + 2] || "");
        if (!isHash && !isSlash && !isDash) continue;
        const start = i + (isHash ? 1 : 2);
        const comment = t.slice(start).trim();
        if (!CODE_IGNORE_COMMENT_RE.test(comment) && /[a-z]{2,}\s+[a-z]{2,}/iu.test(comment) && !/^\w+\s*=/u.test(comment)) {
          return { comment, markerIndex: i };
        }
        return null;
      }
    }
    return null;
  }

  // Academic appendices also use TeX's variable-width typewriter for prose.
  // A complete CLI, Python, JS, SQL, JSON or YAML example keeps its literal
  // source and line breaks; only natural-language comments are translated.
  function prepareTypewriterExcerpts(sources, chars, view) {
    const font = c => /(?:^|\+)SFVT\d+$/iu.test(c.fontName || "") || DeepRead.Typography.monospace(c);
    const printed = chars.filter(font);
    if (!printed.length) return sources;
    const rows = DeepRead.ParallelVisual.lines(printed).map(run => ({
      run, text:glyphStream(run).text.trim(), rect:union(run.map(c=>c.rect))
    }));
    const commands = new Set();
    const codeRows = new Set();
    const output = [];
    for (const p of sources) {
      const box = fromPermille(p.bbox,view);
      if (p.paragraphType !== "text" || !box) { output.push(p); continue; }
      const lines = rows.filter(({rect}) => rect[0] >= box[0]-1 && rect[2] <= box[2]+1 &&
        rect[1] >= box[1]-1 && rect[3] <= box[3]+1);
      const boxChars = chars.filter((c) => c.rect && c.rect[0] >= box[0]-1 && c.rect[2] <= box[2]+1 &&
        c.rect[1] >= box[1]-1 && c.rect[3] <= box[3]+1 && glyphText(c).trim());
      const monoChars = boxChars.filter(font).length;
      const monoRatio = boxChars.length ? monoChars / boxChars.length : 0;
      const exactMono = lines.length > 0 && normalized(lines.map(r=>r.text).join(" ")) === normalized(p.paragraphText);
      const isCode = isCodeExcerpt(p.paragraphText, { monoRatio: exactMono ? 1 : monoRatio, lines: exactMono ? lines : null });
      if (!lines.length || (!exactMono && monoRatio < 0.65)) {
        if (isCode) output.push({ ...p, verbatim: true, codeVerbatim: true });
        else output.push(p);
        continue;
      }
      if (!isCode) {
        output.push({...p,typewriterBody:true});
        continue;
      }
      const program = /^([a-z][\w.-]*)\s+[a-z][\w-]*(?:\s|$)/u.exec(lines[0].text)?.[1];
      const shell = lines.length >= 2 && program && lines.every(r=>r.text.startsWith(program+" ")) &&
        lines.some(r=>/\s--[\w-]+/u.test(r.text));
      if (shell) commands.add(program);
      for (const line of lines) codeRows.add(line);
      // The unpainted code remains on the source canvas; only an actual prose
      // comment can receive its own translation frame.
      for (const [i, row] of lines.entries()) {
        const hit = extractCommentFromLine(row.text);
        if (!hit) continue;
        const rawText = glyphStream(row.run).text;
        const pos = rawText.indexOf(hit.comment);
        if (pos < 0) continue;
        const startGlyph = row.run.findIndex((_, gi) => glyphStream(row.run.slice(0, gi + 1)).text.length > pos);
        if (startGlyph < 0) continue;
        const run = row.run.slice(startGlyph);
        if (!run.length) continue;
        output.push({...p, paragraphType:"code_comment", paragraphText:hit.comment, inlineGlyphs:run,
          rects:linesOf(run), typewriterBody:true, minerUid:String(p.minerUid)+":comment:"+i, points:[],translationLayout:null});
      }
    }
    // Short Markdown headings are frequently absent in text-layer layouts.
    for (const [i, row] of rows.entries()) {
      if (codeRows.has(row) || !/^#{1,6}\s+\p{L}/u.test(row.text) ||
          output.some(p=>p.paragraphText?.includes(row.text))) continue;
      output.push({paragraphType:"text",paragraphText:row.text,inlineGlyphs:row.run,rects:[row.rect],
        minerUid:"native-prompt-heading-"+i,typewriterBody:true,points:[]});
    }
    return output.map(p => {
      if (p.typewriterBody) return {...p,excerptCommands:commands};
      if (p.paragraphType !== "title" || !p.bbox) return p;
      const box = fromPermille(p.bbox,view);
      if (box && rows.some(({rect,run}) => Math.abs(box[0]-rect[0]) < 2 &&
          box[1]-rect[3] >= -1 && box[1]-rect[3] < run[0].fontSize*1.8)) {
        return {...p,typewriterHeading:true,excerptCommands:commands,
          hint:/\binstructions?\.md\b/iu.test(p.paragraphText)
            ? "Heading for an instruction file. Name its purpose in the target language and retain its exact filename."
            : p.hint};
      }
      return p;
    });
  }

  function joinSplitFormula(sources, chars, view) {
    const output = [];
    for (const p of sources) {
      const prev = output.at(-1);
      if (!prev || prev.paragraphType !== "text" || p.paragraphType !== "text" ||
          !/^\s*(?:[A-Za-z]\s*[=<>≤≥]|[_^=])/u.test(p.paragraphText)) {
        output.push(p);
        continue;
      }
      const box = fromPermille(prev.bbox, view), next = fromPermille(p.bbox, view);
      if (!box || !next || next[3] < box[1] || next[1] > box[3]) { output.push(p); continue; }
      const left = match(charactersIn(box, chars), prev.paragraphText);
      const right = match(charactersIn(next, chars), p.paragraphText);
      const tail = left.at(-1), head = right[0];
      const a = chars.indexOf(tail), b = chars.indexOf(head);
      const em = Math.max(tail?.fontSize || 0, head?.fontSize || 0);
      if (a < 0 || b <= a || b-a > 4 || chars.slice(a+1,b).some(c=>glyphText(c).trim()) ||
          Math.abs(tail.rect[2]-head.rect[0]) > em*3 || Math.abs(tail.rect[1]-head.rect[1]) > em*1.8) {
        output.push(p);
        continue;
      }
      // MinerU can end a box with the superscript and start the next with the
      // subscript of the very same formula. Join only adjacent physical glyphs.
      const glyphs = [...left.slice(0,-1), {...tail, lineBreakAfter:false, paragraphBreakAfter:false, spaceAfter:false}, ...right];
      output[output.length-1] = { paragraphType:"text", paragraphText:prev.paragraphText+" "+p.paragraphText,
        minerUid:prev.minerUid, bbox:union([prev.bbox,p.bbox]), inlineGlyphs:glyphs };
    }
    return output;
  }

  // A line starting with an author-year citation can grammatically finish
  // the preceding caption sentence. Giving it a separate request can turn
  // the cited author into the subject of a method used by this paper.
  function joinCaptionCitation(sources, chars, view) {
    const out = [];
    for (const p of sources) {
      const prev=out.at(-1);
      if (!prev || !["image","figure","table","caption","chart"].includes(prev.paragraphType) ||
          p.paragraphType!=="text" || /[.!?]\s*$/u.test(prev.paragraphText) ||
          !/^\p{Lu}[\p{L}’'-]+(?:\s+et\s+al\.|\s+and\s+\p{Lu}[\p{L}’'-]+)\s*\((?:19|20)\d{2}[a-z]?\)\s+\p{Ll}/u.test(p.paragraphText)) {
        out.push(p);continue;
      }
      const run = q=>q.inlineGlyphs || (q.bbox && match(charactersIn(fromPermille(q.bbox,view),chars),q.paragraphText));
      const a=run(prev), b=run(p);
      if (!a?.length || !b?.length) {out.push(p);continue;}
      const aLines=linesOf(a), bLines=linesOf(b), last=a.at(-1), first=b[0], em=first.fontSize;
      const baseGap=last.baseline-first.baseline;
      if (!(baseGap>em*.65 && baseGap<em*1.7) || Math.abs(aLines.at(-1)[0]-bLines[0][0])>em ||
          Math.abs(Math.max(...aLines.map(r=>r[2]))-Math.max(...bLines.map(r=>r[2])))>em*2.5) {
        out.push(p);continue;
      }
      out[out.length-1]={...prev,paragraphText:prev.paragraphText+" "+p.paragraphText,
        inlineGlyphs:[...a,...b],rects:[...aLines,...bLines],translationLayout:null,points:[],
        hint:"The author-year citation after the method name belongs to the same sentence. Use a parenthetical attribution to that method. The current paper applies it."};
    }
    return out;
  }

  // Small capitals in a parenthetical list of method names may be filtered
  // out as a short label. Restore the physical line only when the prose on
  // both sides continues one sentence in the same column.
  function restoreParentheticalLine(sources,chars,view) {
    const out=[];
    for (const p of sources) {
      const prev=out.at(-1);
      if (p.paragraphType!=="text" || prev?.paragraphType!=="text" ||
          !/^\p{Ll}/u.test(p.paragraphText) || !/\p{L}$/u.test(prev.paragraphText) || !p.bbox || !prev.bbox) {
        out.push(p); continue;
      }
      const a=fromPermille(prev.bbox,view),b=fromPermille(p.bbox,view);
      const gap=a[1]-b[3];
      if (gap<5 || gap>32 || Math.abs(a[0]-b[0])>4 || Math.abs(a[2]-b[2])>8) {out.push(p);continue;}
      const between=charactersIn([Math.max(a[0],b[0])-1,b[3]+1,Math.min(a[2],b[2])+1,a[1]-1],chars);
      const middle=glyphStream(between).text.trim();
      if (linesOf(between).length!==1 || !/^\([^()]+\)\s+(?:and|or|in|as|for|with)\s+\p{L}/iu.test(middle)) {
        out.push(p); continue;
      }
      const first=prev.inlineGlyphs || match(charactersIn(a,chars),prev.paragraphText);
      const last=p.inlineGlyphs || match(charactersIn(b,chars),p.paragraphText);
      if (!first.length || !last.length) {out.push(p);continue;}
      const glyphs=[...first,...between,...last];
      out[out.length-1]={...prev,paragraphText:prev.paragraphText+" "+middle+" "+p.paragraphText,
        inlineGlyphs:glyphs,rects:linesOf(glyphs),translationLayout:null,points:[]};
    }
    return out;
  }

  function equationTag(chars) {
    const end = chars.findIndex(c => c.lineBreakAfter || c.paragraphBreakAfter);
    if (end < 1 || end > 12 || end+1 >= chars.length) return null;
    const first = chars.slice(0,end+1);
    const label = first.map(glyphText).join("").trim();
    if (!/^\(\s*\d+[a-z]?\s*\)$/iu.test(label)) return null;
    const following = chars[end+1], size = following.fontSize || 10;
    if (!following.rect || first[0].rect[0] < following.rect[0]+size*4 ||
        first[0].rect[1] < following.rect[1]+size*.55) return null;
    return {label, end:end+1, rect:union(first.map(c=>c.rect).filter(valid))};
  }

  function uncoveredHeadings(sources, chars, view, tableBounds) {
    const frames=sources.map(p=>fromPermille(p.bbox,view) || union((p.rects || []).filter(valid))).filter(valid);
    for (const bbox of tableBounds || []) frames.push(fromPermille(bbox,view));
    if (!frames.length) return [];
    const result=[];
    let line=[];
    function finish() {
      const text=glyphStream(line).text.trim();
      if (!/^(?:[IVXLCDM]+\.|[A-Z]\.|\d+(?:\.\d+)*\.?)\s+\p{Lu}/u.test(text) ||
          text.length>120 || !/[a-z]{3}/iu.test(text) || /[!?;:]$/u.test(text)) return;
      const rect=union(line.map(c=>c.rect)), size=Math.max(...line.map(c=>c.fontSize || 0));
      if (!size || line.some(c=>frames.some(r=>inside(r,(c.rect[0]+c.rect[2])/2,(c.rect[1]+c.rect[3])/2,1)))) return;
      // A numbered heading between text blocks may be absent from the parser.
      // Never recover text inside figure/table boxes, such as an axis title.
      const column=frames.find(r=>r[0]<=rect[0]+size && r[2]>=rect[2]-size &&
        (Math.abs(r[1]-rect[3])<size*4 || Math.abs(rect[1]-r[3])<size*4));
      if (!column) return;
      const centered=rect[0]-column[0]>size && Math.abs((column[2]-rect[2])-(rect[0]-column[0]))<size;
      result.push({paragraphType:"title",paragraphText:text,rects:[rect],inlineGlyphs:line,centered,
        minerUid:"pdf-heading:"+rect.join(",")});
    }
    for (const c of chars) {
      if (valid(c.rect) && !c.rotation && !c.diagonal) line.push(c);
      if (c.lineBreakAfter || c.paragraphBreakAfter) { if (line.length) finish(); line=[]; }
    }
    if (line.length) finish();
    return result;
  }

  function visualSources(sources, items, chars, view, rasterLabels, figureLabels) {
    for (const item of items) {
      const owner = item.id;
      const parts = item.captionFrames || [];
      for (const [i, f] of parts.entries())
        if (valid(f.bbox)) {
          sources.push({
            paragraphType: "caption",
            paragraphText: f.text,
            minerUid: String(owner) + ":caption:" + i,
            visualOwner: owner,
            bbox: f.bbox,
            physicalCaption: true, captionKind:f.role?.endsWith("_footnote")?"footnote":item.type==="table"?"table":"figure"
          });
        }
      if (item.type === "code" && !parts.length && item.code_caption?.length) {
        for (const [i, text] of item.code_caption.entries())
          if (typeof text === "string" && text.trim()) {
            sources.push({
              paragraphType: "caption",
              paragraphText: text,
              minerUid: String(owner) + ":caption:" + i,
              visualOwner: owner
            });
          }
      }
      if ((item.type === "table" && item.table_body) || (item.type === "code" && item.code_body)) {
        const region = fromPermille(item.bbox, view);
        const within = charactersIn(region, chars);
        const labels =
          item.type === "code"
            ? DeepRead.ParallelVisual.codeLabels(item, within)
            : DeepRead.ParallelVisual.labels(item, within);
        for (const [i, label] of labels.entries()) {
          sources.push({
            paragraphType: label.role || "table_label",
            paragraphText: label.source,
            inlineGlyphs: label.run,
            hint: label.hint,
            languagePairs: label.languagePairs,
            visualOwner: owner,
            minerUid: String(owner) + ":cell:" + i,
            rects: linesOf(label.run)
          });
        }
      }
    }
    const panelLabels = rasterLabels.filter(label=>label.panelCaption);
    const names = new Set(panelLabels.map(label=>normalized(label.text)));
    for (const label of panelLabels) {
      const key = normalized(label.text);
      const peers = sources.flatMap(p => {
        if (p.paragraphType!=="table_label" || !names.has(normalized(p.paragraphText))) return [];
        const r = p.rects?.[0] || fromPermille(p.bbox,view);
        if (!r || label.mask[1]-r[3] < 6 || label.mask[1]-r[3] > 55) return [];
        return [{p,r}];
      });
      if (peers.some(({p})=>normalized(p.paragraphText)===key)) continue;
      const header = peers.find(({r,p})=>peers.filter(({r:other,p:entry})=>
        p.visualOwner===entry.visualOwner && Math.abs(r[3]-other[3]) < 2).length >= 3);
      if (!header) continue;
      const y = (header.r[1]+header.r[3])/2;
      const row = chars.filter(c=>valid(c.rect) && !c.rotation && !c.diagonal &&
        Math.abs((c.rect[1]+c.rect[3])/2-y)<2);
      const glyphs = match(row,label.text);
      if (!glyphs.length || normalized(glyphs.map(glyphText).join(""))!==key) continue;
      sources.push({paragraphType:"table_label",paragraphText:glyphStream(glyphs).text.trim(),
        inlineGlyphs:glyphs,rects:linesOf(glyphs),visualOwner:header.p.visualOwner,
        minerUid:String(header.p.minerUid)+":panel-name:"+key,
        hint:"Table heading. The same panel name is printed under a figure as "+label.text+"."});
    }
    if (!figureLabels) return;
    const definitions = [];
    if (rasterLabels.length) {
      for (const p of sources) {
        const caption = String(p.paragraphText || "");
        if (!/^(?:Fig(?:ure)?\.?|Table)\s+\d+/iu.test(caption)) continue;
        for (const m of caption.matchAll(/[“"‘']([A-Z][A-Za-z]{1,9}\.)[”"’']\s+(?:denotes|means|stands for|refers to)\s+([^.;\n]{2,70})/gu))
          definitions.push({term:m[1], context:m[0]});
      }
    }
    for (const [i, label] of rasterLabels.entries()) {
      if (!valid(label.rect) || !valid(label.mask)) continue;
      const region = label.rect.slice();
      // OCR measures the free space around each word independently. Adjacent
      // lines can both claim the same gap, even though their ink never meets.
      // Divide only the blank margin and preserve both complete source masks.
      for (const other of rasterLabels) {
        const a=label.mask, b=other.mask;
        if (other===label || !valid(b)) continue;
        for (const axis of [0,1]) {
          const cross=1-axis;
          if (Math.min(a[cross+2],b[cross+2]) <= Math.max(a[cross],b[cross])) continue;
          if (a[axis] >= b[axis+2]) region[axis]=Math.max(region[axis],(a[axis]+b[axis+2])/2);
          if (a[axis+2] <= b[axis]) region[axis+2]=Math.min(region[axis+2],(a[axis+2]+b[axis])/2);
        }
      }
      let owner = items.find(
        (it) =>
          visual.has(it.type) &&
          inside(
            fromPermille(it.bbox, view),
            (label.mask[0] + label.mask[2]) / 2,
            (label.mask[1] + label.mask[3]) / 2,
            3
          )
      )?.id;
      const caption = sources.find(
        (p) =>
          (visual.has(p.paragraphType) || p.paragraphType === "caption") &&
          normalized(p.paragraphText) === normalized(label.text) &&
          inside(
            fromPermille(p.bbox, view),
            (label.rect[0] + label.rect[2]) / 2,
            (label.rect[1] + label.rect[3]) / 2,
            20
          )
      );
      if (caption) {
        caption.coveredByOCR = true;
        owner = caption.visualOwner ?? caption.minerUid;
      }
      let hint = label.hint;
      const printed = label.text.replace(/\b[A-Z][A-Za-z]{1,9}\./gu, word => {
        const exact = definitions.find(d => d.term === word);
        // OCR can confuse c and e in a tiny label. Correct it only when a
        // caption explicitly defines a unique spelling on this page.
        const options = exact ? [exact] : definitions.filter(d =>
          d.term.length === word.length && [...word].filter((ch,j) => ch !== d.term[j]).length === 1 &&
          d.term.replace(/[ce]/g, "c") === word.replace(/[ce]/g, "c"));
        if (options.length !== 1) return word;
        hint = options[0].context;
        return options[0].term;
      });
      sources.push({
        paragraphType: "figure_label",
        paragraphText: printed,
        rects: [region],
        originalLabelRect: label.rect,
        inkMask: label.mask,
        nativeOCR: !!(label.nativeOCR || label.lightInk), lightInk: !!label.lightInk, labelBold: !!label.bold,
        typography: { fontSize: label.size },
        centered: !!label.centered,
        flushLeft: !!label.flushLeft,
        panelCaption: !!label.panelCaption,
        visualOwner: owner,
        hint,
        minerUid: "figure-label:" + i
      });
    }
  }

  // Reading cards discard repeated running heads. Recover a printed paper
  // title for the facing page only if the margin glyphs match the first page.
  function restoreRunningTitle(page, items, documentItems) {
    if (!page.index || !documentItems?.length) return items;
    const at = documentItems.findIndex(it => it.page_idx === 0 && it.text_level === 1);
    if (at < 0 || !documentItems[at].text) return items;
    const title = documentItems[at].text;
    const anchors = [title, ...title.split(/\s*[:：]\s*|\s+[—–]\s+/u)].map(normalized)
      .filter(key => key.length >= 10);
    const context = normalized(documentItems.slice(at,at+4).filter(it => it.page_idx === 0 && ["title","text"].includes(it.type || "text"))
      .map(it => it.text || "").join(" "));
    const [l,b,r,t] = page.view;
    const margin = page.chars.filter(c => valid(c.rect) && c.rect[1] >= t - (t-b)*.085 &&
      !c.rotation && !c.diagonal);
    for (const row of DeepRead.ParallelVisual.lines(margin)) {
      // A folio or a separate publisher field at the other margin does not
      // form part of the title. The entire remaining run must be verified.
      const fields = [];
      for (const c of row) {
        const previous = fields.at(-1)?.at(-1);
        if (!previous || c.rect[0] - previous.rect[2] > c.fontSize*2) fields.push([]);
        fields.at(-1).push(c);
      }
      for (const field of fields) {
        const box = union(field.map(c => c.rect));
        const run = charactersIn(box,margin);
        const text = glyphStream(run).text.trim();
        const key = normalized(text);
        if (!anchors.some(anchor => key === anchor || key.startsWith(anchor)) || !context.includes(key) ||
            !/\p{L}{2,}.*\s+.*\p{L}{2,}/u.test(text)) continue;
        const existing = items.find(item => valid(item.bbox) && inside(fromPermille(item.bbox,page.view),
          (box[0]+box[2])/2,(box[1]+box[3])/2,1) && normalized(item.text || "").includes(key));
        if (existing && (existing.layoutPart === "runningTitle" || normalized(existing.text) !== key ||
            !["text","title","header"].includes(existing.type))) continue;
        const header = {...existing,type:"header",text_level:0,page_idx:page.index,
          id:existing?.id ?? "running-title:"+page.index,text,inlineGlyphs:run,layoutPart:"runningTitle",bbox:[
            1000*(box[0]-l)/(r-l),1000*(t-box[3])/(t-b),1000*(box[2]-l)/(r-l),1000*(t-box[1])/(t-b)]};
        return existing ? items.map(item => item === existing ? header : item) : [...items,header];
      }
    }
    return items;
  }

  const contactLabels = { homepage: "主页", correspondence: "通信作者", date: "日期" };
  function contactTranslation(modelText, source, language) {
    if (!/^zh(?:-CN|-Hans)?$/iu.test(language)) return "";
    const prefix = /^\s*\*{0,3}(Homepage|Correspondence|Date)\s*:(?:\*{1,3})?\s*/iu.exec(modelText);
    if (!prefix) return "";
    const mail = /^Correspondence\s*:\s*[\w.%+'-]+@[\w.-]+\.[A-Za-z]{2,}\s*$/iu.test(source);
    if (!mail && !/^(?:⟦D+\d+⟧\s*)+[.。]?$/u.test(modelText.slice(prefix[0].length))) return "";
    return modelText.replace(prefix[1], contactLabels[prefix[1].toLowerCase()]).replace(/:/u, "：");
  }

  function splitFrontmatter(sources, chars, view, authorArea, saved) {
    const physicalSources = [];
    for (const p of sources) {
      // A narrow metadata sidebar can end on the same baseline as the author
      // affiliations. Keep its original DOI and clickable location intact.
      if (p.paragraphType === "text" && authorArea(p)) {
        const parts = /^(.+?)\s+(DOI:\s*10\.\d{4,9}\/\S+)$/iu.exec(p.paragraphText);
        if (parts) {
          const within = charactersIn(fromPermille(p.bbox,view),chars);
          const affiliation = match(within,parts[1]), doi = match(within,parts[2]);
          const affBox = union(affiliation.map(c=>c.rect)), doiBox = union(doi.map(c=>c.rect));
          if (valid(affBox) && valid(doiBox) && (doiBox[2] < affBox[0]-5 || doiBox[0] > affBox[2]+5)) {
            physicalSources.push({...p,paragraphText:parts[1],inlineGlyphs:affiliation,rects:linesOf(affiliation),
              translationLayout:null,points:[]});
            physicalSources.push({...p,paragraphText:parts[2],inlineGlyphs:doi,rects:linesOf(doi),
              minerUid:String(p.minerUid)+":doi",verbatim:true,translationLayout:null,points:[]});
            continue;
          }
        }
      }
      // Publishing footers often put the citation and its DOI on separate
      // baselines, even when the parser returns one unbroken text string.
      const numberedURLs = /^\s*\d+\s*https?:\/\//iu.test(p.paragraphText) &&
        /\s\d+\s*(?:https?:\/\/|\p{Lu})/u.test(p.paragraphText);
      if (["footer", "footnote", "page_footnote"].includes(p.paragraphType) || numberedURLs) {
        const bounded = charactersIn(fromPermille(p.bbox, view), chars);
        const original = match(bounded, p.paragraphText);
        const groups = [];
        let line = [];
        for (const c of original) {
          line.push(c);
          if (c.lineBreakAfter || c.paragraphBreakAfter) {
            groups.push(line);
            line = [];
          }
        }
        if (line.length) groups.push(line);
        const isURL = (run) =>
          /^(?:\d+\s*)?(?:(?:https?:\/\/|www\.)\S+|(?:DOI:\s*)?10\.\d{4,9}\/\S+)$/i.test(glyphStream(run).text.trim());
        if (groups.length > 1 && groups.some(isURL)) {
          const sections = [];
          for (const group of groups) {
            if (!isURL(group) && sections.length && !sections.at(-1).url) sections.at(-1).run.push(...group);
            else sections.push({ run: group.slice(), url: isURL(group) });
          }
          sections.forEach(({ run, url }, i) =>
            physicalSources.push({
              ...p,
              paragraphType: numberedURLs ? "footnote" : p.paragraphType,
              paragraphText: glyphStream(run).text.trim(),
              inlineGlyphs: run,
              rects: linesOf(run),
              verbatim: url,
              minerUid: String(p.minerUid) + ":field:" + i,
              translationLayout: null,
              points: []
            })
          );
          continue;
        }
      }
      // Some parsers flatten a centered byline, affiliation and email into a
      // single paragraph. Restore the printed baselines when the glyphs agree.
      if (p.paragraphType === "text" && authorArea(p) && !p.context &&
          /@|\s·\s/u.test(p.paragraphText) && !p.translationLayout?.units?.some(u=>u.translation) &&
          !p.points?.some(point=>point.translation)) {
        const bounded = charactersIn(fromPermille(p.bbox, view), chars);
        const pieces = p.paragraphText.split(/\s·\s/u);
        let run = match(bounded,pieces.join(" "));
        // Some first-page fields sit on opposite sides of the abstract.
        // Their merged parser box spans unrelated prose in between.
        if (!run.length && pieces.length>1) {
          const fields=pieces.map(part=>match(bounded,part));
          const assigned=fields.flat();
          if (fields.every(field=>field.length) && new Set(assigned).size===assigned.length) run=assigned;
        }
        const text = normalized(glyphStream(run).text);
        const cached = run.length && saved?.some(record=>{
          try { return record.text && normalized(JSON.parse(record.identity)[0]) === text; }
          catch { return false; }
        });
        const lines = linesOf(run);
        const hasContactFields = /(?:Homepage|Correspondence|Date)\s*:/iu.test(p.paragraphText);
        if ((!cached || hasContactFields) && lines.length > 1) {
          const fields = lines.map(rect=>charactersIn(rect,run));
          const assigned = fields.flat();
          if (fields.every(field=>field.length) && assigned.length===run.length && new Set(assigned).size===run.length) {
            for (const [i,field] of fields.entries()) {
              const text=glyphStream(field).text.trim();
              // The source identifies these as author names and affiliations.
              // Keep the original name spellings and markers in the PDF.
              const names=text.match(/\p{Lu}[\p{L}.'’\-]+\s+\p{Lu}[\p{L}.'’\-]+\s*[∗†‡*\d,]/gu);
              if (hasContactFields && names?.length>=3) continue;
              physicalSources.push({...p,paragraphText:text,inlineGlyphs:field,rects:[lines[i]],frontMatterLine:true,
                minerUid:String(p.minerUid)+":byline:"+i,translationLayout:null,points:[]});
            }
            continue;
          }
        }
      }
      const parts = String(p.paragraphText || "")
        .split(/\s*\n+\s*/u)
        .filter(Boolean);
      if (
        p.paragraphType === "text" &&
        parts.length > 1 &&
        (authorArea(p) || parts.every((t) => /^[\p{L} ]{2,18}:/u.test(t)))
      ) {
        const within = charactersIn(fromPermille(p.bbox, view), chars);
        const matches = parts.map((t) => match(within, t));
        if (matches.every((m) => m.length) && new Set(matches.flat()).size === matches.flat().length) {
          parts.forEach((t, i) =>
            physicalSources.push({
              ...p,
              paragraphText: t,
              inlineGlyphs: matches[i],
              rects: linesOf(matches[i]),
              minerUid: String(p.minerUid) + ":line:" + i,
              translationLayout: null,
              points: []
            })
          );
          continue;
        }
      }
      physicalSources.push(p);
    }
    const roles = new Map([["equal contribution","同等贡献"],["project lead","项目负责人"],
      ["corresponding author","通讯作者"],["corresponding authors","通讯作者"]]);
    return physicalSources.flatMap(p => {
      if ((!p.frontMatterLine && !authorArea(p)) || p.paragraphType !== "text" ||
          !/[†‡]/u.test(p.paragraphText)) return [p];
      const run = p.inlineGlyphs || match(charactersIn(fromPermille(p.bbox,view),chars),p.paragraphText);
      if (!run.length || linesOf(run).length !== 1) return [p];
      const names = [[]];
      for (const c of run) {
        if (/^[*∗†‡]$/u.test(glyphText(c))) {
          if (names.at(-1).length) names.push([]);
        } else names.at(-1).push(c);
      }
      const fields = names.map(glyphs => ({glyphs, text:glyphStream(glyphs).text.trim()}));
      if (fields.length < 2 || fields.some(f => !roles.has(f.text.toLowerCase()))) return [p];
      // Leave each superscript in its original position beside its role.
      return fields.map(({glyphs,text},i) => ({...p,paragraphText:text,rects:linesOf(glyphs),inlineGlyphs:glyphs,
        minerUid:String(p.minerUid)+":credit:"+i,creditLabel:roles.get(text.toLowerCase()),
        flushLeft:true,centered:false,frontMatterLine:true,translationLayout:null,points:[]}));
    });
  }

  function restoreTitleContinuation(sources, chars, view, primaryTitle) {
    if (primaryTitle == null) return sources;
    const at = sources.findIndex(p => p.minerUid === primaryTitle);
    const title = sources[at];
    if (!title || !/(?:[,;:\u2013\u2014]|\b(?:a|an|and|by|for|from|in|of|on|or|the|to|with))\s*$/iu.test(title.paragraphText)) return sources;
    const first = title.inlineGlyphs ||
      match(charactersIn(fromPermille(title.bbox, view), chars), title.paragraphText);
    const rects = linesOf(first);
    const glyph = first.find(DeepRead.Typography.bold);
    if (rects.length !== 1 || !glyph?.fontName) return sources;
    const [line] = rects, em = glyph.fontSize;
    const following = sources.findIndex(p => {
      if (!p.frontMatterLine || p.rects?.length !== 1) return false;
      const [next] = p.rects;
      const gap = line[1] - next[3];
      return gap >= -em * .2 && gap <= em * .6 &&
        Math.abs((line[0] + line[2] - next[0] - next[2]) / 2) < em * .8 &&
        p.inlineGlyphs.filter(c => glyphText(c).trim()).every(c =>
          c.fontName === glyph.fontName && Math.abs(c.fontSize - em) < .5);
    });
    if (following < 0) return sources;
    const continuation = sources[following];
    sources[at] = {
      ...title,
      paragraphText: title.paragraphText + " " + continuation.paragraphText,
      inlineGlyphs: [...first, ...continuation.inlineGlyphs],
      rects: [...rects, ...continuation.rects], translationLayout: null, points: []
    };
    sources.splice(following, 1);
    return sources;
  }

  function numberedHeadingLines(sources, chars, view) {
    const number = /^(?:[A-Z]|\d+)(?:\.\d+)*\.?\s+(?=\p{Lu})/u;
    const output = [];
    let hanging;
    for (const p of sources) {
      const heading = p.paragraphType === "title" && number.test(p.paragraphText);
      if (!heading && (!hanging || !["title","text"].includes(p.paragraphType) || p.paragraphText.length > 160)) {
        output.push(p); hanging = null; continue;
      }
      const run = p.inlineGlyphs || match(charactersIn(fromPermille(p.bbox,view),chars),p.paragraphText);
      const rows = linesOf(run).map(rect => charactersIn(rect, run));
      if (!rows.length) { output.push(p); hanging = null; continue; }
      const groups = [];
      for (const row of rows) {
        const printed = glyphStream(row).text.trim();
        const firstRow = groups.at(-1)?.[0];
        const firstStream = firstRow && glyphStream(firstRow);
        const prefix = firstRow && number.exec(firstStream.text);
        const body = prefix && firstRow[firstStream.mapping[prefix[0].length]];
        const flushSubhead = body && /^\p{Lu}/u.test(printed) &&
          body.rect[0]-firstRow[0].rect[0]>body.fontSize && Math.abs(row[0].rect[0]-firstRow[0].rect[0])<body.fontSize*.4 &&
          firstRow[0].baseline-row[0].baseline>body.fontSize*1.3 && row.every(c=>!glyphText(c).trim() || DeepRead.Typography.bold(c));
        if (!groups.length || number.test(printed) || flushSubhead) groups.push([]);
        groups.at(-1).push(row);
      }
      for (const [i, lines] of groups.entries()) {
        const glyphs = lines.flat(), first = glyphs[0];
        const value = lines.map(row => glyphStream(row).text.trim()).join(" ");
        const prefix = number.exec(value);
        if (!prefix && hanging && first.fontName === hanging.font && first.fontSize >= hanging.em*.75 &&
            glyphs.some(c=>Math.abs(c.fontSize-hanging.em)<.5 && Math.abs(c.baseline-first.baseline)<.5) &&
            Math.abs(first.rect[0]-hanging.left)<hanging.em*.5 && hanging.baseline-first.baseline>hanging.em*.6 &&
            hanging.baseline-first.baseline<hanging.em*1.65 &&
            glyphs.every(c => !glyphText(c).trim() || (c.fontName===hanging.font && DeepRead.Typography.bold(c)))) {
          // The continuation starts at the title text, indented beyond its number.
          const prev = output.at(-1);
          const joined = [...hanging.glyphs, ...glyphs];
          output[output.length-1] = {...prev, paragraphText:prev.paragraphText+" "+value,
            rects:linesOf(joined), inlineGlyphs:joined, points:[], translationLayout:null};
          hanging.glyphs = joined; hanging.baseline = glyphs.at(-1).baseline;
          continue;
        }
        const source = groups.length === 1 ? p : {...p, paragraphText:value, rects:linesOf(glyphs), inlineGlyphs:glyphs,
          minerUid:i ? String(p.minerUid)+":heading:"+i : p.minerUid, points:[], translationLayout:null};
        output.push(source);
        hanging = null;
        if (!prefix) continue;
        const firstLine = glyphStream(lines[0]);
        const body = lines[0][firstLine.mapping[prefix[0].length]];
        if (body && DeepRead.Typography.bold(body) && body.rect[0]-first.rect[0]>body.fontSize)
          hanging = {left:body.rect[0], em:body.fontSize, font:body.fontName, baseline:glyphs.at(-1).baseline, glyphs};
      }
    }
    return output;
  }

  // A proceedings imprint often uses two tightly set lines, separate from
  // the normal footer and folio. Their font bounding boxes can overlap even
  // though the two printed baselines are distinct.
  function joinPublicationImprint(sources, chars, view) {
    const band = view[1] + (view[3]-view[1])*.08;
    const imprint = sources.find(p=>/^Proceedings of\b/iu.test(p.paragraphText) && p.bbox &&
      fromPermille(p.bbox,view)?.[3] <= band);
    if (!imprint) return sources;
    const note = sources.find(p => p !== imprint && /(?:©|copyright)\s*\d{4}/iu.test(p.paragraphText) && p.bbox &&
      fromPermille(p.bbox,view)?.[3] <= band);
    if (!note) return sources;
    const run = p=>p.inlineGlyphs || match(charactersIn(fromPermille(p.bbox,view),chars),p.paragraphText);
    const first = run(imprint), second = run(note);
    const a = linesOf(first), b = linesOf(second);
    if (a.length!==1 || b.length!==1) return sources;
    const delta = first[0].baseline-second[0].baseline, em=first[0].fontSize;
    if (!(delta>=em*.7 && delta<=em*1.4) || Math.abs(a[0][0]+a[0][2]-b[0][0]-b[0][2])>em*1.5) return sources;
    return sources.filter(p=>p!==note).map(p=>p!==imprint?p:{
      ...p,paragraphType:"footnote",paragraphText:p.paragraphText+" "+note.paragraphText,
      inlineGlyphs:[...first,...second],rects:[...a,...b],points:[],translationLayout:null
    });
  }

  // Cached paragraph IDs are physical IDs. A joined translation may cross a page or
  // an image, so only use its identified per-fragment text in a physical frame.
  function plan({
    paragraphs = [],
    items = [],
    chars = [],
    view,
    reuse = true,
    nativeParser = false,
    continuationFor,
    language = "zh",
    rasterLabels = [],
    clippedLabels, panelColors,
    saved = [],
    figureLabels = true
  }) {
    chars = DeepRead.ParallelFrames.repairScripts(DeepRead.Typography.composeAccents(chars));
    // Direct text-layer results have no service ids. Bind every recovered
    // figure label and caption to its actual visual owner on this page.
    const physicalItems = items.map((item,index) => item.id == null ? {...item,id:"item:"+index} : item);
    const recovered = DeepRead.ParallelFrames.recover(physicalItems, chars, view);
    items = recovered.items;
    paragraphs = paragraphs.filter(p => !recovered.replaced.has(p.minerUid));
    const units = [],
      barriers = [];
    const parsed = items.map(sourceParagraph);
    const primaryTitle = parsed.find((it) => it.docTitle)?.minerUid;
    const creditSection = parsed.some(p => p.paragraphType === "title" &&
      /^(?:author\s+)?(?:contributions?|contributors)\s*[:.]?$/iu.test(p.paragraphText));
    // Cards can combine prose + a display equation + its explanation. For a
    // page translation the original parser frames own these three positions.
    const parsedIDs = new Set(parsed.map((p) => p.minerUid));
    const detailed = new Set(
      items.filter((it) => it.captionFrames?.length || it.parentId != null).map((it) => it.parentId ?? it.id)
    );
    const typed = new Map(parsed.map((p) => [p.minerUid, p]));
    const sources = paragraphs
      .filter(
        (p) => !detailed.has(p.minerUid) && (p.paragraphType !== "text_with_equation" || !parsedIDs.has(p.minerUid))
      )
      .map((p) => {
        const meta = typed.get(p.minerUid);
        return meta && ["ref_text", "title", "header", "footer", "page_footnote"].includes(meta.paragraphType)
          ? { ...p, paragraphType: meta.paragraphType, pageIndex: meta.pageIndex,headingLevel:meta.headingLevel }
          : p;
      });
    const used = new Set(sources.map((p) => p.minerUid).filter((id) => id != null));
    const known = new Set(sources.map((p) => JSON.stringify([normalized(p.paragraphText), p.bbox])));
    for (const p of parsed) {
      if (protectedTypes.has(p.paragraphType))
        barriers.push({ rect: fromPermille(p.bbox, view), owner: p.minerUid, estimatedGraphic:nativeParser && visual.has(p.paragraphType) });
      if (!used.has(p.minerUid) && !known.has(JSON.stringify([normalized(p.paragraphText), p.bbox])))
        sources.push(p);
    }
    // The parser found printed text inside or at the edge of a picture and read it separately: a label, a
    // subcaption, a text box. The picture's frame does not keep it from being translated in its place.
    const pictures = nativeParser ? [] : items.filter((it) => (it.type === "image" || it.type === "chart") && valid(it.bbox));
    const area = (r) => (r[2] - r[0]) * (r[3] - r[1]);
    if (pictures.length) for (const [i, p] of sources.entries()) {
      if (p.visualOwner != null || !(p.paragraphType === "text" || p.physicalCaption) || !valid(p.bbox)) continue;
      const shared = (r) => Math.max(0, Math.min(r[2], p.bbox[2]) - Math.max(r[0], p.bbox[0])) * Math.max(0, Math.min(r[3], p.bbox[3]) - Math.max(r[1], p.bbox[1]));
      const picture = pictures.filter((it) => shared(it.bbox) > 0 && area(p.bbox) < area(it.bbox)).sort((a, b) => shared(b.bbox) - shared(a.bbox))[0];
      if (picture) sources[i] = { ...p, visualOwner: picture.id };
    }
    sources.push(...uncoveredHeadings(sources, chars, view, recovered.tableBounds));
    visualSources(sources, items, chars, view, rasterLabels, figureLabels);
    const paperTitle = items.find((it) => it.page_idx === 0 && it.text_level === 1 && valid(it.bbox));
    const firstSection = items.find(
      (it) =>
        it.page_idx === 0 &&
        it.text_level > 0 &&
        /^(?:abstract|summary|\d*\.?\s*introduction)$/i.test(it.text?.trim())
    );
    const authorArea = (p) =>
      paperTitle &&
      p.pageIndex === 0 &&
      valid(p.bbox) &&
      p.bbox[1] >= paperTitle.bbox[3] - 3 &&
      p.bbox[1] < (firstSection?.bbox?.[1] ?? paperTitle.bbox[3] + 230);
    // Some PDF text layers group the second title line with the author grid.
    const physicalSources = restoreTitleContinuation(
      splitFrontmatter(sources, chars, view, authorArea, saved), chars, view, primaryTitle
    );
    const excerpts = prepareTypewriterExcerpts(joinPublicationImprint(physicalSources,chars,view),chars,view);
    const paragraphsWithHeadings = numberedHeadingLines(joinCaptionCitation(excerpts, chars, view), chars, view);
    for (const p of joinSplitFormula(restoreParentheticalLine(paragraphsWithHeadings,chars,view), chars, view)) {
      if (p.coveredByOCR) continue;
      let type = p.paragraphType || "text";
      const caption = visual.has(type) || type === "caption";
      const existingRects = (p.rects || []).filter(valid);
      const region = union(existingRects) || fromPermille(p.bbox, view);
      const displayMath = /^(?:\$\$(?:(?!\$\$)[\s\S])+\$\$|\\\[(?:(?!\\\])[\s\S])+\\\])$/u.test(
        p.paragraphText?.trim() || ""
      );
      if ((!caption && !prose.has(type)) || displayMath) {
        if (region) barriers.push({ rect: region, owner: p.minerUid });
        continue;
      }
      if (!p.paragraphText?.trim()) continue;
      if (/^\s*[\w.%+'-]+@[\w.-]+\.[A-Za-z]{2,}\s*$/i.test(p.paragraphText)) continue;
      // A footnote consisting solely of a number and a URL has no prose
      // to reflow. Keep its original type, single line and link target.
      if (/^\s*(?:\[\d+\]|\d+[.)]?)\s*https?:\/\/\S+\s*$/iu.test(p.paragraphText)) continue;
      // A name at the left margin and an email at the right often share one
      // physical row. Both retain their exact spelling and alignment.
      if (p.frontMatterLine || authorArea(p)) {
        const byline = /^([^:@]+?)\s+[\w.%+'-]+@[\w.-]+\.[A-Za-z]{2,}\s*$/iu.exec(p.paragraphText);
        if (byline && DeepRead.ParallelVisual.isName(byline[1].trim())) continue;
      }
      let bounded = charactersIn(region, chars);
      if (type === "header" && !bounded.length) continue; // journal logos can be single bitmaps
      if (
        authorArea(p) &&
        type === "text" &&
        !p.context &&
        DeepRead.ParallelVisual.isName(p.paragraphText.replace(/[∗†‡*]/gu, " ")) &&
        (/\p{L}[∗†‡*\d]/u.test(p.paragraphText) || bounded.filter(DeepRead.Typography.bold).length > bounded.length * 0.55)
      )
        continue;
      let ocr = DeepRead.ParallelInline.alignOCR(bounded, p.paragraphText);
      let glyphs = p.inlineGlyphs || (ocr ? bounded : match(bounded, p.paragraphText));
      if (!glyphs.length && existingRects.length && valid(p.bbox)) {
        const original = charactersIn(fromPermille(p.bbox, view), chars);
        ocr = DeepRead.ParallelInline.alignOCR(original, p.paragraphText);
        glyphs = ocr ? original : match(original, p.paragraphText);
        if (glyphs.length) bounded = original;
      }
      if (!glyphs.length && caption && !p.physicalCaption) glyphs = match(chars, p.paragraphText);
      if (type === "text" && glyphs.length && p.paragraphText.length < 120 &&
          /^(?:[A-Z]|\d+)(?:\.\d+)*\.?\s+\p{Lu}/u.test(p.paragraphText) &&
          !/[.!?]$/u.test(p.paragraphText) && glyphs.filter(DeepRead.Typography.bold).length > glyphs.length*.85)
        type = "title";
      const tag = equationTag(glyphs);
      if (tag) {
        barriers.push({ rect: tag.rect, owner: p.minerUid });
        glyphs = glyphs.slice(tag.end);
      }
      const stream = glyphStream(glyphs);
      const oldLayout = p.translationLayout?.units;
      let layout = oldLayout;
      if (!layout?.length || (layout.length === 1 && glyphs.length && type === "text")) {
        const current = DeepRead.TranslationLayout.analyze(stream.text || p.paragraphText, stream.mapping, glyphs, {
          type: type === "list" ? "list" : "text", dashMarkers: creditSection
        }).units;
        if (!layout?.length || current.length > 1) layout = current;
      }
      if (["ref_text", "title", "code_comment", "table_label"].includes(type)) {
        layout = [
          { ...(layout.length === 1 ? layout[0] : {}), sourceText: p.paragraphText, kind: type, marker: "" }
        ];
      }
      if (reuse && p.points?.length && layout.some((u) => !u.translation)) {
        const restored = DeepRead.TranslationLayout.fromPoints({ version: 1, units: layout }, p);
        if (restored) layout = layout.map((u, i) => (u.translation ? u : restored.units[i]));
      }
      const pointTexts = (p.points || []).map((pt) => pt.translation?.trim());
      const pointTranslation = pointTexts.every(Boolean) ? pointTexts.join(" ") : "";
      const joined = reuse && continuationFor?.(p);
      const fragment = joined?.fragments?.find((part) => part.key === `p_${p.pageIndex}_${p.paragraphIndex}`)?.text;
      // The parser read this text inside this frame. If its letters cannot be told apart one by one,
      // the frame still says where the passage is printed.
      const printed = !glyphs.length && (!caption || p.physicalCaption) && !p.inlineGlyphs && !p.nativeOCR && region && bounded.some((c) => glyphText(c).trim()) &&
        carries(bounded, p.paragraphText) ? linesFor(bounded, layout.map((u) => u.sourceText || p.paragraphText)) : null;
      for (const [position, u] of layout.entries()) {
        const single = layout.length === 1;
        let source = u.sourceText || p.paragraphText;
        if (tag && source.startsWith(tag.label)) source = source.slice(tag.label.length).trimStart();
        let local = single ? glyphs : match(glyphs.length ? glyphs : bounded, source);
        if (!single && !local.length && u.marker) {
          const pool = glyphs.length ? glyphs : bounded;
          const rows = linesOf(pool).map(box=>charactersIn(box,pool));
          const matches = rows.filter(row=>normalized(glyphStream(row).text)===normalized(source));
          if (matches.length===1) local=matches[0];
        }
        const orient = local.find((c) => c.rotation != null)?.rotation || 0;
        let rects = orient && type==="figure_label" && local.length ? [union(local.map(c=>c.rect))] : linesOf(local);
        // OCR of a misencoded PDF font verifies the visible words and both
        // ends of their original text run, even when its character map fails.
        if (p.nativeOCR && single && valid(p.inkMask)) rects = existingRects;
        // Whole-figure boxes are not caption frames. For OCR-only prose a typed
        // text box is usable; never guess a split between unmapped list items.
        if (
          !rects.length &&
          (!caption || p.physicalCaption) &&
          single &&
          region &&
          !bounded.some((c) => glyphText(c).trim())
        ) {
          rects = existingRects.length ? existingRects : [region];
        }
        const framed = !local.length && !rects.length && printed?.[position]?.length ? printed[position] : null;
        if (framed) rects = linesOf(framed);
        const rect = union(rects);
        const sourceSize = DeepRead.Typography.metrics(framed || local)?.fontSize || p.typography?.fontSize || 0;
        const size =
          p.centered && local.length
            ? Math.max(...local.map((c) => c.fontSize || 0), sourceSize)
            : sourceSize || Math.min(caption ? 9 : 10, rect ? rect[3] - rect[1] : 10);
        const angle = (orient * Math.PI) / 180;
        // A parser can join the tail of one column to the head of another, or
        // enclose a floating object in the blank space between two text runs.
        // Such text is still translated but cannot safely cover this rectangle.
        const disconnected = rects.some(
          (r, i) =>
            i > 0 &&
            !orient &&
            (r[1] > rects[i - 1][3] + size * 2 ||
              rects[i - 1][1] - r[3] > size * 2.8 ||
              (Math.abs(r[3] - rects[i - 1][3]) < size * 0.5 && r[0] - rects[i - 1][2] > 3 * size))
        );
        const pitches = rects
          .slice(1)
          .map((r, i) => (rects[i][3] - r[3]) / size)
          .filter((n) => n > 0.7 && n < 2)
          .sort((a, b) => a - b);
        const firstBody = markerLength(local, u.marker);
        const modelGlyphs = type === "code_comment" || (orient && type==="figure_label") ? [] : local.slice(firstBody);
        const inline = DeepRead.ParallelInline.describe(
          modelGlyphs,
          withoutMarker(source, u.marker),
          type === "code_comment" ? source : withoutMarker(u.styledText, u.marker),
          size,
          language,
          ocr,
          type === "text" && authorArea(p),
          type === "title",
          { creditList: creditSection, excerptCommands:p.excerptCommands }
        );
        const colorRanges = p.panelHeading && panelColors?.get(String(rect));
        if (colorRanges && /^\*\*[^*]+\*\*$/u.test(inline.modelText)) {
          let marked = inline.modelText.slice(2,-2);
          const spans = [];
          for (const range of colorRanges) {
            const at = marked.indexOf(range.text);
            if (at < 0 || marked.indexOf(range.text, at+1) !== -1) continue;
            marked = marked.slice(0,at) + "**" + range.text + "**" + marked.slice(at+range.text.length);
            spans.push({face:"**",text:range.text,samples:range.samples});
          }
          if (spans.length) {
            inline.modelText = inline.styled = marked;
            inline.emphasis = spans;
            inline.panelBold = true;
          }
        }
        if (type === "table_label")
          for (const token of inline.tokens) {
            if (token.kind === "math" && /^[\p{Script=Greek}\p{Sm}]$/u.test(token.display)) token.kind = "literal";
          }
        // Some OCR engines label an isolated equation as text. It belongs to
        // the original artwork even if a neighbouring text box overlaps it.
        const words = inline.modelText
          .replace(/⟦D+\d+⟧/gu, "")
          .replace(/\b(?:log|ln|exp|sin|cos|tan|max|min)\b/gu, "");
        if (inline.tokens.some((t) => t.kind === "tex" || t.kind === "math") && !/[\p{L}\p{N}]/u.test(words)) {
          if (rect || region) barriers.push({ rect: rect || region, owner: p.minerUid });
          continue;
        }
        const bodyChars = local.filter((c) => glyphText(c).trim());
        const primaryFace = bodyChars.find((c) => c.fontSize >= size * 0.85)?.fontName || "";
        const fontFamily = DeepRead.PaperStyles?.sourceFamily(primaryFace);
        const block = {
          source,
          ...inline,
          marker: u.marker || "",
          indent: u.indentEm || 0,
          hanging: u.hangingEm || 0,
          rect,
          rects,
          size,
          direction: [Math.cos(angle), Math.sin(angle)],
          sourceBaseline: !orient ? firstBaseline(bodyChars,rects[0],size) : undefined,
          pitch: pitches[Math.floor(pitches.length / 2)],
          title: type === "title",
          caption,
          fontFamily,
          sans: fontFamily === "sans",
          allItalic: bodyChars.length > 0 && bodyChars.every(DeepRead.Typography.italic),
          boldTitle: !bodyChars.length || bodyChars.filter(DeepRead.Typography.bold).length > bodyChars.length / 2,
          owner: p.minerUid,
          matched: !!local.length || !!p.nativeOCR || !!framed,
          ...(framed ? { framed: true } : {}),
          mixed:
            disconnected ||
            (type === "text_with_equation" && !local.length && !inline.tokens.some((t) => t.kind === "tex"))
        };
        block.visualOwner = p.visualOwner;
        if (p.panelHeading) block.panelHeading = true;
        if (p.stageNote) block.stageNote = true;
        block.typewriterBody = p.typewriterBody;
        block.typewriterHeading = p.typewriterHeading;
        block.role = type;
        if (!orient && local.length && ["text", "text_with_equation", "list"].includes(type)) {
          const glyphs = local.slice(firstBody);
          const { text, mapping } = glyphStream(glyphs);
          const sentences = DeepRead.ParallelSentences.ranges(text);
          if (sentences.length > 1) {
            const rects = sentences.map(({ start, end }) => linesOf(glyphs.slice(mapping[start], mapping[end - 1] + 1)));
            if (rects.every(lines => lines.length)) block.sentenceRects = rects;
          }
        }
        block.headingLevel=p.headingLevel;
        block.layoutPart=p.layoutPart;
        if (p.layoutPart === "runningTitle" && local.some(c => /CMCSC|small[-_ ]?caps/iu.test(c.fontName || "")))
          block.boldTitle = true;
        block.contentsLeader=p.contentsLeader;
        block.captionKind=p.captionKind;
        block.frontMatter=authorArea(p) && type==="text" &&
          (p.frontMatterLine || p.verbatim || DeepRead.ParallelVisual.isName(p.paragraphText) ||
          (p.paragraphText.match(/\p{Lu}[\p{L}.’-]+\s+\p{Lu}[\p{L}.’-]+[\d,;¹²³∗†]/gu)||[]).length>=2 || /@|^\s*[\d*∗†‡]|\b(?:University|Institute|Laboratory)\b/u.test(p.paragraphText.slice(0,80)));
        if (p.flushLeft) block.flushLeft = true;
        if (p.flushRight) block.flushRight = true;
        block.verbatim = !!p.verbatim || !/[\p{L}\p{N}]/u.test(block.modelText.replace(/⟦D+\d+⟧/gu,"")) ||
          // The letter of a panel: "a", "(b)". Nothing to translate, and no reason to ask a model.
          ((type === "text" || p.physicalCaption) && single && !u.marker && /^\(?[A-Za-z]\)?[.:]?$/u.test(source.trim()));
        if (p.codeVerbatim || (!block.verbatim && !block.title && !block.caption && (type === "text" || type === "text_with_equation") &&
            isCodeExcerpt(p.paragraphText, { monoRatio: local.length ? local.filter((c) => DeepRead.Typography.monospace(c)).length / local.length : 0 }))) {
          block.verbatim = true;
          block.codeVerbatim = true;
        }
        block.context = p.context;
        block.hint = p.hint;
        if (p.panelCaption) block.panelCaption = true;
        block.documentTitle = type === "title" && primaryTitle != null && p.minerUid === primaryTitle;
        if (["table_label", "figure_label", "formula_note", "code_comment"].includes(type)) {
          block.caption = true;
          block.verifiedLabel = true;
        }
        if (type === "algorithm_step" && rects.length === 1) block.verifiedLabel = true;
        if (!block.panelBold && (block.title || type === "header" || type === "code_comment" || type === "figure_label" || type === "table_label"))
          block.styleSamples = local
            .filter((c) => valid(c.rect))
            .slice(0, 15)
            .map((c) => c.rect);
        if (p.creditLabel) {
          block.creditLabel = true;
          block.styleSamples = local.filter(c=>valid(c.rect) && /\p{L}/u.test(glyphText(c))).map(c=>c.rect);
        }
        if (rects.length === 1 && bodyChars.length > 0 && bodyChars.length <= 90) {
          block.linkSamples = local
            .slice(firstBody)
            .filter((c) => glyphText(c).trim() && valid(c.rect))
            .map((c) => c.rect);
        }
        if (p.inkMask) block.inkMask = p.inkMask;
        if (p.originalLabelRect) block.originalLabelRect=p.originalLabelRect;
        if (p.nativeOCR) { block.nativeOCR = true; block.lightInk = p.lightInk; block.labelBold = p.labelBold; }
        if (type === "ref_text" && rects.length > 1 && !orient) {
          const starts = rects
            .slice(1)
            .map((r) => r[0])
            .sort((a, b) => a - b);
          block.hanging = Math.max(0, (starts[Math.floor(starts.length / 2)] - rect[0]) / size);
          block.indent = Math.max(0, (rects[0][0] - rect[0]) / size);
        } else if (type === "ref_text") block.hanging = 0;
        if (block.allItalic && rects.length === 1 && /^[A-Z]\.$/u.test(block.marker)) block.title = true;
        const label = inline.tokens[0];
        block.centered = !!p.centered;
        if (rect && !orient && !p.flushLeft && (type === "title" || authorArea(p) || type === "header")) {
          const middle = (rect[0] + rect[2]) / 2,
            pageMiddle = (view[0] + view[2]) / 2;
          const sameCenter = rects.every((r) => Math.abs((r[0] + r[2]) / 2 - middle) < size * 0.9);
          // A short translation keeps the same centre as a centred source
          // title/affiliation. Also recognize the centre of a single column.
          const centeredInColumn =
            type === "title" &&
            rects.length === 1 &&
            items.some((it) => {
              if (it.type !== "text" || it.text_level || !valid(it.bbox)) return false;
              const col = fromPermille(it.bbox, view);
              return (
                col[0] < rect[0] - size &&
                col[2] > rect[2] + size &&
                Math.abs(col[3] - rect[1]) < 4 * size &&
                Math.abs((col[0] + col[2]) / 2 - middle) < size * 0.65
              );
            });
          if (sameCenter && (Math.abs(middle - pageMiddle) < size * 0.8 || centeredInColumn)) block.centered = true;
        }
        if (
          block.title &&
          !block.marker &&
          ["number", "section"].includes(label?.kind) &&
          label.start === 0 &&
          label.rect
        ) {
          const following = bodyChars.find(
            (c) => c.rect?.[0] >= label.rect[2] - 0.1 && c.rect[2] > label.rect[2] + 0.1
          );
          if (following && following.rect[0] - label.rect[2] > size * 0.35)
            block.headingNumber = { id: label.id, width: following.rect[0] - label.rect[0] };
        }
        if (firstBody && rect && local[firstBody]?.rect && !orient) {
          block.markerRect = union(
            local
              .slice(0, firstBody)
              .filter((c) => glyphText(c).trim())
              .map((c) => c.rect)
              .filter(valid)
          );
          block.markerIndent = Math.max(0, (local[firstBody].rect[0] - rect[0]) / size);
          if (rects.length > 1) block.hanging = Math.max(0, (rects[1][0] - rect[0]) / size);
        }
        // Some list frames start at the first word, with the printed dash
        // outside the frame. Keep that glyph on the page as the list marker.
        if (!block.markerRect && /^[•–—-]$/u.test(block.marker) && rects.length && !orient) {
          const line = rects[0];
          block.outsideMarker = chars.some(c => glyphText(c) === block.marker && valid(c.rect) &&
            c.rect[2] <= line[0] - 1 && line[0] - c.rect[2] < size * 1.5 &&
            Math.abs((c.rect[1] + c.rect[3] - line[1] - line[3]) / 2) < size * .4);
        }
        const old = reuse ? (single && fragment) || u.translation || (single ? pointTranslation : "") : "";
        const contact=(p.frontMatterLine || authorArea(p)) && contactTranslation(inline.modelText,source,language);
        if (contact) block.verbatim=true;
        const peerReview = /^zh(?:-|$)/iu.test(language) && u.marker && withoutMarker(source,u.marker).trim()==="Review" &&
          /\bReview\s+[•‣◦▪●]\s*Repository\s+[•‣◦▪●]\s*Archive\b/iu.test(p.paragraphText)
          ? (language==="zh-TW" || language==="zh-Hant" ? "評審" : "评审") : "";
        const fixed = contact || peerReview || (p.creditLabel && /^(?:zh|zh-CN|zh-Hans)$/iu.test(language) && p.creditLabel) || (["table_label","figure_label"].includes(type) &&
          DeepRead.ParallelVisual.compactLabel(source, language, p.languagePairs, inline.modelText));
        block.translation =
          fixed || (block.verbatim ? inline.modelText : DeepRead.ParallelInline.fromLegacy(block, old));
        if (!clippedLabels?.has(block.owner)) units.push(block);
      }
    }
    // An estimated figure box can include a neighbouring caption's last
    // printed line. One physical line then appears as both label and caption.
    const captions = units.filter(u => u.caption && u.role !== "figure_label" && u.matched &&
      /^(?:Fig(?:ure)?\.?|Table)\s+\d+/iu.test(u.source));
    for (let i = units.length - 1; i >= 0; i--) {
      const label = units[i];
      if (label.role !== "figure_label" || !label.rect || label.source.length < 6) continue;
      if (captions.some(c => c !== label && normalized(c.source).includes(normalized(label.source)) &&
          c.rects.some(r => inside(r, label.rect[0], label.rect[1], 1) && inside(r, label.rect[2], label.rect[3], 1))))
        units.splice(i, 1);
    }
    const bbox = (r) => ({ left: r[0], top: r[1], right: r[2], bottom: r[3] });
    const { layoutRectsOverlap } = DeepRead.ParallelTypeset.engine().FitModelParts.rects;
    const overlaps = (a, b, tolerance) => layoutRectsOverlap(bbox(a), bbox(b), tolerance);
    const blocked = (unit, candidate, tolerance, others = units) =>
      barriers.some(
        (b) =>
          b.rect &&
          overlaps(candidate, b.rect, tolerance) &&
          // Old text-layer caches may extend the next figure's estimated
          // region above the previous caption. The label's own PDF glyphs
          // and identified figure still determine its physical location.
          !(b.estimatedGraphic && unit.matched && unit.verifiedLabel && unit.visualOwner != null) &&
          !(b.estimatedGraphic && unit.caption && unit.matched && /^(?:Fig(?:ure)?\.?|Table|Tab\.)\s+(?:\d+|[IVXLCDM]+)\b/iu.test(unit.source)) &&
          !(unit.caption && unit.matched && unit.owner != null && b.owner === unit.owner) &&
          !(unit.visualOwner != null && b.owner === unit.visualOwner && (unit.verifiedLabel || unit.matched))
      ) ||
      others.some((other) => other !== unit && valid(other.rect) && overlaps(candidate, other.rect, tolerance));
    const fromPDF = (u) => /^(?:pdf-heading|pdf-prose|uncovered):/u.test(String(u.owner));
    // A passage placed by its frame alone that would cover a formula or its neighbour: the frame is not exact
    // enough. Its printed lines are then found one by one, see `uncoveredLines`.
    for (const unit of units) if (unit.framed && blocked(unit, unit.rect, 2.6, units.filter((other) => !fromPDF(other))))
      Object.assign(unit, { rect: null, rects: [], matched: false, framed: false });
    // One printed line read twice, by the parser and from the PDF's own text: the parser's stays.
    for (let i = units.length - 1; i >= 0; i--) {
      const again = units[i];
      if (!valid(again.rect) || !fromPDF(again)) continue;
      const text = normalized(again.source);
      if (units.some((u) => u !== again && valid(u.rect) && !u.verbatim && normalized(u.source).includes(text) &&
          Math.max(0, Math.min(u.rect[2], again.rect[2]) - Math.max(u.rect[0], again.rect[0])) *
          Math.max(0, Math.min(u.rect[3], again.rect[3]) - Math.max(u.rect[1], again.rect[1])) > area(again.rect) * 0.5)) units.splice(i, 1);
    }
    for (const unit of units) {
      const r = unit.rect;
      const obstructed = (candidate, tolerance) => blocked(unit, candidate, tolerance);
      // A short last line can lie beside the top of a display equation.
      // The glyph masks stay on that line; shorten the typesetting frame by
      // the small amount of clear leading occupied by the neighbouring box.
      if (valid(r) && unit.matched && unit.direction[0] > .99 && obstructed(r,.6)) {
        const near = Math.min(2.5,unit.size*.24);
        for (const side of [1,3]) {
          const edge = r[side], inner = side === 1 ? edge+near : edge-near;
          const candidate = r.slice();
          candidate[side] = inner;
          if (!valid(candidate) || obstructed(candidate,.6) || unit.rects.some(line=>obstructed(line,.6))) continue;
          r[side] = inner;
          break;
        }
      }
      unit.placed = !!(
        valid(r) &&
        inside(view, r[0], r[1], 1) &&
        inside(view, r[2], r[3], 1) &&
        !unit.mixed &&
        !obstructed(r, 0.6)
      );
      // Why its translation is listed beside the page instead of standing in its place.
      if (!unit.placed) unit.unplaced = !valid(r) || !inside(view, r[0], r[1], 1) || !inside(view, r[2], r[3], 1) ? "nowhere" : unit.mixed ? "mixed" : "overlap";
      if (unit.placed) {
        if (unit.documentTitle && unit.direction[0] > 0.99) {
          const cap = unit.size * (unit.rects.length > 1 ? 0.46 : 0.18);
          let above = Math.min(cap, view[3] - r[3]),
            below = Math.min(cap, r[1] - view[1]);
          for (const c of chars) {
            const other = c.rect;
            if (!valid(other) || other[2] <= r[0] || other[0] >= r[2]) continue;
            if (other[1] >= r[3]) above = Math.min(above, Math.max(0, other[1] - r[3] - 1));
            if (other[3] <= r[1]) below = Math.min(below, Math.max(0, r[1] - other[3] - 1));
          }
          if (above && obstructed([r[0], r[3], r[2], r[3] + above], 0)) above = 0;
          if (below && obstructed([r[0], r[1] - below, r[2], r[1]], 0)) below = 0;
          unit.titleInsets = [above, below];
        }
        // The Latin glyph box can be shorter than one CJK em. Descenders may
        // use a little clear leading below it, without moving the paragraph top.
        const clearance = Math.min(2.2, unit.size * 0.22, r[1] - view[1]);
        if (clearance > 0 && !obstructed([r[0], r[1] - clearance, r[2], r[1]], 0)) unit.clearance = clearance;
        // PDF text-layer metrics can fall just inside the ink, especially italic tails.
        // Allow a narrow bleed on the background only when no neighbouring frame is hit.
        const pad = unit.matched ? Math.min(1.3, unit.size * 0.12) : 0;
        unit.masks = unit.inkMask
          ? [unit.inkMask]
          : unit.rects.map((line) => {
              const mask = [
                Math.max(view[0], line[0] - pad),
                Math.max(view[1], line[1] - pad),
                Math.min(view[2], line[2] + pad),
                Math.min(view[3], line[3] + pad)
              ];
              // Some embedded fonts report a box for just the middle of the
              // letters. Keep the text anchor, but erase the caps and descenders
              // that fall outside the narrow box on the PDF canvas.
              if (
                pad && unit.direction[0] > 0.99 && !unit.verifiedLabel &&
                (unit.role === "text" || unit.title || unit.caption) &&
                line[3] - line[1] < unit.size * 0.58
              ) {
                const extent = [
                  mask[0],
                  Math.max(view[1], line[1] - unit.size * 0.28),
                  mask[2],
                  Math.min(view[3], line[3] + unit.size * 0.39)
                ];
                if (!obstructed(extent, 0)) return extent;
              }
              return obstructed(mask, 0) ? line : mask;
            });
        // The column measure is the common edge of full lines. Optical
        // punctuation can protrude slightly beyond it; the last line is free.
        const ends = unit.rects.slice(0,-1).map(line=>line[2]).sort((a,b)=>a-b);
        const edge = ends[Math.floor((ends.length-1)/2)];
        const tolerance = unit.size*0.30;
        unit.justified = ends.length>=2 && unit.direction[0]>.99 &&
          r[2]-edge<=unit.size*.55 && ends.filter(x=>Math.abs(x-edge)<=tolerance).length>ends.length/2;
        if (unit.justified) unit.columnRight=edge;

      }
    }
    const bodyPitches = new Map();
    const styleKey = (u) => Math.round(u.size * 2);
    for (const u of units) {
      if (u.title || u.caption || !u.pitch) continue;
      const key = styleKey(u);
      if (!bodyPitches.has(key)) bodyPitches.set(key, []);
      bodyPitches.get(key).push(u.pitch);
    }
    for (const pitches of bodyPitches.values()) pitches.sort((a, b) => a - b);
    for (const u of units) {
      const samples = bodyPitches.get(styleKey(u));
      u.bodyPitch = samples?.length ? samples[Math.floor(samples.length / 2)] : 1.2;
    }
    return units;
  }

  const identity = (u) => JSON.stringify([u.source, u.styled, u.originalLabelRect || u.rect, u.marker]);
  const contract = u => JSON.stringify([u.modelText,(u.tokens || []).map(s=>[s.kind,s.source,s.display]),
    ...(u.context?.length || u.hint ? [u.context || null,u.hint || ""] : [])]);
  // v1.11 split interval endpoints into citation slots and could include
  // ", a 2D" in a glyph crop. Move only these verified boundaries in old records.
  function migrateInlineMath(unit, entry) {
    let previous;
    try {
      previous = JSON.parse(entry.contract);
    } catch {
      return "";
    }
    if (!Array.isArray(previous) || !Array.isArray(previous[1]) || !previous[1].length) return "";
    const [oldModel, oldTokens, ...context] = previous;
    if (
      typeof oldModel !== "string" ||
      JSON.stringify(context) !==
        JSON.stringify(unit.context?.length || unit.hint ? [unit.context || null, unit.hint || ""] : [])
    )
      return "";
    const pattern = /⟦D+\d+⟧/gu,
      oldIDs = oldModel.match(pattern) || [],
      tokens = unit.tokens || [];
    if (
      oldIDs.length !== oldTokens.length ||
      !oldTokens.every((t) => Array.isArray(t) && typeof t[1] === "string")
    )
      return "";
    const compact = (t) => t.replace(/\s+/gu, "");
    const expand = (model, list) => {
      let i = 0;
      return compact(model.replace(pattern, () => list[i++] || ""));
    };
    if (
      expand(
        oldModel,
        oldTokens.map((t) => t[1])
      ) !==
      expand(
        unit.modelText,
        tokens.map((t) => t.source)
      )
    )
      return "";
    const replyIDs = typeof entry.text === "string" ? entry.text.match(pattern) || [] : [];
    if (replyIDs.length !== oldIDs.length || !oldIDs.every((id) => replyIDs.includes(id))) return "";
    const ids = new Map(),
      pairs = new Map();
    let j = 0;
    for (let i = 0; i < oldTokens.length; i++, j++) {
      const [kind, source, display] = oldTokens[i],
        t = tokens[j];
      if (!t) return "";
      if (t.kind === kind && t.source === source && t.display === display) {
        ids.set(oldIDs[i], t.id);
        continue;
      }
      if (t.kind !== "math" || kind !== "math") return "";
      const next = oldTokens[i + 1];
      if (
        /[∈∉]$/u.test(source.trimEnd()) &&
        next?.[0] === "citation" &&
        compact(t.source) === compact(source + next[1])
      ) {
        pairs.set(oldIDs[i], oldIDs[i + 1]);
        ids.set(oldIDs[i], t.id);
        i++;
        continue;
      }
      const dimension = /,\s*a\s+([23])D$/u.exec(source);
      if (
        dimension &&
        /^zh(?:-|$)/iu.test(unit.language) &&
        compact(source.slice(0, dimension.index)) === compact(t.source) &&
        tokens[j + 1]?.kind === "number" &&
        tokens[j + 1].source === dimension[1]
      ) {
        ids.set(oldIDs[i], t.id + "，" + tokens[++j].id + "D");
        continue;
      }
      return "";
    }
    if (j !== tokens.length || !entry.text) return "";
    let text = entry.text;
    for (const [id, next] of pairs) {
      const adjacent = new RegExp(id + "\\s*" + next, "u");
      if (!adjacent.test(text)) return "";
      text = text.replace(adjacent, id);
    }
    text = text.replace(pattern, (id) => ids.get(id) || id);
    return DeepRead.ParallelInline.valid(unit, text) ? text : "";
  }

  function hydrate(units, entries) {
    const bySource = new Map((entries || []).map((e) => [e.identity, e]));
    // Tier-2 lookup tables: tolerate minor OCR/parser bbox jitter or emphasis
    // drift while keeping strict modelText + token + context safety.
    const byContract = new Map();
    const byCore = new Map();
    // Before protected expressions, style detection and the last punctuation
    // glyph were part of the cache key. Recover only one matching physical frame.
    const legacy = new Map();
    for (const entry of entries || []) {
      let parts;
      try { parts = JSON.parse(entry.identity); } catch { parts = null; }
      const rect = Array.isArray(parts) && valid(parts[2]) ? parts[2] : null;
      const source = Array.isArray(parts) && typeof parts[0] === "string" ? parts[0] : "";
      const marker = Array.isArray(parts) && typeof parts[3] === "string" ? parts[3] : "";
      if (!entry.contract) {
        if (!rect) continue;
        const key = JSON.stringify([source, marker]);
        if (!legacy.has(key)) legacy.set(key, []);
        legacy.get(key).push({ rect, entry });
        continue;
      }
      const item = { rect, source, marker, entry };
      if (!byContract.has(entry.contract)) byContract.set(entry.contract, []);
      byContract.get(entry.contract).push(item);
      try {
        const parsed = JSON.parse(entry.contract);
        if (Array.isArray(parsed) && parsed.length > 2) {
          const core = JSON.stringify([parsed[0], parsed[1]]);
          if (!byCore.has(core)) byCore.set(core, []);
          byCore.get(core).push(item);
        }
      } catch {}
    }
    const boxDistance = (a, b) => Math.max(
      Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]), Math.abs(a[3] - b[3])
    );
    const pickNear = (candidates, u) => {
      if (!candidates?.length) return null;
      const sameMarker = candidates.filter((c) => c.marker === (u.marker || ""));
      const pool = sameMarker.length ? sameMarker : candidates;
      if (pool.length === 1) {
        const only = pool[0];
        if (!valid(u.rect) || !only.rect) return only.entry;
        const limit = Math.max(24, (u.size || 10) * 3);
        if (boxDistance(u.rect, only.rect) <= limit || (u.source && u.source.length >= 24 && normalized(only.source) === normalized(u.source))) {
          return only.entry;
        }
        return null;
      }
      if (!valid(u.rect)) return null;
      const limit = Math.max(12, (u.size || 10) * 2);
      const ranked = pool
        .filter((c) => c.rect)
        .map((c) => ({ entry: c.entry, dist: boxDistance(u.rect, c.rect) }))
        .filter((c) => c.dist <= limit)
        .sort((a, b) => a.dist - b.dist);
      if (!ranked.length) return null;
      if (ranked.length > 1 && Math.abs(ranked[0].dist - ranked[1].dist) < 1) return null;
      return ranked[0].entry;
    };
    const origin = new Map();
    const coreContract = (u) => JSON.stringify([u.modelText, (u.tokens || []).map((s) => [s.kind, s.source, s.display])]);
    for (const u of units) {
      const wantContract = contract(u);
      let cached = bySource.get(identity(u));
      let matchedByCore = false;
      if (!cached) {
        cached = pickNear(byContract.get(wantContract), u);
      }
      // If a cached entry was translated WITH fuller cross-page context and the
      // current single-page view has no context/hint yet, reuse it safely.
      // (Never the reverse: when u requires context, an isolated entry is rejected.)
      if (!cached && !u.context?.length && !u.hint) {
        const fromContext = pickNear(byCore.get(coreContract(u)), u);
        if (fromContext) {
          cached = fromContext;
          matchedByCore = true;
        }
      }
      if (cached?.by || cached?.review) origin.set(u, cached);
      if (cached?.manual && (cached.contract === wantContract || matchedByCore) && DeepRead.ParallelInline.valid(u,cached.text)) {
        u.translation = cached.text;
        u.manual = true;
        u.revisions = cached.revisions || [];
        u.termBase = cached.replaces;
        u.bridge = null;
        continue;
      }
      if (u.translation && !translationIssue(u, u.translation)) {
        if (cached?.replaces === u.translation && (cached.contract === wantContract || matchedByCore) && !translationIssue(u, cached.text)) {
          u.termBase=u.translation;
          u.translation=cached.text;
        }
        continue;
      }
      u.translation="";
      u.bridge = null;
      if (!cached && valid(u.rect)) {
        const candidates = (legacy.get(JSON.stringify([u.source, u.marker])) || []).filter(({rect}) =>
          u.rect.every((v, i) => Math.abs(v - rect[i]) <= (i === 2 ? u.size * 1.15 : 0.75)));
        if (candidates.length === 1) cached = candidates[0].entry;
      }
      if (!cached || cached.lost) continue;
      if (cached.loose && typeof cached.text === "string" && cached.text.trim()) {
        // Without placeholders the text stands for itself.
        if (/⟦D+\d+⟧/u.test(cached.text) && cached.contract !== wantContract) continue;
        u.translation = cached.text;
        u.loose = true;
        u.review = cached.review;
        continue;
      }
      if (cached.bridge?.kind === "absorbed" && typeof cached.text === "string" && cached.text.trim()) {
        u.translation = cached.text;
        u.bridge = cached.bridge;
        continue;
      }
      if ((cached.codeVerbatim || cached.retainedOriginal) && typeof cached.text === "string") {
        // The reader asks for this page again: what stayed in the original is open once more.
        if (cached.review && u.redo) continue;
        u.translation = cached.text;
        u.review = cached.review;
        if (cached.codeVerbatim) u.codeVerbatim = true;
        if (cached.retainedOriginal) u.retainedOriginal = true;
        continue;
      }
      if ((cached.contract === wantContract || matchedByCore) &&
          (cached.bridge?.kind === "owner" || cached.bridge?.kind === "suffix" || cached.bridge?.kind === "prefix" || cached.bridge?.kind === "split")) {
        u.bridge = cached.bridge;
        u.translation = cached.text;
        if (cached.replaces) u.termBase = cached.replaces;
        if (u.translation && translationIssue(u, u.translation)) {
          u.translation = "";
          u.bridge = null;
        }
        continue;
      }
      if ((cached.contract === wantContract || matchedByCore) && DeepRead.ParallelInline.valid(u,cached.text)) {
        u.translation=cached.text;
        if (cached.replaces) u.termBase=cached.replaces;
      }
      else if (!cached.contract) u.translation=DeepRead.ParallelInline.fromLegacy(u,cached.text);
      else u.translation=migrateInlineMath(u,cached);
      if (u.translation && translationIssue(u, u.translation)) u.translation = "";
    }
    for (const [u, row] of origin) if (u.translation === row.text) {
      if (row.by) u.by ||= row.by;
      if (row.review && !row.manual) u.review = row.review;
    }
    for (const u of units) {
      if (!u.panelCaption || u.translation || u.tokens?.length || !u.rect) continue;
      const name = normalized(u.source);
      const translations = new Set(units.filter(cell => cell.role==="table_label" && cell.translation &&
        !cell.tokens?.length && cell.rect && normalized(cell.source)===name &&
        u.rect[1]-cell.rect[3]>=6 && u.rect[1]-cell.rect[3]<=55).map(cell=>cell.translation.replace(/\*+/ug,"")));
      if (translations.size === 1) {
        const [text] = translations;
        if (DeepRead.ParallelInline.valid(u,text)) u.translation = text;
      }
    }
  }
  // Same words, apart from line-end hyphens, spacing and ligatures.
  const tight = (text) => String(text || "").normalize("NFKC")
    .replace(/(?<=\p{L})[-‐\u00ad]\s*(?=\p{Ll})/gu, "").replace(/\s+/gu, "");
  const TOKEN = /⟦D+\d+⟧/gu;
  const looseKey = (model, tokens) => JSON.stringify([
    tight(String(model || "").replace(TOKEN, "⟦#⟧")), tokens.map(([kind, source]) => [kind, tight(source)])]);

  /** Index of a paper's saved translations, for adopt(). entries: DeepRead.Papers.translations() */
  function library(entries) {
    const exact = new Map(), core = new Map(), loose = new Map();
    const add = (map, key, item) => { if (!map.has(key)) map.set(key, []); map.get(key).push(item); };
    for (const item of entries || []) {
      const { entry } = item;
      // A stitched sentence also carries words of its neighbour. It only fits the same two frames.
      if (entry.bridge || entry.lost || entry.loose || entry.retainedOriginal || entry.codeVerbatim || !entry.text.trim()) continue;
      let parts;
      try { parts = JSON.parse(entry.contract); } catch { continue; }
      if (!Array.isArray(parts) || !Array.isArray(parts[1])) continue;
      add(exact, entry.contract, item);
      add(core, JSON.stringify([parts[0], parts[1]]), item);
      add(loose, looseKey(parts[0], parts[1]), { ...item, model: parts[0] });
    }
    return { exact, core, loose, size: exact.size };
  }

  /** Long passages of a library by their letters. `letters`: how the caller reads a text. Made when first asked for. */
  function wholeIn(saved, letters) {
    if (saved.whole) return saved.whole;
    saved.whole = new Map();
    for (const list of saved.exact.values()) for (const { entry, at } of list) {
      let source, rect;
      try { [source, , rect] = JSON.parse(entry.identity); } catch { continue; }
      if (typeof source !== "string" || source.length < 40) continue;
      const text = letters(source);
      saved.whole.set(text, [...(saved.whole.get(text) || []), { at, manual: !!entry.manual, placed: !!rect }]);
    }
    return saved.whole;
  }

  /**
   * Fill passages that have no translation on this page from the rest of the paper:
   * another PDF copy, another page numbering, another parser. The words, protected
   * expressions and required context must be the same; the position need not be.
   */
  function adopt(units, saved, { index, resetAt = 0, entries = [] } = {}) {
    const adopted = [];
    if (!saved?.size) return adopted;
    const undone = new Map(entries.filter((row) => row.undone).map((row) => [row.identity, row.at || Infinity]));
    const pick = (list, unit) => {
      // What the user corrected also holds for a page that is translated anew, wherever it was corrected.
      const usable = (list || []).filter((item) => (item.entry.manual ? !(item.at < undone.get(identity(unit))) : item.at >= resetAt));
      if (usable.length < 2) return usable[0];
      const best = usable.reduce((a, b) => DeepRead.Papers.prefer({ ...a.entry, at: a.at, item: a }, { ...b.entry, at: b.at, item: b }).item);
      if (best.entry.manual || unit.source.length >= 24 || new Set(usable.map((item) => item.entry.text)).size === 1) return best;
      // A short label can mean different things on different pages.
      const here = usable.filter((item) => item.page === index);
      return here.length && new Set(here.map((item) => item.entry.text)).size === 1 ? here[0] : undefined;
    };
    for (const u of units) {
      if (u.manual || u.bridge || u.verbatim || u.codeVerbatim || (u.retainedOriginal && !u.review)) continue;
      const tokens = (u.tokens || []).map((t) => [t.kind, t.source, t.display]);
      const free = !u.context?.length && !u.hint;
      let item = pick(saved.exact.get(contract(u)), u);
      if (!item && free) item = pick(saved.core.get(JSON.stringify([u.modelText, tokens])), u);
      let text = item?.entry.text;
      if (!item && free) {
        item = pick(saved.loose.get(looseKey(u.modelText, tokens)), u);
        text = item?.entry.text;
        const before = item?.model.match(TOKEN) || [], now = (u.modelText || "").match(TOKEN) || [];
        if (item && (before.length !== now.length || new Set(before).size !== before.length)) continue;
        if (before.length) {
          const ids = new Map(before.map((id, i) => [id, now[i]]));
          text = text.replace(TOKEN, (id) => ids.get(id) || id);
        }
      }
      if (!item) continue;
      const { entry } = item;
      if (u.translation && !u.review && !(entry.manual && text !== u.translation)) continue;
      if (entry.manual ? !DeepRead.ParallelInline.valid(u, text) : translationIssue(u.review ? { ...u, loose: false, retainedOriginal: false } : u, text)) continue;
      if (u.review) Object.assign(u, { loose: false, retainedOriginal: false, review: undefined });
      u.translation = text;
      if (entry.replaces) u.termBase = entry.replaces;
      if (entry.manual) { u.manual = true; u.revisions = entry.revisions || []; }
      u.by = entry.by;
      // Only borrowed: taken back over there, it is gone here as well.
      u.borrowed = !!(entry.manual && item.otherEdition);
      adopted.push({ unit: u, at: item.at, borrowed: u.borrowed });
    }
    return adopted;
  }

  /**
   * After the PDF was parsed again a passage can read a little differently, or have another cut. Its saved
   * translation no longer fits letter by letter, but it is still the text of this place. Shows it there, so
   * that no page turns back to the original. `stale`: a letter or digit differs, so it is translated anew. What
   * was corrected by hand is kept and marked for checking instead.
   */
  function nearby(units, rows) {
    // Greek letters are printed as such and written as commands: they do not count.
    const letters = (source) => spelled(source).replace(/\p{Script=Greek}/gu, "");
    const found = new Map(), open = units.filter((u) => !u.translation && !u.verbatim && valid(u.rect));
    if (!open.length || !rows?.length) return found;
    const shownAs = new Set(units.map((u) => u.translation).filter(Boolean)), area = (r) => (r[2] - r[0]) * (r[3] - r[1]);
    const old = [];
    for (const row of rows) {
      if (!row.text?.trim() || !row.contract || row.bridge || row.lost || row.codeVerbatim || row.retainedOriginal || shownAs.has(row.text)) continue;
      try {
        const [source, , rect] = JSON.parse(row.identity), [, tokens] = JSON.parse(row.contract);
        const text = letters(source);
        if ((valid(rect) || text.length >= 40) && text.length >= 12) old.push({ row, rect: valid(rect) ? rect : null, text, tokens: tokens || [], grams: grams(text) });
      } catch { /* A row of another format. */ }
    }
    const texts = units.map((u) => letters(u.source));
    // One old passage that is read as two now, each in its own column: each shows its share of the old text.
    const partOf = (u, text, own) => {
      if (text.length < 20) return null;
      const item = old.find((item) => item.text.length > text.length + 11 && share(own, item.text) >= 0.95 &&
        texts.some((other, i) => units[i] !== u && other !== text && other.length >= 12 && item.text.includes(other.slice(0, 12)) && item.text.includes(other.slice(-12)) && !text.includes(other)));
      if (!item) return null;
      // The same words can stand in it twice. The right pair is as far apart as this half is long.
      const all = (words) => { const list = []; for (let at = item.text.indexOf(words); at >= 0; at = item.text.indexOf(words, at + 1)) list.push(at); return list; };
      const ends = all(text.slice(-12));
      const [found] = all(text.slice(0, 12)).flatMap((from) => ends.map((at) => ({ from, to: at + 12, off: Math.abs(at + 12 - from - text.length) }))).sort((a, b) => a.off - b.off);
      return found && found.off <= text.length * 0.2 ? { item, from: found.from / item.text.length, to: found.to / item.text.length } : null;
    };
    // The end of a sentence or clause next to this share of the text.
    const stop = (text, part) => {
      if (part < 0.03 || part > 0.97) return part < 0.5 ? 0 : text.length;
      const ends = [...text.matchAll(/[。！？；，、.!?;,][”’）)」』]*\s*/gu)].map((m) => m.index + m[0].length).filter((at) => at < text.length);
      return ends.sort((a, b) => Math.abs(a - part * text.length) - Math.abs(b - part * text.length))[0] ?? Math.round(part * text.length);
    };
    const flat = (token) => spelled(token.source || token.display || "") || String(token.source || token.display);
    for (const u of open) {
      const text = letters(u.source);
      if (text.length < 12) continue;
      const own = grams(text), part = partOf(u, text, own), here = old.filter((item) => item.rect &&
        Math.max(0, Math.min(item.rect[2], u.rect[2]) - Math.max(item.rect[0], u.rect[0])) *
        Math.max(0, Math.min(item.rect[3], u.rect[3]) - Math.max(item.rect[1], u.rect[1])) >= Math.min(area(item.rect), area(u.rect)) * 0.5);
      const like = (item) => Math.min(share(own, item.text), share(item.grams, text));
      const [best] = here.map((item) => ({ item, like: like(item) })).sort((a, b) =>
        Math.round(b.like * 20) - Math.round(a.like * 20) || !!b.item.row.manual - !!a.item.row.manual || (b.item.row.at || 0) - (a.item.row.at || 0));
      const same = best?.item.text === text, half = !!part && !same;
      let used = half ? [part.item] : best?.like >= 0.6 ? [best.item] : [];
      if (!half && !same) {
        // Two old passages that are read as one now: together they say more of it than either does.
        const parts = here.filter((item) => share(item.grams, text) >= 0.85)
          .filter((item, i, all) => !all.some((other, j) => j < i && other.text === item.text));
        if (parts.length > 1 && share(own, parts.map((item) => item.text).join("")) >= Math.max(0.6, (best?.like || 0) + 0.1))
          used = parts.sort((a, b) => text.indexOf(a.text.slice(0, 12)) - text.indexOf(b.text.slice(0, 12)));
      }
      if (!used.length) continue;
      const left = (u.tokens || []).slice();
      let whole = true;
      const cut = half ? (words) => words.slice(stop(words, part.from), stop(words, part.to)) : (words) => words;
      const translation = used.map(({ row, tokens }) => cut(row.text).replace(TOKEN, (id, offset) => {
        const was = tokens[Number(/\d+/u.exec(id)[0])];
        if (!was) { whole = false; return ""; }
        const before = { source: was[1], display: was[2] }, at = left.findIndex((token) => flat(token) === flat(before));
        if (at >= 0) return left.splice(at, 1)[0].id;
        whole = false;
        // The number of a heading may be a passage of its own now.
        return offset === 0 && !text.includes(flat(before)) ? "" : before.display || before.source || "";
      }).trim()).join(/^(?:zh|ja)/iu.test(u.language || "zh") ? "" : " ");
      if (!translation) continue;
      const { row } = used[0], manual = used.some((item) => item.row.manual), stale = used.length > 1 || used[0].text !== text;
      found.set(u, { translation, manual, revisions: manual ? row.revisions || [] : undefined, termBase: row.replaces, review: manual && stale ? "changed" : row.review, by: row.by,
        loose: !!row.loose || !whole || left.length > 0, bridge: null, stale: !manual && stale });
    }
    return found;
  }

  /** `by`: the model that wrote the passage, if the caller noted it. It never takes part in a comparison. */
  function records(units) {
    return units.filter((u) => u.translation).map((u) => ({ identity: identity(u), contract: contract(u), text: u.translation,
      ...(u.termBase ? {replaces:u.termBase} : {}),
      ...(u.bridge ? {bridge:u.bridge} : {}),
      ...(u.codeVerbatim ? {codeVerbatim:true} : {}),
      ...(u.retainedOriginal ? {retainedOriginal:true} : {}),
      ...(u.loose ? {loose:true} : {}),
      ...(u.review ? {review:u.review} : {}),
      ...(u.added ? {added:u.added} : {}),
      ...(u.manual ? {manual:true,revisions:u.revisions} : {}),
      ...(u.by ? {by:u.by} : {}) }));
  }

  function interruptedContext(items, pageIndex) {
    const nearby = items.filter((item) => Math.abs(item.page_idx - pageIndex) <= 1).map((item, i) => {
      const p = sourceParagraph(item, i);
      return { page_idx: item.page_idx, paragraph_idx: i, paragraph_text: p.paragraphText, paragraph_type: p.paragraphType, bbox: p.bbox };
    });
    const bySource = new Map();
    const columnSources = new Set();
    for (const group of DeepRead.Continuations.candidates(nearby,{includeColumns:true})) {
      const texts = group.parts.map((p) => p.paragraph_text);
      for (const p of group.parts) if (p.page_idx === pageIndex) bySource.set(normalized(p.paragraph_text), texts);
      group.boundaries.forEach((kind,i) => {
        if (kind==="column" && group.parts[i].page_idx===pageIndex) {
          columnSources.add(normalized(texts[i]));
          columnSources.add(normalized(texts[i+1]));
        }
      });
    }
    bySource.columnSources=columnSources;
    return bySource;
  }

  function setContext(units, context) {
    const edge = (value, end) => {
      const sentences = value.trim().match(/[^.!?。！？]+(?:[.!?。！？]+|$)/gu) || [];
      const sentence = end ? sentences.at(-1) : sentences[0];
      return end ? sentence?.trim().slice(-180) : sentence?.trim().slice(0,180);
    };
    for (const u of units) {
      const own=normalized(u.source), fragments=u.context || context?.get(own) || [];
      const index=fragments.findIndex(s=>normalized(s)===own);
      if (index<0) continue;
      // A previously standalone translation may have guessed the comparison
      // target in the next column. Include the actual continuation in its
      // cache identity on both sides before accepting a saved translation.
      if (!u.context && context?.columnSources?.has(own)) u.context=fragments;
      const before=index>0 ? fragments[index-1] : "";
      const after=index+1<fragments.length ? fragments[index+1] : "";
      u.before=edge(before,true);
      u.after=edge(after,false);
      // Keep numbers from the full neighbour locally as a cross-frame check.
      // Only a short boundary sentence is sent to the translator.
      const original=DeepRead.ParallelInline.numbers(u.source);
      const neighbour=DeepRead.ParallelInline.numbers(before+" "+after);
      u.foreignNumbers=[...neighbour].filter(n=>!original.has(n));
    }
  }

  function isCodeTolerantUnit(unit) {
    if (!unit) return false;
    if (unit.role === "code_comment" || unit.codeVerbatim) return true;
    const codeTokens = (unit.tokens || []).filter((t) => t.kind === "code").length;
    if (codeTokens >= 2) return true;
    return codeDensity(unit.bridge?.ownedText || unit.modelText || unit.source || "") >= 0.45;
  }

  function coversProse(unit, text) {
    if (unit.bridge?.kind === "absorbed" || unit.codeVerbatim || unit.retainedOriginal) return true;
    if (
      !/^zh(?:-|$)/iu.test(unit.language || "") ||
      unit.title ||
      unit.verbatim ||
      (unit.role &&
        !["text", "text_with_equation", "list", "caption", "image", "table", "figure", "chart"].includes(
          unit.role
        ))
    )
      return true;
    // Detect a paragraph returned as a short abstract. Exclude protected
    // tokens and code-like identifiers so technical prose is never penalized
    // for keeping API names, flags, paths or snippets intact.
    const prose = stripCodeTokens(unit.bridge?.ownedText || unit.modelText || unit.source || "");
    const words = prose.match(/\b[A-Za-z][A-Za-z'-]+\b/gu)?.length || 0;
    if (words < 24) return true;
    const output = text.replace(/⟦D+\d+⟧/gu, " ");
    const han = output.match(/\p{Script=Han}/gu)?.length || 0;
    const retained = output.match(/\b[A-Za-z0-9][A-Za-z0-9'-]*\b/gu)?.length || 0;
    return han + Math.min(retained, words / 4) >= words * 0.58;
  }

  function translationIssue(unit, text = unit.translation) {
    if (unit.bridge?.kind === "absorbed" || unit.codeVerbatim || unit.retainedOriginal || unit.loose) return text?.trim() ? "" : "empty";
    // A joined sentence rightly carries the numbers of its other half.
    if (unit.foreignNumbers && ["owner", "split"].includes(unit.bridge?.kind)) unit = { ...unit, foreignNumbers: undefined };
    return DeepRead.ParallelInline.issue(unit, text) || (coversProse(unit, text) ? "" : "coverage");
  }

  /**
   * What an answer is worth: { text, rank, loose, review } or { refused }. Rank 0 is in order. Rank 1 lost its
   * placeholders but has every number and formula. The others are shown with a mark, best first; 1.5 has its
   * placeholders in order, but a number beside them looks wrong. An answer
   * without any translation, or with another number than the source, is refused; one that only seems to have another
   * number is marked. `any`: the reader asked for this
   * passage and sees the answer at once, so a short one or one without its numbers is shown as well.
   */
  function assess(unit, answer, { any = false } = {}) {
    const INLINE = DeepRead.ParallelInline, text = typeof answer === "string" ? answer.trim() : "";
    if (!text) return { refused: "missing" };
    if (!translationIssue(unit, text)) {
      const { changed, doubt, stray } = unit.bridge?.kind || !/^zh/iu.test(unit.language || "") ? {} : INLINE.compareValues(unit, text), odd = changed || doubt || stray;
      return odd ? { text, rank: 1.5, loose: false, review: "number_doubt:" + odd } : { text, rank: 0, loose: false };
    }
    const shown = INLINE.presentable(unit, text), chinese = /^zh/iu.test(unit.language || "");
    const han = shown.match(/\p{Script=Han}/gu)?.length || 0;
    if (!shown || (chinese && !han)) return { refused: "source_echo" };
    const count = (s) => stripCodeTokens(s).match(/\b[A-Za-z][A-Za-z'-]+\b/gu)?.length || 0, words = count(unit.bridge?.ownedText || unit.modelText || unit.source || "");
    // A sentence in place of a paragraph is no translation of it.
    const tiny = chinese && han + count(shown) < words * 0.2, issue = translationIssue(unit, shown), whole = !tiny && coversProse(unit, shown);
    if (tiny && !any) return { refused: "coverage" };
    const { changed, doubt, missing, sparse, extra, lost } = { ...INLINE.compareValues(unit, shown), ...(chinese ? {} : { doubt: "" }) };
    if (changed || (sparse && !any)) return { refused: "numbers:" + (changed || missing) };
    if (issue === "reversed_range") return { refused: issue };
    const complete = whole && !doubt && !missing && !extra && !lost;
    if (complete && (!issue || ["placeholders", "placeholder_markup"].includes(issue))) return { text: shown, rank: 1, loose: true };
    const [rank, review] = issue === "source_echo" ? [han < words * 0.5 ? 7 : 5, "partly_echo"] : !whole ? [6, "coverage"]
      : doubt ? [5, "number_doubt:" + doubt] : missing ? [4, "number_lost:" + missing] : lost ? [3, "formula:" + lost.slice(0, 40)] : extra ? [3, "extra_number:" + extra] : [2, issue];
    return { text: shown, rank, loose: true, review };
  }

  /**
   * For a passage whose placeholders the model keeps losing: the same text with its formulas written out.
   * What matches the source becomes a placeholder again and is shown as printed. Null when even that is not usable.
   * `repair`: what was wrong with the answers before.
   */
  async function translateFreely(unit, { language, signal, request, any = false, repair = "", heard }) {
    const INLINE = DeepRead.ParallelInline;
    const [reply] = await DeepRead.TranslationLayout.requestUnits(
      [{ id: "p:u0", kind: unit.title ? "heading" : unit.role || "paragraph", source_text: INLINE.writtenOut(unit), ...(repair ? { repair_issue: repair } : {}) }],
      { request, targetLang: language, signal, ...(repair ? { repair: true } : {}) });
    const known = new Set((unit.tokens || []).map((t) => t.id));
    const text = String(INLINE.heal(unit, String(reply?.translation || "").replace(/⟦D+\d+⟧/gu, "")) || "").replace(/⟦D+\d+⟧/gu, (id) => (known.has(id) ? id : "")).trim();
    const found = assess({ ...unit, language }, text, { any });
    heard?.(found);
    if (found.refused) return null;
    return { translation: found.text, loose: found.loose, review: found.review };
  }

  /**
   * `free`: a passage the model keeps getting wrong is asked for once more with its formulas written out. If that
   * does not help, the best answer is used and marked `review`. Without any usable answer the passage counts as
   * incomplete, unless `settle(passages)` agrees to keep the original there, also marked.
   */
  async function translate(units, { language, signal, request, context, concurrency = 1, onProgress, onStage, preview=false, limits, free=false, settle, live }) {
    setContext(units,context);
    const localVerbatim = [], labels = [];
    const copies = new Map(), pending = [];
    for (const u of units) {
      if (u.translation) continue;
      if (u.codeVerbatim) {
        u.translation = u.modelText || u.source;
        localVerbatim.push(u);
        continue;
      }
      if (u.language && !u.tokens?.length && DeepRead.ParallelInline.untranslatable(u)) {
        u.translation = u.modelText || u.source;
        labels.push(u);
        continue;
      }
      const key = JSON.stringify([u.source,u.role,u.marker,contract(u),context?.get(normalized(u.source))]);
      if (!copies.has(key)) { copies.set(key, []); pending.push(u); }
      copies.get(key).push(u);
    }
    if (localVerbatim.length) {
      onStage?.({ step: "code-skip", count: localVerbatim.length });
      if (onProgress) await onProgress(localVerbatim);
    }
    if (labels.length && onProgress) await onProgress(labels);
    const matches = new Map([...copies.values()].map(group => [group[0],group]));
    const batches = [];
    let batch = [], cost = 0;
    const lengths = pending.map((u) => (u.modelText || u.styled || u.source).length +
      (u.tokens || []).reduce((n, t) => n + t.source.length + t.display.length + 24, 0));
    // The slowest request decides when the page is ready, so spread the text over the requests that
    // may run together. Below 1200 characters the repeated instructions outweigh the gain.
    const maxChars = Math.min(limits?.chars || 3600,
      Math.max(1200, Math.ceil(lengths.reduce((n, length) => n + length, 0) / concurrency)));
    for (const [i, u] of pending.entries()) {
      const length = lengths[i];
      if (batch.length && (batch.length >= (limits?.units || 6) || cost + length > maxChars)) {
        batches.push(batch);
        batch = [];
        cost = 0;
      }
      batch.push(u);
      cost += length;
    }
    if (batch.length) batches.push(batch);
    const accepted = new Map(), repairIssues = new Map(), plain = new Map(), best = new Map(), refusals = new Map();
    const weigh = (u, found) => {
      if (found.refused) { if (found.refused !== "missing" || !refusals.has(u)) refusals.set(u, found.refused); }
      else if (!best.has(u) || found.rank < best.get(u).rank) best.set(u, found);
    };
    async function attempt(group, repair) {
      const rows = group.map((u, i) => ({
        id: i + ":u0", kind: u.marker ? "list-item" : (u.role || "paragraph"),
        source_text: u.modelText || u.styled || u.source,
        ...(u.title ? {kind:"heading"} : {}),
        ...(u.hint ? {source_context:u.hint} : {}),
        ...(u.before && (!repair || u.context) ? {preceding_context:u.before} : {}),
        ...(u.after && (!repair || u.context) ? {following_context:u.after} : {}),
        ...(repair ? {repair_issue: repairIssues.get(u)} : {}),
        ...(u.tokens?.length ? { protected:u.tokens.map(t => ({id:t.id,source:t.source,meaning:t.display})) } : {})
      }));
      const missing = [], changed = [], early = new Map(), shown = [];
      const take = (u, text) => {
        for (const copy of matches.get(u)) {
          accepted.set(copy, text);
          if (onProgress) { copy.translation = text; changed.push(copy); }
        }
      };
      // While someone looks at the page, a passage is shown as soon as it is complete, not with the whole
      // batch. Only one without any fault: everything else is judged below, when the reply has ended.
      const onUnit = live?.() && onProgress && !repair ? (id, reply) => {
        const u = group[rows.findIndex((row) => row.id === id)];
        if (!u || early.has(u)) return;
        const text = DeepRead.ParallelInline.heal(u, reply);
        if (translationIssue(u, text ?? "") || DeepRead.ParallelInline.lostEmphasis(u, text) || (!preview && assess(u, text)?.review)) return;
        early.set(u, text);
        take(u, text);
        const saving = Promise.resolve(onProgress(changed.splice(0)));
        saving.catch(() => {});
        shown.push(saving);
      } : undefined;
      const replies = await DeepRead.TranslationLayout.requestUnits(rows, { request, targetLang: language, signal, repair, onUnit });
      await Promise.all(shown);
      const byId = new Map(replies.map(row => [row.id, row.translation]));
      for (const [i,u] of group.entries()) {
        if (early.has(u)) continue;
        const text = DeepRead.ParallelInline.heal(u, byId.get(rows[i].id));
        let issue = translationIssue(u, text ?? "");
        // Complete, but without the source's bold or italics. Ask once more
        // and otherwise use it as it is.
        if (!issue && DeepRead.ParallelInline.lostEmphasis(u, text)) {
          if (!plain.has(u)) plain.set(u, text);
          issue = "emphasis";
        }
        // In order but for a number. Worth one repair, then it is shown with a mark.
        const odd = !issue && !preview && assess(u, text);
        if (odd?.review) {
          weigh(u, odd);
          issue = "numbers";
        }
        if (issue) {
          repairIssues.set(u, issue);
          missing.push(u);
          if (free && !odd?.review && issue !== "emphasis") weigh(u, assess(u, text));
          continue;
        }
        take(u, text);
      }
      if (changed.length) await onProgress(changed);
      return missing;
    }
    // A dense mathematical passage can repeatedly lose a protected token.
    // Translate its word spans with the entire sentence for context. The
    // renderer restores the source expressions and emphasis in their own slots.
    const split = (u) => (u.modelText || u.styled || u.source).split(/(⟦D+\d+⟧|\*{1,3})/u);
    const toFill = (parts) => (parts.length < 3 ? [] : [...parts.keys()].filter((i) => i % 2 === 0 && /[\p{L}]{2}/u.test(parts[i]) && !/^[\s\p{P}A-Z\d]+$/u.test(parts[i])));
    async function recoverParts(u) {
      const parts=split(u);
      const slots=toFill(parts).map(i=>({id:String(i)+":u0",kind:u.role || "paragraph",source_text:parts[i].trim()}));
      if (!slots.length) return "";
      for (let start=0; start<slots.length; start+=8) {
        const rows=slots.slice(start,start+8);
        const translated=await DeepRead.TranslationLayout.requestUnits(rows,{request,targetLang:language,signal,repair:true,
          context:[[u.modelText || u.source]]});
        for (const row of rows) {
          const result=translated.filter(t=>t.id===row.id);
          const value=result.length===1 && result[0].translation;
          if (!DeepRead.ParallelInline.valid({language,modelText:row.source_text},value) || /⟦D+\d+⟧|\*{2}/u.test(value)) return "";
          const i=parseInt(row.id,10), original=parts[i];
          parts[i]=original.match(/^\s*/u)[0]+value.trim()+original.match(/\s*$/u)[0];
        }
      }
      const text=parts.join("");
      return translationIssue(u, text) ? "" : text;
    }
    const refused = [];
    // Three passages went through every kind of request and nothing on the page came back translated: one that got no
    // translation twice either is not asked for in the other ways.
    const hopeless = (u) => refused.length >= 3 && !translatedCount && /^(?:source_echo|missing|)$/u.test(refusals.get(u) || "");
    let next = 0, failure, retainedCount = 0, translatedCount = 0, batchDone = 0;
    async function worker() {
      while (next < batches.length && !failure && !signal?.aborted) {
        const batchIdx = next++;
        const group = batches[batchIdx];
        onStage?.({ step: "batch", index: batchIdx + 1, total: batches.length, units: group.length });
        try {
          const missing = await attempt(group, false);
          translatedCount += Math.max(0, group.length - missing.length);
          if (!missing.length || preview) { batchDone++; continue; }
          onStage?.({ step: "repair", count: missing.length, index: batchIdx + 1, total: batches.length });
          const remaining = await attempt(missing,true);
          translatedCount += Math.max(0, missing.length - remaining.length);
          for (const u of remaining) {
            const leadIn = /^\*\*[^*]+\*\*\s*\p{L}/u.test(u.modelText || "");
            const settled = () => best.get(u)?.rank < 2, pieces = toFill(split(u)).length, silent = hopeless(u);
            // Each eight pieces cost a request, so a passage in many of them is asked for as a whole first.
            let recovered = settled() ? "" : (silent || pieces > 24 || (plain.has(u) && !leadIn) ? "" : await recoverParts(u)) || plain.get(u);
            const code = isCodeTolerantUnit(u) && (u.role === "code_comment" || u.codeVerbatim || codeDensity(u.bridge?.ownedText || u.modelText || u.source || "") >= 0.45);
            const whole = free && !u.bridge?.kind && !code;
            if (!recovered && !settled() && whole && !silent) {
              let last = "";
              const ask = (repair) => translateFreely(u, { language, signal, request, repair, heard: (found) => { last = found.refused; weigh(u, found); } }).catch((error) => {
                if (signal?.aborted || error?.status) throw error;
              });
              await ask("");
              // The source came back once more, also without placeholders. Another request brings the same.
              if (!best.has(u) && last !== "source_echo") await ask(/^[a-z_]+/u.exec(refusals.get(u) || "missing")[0]);
              if (pieces > 24 && pieces <= 80 && !plain.has(u) && (!best.has(u) || best.get(u).review)) recovered = await recoverParts(u);
            }
            const found = recovered ? assess(u, recovered) : (whole || best.get(u)?.loose === false) && best.get(u);
            if (found?.text) {
              translatedCount++;
              if (found.review) DeepRead.log?.("Translation of a passage kept for checking", found.review, (u.modelText || u.source).slice(0, 80));
              for (const copy of matches.get(u)) {
                if (found.loose || copy.loose) copy.loose = found.loose;
                if (found.review || copy.review) copy.review = found.review;
                accepted.set(copy, found.text);
                if (onProgress) copy.translation = found.text;
              }
              if (onProgress) await onProgress(matches.get(u));
              continue;
            }
            const reason = refusals.get(u) || repairIssues.get(u);
            DeepRead.log?.("Translation of a passage was not accepted", reason, (u.modelText || u.source).slice(0, 80));
            if (isCodeTolerantUnit(u)) {
              const kept = u.modelText || u.source;
              retainedCount++;
              onStage?.({ step: "retain", count: retainedCount });
              DeepRead.log?.("Retaining original code/comment text after validation failure", kept.slice(0, 80));
              for (const copy of matches.get(u)) {
                copy.retainedOriginal = true;
                accepted.set(copy, kept);
                if (onProgress) copy.translation = kept;
              }
              if (onProgress) await onProgress(matches.get(u));
              continue;
            }
            refused.push({ unit: u, reason });
          }
          batchDone++;
        } catch (error) { failure ||= error; }
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, batches.length) }, worker));
    if (signal?.aborted) throw Object.assign(new Error("Aborted"), { name:"AbortError" });
    if (failure) throw failure;
    if (refused.length && settle?.(refused)) {
      // Asking again brings the same answer. The original stays, with a mark, and the page is finished.
      const kept = refused.flatMap(({ unit, reason }) => matches.get(unit).map((copy) => {
        Object.assign(copy, { retainedOriginal: true, review: reason });
        accepted.set(copy, unit.modelText || unit.source);
        if (onProgress) copy.translation = unit.modelText || unit.source;
        return copy;
      }));
      if (onProgress) await onProgress(kept);
    } else if (refused.length) {
      const INLINE = DeepRead.ParallelInline, passages = refused.map(({ unit, reason }) => ({ unit, reason, excerpt: INLINE.excerpt(unit) }));
      const list = passages.slice(0, 3).map((p) => DeepRead.bilingual(`「${p.excerpt}」${INLINE.reasonText(p.reason)}`, `“${p.excerpt}”: ${INLINE.reasonText(p.reason)}`));
      const more = passages.length > 3 ? DeepRead.bilingual("等", " and others") : "";
      throw Object.assign(new Error(DeepRead.bilingual(`有 ${passages.length} 处没有译成：${list.join("；")}${more}。`,
        `${passages.length} passage(s) not translated: ${list.join("; ")}${more}.`)), { incomplete: true, passages });
    }
    // "older": the reader kept the text it already had instead of this one.
    for (const [u, text] of accepted) if (u.review !== "older") u.translation = text;
    onStage?.({ step: "done", translated: translatedCount, codeSkipped: localVerbatim.length, retained: retainedCount, batches: batchDone });
  }
  // Cross-page / cross-column broken-sentence stitching.
  // Physical source units and rects stay untouched so scroll, hover outlines and
  // PDF export remain aligned. Only the broken sentence is joined and translated
  // once; when one side is short it is cleanly absorbed into the dominant side
  // and marked with a faint gray pointer (e.g. "↓ 接下页" / "↑ 接上页").
  const BRIDGE_TOKEN = /⟦D+\d+⟧/gu;
  const BRIDGE_ROLES = new Set(["text", "text_with_equation", "paragraph"]);
  const HEADING_START = /^(?:\d+(?:\.\d+)*\.?\s+[A-Z]|(?:Section|Chapter|Appendix|References|Acknowledgements?|Abstract|Introduction|Conclusion|Table|Fig(?:ure)?\.?|Algorithm|Theorem|Lemma|Proof|Corollary)\b)/u;

  function bridgeLabel(dir, language) {
    const zh = /^zh(?:-|$)/iu.test(language || "");
    if (dir === "next") return zh ? "↓ 接下页" : "↓ Next page";
    if (dir === "prev") return zh ? "↑ 接上页" : "↑ Prev page";
    if (dir === "next-col") return zh ? "→ 接右栏" : "→ Right col";
    return zh ? "← 接左栏" : "← Left col";
  }

  function isBridgeBody(u) {
    if (!u || u.manual || u.title || u.verbatim || u.caption || u.panelCaption || u.panelHeading) return false;
    if (u.marker || u.recoveredProse || u.layoutPart === "runningTitle") return false;
    if (u.role && !BRIDGE_ROLES.has(u.role)) return false;
    if (!Array.isArray(u.rect) || u.rect.length !== 4 || !u.rect.every(Number.isFinite)) return false;
    const text = String(u.modelText || u.source || "").trim();
    return text.length >= 6;
  }

  function sentenceRanges(text) {
    if (DeepRead.ParallelSentences?.ranges) return DeepRead.ParallelSentences.ranges(text);
    const matches = Array.from(text.matchAll(/[^.!?。！？]+(?:[.!?。！？]+["'”’)\]]*|$)/gu));
    return matches.filter((m) => /[\p{L}\p{N}]/u.test(m[0])).map((m) => ({ start: m.index, end: m.index + m[0].length }));
  }

  function splitBridgeBoundary(unit, side) {
    const text = String(unit.modelText || unit.source || "").trim();
    const ranges = sentenceRanges(text);
    if (!ranges.length) return { rest: "", fragment: text, fullText: text };
    if (side === "left") {
      const last = ranges.at(-1);
      return {
        rest: text.slice(0, last.start).trim(),
        fragment: text.slice(last.start, last.end).trim(),
        fullText: text
      };
    }
    const first = ranges[0];
    return {
      rest: text.slice(first.end).trim(),
      fragment: text.slice(first.start, first.end).trim(),
      fullText: text
    };
  }

  function joinBrokenFragments(left, right) {
    const a = String(left || "").trim(), b = String(right || "").trim();
    if (!a) return b;
    if (!b) return a;
    if (/[A-Za-z][-‐‑]$/u.test(a) && /^[a-z]/u.test(b)) {
      return a.slice(0, -1) + b;
    }
    return `${a} ${b}`;
  }

  function countWords(text) {
    const clean = String(text || "").replace(BRIDGE_TOKEN, " ").trim();
    if (!clean) return 0;
    const latin = clean.match(/[A-Za-z0-9]+(?:[-'][A-Za-z0-9]+)*/gu)?.length || 0;
    const cjk = clean.match(/\p{Script=Han}/gu)?.length || 0;
    return latin + Math.ceil(cjk / 1.8);
  }

  function extractTokens(text) {
    return [...new Set(String(text || "").match(BRIDGE_TOKEN) || [])];
  }

  function isUnfinishedSeam(leftFrag, rightFrag, rightFull = rightFrag) {
    if (!leftFrag || !rightFrag) return false;
    if (leftFrag.length < 4 || rightFrag.length < 2) return false;
    if (HEADING_START.test(rightFull) || HEADING_START.test(rightFrag)) return false;
    const hyphenEnd = /[A-Za-z][-‐‑]$/u.test(leftFrag) && /^[a-z]/u.test(rightFrag);
    const etAl = /\bet\s+al\.$/iu.test(leftFrag) && /^[([]\s*(?:19|20)\d{2}/u.test(rightFrag);
    const openEnd = !/[.!?。！？:：;；]["'”’)\]]*$/u.test(leftFrag);
    if (!hyphenEnd && !etAl && !openEnd) return false;
    if (!hyphenEnd && !etAl && !/^(?:\p{Ll}|[,;，；)\]]|[(（][\p{L}\d]|\d|⟦D+\d+⟧|\p{Script=Han})/u.test(rightFrag)) {
      return false;
    }
    return true;
  }

  function canBridgePair(left, right, { pageBreak = true, leftHeight = 0, rightHeight = 0, skipPositions = false } = {}) {
    if (!isBridgeBody(left) || !isBridgeBody(right)) return null;
    if (left.bridge?.kind || right.bridge?.kind) return null;
    if (left.size && right.size && Math.abs(left.size - right.size) / Math.max(left.size, right.size) > 0.25) return null;
    const L = splitBridgeBoundary(left, "left");
    const R = splitBridgeBoundary(right, "right");
    if (!isUnfinishedSeam(L.fragment, R.fragment, R.fullText)) return null;
    if (pageBreak && !skipPositions) {
      // PDF coordinates have y=0 at the bottom. Be permissive for clearly unfinished mid-sentence tails,
      // while rejecting pairs far from the page edges when punctuation is only mildly unusual.
      const strictOpen = /[A-Za-z][-‐‑]$/u.test(L.fragment) || /^(?:\p{Ll}|[,;，；])/u.test(R.fragment);
      if (leftHeight > 0 && left.rect[1] > leftHeight * (strictOpen ? 0.65 : 0.45)) return null;
      if (rightHeight > 0 && right.rect[3] < rightHeight * (strictOpen ? 0.35 : 0.55)) return null;
    }
    return {
      left,
      right,
      leftSplit: L,
      rightSplit: R,
      joined: joinBrokenFragments(L.fragment, R.fragment),
      kind: pageBreak ? "page" : "column"
    };
  }

  function findCrossPageSeam(leftUnits, rightUnits, { leftPageIndex, rightPageIndex, leftHeight = 0, rightHeight = 0 } = {}) {
    const tail = [...(leftUnits || [])].reverse().find(isBridgeBody);
    const head = (rightUnits || []).find(isBridgeBody);
    if (!tail || !head) return null;
    const seam = canBridgePair(tail, head, { pageBreak: true, leftHeight, rightHeight });
    if (!seam) return null;
    return { ...seam, leftPageIndex, rightPageIndex };
  }

  function findCrossColumnSeams(units, { pageIndex, pageHeight = 0 } = {}) {
    const body = (units || []).filter(isBridgeBody);
    const seams = [];
    for (let i = 1; i < body.length; i++) {
      const a = body[i - 1], b = body[i];
      if (b.rect[0] <= a.rect[2] - 10) continue;
      if (pageHeight > 0 && b.rect[3] <= a.rect[3] + pageHeight * 0.25) continue;
      const seam = canBridgePair(a, b, { pageBreak: false });
      if (seam) seams.push({ ...seam, leftPageIndex: pageIndex, rightPageIndex: pageIndex });
    }
    return seams;
  }

  function chooseBridgeMode(seam) {
    const wL = countWords(seam.leftSplit.fragment);
    const wR = countWords(seam.rightSplit.fragment);
    const total = Math.max(1, wL + wR);
    const shortRatio = Math.min(wL, wR) / total;
    const tokL = extractTokens(seam.leftSplit.fragment).length;
    const tokR = extractTokens(seam.rightSplit.fragment).length;
    if (tokL === 0 && tokR === 0) {
      if (Math.min(wL, wR) <= 14 || shortRatio < 0.42) {
        return { mode: "absorb", owner: wL >= wR ? "left" : "right" };
      }
      return { mode: "split", fallbackOwner: wL >= wR ? "left" : "right" };
    }
    if (tokL > 0 && tokR === 0) {
      return wR <= 16 || wR <= wL * 1.2
        ? { mode: "absorb", owner: "left" }
        : { mode: "split", fallbackOwner: "left" };
    }
    if (tokR > 0 && tokL === 0) {
      return wL <= 16 || wL <= wR * 1.2
        ? { mode: "absorb", owner: "right" }
        : { mode: "split", fallbackOwner: "right" };
    }
    return { mode: "split", fallbackOwner: null };
  }

  function parseBridgeSplitJSON(response) {
    const raw = typeof response?.content === "string" ? response.content : "";
    const text = raw.replace(/^\s*<think>[\s\S]*?<\/think>\s*/i, "")
      .replace(/^\s*```(?:json)?\s*/i, "").replace(/\s*```\s*$/, "").trim();
    if (!text) return null;
    try {
      const parsed = JSON.parse(text);
      if (typeof parsed?.joint === "string" && typeof parsed?.left === "string" && typeof parsed?.right === "string") {
        return { joint: parsed.joint.trim(), left: parsed.left.trim(), right: parsed.right.trim() };
      }
    } catch { /* ignore malformed JSON */ }
    return null;
  }

  function compactText(text) {
    return String(text || "").replace(/\s+/gu, "");
  }

  async function applyAbsorbBridge(seam, owner, { language, request, signal }) {
    const ownerIsLeft = owner === "left";
    const ownerUnit = ownerIsLeft ? seam.left : seam.right;
    const absorbedUnit = ownerIsLeft ? seam.right : seam.left;
    const ownerPage = ownerIsLeft ? seam.leftPageIndex : seam.rightPageIndex;
    const absorbedPage = ownerIsLeft ? seam.rightPageIndex : seam.leftPageIndex;
    const ownerRest = ownerIsLeft ? seam.leftSplit.rest : seam.rightSplit.rest;
    const absorbedRest = ownerIsLeft ? seam.rightSplit.rest : seam.leftSplit.rest;
    const ownedText = ownerIsLeft
      ? (ownerRest ? `${ownerRest} ${seam.joined}` : seam.joined)
      : (ownerRest ? `${seam.joined} ${ownerRest}` : seam.joined);
    const rows = [
      {
        id: "owner:u0",
        kind: ownerUnit.role || "paragraph",
        source_text: ownedText,
        ...(ownerUnit.tokens?.length ? { protected: ownerUnit.tokens.map((t) => ({ id: t.id, source: t.source, meaning: t.display })) } : {})
      }
    ];
    if (absorbedRest) {
      rows.push({
        id: "rest:u0",
        kind: absorbedUnit.role || "paragraph",
        source_text: absorbedRest,
        ...(absorbedUnit.tokens?.length ? { protected: absorbedUnit.tokens.map((t) => ({ id: t.id, source: t.source, meaning: t.display })) } : {})
      });
    }
    const replies = await DeepRead.TranslationLayout.requestUnits(rows, { request, targetLang: language, signal });
    const byId = new Map(replies.map((r) => [r.id, r.translation]));
    const ownerText = byId.get("owner:u0");
    if (!ownerText) return { applied: false };
    const ownerCheck = { ...ownerUnit, language, modelText: ownedText, bridge: { kind: "owner", ownedText } };
    if (translationIssue(ownerCheck, ownerText)) return { applied: false };
    let restText = "";
    if (absorbedRest) {
      restText = byId.get("rest:u0");
      if (!restText) return { applied: false };
      const restCheck = { ...absorbedUnit, language, modelText: absorbedRest, bridge: { kind: absorbedUnit === seam.left ? "suffix" : "prefix", ownedText: absorbedRest } };
      if (translationIssue(restCheck, restText)) return { applied: false };
    }
    const nextDir = seam.kind === "page" ? "next" : "next-col";
    const prevDir = seam.kind === "page" ? "prev" : "prev-col";
    const absorbedDir = ownerIsLeft ? prevDir : nextDir;
    const ownerDir = ownerIsLeft ? nextDir : prevDir;
    const label = bridgeLabel(absorbedDir, language);
    ownerUnit.translation = ownerText;
    ownerUnit.bridge = { kind: "owner", dir: ownerDir, peerPage: absorbedPage, ownedText, version: 2 };
    if (absorbedRest) {
      absorbedUnit.translation = restText;
      absorbedUnit.bridge = {
        kind: ownerIsLeft ? "prefix" : "suffix",
        dir: absorbedDir,
        label,
        peerPage: ownerPage,
        ownedText: absorbedRest,
        version: 2
      };
    } else {
      absorbedUnit.translation = label;
      absorbedUnit.bridge = {
        kind: "absorbed",
        dir: absorbedDir,
        label,
        peerPage: ownerPage,
        version: 2
      };
    }
    return { applied: true, left: seam.left, right: seam.right, mode: "absorb", owner };
  }

  async function stitchSeam(seam, { language, request, signal }) {
    const plan = chooseBridgeMode(seam);
    if (plan.mode === "absorb") {
      return applyAbsorbBridge(seam, plan.owner, { language, request, signal });
    }
    // Split mode: translate the single broken sentence jointly with renumbered
    // unique placeholders so tokens from both sides never collide.
    const leftTokens = extractTokens(seam.leftSplit.fragment);
    const rightTokens = extractTokens(seam.rightSplit.fragment);
    const rename = (text, ids, prefix) => {
      const forward = new Map();
      const reverse = new Map();
      let out = text;
      ids.forEach((id, i) => {
        const alias = `⟦${prefix}${i}⟧`;
        forward.set(id, alias);
        reverse.set(alias, id);
      });
      out = out.replace(BRIDGE_TOKEN, (id) => forward.get(id) || id);
      return { text: out, forward, reverse };
    };
    const rL = rename(seam.leftSplit.fragment, leftTokens, "L");
    const rR = rename(seam.rightSplit.fragment, rightTokens, "R");
    const joinedAliased = joinBrokenFragments(rL.text, rR.text);
    const langName = DeepRead.PARSE_LANGUAGES?.[language]?.instruction || (language === "zh" ? "Simplified Chinese" : language);
    let leftRestTrans = "", rightRestTrans = "";
    const restRows = [];
    if (seam.leftSplit.rest) {
      restRows.push({
        id: "leftRest:u0",
        kind: seam.left.role || "paragraph",
        source_text: seam.leftSplit.rest,
        ...(seam.left.tokens?.length ? {
          protected: seam.left.tokens.filter((t) => seam.leftSplit.rest.includes(t.id)).map((t) => ({ id: t.id, source: t.source, meaning: t.display }))
        } : {})
      });
    }
    if (seam.rightSplit.rest) {
      restRows.push({
        id: "rightRest:u0",
        kind: seam.right.role || "paragraph",
        source_text: seam.rightSplit.rest,
        ...(seam.right.tokens?.length ? {
          protected: seam.right.tokens.filter((t) => seam.rightSplit.rest.includes(t.id)).map((t) => ({ id: t.id, source: t.source, meaning: t.display }))
        } : {})
      });
    }
    // What stands around the sentence does not depend on it: both are asked for together.
    const others = restRows.length ? DeepRead.TranslationLayout.requestUnits(restRows, { request, targetLang: language, signal }) : null;
    others?.catch(() => {});
    const response = await request({
      system: `Translate ONE sentence broken across a page/column boundary into natural, fluent ${langName}. Do NOT repeat or omit words. Then split that exact translation into "left" and "right" at a natural punctuation/clause boundary matching the source halves. Copy every ⟦L...⟧ token into "left" exactly once and every ⟦R...⟧ token into "right" exactly once. Return JSON only: {"joint":"complete translation","left":"first half","right":"second half"}.`,
      messages: [{ role: "user", content: JSON.stringify({ left_source: rL.text, right_source: rR.text, combined_sentence: joinedAliased }) }],
      responseFormat: { type: "json_object" },
      temperature: 0.1,
      reasoningEffort: "low",
      signal
    });
    if (signal?.aborted) { const e = new Error("Aborted"); e.name = "AbortError"; throw e; }
    const split = parseBridgeSplitJSON(response);
    const restore = (text, reverse) => text.replace(/⟦[LR]\d+⟧/gu, (m) => reverse.get(m) || m);
    const validSplit = split && split.left && split.right &&
      compactText(split.left + split.right) === compactText(split.joint) &&
      [...rL.reverse.keys()].every((tok) => split.left.includes(tok) && !split.right.includes(tok)) &&
      [...rR.reverse.keys()].every((tok) => split.right.includes(tok) && !split.left.includes(tok));
    if (!validSplit) {
      if (plan.fallbackOwner) return applyAbsorbBridge(seam, plan.fallbackOwner, { language, request, signal });
      return { applied: false };
    }
    const leftFragTrans = restore(split.left, rL.reverse);
    const rightFragTrans = restore(split.right, rR.reverse);
    if (restRows.length) {
      const replies = await others;
      const byId = new Map(replies.map((r) => [r.id, r.translation]));
      if (seam.leftSplit.rest) {
        leftRestTrans = byId.get("leftRest:u0") || "";
        if (!leftRestTrans) return plan.fallbackOwner ? applyAbsorbBridge(seam, plan.fallbackOwner, { language, request, signal }) : { applied: false };
      }
      if (seam.rightSplit.rest) {
        rightRestTrans = byId.get("rightRest:u0") || "";
        if (!rightRestTrans) return plan.fallbackOwner ? applyAbsorbBridge(seam, plan.fallbackOwner, { language, request, signal }) : { applied: false };
      }
    }
    const leftFull = leftRestTrans ? `${leftRestTrans} ${leftFragTrans}` : leftFragTrans;
    const rightFull = rightRestTrans ? `${rightFragTrans} ${rightRestTrans}` : rightFragTrans;
    if (translationIssue({ ...seam.left, language, bridge: { kind: "split" } }, leftFull) ||
        translationIssue({ ...seam.right, language, bridge: { kind: "split" } }, rightFull)) {
      return plan.fallbackOwner ? applyAbsorbBridge(seam, plan.fallbackOwner, { language, request, signal }) : { applied: false };
    }
    const nextDir = seam.kind === "page" ? "next" : "next-col";
    const prevDir = seam.kind === "page" ? "prev" : "prev-col";
    seam.left.translation = leftFull;
    seam.left.bridge = { kind: "split", dir: nextDir, peerPage: seam.rightPageIndex, version: 2 };
    seam.right.translation = rightFull;
    seam.right.bridge = { kind: "split", dir: prevDir, peerPage: seam.leftPageIndex, version: 2 };
    return { applied: true, left: seam.left, right: seam.right, mode: "split" };
  }

  /**
   * Half sentences that point to another page although that page does not have them. Up to 1.0.10 two
   * neighbouring pages could overwrite each other's half. pages: Map(page index → saved rows).
   * Returns Map(page index → changed rows): text that can be brought back is, the rest is marked `lost`
   * and counts as untranslated. Rows younger than `before` may still be waiting for their other half.
   */
  function mendBridges(pages, { before = Infinity } = {}) {
    const changed = new Map(), now = Date.now();
    const change = (index, row, next) => {
      if (!changed.has(index)) changed.set(index, []);
      changed.get(index).push({ ...next, at: now });
      return next;
    };
    const kindOf = (row) => row?.bridge?.kind;
    for (const [index, rows] of pages) for (const row of rows) {
      if (row.manual || row.lost || (row.at || 0) >= before || !(kindOf(row) in { absorbed: 1, prefix: 1, suffix: 1 })) continue;
      const { peerPage, version } = row.bridge;
      if (!Number.isInteger(peerPage)) continue;
      const peers = pages.get(peerPage) || [];
      if (peers.some((other) => other !== row && (other.at || 0) >= before)) continue;
      // An edited passage no longer says what it was joined with.
      if (peers.some((other) => other !== row && (kindOf(other) === "owner" ? other.bridge.peerPage === index : other.manual))) continue;
      const { bridge, replaces, ...alone } = row;
      // Before version 2 a second request for the right terms translated the whole frame.
      const whole = version < 2 && replaces && row.text !== bridge.label;
      change(index, row, whole ? alone : { ...row, lost: true });
    }
    for (const [index, rows] of pages) for (const row of rows) {
      // The same second request left the other page's half out of the joined sentence.
      if (row.manual || row.lost || (row.at || 0) >= before || kindOf(row) !== "owner" || !(row.bridge.version < 2) || !row.replaces) continue;
      const { replaces, ...rest } = row;
      change(index, row, { ...rest, text: replaces, bridge: { ...row.bridge, version: 2 } });
    }
    return changed;
  }

  const ParallelBridge = {
    mend: mendBridges,
    labelFor: bridgeLabel,
    isBody: isBridgeBody,
    splitBoundary: splitBridgeBoundary,
    joinFragments: joinBrokenFragments,
    canBridge: canBridgePair,
    findCrossPageSeam,
    findCrossColumnSeams,
    chooseMode: chooseBridgeMode,
    stitch: stitchSeam
  };
  DeepRead.ParallelBridge = ParallelBridge;
  DeepRead.ParallelPage = { fromPermille, charactersIn, restoreRunningTitle, plan, hydrate, library, wholeIn, adopt, nearby, records, translate, translateFreely, assess, translationIssue, interruptedContext, setContext, bridge: ParallelBridge, isCodeExcerpt, codeDensity, stripCodeTokens, extractCommentFromLine };
})();
