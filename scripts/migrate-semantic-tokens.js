#!/usr/bin/env node
/**
 * Idempotent codemod migrating raw neutral Tailwind palette utilities and
 * `text-white` to semantic `port-*` tokens in `client/src/styles/tokens.css`.
 *
 * Covers `gray`, `slate`, `zinc`, `neutral`, and `stone` utilities.
 *
 * Safety rules:
 *   - Automatically rewrites only positively identified class literals
 *     (`className` / `*ClassName` / `class` JSX attributes, class helper calls,
 *     and explicit `*Class` / `*Classes` / `*ClassName` / `cls` bindings).
 *     Neutral tokens in uncertain strings (prompts, serialized data, prose) are
 *     left unchanged and flagged in `manualReview`.
 *   - Preserves fixed-light ink (`text-white` and light neutral grays 50–500,
 *     including `hover:`/`focus:`/`group-hover:` variants) inside fixed-dark
 *     overlays (`.always-dark`, `.bg-black`, `bg-black/*`), including multiline
 *     opening tags and nested overlays, while honoring `.port-themed-surface`
 *     opt-outs.
 *   - Preserves `text-white` on solid accent/status fills.
 *   - Flags neutral utilities carrying opacity modifiers (`/NN`) for manual
 *     review instead of guessing compositing alpha.
 *   - Leaves comments and semantic status hue utilities untouched.
 *
 * Usage:
 *   node scripts/migrate-semantic-tokens.js [--dry-run | --write] [--json] <paths...>
 */

import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const NEUTRAL_FAMILIES = 'gray|slate|zinc|neutral|stone';
const VARIANT_PREFIX = '(?:(?:hover|focus|active|group-hover|focus-within|focus-visible|disabled|placeholder):)*';

const FIXED_DARK_RE = /\b(?:always-dark|bg-black(?:\/\d+)?)\b/;
const THEMED_SURFACE_RE = /\bport-themed-surface\b/;
const SOLID_FILL_RE = /\b(?:bg-port-(?:accent|accent-2|success|warning|error)(?:\/(?:[4-9]\d|100))?|bg-(?:blue|indigo|cyan|sky|purple|violet|fuchsia|pink|green|emerald|lime|teal|yellow|amber|orange|red|rose)-[4-9]00)\b/;

const FIXED_LIGHT_TEXT_RE = new RegExp(
  `^(?:(?:hover|focus|active|group-hover|focus-within|focus-visible):)*(?:text-white|text-(?:gray|slate|zinc|neutral)-(?:50|100|200|300|400|500))(?:\\/\\d+)?$`,
);

const NEUTRAL_TOKEN_RE = new RegExp(
  `(?<![\\w:-])(${VARIANT_PREFIX})((?:text|bg|border|placeholder)-(?:${NEUTRAL_FAMILIES})-\\d+(?:\\/\\d+)?|text-white(?:\\/\\d+)?)(?![\\w/-])`,
  'g',
);

const CLASS_HELPER_NAMES = new Set(['clsx', 'cn', 'classNames', 'classnames', 'twMerge', 'cva']);
const CLASS_IDENT_RE = /^(?:cls|className|classNames|classes|[a-zA-Z_$][\w$]*(?:Class|Classes|ClassName|ClassNames|ClassMap)|[A-Z0-9_]+_(?:CLASS|CLASSES|CLASS_NAME|CLASS_NAMES|CLASS_MAP))$/;
const VOID_HTML_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr',
]);

const TEXT_PRIMARY_SHADES = new Set(['50', '100', '200', '300', '800', '900']);
const TEXT_MUTED_SHADES = new Set(['400', '500']);
const TEXT_SUBTLE_SHADES = new Set(['600', '700']);
const BG_PAGE_SHADES = new Set(['900', '950']);
const BG_CARD_SHADES = new Set(['800']);
const BG_CONTROL_SHADES = new Set(['500', '600', '700']);
const BORDER_SHADES = new Set(['300', '400', '500', '600', '700', '800']);

export function isFixedLightInkToken(token) {
  return FIXED_LIGHT_TEXT_RE.test(token);
}

export function isOffsetInRanges(offset, ranges) {
  for (const range of ranges) {
    if (offset >= range.start && offset < range.end) return true;
  }
  return false;
}

function mapNeutralCore(core) {
  if (core === 'text-white') return 'text-port-text';

  const placeholderMatch = core.match(new RegExp(`^placeholder-(?:${NEUTRAL_FAMILIES})-(\\d+)$`));
  if (placeholderMatch) {
    const shade = placeholderMatch[1];
    if (TEXT_SUBTLE_SHADES.has(shade)) return 'placeholder:text-port-text-subtle';
    if (TEXT_MUTED_SHADES.has(shade)) return 'placeholder:text-port-text-muted';
    return null;
  }

  const match = core.match(new RegExp(`^(text|bg|border)-(?:${NEUTRAL_FAMILIES})-(\\d+)$`));
  if (!match) return null;
  const [, kind, shade] = match;

  if (kind === 'text') {
    if (TEXT_PRIMARY_SHADES.has(shade)) return 'text-port-text';
    if (TEXT_MUTED_SHADES.has(shade)) return 'text-port-text-muted';
    if (TEXT_SUBTLE_SHADES.has(shade)) return 'text-port-text-subtle';
    return null;
  }
  if (kind === 'bg') {
    if (BG_PAGE_SHADES.has(shade)) return 'bg-port-bg';
    if (BG_CARD_SHADES.has(shade)) return 'bg-port-card';
    if (BG_CONTROL_SHADES.has(shade)) return 'bg-port-border';
    return null;
  }
  if (kind === 'border') {
    if (BORDER_SHADES.has(shade)) return 'border-port-border';
    return null;
  }
  return null;
}

function skipComment(source, i) {
  if (source[i] === '/' && source[i + 1] === '/') {
    const nl = source.indexOf('\n', i + 2);
    return nl === -1 ? source.length : nl + 1;
  }
  if (source[i] === '/' && source[i + 1] === '*') {
    const close = source.indexOf('*/', i + 2);
    return close === -1 ? source.length : close + 2;
  }
  return i;
}

function skipQuoted(source, i) {
  const quote = source[i];
  i += 1;
  while (i < source.length) {
    if (source[i] === '\\') {
      i += 2;
      continue;
    }
    if (source[i] === quote) return i + 1;
    i += 1;
  }
  return source.length;
}

function skipBalanced(source, i, openCh, closeCh) {
  let depth = 0;
  while (i < source.length) {
    const afterComment = skipComment(source, i);
    if (afterComment !== i) {
      i = afterComment;
      continue;
    }
    const ch = source[i];
    if (ch === '"' || ch === "'") {
      i = skipQuoted(source, i);
      continue;
    }
    if (ch === '`') {
      i = skipTemplate(source, i);
      continue;
    }
    if (ch === openCh) {
      depth += 1;
    } else if (ch === closeCh) {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
    i += 1;
  }
  return source.length;
}

function skipTemplate(source, i) {
  i += 1;
  while (i < source.length) {
    if (source[i] === '\\') {
      i += 2;
      continue;
    }
    if (source[i] === '$' && source[i + 1] === '{') {
      i = skipBalanced(source, i + 1, '{', '}');
      continue;
    }
    if (source[i] === '`') return i + 1;
    i += 1;
  }
  return source.length;
}

function isJsxTagStartContext(source, ltIndex) {
  let j = ltIndex - 1;
  while (j >= 0 && /\s/.test(source[j])) j -= 1;
  if (j < 0) return true;
  const prev = source[j];
  if ('({[=:,?&|;>!~+-'.includes(prev)) return true;
  if (/[A-Za-z0-9_$]/.test(prev)) {
    let k = j;
    while (k >= 0 && /[A-Za-z0-9_$]/.test(source[k])) k -= 1;
    const word = source.slice(k + 1, j + 1);
    return word === 'return' || word === 'case' || word === 'yield' || word === 'await' || word === 'typeof' || word === 'else';
  }
  return false;
}

/**
 * Parses a JSX opening tag starting at `ltIndex` (where `source[ltIndex] === '<'`).
 * Handles multiline attributes, quoted strings, and balanced `{...}` expressions
 * (including arrow functions `=>` and `>` comparisons inside attribute values).
 */
function parseJsxOpeningTag(source, ltIndex) {
  const head = source.slice(ltIndex).match(/^<([A-Za-z][\w.-]*)(?=[\s/>])/);
  if (!head) return null;
  const tagName = head[1];
  let i = ltIndex + 1 + tagName.length;
  const classRanges = [];

  while (i < source.length) {
    const afterComment = skipComment(source, i);
    if (afterComment !== i) {
      i = afterComment;
      continue;
    }
    const ch = source[i];
    if (ch === '/' && source[i + 1] === '>') {
      return {
        tagName,
        start: ltIndex,
        end: i + 2,
        attrs: source.slice(ltIndex + 1 + tagName.length, i),
        selfClosing: true,
        classRanges,
      };
    }
    if (ch === '>') {
      return {
        tagName,
        start: ltIndex,
        end: i + 1,
        attrs: source.slice(ltIndex + 1 + tagName.length, i),
        selfClosing: false,
        classRanges,
      };
    }
    if (ch === '<' || ch === ';') {
      return null;
    }
    if (ch === '{') {
      i = skipBalanced(source, i, '{', '}');
      continue;
    }
    if (ch === '"' || ch === "'") {
      i = skipQuoted(source, i);
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const attrStart = i;
      while (i < source.length && /[\w$-]/.test(source[i])) i += 1;
      const attrName = source.slice(attrStart, i);
      while (i < source.length && /\s/.test(source[i])) i += 1;
      if (source[i] === '=') {
        i += 1;
        while (i < source.length && /\s/.test(source[i])) i += 1;
        const isClassAttr = attrName === 'className' || attrName === 'class' || /ClassName$/i.test(attrName);
        if (source[i] === '"' || source[i] === "'") {
          const valStart = i;
          const valEnd = skipQuoted(source, i);
          if (isClassAttr) classRanges.push({ start: valStart, end: valEnd });
          i = valEnd;
          continue;
        }
        if (source[i] === '{') {
          const valStart = i;
          const valEnd = skipBalanced(source, i, '{', '}');
          if (isClassAttr) classRanges.push({ start: valStart, end: valEnd });
          i = valEnd;
          continue;
        }
      }
      continue;
    }
    i += 1;
  }
  return null;
}

/**
 * Computes character offset ranges `[{ start, end }]` that fall inside a JSX
 * element carrying `.always-dark`, `.bg-black`, or `bg-black/*` (handling
 * multiline opening tags, nested overlays, and `.port-themed-surface` opt-outs).
 */
export function findFixedDarkRanges(source) {
  const ranges = [];
  const stack = [];
  let activeStart = null;

  const isFixedNow = () => (stack.length > 0 ? stack[stack.length - 1].fixedDark : false);
  const transitionTo = (nextFixed, pos) => {
    if (!isFixedNow() && nextFixed) {
      activeStart = pos;
    } else if (isFixedNow() && !nextFixed && activeStart !== null) {
      ranges.push({ start: activeStart, end: pos });
      activeStart = null;
    }
  };

  let i = 0;
  while (i < source.length) {
    const afterComment = skipComment(source, i);
    if (afterComment !== i) {
      i = afterComment;
      continue;
    }
    const ch = source[i];
    if (ch === '"' || ch === "'") {
      i = skipQuoted(source, i);
      continue;
    }
    if (ch === '`') {
      i = skipTemplate(source, i);
      continue;
    }
    if (ch === '<') {
      const closeMatch = source.slice(i).match(/^<\/\s*([A-Za-z][\w.-]*)\s*>/);
      if (closeMatch) {
        const closeTagName = closeMatch[1];
        const closeEnd = i + closeMatch[0].length;
        let matchIdx = -1;
        for (let k = stack.length - 1; k >= 0; k -= 1) {
          if (stack[k].tagName === closeTagName) {
            matchIdx = k;
            break;
          }
        }
        if (matchIdx !== -1) {
          const wasFixed = isFixedNow();
          stack.length = matchIdx;
          const nowFixed = isFixedNow();
          if (wasFixed && !nowFixed && activeStart !== null) {
            ranges.push({ start: activeStart, end: closeEnd });
            activeStart = null;
          } else if (!wasFixed && nowFixed) {
            activeStart = closeEnd;
          }
        }
        i = closeEnd;
        continue;
      }

      if (isJsxTagStartContext(source, i)) {
        const tag = parseJsxOpeningTag(source, i);
        if (tag) {
          const attrClassText = tag.classRanges.length > 0
            ? tag.classRanges.map((r) => source.slice(r.start, r.end)).join(' ')
            : tag.attrs;
          const hasThemedSurface = THEMED_SURFACE_RE.test(attrClassText);
          const hasFixedDark = FIXED_DARK_RE.test(attrClassText);
          const parentFixed = isFixedNow();
          const tagFixed = hasThemedSurface ? false : (hasFixedDark ? true : parentFixed);
          const isVoid = tag.selfClosing || VOID_HTML_TAGS.has(tag.tagName);

          if (isVoid) {
            if (!parentFixed && tagFixed) {
              ranges.push({ start: tag.start, end: tag.end });
            } else if (parentFixed && !tagFixed && activeStart !== null) {
              ranges.push({ start: activeStart, end: tag.start });
              activeStart = tag.end;
            }
          } else {
            transitionTo(tagFixed, tag.start);
            stack.push({ tagName: tag.tagName, fixedDark: tagFixed });
          }

          i = tag.end;
          continue;
        }
      }
    }
    i += 1;
  }

  if (activeStart !== null) {
    ranges.push({ start: activeStart, end: source.length });
  }

  return ranges;
}

/**
 * Finds the end of a JS expression starting at `start` (used for initializers
 * of explicit class-named variables, parameters, and object properties).
 */
function findInitializerEnd(source, start) {
  let i = start;
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;

  while (i < source.length) {
    const afterComment = skipComment(source, i);
    if (afterComment !== i) {
      i = afterComment;
      continue;
    }
    const ch = source[i];
    if (ch === '"' || ch === "'") {
      i = skipQuoted(source, i);
      continue;
    }
    if (ch === '`') {
      i = skipTemplate(source, i);
      continue;
    }
    if (ch === '(') parenDepth += 1;
    else if (ch === ')') {
      if (parenDepth === 0) return i;
      parenDepth -= 1;
    } else if (ch === '[') bracketDepth += 1;
    else if (ch === ']') {
      if (bracketDepth === 0) return i;
      bracketDepth -= 1;
    } else if (ch === '{') braceDepth += 1;
    else if (ch === '}') {
      if (braceDepth === 0) return i;
      braceDepth -= 1;
    } else if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      if (ch === ';' || ch === ',') return i;
    }
    i += 1;
  }
  return source.length;
}

/**
 * Computes character offset ranges `[{ start, end }]` that are positively
 * identified as class-string contexts:
 *   1. JSX `className`, `*ClassName`, and `class` attributes (strings or `{...}`)
 *   2. Class helper calls (`clsx`, `cn`, `classNames`, `classnames`, `twMerge`, `cva`)
 *   3. Explicit class-named bindings/properties (`cls`, `*Class`, `*Classes`, `*ClassName`, etc.)
 */
function findClassContextRanges(source) {
  const ranges = [];
  let i = 0;

  while (i < source.length) {
    const afterComment = skipComment(source, i);
    if (afterComment !== i) {
      i = afterComment;
      continue;
    }
    const ch = source[i];
    if (ch === '"' || ch === "'") {
      i = skipQuoted(source, i);
      continue;
    }
    if (ch === '`') {
      i = skipTemplate(source, i);
      continue;
    }
    if (ch === '<' && isJsxTagStartContext(source, i)) {
      const tag = parseJsxOpeningTag(source, i);
      if (tag) {
        for (const r of tag.classRanges) ranges.push(r);
        i = tag.end;
        continue;
      }
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const identStart = i;
      while (i < source.length && /[A-Za-z0-9_$]/.test(source[i])) i += 1;
      const ident = source.slice(identStart, i);

      let prevIdx = identStart - 1;
      while (prevIdx >= 0 && /\s/.test(source[prevIdx])) prevIdx -= 1;
      const prevChar = prevIdx >= 0 ? source[prevIdx] : '';

      let nextIdx = i;
      while (nextIdx < source.length && /\s/.test(source[nextIdx])) nextIdx += 1;

      // 1. Known class helper calls: clsx(...), cn(...), twMerge(...), etc.
      if (CLASS_HELPER_NAMES.has(ident) && prevChar !== '.' && source[nextIdx] === '(') {
        const callEnd = skipBalanced(source, nextIdx, '(', ')');
        ranges.push({ start: nextIdx, end: callEnd });
        continue;
      }

      // 2. Explicit class-named assignments, default params, or object properties.
      if (CLASS_IDENT_RE.test(ident)) {
        if (source[nextIdx] === '=' && source[nextIdx + 1] !== '=' && source[nextIdx + 1] !== '>') {
          const exprStart = nextIdx + 1;
          const exprEnd = findInitializerEnd(source, exprStart);
          ranges.push({ start: exprStart, end: exprEnd });
          continue;
        }
        if (source[nextIdx] === ':' && (prevChar === '{' || prevChar === ',' || prevChar === '')) {
          const exprStart = nextIdx + 1;
          const exprEnd = findInitializerEnd(source, exprStart);
          ranges.push({ start: exprStart, end: exprEnd });
          continue;
        }
      }
      continue;
    }
    i += 1;
  }

  return ranges;
}

/**
 * Walks JS/JSX source and returns non-comment string literal and template-quasi
 * spans `[{ start, end }]` (covering the inner content between quotes/backticks,
 * recursing into `${...}` template expressions so nested string literals are
 * visited individually).
 */
function findStringSpans(source, startIndex = 0, endIndex = source.length) {
  const spans = [];
  let i = startIndex;

  while (i < endIndex) {
    const afterComment = skipComment(source, i);
    if (afterComment !== i) {
      i = afterComment;
      continue;
    }
    const ch = source[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      const spanStart = i + 1;
      i += 1;
      while (i < endIndex && source[i] !== quote) {
        if (source[i] === '\\') {
          i += 2;
          continue;
        }
        i += 1;
      }
      spans.push({ start: spanStart, end: Math.min(i, endIndex) });
      i += 1;
      continue;
    }
    if (ch === '`') {
      i += 1;
      let quasiStart = i;
      while (i < endIndex && source[i] !== '`') {
        if (source[i] === '\\') {
          i += 2;
          continue;
        }
        if (source[i] === '$' && source[i + 1] === '{') {
          if (i > quasiStart) {
            spans.push({ start: quasiStart, end: i });
          }
          const exprEnd = skipBalanced(source, i + 1, '{', '}');
          const innerSpans = findStringSpans(source, i + 2, Math.min(exprEnd - 1, endIndex));
          for (const inner of innerSpans) spans.push(inner);
          i = exprEnd;
          quasiStart = i;
          continue;
        }
        i += 1;
      }
      if (i > quasiStart) {
        spans.push({ start: quasiStart, end: Math.min(i, endIndex) });
      }
      i += 1;
      continue;
    }
    i += 1;
  }

  return spans;
}

function enclosingClassRange(offset, classRanges) {
  for (const range of classRanges) {
    if (offset >= range.start && offset < range.end) return range;
  }
  return null;
}

function lineNumberAt(source, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (source.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

export function transformSource(source, filePath = '<input>') {
  const fixedDarkRanges = findFixedDarkRanges(source);
  const classRanges = findClassContextRanges(source);
  const spans = findStringSpans(source);
  const replacements = [];
  const manualReview = [];

  let out = '';
  let cursor = 0;

  for (const span of spans) {
    const text = source.slice(span.start, span.end);
    const classRange = enclosingClassRange(span.start, classRanges);
    const isClassLiteral = classRange !== null;
    const contextText = classRange ? source.slice(classRange.start, classRange.end) : text;
    const hasSolidFill = SOLID_FILL_RE.test(contextText);
    const hasFixedInContext = FIXED_DARK_RE.test(contextText) && !THEMED_SURFACE_RE.test(contextText);

    NEUTRAL_TOKEN_RE.lastIndex = 0;
    let rewritten = '';
    let localCursor = 0;
    let match;

    while ((match = NEUTRAL_TOKEN_RE.exec(text))) {
      const fullToken = match[0];
      const prefix = match[1];
      const core = match[2];
      const absIndex = span.start + match.index;
      const line = lineNumberAt(source, absIndex);
      const isTextWhite = core === 'text-white' || core.startsWith('text-white/');
      const inFixedDark = hasFixedInContext || isOffsetInRanges(absIndex, fixedDarkRanges);

      // Never auto-rewrite uncertain / non-class strings (prompts, serialized data, prose).
      if (!isClassLiteral) {
        manualReview.push({
          file: filePath,
          line,
          token: fullToken,
          reason: 'uncertain string literal (outside a className/class context) — review manually',
        });
        continue;
      }

      // Preserve fixed-light ink (text-white and light grays 50–500, including hover/focus)
      // inside fixed-dark overlays (.always-dark, .bg-black / bg-black/*).
      if (inFixedDark && isFixedLightInkToken(fullToken)) {
        continue;
      }

      // Preserve text-white on solid semantic/status fills.
      if (isTextWhite && hasSolidFill) {
        continue;
      }

      // Flag opacity modifiers for manual review instead of guessing alpha.
      if (core.includes('/')) {
        manualReview.push({
          file: filePath,
          line,
          token: fullToken,
          reason: 'ambiguous opacity modifier — review semantic surface/ink alpha manually',
        });
        continue;
      }

      const mappedCore = mapNeutralCore(core);
      if (!mappedCore) {
        manualReview.push({
          file: filePath,
          line,
          token: fullToken,
          reason: 'unmapped neutral utility — review manually',
        });
        continue;
      }

      const nextToken = `${prefix}${mappedCore}`;
      if (nextToken === fullToken) continue;

      rewritten += text.slice(localCursor, match.index) + nextToken;
      localCursor = match.index + fullToken.length;
      replacements.push({ file: filePath, line, from: fullToken, to: nextToken });
    }

    if (localCursor > 0) {
      rewritten += text.slice(localCursor);
      out += source.slice(cursor, span.start) + rewritten;
      cursor = span.end;
    }
  }

  out += source.slice(cursor);

  return {
    file: filePath,
    code: out,
    changed: out !== source,
    replacements,
    manualReview,
  };
}

function collectFiles(inputPaths) {
  const collected = [];
  for (const rawPath of inputPaths) {
    const abs = resolve(rawPath);
    const stat = statSync(abs);
    if (stat.isFile()) {
      if (/\.jsx?$/.test(abs) && !abs.includes('.test.')) collected.push(abs);
      continue;
    }
    if (stat.isDirectory()) {
      const walk = (dir) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const next = join(dir, entry.name);
          if (entry.isDirectory()) {
            if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'test') continue;
            walk(next);
          } else if (/\.jsx?$/.test(entry.name) && !entry.name.includes('.test.')) {
            collected.push(next);
          }
        }
      };
      walk(abs);
    }
  }
  return collected.sort();
}

export function migrateFiles(inputPaths, { write = false } = {}) {
  const files = collectFiles(inputPaths);
  const results = [];
  let filesChanged = 0;
  let totalReplacements = 0;
  let totalManualReview = 0;

  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    const result = transformSource(source, file);
    if (result.changed) {
      filesChanged += 1;
      if (write) writeFileSync(file, result.code, 'utf8');
    }
    totalReplacements += result.replacements.length;
    totalManualReview += result.manualReview.length;
    if (result.changed || result.manualReview.length > 0) {
      results.push({
        file: result.file,
        changed: result.changed,
        replacements: result.replacements,
        manualReview: result.manualReview,
      });
    }
  }

  return {
    mode: write ? 'write' : 'dry-run',
    filesScanned: files.length,
    filesChanged,
    totalReplacements,
    totalManualReview,
    results,
  };
}

function runCli(argv) {
  let write = false;
  let asJson = false;
  const targets = [];

  for (const arg of argv) {
    if (arg === '--write') write = true;
    else if (arg === '--dry-run') write = false;
    else if (arg === '--json') asJson = true;
    else if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        'Usage: node scripts/migrate-semantic-tokens.js [--dry-run | --write] [--json] <paths...>\n',
      );
      return 0;
    } else {
      targets.push(arg);
    }
  }

  if (targets.length === 0) {
    process.stderr.write('[migrate-semantic-tokens] Provide at least one file or directory path.\n');
    return 1;
  }

  const summary = migrateFiles(targets, { write });
  if (asJson) {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    return 0;
  }

  process.stdout.write(
    `[migrate-semantic-tokens] mode=${summary.mode} scanned=${summary.filesScanned} changed=${summary.filesChanged} replacements=${summary.totalReplacements} manualReview=${summary.totalManualReview}\n`,
  );
  for (const item of summary.results) {
    process.stdout.write(`  ${item.file}: ${item.replacements.length} replaced, ${item.manualReview.length} manual review\n`);
    for (const review of item.manualReview) {
      process.stdout.write(`    [review] L${review.line} ${review.token} (${review.reason})\n`);
    }
  }
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  process.exitCode = runCli(process.argv.slice(2));
}
