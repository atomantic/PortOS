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

/**
 * Strip JS line comments (`//...`) and block/JSX comments (`/*...* /`, `{/*...* /}`)
 * while preserving newlines so reported line numbers stay exact.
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
      const quote = ch;
      // Look ahead on the same line for a matching closing quote; if none, it's prose (e.g. `don't`).
      let j = i + 1;
      let closed = false;
      while (j < n && source[j] !== '\n') {
        if (source[j] === '\\') { j += 2; continue; }
        if (source[j] === quote) { closed = true; break; }
        j += 1;
      }
      if (closed) {
        out += source.slice(i, j + 1);
        i = j + 1;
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
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Scan single-line string and template literals on a line, tracking nested `${...}`
 * expressions inside backtick templates so interpolated routes like
 * `` `/meatspace/genome/markers/${id}/notes` `` stay intact.
 */
function scanLineStrings(line) {
  const results = [];
  const n = line.length;
  let i = 0;

  while (i < n) {
    const ch = line[i];
    if (ch !== "'" && ch !== '"' && ch !== '`') {
      i += 1;
      continue;
    }

    const quote = ch;
    const start = i;
    i += 1;

    if (quote !== '`') {
      let closed = false;
      while (i < n) {
        if (line[i] === '\\') {
          i += 2;
          continue;
        }
        if (line[i] === quote) {
          closed = true;
          i += 1;
          break;
        }
        i += 1;
      }
      if (closed) {
        const raw = line.slice(start + 1, i - 1);
        results.push({ index: start, end: i, routeText: raw, copyText: raw });
      }
      continue;
    }

    // Backtick template literal: balance `${...}` including nested braces and inner quotes/templates.
    let routeText = '';
    let copyText = '';
    let closed = false;
    while (i < n) {
      if (line[i] === '\\') {
        routeText += line.slice(i, i + 2);
        copyText += line.slice(i, i + 2);
        i += 2;
        continue;
      }
      if (line[i] === '$' && line[i + 1] === '{') {
        i += 2;
        let depth = 1;
        while (i < n && depth > 0) {
          const c = line[i];
          if (c === '\\') {
            i += 2;
            continue;
          }
          if (c === "'" || c === '"') {
            const innerQuote = c;
            i += 1;
            while (i < n) {
              if (line[i] === '\\') { i += 2; continue; }
              if (line[i] === innerQuote) { i += 1; break; }
              i += 1;
            }
            continue;
          }
          if (c === '{') depth += 1;
          else if (c === '}') depth -= 1;
          i += 1;
        }
        routeText += '_';
        copyText += ' ';
        continue;
      }
      if (line[i] === '`') {
        closed = true;
        i += 1;
        break;
      }
      routeText += line[i];
      copyText += line[i];
      i += 1;
    }
    if (closed) {
      results.push({ index: start, end: i, routeText, copyText });
    }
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
  const cleaned = stripComments(source);
  const lines = cleaned.split(/\r?\n/);
  const segments = [];

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    const lineNumber = idx + 1;
    const trimmed = line.trim();
    if (!trimmed || IMPORT_EXPORT_RE.test(trimmed)) continue;

    // 1. Check string literals and template chunks on this line.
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
      !/^(?:const|let|var|function|return|if|else|for|while|switch|case|break|continue|throw|try|catch|finally|export|import)\b/.test(trimmed)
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
