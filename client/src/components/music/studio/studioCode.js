/**
 * Reads music code for the studio editor: syntax tokens per line, and the
 * named sections (tracks, parts, synth definitions) with one color each.
 *
 * Dependency-free and language-tolerant on purpose: one lexer covers the
 * JavaScript song languages and SuperCollider well enough to color comments,
 * strings, numbers, keywords and calls. A section is a top-level declaration
 * (`const bass = …`, `~bass = …`, `SynthDef(\bass, …`, a `name:` pattern
 * label); it runs to the line before the next one. The section's color is
 * the color of the lane with the same name, so code and lanes read as one.
 */

const KEYWORDS = new Set([
  'const', 'let', 'var', 'function', 'return', 'export', 'default', 'import', 'from', 'new',
  'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'break', 'continue', 'await', 'async',
  'true', 'false', 'null', 'undefined', 'this', 'arg', 'nil', 'inf',
]);

const IDENT_START = /[A-Za-z_$~\\]/;
const IDENT_PART = /[\w$]/;
const NUMBER = /^(?:0x[\da-f]+|\d+(?:\.\d+)?(?:e[+-]?\d+)?|\.\d+)/i;

/**
 * One hue per section, shared with its lane. The step is coprime with 360 so
 * neighbors stay distinct. The mid-tone suits stripes, dots and waveforms on
 * every theme; text in it is too faint, so text uses `studioTextColor`.
 */
export function studioColor(index) {
  const hue = (Math.max(0, index) * 47 + 265) % 360;
  return `hsl(${hue} 68% 56%)`;
}

/** A lane's color for its name and notes in the code: mostly the theme's text color, so it reads on every theme (4.5:1). */
export const studioTextColor = (color) => `color-mix(in srgb, ${color} 25%, rgb(var(--port-text)))`;

/**
 * Split `code` into lines of tokens: `[{ type, text }]` per line, where type
 * is one of comment, string, number, keyword, call, method, name, text. Also returns
 * `codeStart[line]`: whether the line begins outside a block comment or
 * multi-line string, which is what makes a column-0 declaration trustworthy.
 */
export function tokenizeStudioCode(code) {
  const source = String(code ?? '');
  const lines = [[]];
  const codeStart = [true];
  let i = 0;

  const push = (type, text) => {
    const parts = text.split('\n');
    parts.forEach((part, index) => {
      if (index > 0) {
        lines.push([]);
        codeStart.push(type === 'text');
      }
      if (!part) return;
      const line = lines[lines.length - 1];
      const last = line[line.length - 1];
      if (last && last.type === type && type === 'text') last.text += part;
      else line.push({ type, text: part });
    });
  };

  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === '/' && next === '/') {
      let end = source.indexOf('\n', i);
      if (end === -1) end = source.length;
      push('comment', source.slice(i, end));
      i = end;
    } else if (ch === '/' && next === '*') {
      let end = source.indexOf('*/', i + 2);
      end = end === -1 ? source.length : end + 2;
      push('comment', source.slice(i, end));
      i = end;
    } else if (ch === '"' || ch === "'" || ch === '`') {
      let end = i + 1;
      while (end < source.length && source[end] !== ch) {
        if (source[end] === '\\') end += 1;
        else if (source[end] === '\n' && ch !== '`') break;
        end += 1;
      }
      end = Math.min(source.length, end + (source[end] === ch ? 1 : 0));
      push('string', source.slice(i, end));
      i = end;
    } else if (/\d/.test(ch) || (ch === '.' && /\d/.test(next || ''))) {
      const match = NUMBER.exec(source.slice(i, i + 32));
      const text = match ? match[0] : ch;
      push('number', text);
      i += text.length;
    } else if (IDENT_START.test(ch)) {
      let end = i + 1;
      while (end < source.length && IDENT_PART.test(source[end])) end += 1;
      const word = source.slice(i, end);
      if (word.length === 1 && (ch === '~' || ch === '\\')) {
        push('text', word);
      } else if (KEYWORDS.has(word)) {
        push('keyword', word);
      } else {
        let after = end;
        while (source[after] === ' ') after += 1;
        // A property or method (`.gain`) is never a section's name, whatever it is called.
        if (source[i - 1] === '.') push('method', word);
        else push(source[after] === '(' ? 'call' : 'name', word);
      }
      i = end;
    } else {
      push('text', ch);
      i += 1;
    }
  }
  return { lines, codeStart };
}

const SECTION_PATTERNS = [
  /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/,
  /^~([A-Za-z_]\w*)\s*=/,
  /^\(?\s*(?:SynthDef|Pdef|Ndef)\s*\(\s*\\([A-Za-z_]\w*)/,
  /^([A-Za-z_$][\w$]*)\s*:(?!:)/,
];
const SECTION_END = /^(?:export\s+default\b|return\b|\)\s*;?\s*$)/;

/**
 * Find the named sections of `code`, in source order:
 * `[{ name, startLine, endLine, lane, color }]` with 0-based inclusive lines.
 * `laneNames`, when given, keeps only the sections that are lanes and gives
 * each its lane's color, so a compiled song and its code agree. Without it
 * every section gets a color in source order and `lane` is -1.
 */
export function findStudioSections(code, laneNames = null) {
  const source = String(code ?? '');
  const rawLines = source.split('\n');
  const { codeStart } = tokenizeStudioCode(source);
  const sections = [];
  let open = null;

  const close = (line) => {
    if (!open) return;
    let end = line - 1;
    while (end > open.startLine && !rawLines[end].trim()) end -= 1;
    open.endLine = end;
    open = null;
  };

  rawLines.forEach((text, line) => {
    if (!codeStart[line]) return;
    let name = '';
    for (const pattern of SECTION_PATTERNS) {
      const match = pattern.exec(text);
      if (match) {
        name = match[1];
        break;
      }
    }
    if (name) {
      close(line);
      open = { name, startLine: line, endLine: line };
      sections.push(open);
    } else if (SECTION_END.test(text)) {
      close(line);
    }
  });
  close(rawLines.length);

  const lanes = Array.isArray(laneNames) ? laneNames : [];
  // With a compiled song the lanes are the truth: only its tracks are colored, so a helper
  // declared beside them never borrows a color that reads as one more lane.
  if (lanes.length) {
    return sections
      .map((section) => ({ ...section, lane: lanes.indexOf(section.name) }))
      .filter((section) => section.lane !== -1)
      .map((section) => ({ ...section, color: studioColor(section.lane) }));
  }
  return sections.map((section, index) => ({ ...section, lane: -1, color: studioColor(index) }));
}

/** Map of section name to color, first declaration wins. */
export function studioSectionColors(sections) {
  const colors = new Map();
  for (const section of sections) {
    if (!colors.has(section.name)) colors.set(section.name, section.color);
  }
  return colors;
}

/** Per-line section lookup: `lineSections[line]` is the section covering it, or null. */
export function studioLineSections(sections, lineCount) {
  const out = Array(lineCount).fill(null);
  for (const section of sections) {
    for (let line = section.startLine; line <= section.endLine && line < lineCount; line += 1) {
      out[line] = section;
    }
  }
  return out;
}
