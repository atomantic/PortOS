/**
 * Rule: No className literal or expression pairing `bg-port-accent` or `bg-port-accent/*` with `text-white` or `text-port-bg` (adjacent or split across literals in the same expression, any order) under `client/src/`. `text-white` breaks dark ink contrast on `kestrel-neon` and `text-port-bg` fails WCAG AA on `classic-midnight`. There is no baseline: migrate primary buttons to `.port-btn .port-btn-primary`, solid badges/toggles to `text-port-on-accent`, and low-opacity tints (`bg-port-accent/10..30`) to `text-port-text` or `.port-btn-tint`.
 * Fix: Use `.port-btn .port-btn-primary` (or `.port-btn-secondary`, `.port-btn-tint`, `.port-btn-danger`) so button ink reads `--port-on-accent` / `--port-text` and honours every theme.
 * What this guard cannot see:
 *   - Scoped to git-tracked non-test sources under `client/src` (comments masked).
 *   - Variant-prefixed backgrounds (`hover:bg-port-accent`) and opposite ternary branches are excluded.
 */

import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { trackedSourceFiles } from '../../trackedFiles.js';
import { lineOf, maskComments } from '../../classNameScan.js';
import { readText, REPO_ROOT } from '../../../../../scripts/lib/guardCorpus.js';
import { readBundledCss } from '../../readBundledCss.js';

const CLIENT_ROOT = join(REPO_ROOT, 'client');

const ACCENT_BG_RE = /^bg-port-accent(?:\/\d+)?$/;
const INK_TOKENS = new Set(['text-white', 'text-port-bg']);

function isHardcodedPrimary(value) {
  const tokens = value.split(/[\s'"`{},()[\];]+/).filter(Boolean);
  let hasBg = false;
  let hasInk = false;
  for (const token of tokens) {
    if (ACCENT_BG_RE.test(token)) hasBg = true;
    if (INK_TOKENS.has(token)) hasInk = true;
  }
  return hasBg && hasInk;
}

function splitTopLevel(str, sep) {
  const parts = [];
  let depth = 0;
  let inStr = null;
  let start = 0;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (inStr) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') inStr = ch;
    else if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') depth -= 1;
    else if (depth === 0 && ch === sep) {
      parts.push(str.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(str.slice(start));
  return parts;
}

function extractLiterals(jsExpr) {
  const out = [];
  const re = /(['"`])((?:\\.|(?!\1)[\s\S])*?)\1/g;
  let match;
  while ((match = re.exec(jsExpr))) out.push(match[2]);
  return out.join(' ');
}

function branchesOf(jsExpr) {
  const qParts = splitTopLevel(jsExpr.trim(), '?');
  if (qParts.length >= 2) {
    const rest = qParts.slice(1).join('?');
    const colonParts = splitTopLevel(rest, ':');
    if (colonParts.length >= 2) {
      return [
        ...branchesOf(colonParts[0]),
        ...branchesOf(colonParts.slice(1).join(':')),
      ];
    }
  }
  return [extractLiterals(jsExpr)];
}

function evaluateClassNameExpr(expr) {
  const trimmed = expr.trim();
  if (trimmed.startsWith('`') && trimmed.endsWith('`')) {
    const inner = trimmed.slice(1, -1);
    let staticText = '';
    const dynBranches = [];
    let i = 0;
    while (i < inner.length) {
      if (inner[i] === '\\') { i += 2; continue; }
      if (inner[i] === '$' && inner[i + 1] === '{') {
        let depth = 1;
        let j = i + 2;
        let inStr = null;
        while (j < inner.length && depth > 0) {
          const ch = inner[j];
          if (inStr) {
            if (ch === '\\') { j += 2; continue; }
            if (ch === inStr) inStr = null;
          } else if (ch === '"' || ch === "'" || ch === '`') inStr = ch;
          else if (ch === '{') depth += 1;
          else if (ch === '}') depth -= 1;
          j += 1;
        }
        dynBranches.push(branchesOf(inner.slice(i + 2, j - 1)));
        i = j;
      } else {
        staticText += inner[i];
        i += 1;
      }
    }
    const results = [staticText];
    for (const branches of dynBranches) {
      for (const branch of branches) results.push(`${staticText} ${branch}`);
    }
    if (dynBranches.length === 2) {
      for (const a of dynBranches[0]) {
        for (const b of dynBranches[1]) results.push(`${staticText} ${a} ${b}`);
      }
    }
    return results;
  }
  return branchesOf(trimmed);
}

function violationsIn(rawSource, file) {
  const source = maskComments(rawSource);
  const violations = new Map();
  const coveredSpans = [];

  // 1. Scan every className="..." / className='...' / className={...} expression
  //    so split literals and JSX files with prose apostrophes are always checked.
  const attrRe = /\bclassName\s*=\s*/g;
  let match;
  while ((match = attrRe.exec(source))) {
    const start = match.index + match[0].length;
    const ch = source[start];
    if (ch === '"' || ch === "'") {
      let i = start + 1;
      while (i < source.length && source[i] !== ch) i += source[i] === '\\' ? 2 : 1;
      const expr = source.slice(start + 1, i);
      coveredSpans.push([start, i + 1]);
      if (isHardcodedPrimary(expr)) {
        const ln = lineOf(source, match.index);
        if (!violations.has(ln)) violations.set(ln, expr.trim());
      }
    } else if (ch === '{') {
      let depth = 1;
      let i = start + 1;
      let inStr = null;
      while (i < source.length && depth > 0) {
        const c = source[i];
        if (inStr) {
          if (c === '\\') { i += 2; continue; }
          if (c === inStr) inStr = null;
        } else if (c === '"' || c === "'" || c === '`') inStr = c;
        else if (c === '{') depth += 1;
        else if (c === '}') depth -= 1;
        i += 1;
      }
      coveredSpans.push([start, i]);
      const expr = source.slice(start + 1, i - 1);
      for (const candidate of evaluateClassNameExpr(expr)) {
        if (isHardcodedPrimary(candidate)) {
          const ln = lineOf(source, match.index);
          if (!violations.has(ln)) violations.set(ln, candidate.replace(/\s+/g, ' ').trim());
          break;
        }
      }
    }
  }

  // 2. Scan single-line string/template literals outside className attributes
  //    (catches class constants like TOOL_ACTIVE or variant maps).
  let offset = 0;
  for (const line of source.split('\n')) {
    const litRe = /(['"`])((?:\\.|(?!\1)[^\n])*?)\1/g;
    let lit;
    while ((lit = litRe.exec(line))) {
      const absIdx = offset + lit.index;
      if (coveredSpans.some(([s, e]) => absIdx >= s && absIdx < e)) continue;
      const val = lit[2];
      if (lit[1] === "'" && /[<>]/.test(val)) continue;
      if (isHardcodedPrimary(val)) {
        const ln = lineOf(source, absIdx);
        if (!violations.has(ln)) violations.set(ln, val.trim());
      }
    }
    offset += line.length + 1;
  }

  return [...violations.entries()].map(([ln, snip]) => `${file}:${ln} — "${snip}"`);
}

const findViolations = (file) =>
  violationsIn(readText(join(CLIENT_ROOT, file)), file);

describe('button vocabulary conventions', () => {
  const files = trackedSourceFiles(CLIENT_ROOT);

  it('scans a populated client tree', () => {
    expect(files.length).toBeGreaterThan(100);
  });

  it('flags bare, translucent, and split-literal bg-port-accent + text-white/text-port-bg pairs', () => {
    const flagged = (markup) => violationsIn(markup, 'probe.jsx').length;
    expect(flagged('<button className="bg-port-accent hover:bg-port-accent/90 text-white">Save</button>')).toBe(1);
    expect(flagged('<button className="text-white px-3 hover:bg-blue-600 bg-port-accent">Save</button>')).toBe(1);
    expect(flagged('<button className="rounded bg-port-accent px-3 text-port-bg">Save</button>')).toBe(1);
    expect(flagged('<button className="bg-port-accent/80 text-white">Save</button>')).toBe(1);
    expect(flagged('<button className="bg-port-accent/20 text-white">Tab</button>')).toBe(1);
    expect(flagged('<button className="bg-port-accent/10 text-port-bg">Chip</button>')).toBe(1);
    expect(flagged('<button className={`px-3 text-white ${active ? "bg-port-accent" : ""}`}>Save</button>')).toBe(1);
    expect(flagged('<button className={`px-3 text-white ${active ? "bg-port-accent/20" : ""}`}>Tab</button>')).toBe(1);
    expect(flagged('<p>You\'re ready</p><button className="bg-port-accent text-white">Go</button>')).toBe(1);
    expect(flagged('<button className="hover:bg-port-accent text-white">Save</button>')).toBe(0);
    expect(flagged('<button className="bg-port-accent text-port-on-accent">Save</button>')).toBe(0);
    expect(flagged('<button className="bg-port-accent/20 text-port-text">Tab</button>')).toBe(0);
    expect(flagged('<button className={`px-3 ${active ? "bg-port-accent/20 text-port-accent" : "text-white"}`}>Tab</button>')).toBe(0);
    expect(flagged('<button className="px-4 py-2 bg-port-accent text-white rounded-lg">Save</button>')).toBe(1);
    expect(flagged('<Link className={`inline-flex ${active ? "bg-port-accent text-white" : ""}`} />')).toBe(1);
    expect(flagged('<button className="port-btn port-btn-primary">Save</button>')).toBe(0);
    expect(violationsIn('// e.g. "bg-port-accent text-white"', 'probe.jsx')).toEqual([]);
  });

  it('rejects any file pairing bg-port-accent or bg-port-accent/* with text-white or text-port-bg', () => {
    const violations = files.flatMap((file) => findViolations(file));
    expect(
      violations,
      'Use `.port-btn .port-btn-primary` (buttons), `text-port-on-accent` (solid accent badges/toggles), or `text-port-text` (low-opacity tints) '
      + 'instead of pairing `bg-port-accent` / `bg-port-accent/*` with `text-white`/`text-port-bg` (see docs/UX_DESIGN_GUIDE.md).',
    ).toEqual([]);
  });

  it('keeps .port-btn-primary and .port-studio-btn-primary on the theme elevation and Wizardry sheen of bg-port-accent', () => {
    const css = readBundledCss(join(CLIENT_ROOT, 'src/index.css'));
    expect(css).toMatch(/html\[data-port-theme\] :is\(\.bg-port-accent, \.port-btn-primary, \.port-studio-btn-primary\) \{\s*box-shadow: var\(--port-shadow-interactive\)/);
    const wizardry = readText(join(CLIENT_ROOT, 'src/styles/themes/wizardry.css'));
    expect(wizardry).toMatch(/html\[data-port-theme-family="wizardry"\] :is\(\.bg-port-accent, \.port-btn-primary, \.port-studio-btn-primary\) \{\s*background-image: linear-gradient/);
  });

  it('keeps .port-studio-btn intact across studio views as an alias of .port-btn', () => {
    const studioFiles = files.filter((file) => readText(join(CLIENT_ROOT, file)).includes('port-studio-btn'));
    expect(studioFiles.length).toBeGreaterThanOrEqual(12);
    const css = readBundledCss(join(CLIENT_ROOT, 'src/index.css'));
    expect(css).toMatch(/\.port-btn,\s*\.port-studio-btn\s*\{/);
    expect(css).toMatch(/\.port-btn-primary,\s*\.port-studio-btn-primary\s*\{/);
  });
});
