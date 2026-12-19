#!/usr/bin/env node
/** Report exported symbols with no importer outside their own test file. */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { isDirectlyInvoked } from '../lib/directInvocation.js';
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

function buildLastChangedMap(root, candidateFiles) {
  const dates = new Map();
  if (!candidateFiles.length) return dates;
  const remaining = new Set(candidateFiles);
  const CHUNK_SIZE = 100;
  for (let i = 0; i < candidateFiles.length; i += CHUNK_SIZE) {
    const chunk = candidateFiles.slice(i, i + CHUNK_SIZE);
    let out;
    try {
      out = execFileSync('git', ['log', '--format=@@@%cI', '--name-only', '--', ...chunk], {
        cwd: root,
        encoding: 'utf8',
        maxBuffer: 32 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      continue;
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
      }
    }
  }
  return dates;
}

export function collectUnusedExports({
  root = REPO_ROOT,
  files = null,
  skipDays = DEFAULT_SKIP_DAYS,
  now = Date.now(),
  getLastChanged = null,
} = {}) {
  const allFiles = (files ?? trackedFiles(root)).filter((file) => !isExcluded(file));
  const indexedFiles = allFiles.filter((file) => INDEXED_FILE.test(file));
  const sourceFiles = indexedFiles.filter((file) => SOURCE_FILE.test(file) && !TEST_OR_FIXTURE.test(file));

  const idToFiles = new Map();
  const sources = new Map();
  for (const file of indexedFiles) {
    let text;
    try {
      text = readFileSync(join(root, file), 'utf8');
    } catch {
      continue;
    }
    if (SOURCE_FILE.test(file) && !TEST_OR_FIXTURE.test(file)) {
      sources.set(file, text);
    }
    const seenInFile = new Set();
    for (const match of text.matchAll(IDENTIFIER_RE)) {
      const id = match[0];
      if (seenInFile.has(id)) continue;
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
    const exports = extractNamedExports(source);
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
      candidates.push({
        file,
        line,
        name,
        reason: hasOwnTestUser ? 'own test only' : 'unused in own file',
      });
    }
  }

  const candidateFiles = [...new Set(candidates.map((c) => c.file))];
  const batchedDates = getLastChanged ? null : buildLastChangedMap(root, candidateFiles);
  const cutoffMs = now - skipDays * DAY_MS;
  const findings = [];
  let skippedRecent = 0;

  for (const candidate of candidates) {
    const iso = getLastChanged ? getLastChanged(candidate.file) : (batchedDates.get(candidate.file) ?? null);
    const ms = iso ? Date.parse(iso) : Number.NaN;
    if (skipDays > 0 && Number.isFinite(ms) && ms >= cutoffMs) {
      skippedRecent += 1;
      continue;
    }
    findings.push({
      ...candidate,
      lastChanged: iso ? iso.slice(0, 10) : 'unknown',
    });
  }

  findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.name.localeCompare(b.name));
  const ownTestOnly = findings.filter((f) => f.reason === 'own test only').length;
  const unusedInOwnFile = findings.length - ownTestOnly;

  return {
    skipDays,
    total: findings.length,
    ownTestOnly,
    unusedInOwnFile,
    skippedRecent,
    findings,
  };
}

export function formatUnusedExports(report) {
  const lines = report.findings.map(
    ({ file, line, name, reason, lastChanged }) => `${file}:${line} ${name} — ${reason} — last changed ${lastChanged}`,
  );
  lines.push(
    `Total: ${report.total} unused exports (${report.ownTestOnly} own test only, ${report.unusedInOwnFile} unused in own file; ${report.skippedRecent} skipped within ${report.skipDays} days)`,
  );
  return lines.join('\n');
}

if (isDirectlyInvoked(import.meta.url)) {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        json: { type: 'boolean' },
        'skip-days': { type: 'string', default: String(DEFAULT_SKIP_DAYS) },
        help: { type: 'boolean' },
      },
    }));
  } catch {
    console.error('Expected --json, --skip-days <integer>, or --help.');
    process.exitCode = 1;
  }

  if (values?.help) {
    console.log('Unused exports audit: --json, --skip-days <days> (default 7)');
  } else if (values) {
    const skipDays = Number(values['skip-days']);
    if (!/^\d+$/.test(values['skip-days']) || !Number.isSafeInteger(skipDays)) {
      console.error('Expected --skip-days <non-negative integer>.');
      process.exitCode = 1;
    } else {
      const report = collectUnusedExports({ skipDays });
      console.log(values.json ? JSON.stringify(report, null, 2) : formatUnusedExports(report));
    }
  }
}
