#!/usr/bin/env node
/** Report exported symbols with no importer outside their own test file, classified by own-file use. */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { isDirectlyInvoked } from '../lib/directInvocation.js';
import { areasForFile } from '../../server/lib/featureAreas.js';
import { REPO_ROOT, trackedFiles } from '../lib/guardCorpus.js';

const DAY_MS = 86_400_000;
const DEFAULT_SKIP_DAYS = 7;
const SOURCE_FILE = /\.(js|jsx|mjs)$/;
const INDEXED_FILE = /\.(js|jsx|mjs|cjs|ts|tsx)$/;
const TEST_OR_FIXTURE = /\.(test|spec|fixture|testFixtures)\.|\/(__tests__|__mocks__|fixtures|__fixtures__)\//;
const EXCLUDED_PREFIXES = ['lib/slashdo/', 'node_modules/', 'dist/', 'data/'];
const IDENTIFIER_RE = /\b[A-Za-z_$][A-Za-z0-9_$]*\b/g;

function isExcluded(file) {
  return EXCLUDED_PREFIXES.some((prefix) => file.startsWith(prefix));
}

function isOwnTestFile(sourceFile, candidateFile) {
  if (!TEST_OR_FIXTURE.test(candidateFile)) return false;
  if (dirname(sourceFile) !== dirname(candidateFile)) return false;
  const stem = sourceFile.replace(SOURCE_FILE, '');
  return candidateFile.startsWith(`${stem}.test.`) || candidateFile.startsWith(`${stem}.spec.`);
}

/** Extract named exports with 1-based line numbers from JS/JSX source. */
export function extractNamedExports(source) {
  const results = [];
  const seen = new Set();
  const lines = source.split('\n');

  const add = (name, line) => {
    if (!name || name === 'default' || seen.has(name)) return;
    seen.add(name);
    results.push({ name, line });
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const decl = line.match(/^\s*export\s+(?:async\s+)?(?:function\*?|const|let|var|class)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/);
    if (decl) {
      add(decl[1], i + 1);
      continue;
    }
    const ns = line.match(/^\s*export\s+\*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/);
    if (ns) {
      add(ns[1], i + 1);
      continue;
    }
    const braceStart = line.match(/^\s*export\s*\{(.*)$/);
    if (braceStart) {
      let body = braceStart[1];
      let endIdx = i;
      while (!body.includes('}') && endIdx + 1 < lines.length) {
        endIdx += 1;
        body += `\n${lines[endIdx]}`;
      }
      const beforeClose = body.slice(0, body.indexOf('}') === -1 ? body.length : body.indexOf('}'));
      const blockLines = beforeClose.split('\n');
      for (let j = 0; j < blockLines.length; j++) {
        const cleaned = blockLines[j].replace(/\/\/.*$/, '').replace(/\/\*.*?\*\//g, '');
        for (const part of cleaned.split(',')) {
          const trimmed = part.trim();
          if (!trimmed) continue;
          const asMatch = trimmed.match(/^(?:[A-Za-z_$][A-Za-z0-9_$]*)\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/);
          if (asMatch) {
            add(asMatch[1], i + j + 1);
          } else if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(trimmed)) {
            add(trimmed, i + j + 1);
          }
        }
      }
      i = endIdx;
    }
  }

  return results;
}

/**
 * One global `git log` pass resolves every candidate's newest commit date. With `sinceMs` the walk is bounded to
 * that window, so files untouched since then stay unresolved (they are older than the window by construction).
 */
function buildLastChangedMap(root, candidateFiles, sinceMs = null) {
  const dates = new Map();
  if (!candidateFiles.length) return dates;
  const remaining = new Set(candidateFiles);
  const args = ['log', '--no-renames', '--format=@@@%cI', '--name-only'];
  if (sinceMs !== null) args.push(`--since=${new Date(sinceMs).toISOString()}`);
  let out;
  try {
    out = execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return dates;
  }
  let currentIso = null;
  for (const rawLine of out.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('@@@')) {
      currentIso = line.slice(3);
    } else if (currentIso && remaining.has(line)) {
      dates.set(line, currentIso);
      remaining.delete(line);
      if (!remaining.size) break;
    }
  }
  return dates;
}

const DECLARATION_EXPORT = /^\s*export\s+(?:async\s+)?(?:function\*?|const|let|var|class)\s/;
const TEST_HOOK_NAME = /^_.*TestHooks$|^__.*ForTests$/;
const DEAD_REASONS = new Set(['dead', 'own test only (dead in source)']);

const stripComments = (source) => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

function countIdentifier(text, name) {
  let count = 0;
  for (const match of text.matchAll(IDENTIFIER_RE)) if (match[0] === name) count += 1;
  return count;
}

/** True when `name` is used in its own file beyond the declaration and export mention (comments ignored). */
function isReferencedInOwnFile(strippedSource, exportLine, name) {
  const total = countIdentifier(strippedSource, name);
  if (DECLARATION_EXPORT.test(exportLine)) return total > 1;
  // `export { name }` mentions the name once and its declaration elsewhere; `export { local as name }` has no local declaration of `name`.
  const aliased = new RegExp(`\\bas\\s+${name.replaceAll('$', '\\$')}\\b`).test(strippedSource);
  return total > (aliased ? 1 : 2);
}

function classify({ hasOwnTestUser, referencedInOwnFile }) {
  if (hasOwnTestUser) return referencedInOwnFile ? 'own test only' : 'own test only (dead in source)';
  return referencedInOwnFile ? 'internal only' : 'dead';
}

export function collectUnusedExports({
  root = REPO_ROOT,
  files = null,
  skipDays = DEFAULT_SKIP_DAYS,
  now = Date.now(),
  getLastChanged = null,
  deadOnly = false,
  includeTestHooks = false,
  area = null,
  pathPrefix = null,
  dates = false,
} = {}) {
  const allFiles = (files ?? trackedFiles(root)).filter((file) => !isExcluded(file));
  const indexedFiles = allFiles.filter((file) => INDEXED_FILE.test(file));
  const sourceFiles = indexedFiles.filter((file) => SOURCE_FILE.test(file) && !TEST_OR_FIXTURE.test(file));

  const texts = new Map();
  for (const file of indexedFiles) {
    try {
      texts.set(file, readFileSync(join(root, file), 'utf8'));
    } catch {
      // Unreadable file: treated as absent.
    }
  }

  // Only exported names can be candidates, so index just those identifiers instead of every token in the repo.
  const exportsByFile = new Map();
  const exportedNames = new Set();
  const sources = new Map();
  for (const file of sourceFiles) {
    const text = texts.get(file);
    if (text === undefined) continue;
    sources.set(file, text);
    const exports = extractNamedExports(text);
    exportsByFile.set(file, exports);
    for (const { name } of exports) exportedNames.add(name);
  }

  const idToFiles = new Map();
  for (const [file, text] of texts) {
    const seenInFile = new Set();
    for (const id of text.match(IDENTIFIER_RE) ?? []) {
      if (!exportedNames.has(id) || seenInFile.has(id)) continue;
      seenInFile.add(id);
      let bucket = idToFiles.get(id);
      if (!bucket) {
        bucket = new Set();
        idToFiles.set(id, bucket);
      }
      bucket.add(file);
    }
  }

  const candidates = [];
  for (const file of sourceFiles) {
    const source = sources.get(file);
    if (!source) continue;
    if (pathPrefix && !file.startsWith(pathPrefix)) continue;
    if (area && !areasForFile(file).some((entry) => entry.id === area)) continue;
    const exports = exportsByFile.get(file);
    const strippedSource = stripComments(source);
    const sourceLines = source.split('\n');
    for (const { name, line } of exports) {
      const users = idToFiles.get(name);
      let hasExternalUser = false;
      let hasOwnTestUser = false;
      if (users) {
        for (const userFile of users) {
          if (userFile === file) continue;
          if (isOwnTestFile(file, userFile)) {
            hasOwnTestUser = true;
          } else {
            hasExternalUser = true;
            break;
          }
        }
      }
      if (hasExternalUser) continue;
      const reason = classify({
        hasOwnTestUser,
        referencedInOwnFile: isReferencedInOwnFile(strippedSource, sourceLines[line - 1] ?? '', name),
      });
      if (deadOnly && !DEAD_REASONS.has(reason)) continue;
      if (deadOnly && !includeTestHooks && TEST_HOOK_NAME.test(name)) continue;
      candidates.push({ file, line, name, reason });
    }
  }

  const candidateFiles = [...new Set(candidates.map((c) => c.file))];
  const cutoffMs = now - skipDays * DAY_MS;
  // Without --dates only the skip window matters, so a bounded (or no) git walk is enough.
  const needsGit = !getLastChanged && (dates || skipDays > 0);
  const batchedDates = needsGit ? buildLastChangedMap(root, candidateFiles, dates ? null : cutoffMs) : new Map();
  const findings = [];
  let skippedRecent = 0;
  const skippedFiles = new Set();

  for (const candidate of candidates) {
    const iso = getLastChanged ? getLastChanged(candidate.file) : (batchedDates.get(candidate.file) ?? null);
    const ms = iso ? Date.parse(iso) : Number.NaN;
    if (skipDays > 0 && Number.isFinite(ms) && ms >= cutoffMs) {
      skippedRecent += 1;
      skippedFiles.add(candidate.file);
      continue;
    }
    findings.push({
      ...candidate,
      lastChanged: iso ? iso.slice(0, 10) : 'unknown',
    });
  }

  findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.name.localeCompare(b.name));
  const counts = {};
  for (const { reason } of findings) counts[reason] = (counts[reason] ?? 0) + 1;

  return {
    skipDays,
    total: findings.length,
    counts,
    skippedRecent,
    skippedRecentFiles: skippedFiles.size,
    findings,
  };
}

export function formatUnusedExports(report) {
  const lines = report.findings.map(({ file, line, name, reason, lastChanged }) => {
    const suffix = lastChanged === 'unknown' ? '' : ` — last changed ${lastChanged}`;
    return `${file}:${line} ${name} — ${reason}${suffix}`;
  });
  const breakdown = Object.entries(report.counts).map(([reason, count]) => `${count} ${reason}`).join(', ');
  lines.push(`Total: ${report.total} unused exports (${breakdown || 'none'}; ${report.skippedRecent} in ${report.skippedRecentFiles} files skipped for changing within ${report.skipDays} days)`);
  return lines.join('\n');
}

if (isDirectlyInvoked(import.meta.url)) {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        json: { type: 'boolean' },
        'skip-days': { type: 'string', default: String(DEFAULT_SKIP_DAYS) },
        'dead-only': { type: 'boolean' },
        'include-test-hooks': { type: 'boolean' },
        dates: { type: 'boolean' },
        area: { type: 'string' },
        path: { type: 'string' },
        help: { type: 'boolean' },
      },
    }));
  } catch {
    console.error('Expected --json, --skip-days <integer>, --dead-only, --include-test-hooks, --dates, --area <id>, --path <prefix>, or --help.');
    process.exitCode = 1;
  }

  if (values?.help) {
    console.log('Unused exports audit: --json, --skip-days <days> (default 7), --dead-only, --include-test-hooks, --dates (last-changed for every finding), --area <feature-area id>, --path <repo-relative prefix>');
  } else if (values) {
    const skipDays = Number(values['skip-days']);
    if (!/^\d+$/.test(values['skip-days']) || !Number.isSafeInteger(skipDays)) {
      console.error('Expected --skip-days <non-negative integer>.');
      process.exitCode = 1;
    } else {
      const report = collectUnusedExports({
        skipDays,
        deadOnly: values['dead-only'],
        includeTestHooks: values['include-test-hooks'],
        dates: values.dates,
        area: values.area,
        pathPrefix: values.path,
      });
      console.log(values.json ? JSON.stringify(report, null, 2) : formatUnusedExports(report));
    }
  }
}
