#!/usr/bin/env node
/** Report exported symbols with no importer outside their own test file, classified by own-file use. */
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { isDirectlyInvoked } from '../lib/directInvocation.js';
import { areasForFile } from '../../server/lib/featureAreas.js';
import { REPO_ROOT, readText, trackedFiles } from '../lib/guardCorpus.js';

const DAY_MS = 86_400_000;
const DEFAULT_SKIP_DAYS = 7;
const SOURCE_FILE = /\.(js|jsx|mjs)$/;
const INDEXED_FILE = /\.(js|jsx|mjs|cjs|ts|tsx)$/;
const TEST_OR_FIXTURE = /\.(test|spec|fixture|testFixtures)\.|\/(__tests__|__mocks__|fixtures|__fixtures__)\//;
const EXCLUDED_PREFIXES = ['lib/slashdo/', 'node_modules/', 'dist/', 'data/'];
const IDENTIFIER_RE = /\b[A-Za-z_$][A-Za-z0-9_$]*\b/g;
const SIMPLE_WORD_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const REGEX_SCAN_LIMIT = 1500;
const GIT_GREP_NAME_LIMIT = 100;

const IS_ID_CHAR = new Uint8Array(128);
for (let c = 65; c <= 90; c += 1) IS_ID_CHAR[c] = 1;
for (let c = 97; c <= 122; c += 1) IS_ID_CHAR[c] = 1;
for (let c = 48; c <= 57; c += 1) IS_ID_CHAR[c] = 1;
IS_ID_CHAR[95] = 1; // _
IS_ID_CHAR[36] = 1; // $

function isIdentifierBoundary(text, pos, len) {
  if (pos > 0) {
    const prev = text.charCodeAt(pos - 1);
    if (prev < 128 && IS_ID_CHAR[prev]) return false;
  }
  const end = pos + len;
  if (end < text.length) {
    const next = text.charCodeAt(end);
    if (next < 128 && IS_ID_CHAR[next]) return false;
  }
  return true;
}

function tryReadText(root, file) {
  try {
    return readText(join(root, file));
  } catch {
    return undefined;
  }
}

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
  if (!source.includes('export')) return [];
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
    if (!line.includes('export')) continue;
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

// String and template literals are matched first and kept, so `//` or `/*` inside them
// cannot start a comment and hide a real use after them. Known limit: a backtick inside a
// regex literal opens a template that runs to the next backtick.
const stripComments = (source) => source.replace(
  /("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\[\s\S]|[^`\\])*`)|\/\*[\s\S]*?\*\/|\/\/.*$/gm,
  (_, literal) => literal ?? '',
);

function countIdentifier(text, name, stopAbove = Number.POSITIVE_INFINITY) {
  let count = 0;
  let idx = text.indexOf(name);
  const len = name.length;
  while (idx !== -1) {
    if (isIdentifierBoundary(text, idx, len)) {
      count += 1;
      if (count > stopAbove) return count;
    }
    idx = text.indexOf(name, idx + 1);
  }
  return count;
}

/** True when `name` is used in its own file beyond the declaration and export mention (comments ignored). */
function isReferencedInOwnFile(strippedSource, exportLine, name) {
  if (DECLARATION_EXPORT.test(exportLine)) return countIdentifier(strippedSource, name, 1) > 1;
  // `export { name }` mentions the name once and its declaration elsewhere; `export { local as name }` has no local declaration of `name`.
  const aliased = new RegExp(`\\bas\\s+${name.replaceAll('$', '\\$')}\\b`).test(strippedSource);
  const threshold = aliased ? 1 : 2;
  return countIdentifier(strippedSource, name, threshold) > threshold;
}

function classify({ hasOwnTestUser, referencedInOwnFile }) {
  if (hasOwnTestUser) return referencedInOwnFile ? 'own test only' : 'own test only (dead in source)';
  return referencedInOwnFile ? 'internal only' : 'dead';
}

function buildCandidateMatcher(names) {
  let allSimple = true;
  const parts = [];
  for (const name of names) {
    if (!SIMPLE_WORD_RE.test(name)) allSimple = false;
    parts.push(name.replaceAll('$', '\\$'));
  }
  const body = `(?:${parts.join('|')})`;
  return allSimple
    ? new RegExp(`\\b${body}\\b`, 'g')
    : new RegExp(`(?<![A-Za-z0-9_$])${body}(?![A-Za-z0-9_$])`, 'g');
}

function markCandidateReference(file, id, remainingByName, ownTestUsers, dropOwnTest) {
  const defs = remainingByName.get(id);
  if (!defs) return;
  for (const defFile of defs) {
    if (file === defFile) continue;
    if (isOwnTestFile(defFile, file)) {
      if (dropOwnTest) {
        defs.delete(defFile);
      } else {
        ownTestUsers.add(`${defFile}\0${id}`);
      }
    } else {
      defs.delete(defFile);
    }
  }
  if (defs.size === 0) remainingByName.delete(id);
}

function scanFilesForRemaining(fileList, getText, remainingByName, ownTestUsers, dropOwnTest) {
  if (remainingByName.size === 0 || fileList.length === 0) return;
  if (remainingByName.size <= REGEX_SCAN_LIMIT) {
    const matcher = buildCandidateMatcher(remainingByName.keys());
    for (const file of fileList) {
      if (remainingByName.size === 0) return;
      const text = getText(file);
      if (text === undefined) continue;
      matcher.lastIndex = 0;
      let match;
      while ((match = matcher.exec(text)) !== null) {
        const id = match[0];
        if (!remainingByName.has(id)) continue;
        if (!isIdentifierBoundary(text, match.index, id.length)) continue;
        markCandidateReference(file, id, remainingByName, ownTestUsers, dropOwnTest);
      }
    }
    return;
  }
  for (const file of fileList) {
    if (remainingByName.size === 0) return;
    const text = getText(file);
    if (text === undefined) continue;
    const seenInFile = new Set();
    for (const id of text.match(IDENTIFIER_RE) ?? []) {
      if (!remainingByName.has(id) || seenInFile.has(id)) continue;
      seenInFile.add(id);
      markCandidateReference(file, id, remainingByName, ownTestUsers, dropOwnTest);
    }
  }
}

function gitGrepMatchingFiles(root, names, excludePrefix = null) {
  const allSimple = names.every((name) => SIMPLE_WORD_RE.test(name));
  const args = ['grep', '-F', ...(allSimple ? ['-w'] : []), '-l'];
  for (const name of names) args.push('-e', name);
  if (excludePrefix) args.push('--', `:!${excludePrefix}`);
  try {
    const out = execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out.split('\n').filter(Boolean);
  } catch (error) {
    // `git grep` exits with status 1 when no files match.
    if (error?.status === 1) return [];
    return null;
  }
}

function topDirectoryPrefix(pathPrefix) {
  if (!pathPrefix) return null;
  const slash = pathPrefix.indexOf('/');
  return slash > 0 ? pathPrefix.slice(0, slash + 1) : null;
}

export function collectUnusedExports({
  root = REPO_ROOT,
  files = null,
  excludeFiles = null,
  skipDays = DEFAULT_SKIP_DAYS,
  now = Date.now(),
  getLastChanged = null,
  deadOnly = false,
  internalOnly = false,
  includeTestHooks = false,
  area = null,
  pathPrefix = null,
  dates = false,
} = {}) {
  const excludedSet = excludeFiles ? new Set(excludeFiles) : null;
  const allFiles = (files ?? trackedFiles(root)).filter((file) => !isExcluded(file) && !excludedSet?.has(file));
  const indexedFiles = allFiles.filter((file) => INDEXED_FILE.test(file));
  const sourceFiles = indexedFiles.filter((file) => SOURCE_FILE.test(file) && !TEST_OR_FIXTURE.test(file));
  const candidateSourceFiles = sourceFiles.filter((file) => {
    if (pathPrefix && !file.startsWith(pathPrefix)) return false;
    if (area && !areasForFile(file).some((entry) => entry.id === area)) return false;
    return true;
  });

  // Extract exports only from candidate source files and pre-filter by own-file usage when requested.
  const candidateTexts = new Map();
  const candidateRecords = [];
  const remainingByName = new Map();
  for (const file of candidateSourceFiles) {
    const text = tryReadText(root, file);
    if (text === undefined) continue;
    candidateTexts.set(file, text);
    const exports = extractNamedExports(text);
    if (exports.length === 0) continue;
    const precheckOwnFile = internalOnly || deadOnly;
    const strippedSource = precheckOwnFile ? stripComments(text) : null;
    const sourceLines = precheckOwnFile ? text.split('\n') : null;
    for (const { name, line } of exports) {
      if (deadOnly && !includeTestHooks && TEST_HOOK_NAME.test(name)) continue;
      let referencedInOwnFile = null;
      if (precheckOwnFile) {
        referencedInOwnFile = isReferencedInOwnFile(strippedSource, sourceLines[line - 1] ?? '', name);
        if (internalOnly && !referencedInOwnFile) continue;
        if (deadOnly && referencedInOwnFile) continue;
      }
      candidateRecords.push({ file, line, name, referencedInOwnFile });
      let defs = remainingByName.get(name);
      if (!defs) {
        defs = new Set();
        remainingByName.set(name, defs);
      }
      defs.add(file);
    }
  }

  const ownTestUsers = new Set();
  const getText = (file) => candidateTexts.get(file) ?? tryReadText(root, file);

  if (remainingByName.size > 0) {
    // Pass 1: already-loaded candidate files (zero extra disk reads).
    scanFilesForRemaining(candidateSourceFiles, getText, remainingByName, ownTestUsers, internalOnly);
  }

  if (remainingByName.size > 0) {
    const nearbyPrefix = topDirectoryPrefix(pathPrefix);
    const nearbyFiles = [];
    const distantFiles = [];
    for (const file of indexedFiles) {
      if (candidateTexts.has(file)) continue;
      if (nearbyPrefix && file.startsWith(nearbyPrefix)) {
        nearbyFiles.push(file);
      } else {
        distantFiles.push(file);
      }
    }

    // Pass 2: same top-level workspace as `pathPrefix` (resolves almost all local consumers).
    scanFilesForRemaining(nearbyFiles, getText, remainingByName, ownTestUsers, internalOnly);

    // Pass 3: remaining indexed files across the repo (targeted `git grep` when scanning tracked files).
    if (remainingByName.size > 0 && distantFiles.length > 0) {
      const canUseGitGrep = files === null && remainingByName.size <= GIT_GREP_NAME_LIMIT;
      const grepMatches = canUseGitGrep
        ? gitGrepMatchingFiles(root, [...remainingByName.keys()], nearbyPrefix)
        : null;
      if (grepMatches !== null) {
        const distantSet = new Set(distantFiles);
        const matchedDistant = grepMatches.filter((file) => distantSet.has(file));
        scanFilesForRemaining(matchedDistant, getText, remainingByName, ownTestUsers, internalOnly);
      } else {
        scanFilesForRemaining(distantFiles, getText, remainingByName, ownTestUsers, internalOnly);
      }
    }
  }

  const candidates = [];
  const strippedByFile = new Map();
  const linesByFile = new Map();
  for (const record of candidateRecords) {
    const defs = remainingByName.get(record.name);
    if (!defs?.has(record.file)) continue;
    let { referencedInOwnFile } = record;
    if (referencedInOwnFile === null) {
      const source = candidateTexts.get(record.file);
      let stripped = strippedByFile.get(record.file);
      if (stripped === undefined) {
        stripped = stripComments(source);
        strippedByFile.set(record.file, stripped);
      }
      let sourceLines = linesByFile.get(record.file);
      if (sourceLines === undefined) {
        sourceLines = source.split('\n');
        linesByFile.set(record.file, sourceLines);
      }
      referencedInOwnFile = isReferencedInOwnFile(stripped, sourceLines[record.line - 1] ?? '', record.name);
    }
    const reason = classify({
      hasOwnTestUser: ownTestUsers.has(`${record.file}\0${record.name}`),
      referencedInOwnFile,
    });
    if (internalOnly && reason !== 'internal only') continue;
    if (deadOnly && !DEAD_REASONS.has(reason)) continue;
    if (deadOnly && !includeTestHooks && TEST_HOOK_NAME.test(record.name)) continue;
    candidates.push({ file: record.file, line: record.line, name: record.name, reason });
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
