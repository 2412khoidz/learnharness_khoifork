/** Compilation-only compatibility for the engine's fixed standalone format.
 * Keep line breaks intact so TeX's input line numbers still identify the saved
 * source. This scans literal preamble commands, not expanded TeX/macros. */
export function prepareTexSource(source: string): string {
  const removals: { start: number; end: number }[] = [];
  let depth = 0, brackets = 0;
  let documentStart: number | undefined;
  for (let i = 0; i < source.length;) {
    const char = source[i];
    if (char === "%") { i = commentEnd(source, i); continue; }
    if (char === "{") { depth++; i++; continue; }
    if (char === "}") { depth--; i++; continue; }
    if (depth === 0 && char === "[") { brackets++; i++; continue; }
    if (depth === 0 && char === "]") { brackets--; i++; continue; }
    if (char !== "\\") { i++; continue; }
    const start = i;
    const command = /^\\([a-zA-Z@]+|[^\r\n])/u.exec(source.slice(i));
    if (!command) { i++; continue; }
    i += command[0].length;
    if (depth !== 0 || brackets !== 0) continue;
    const name = command[1];
    if (["newcommand", "renewcommand", "providecommand", "DeclareRobustCommand"].includes(name!)) {
      // An unbraced command name is an argument, not a declaration to heal.
      const at = whitespace(source, source[i] === "*" ? i + 1 : i);
      const argument = /^\\[a-zA-Z@]+/.exec(source.slice(at));
      if (argument) i = at + argument[0].length;
      continue;
    }
    // These primitives can change tokenization or consume an unbraced command
    // as data. Do not guess at their expansion or rewrite what follows them.
    if (["catcode", "def", "gdef", "edef", "xdef", "let", "futurelet", "csname", "string", "verb", "begingroup", "bgroup"].includes(name!)) break;
    if (name === "begin") {
      const argument = group(source, whitespace(source, i), "{", "}");
      if (argument && argument.value === "document") { documentStart = start; break; }
      // Do not inspect literal/verbatim content or other environments.
      break;
    }
    if (name !== "documentclass" && name !== "documentstyle") continue;
    let at = whitespace(source, i);
    if (source[at] === "[") {
      const options = group(source, at, "[", "]");
      if (!options) break;
      at = whitespace(source, options.end);
    }
    const argument = group(source, at, "{", "}");
    if (!argument) break;
    let end = argument.end;
    const releaseAt = whitespace(source, end);
    if (source[releaseAt] === "[") {
      const release = group(source, releaseAt, "[", "]");
      if (!release) break;
      end = release.end;
    }
    removals.push({ start, end }); i = end;
  }
  // Work backwards: original offsets remain valid. No change to the caller's
  // source, cache key, transcript, or raw-source fallback.
  let prepared = source;
  if (documentStart !== undefined) {
    // Load AFTER authored package declarations, so e.g. amsmath[fleqn] or
    // mathtools keeps its options. Requiring an already loaded package with no
    // options is harmless. No extra newline means no diagnostic line drift.
    prepared = prepared.slice(0, documentStart) + "\\usepackage{amsmath}" + prepared.slice(documentStart);
  }
  for (const { start, end } of removals.reverse()) {
    prepared = prepared.slice(0, start) + source.slice(start, end).replace(/[^\r\n]/g, " ") + prepared.slice(end);
  }
  return sanitizeTexUnicode(prepared);
}

const VIETNAMESE_SPECIFIC_RE = /[đĐăĂơƠưƯ\u1EA0-\u1EF9]/;

const UNICODE_PUNCTUATION: Record<string, string> = {
  "\u00A0": " ", "\u2000": " ", "\u2001": " ", "\u2002": " ", "\u2003": " ",
  "\u2004": " ", "\u2005": " ", "\u2006": " ", "\u2007": " ", "\u2008": " ",
  "\u2009": " ", "\u200A": " ", "\u202F": " ", "\u205F": " ", "\u3000": " ",
  "\u200B": "", "\uFEFF": "",
  "\u2013": "--", "\u2014": "---",
  "\u201C": "``", "\u201D": "''", "\u2018": "`", "\u2019": "'", "\u2026": "...",
};

const UNICODE_MATH_SYMBOLS: Record<string, string> = {
  "\u2212": "-",
  "\u00D7": String.raw`\times`, "\u00F7": String.raw`\div`, "\u00B1": String.raw`\pm`, "\u2213": String.raw`\mp`,
  "\u00B7": String.raw`\cdot`, "\u22C5": String.raw`\cdot`,
  "\u2264": String.raw`\le`, "\u2265": String.raw`\ge`, "\u2260": String.raw`\ne`,
  "\u2248": String.raw`\approx`, "\u2261": String.raw`\equiv`, "\u223C": String.raw`\sim`, "\u221D": String.raw`\propto`,
  "\u221E": String.raw`\infty`,
  "\u2208": String.raw`\in`, "\u2209": String.raw`\notin`,
  "\u2282": String.raw`\subset`, "\u2286": String.raw`\subseteq`, "\u2283": String.raw`\supset`, "\u2287": String.raw`\supseteq`,
  "\u222A": String.raw`\cup`, "\u2229": String.raw`\cap`, "\u2205": String.raw`\emptyset`,
  "\u2192": String.raw`\to`, "\u2190": String.raw`\leftarrow`, "\u2194": String.raw`\leftrightarrow`,
  "\u21D2": String.raw`\Rightarrow`, "\u21D0": String.raw`\Leftarrow`, "\u21D4": String.raw`\Leftrightarrow`,
  "\u21A6": String.raw`\mapsto`,
  "\u2200": String.raw`\forall`, "\u2203": String.raw`\exists`, "\u00AC": String.raw`\neg`,
  "\u2227": String.raw`\land`, "\u2228": String.raw`\lor`,
  "\u2202": String.raw`\partial`, "\u2207": String.raw`\nabla`,
  "\u2211": String.raw`\sum`, "\u220F": String.raw`\prod`, "\u222B": String.raw`\int`,
  "\u00B0": String.raw`^\circ`, "\u2032": "'",
  "\u03B1": String.raw`\alpha`, "\u03B2": String.raw`\beta`, "\u03B3": String.raw`\gamma`, "\u03B4": String.raw`\delta`,
  "\u03B5": String.raw`\varepsilon`, "\u03B6": String.raw`\zeta`, "\u03B7": String.raw`\eta`, "\u03B8": String.raw`\theta`,
  "\u03B9": String.raw`\iota`, "\u03BA": String.raw`\kappa`, "\u03BB": String.raw`\lambda`, "\u03BC": String.raw`\mu`,
  "\u03BD": String.raw`\nu`, "\u03BE": String.raw`\xi`, "\u03C0": String.raw`\pi`, "\u03C1": String.raw`\rho`,
  "\u03C3": String.raw`\sigma`, "\u03C4": String.raw`\tau`, "\u03C5": String.raw`\upsilon`, "\u03C6": String.raw`\varphi`,
  "\u03C7": String.raw`\chi`, "\u03C8": String.raw`\psi`, "\u03C9": String.raw`\omega`,
  "\u0393": String.raw`\Gamma`, "\u0394": String.raw`\Delta`, "\u0398": String.raw`\Theta`, "\u039B": String.raw`\Lambda`,
  "\u039E": String.raw`\Xi`, "\u03A0": String.raw`\Pi`, "\u03A3": String.raw`\Sigma`, "\u03A6": String.raw`\Phi`,
  "\u03A8": String.raw`\Psi`, "\u03A9": String.raw`\Omega`,
  "\u2070": "^0", "\u00B9": "^1", "\u00B2": "^2", "\u00B3": "^3", "\u2074": "^4",
  "\u2075": "^5", "\u2076": "^6", "\u2077": "^7", "\u2078": "^8", "\u2079": "^9",
  "\u207A": "^+", "\u207B": "^-",
  "\u2080": "_0", "\u2081": "_1", "\u2082": "_2", "\u2083": "_3", "\u2084": "_4",
  "\u2085": "_5", "\u2086": "_6", "\u2087": "_7", "\u2088": "_8", "\u2089": "_9",
  "\u208A": "_+", "\u208B": "_-",
};

const SPECIAL_LATIN_MAP: Record<string, string> = {
  "\u0111": "d", "\u0110": "D", "\u0142": "l", "\u0141": "L", "\u00F8": "o", "\u00D8": "O", "\u00DF": "ss",
};

function hasVietnameseOutsideComments(source: string): boolean {
  for (let i = 0; i < source.length;) {
    const ch = source[i]!;
    if (ch === "%" && !isEscaped(source, i)) { i = commentEnd(source, i); continue; }
    if (VIETNAMESE_SPECIFIC_RE.test(ch)) return true;
    i++;
  }
  return false;
}

function isEscaped(source: string, index: number): boolean {
  let slashes = 0;
  for (let j = index - 1; j >= 0 && source[j] === "\\"; j--) slashes++;
  return slashes % 2 === 1;
}

function sanitizeTexUnicode(source: string): string {
  if (!/[^\x00-\x7F]/.test(source)) return source;
  const foldLatinAccents = hasVietnameseOutsideComments(source);
  let out = "";
  for (let i = 0; i < source.length;) {
    const ch = source[i]!;
    if (ch === "%" && !isEscaped(source, i)) {
      const end = commentEnd(source, i);
      out += source.slice(i, end);
      i = end;
      continue;
    }
    const code = source.codePointAt(i)!;
    const step = code > 0xFFFF ? 2 : 1;
    const glyph = source.slice(i, i + step);
    i += step;
    if (code <= 0x7F) { out += glyph; continue; }
    if (Object.hasOwn(UNICODE_PUNCTUATION, glyph)) { out += UNICODE_PUNCTUATION[glyph]; continue; }
    if (Object.hasOwn(UNICODE_MATH_SYMBOLS, glyph)) { out += `\\ensuremath{${UNICODE_MATH_SYMBOLS[glyph]}}`; continue; }
    if (Object.hasOwn(SPECIAL_LATIN_MAP, glyph)) { out += SPECIAL_LATIN_MAP[glyph]; continue; }
    if (foldLatinAccents || code > 0xFF) {
      const stripped = glyph.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
      if (!/[^\x00-\x7F]/.test(stripped)) { out += stripped; continue; }
      out += "?";
      continue;
    }
    out += glyph;
  }
  return out;
}

function commentEnd(source: string, at: number): number {
  while (at < source.length && source[at] !== "\n" && source[at] !== "\r") at++;
  return at;
}
function whitespace(source: string, at: number): number {
  while (at < source.length) {
    if (/\s/.test(source[at]!)) at++;
    else if (source[at] === "%") at = commentEnd(source, at);
    else break;
  }
  return at;
}
function group(source: string, start: number, open: string, close: string): { value: string; end: number } | undefined {
  if (source[start] !== open) return;
  let depth = 1, braces = 0, value = "";
  for (let i = start + 1; i < source.length; i++) {
    const char = source[i]!;
    if (char === "%") { i = commentEnd(source, i) - 1; continue; }
    if (char === "\\") { value += char + (source[++i] ?? ""); continue; }
    // Braced option values may contain a literal closing square bracket.
    if (open === "[") {
      if (char === "{") braces++;
      if (char === "}") braces--;
    }
    if (braces === 0 && char === open) depth++;
    if (braces === 0 && char === close && --depth === 0) return { value, end: i + 1 };
    value += char;
  }
}
