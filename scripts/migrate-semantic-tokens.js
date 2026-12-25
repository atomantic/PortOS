#!/usr/bin/env node
/**
 * Idempotent codemod migrating raw neutral Tailwind palette utilities and
 * `text-white` to semantic `port-*` tokens in `client/src/styles/tokens.css`.
 *
 * Covers `gray`, `slate`, `zinc`, `neutral`, and `stone` utilities.
 *
 * Safety rules:
 *   - Skips `text-white` inside fixed-dark media overlays (`.always-dark`,
 *     `.port-media-overlay`, `.bg-black` / `bg-black/*` scrims) and on solid
 *     accent/status fills.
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

const FIXED_DARK_RE = /\b(?:always-dark|port-media-overlay(?:-[\w-]+)?|bg-black(?:\/\d+)?)\b/;
const SOLID_FILL_RE = /\b(?:bg-port-(?:accent|accent-2|success|warning|error)(?:\/(?:[4-9]\d|100))?|bg-(?:blue|indigo|cyan|sky|purple|violet|fuchsia|pink|green|emerald|lime|teal|yellow|amber|orange|red|rose)-[4-9]00)\b/;

const NEUTRAL_TOKEN_RE = new RegExp(
  `(?<![\\w:-])(${VARIANT_PREFIX})((?:text|bg|border|placeholder)-(?:${NEUTRAL_FAMILIES})-\\d+(?:\\/\\d+)?|text-white(?:\\/\\d+)?)(?![\\w/-])`,
  'g',
);

const TEXT_PRIMARY_SHADES = new Set(['50', '100', '200', '300', '800', '900']);
const TEXT_MUTED_SHADES = new Set(['400', '500']);
const TEXT_SUBTLE_SHADES = new Set(['600', '700']);
const BG_PAGE_SHADES = new Set(['900', '950']);
const BG_CARD_SHADES = new Set(['800']);
const BG_CONTROL_SHADES = new Set(['500', '600', '700']);
const BORDER_SHADES = new Set(['300', '400', '500', '600', '700', '800']);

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

/**
 * Computes which lines fall inside a JSX element carrying `.always-dark`,
 * `.port-media-overlay`, or `.bg-black` so `text-white` inside fixed-dark
 * overlays is preserved.
 */
function findFixedDarkLines(source) {
  const lines = source.split('\n');
  const fixedLines = new Set();
  const stack = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const lineNo = i + 1;
    const hasFixedMarker = FIXED_DARK_RE.test(line);

    if (hasFixedMarker || stack.length > 0) {
      fixedLines.add(lineNo);
    }

    // Track simple JSX open/close tags for fixed-dark containers.
    const tagRe = /<(\/?)([A-Za-z][\w.-]*)\b([^>]*)(\/?)>/g;
    let match;
    while ((match = tagRe.exec(line))) {
      const [, closing, tagName, attrs, selfClosing] = match;
      if (closing) {
        if (stack.length > 0 && stack[stack.length - 1].tagName === tagName) {
          stack.pop();
        }
      } else if (!selfClosing) {
        if (FIXED_DARK_RE.test(attrs) || stack.length > 0) {
          stack.push({ tagName, owned: FIXED_DARK_RE.test(attrs) });
        }
      }
    }
  }

  return fixedLines;
}

/**
 * Walks JS/JSX source and returns non-comment string/template literal spans
 * `[{ start, end }]` (covering the inner content between quotes).
 */
function findStringSpans(source) {
  const spans = [];
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (ch === '/' && source[i + 1] === '/') {
      const nl = source.indexOf('\n', i + 2);
      i = nl === -1 ? source.length : nl + 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      const close = source.indexOf('*/', i + 2);
      i = close === -1 ? source.length : close + 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      const start = i + 1;
      i += 1;
      while (i < source.length && source[i] !== quote) {
        if (source[i] === '\\') {
          i += 2;
          continue;
        }
        i += 1;
      }
      spans.push({ start, end: i });
      i += 1;
      continue;
    }
    i += 1;
  }
  return spans;
}

function lineNumberAt(source, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (source.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

export function transformSource(source, filePath = '<input>') {
  const fixedDarkLines = findFixedDarkLines(source);
  const spans = findStringSpans(source);
  const replacements = [];
  const manualReview = [];

  let out = '';
  let cursor = 0;

  for (const span of spans) {
    const text = source.slice(span.start, span.end);
    const hasSolidFill = SOLID_FILL_RE.test(text);
    const hasFixedInSpan = FIXED_DARK_RE.test(text);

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

      // Preserve fixed-dark media overlays and solid accent/status fills.
      if (isTextWhite && (hasFixedInSpan || fixedDarkLines.has(line) || hasSolidFill)) {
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
