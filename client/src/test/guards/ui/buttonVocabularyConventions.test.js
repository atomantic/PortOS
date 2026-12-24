/**
 * Rule:
 *   1. No className literal or expression pairing `bg-port-accent` or `bg-port-accent/*` with `text-white`, `text-black`, or `text-port-bg` (adjacent or split across literals in the same expression, any order) under `client/src/`. Hardcoded ink breaks contrast across PortOS's 12 dark/light/neon themes.
 *   2. No `<button>` element with unconditional `bg-port-accent` or `bg-port-accent/*` outside `.port-btn*` / `.port-studio-btn*` (toggles with `aria-pressed`/`aria-selected`/`aria-checked` or `role="tab|radio|switch"` and ternary active-state branches are excluded).
 *   3. No unaliased `bg-slate-950`, `bg-zinc-950`, `bg-gray-950`, or `bg-neutral-950` (including opacity suffixes like `/40`) dark-only neutral surfaces in `client/src/`, while `legacyThemeAliases.css` retains fallback mappings for legacy panels.
 * Fix: Use `.port-btn .port-btn-primary` (or `.port-btn-secondary`, `.port-btn-tint`, `.port-btn-danger`, `.port-studio-btn*`) so button ink reads `--port-on-accent` / `--port-text`, and use semantic `bg-port-bg` / `bg-port-card` tokens for surfaces.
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
const INK_TOKENS = new Set(['text-white', 'text-black', 'text-port-bg']);
const PORT_BTN_RE = /^port-(?:studio-)?btn\b/;
const TOGGLE_ATTR_RE = /\b(?:aria-pressed|aria-selected|aria-checked)\b|role=["'](?:tab|radio|switch)["']/;
const NEUTRAL_950_RE = /(?<![\w:-])bg-(?:slate|zinc|gray|neutral)-950(?:\/\d+)?(?![\w/-])/g;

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

function staticPortionOfTemplate(tpl) {
  let out = '';
  let i = 0;
  while (i < tpl.length) {
    if (tpl[i] === '\\') { i += 2; continue; }
    if (tpl[i] === '$' && tpl[i + 1] === '{') {
      let depth = 1;
      let j = i + 2;
      let inStr = null;
      while (j < tpl.length && depth > 0) {
        const ch = tpl[j];
        if (inStr) {
          if (ch === '\\') { j += 2; continue; }
          if (ch === inStr) inStr = null;
        } else if (ch === '"' || ch === "'" || ch === '`') inStr = ch;
        else if (ch === '{') depth += 1;
        else if (ch === '}') depth -= 1;
        j += 1;
      }
      out += ' ';
      i = j;
    } else {
      out += tpl[i];
      i += 1;
    }
  }
  return out;
}

function handCodedAccentButtonViolationsIn(rawSource, file) {
  const source = maskComments(rawSource);
  const violations = [];
  let idx = 0;
  while ((idx = source.indexOf('<button', idx)) !== -1) {
    const nextCh = source[idx + 7];
    if (nextCh && /[a-zA-Z0-9_-]/.test(nextCh)) { idx += 7; continue; }
    let i = idx + 7;
    let depth = 0;
    let inStr = null;
    while (i < source.length) {
      const c = source[i];
      if (inStr) {
        if (c === '\\') { i += 2; continue; }
        if (c === inStr) inStr = null;
      } else if (c === '"' || c === "'" || c === '`') inStr = c;
      else if (c === '{') depth += 1;
      else if (c === '}') depth -= 1;
      else if (c === '>' && depth === 0) break;
      i += 1;
    }
    const tag = source.slice(idx, i + 1);
    if (!TOGGLE_ATTR_RE.test(tag)) {
      const attrMatch = tag.match(/\bclassName\s*=\s*/);
      if (attrMatch) {
        const start = attrMatch.index + attrMatch[0].length;
        const ch = tag[start];
        let staticCls = '';
        if (ch === '"' || ch === "'") {
          let k = start + 1;
          while (k < tag.length && tag[k] !== ch) k += tag[k] === '\\' ? 2 : 1;
          staticCls = tag.slice(start + 1, k);
        } else if (ch === '{') {
          let d = 1;
          let k = start + 1;
          let s = null;
          while (k < tag.length && d > 0) {
            const c = tag[k];
            if (s) {
              if (c === '\\') { k += 2; continue; }
              if (c === s) s = null;
            } else if (c === '"' || c === "'" || c === '`') s = c;
            else if (c === '{') d += 1;
            else if (c === '}') d -= 1;
            k += 1;
          }
          const expr = tag.slice(start + 1, k - 1).trim();
          if (expr.startsWith('`') && expr.endsWith('`')) {
            staticCls = staticPortionOfTemplate(expr.slice(1, -1));
          }
        }
        const tokens = staticCls.trim().split(/\s+/).filter(Boolean);
        const hasPortBtn = tokens.some((t) => PORT_BTN_RE.test(t));
        const hasAccentBg = tokens.some((t) => ACCENT_BG_RE.test(t));
        if (hasAccentBg && !hasPortBtn) {
          const ln = lineOf(source, idx);
          violations.push(`${file}:${ln} — "${staticCls.replace(/\s+/g, ' ').trim()}"`);
        }
      }
    }
    idx = i + 1;
  }
  return violations;
}

function unaliasedNeutral950ViolationsIn(rawSource, file) {
  const source = maskComments(rawSource);
  const violations = new Map();
  let match;
  NEUTRAL_950_RE.lastIndex = 0;
  while ((match = NEUTRAL_950_RE.exec(source))) {
    const ln = lineOf(source, match.index);
    if (!violations.has(ln)) violations.set(ln, match[0]);
  }
  return [...violations.entries()].map(([ln, token]) => `${file}:${ln} — "${token}"`);
}

describe('button vocabulary conventions', () => {
  const files = trackedSourceFiles(CLIENT_ROOT);

  it('scans a populated client tree', () => {
    expect(files.length).toBeGreaterThan(100);
  });

  it('flags bare, translucent, and split-literal bg-port-accent + text-white/text-black/text-port-bg pairs', () => {
    const flagged = (markup) => violationsIn(markup, 'probe.jsx').length;
    expect(flagged('<button className="bg-port-accent hover:bg-port-accent/90 text-white">Save</button>')).toBe(1);
    expect(flagged('<button className="text-white px-3 hover:bg-blue-600 bg-port-accent">Save</button>')).toBe(1);
    expect(flagged('<button className="rounded bg-port-accent px-3 text-port-bg">Save</button>')).toBe(1);
    expect(flagged('<button className="rounded bg-port-accent px-3 text-black">Save</button>')).toBe(1);
    expect(flagged('<button className="bg-port-accent/80 text-white">Save</button>')).toBe(1);
    expect(flagged('<button className="bg-port-accent/20 text-white">Tab</button>')).toBe(1);
    expect(flagged('<button className="bg-port-accent/20 text-black">Tab</button>')).toBe(1);
    expect(flagged('<button className="bg-port-accent/10 text-port-bg">Chip</button>')).toBe(1);
    expect(flagged('<button className={`px-3 text-white ${active ? "bg-port-accent" : ""}`}>Save</button>')).toBe(1);
    expect(flagged('<button className={`px-3 text-black ${active ? "bg-port-accent" : ""}`}>Save</button>')).toBe(1);
    expect(flagged('<button className={`px-3 text-white ${active ? "bg-port-accent/20" : ""}`}>Tab</button>')).toBe(1);
    expect(flagged('<p>You\'re ready</p><button className="bg-port-accent text-white">Go</button>')).toBe(1);
    expect(flagged('<button className="hover:bg-port-accent text-white">Save</button>')).toBe(0);
    expect(flagged('<button className="bg-port-accent text-port-on-accent">Save</button>')).toBe(0);
    expect(flagged('<button className="bg-port-accent/20 text-port-text">Tab</button>')).toBe(0);
    expect(flagged('<button className={`px-3 ${active ? "bg-port-accent/20 text-port-accent" : "text-white"}`}>Tab</button>')).toBe(0);
    expect(flagged('<button className="px-4 py-2 bg-port-accent text-white rounded-lg">Save</button>')).toBe(1);
    expect(flagged('<Link className={`inline-flex ${active ? "bg-port-accent text-white" : ""}`} />')).toBe(1);
    expect(flagged('<Link className="inline-flex bg-port-accent text-black" />')).toBe(1);
    expect(flagged('<button className="port-btn port-btn-primary">Save</button>')).toBe(0);
    expect(violationsIn('// e.g. "bg-port-accent text-white"', 'probe.jsx')).toEqual([]);
  });

  it('rejects any file pairing bg-port-accent or bg-port-accent/* with text-white, text-black, or text-port-bg', () => {
    const violations = files.flatMap((file) => findViolations(file));
    expect(
      violations,
      'Use `.port-btn .port-btn-primary` (buttons), `text-port-on-accent` (solid accent badges/toggles), or `text-port-text` (low-opacity tints) '
      + 'instead of pairing `bg-port-accent` / `bg-port-accent/*` with `text-white`/`text-black`/`text-port-bg` (see docs/UX_DESIGN_GUIDE.md).',
    ).toEqual([]);
  });

  it('flags hand-coded bg-port-accent buttons outside .port-btn* / .port-studio-btn*', () => {
    const flagged = (markup) => handCodedAccentButtonViolationsIn(markup, 'probe.jsx').length;
    expect(flagged('<button className="px-4 py-2 bg-port-accent text-port-on-accent rounded-lg">Save</button>')).toBe(1);
    expect(flagged('<button className="px-3 py-1.5 bg-port-accent/20 text-port-accent rounded">Action</button>')).toBe(1);
    expect(flagged('<button className={`px-3 bg-port-accent text-port-on-accent ${extra}`}>Go</button>')).toBe(1);
    expect(flagged('<button className="port-btn port-btn-primary">Save</button>')).toBe(0);
    expect(flagged('<button className="port-btn port-btn-tint">Action</button>')).toBe(0);
    expect(flagged('<button className="port-studio-btn port-studio-btn-primary">Run</button>')).toBe(0);
    expect(flagged('<button className="hover:bg-port-accent">Hover</button>')).toBe(0);
    expect(flagged('<button aria-pressed={active} className={`px-3 ${active ? "bg-port-accent text-port-on-accent" : ""}`}>Tab</button>')).toBe(0);
    expect(flagged('<button className={`px-3 ${active ? "bg-port-accent text-port-on-accent" : ""}`}>Pill</button>')).toBe(0);
  });

  it('rejects hand-coded bg-port-accent buttons outside .port-btn* / .port-studio-btn*', () => {
    const violations = files.flatMap((file) =>
      handCodedAccentButtonViolationsIn(readText(join(CLIENT_ROOT, file)), file));
    expect(
      violations,
      'Use `.port-btn .port-btn-primary`, `.port-btn .port-btn-tint`, or `.port-studio-btn*` instead of hand-coding `bg-port-accent` on `<button>` elements (see docs/UX_DESIGN_GUIDE.md).',
    ).toEqual([]);
  });

  it('flags unaliased *-950 neutral dark surfaces in client sources', () => {
    const flagged = (markup) => unaliasedNeutral950ViolationsIn(markup, 'probe.jsx').length;
    expect(flagged('<div className="bg-slate-950 text-white" />')).toBe(1);
    expect(flagged('<div className="bg-zinc-950/40" />')).toBe(1);
    expect(flagged('const surface = "bg-gray-950";')).toBe(1);
    expect(flagged('const surface = "bg-neutral-950/80";')).toBe(1);
    expect(flagged('<div className="bg-port-bg" />')).toBe(0);
    expect(flagged('<div className="bg-port-card/40" />')).toBe(0);
    expect(flagged('// bg-slate-950')).toBe(0);
  });

  it('rejects unaliased *-950 neutral dark surfaces across client/src and aliases them in legacyThemeAliases.css', () => {
    const violations = files.flatMap((file) =>
      unaliasedNeutral950ViolationsIn(readText(join(CLIENT_ROOT, file)), file));
    expect(
      violations,
      'Use semantic `bg-port-bg` or `bg-port-card` tokens instead of dark-only `bg-{slate,zinc,gray,neutral}-950` surfaces.',
    ).toEqual([]);

    const css = readBundledCss(join(CLIENT_ROOT, 'src/index.css'));
    expect(css).toMatch(/html\[data-port-theme\] :is\([^)]*\.bg-gray-950[^)]*\.bg-zinc-950[^)]*\.bg-neutral-950[^)]*\.bg-slate-950[^)]*\)\s*\{\s*background-color: rgb\(var\(--port-bg\) \/ var\(--port-bg-alpha\)\) !important;/);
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
