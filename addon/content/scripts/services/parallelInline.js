/* Protect physical inline math, quantities and source styles in facing-page translation.
 * DeepRead implementation; design reference: PDFMathTranslate's glyph grouping / placeholders.
 * License: AGPL-3.0-or-later */
(function () {
  const value = (c) => String(c.u ?? c.c ?? "");
  const mathFont = (name) =>
    /CMMI|CMSY|CMEX|MS[AB]M|rsfs|txsy|wasy|stmary|math|symbol|StandardSym/i.test(name || "");
  // TeX draws the big operators and tall delimiters of its extension fonts below their baseline, while some
  // PDFs report them above it: the picture of the formula then holds the line above and is shrunk to fit.
  const hanging = (c) => /(?:CM|MT|TX|PX|EU)EX|Math-?Extension/iu.test(c.fontName || "") && c.rect && !c.rotation && !c.diagonal &&
    Number.isFinite(c.baseline) && c.fontSize > 0 && (c.rect[1] + c.rect[3]) / 2 > c.baseline;
  const inkRect = (c) => (hanging(c) ? [c.rect[0], c.baseline - c.fontSize * 1.12, c.rect[2], c.baseline] : c.rect);
  const isHan = (lang) => /^zh(?:-|$)/i.test(lang);
  // Shift the decimal point without rounding exact counts or dropping the
  // written precision of a quantity such as “3.30 billion”.
  function chineseCount(coefficient, unit, language) {
    const sign = coefficient.match(/^[+−-]/u)?.[0] || "";
    const [whole, fraction = ""] = coefficient.slice(sign.length).replace(/,/gu, "").split(".");
    const digits = whole + fraction;
    const first = digits.search(/[1-9]/u);
    if (first < 0 && !fraction) return sign + "0";
    const exponent = {million:6,billion:9,trillion:12}[unit.toLowerCase()];
    const places = first < 0 ? exponent + 1 : whole.length + exponent - first;
    const scale = places > 12 ? 12 : places > 8 ? 8 : places > 4 ? 4 : 0;
    const point = whole.length + exponent - scale;
    const integer = (digits.slice(0,point).padEnd(point,"0") || "0").replace(/^0+(?=\d)/u,"");
    let decimals = digits.slice(point);
    if (!fraction) decimals = decimals.replace(/0+$/u,"");
    let suffix = {0:"",4:"万",8:"亿",12:"万亿"}[scale];
    if (/^zh-(?:TW|Hant|HK|MO)/iu.test(language)) suffix = suffix.replace("万","萬").replace("亿","億");
    return sign + integer + (decimals ? "." + decimals : "") + suffix;
  }
  const texPattern = /(?<!\$)\$(?!\$)[^$\n]+\$(?!\$)|\\\([^\n]+?\\\)/gu;
  const letters = (text) =>
    text
      .normalize("NFKC")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]/gu, "");

  // MinerU may spell εθ as $\varepsilon_\theta$. Exact surrounding prose and
  // a bounded, unambiguous gap identify the corresponding original glyphs.
  function alignOCR(chars, source) {
    const maths = [...source.matchAll(texPattern)];
    if (!maths.length || !chars.length) return null;
    let hay = "",
      end = 0;
    const owners = [],
      anchors = [];
    for (const [i, c] of chars.entries()) {
      const word = letters(value(c));
      hay += word;
      for (let j = 0; j < word.length; j++) owners.push(i);
    }
    for (const m of maths) {
      anchors.push(letters(source.slice(end, m.index)));
      end = m.index + m[0].length;
    }
    anchors.push(letters(source.slice(end)));
    if (anchors.join("").length < 8 || !hay.startsWith(anchors[0]) || !hay.endsWith(anchors.at(-1))) return null;
    let at = anchors[0].length;
    const ranges = new Map();
    for (let i = 0; i < maths.length; i++) {
      const next = anchors[i + 1],
        last = i === maths.length - 1;
      if (!last && !next) return null;
      const pos = last ? hay.length - next.length : hay.indexOf(next, at);
      if (
        pos < at ||
        (!last && hay.indexOf(next, pos + 1) >= 0) ||
        pos - at > Math.max(12, maths[i][0].length * 2)
      )
        return null;
      let a = at ? owners[at - 1] + 1 : 0,
        b = pos < hay.length ? owners[pos] : chars.length;
      while (a < b && /^[\s,.;:]+$/u.test(value(chars[a]))) a++;
      while (b > a && /^[\s,.;:]+$/u.test(value(chars[b - 1]))) b--;
      if (b <= a || chars.slice(a, b - 1).some((c) => c.lineBreakAfter || c.paragraphBreakAfter)) return null;
      // A loose MinerU box can contain a label or unrelated prose in the gap.
      // Only accept alphabetic words when the corresponding TeX spells them out.
      const gap = glyphStream(chars.slice(a, b)).text;
      const words = gap.match(/[A-Za-z]{3,}/g) || [];
      if (words.some((word) => !maths[i][0].toLowerCase().includes(word.toLowerCase()))) return null;
      const group = { tex: maths[i][0] };
      for (let k = a; k < b; k++) ranges.set(chars[k], group);
      at = pos + next.length;
    }
    return ranges;
  }

  function glyphStream(chars) {
    const offsets = [],
      map = [];
    let text = "";
    chars.forEach((c, i) => {
      const v = value(c);
      const start = text.length;
      text += v;
      offsets.push([start, text.length]);
      if ((c.spaceAfter || c.lineBreakAfter || c.paragraphBreakAfter) && !/\s$/u.test(text)) text += " ";
      while (map.length < text.length) map.push(i);
    });
    return { text, offsets, map };
  }

  // A final metadata field can share a parser paragraph with the preceding
  // prose. Identify its printed label separately from its URL annotation.
  function urlFieldLabel(chars, stream, span) {
    if (!/^[.。]?$/u.test(stream.text.slice(span.end).trim())) return;
    const urlAt = stream.map[span.start], urlGlyph = chars[urlAt];
    if (!urlGlyph?.rect) return;
    let first = urlAt;
    while (first > 0) {
      const prev = chars[first-1];
      if (prev.lineBreakAfter || prev.paragraphBreakAfter ||
          Math.abs(prev.baseline-urlGlyph.baseline) > urlGlyph.fontSize*.5) break;
      first--;
    }
    const start = stream.offsets[first][0];
    const label = stream.text.slice(start,span.start).trim();
    if (!/^[\p{L}][\p{L}\p{N} &/_.-]{0,40}[:：]$/u.test(label)) return;
    const preceding = stream.text.slice(0,start).trimEnd();
    if (preceding && !/[.!?。！？]$/u.test(preceding)) return;
    const samples = chars.slice(first,urlAt).filter(c=>c.rect && value(c).trim()).map(c=>c.rect);
    if (samples.length) return {samples,startsLine:!!preceding};
  }

  // Only isolated styled Latin letters are candidates. An italic word in prose is
  // translated as emphasis, while e.g. italic k or bold x with a superscript travels as a unit.
  function mathRuns(chars, stream, size, ocr, reserved) {
    const offsets = stream.offsets,
      text = stream.text,
      roles = [];
    const word = (i) =>
      /\p{Script=Latin}/u.test(text[i] || "") ||
      (/['’]/u.test(text[i] || "") &&
        /\p{Script=Latin}/u.test(text[i - 1] || "") &&
        /\p{Script=Latin}/u.test(text[i + 1] || ""));
    // Small capitals share their baseline with the preceding full-size letter.
    // Superscripts and subscripts shift off that baseline.
    const baselines = [];
    for (let a = 0; a < chars.length; ) {
      let b = a + 1;
      while (b < chars.length && !chars[b - 1].lineBreakAfter && !chars[b - 1].paragraphBreakAfter) b++;
      const line = chars.slice(a, b),
        full = line.filter((c) => c.fontSize >= size * 0.85 && Number.isFinite(c.baseline));
      const values = (full.length ? full : line)
        .map((c) => c.baseline)
        .filter(Number.isFinite)
        .sort((x, y) => x - y);
      const value = values[Math.floor(values.length / 2)];
      for (let i = a; i < b; i++) baselines[i] = value;
      a = b;
    }
    const operators = new Set();
    for (const m of text.matchAll(/\b(?:log|ln|exp|sinh?|cosh?|tanh?|min|max|argmin|argmax)(?=\s*(?:[A-Za-z]\s*)?\()/gu)) {
      const end = m.index + m[0].length;
      if (/[A-Za-z]/u.test(text[end] || "")) {
        // PDF extraction may join log and its subscript k as “logk(n)”.
        // Without a word boundary, require evidence of a separate variable.
        // Plain “sink (76 rounds)” and “cost (He et al.)” are whole words.
        const name = chars[stream.map[end-1]], operand = chars[stream.map[end]];
        const subscript = operand.fontSize < name.fontSize*.9 &&
          Math.abs(operand.baseline-name.baseline)>size*.07;
        if (!(ocr?.has(operand) || mathFont(operand.fontName) || subscript ||
              (operand.fontName!==name.fontName && DeepRead.Typography.italic(operand)))) continue;
      }
      for (let j = m.index; j < m.index + m[0].length; j++) operators.add(stream.map[j]);
    }
    // A dimensional adjective starts prose after an inline expression, e.g.
    // "in I_t, a 2D point tracker". Keep it available to the translator.
    const prose = new Set();
    for (const part of text.matchAll(/,\s+(?:a|an)\s+[23][dD](?=\s+[a-z]{2})/gu))
      for (let j=part.index+1;j<part.index+part[0].length;j++) prose.add(stream.map[j]);
    // “A_t. b) In the CNN ...” starts the next figure panel after a
    // formula. Its panel letter is independent of the preceding indices.
    for (const label of text.matchAll(/(?:^|[.!?])\s*[a-z]\)(?=\s+\p{Lu})/gu)) {
      const end=label.index+label[0].length;
      for (let j=end-2;j<end;j++) if (!ocr?.has(chars[stream.map[j]])) prose.add(stream.map[j]);
    }
    // Publishers commonly italicize e.g. and i.e. Their two isolated
    // letters would otherwise seed a formula and swallow the opening bracket.
    for (const abbreviation of text.matchAll(/(?:\(\s*)?\b(?:e\.\s*g|i\.\s*e)\.(?=[,;:)\s]|$),?/giu)) {
      const end = abbreviation.index + abbreviation[0].length;
      for (let j = abbreviation.index; j < end; j++) {
        if (!ocr?.has(chars[stream.map[j]])) prose.add(stream.map[j]);
      }
    }
    // A caption can use smaller type for its prose than for a formula base.
    // Baseline-aligned small capitals remain ordinary text.
    const indexGlyph = (glyph, baseline, baseEm = size) => {
      const measured = Number.isFinite(baseline) && Number.isFinite(glyph.baseline);
      return glyph.fontSize > 0 && glyph.fontSize < .82 * (measured ? baseEm : size) &&
        (!measured || Math.abs(glyph.baseline-baseline) > size*.07);
    };
    for (let i = 0; i < chars.length; i++) {
      const c = chars[i],
        v = value(c),
        [a, b] = offsets[i];
      const bodyBaseline = baselines[i];
      if (prose.has(i) || reserved.some((span) => a < span.end && b > span.start)) {
        roles.push({ seed: false, eligible: false });
        continue;
      }
      if (/^s$/i.test(v) && /['’]/u.test(text[a - 1] || "") && !ocr?.has(c)) {
        roles.push({ seed: false, eligible: false });
        continue;
      }
      const followsA = /^[Aa]$/u.test(v) && /^(\s+)([A-Za-z][A-Za-z0-9-]+|[23]D)\b/u.exec(text.slice(b, b + 80));
      const nextWord = followsA && chars[stream.map[b + followsA[1].length]];
      // Raster labels can be separate physical rows ending mid-sentence,
      // e.g. “This is a” / “panoramic scene”. Keep the unfinished article
      // available to the translator just like an article followed by a noun.
      const trailingArticle = v === "a" && !text.slice(b).trim() &&
        /\b(?:is|was|as|with|using|creating|forming|building|constructing)\s+$/iu.test(text.slice(Math.max(0,a-22),a)) &&
        c.fontName === chars[stream.map[text.slice(0,a).trimEnd().length - 1]]?.fontName;
      const article = trailingArticle || followsA && (
        !a || /(?:^|[:.!?])\s*$/u.test(text.slice(Math.max(0, a - 4), a)) ||
        (nextWord?.fontName === c.fontName && !/^(?:is|was|denotes?|equals?|represents?|varies|takes?|and|or|in|of|to)$/iu.test(followsA[2]))
      );
      const wordPrefix = /^[A-Za-z]$/.test(v) && /^[-‐‑]\p{L}{2}/u.test(text.slice(b, b + 12));
      if ((article || wordPrefix) && !mathFont(c.fontName) && !ocr?.has(c)) {
        roles.push({ seed: false, eligible: false });
        continue;
      }
      let baseEm = size;
      if (c.fontSize >= .82*size && c.fontSize < .9*size && Number.isFinite(bodyBaseline) &&
          Math.abs(c.baseline-bodyBaseline) > size*.07 && c.rect) {
        // Sub- and superscripts can have the same x. Check one glyph farther
        // back for their common base before assigning the second index.
        for (const base of chars.slice(Math.max(0,i-2),i)) {
          if (base.rect && /^[A-Za-z\p{Script=Greek}]$/u.test(value(base)) &&
              Math.abs(base.baseline-bodyBaseline) < size*.07 &&
              Math.abs(c.rect[0]-base.rect[2]) < size*.4) baseEm=Math.max(baseEm,base.fontSize);
        }
      }
      const script = indexGlyph(c,bodyBaseline,baseEm);
      const scriptOrAccent = (neighbour) =>
        neighbour &&
        (indexGlyph(neighbour,c.baseline,Math.max(size,c.fontSize)) ||
          (mathFont(neighbour.fontName) &&
            neighbour.rect &&
            c.rect &&
            Math.min(neighbour.rect[2], c.rect[2]) - Math.max(neighbour.rect[0], c.rect[0]) > size * 0.1));
      const single =
        /^[A-Za-z]$/.test(v) &&
        (!word(a - 1) || scriptOrAccent(chars[i - 1])) &&
        (!word(b) || scriptOrAccent(chars[i + 1]));
      const seed =
        operators.has(i) ||
        ocr?.has(c) ||
        (!/^[•‣◦▪●\s]*$/u.test(v) &&
          (mathFont(c.fontName) ||
            /[\p{Sm}\p{Script=Greek}]/u.test(v) ||
            (single && (DeepRead.Typography.italic(c) || DeepRead.Typography.bold(c))) ||
            script));
      roles.push({ seed, script, eligible: seed || single || /^[\d\s()[\]{},.:;!+−–=^_×÷*\/…]+$/u.test(v) });
    }
    const found = [];
    for (let i = 0; i < chars.length; ) {
      if (!roles[i].eligible) {
        i++;
        continue;
      }
      let j = i + 1;
      while (
        j < chars.length &&
        roles[j].eligible &&
        !chars[j - 1].lineBreakAfter &&
        !chars[j - 1].paragraphBreakAfter &&
        ocr?.get(chars[i]) === ocr?.get(chars[j]) &&
        chars[j].rect &&
        chars[j - 1].rect &&
        chars[j].rect[0] - chars[j - 1].rect[2] < size * 1.08
      )
        j++;
      let a = i,
        b = j;
      while (a < b && /^[\s.,:;!]+$/u.test(value(chars[a]))) a++;
      while (b > a && /^[\s.,:;!]+$/u.test(value(chars[b - 1]))) b--;
      // The closing bracket in "(vs. 53% for π₀.₅)" belongs to the
      // surrounding comparison, and must move with the translated prose.
      if (b > a && /^[)\]]$/u.test(value(chars[b - 1])) && !ocr?.has(chars[b - 1]) &&
          !chars.slice(a, b - 1).some(c => /[(\[]/u.test(value(c)))) b--;
      // An unstyled article next to a variable is prose; a delimiter belongs to the expression.
      if (b - a > 1 && !roles[a].seed && /^[aAI]$/.test(value(chars[a])) && chars[a].spaceAfter) a++;
      if (b - a > 1 && !roles[b - 1].seed && /^[aAI]$/.test(value(chars[b - 1])) && chars[b - 2].spaceAfter) b--;
      if (a < b && roles.slice(a, b).some((r) => r.seed)) {
        const run = chars.slice(a, b),
          rect = DeepRead.Overlay.unionRect(run.map(inkRect).filter(Boolean));
        if (rect) {
          const body = run.filter((c,k) => !roles[a+k].script && Number.isFinite(c.baseline));
          const base =
            body[0]?.baseline ?? run.find((c) => Number.isFinite(c.baseline))?.baseline ?? rect[1] + size * 0.2;
          // Only the picture stands on this line; the label above keeps naming the formula as it was saved.
          const upright = body.find((c) => !hanging(c)) || run.find((c) => Number.isFinite(c.baseline) && !hanging(c));
          const standing = !run.some(hanging) ? base : upright ? upright.baseline : base - size * 0.75;
          const clip = rect.slice();
          // Delimiters such as TeX's tall parentheses may be drawn by paths or lack
          // Unicode. Include the ink in the gap, stopping before neighbouring prose.
          const prev = chars[a - 1],
            next = chars[b];
          const left = prev?.rect && !prev.lineBreakAfter ? prev.rect[2] + size * 0.035 : rect[0] - size * 0.12;
          const right =
            next?.rect && !run.at(-1).lineBreakAfter ? next.rect[0] - size * 0.035 : rect[2] + size * 0.12;
          clip[0] = Math.min(rect[0], Math.max(rect[0] - size * 0.8, left));
          clip[2] = Math.max(rect[2], Math.min(rect[2] + size * 0.8, right));
          // The margin above and below ends short of the neighbouring lines.
          let floor = rect[1] - size * 0.1, ceiling = rect[3] + size * 0.1;
          for (const c of chars) {
            if (!c.rect || c.rect[2] < clip[0] || c.rect[0] > clip[2]) continue;
            if (c.rect[3] <= rect[1]) floor = Math.max(floor, c.rect[3] + size * 0.1);
            else if (c.rect[1] >= rect[3]) ceiling = Math.min(ceiling, c.rect[1] - size * 0.1);
          }
          clip[1] = Math.min(rect[1], floor);
          clip[3] = Math.max(rect[3], ceiling);
          let label = "",
            script = "";
          for (const [k,c] of run.entries()) {
            const position =
              roles[a+k].script && c.baseline > base + size * 0.12
                ? "^"
                : roles[a+k].script && c.baseline < base - size * 0.06
                  ? "_"
                  : "";
            if (position !== script) {
              if (script) label += "}";
              if (position) label += position + "{";
              script = position;
            }
            label += value(c);
          }
          if (script) label += "}";
          found.push({
            start: offsets[a][0],
            end: offsets[b - 1][1],
            kind: "math",
            display: ocr?.get(chars[a])?.tex || label,
            rect,
            clip,
            baseline: standing
          });
        }
      }
      i = j;
    }
    return found;
  }

  const comparisons = {
    "less than": "小于",
    "smaller than": "小于",
    "lower than": "低于",
    "greater than": "大于",
    "larger than": "大于",
    "higher than": "高于",
    "at least": "至少为",
    "at most": "至多为",
    "no more than": "不超过",
    "no less than": "不低于"
  };
  const terms = { "negative sampling": "负采样", "positive sampling": "正采样",
    "under sampling":"欠采样", "over sampling":"过采样" };
  function chinese(text, language) {
    if (language !== "zh-TW") return text;
    const traditional = { 于: "於", 过: "過", 为: "為", 负: "負", 采: "採", 样: "樣", 严: "嚴" };
    return text.replace(/[于过为负采样严]/gu, (ch) => traditional[ch]);
  }
  const greek = {
    alpha: "α",
    beta: "β",
    gamma: "γ",
    delta: "δ",
    epsilon: "ε",
    varepsilon: "ε",
    zeta: "ζ",
    eta: "η",
    chi: "χ",
    iota: "ι",
    theta: "θ",
    kappa: "κ",
    lambda: "λ",
    mu: "μ",
    nu: "ν",
    xi: "ξ",
    pi: "π",
    rho: "ρ",
    sigma: "σ",
    tau: "τ",
    phi: "φ",
    psi: "ψ",
    omega: "ω"
  };
  function variable(s) {
    const inner = s.replace(/^\$|\$$|^\\\(|\\\)$/gu, "").trim();
    if ([...inner].length === 1) return inner;
    const name = inner.replace(/^\\/u, "");
    const letter = greek[name.toLowerCase()];
    return letter && (name[0] === name[0].toUpperCase() ? letter.toUpperCase() : letter);
  }
  function describe(glyphs, source, fallbackStyle, size, language, ocr, affiliation = false, heading = false, { creditList = false, excerptCommands } = {}) {
    const stream = glyphStream(glyphs),
      text = glyphs.length ? stream.text : fallbackStyle || source;
    const spans = [];
    const add = (start, end, kind, display, more = {}) => {
      if (spans.some((s) => start < s.end && s.start < end)) return false;
      spans.push({ start, end, kind, display, ...more });
      return true;
    };
    for (const m of text.matchAll(/⟦D+\d+⟧/gu)) add(m.index, m.index + m[0].length, "literal", m[0]);
    if (excerptCommands) {
      for (const word of text.matchAll(/\b[a-z][\w.-]*/gu)) {
        if (!excerptCommands.has(word[0])) continue;
        const tail = /^\s+[a-z][\w-]*(?:\s+--[\w-]+(?:\s+(?:[‘’'][^‘’']+[‘’']|[\w./-]+))?)*/u.exec(text.slice(word.index+word[0].length));
        if (tail) add(word.index,word.index+word[0].length+tail[0].length,"code",word[0]+tail[0]);
      }
      for (const m of text.matchAll(/^#{1,6}(?=\s)|\b(?:[\w.-]+\/)*[\w.-]+\.(?:py|md|json|yaml|yml|usd|urdf)\b|\b\w+\[(?:"[^"]+"|'[^']+')\]/giu))
        add(m.index,m.index+m[0].length,"code",m[0]);
    }
    if (creditList) {
      // Names retain their exact source spelling. Only the credited role is
      // translated, so a long list of names cannot be mistaken for lost prose.
      const credit = /^((?:\*{1,3})?[\p{L}][\p{L} &/-]{1,52}:(?:\*{1,3})?\s*)([^:]+)$/u.exec(text);
      if (credit) {
        const names = credit[2].trim();
        const people = names.split(",");
        if (people.length >= 2 && people.every(name => DeepRead.ParallelVisual.isName(name.trim())))
          add(credit[1].length, credit[1].length + names.length, "proper", names);
      }
    }
    if (heading) {
      const section = /^(?:\d+(?:\.\d+)*\.?|[IVXLCDM]+\.)(?=\s+\S)/u.exec(text);
      if (section) add(0, section[0].length, "section", section[0]);
    }
    if (affiliation) {
      for (const m of text.matchAll(
        /(?:\p{Lu}[\p{Script=Latin}’'-]+\s+)?\p{Lu}[\p{Script=Latin}’'-]+(?=\s+(?:Institute|Laboratory|Foundation|Society)\b)/gu
      )) {
        if (/[^\u0000-\u007f]/u.test(m[0])) add(m.index, m.index + m[0].length, "proper", m[0]);
      }
    }
    const roman = /^[IVXLCDM]+\.(?=\s+\p{Lu})/u.exec(text);
    if (roman) add(0, roman[0].length, "section", roman[0]);
    if (isHan(language)) {
      // Treat a complete date as one fact. Separate day/year tokens can
      // both survive validation while being assigned to the wrong fields.
      const months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
      const date =
        /\b(?:(\d{1,2})(?:st|nd|rd|th)?(?:\s*[-‐‑–—]\s*(\d{1,2})(?:st|nd|rd|th)?)?\s+([A-Za-z]{3,9})\.?|([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:\s*[-‐‑–—]\s*(\d{1,2})(?:st|nd|rd|th)?)?),?\s+((?:18|19|20|21)\d{2})\b/gi;
      for (const m of text.matchAll(date)) {
        const word = (m[3] || m[4]).toLowerCase(),
          month = months.indexOf(word.slice(0, 3)) + 1;
        if (
          !/^(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)$/u.test(
            word
          )
        )
          continue;
        const day = Number(m[1] || m[5]), last = Number(m[2] || m[6] || day),
          year = Number(m[7]);
        if (day >= 1 && last >= day && last <= new Date(Date.UTC(year, month, 0)).getUTCDate())
          add(m.index, m.index + m[0].length, "date", year+"年"+month+"月"+day+(last===day?"":"日至"+last)+"日");
      }
      const relation =
        /(?<![\p{L}\p{N}_])(\$\s*(?:\\[a-z]+|[A-Za-z\p{Script=Greek}])\s*\$|\\\(\s*(?:\\[a-z]+|[A-Za-z\p{Script=Greek}])\s*\\\)|[\p{Script=Greek}A-Za-z])\s+(?:(?:is|was|are|were)\s+)?(?:(slightly|strictly)\s+)?(no more than|no less than|greater than|larger than|higher than|less than|smaller than|lower than|at least|at most)\s+([+−-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+−-]?\d+)?(?:%|‰)?)(?![\p{L}\p{N}.]\d|\p{L})/giu;
      for (const m of text.matchAll(relation)) {
        const symbol = variable(m[1]);
        if (!symbol) continue;
        const qualifier = { slightly: "略", strictly: "严格" }[m[2]?.toLowerCase()] || "";
        add(
          m.index,
          m.index + m[0].length,
          "relation",
          chinese(symbol + " " + qualifier + comparisons[m[3].toLowerCase()] + " " + m[4], language)
        );
      }
      for (const m of text.matchAll(/\b(negative|positive|under|over)[\s‐‑-]*sampling\b/gi)) {
        const name = m[1].toLowerCase() + " sampling";
        add(m.index, m.index + m[0].length, "term", chinese(terms[name], language));
      }
      if (/\bGAMs?\b/u.test(text)) {
        for (const m of text.matchAll(/\bgrounded\s+action\s+models?\b/giu))
          add(m.index,m.index+m[0].length,"term",language==="zh-TW"?"空間定位動作模型":"空间定位动作模型");
      }
    }
    // Complete URLs, citations and OCR LaTeX are indivisible before individual numbers.
    for (const m of text.matchAll(
      /https?:\/\/[^\s<>]+|(?:[\w-]+\.)+(?:\s+)?(?:[\w-]+\.)*(?:edu|org|com|net|io)\b(?:\/[\w./%+-]*)?/gi
    )) {
      const url = m[0].replace(/[.,;:!?)]+$/u, "");
      add(m.index, m.index + url.length, "url", url.replace(/\s+/g, ""));
    }
    for (const m of text.matchAll(/\b10\.\d{4,9}\/[A-Z0-9._;()/:+-]+/gi)) {
      const doi = m[0].replace(/[.,;:]+$/u, "");
      add(m.index, m.index + doi.length, "identifier", doi);
    }
    // A printed license abbreviation can itself carry a PDF link. Keep its
    // original glyph samples so the translated label retains the same action.
    for (const m of text.matchAll(/\bCC[-‐‑]BY(?:[-‐‑](?:NC|ND|SA))*\b/gu))
      add(m.index,m.index+m[0].length,"identifier",m[0]);
    // A bold model or dataset name can end in a size (e.g. "10K").
    // Keep the name together so that K cannot start a formula covering the
    // next statistic in "RoboUniverse-10K, 10,807 interactive ...".
    for (const m of text.matchAll(/\b[A-Z][A-Za-z][A-Za-z0-9]*(?:\.\d+)*[-‐‑]\d+(?:\.\d+)?[KMB](?:[-‐‑][A-Z]\d+[KMB]?)*\b/gu))
      add(m.index, m.index + m[0].length, "identifier", m[0]);
    for (const m of text.matchAll(texPattern)) add(m.index, m.index + m[0].length, "tex", m[0]);
    for (const m of text.matchAll(
      /\b[A-Z][\p{L}’'-]+(?:\s+et\s+al\.|\s+(?:and|&)\s+[A-Z][\p{L}’'-]+)\s*\(\s*(?:19|20)\d{2}[a-z]?\s*\)|\[(?:\d+(?:\s*[,–-]\s*\d+)*)\]/gu
    )) {
      if(glyphs.length && m[0][0]==="[" && /[∈∉]\s*$/u.test(text.slice(0,m.index))) continue;
      add(m.index, m.index + m[0].length, "citation", m[0].replace(/\s+/g, " "));
    }
    for (let i = 0; i < glyphs.length; ) {
      if (!DeepRead.Typography.monospace(glyphs[i])) {
        i++;
        continue;
      }
      let end = i + 1;
      while (
        end < glyphs.length &&
        DeepRead.Typography.monospace(glyphs[end]) &&
        !glyphs[end - 1].lineBreakAfter &&
        !glyphs[end - 1].paragraphBreakAfter
      )
        end++;
      const startAt = stream.offsets[i][0],
        endAt = stream.offsets[end - 1][1];
      const literal = text.slice(startAt, endAt).trim();
      if (/[a-z]/i.test(literal)) add(startAt, endAt, "code", literal);
      i = end;
    }
    for (const m of mathRuns(glyphs, stream, size, ocr, spans)) add(m.start, m.end, "math", m.display, m);
    if (isHan(language)) {
      const scaled = /(?<![\p{L}\p{N}_.,])([+−-]?(?:(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|\.\d+))\s+(million|billion|trillion)\b/giu;
      const protectCount = (m, unit) => {
        // A range with a shared scale, e.g. “1 to 3 billion”, is one
        // construction. Don't convert its final endpoint in isolation.
        const before=text.slice(Math.max(0,m.index-20),m.index);
        if (/[\d.][eE][+−-]?$/u.test(before) || /\d\s*(?:[-‐‑–—~±/,]|to\s+|and\s+|or\s+)\s*$/iu.test(before) ||
            (/^[−-]/u.test(m[1]) && /\d\s*$/u.test(before))) return;
        add(m.index,m.index+m[0].length,"scaled_count",chineseCount(m[1],unit,language));
      };
      for (const m of text.matchAll(scaled)) protectCount(m,m[2]);
      // Only a joined uppercase M with an explicit count noun qualifies.
      // Keep tagged model names, SI notation and other abbreviations intact.
      const millions = /(?<![\p{L}\p{N}_.,/−+‐‑–—-])((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)M(?=\s+(?:sentence pairs?|sentences?|tokens?|words?)\b)/gu;
      for (const m of text.matchAll(millions)) protectCount(m,"million");
    }
    if (!glyphs.length)
      for (const m of text.matchAll(
        /[\p{Script=Greek}](?:[_^](?:\{[^{}\n]{1,40}\}|[\p{L}\d]))*|\b[A-Za-z](?:[_^](?:\{[^{}\n]{1,40}\}|[\p{L}\d]))+/gu
      ))
        add(m.index, m.index + m[0].length, "literal", m[0]);
    for (const m of text.matchAll(
      /(?<![\p{L}\p{N}_])(?:[+−-])?(?:\d+(?:[.,]\d+)*|\.\d+)(?:[eE][+−-]?\d+)?(?:\s?(?:[%‰°]|[kMG]?Hz\b|[kμµmunp]?m(?:\/[munµμ]?s(?:[²³])?)?\b[²³]?|[munµμ]?s\b|[mk]?g\b|DoF\b))?/gu
    ))
      add(m.index, m.index + m[0].length, "number", m[0]);
    spans.sort((a, b) => a.start - b.start);
    const emphasis = [];
    const rememberFace = (face, text, chars) => {
      const boxes = [...new Set(chars.filter(c => c?.rect && value(c).trim()).map(c => c.rect))];
      const stride = Math.max(1, Math.ceil(boxes.length / 16));
      emphasis.push({face, text, samples: boxes.filter((r, i) => i % stride === 0)});
    };
    const styled = (a, b, onEmphasis) =>
      glyphs.length
        ? DeepRead.Typography.styledSentence({ text: text.slice(a, b), charMapping: stream.map.slice(a, b) }, glyphs, onEmphasis)
        : text.slice(a, b);
    const tidy = (s) => s.replace(/\s+/gu, " ").trim();
    const sourceStyled = glyphs.length ? tidy(styled(0, text.length, spans.length ? undefined : rememberFace)) : fallbackStyle || source;
    let prefix = "D";
    while (text.includes(`⟦${prefix}`)) prefix += "D";
    let last = 0,
      modelText = "";
    const modelMap = [],
      modelGlyphs = [...glyphs];
    let modelPlain = "";
    const copyPlain = (start, end) => {
      modelPlain += text.slice(start, end);
      for (let j = start; j < end; j++) modelMap.push(stream.map[j]);
    };
    spans.forEach((s, i) => {
      s.id = `⟦${prefix}${i}⟧`;
      s.source = tidy(text.slice(s.start, s.end));
      if (glyphs.length && s.kind === "code" && s.display.includes(" ")) {
        const offset = text.indexOf(s.display,s.start);
        if (offset>=s.start && offset+s.display.length<=s.end) {
          for (const space of s.display.matchAll(/(?<=[A-Za-z0-9_]) (?=[A-Za-z0-9_])/gu)) {
            const at=offset+space.index, left=glyphs[stream.map[at-1]], right=glyphs[stream.map[at+1]];
            if (!left?.rect || !right?.rect || !Number.isFinite(left.baseline) || !Number.isFinite(right.baseline) ||
                !DeepRead.Typography.monospace(left) || left.fontName!==right.fontName ||
                Math.abs(left.baseline-right.baseline)>.1*left.fontSize) continue;
            const gap=right.rect[0]-left.rect[2];
            if (gap>=.17*left.fontSize && gap<=.85*left.fontSize)
              (s.codeSpaces ||= []).push({at:space.index,left:left.rect[2],right:right.rect[0],
                baseline:left.baseline,em:left.fontSize});
          }
        }
      }
      const owned = glyphs.length
        ? glyphs.slice(stream.map[s.start], stream.map[s.end - 1] + 1).filter((c) => value(c).trim())
        : [];
      s.bold = owned.length > 0 && owned.every(DeepRead.Typography.bold);
      s.italic = owned.length > 0 && owned.every(DeepRead.Typography.italic);
      s.mono = owned.length > 0 && owned.every(DeepRead.Typography.monospace);
      if (s.kind === "url" && owned.length) s.fieldLabel = urlFieldLabel(glyphs,stream,s);
      if (!s.rect && owned.length) s.rect = DeepRead.Overlay.unionRect(owned.map((c) => c.rect).filter(Boolean));
      if (s.kind !== "math" && owned.length)
        s.samples = owned
          .filter((c) => c.rect)
          .slice(0, 8)
          .map((c) => c.rect);
      if (glyphs.length) {
        copyPlain(last, s.start);
        const neighbours = [glyphs[stream.map[s.start - 1]], glyphs[stream.map[s.end]]].filter(Boolean);
        const face = {
          bold: s.bold && neighbours.some(DeepRead.Typography.bold),
          italic: s.italic && neighbours.some(DeepRead.Typography.italic)
        };
        const index = modelGlyphs.push(face) - 1;
        modelPlain += s.id;
        for (let j = 0; j < s.id.length; j++) modelMap.push(index);
      } else modelText += styled(last, s.start) + s.id;
      last = s.end;
    });
    if (glyphs.length && spans.length) {
      copyPlain(last, text.length);
      modelText = tidy(DeepRead.Typography.styledSentence({ text: modelPlain, charMapping: modelMap }, modelGlyphs, rememberFace));
    } else modelText = spans.length ? tidy(modelText + styled(last, text.length)) : sourceStyled;
    return { tokens: spans, modelText, styled: sourceStyled, language, emphasis };
  }

  const pattern = /⟦D+\d+⟧/gu;
  const markup = /\$\$[^$]*\$\$|\$[^$\n]*\$|`[^`]*`|\\\([\s\S]*?\\\)|<\/?[A-Za-z][^<>]*>/gu;

  const texSymbols = { leq: "≤", le: "≤", geq: "≥", ge: "≥", neq: "≠", ne: "≠", times: "×", cdot: "·", pm: "±", in: "∈",
    infty: "∞", sum: "∑", prod: "∏", int: "∫", partial: "∂", approx: "≈", sim: "~", to: "→", rightarrow: "→", mid: "|",
    vert: "|", ldots: "...", dots: "...", cdots: "...", cup: "∪", cap: "∩", subset: "⊂", subseteq: "⊆", forall: "∀", exists: "∃" };
  // One spelling for the same expression in PDF text, in our label and in TeX.
  function formulaKey(text) {
    return String(text || "")
      .replace(/^\s*(?:\$+|\\\()|(?:\$+|\\\))\s*$/gu, "")
      .replace(/\\(?:left|right|displaystyle|math(?:bf|rm|it|sf|cal|bb|frak|scr)|boldsymbol|bm|text(?:bf|it|rm)?|operatorname|quad|qquad)(?![A-Za-z])/gu, "")
      .replace(/\\([A-Za-z]+)/gu, (raw, name) => {
        const letter = greek[name.toLowerCase()];
        if (letter) return name[0] === name[0].toUpperCase() ? letter.toUpperCase() : letter;
        return texSymbols[name] || name;
      })
      .normalize("NFKC")
      .replace(/[−‐‑–]/gu, "-").replace(/∣/gu, "|")
      .replace(/[\s\\_^{}*]/gu, "");
  }
  /**
   * A model may write a protected expression itself ("$k-1$") instead of copying
   * its token. When the reply contains that same expression, put the token back.
   */
  function heal(unit, text) {
    const expected = unit.tokens || [];
    if (typeof text !== "string" || !expected.length) return text;
    let actual = text.match(pattern) || [];
    if (actual.some((id) => !expected.some((t) => t.id === id))) return text;
    const outside = (value) => value.replace(pattern, (id) => "\u0000".repeat(id.length));
    const occurrences = (value, key, math) => {
      const found = [];
      let rest = outside(value);
      if (math) {
        rest = rest.replace(texPattern, (span, at) => {
          if (formulaKey(span) === key) found.push([at, at + span.length]);
          return "\u0000".repeat(span.length);
        });
      }
      const chars = [...key].map((c) => c === "-" ? "[-−‐‑–]" : c.replace(/[\\^$.*+?()[\]{}|/]/gu, "\\$&"));
      const plain = new RegExp("(?<![\\p{Script=Latin}\\p{Script=Greek}\\d_\\\\$." + (math ? "" : "+±−‐–,-") + "])" + chars.join(math ? "[\\s_^{}]*" : "\\s*") +
        "(?![\\p{Script=Latin}\\p{Script=Greek}\\d_$]|\\.\\d" + (math ? "" : "|\\s*[%‰％]") + ")", "gu");
      for (const m of rest.matchAll(plain)) found.push([m.index, m.index + m[0].length]);
      return found.sort((a, b) => a[0] - b[0]);
    };
    for (const token of expected) {
      if (actual.includes(token.id)) continue;
      const math = /^(?:math|tex)$/u.test(token.kind);
      // A model also copies the TeX without its dollar signs.
      const bare = math && /\\[a-z]|[\u{1D400}-\u{1D7FF}]/iu.test(token.display || "") ? token.display.replace(/^\s*\$+|\$+\s*$|\s+/gu, "") : "";
      const keys = new Set((math ? [...[token.display, token.source].map(formulaKey), bare] : [String(token.display || "").replace(/\s+/gu, "")])
        .filter(Boolean));
      for (const key of keys) {
        const found = occurrences(text, key, math);
        // The source can also print this expression outside a token. All mentions must be there.
        const owed = occurrences(unit.modelText || "", key, math).length +
          expected.filter((t) => !actual.includes(t.id) && [t.display, t.source].some((s) =>
            (math ? formulaKey(s) : String(s || "").replace(/\s+/gu, "")) === key)).length;
        if (!found.length || found.length < owed) continue;
        text = text.slice(0, found[0][0]) + token.id + text.slice(found[0][1]);
        actual = text.match(pattern) || [];
        break;
      }
    }
    // A lone "=" that stands right before its value, left out together with the space between them.
    for (const [at, token] of expected.entries()) {
      const next = expected[at + 1];
      if (actual.includes(token.id) || !next || token.kind !== "math" || /[\p{L}\d]/u.test(token.display || "")) continue;
      if (!new RegExp(token.id + "\\s*" + next.id, "u").test(unit.modelText || "") || actual.filter((id) => id === next.id).length !== 1) continue;
      text = text.replace(next.id, token.id + " " + next.id);
      actual = text.match(pattern) || [];
    }
    // Chinese may name a variable a second time where English says "it".
    for (const token of expected) {
      if (token.kind !== "math" || actual.filter((id) => id === token.id).length < 2) continue;
      const label = String(token.display || token.source).replace(/^\$|\$$/gu, "");
      let seen = 0;
      text = text.replaceAll(token.id, (id) => seen++ ? (/^[\p{L}\d]+$/u.test(label) ? label : "$" + label + "$") : id);
    }
    return text;
  }
  function isCodeFragment(raw) {
    if (!raw) return false;
    if (/[_:=<>`{}\[\];]|->|=>|::|--|\(\)|\/[A-Za-z0-9_.-]+/u.test(raw)) return true;
    if (/\b[\w.-]+\.(?:py|js|ts|jsx|tsx|json|yaml|yml|toml|sh|bash|sql|c|cpp|h|hpp|rs|go|java|rb|md|csv|xml|html|css|urdf|usd)\b/iu.test(raw)) return true;
    if (raw.trim().split(/\s+/u).every(w => /^[a-z]+[A-Z][A-Za-z0-9]*$/u.test(w) || /^[A-Z_][A-Z0-9_]{1,}$/u.test(w))) return true;
    return false;
  }

  // A panel label "(a)", an index letter or a bare number reads the same in every language.
  function untranslatable(unit) {
    const words = String(unit.modelText || unit.source || "").replace(pattern, " ").match(/\p{L}+/gu) || [];
    return words.length <= 3 && words.every((w) => /^[\p{Script=Latin}\p{Script=Greek}]$/u.test(w));
  }

  // Match copied prose against this source. Method names, citations and formula
  // identifiers can legitimately remain Latin in the middle of a Chinese sentence.
  function copiedEnglish(unit, translation) {
    if (!isHan(unit.language) || unit.verbatim || untranslatable(unit)) return false;
    // "© The Author(s) 2024"
    if (/^\W*©[^.;]{0,60}$/u.test(unit.modelText || unit.source || "")) return false;
    const clean = s => (s || "").replace(pattern, " ").replace(/https?:\/\/\S+|[\w.+-]+@[\w.-]+/giu, " ")
      .replace(/`[^`\n]+`/gu, " ").replace(/\*/gu, "");
    const source = clean(unit.modelText || unit.source);
    const target = clean(translation);
    const phrase = /[A-Za-z][A-Za-z'._:-]*(?:[ \t]+[A-Za-z][A-Za-z'._:-]*)*/gu;
    const common = /\b(?:an?|the|is|are|for|from|with|which|that|this|these|we|our|was|were|can|has|have|using|each|between|within|into|results?|methods?|training|details|figure|table|introduction|conclusions?|discussion|appendix|abstract|overview|references|loss|average|grasp|task|mean|accuracy|architecture|model|masking|input|output|robot|conditioning|frozen|trainable|view|time|role|accuracy|score|exterior|predictor|encoder|parameters|setup|algorithm|resolution|minimizes)\b/iu;
    const fold = str => str.toLowerCase().replace(/[^a-z'-]+/gu, " ").trim();
    const haystack = " " + fold(source) + " ";
    const hasHan = /\p{Script=Han}/u.test(target);
    const quotedTitles = hasHan
      ? Array.from(source.matchAll(/[“"]([^“"\n]{2,120})[”"]|‘([^\n]{2,120}?)’(?=[\s.,!?;:)\]]|$)/gu),
          match => match[1] || match[2])
          .filter(title => (title.match(/\b[A-Z][a-z]+/g)?.length || 0) >= 3)
          .map(title => " " + fold(title) + " ")
      : [];
    for (const match of target.matchAll(phrase)) {
      if (isCodeFragment(match[0])) continue;
      // Official publication names are normally retained in bibliographies.
      const venue = /\b(?:Journal|Conference|Proceedings|Transactions|Symposium|Workshop|Press)\b/u.test(match[0]) &&
        match[0].split(/\s+/u).every(w => /^(?:[A-Z][\p{L}'-]*|the|of|on|in|for|and|at)$/u.test(w));
      if (venue) continue;
      const words = fold(match[0]);
      if (!words || !haystack.includes(" " + words + " ") || !common.test(words)) continue;
      if (quotedTitles.some(title => title.includes(" " + words + " "))) continue;
      const count = words.split(" ").length;
      if (unit.role === "code_comment" && count <= 2 && !/^(?:the|this|that|a|an|is|are|was|were)\s+/iu.test(words)) continue;
      if ((!hasHan && (count >= 2 || words === fold(source))) || (count >= 5 && /\b(?:the|is|are|that|we|our|was|were|with|this|these|can|have|has|which)\b/iu.test(words))) return true;
    }
    return false;
  }

  function numbers(value) {
    const spelled = ["zero","one","two","three","four","five","six","seven","eight","nine","ten"];
    const text = (value || "").normalize("NFKC").replace(pattern," ")
      .replace(/\b(?:zero|one|two|three|four|five|six|seven|eight|nine|ten)\b/giu, word=>String(spelled.indexOf(word.toLowerCase())))
      .replace(/(\d)\s*(?:per ?cent|percent|%)/giu,"$1%");
    return new Set(text.match(/\d+(?:\.\d+)*(?:%)?/gu) || []);
  }

  function issue(unit, text) {
    if (typeof text !== "string" || !text.trim()) return "missing";
    if (copiedEnglish(unit, text)) return "source_echo";
    // Training, implementation and deployment are separate claims about a
    // model. A fluent translation can keep “easy” while changing its scope.
    const source = unit.modelText || unit.source || "";
    if (isHan(unit.language) && !/…|\.{3}/u.test(source+" "+(unit.source || "")) &&
        /(?:与|與|和|跟|如|像)\s*(?:…+|\.{3,})\s*(?:相似|类似|類似|一样|一樣|相比)/u.test(text)) return "missing_comparison";
    if (isHan(unit.language) && /\b(?:easy|straightforward)\s+to\s+train\b/iu.test(source) &&
        !/\b(?:implement|deploy)\w*/iu.test(source) &&
        /(?:易于|易於|便于|便於|容易)\s*(?:实施|實施|实现|實現|部署)/u.test(text)) return "training_scope";
    if (unit.foreignNumbers?.length && [...numbers(text)].some(n=>unit.foreignNumbers.includes(n))) return "foreign_number";
    const actual = text.match(pattern) || [],
      expected = unit.tokens || [];
    if (actual.length !== expected.length || !expected.every((s) => actual.includes(s.id))) return "placeholders";
    // Read the delimiters in pairs from the left. In "$k$ … ⟦D0⟧ … $k$" the
    // token stands between two formulas, not inside one.
    if (actual.length && (text.match(markup) || []).some((part) => part.search(pattern) >= 0)) return "placeholder_markup";
    const unlocked = text.replace(pattern, " ");
    if (expected.some(t=>t.kind==="scaled_count" &&
        /^(?:\s|\*)*(?:[十百千]?[万萬亿億]|million\b|billion\b|trillion\b)/iu.test(text.slice(text.indexOf(t.id)+t.id.length))))
      return "protected_value";
    if (isHan(unit.language) && /\bfrom\b/iu.test(unit.modelText || "")) {
      // Both numbers can be present yet assigned to opposite endpoints.
      // Check explicit directional wording only. Other valid Chinese word
      // orders, such as stating the result before the baseline, stay available.
      const ranges = Array.from((unit.modelText || "").matchAll(/\bfrom\s+(⟦D+\d+⟧)\s+to\s+(⟦D+\d+⟧)/giu));
      for (const [, start, end] of text.matchAll(/[从從由]\s*(⟦D+\d+⟧)\s*[\p{Script=Han}]{0,5}(?:到|至|为|為)\s*(⟦D+\d+⟧)/gu)) {
        if (ranges.some(([, a, b]) => a === end && b === start)) return "reversed_range";
      }
    }
    if(expected.some(s=>s.kind==="date" && text.includes(s.id+"年")) ||
       (expected.some(s=>s.kind==="date") && /\d{4}\s*年\s*\d{1,2}\s*月/u.test(unlocked))) return "protected_value";
    if (
      expected.some((s) => s.kind === "relation") &&
      /(?:[大小低高][于於]|超[过過]|至少|至多|[<>≤≥])\s*[-+−]?\d/u.test(unlocked)
    )
      return "protected_value";
    if (expected.some((s) => s.kind === "number" && /[%‰]/u.test(s.display)) && /\d\s*[%‰％]/u.test(unlocked))
      return "protected_value";
    return "";
  }
  // A translation without the source's bold or italics is still a complete
  // translation. It is worth one more request, never a reason to discard it.
  function lostEmphasis(unit, text) {
    if (unit.modelText && !unit.title) {
      const counts = (s) => {
        const result = { bold: 0, italic: 0 };
        for (const m of s.matchAll(/(?<!\*)(\*{1,3})(?!\*)([^*\n]+?)\1(?!\*)/gu)) {
          if (m[1].length >= 2) result.bold++;
          if (m[1].length !== 2) result.italic++;
        }
        return result;
      };
      const wanted = counts(unit.modelText),
        got = counts(text);
      if (got.italic < wanted.italic || got.bold < wanted.bold) return true;
      if (
        /^(?:[•‣◦▪●]\s*)?\*\*[^*]+\*\*\s*\p{L}/u.test(unit.modelText) &&
        !/^\*\*[^*]+\*\*[\s\S]*\p{L}/u.test(text)
      )
        return true;
    }
    return false;
  }
  const valid = (unit, text) => !issue(unit, text);

  /** The passage with its formulas and numbers written out, for a model that keeps losing the placeholders. */
  const writtenOut = (unit) => (unit.modelText || unit.styled || unit.source).replace(pattern, (id) => {
    const token = (unit.tokens || []).find((t) => t.id === id);
    if (!token) return "";
    const tex = String(token.display || token.source).trim();
    return token.kind === "math" && !/^\$|^\\\(/u.test(tex) ? "$" + tex + "$" : tex;
  });
  // ---- Numbers in two languages: "2D" is 二维, "1st" is 第一, "two hundred" is 200, "75%" is 四分之三. ----
  const HAN_DIGIT = Object.fromEntries([..."〇零一二三四五六七八九"].map((c, i) => [c, Math.max(0, i - 1)]).concat([["两", 2], ["兩", 2]]));
  const HAN_STEP = { 十: 10, 百: 100, 千: 1000 }, HAN_SCALE = { 万: 1e4, 萬: 1e4, 亿: 1e8, 億: 1e8 };
  const SCALE = { hundred: 100, thousand: 1e3, million: 1e6, billion: 1e9, trillion: 1e12, dozen: 12, k: 1e3, m: 1e6, mn: 1e6, b: 1e9, bn: 1e9, tn: 1e12 };
  const WORDS = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split(" ");
  const TENS = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
  const ORDINALS = "zeroth first second third fourth fifth sixth seventh eighth ninth tenth eleventh twelfth thirteenth fourteenth fifteenth sixteenth seventeenth eighteenth nineteenth".split(" ");
  const TENTHS = { twentieth: 20, thirtieth: 30, fortieth: 40, fiftieth: 50, sixtieth: 60, seventieth: 70, eightieth: 80, ninetieth: 90, hundredth: 100, thousandth: 1e3, millionth: 1e6 };
  const PARTS = { half: 2, halve: 2, third: 3, quarter: 4, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8, ninth: 9, tenth: 10, hundredth: 100, thousandth: 1e3 };
  // Words in which these characters are no numbers.
  const HAN_IDIOM = /[这這那哪每某任另]一|(?<![〇零一二三四五六七八九十百千第])(?:一(?:些|样|樣|致|般|定|旦|直|起|边|邊|方面|系列|体|體|律|向|切|并|同|会|會|贯|貫)|(?:进|進)一步|唯一|(?:统|統)一|(?:单|單)一|(?<!分)之一|万一|萬一|不一|逐一|同一|任一|十分(?!之)|三角|四周|四[处處]|四肢|百科|千[万萬](?!\p{Script=Han}*[个個])|两者|兩者|两侧|兩側|第三方|三元组|三元組|四元数|四元數|两两|兩兩|倒[数數]第[一二三]|(?:周|星期)[一二三四五六]|一分为二)/gu;
  // Some hundreds, dozens: no value to compare.
  const HAN_VAGUE = /(?:[几幾]|(?<![参參系函指个個位总總常倍份人次分点點])[数數]|(?<![以向之])上)[十百千万萬亿億]+/gu;
  const LABEL = /(?:\b(?:table|fig(?:ure|s|\.)?|eqs?\.?|equation|section|sec\.|chapter|step|algorithm|appendix|theorem|lemma|part|stage|phase)\s*\(?|[图圖表式节節章步第])\s*$/iu;
  // Units: [dimension, size]. Only two units of one kind can contradict each other.
  const PREFIX = { n: 1e-9, "μ": 1e-6, u: 1e-6, m: 1e-3, c: 1e-2, k: 1e3, M: 1e6, G: 1e9, T: 1e12 };
  const NAMED = Object.assign(Object.create(null), {
    minute: ["time", 60], min: ["time", 60], hour: ["time", 3600], h: ["time", 3600], day: ["time", 86400], week: ["time", 604800],
    month: ["calendar", 1], year: ["calendar", 12], decade: ["calendar", 120], century: ["calendar", 1200], centurie: ["calendar", 1200],
    分钟: ["time", 60], 分鐘: ["time", 60], 小时: ["time", 3600], 小時: ["time", 3600], 天: ["time", 86400], 周: ["time", 604800], 个星期: ["time", 604800],
    个月: ["calendar", 1], 個月: ["calendar", 1], 年: ["calendar", 12], 个世纪: ["calendar", 1200], 個世紀: ["calendar", 1200],
    公里: ["m", 1e3], 公斤: ["g", 1e3], 赫: ["Hz", 1], 兆赫: ["Hz", 1e6], 吉赫: ["Hz", 1e9]
  });
  const BASES = { meter: "m", metre: "m", gram: "g", second: "s", volt: "V", watt: "W", hertz: "Hz", pascal: "Pa", liter: "L", litre: "L", l: "L", 米: "m", 克: "g", 秒: "s", 伏: "V", 瓦: "W", 赫兹: "Hz", 赫茲: "Hz", 帕: "Pa", 升: "L" };
  const SPOKEN = { nano: 1e-9, micro: 1e-6, milli: 1e-3, centi: 1e-2, kilo: 1e3, mega: 1e6, giga: 1e9, 纳: 1e-9, 奈: 1e-9, 微: 1e-6, 毫: 1e-3, 厘: 1e-2, 千: 1e3, 兆: 1e6, 吉: 1e9 };
  const NAMED_UNIT = /^\s*-?((?:minute|hour|day|week|month|year|decade|centurie)s?|century|min|h|分钟|分鐘|小时|小時|天|周|个星期|个月|個月|年(?![代级級龄齡])|个世纪|個世紀|公里|公斤|兆赫|吉赫)(?![\p{Script=Latin}\d])/u;
  const BASE_UNIT = /^\s*-?(?:([nμumckMGT])?(eV|Hz|Pa|mol|m|g|s|W|V|L|l)|(nano|micro|milli|centi|kilo|mega|giga)?(meter|metre|gram|second|volt|watt|hertz|pascal|liter|litre)s?|([纳奈微毫厘千兆吉])?(米|克|秒|伏|瓦|赫兹|赫茲|帕|升))(?![\p{Script=Latin}\d])/u;
  function unitAfter(rest) {
    let m = /^\s*([KkMGT])i?[Bb](?![\p{Script=Latin}\d])/u.exec(rest);
    if (m) return ["B", m[1] === "K" ? 1e3 : PREFIX[m[1]]];
    m = NAMED_UNIT.exec(rest);
    if (m) return NAMED[m[1]] || NAMED[m[1].replace(/s$/u, "")];
    m = BASE_UNIT.exec(rest);
    if (!m) return null;
    const base = m[2] || m[4] || m[6];
    return [BASES[base] || base, m[1] ? PREFIX[m[1]] : m[3] || m[5] ? SPOKEN[m[3] || m[5]] : 1];
  }

  const plain = (n) => String(Math.round(n * 1e6) / 1e6);
  function hanNumber(text) {
    if (/^[〇零一二三四五六七八九]{2,}$/u.test(text)) return Number([...text].map((c) => HAN_DIGIT[c]).join(""));
    const [whole, fraction] = text.split("点");
    let total = 0, section = 0, digit = null;
    for (const c of whole) {
      if (c in HAN_DIGIT) digit = HAN_DIGIT[c];
      else if (c in HAN_STEP) { section += (digit ?? 1) * HAN_STEP[c]; digit = null; }
      else { total = (total + section + (digit ?? 0)) * HAN_SCALE[c]; section = 0; digit = null; }
    }
    const n = total + section + (digit ?? 0);
    return fraction ? Number(n + "." + [...fraction].map((c) => HAN_DIGIT[c]).join("")) : n;
  }
  /** English number words, "two hundred and fifty" as one: [{ at, end, n, ordinal, text }]. */
  function wordRuns(text) {
    const runs = [];
    let run = null;
    for (const m of text.matchAll(/[A-Za-z]+/gu)) {
      const w = m[0].toLowerCase(), gap = run ? text.slice(run.end, m.index) : "", joined = run && !run.ordinal && /^(?:\s+|-)$/u.test(gap);
      const ordinal = ORDINALS.indexOf(w) >= 0 ? ORDINALS.indexOf(w) : TENTHS[w] ?? -1;
      const unit = WORDS.indexOf(w) >= 0 ? WORDS.indexOf(w) : ordinal >= 0 && ordinal < 20 ? ordinal : -1;
      const tens = TENS[w] ?? (ordinal >= 20 && ordinal < 100 ? ordinal : 0), scale = /^(?:hundred|thousand|million|billion|trillion|dozen)$/u.test(w) ? SCALE[w] : ordinal >= 100 ? ordinal : 0;
      if (joined && w === "and" && run.last >= 100) { run.end = m.index + w.length; run.and = true; continue; }
      if (scale && joined && !run.and && run.last < scale) {
        run.n = scale === 100 || scale === 12 ? run.n - run.part + run.part * scale : (run.n - run.part) + run.part * scale;
        run.part = scale === 100 ? run.part * 100 : 0;
      } else if (joined && ((tens && (run.last >= 100)) || (unit > 0 && (run.last >= 100 || (run.last >= 20 && unit < 10))))) {
        run.n += tens || unit;
        run.part += tens || unit;
      } else if (tens || unit >= 0 || (scale && /\b(?:a|an)\s+$/iu.test(text.slice(Math.max(0, m.index - 4), m.index)))) {
        run = { at: m.index, n: scale || tens || unit, part: scale === 100 ? 100 : scale ? 0 : tens || unit };
        runs.push(run);
      } else { run = null; continue; }
      Object.assign(run, { end: m.index + w.length, last: scale || tens || (unit < 10 ? 1 : 10), and: false, ordinal: ordinal >= 0 });
    }
    return runs.map((r) => ({ ...r, text: text.slice(r.at, r.end).replace(/\s+and$/iu, "") }));
  }

  // The number is a share when the next of the same list is one: "5 to 10%", "3, 5 and 7 million".
  const FOLLOWED = /^\s*(?:(?:[-−–—~～,，、和与與及到至或]|and\b|or\b|to\b|vs\b\.?|versus\b)\s*)+[-−]?\d+(?:\.\d+)?/u;
  /**
   * Every number in a text: { values: [[kind, value]], raw, … }. Kinds: n number, r share of one, x times, d decade.
   * arabic: written in digits. words: written in English words. han, loose (一个), label (Table 1), neg, unit, suffix (7B).
   */
  function readNumbers(text) {
    const found = [], add = (values, more) => { found.push({ values, raw: "", ...more }); return " "; };
    const share = "\\s*\\$?\\s*(?:%|percent\\b|per cent\\b|percentage points?\\b|pp\\b|个百分点|個百分點|百分点|成(?![为為功立员員本份长長分果交对對])|‰)";
    // Superscripts first, or 10⁻³ would become 10−3. Then what TeX puts between a number and its unit.
    text = text.replace(/[⁰¹²³⁴-⁹⁺⁻]+/gu, (s) => "^{" + s.normalize("NFKC") + "}").replace(/，/gu, "， ").normalize("NFKC")
      .replace(/\\(?:text|mathrm|textrm|rm|mathbf|unit)\s*\{([^{}]*)\}/gu, " $1").replace(/\\(?:[,;:! ]|quad\b)|~/gu, " ").replace(/\\%/gu, "%").replace(/\\times\b/gu, "×").replace(/\\(?:mu\b|micro\b)|µ/gu, "μ")
      .replace(/\^\s*\{?\s*[-−]\s*(?=\d)/gu, "^").replace(/(?<=\d),(?=\d{3}(?!\d))/gu, "").replace(HAN_IDIOM, " ").replace(HAN_VAGUE, " ");
    // Decades: "the 1980s" is 20世纪80年代 and 1980年代 and, in context, 80年代.
    const tens = (s) => /^\d/u.test(s) ? Number(s) : hanNumber(s);
    text = text.replace(/(?<!\d)(1[5-9]|20)(\d0)(?:\s?['’])?s\b/gu, (raw, c, t) => add([["d", Number(c + t)]], { raw: c + t, arabic: true }))
      .replace(/(?:(\d{1,2}|[一二十]+[一二三四五六七八九]?)\s*世[纪紀]\s*|上世[纪紀]\s*)?(?<!\d)((?:1[5-9]|20)?\d0|[一二三四五六七八九]十)\s*年代/gu, (raw, c, t) => {
        const n = tens(t);
        return add([["d", c ? (tens(c) - 1) * 100 + n : n]], { arabic: true });
      });
    // Shares: 三分之一, 百分之三十, 3/4 and one third.
    const HAN = "[〇零一二三四五六七八九两兩十百千万萬亿億]+(?:点[〇零一二三四五六七八九]+)?";
    text = text.replace(new RegExp(`(${HAN}|\\d+)分之(${HAN}|\\d+(?:\\.\\d+)?)`, "gu"), (raw, whole, part) => add([["r", tens(part) / tens(whole)]], { han: true, raw: String(tens(part)) }))
      .replace(new RegExp(`(${HAN})[个個]百分[点點]|(?<![第〇零一二三四五六七八九十百千变變])([一二三四五六七八九])成(?![为為功立员員本份长長分果交对對不])`, "gu"), (raw, points, tenths) => add([["r", points ? hanNumber(points) / 100 : hanNumber(tenths) / 10]], { han: true }))
      .replace(/(?<![\d./]\s*)(\d{1,4})\s*\/\s*(\d{1,4})(?!\s*[\d/]|\.\d)/gu, (raw, a, b) => add([["r", a / b]], { arabic: true, raw: a + "/" + b }))
      .replace(/\b(an?|one|two|three|four|five|six|seven|eight|nine)[\s-]+(half|halve|third|quarter|fourth|fifth|sixth|seventh|eighth|ninth|tenth|hundredth|thousandth)(s?)\b/giu, (raw, a, b, many) => {
        const n = Math.max(1, WORDS.indexOf(a.toLowerCase())), of = PARTS[b.toLowerCase()];
        if ((n > 1) !== !!many) return raw;
        return add(/^an?$/iu.test(a) ? [["r", n / of], ["n", of]] : [["r", n / of]], { words: raw, share: true });
      })
      .replace(/(?<![\p{L}-])half\b(?!-)/giu, (raw) => add([["r", 0.5]], { words: raw, vague: true }))
      .replace(/一半|半[数數]/gu, () => add([["r", 0.5]], { han: true, vague: true }))
      .replace(/翻(?:了)?(?:一番|倍)|加倍/gu, () => add([["x", 2]], { han: true, vague: true }));
    // Written in digits, with whatever follows.
    const scales = `(\\s*(?:[Tt]housand|[Mm]illion|[Bb]illion|[Tt]rillion|[Dd]ozen|bn)(?![\\p{L}])|[KkB](?![\\p{Script=Latin}\\d])|\\s?M(?![\\p{Script=Latin}\\d])|(?<=[$£€]\\s?\\d+(?:\\.\\d+)?)m(?:n)?\\b)?(\\s*[十百千]?(?:[万萬亿億]+|千(?![\\p{Script=Han}]*[米克瓦帕赫伏])|百(?!分)))?`;
    text = text.replace(new RegExp(`(\\d+(?:\\.\\d+)*)${scales}`, "gu"), (raw, digits, suffix, han, at) => {
      const before = text.slice(Math.max(0, at - 14), at), rest = text.slice(at + raw.length), label = LABEL.test(before);
      const scale = (w) => (w ? SCALE[w.trim().toLowerCase()] || [...w.trim()].reduce((n, c) => n * (HAN_STEP[c] || HAN_SCALE[c] || 1), 1) : 1);
      const dotted = /\..*\./u.test(digits);
      // "p < .05": the zero is often left out. Behind a name the dot can be something else, so 5 is kept as well.
      const bare = /(?<![\p{Script=Latin}\d.])\.$/u.test(before) && !digits.includes("."), n = dotted ? digits : Number(bare ? "0." + digits : digits) * scale(suffix) * scale(han), values = [], list = FOLLOWED.exec(rest);
      let after = rest;
      for (let m = list, k = 0; m && k < 4; k++, m = FOLLOWED.exec(after)) after = after.slice(m[0].length);
      const soft = (re) => list && re.test(after);
      const isShare = new RegExp("^" + share, "u").exec(rest);
      if (isShare) values.push(["r", n / (/‰/u.test(isShare[0]) ? 1e3 : /成/u.test(isShare[0]) ? 10 : 100)]);
      else values.push(["n", n]);
      if (/^\s*points?\b/u.test(rest) || soft(/^\s*points?\b/u)) values.push(["r", n / 100]);
      if (soft(new RegExp("^" + share, "u"))) values.push(["r", n / 100]);
      if (!suffix && !han && list) {
        const next = new RegExp("^" + scales, "u").exec(after), by = next && scale(next[1]) * scale(next[2]);
        if (by > 1) values.push(["n", n * by]);
      }
      if (bare) values.push([values[0][0], Number(digits)]);
      // "Fig. 3B" is 图 3(b).
      if (suffix && label) values.push(["n", Number(digits)]);
      const times = /^\s*(?:倍|[- ]?fold\b|×(?!\s*(?:[\d\\]|\$\s*\d))|[xX](?![\p{L}\d]|\s*\d)|times\b)/u.exec(rest);
      if (times) {
        if (!/倍|×|x/iu.test(times[0])) values.push(["x", n]);
        else values.splice(0, values.length, ["x", n]);
        // 增加两倍 is a threefold rise.
        if (/(?:增加|增长|增長|提高|提升|高出|多)了?约?\s*$/u.test(before)) values.push(["x", n + 1]);
      } else if (/\bfactors?\s+of\s*(?:about\s*|~\s*)?$/iu.test(before)) values.push(["x", n]);
      if (/^\s*世[纪紀]/u.test(rest)) values.push(["d", (n - 1) * 100]);
      const neg = !dotted && /(?:^|[\s=<>≤≥≈~(,，:|{[$\p{Script=Han}])[-−﹣]\$?$/u.test(before) || /(?:负|負|零下|\b(?:minus|negative))\s*$/iu.test(before);
      return add(values, { raw: digits, suffix: suffix?.trim() || "", arabic: true, label, neg, down: /(?:[降减減低少跌负負]|\b(?:decreas|drop|declin|reduc|fall|fell|lower|loss|los[et])\w*)[^\d。.]{0,16}$/iu.test(text.slice(Math.max(0, at - 24), at)),
        unit: times || isShare ? null : unitAfter(rest) });
    });
    // Written in English words.
    let from = 0, rest = "";
    for (const run of wordRuns(text)) {
      const before = text.slice(Math.max(0, run.at - 14), run.at), after = text.slice(run.end);
      const only = run.n !== 1 || run.ordinal ? "" : /\b(?:only|just|exactly|a|single)\s+$/iu.test(before) || /^\s+single\b/iu.test(after);
      const share = /^\s*(?:percent|per cent)/iu.test(after);
      add([share ? ["r", run.n / 100] : ["n", run.n], ...(/^(?:[- ]?fold\b|\s+times\b)/iu.test(after) || /factors?\s+of\s*$/iu.test(before) ? [["x", run.n]] : [])],
        { words: run.text, ordinal: run.ordinal, only: !!only, unit: run.ordinal ? null : unitAfter(after) });
      rest += text.slice(from, run.at) + " ";
      from = run.end;
    }
    text = rest + text.slice(from);
    text.replace(/[〇零一二三四五六七八九两兩十百千][〇零一二三四五六七八九两兩十百千万萬亿億]*(?:点[〇零一二三四五六七八九]+)?/gu, (raw, at) => {
      const before = text[at - 1] || "", after = text.slice(at + raw.length);
      if (/^[百千]$/u.test(raw) && !/^倍/u.test(after)) return;
      const n = hanNumber(raw), times = /^倍/u.test(after);
      const strong = raw.length > 1 || /[第图圖表式节節章]/u.test(before) || /^(?:[维維]|倍|阶|階|月|年|日|[号號])/u.test(after);
      const values = times ? [["x", n], ...(/(?:增加|增长|增長|提高|提升|高出|多)了?$/u.test(text.slice(Math.max(0, at - 4), at)) ? [["x", n + 1]] : [])] : [["n", n]];
      if (/^世[纪紀]/u.test(after)) values.push(["d", (n - 1) * 100]);
      add(values, { han: true, loose: !strong, unit: unitAfter(after) });
    });
    return found;
  }
  /** Numbers a source text hints at with other words. They explain a number that is only in the translation. */
  function hintedNumbers(text) {
    const found = new Set();
    if (/\b(?:both|pairs?|couple|twice|doubl\w*|dual|either|halves|binary|bi\w+|second(?:ly|ary)?|latter|former|other|another|respectively|between|two\w*)\b/iu.test(text)) found.add(2);
    if (/\b(?:tripl\w*|triad|thrice|third\w*|three\w*|cubic|ternary)\b/iu.test(text)) found.add(3);
    if (/\b(?:quarter\w*|quadrup\w*|quadr\w*|four\w*)\b/iu.test(text)) found.add(4);
    if (/\b(?:hal(?:f|ves|ve[ds]?)|semi\w*)\b/iu.test(text)) { found.add(0.5); found.add(2); }
    if (/\bdozens?\b/iu.test(text)) found.add(12);
    if (/\bdecades?\b/iu.test(text)) found.add(10);
    if (/\bcentur(?:y|ies)\b/iu.test(text)) found.add(100);
    const months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
    for (const [w] of text.matchAll(/\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\b/gu)) found.add(months.indexOf(w.slice(0, 3).toLowerCase()) + 1);
    for (const [w] of text.matchAll(/\b(?:I{1,3}|IV|VI{0,3}|IX|X)\b/gu)) found.add({ I: 1, II: 2, III: 3, IV: 4, V: 5, VI: 6, VII: 7, VIII: 8, IX: 9, X: 10 }[w]);
    return found;
  }
  // A formula that states a value ("m = 10"), unlike one whose digits only tell variables apart ("x_1").
  const statesValue = (s) => /[=<>≤≥≈~∼±×]\s*[-−+]?\.?\d|\d\s*[=<>≤≥≈~∼±×]/u.test(s) || !/[\p{L}]/u.test(s);
  const equal = (a, b, slack = 0) => a === b || (typeof a === "number" && typeof b === "number" && Math.abs(a - b) <= Math.max(1e-9 * Math.abs(a), slack));

  /** How two numbers relate: "same", "near" (same digits, but another scale, sign, unit or kind) or "". */
  function relation(a, b) {
    let same = false;
    for (const [ka, va] of a.values) for (const [kb, vb] of b.values) {
      if (ka === "d" || kb === "d") same ||= ka === kb ? va === vb || ((va < 100 || vb < 100) && va % 100 === vb % 100) : va === vb;
      else if (ka === kb) same ||= equal(va, vb, ka === "r" && (a.han || b.han || a.words || b.words) ? 0.0051 : 0);
      // 0.75 of them is 75%; a rise of 200% is 两倍.
      // "Four times smaller" is 四分之一.
      else if (ka === "r" || kb === "r") same ||= equal(va, vb) || (ka !== "r" && (ka === "x" || !!a.words) && equal(1 / va, vb, 0.0051));
    }
    const units = a.unit && b.unit;
    if (same && units && a.unit[0] !== b.unit[0]) return "near";
    if (units && a.unit[0] === b.unit[0] && a.values[0][0] === "n" && b.values[0][0] === "n") {
      const x = a.values[0][1] * a.unit[1], y = b.values[0][1] * b.unit[1];
      if (equal(x, y, Math.abs(x) * 1e-6)) return "same";
      if (same) return a.unit[1] === b.unit[1] ? "same" : "near";
    }
    if (same) return !!a.neg !== !!b.neg && !a.label && !(a.neg ? b.down : a.down) ? "near" : "same";
    return a.raw && a.raw === b.raw && a.arabic && b.arabic ? "near" : "";
  }

  // What a number belongs to: a name that stays as it is, or one of these.
  const OWNERS = [[/\b(?:our|ours|proposed)\b/iu, /我们|所提|本文/u], [/\bbaselines?\b/iu, /基线|基準|基准/u], [/\btrain(?:ing)?\b/iu, /训练|訓練/u], [/\btest(?:ing)?\b/iu, /测试|測試/u],
    [/\bvalidation\b/iu, /验证|驗證/u], [/\bclassification\b/iu, /分类|分類/u], [/\bregres\S*\s?s?ion\b/iu, /回归|迴歸/u], [/\bprecision\b/iu, /精确率|精確率|查准率/u], [/\brecall\b/iu, /召回率|查全率/u],
    [/\baccuracy\b/iu, /准确率|準確率|正确率/u], [/\b(?:lowest|weakest|worst|min(?:imum)?)\b/iu, /最低|最小|最弱|最差/u], [/\b(?:highest|strongest|best|max(?:imum)?)\b/iu, /最高|最大|最强|最強|最佳|最好/u],
    [/\bcontrol\b/iu, /对照|對照/u], [/\btreat(?:ment|ed)\b/iu, /治疗组|處理組|处理组|治療組/u], [/\b(?<!fe)males?\b|\bmen\b/iu, /男/u], [/\bfemales?\b|\bwomen\b/iu, /女/u]];
  /** "A reaches 90% and B 80%" translated as A 80%, B 90%: the first owner, or "". Only clauses with one number count.
   *  Also a change "from 80 to 60" that became one from 60 to 80. */
  function swapped(source, given) {
    [source, given] = [source, given].map((s) => s.replace(/(?<=\d)[,，](?=\d{3}(?!\d))/gu, ""));
    const N = "([-−]?\\d+(?:\\.\\d+)?)[^\\d。.;；,，]{0,12}";
    const changes = [...source.matchAll(new RegExp("\\bfrom\\s+" + N + "\\bto\\s+" + N, "giu"))];
    for (const [, x, y] of given.matchAll(new RegExp("[从從由]\\s*" + N + "[到至为為]\\s*" + N, "gu")))
      if (x !== y && changes.some((c) => c[1] === y && c[2] === x) && !changes.some((c) => c[1] === x && c[2] === y)) return y;
    const name = /(?<![\p{L}\d])(?=[\w.-]*[A-Z])[A-Za-z][\w-]*\w(?![\p{Script=Latin}\d])/gu;
    const names = new Set((given.match(name) || []).filter((n) => source.includes(n)));
    const read = (text, side) => {
      const owned = new Map();
      for (const part of text.replace(/[(（]([^()（）]*)[)）]/gu, (raw, inner) => (/\d/u.test(inner) ? " " + inner + " " : " ")).split(/[;；。,，、]|\.\s|\b(?:and|while|whereas|but|versus|vs|than|compared)\b|[而与和但比及]/u)) {
        const owners = [...new Set(part.match(name) || [])].filter((n) => names.has(n)), rest = part.replace(name, (n) => (names.has(n) ? " " : n));
        OWNERS.forEach((o, i) => { if (o[side].test(rest)) owners.push(i); });
        const figures = rest.match(/(?<![\w.$^{_])\d+(?:\.\d+)?(?:\s*[%％])?(?![\w}])/gu) || [];
        if (figures.length !== 1) continue;
        const n = figures[0].normalize("NFKC").replace(/\s/gu, "");
        for (const owner of owners) owned.set(owner, owned.has(owner) && owned.get(owner) !== n ? null : n);
      }
      return owned;
    };
    const a = read(source, 0), b = read(given, 1);
    for (const [one, x] of a) for (const [two, y] of a)
      if (x && y && x !== y && b.get(one) === y && b.get(two) === x) return typeof one === "string" ? one + " " + x : x;
    return "";
  }

  /**
   * Compares the numbers and formulas of a passage with a translation.
   * changed: a number that became another one. doubt: one that seems to, but the source gives it in words or without
   * its unit. missing: one left out. extra: one the source does not have (stray: in digits). lost: a formula left out or altered.
   * sparse: most numbers are gone, as in a summary.
   */
  function compareValues(unit, text) {
    const tokens = unit.tokens || [], byId = new Map(tokens.map((t) => [t.id, t])), explained = new Set(), modelText = unit.modelText || unit.source || "";
    const shown = (t) => String(t.display ?? t.source ?? "");
    const figures = (t) => { for (const n of String(t.display ?? t.source ?? "").match(/\d+(?:\.\d+)*/gu) || []) explained.add(Number(n));
      for (const q of readNumbers(shown(t))) for (const [, v] of q.values) explained.add(v);
      return " ";
    };
    // What stands in both as a placeholder is the same in both. A number is still read, for what is written next to it.
    const fixed = (t) => !/^(?:number|scaled_count|date|relation)$/u.test(t.kind), apart = (s) => s.replace(/⟧(?=⟦)/gu, "⟧ ");
    const given = apart(text).replace(pattern, (id) => { const t = byId.get(id); return !t ? " " : fixed(t) && modelText.includes(id) ? figures(t) : shown(t); });
    const source = apart(modelText).replace(pattern, (id) => {
      const t = byId.get(id);
      return !t ? " " : fixed(t) && (text.includes(id) || (t.kind === "math" && !statesValue(String(t.display)))) ? figures(t) : shown(t);
    });
    const have = readNumbers(given), portions = have.filter((h) => h.values[0][0] === "r").map((h) => h.values[0][1]);
    // "2 in 3 respondents" is 三分之二, or 每三名中有两名. It is a share if the translation says so.
    const wanted = readNumbers(source.replace(/(?<![\d.])(\d{1,4})\s+(?:in|out\s+of)\s+(\d{1,4})(?![\d.]*\d)/giu, (raw, a, b) =>
      (portions.some((n) => Math.abs(n - a / b) < 0.0051) ? a + "/" + b : raw))), hinted = hintedNumbers(source);
    const same = (a, b) => relation(a, b) === "same", name = (n) => n.words || n.raw || plain(n.values[0][1]);
    const known = (h) => wanted.some((w) => same(w, h)) || h.values.some(([, v]) => hinted.has(v) || explained.has(v));
    const extra = have.filter((h) => !known(h) && !h.vague && !(h.han && h.values[0][0] !== "r" && Number(h.values[0][1]) < (h.loose ? 3 : 2)));
    let changed = "", doubt = "", missing = "", gone = 0;
    const count = (list, m) => list.filter((h) => same(m, h)).length;
    for (const n of wanted) {
      const hits = have.filter((h) => same(n, h));
      if (n.words) {
        if (n.vague && !hits.length && !/半/u.test(given) && extra.some((h) => h.values[0][0] === "r")) doubt ||= name(n);
        if (hits.length || n.vague || n.ordinal && n.values[0][1] < 3) continue;
        const value = n.values[0][1];
        // 只有两名 for "only one": small numbers in Chinese are part of so many words that only this is compared.
        if (value === 1 && n.values[0][0] === "n") {
          if (n.only && !/[一单單唯独獨首某1]/u.test(given) && have.some((h) => h.values[0][1] >= 2 && h.han && !hinted.has(h.values[0][1]))) doubt ||= name(n);
        } else if (value === 2 ? extra.length && !/[两兩二双雙对對]/u.test(given) : extra.some((h) => !n.share || h.values[0][0] === "r")) doubt ||= name(n);
        continue;
      }
      if (hits.some((h) => h.arabic)) {
        // One mention too few here and one too many there: a number took the place of another.
        if (count(have, n) < count(wanted, n) && wanted.some((m) => !same(m, n) && m.arabic && count(have.filter((h) => h.arabic), m) > count(wanted, m))) changed ||= name(n);
        continue;
      }
      if (hits.some((h) => !n.label || !h.loose)) continue;
      const near = have.find((h) => relation(n, h) === "near" && !wanted.some((w) => same(w, h)));
      if (near) {
        const kinds = [n, near].map((q) => q.values[0][0]);
        // A percent sign that is only left out may stand in the text around it.
        if (kinds[0] === "r" && kinds[1] === "n") doubt ||= name(n) + "%";
        else changed ||= name(n) + n.suffix;
      } else { missing ||= name(n); gone++; }
    }
    doubt ||= swapped(source, given);
    // Something else stands where a number is gone.
    if (!changed && missing && extra.length) changed = missing;
    // A formula that is gone, or written out with something else in it.
    const symbols = (s) => s.replace(/\\([a-z]+)/giu, (_, word) => greek[word.toLowerCase()] || " ").normalize("NFKC").match(/[\p{Script=Latin}\p{Script=Greek}]+/gu) || [];
    const written = new Set(symbols(given)), all = formulaKey(modelText.replace(pattern, (id) => (byId.has(id) ? shown(byId.get(id)) : " ")));
    const lost = tokens.find((t) => /^(?:math|tex)$/u.test(t.kind) && !text.includes(t.id) && !symbols(shown(t)).every((run) => written.has(run)))?.display ||
      (given.match(texPattern) || []).find((span) => !/\p{Script=Han}/u.test(span) && !all.includes(formulaKey(span)));
    return { changed, doubt, missing, sparse: gone > 1 && gone * 2 > wanted.filter((n) => !n.words).length, extra: extra.length ? extra[0].raw || plain(extra[0].values[0][1]) : "", stray: extra.find((h) => h.arabic)?.raw || "",
      lost: lost ? String(lost).replace(/^\$+\s*|\s*\$+$/gu, "") : "" };
  }
  /** Is every number and formula of the passage in this translation, as a placeholder or written out? */
  function keepsValues(unit, text) {
    return !Object.values(compareValues(unit, text)).some(Boolean);
  }
  /** An answer as it can be shown although its placeholders are not in order: known ones once, outside other formulas. */
  function presentable(unit, text) {
    const tokens = unit.tokens || [], seen = new Set();
    const label = (id) => { const t = tokens.find((x) => x.id === id); return t ? String(t.display ?? t.source).replace(/^\s*\$+\s*|\s*\$+\s*$/gu, "") : ""; };
    return String(text || "").replace(markup, (part) => part.replace(pattern, label))
      .replace(pattern, (id) => seen.has(id) || !tokens.some((t) => t.id === id) ? label(id) : (seen.add(id), id)).trim();
  }

  /** The first words of a passage, to name it in a message. */
  function excerpt(unit) {
    const text = String(unit.modelText || unit.source || "").replace(pattern, (id) => (unit.tokens || []).find((t) => t.id === id)?.source || "")
      .replace(/\*+/gu, "").replace(/\s+/gu, " ").trim();
    return text.length > 42 ? text.slice(0, 40).trimEnd() + "…" : text;
  }
  /** Why an answer was refused or has to be checked. `review`: "code" or "code:detail", as saved. */
  function reasonText(review) {
    const [, code, detail] = /^([a-z_]+)(?::(.*))?$/su.exec(String(review || "")) || [], tr = DeepRead.bilingual;
    const named = detail ? `（${detail}）` : "", short = detail ? ` (${detail})` : "";
    return {
      missing: tr("模型没有返回这一段的译文", "the model returned no translation of it"),
      source_echo: tr("模型把英文原样还了回来", "the model returned the source text"),
      number_doubt: tr(`译文里的数字可能与原文不一致${named}`, `a number may differ from the source${short}`),
      protected_value: tr("译文里的数字有重复，或单位不对", "a number is repeated or has another unit"),
      numbers: tr(`译文里的数字与原文对不上${named}`, `a number differs from the source${short}`),
      extra_number: tr(`译文里多出原文没有的数字${named}`, `a number is not in the source${short}`),
      number_lost: tr(`译文漏了数字${named}`, `a number is missing${short}`),
      formula: tr(`译文漏了公式${named}`, `a formula is missing${short}`),
      coverage: tr("译文偏短，可能漏译", "the translation is short and may leave something out"),
      reversed_range: tr("译文把变化的起点和终点写反了", "the start and end of a change were swapped"),
      changed: tr("重新解析后这里的原文有变化，仍是你改过的译文", "the source reads differently since the PDF was parsed again; this is still your corrected text"),
      older: tr("新的回答没有通过检查，这里仍是旧译文", "the new answer did not pass the checks; this is still the older translation"),
      partly_echo: tr("译文里还夹着成句的英文", "whole phrases are still in English")
    }[code] || tr("译文没有通过自动检查", "the translation did not pass the checks");
  }

  function fromLegacy(unit, translation) {
    if (!translation) return "";
    if (translation.match(pattern)?.length) return "";
    if (valid(unit, translation)) return translation;
    for (const s of unit.tokens || []) {
      if (s.kind === "math") return ""; // Old flattened math does not encode exponent ownership.
      const occupied = [...translation.matchAll(pattern)];
      let at = translation.indexOf(s.display);
      while (at >= 0) {
        const end = at + s.display.length;
        const insideToken = occupied.some((m) => at < m.index + m[0].length && end > m.index);
        const partialNumber =
          s.kind === "number" &&
          (/[+\d−-]/u.test(translation[at - 1] || "") ||
            /^(?:\d|[.%‰％]\d|[%‰％]|[eE][+−-]?\d)/u.test(translation.slice(end)));
        if (!insideToken && !partialNumber) break;
        at = translation.indexOf(s.display, at + 1);
      }
      if (at < 0) return "";
      translation = translation.slice(0, at) + s.id + translation.slice(at + s.display.length);
    }
    return valid(unit, translation) ? translation : "";
  }
  function geometryText(text) {
    return String(text || "")
      .replace(/\\([a-zA-Z]+)/g, (raw, name) => greek[name.toLowerCase()] || raw)
      .normalize("NFKD")
      .toLowerCase()
      .replace(/ı/g, "i")
      .replace(/c?\s*©/g, "c")
      .replace(/[ˆˇ˘˙˚˜]/gu, "")
      .replace(/[^\p{L}\p{N}]/gu, "");
  }
  DeepRead.ParallelInline = { untranslatable, writtenOut, keepsValues, compareValues, presentable, excerpt, reasonText, describe, valid, issue, lostEmphasis, heal, fromLegacy, alignOCR, geometryText, numbers };
})();
