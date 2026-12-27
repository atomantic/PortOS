#!/usr/bin/env node
// Static UI copy guardrail: flags banned internal acronyms and developer jargon
// in user-facing client JS/JSX copy outside explicitly allowlisted developer/admin views.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { BANNED_COPY_TERMS } from '../server/lib/ui/copyGlossary.js';
import { isDirectlyInvoked } from './lib/directInvocation.js';

const repoRoot = join(import.meta.dirname, '..');

// Allowlisted developer / system-administration views that intentionally expose
// low-level transport, PM2-specific config/troubleshooting, or schedule-syntax terms.
// Retired workspace/engine codenames (`CoS`, `Agent Ops`, `POST`, `MeatSpace`, `Jev`, `Laya-MLX`)
// have NO allowlist — all user-facing views must use canonical labels from `copyGlossary.js`.
export const UI_COPY_ALLOWLIST = {
  CoS: [],
  'Agent Ops': [],
  POST: [],
  MeatSpace: [],
  Jev: [],
  'Laya-MLX': [],
  TUI: [
    'client/src/pages/Shell.jsx',
    'client/src/components/shell/',
    'client/src/components/providers/',
    'client/src/components/cos/tabs/AgentCardBtw.jsx',
    'client/src/components/cos/tabs/AgentCardHeader.jsx',
    'client/src/components/cos/tabs/AgentRuntimeStatus.jsx',
    'client/src/components/settings/HardwareLlmRecommendation.jsx',
    'client/src/components/settings/LlamaServerCard.jsx',
    'client/src/components/settings/LocalLlmRuntimesView.jsx',
  ],
  // Admin/config/troubleshooting views that configure or inspect PM2 specifically
  // (e.g. ecosystem.config.cjs, `pm2 save`/`pm2 resurrect`, and PM2 process names).
  PM2: [
    'client/src/pages/ProcessesPage.jsx',
    'client/src/pages/CreateApp.jsx',
    'client/src/components/apps/',
    'client/src/components/settings/LlamaServerCard.jsx',
    'client/src/components/settings/LocalLlmRuntimesView.jsx',
    'client/src/components/settings/MaintenancePanel.jsx',
    'client/src/components/settings/MemoryManagement.jsx',
    'client/src/components/settings/MtplxServerCard.jsx',
    'client/src/components/settings/RuntimeServersCard.jsx',
    'client/src/components/settings/SlotstreamServerCard.jsx',
  ],
  cron: [
    'client/src/components/CronSchedulePicker.jsx',
  ],
};

export const BANNED_UI_TERMS = Object.entries(BANNED_COPY_TERMS).map(([name, def]) => ({
  name,
  pattern: def.pattern,
  suggestion: def.suggestion,
  replacement: def.replacement,
}));

// Attributes and code contexts whose string values are internal identifiers, routes,
// HTTP methods, or protocol comparisons rather than user-facing copy.
const NON_COPY_ATTR_RE = /\b(?:value|id|htmlFor|name|key|className|to|href|type|role|data-[a-z0-9-]+|src|altKey|event|action|method)\s*=\s*\{?\s*$/;
const COMPARISON_RE = /(?:===|!==|==|!=)\s*$/;
const IMPORT_EXPORT_RE = /^\s*(?:import\b|export\s+(?:\*|\{[^}]*\})\s+from\b)/;
const DYNAMIC_IMPORT_RE = /\bimport\s*\(\s*$/;
const HTTP_METHOD_STRING_RE = /^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/;
const HTTP_CLI_VERB_RE = /(?:--method|-X)\s+(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b|\b(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(?:\.\.\.)?\//g;
const ROUTE_OR_CODE_STRING_RE = /^(?:\.\.?\/[^\s]*|\/[a-z0-9/_:.?=&-]*|[a-z]+:[a-z0-9_:-]+|[a-z0-9-]+(?:\/:[a-z0-9_-]+)+|[a-z0-9]+-[a-z0-9-]+|cron|meatspace)$/i;
const CLIENT_UI_COPY_FILE_RE = /^client\/src\/.*\.jsx?$/i;
const CLIENT_TEST_FILE_RE = /\.test\.jsx?$/i;
const CLIENT_TEST_HELPER_RE = /^client\/src\/test\//i;

export function isAllowlisted(repoPath, termName) {
  const normalized = repoPath.replaceAll('\\', '/');
  const entries = UI_COPY_ALLOWLIST[termName] || [];
  return entries.some((entry) => (entry.endsWith('/') ? normalized.startsWith(entry) : normalized === entry));
}

const REGEX_PRECEDING_CHARS = new Set(['(', '[', '{', ',', ';', ':', '=', '!', '&', '|', '?', '+', '-', '*', '%', '^', '~', '\n']);
const REGEX_PRECEDING_KEYWORDS = new Set(['return', 'throw', 'case', 'in', 'of', 'typeof', 'void', 'delete', 'new', 'yield', 'await']);

/**
 * Heuristic check for whether a `/` at `index` can begin a JS regex literal
 * rather than a division operator or JSX closing tag (`</tag>`).
 */
function canStartRegex(source, index) {
  let k = index - 1;
  while (k >= 0 && (source[k] === ' ' || source[k] === '\t' || source[k] === '\r')) {
    k -= 1;
  }
  if (k < 0) return true;
  const prev = source[k];
  if (REGEX_PRECEDING_CHARS.has(prev)) return true;
  if (/[A-Za-z_$]/.test(prev)) {
    let start = k;
    while (start > 0 && /[A-Za-z0-9_$]/.test(source[start - 1])) start -= 1;
    return REGEX_PRECEDING_KEYWORDS.has(source.slice(start, k + 1));
  }
  return false;
}

/**
 * Look ahead on the same line for a closed JS regex literal `/pattern/flags`.
 * Returns the exclusive end index if closed on the same line, or -1 otherwise.
 */
function findClosedRegexEnd(source, start) {
  if (!canStartRegex(source, start)) return -1;
  const n = source.length;
  let j = start + 1;
  if (j >= n || source[j] === '/' || source[j] === '*' || source[j] === '\n') return -1;
  let inClass = false;
  while (j < n && source[j] !== '\n') {
    const ch = source[j];
    if (ch === '\\') {
      if (j + 1 < n && source[j + 1] === '\n') return -1;
      j += 2;
      continue;
    }
    if (ch === '[' && !inClass) {
      inClass = true;
      j += 1;
      continue;
    }
    if (ch === ']' && inClass) {
      inClass = false;
      j += 1;
      continue;
    }
    if (ch === '/' && !inClass) {
      j += 1;
      while (j < n && /[a-zA-Z]/.test(source[j])) j += 1;
      return j;
    }
    j += 1;
  }
  return -1;
}

/**
 * Look ahead on the same line for a matching closing quote (`'` or `"`).
 * Returns the exclusive end index if closed on the same line, or -1 if unclosed
 * (e.g. a stray apostrophe in JSX prose like `don't`).
 */
function findClosedQuoteEnd(source, start) {
  const quote = source[start];
  const n = source.length;
  let j = start + 1;
  while (j < n && source[j] !== '\n') {
    if (source[j] === '\\') {
      if (j + 1 < n && source[j + 1] === '\n') return -1;
      j += 2;
      continue;
    }
    if (source[j] === quote) return j + 1;
    j += 1;
  }
  return -1;
}

/**
 * Scan a backtick template literal starting at `start`, preserving template text
 * verbatim (including `//`, `/*`, and newlines) while stripping comments inside
 * nested `${...}` expressions. Returns `{ closed: false }` if unclosed before EOF.
 */
function stripTemplateLiteral(source, start) {
  const n = source.length;
  let buf = '`';
  let i = start + 1;

  while (i < n) {
    const ch = source[i];
    if (ch === '\\') {
      buf += source.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (ch === '$' && source[i + 1] === '{') {
      buf += '${';
      i += 2;
      let depth = 1;
      while (i < n && depth > 0) {
        const c = source[i];
        const next = source[i + 1];
        if (c === "'" || c === '"') {
          const end = findClosedQuoteEnd(source, i);
          if (end !== -1) {
            buf += source.slice(i, end);
            i = end;
            continue;
          }
          buf += c;
          i += 1;
          continue;
        }
        if (c === '`') {
          const nested = stripTemplateLiteral(source, i);
          if (nested.closed) {
            buf += nested.text;
            i = nested.end;
            continue;
          }
          buf += c;
          i += 1;
          continue;
        }
        if (c === '/' && next === '/') {
          while (i < n && source[i] !== '\n') {
            buf += ' ';
            i += 1;
          }
          continue;
        }
        if (c === '/' && next === '*') {
          buf += '  ';
          i += 2;
          while (i < n) {
            if (source[i] === '*' && source[i + 1] === '/') {
              buf += '  ';
              i += 2;
              break;
            }
            buf += source[i] === '\n' ? '\n' : ' ';
            i += 1;
          }
          continue;
        }
        if (c === '/') {
          const end = findClosedRegexEnd(source, i);
          if (end !== -1) {
            buf += source.slice(i, end);
            i = end;
            continue;
          }
        }
        if (c === '{') depth += 1;
        else if (c === '}') depth -= 1;
        buf += c;
        i += 1;
      }
      if (depth !== 0) return { closed: false };
      continue;
    }
    if (ch === '`') {
      buf += '`';
      return { closed: true, end: i + 1, text: buf };
    }
    buf += ch;
    i += 1;
  }

  return { closed: false };
}

/**
 * Strip JS line comments (`//...`) and block/JSX comments (`/*...* /`, `{/*...* /}`)
 * while preserving newlines and string/template literals so reported line numbers stay exact.
 */
function stripComments(source) {
  let out = '';
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];
    // Preserve single-line JS string literals so `https://...` isn't treated as a comment,
    // but never let a stray apostrophe in JSX text (e.g. `don't`) span past a newline.
    if (ch === "'" || ch === '"') {
      const end = findClosedQuoteEnd(source, i);
      if (end !== -1) {
        out += source.slice(i, end);
        i = end;
        continue;
      }
      out += ch;
      i += 1;
      continue;
    }
    // Preserve backtick template literals verbatim across newlines while stripping
    // comments inside `${...}` expressions; ignore unclosed backticks in JSX prose.
    if (ch === '`') {
      const template = stripTemplateLiteral(source, i);
      if (template.closed) {
        out += template.text;
        i = template.end;
        continue;
      }
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < n && source[i] !== '\n') {
        out += ' ';
        i += 1;
      }
      continue;
    }
    if (ch === '/' && next === '*') {
      out += '  ';
      i += 2;
      while (i < n) {
        if (source[i] === '*' && source[i + 1] === '/') {
          out += '  ';
          i += 2;
          break;
        }
        out += source[i] === '\n' ? '\n' : ' ';
        i += 1;
      }
      continue;
    }
    if (ch === '/') {
      const end = findClosedRegexEnd(source, i);
      if (end !== -1) {
        out += source.slice(i, end);
        i = end;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Parse a backtick template literal starting at `start` (1-based `startLine`, 0-based `startCol`).
 * Collects per-line text chunks, full `routeText`/`copyText`, `${...}` expression spans,
 * and any nested template tokens inside `${...}` expressions.
 * Returns `{ closed: false }` if unclosed before EOF.
 */
function parseTemplateLiteral(source, start, startLine, startCol) {
  const n = source.length;
  let i = start + 1;
  let line = startLine;
  let col = startCol + 1;
  let routeText = '';
  let copyText = '';
  let currentChunk = '';
  const chunks = [];
  const expressions = [];
  const nested = [];

  const flushChunk = () => {
    chunks.push({ line, text: currentChunk });
    currentChunk = '';
  };

  while (i < n) {
    const ch = source[i];
    if (ch === '\\') {
      if (i + 1 < n && source[i + 1] === '\n') {
        flushChunk();
        routeText += '\\\n';
        copyText += '\\\n';
        i += 2;
        line += 1;
        col = 0;
        continue;
      }
      const esc = source.slice(i, i + 2);
      routeText += esc;
      copyText += esc;
      currentChunk += esc;
      i += esc.length;
      col += esc.length;
      continue;
    }
    if (ch === '$' && source[i + 1] === '{') {
      const exprStartLine = line;
      i += 2;
      col += 2;
      const exprStart = i;
      let exprEnd = i;
      let depth = 1;
      while (i < n && depth > 0) {
        const c = source[i];
        if (c === "'" || c === '"') {
          const end = findClosedQuoteEnd(source, i);
          if (end !== -1) {
            col += end - i;
            i = end;
            continue;
          }
          i += 1;
          col += 1;
          continue;
        }
        if (c === '/') {
          const end = findClosedRegexEnd(source, i);
          if (end !== -1) {
            col += end - i;
            i = end;
            continue;
          }
        }
        if (c === '`') {
          const inner = parseTemplateLiteral(source, i, line, col);
          if (inner.closed) {
            nested.push(inner.token);
            i = inner.end;
            line = inner.endLine;
            col = inner.endCol;
            continue;
          }
          i += 1;
          col += 1;
          continue;
        }
        if (c === '\n') {
          line += 1;
          col = 0;
          i += 1;
          continue;
        }
        if (c === '{') {
          depth += 1;
        } else if (c === '}') {
          depth -= 1;
          if (depth === 0) exprEnd = i;
        }
        i += 1;
        col += 1;
      }
      if (depth !== 0) return { closed: false };
      expressions.push({ start: exprStart, end: exprEnd });
      routeText += '_';
      copyText += ' ';
      if (line > exprStartLine) {
        chunks.push({ line: exprStartLine, text: currentChunk });
        currentChunk = '';
      } else {
        currentChunk += ' ';
      }
      continue;
    }
    if (ch === '\n') {
      flushChunk();
      routeText += '\n';
      copyText += '\n';
      i += 1;
      line += 1;
      col = 0;
      continue;
    }
    if (ch === '`') {
      flushChunk();
      const end = i + 1;
      const endCol = col + 1;
      return {
        closed: true,
        end,
        endLine: line,
        endCol,
        token: {
          start,
          end,
          startLine,
          startCol,
          endLine: line,
          endCol,
          routeText,
          copyText,
          chunks,
          expressions,
          nested,
        },
      };
    }
    routeText += ch;
    copyText += ch;
    currentChunk += ch;
    i += 1;
    col += 1;
  }

  return { closed: false };
}

/**
 * Scan closed backtick template literals across the comment-stripped source,
 * returning top-level parsed template tokens (with nested templates attached).
 */
function scanTemplateLiterals(source) {
  const tokens = [];
  const n = source.length;
  let i = 0;
  let line = 1;
  let col = 0;

  while (i < n) {
    const ch = source[i];
    if (ch === "'" || ch === '"') {
      const end = findClosedQuoteEnd(source, i);
      if (end !== -1) {
        col += end - i;
        i = end;
        continue;
      }
      i += 1;
      col += 1;
      continue;
    }
    if (ch === '/') {
      const end = findClosedRegexEnd(source, i);
      if (end !== -1) {
        col += end - i;
        i = end;
        continue;
      }
    }
    if (ch === '`') {
      const parsed = parseTemplateLiteral(source, i, line, col);
      if (parsed.closed) {
        tokens.push(parsed.token);
        i = parsed.end;
        line = parsed.endLine;
        col = parsed.endCol;
        continue;
      }
      i += 1;
      col += 1;
      continue;
    }
    if (ch === '\n') {
      line += 1;
      col = 0;
    } else {
      col += 1;
    }
    i += 1;
  }

  return tokens;
}

/**
 * Check whether a parsed template token sits in an excluded non-copy context
 * (import/export, non-copy JSX prop, comparison, dynamic import, HTTP verb,
 * route/code path, or object property key).
 */
function isExcludedTemplateToken(token, lines) {
  const startLineText = lines[token.startLine - 1];
  if (IMPORT_EXPORT_RE.test(startLineText.trim())) return true;
  const before = startLineText.slice(0, token.startCol);
  const after = lines[token.endLine - 1].slice(token.endCol).trimStart();
  const trimmedRoute = token.routeText.trim();
  const trimmedCopy = token.copyText.trim();

  if (NON_COPY_ATTR_RE.test(before)) return true;
  if (COMPARISON_RE.test(before)) return true;
  if (DYNAMIC_IMPORT_RE.test(before)) return true;
  if (HTTP_METHOD_STRING_RE.test(trimmedCopy)) return true;
  if (ROUTE_OR_CODE_STRING_RE.test(trimmedRoute)) return true;
  // Ignore object property keys like `cron: { ... }` or `{ cron: value }`
  if (after.startsWith(':') && !before.trimEnd().endsWith('?')) return true;
  return false;
}

/**
 * Filter parsed template tokens (and their nested templates) using opening-line
 * prefix and closing-line suffix context checks:
 * - Excluded templates are masked in full (including their `${...}` expressions).
 * - Non-excluded templates emit their literal text chunks, mask only their own
 *   literal spans and `${`/`}` delimiters so interpolated normal strings and JSX
 *   remain visible to the line scanner, and recurse into nested templates.
 */
function collectTemplateSegments(tokens, lines, segments, maskIntervals) {
  for (const token of tokens) {
    if (isExcludedTemplateToken(token, lines)) {
      maskIntervals.push({ start: token.start, end: token.end });
      continue;
    }

    for (const chunk of token.chunks) {
      if (chunk.text.trim()) segments.push({ line: chunk.line, text: chunk.text });
    }

    let cursor = token.start;
    for (const expr of token.expressions) {
      if (expr.start > cursor) {
        maskIntervals.push({ start: cursor, end: expr.start });
      }
      cursor = expr.end;
    }
    if (token.end > cursor) {
      maskIntervals.push({ start: cursor, end: token.end });
    }

    if (token.nested.length > 0) {
      collectTemplateSegments(token.nested, lines, segments, maskIntervals);
    }
  }
}

/**
 * Replace each `[start, end)` span in `intervals` with spaces while preserving
 * newlines, returning the masked source and the set of 1-based line numbers
 * where at least one non-newline character was masked.
 */
function applyMaskIntervals(source, intervals) {
  if (intervals.length === 0) {
    return { masked: source, linesWithTemplates: new Set() };
  }

  const sorted = [...intervals].sort((a, b) => a.start - b.start);
  const linesWithTemplates = new Set();
  let masked = '';
  let pos = 0;
  let line = 1;

  const advanceRaw = (until) => {
    if (until <= pos) return;
    const segment = source.slice(pos, until);
    masked += segment;
    for (let k = 0; k < segment.length; k += 1) {
      if (segment[k] === '\n') line += 1;
    }
    pos = until;
  };

  for (const interval of sorted) {
    if (interval.start > pos) {
      advanceRaw(interval.start);
    }
    const end = Math.max(pos, interval.end);
    while (pos < end) {
      const ch = source[pos];
      if (ch === '\n') {
        masked += '\n';
        line += 1;
      } else {
        masked += ' ';
        linesWithTemplates.add(line);
      }
      pos += 1;
    }
  }

  advanceRaw(source.length);
  return { masked, linesWithTemplates };
}

/**
 * Scan single-line single-quoted and double-quoted string literals on a line.
 * Backtick template literals are scanned statefully across the full source.
 */
function scanLineStrings(line) {
  const results = [];
  const n = line.length;
  let i = 0;

  while (i < n) {
    const ch = line[i];
    if (ch !== "'" && ch !== '"') {
      i += 1;
      continue;
    }
    const end = findClosedQuoteEnd(line, i);
    if (end !== -1) {
      const raw = line.slice(i + 1, end - 1);
      results.push({ index: i, end, routeText: raw, copyText: raw });
      i = end;
      continue;
    }
    i += 1;
  }

  return results;
}

/**
 * Extract candidate user-facing text segments from a JS/JSX source file.
 * Inspects:
 *   1. String/template literals not in import/export, route paths, comparisons, or non-copy JSX props.
 *   2. Raw JSX text outside tags and JS expressions (between `>` and `<`).
 */
function extractUserCopySegments(source) {
  const cleaned = stripComments(source).replace(/\r\n/g, '\n');
  const rawLines = cleaned.split('\n');
  const templateTokens = scanTemplateLiterals(cleaned);
  const segments = [];
  const maskIntervals = [];

  collectTemplateSegments(templateTokens, rawLines, segments, maskIntervals);

  const { masked, linesWithTemplates } = applyMaskIntervals(cleaned, maskIntervals);
  const lines = masked.split('\n');

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    const lineNumber = idx + 1;
    const trimmed = line.trim();
    if (!trimmed || IMPORT_EXPORT_RE.test(trimmed)) continue;

    // 1. Check single-quoted and double-quoted string literals on this line.
    for (const token of scanLineStrings(line)) {
      const trimmedRoute = token.routeText.trim();
      const trimmedCopy = token.copyText.trim();
      const before = line.slice(0, token.index);
      if (NON_COPY_ATTR_RE.test(before)) continue;
      if (COMPARISON_RE.test(before)) continue;
      if (DYNAMIC_IMPORT_RE.test(before)) continue;
      if (HTTP_METHOD_STRING_RE.test(trimmedCopy)) continue;
      if (ROUTE_OR_CODE_STRING_RE.test(trimmedRoute)) continue;
      // Ignore object property keys like `cron: { ... }` or `{ cron: value }`
      const after = line.slice(token.end).trimStart();
      if (after.startsWith(':') && !before.trimEnd().endsWith('?')) continue;
      if (trimmedCopy) segments.push({ line: lineNumber, text: token.copyText });
    }

    // 2. Check JSX text content between `>` and `<`, plus trailing JSX text after `>`
    // on lines that mix inline tags with prose (e.g. `<code>...</code> is not on the CoS...`).
    const jsxTextRe = />([^<>{}]+)(?:<|\{|$)/g;
    let match;
    while ((match = jsxTextRe.exec(line)) !== null) {
      const text = match[1].trim();
      // Skip arrow functions (`=> expr`) and comparison operators (`>=`, `>>`)
      if (match.index > 0 && (line[match.index - 1] === '=' || line[match.index - 1] === '>')) continue;
      if (text) segments.push({ line: lineNumber, text });
    }

    // 3. Standalone or expression-prefixed JSX text line (skip pure JS statements, calls,
    // object/array literals, spread properties, quoted keys/items, & comparisons).
    if (
      !linesWithTemplates.has(lineNumber)
      && !/^(?:const|let|var|function|return|if|else|for|while|switch|case|break|continue|throw|try|catch|finally|export|import)\b/.test(trimmed)
      && !trimmed.startsWith('<')
      && !trimmed.startsWith('...')
      && !trimmed.startsWith('[')
      && !trimmed.includes('=>')
      && !trimmed.includes('`')
      && !/^\{\s*(?:\.\.\.|['"][^'"]+['"]\s*:|[a-zA-Z_$][\w$]*\s*:)/.test(trimmed)
      && !/^(['"])(?:\\.|(?!\1).)*\1\s*[,;)\]:]/.test(trimmed)
      && !/^[a-zA-Z_$][\w$]*(?:\.[a-zA-Z_$][\w$]*)*\s*[:=(]/.test(trimmed)
      && !/^\[[^\]]+\]\s*:/.test(trimmed)
      && !/^[?:]\s*['"{[]/.test(trimmed)
    ) {
      // Strip inline JSX tags and `{...}` expressions to inspect plain text portions.
      const plain = trimmed
        .replace(/<\/?[A-Za-z][^>]*>/g, ' ')
        .replace(/\{[^{}]*\}/g, ' ')
        .trim();
      if (plain && !/(?:===|!==|==|!=)/.test(plain) && !/^[{}()[\];,.|&?:]+$/.test(plain)) {
        segments.push({ line: lineNumber, text: plain });
      }
    }
  }

  return segments;
}

export function checkUiCopySource(repoPath, source) {
  const normalized = repoPath.replaceAll('\\', '/');
  const violations = [];
  const seen = new Set();
  const segments = extractUserCopySegments(source);

  for (const segment of segments) {
    const scannable = segment.text.replace(HTTP_CLI_VERB_RE, ' ');
    for (const rule of BANNED_UI_TERMS) {
      if (isAllowlisted(normalized, rule.name)) continue;
      if (!rule.pattern.test(scannable)) continue;
      const dedupeKey = `${segment.line}:${rule.name}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      violations.push({
        file: normalized,
        line: segment.line,
        term: rule.name,
        suggestion: rule.suggestion,
        excerpt: segment.text.trim().slice(0, 120),
      });
    }
  }

  return violations;
}

function collectClientSourceFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectClientSourceFiles(full, out);
    } else if (/\.jsx?$/i.test(entry.name) && !CLIENT_TEST_FILE_RE.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

export function selectUiCopyFiles(repoFiles) {
  return repoFiles
    .map((file) => file.replaceAll('\\', '/'))
    .filter((file) => (
      CLIENT_UI_COPY_FILE_RE.test(file)
      && !CLIENT_TEST_FILE_RE.test(file)
      && !CLIENT_TEST_HELPER_RE.test(file)
    ));
}

export function runUiCopyCheck({ rootDir = repoRoot, files = null } = {}) {
  const targets = files === null
    ? selectUiCopyFiles(
        collectClientSourceFiles(join(rootDir, 'client', 'src'))
          .map((abs) => relative(rootDir, abs).replaceAll('\\', '/')),
      )
    : selectUiCopyFiles(files);

  const violations = [];
  for (const repoPath of targets) {
    const absPath = join(rootDir, repoPath);
    let source;
    try {
      source = readFileSync(absPath, 'utf8');
    } catch {
      continue;
    }
    violations.push(...checkUiCopySource(repoPath, source));
  }
  return { checkedCount: targets.length, violations };
}

function main() {
  const cliFiles = process.argv.slice(2);
  const { checkedCount, violations } = runUiCopyCheck({
    rootDir: repoRoot,
    files: cliFiles.length > 0 ? cliFiles : null,
  });

  if (violations.length > 0) {
    console.error(`❌ UI copy check failed with ${violations.length} violation(s) across ${checkedCount} file(s):`);
    for (const v of violations) {
      console.error(`❌ UI copy: ${v.file}:${v.line} [${v.term}] ${v.suggestion} — "${v.excerpt}"`);
    }
    process.exit(1);
  }

  console.log(`✅ UI copy check passed (${checkedCount} JS/JSX file(s) checked).`);
}

if (isDirectlyInvoked(import.meta.url)) main();
