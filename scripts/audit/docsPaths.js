#!/usr/bin/env node
/** Report missing repo-relative paths and npm scripts referenced in docs, skills, and AGENTS.md files. */
import { existsSync, readFileSync } from 'node:fs';
import { basename, join, posix } from 'node:path';
import { parseArgs } from 'node:util';
import { isDirectlyInvoked } from '../lib/directInvocation.js';
import { REPO_ROOT, trackedFiles } from '../lib/guardCorpus.js';

// Build output, runtime data and the lib/slashdo submodule are not tracked by this checkout (the submodule is
// empty in linked worktrees), so references into them cannot be checked here.
const EXCLUDED_PREFIXES = ['lib/slashdo/', 'node_modules/', 'dist/', 'client/dist/', 'data/'];
const REPO_ROOT_PREFIXES = [
  'server/',
  'client/',
  'scripts/',
  'docs/',
  'lib/',
  '.agents/',
  '.github/',
  'browser/',
  'data.reference/',
];
const PLACEHOLDER_RE = /[*<>[\]{}$…~]|(?:\.\.\.)|\b(?:foo|bar|baz|example|your-|YYYY|MM|DD|NNN)\b/i;

function isExcluded(file) {
  return EXCLUDED_PREFIXES.some((prefix) => file.startsWith(prefix));
}

function isTargetDoc(file) {
  if (isExcluded(file)) return false;
  if (file.startsWith('docs/') && file.endsWith('.md')) return true;
  if (file.startsWith('.agents/skills/') && file.endsWith('/SKILL.md')) return true;
  if (basename(file) === 'README.md') return true;
  return file === 'AGENTS.md' || file.endsWith('/AGENTS.md');
}

function readPackageScripts(root, relPath = 'package.json') {
  try {
    const pkg = JSON.parse(readFileSync(join(root, relPath), 'utf8'));
    return new Set(Object.keys(pkg.scripts ?? {}));
  } catch {
    return new Set();
  }
}

function normalizeCandidatePath(raw, docFile) {
  let cleaned = raw.trim().replace(/^['"]|['"]$/g, '');
  cleaned = cleaned.split('#')[0].split('?')[0];
  cleaned = cleaned.replace(/:\d+(?::\d+)?(?:-\d+)?$/, '');
  cleaned = cleaned.replace(/[),.;:]+$/, '');
  if (!cleaned || cleaned.startsWith('http://') || cleaned.startsWith('https://') || cleaned.startsWith('mailto:')) {
    return null;
  }
  if (PLACEHOLDER_RE.test(cleaned)) return null;

  if (cleaned.startsWith('./') || cleaned.startsWith('../')) {
    const resolved = posix.normalize(posix.join(posix.dirname(docFile), cleaned));
    if (resolved.startsWith('../') || resolved === '..') return null;
    return resolved.replace(/\/$/, '');
  }

  if (REPO_ROOT_PREFIXES.some((prefix) => cleaned.startsWith(prefix))) {
    const resolved = posix.normalize(cleaned);
    if (resolved.startsWith('../') || isExcluded(resolved)) return null;
    return resolved.replace(/\/$/, '');
  }

  return null;
}

export function collectDocsPathFindings({ root = REPO_ROOT, files = null } = {}) {
  const allFiles = (files ?? trackedFiles(root)).filter((file) => !isExcluded(file));
  const docFiles = allFiles.filter(isTargetDoc).sort();

  const basenameIndex = new Map();
  for (const file of allFiles) {
    const base = basename(file);
    let list = basenameIndex.get(base);
    if (!list) {
      list = [];
      basenameIndex.set(base, list);
    }
    list.push(file);
  }

  const rootScripts = readPackageScripts(root, 'package.json');
  const workspaceScripts = new Map([
    ['server', readPackageScripts(root, 'server/package.json')],
    ['client', readPackageScripts(root, 'client/package.json')],
  ]);

  const findings = [];

  for (const docFile of docFiles) {
    let content;
    try {
      content = readFileSync(join(root, docFile), 'utf8');
    } catch {
      continue;
    }

    const lines = content.split('\n');
    let inFence = false;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/^\s*```/.test(line)) {
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;

      const lineNo = i + 1;
      const seenOnLine = new Set();

      // 1. Check `npm run <script>` references (with optional --prefix <dir>).
      // Bare npm flags (`--silent`, `-s`) may precede the script name; `--prefix` takes a value and is handled below.
      for (const match of line.matchAll(/\bnpm\s+run\s+(?:-(?!-prefix\b)-?[A-Za-z][A-Za-z-]*\s+)*([A-Za-z0-9:_-]+)(?:\s+--prefix\s+([A-Za-z0-9_/-]+))?/g)) {
        const scriptName = match[1];
        const prefix = match[2] ?? null;
        if (PLACEHOLDER_RE.test(scriptName)) continue;
        const scriptSet = prefix ? (workspaceScripts.get(prefix) ?? readPackageScripts(root, `${prefix}/package.json`)) : rootScripts;
        if (!scriptSet.has(scriptName)) {
          const ref = prefix ? `npm run ${scriptName} --prefix ${prefix}` : `npm run ${scriptName}`;
          const key = `script:${ref}`;
          if (!seenOnLine.has(key)) {
            seenOnLine.add(key);
            findings.push({
              file: docFile,
              line: lineNo,
              kind: 'script',
              ref,
            });
          }
        }
      }

      // 2. Check markdown links `[label](target)` and inline code spans `` `...` ``.
      const rawCandidates = [];
      for (const match of line.matchAll(/\]\(([^)\s]+)\)/g)) {
        rawCandidates.push(match[1]);
      }
      for (const match of line.matchAll(/`([^`\n]+)`/g)) {
        const span = match[1].trim();
        // Extract path-like tokens from inline code spans (e.g. `node scripts/foo.js` or `server/lib/bar.js`).
        for (const token of span.split(/\s+/)) {
          if (REPO_ROOT_PREFIXES.some((prefix) => token.startsWith(prefix))) {
            rawCandidates.push(token);
          }
        }
      }

      for (const raw of rawCandidates) {
        const normalized = normalizeCandidatePath(raw, docFile);
        if (!normalized) continue;
        if (existsSync(join(root, normalized))) continue;
        // `lib/...` in a nested AGENTS.md is relative to that file's directory (for example `client/src/lib/formatters.js`).
        if (normalized.startsWith('lib/') && existsSync(join(root, posix.join(posix.dirname(docFile), normalized)))) continue;

        const key = `path:${normalized}`;
        if (seenOnLine.has(key)) continue;
        seenOnLine.add(key);

        const base = basename(normalized);
        const suggestions = (basenameIndex.get(base) ?? []).filter((candidate) => candidate !== normalized).slice(0, 3);
        findings.push({
          file: docFile,
          line: lineNo,
          kind: 'path',
          ref: normalized,
          ...(suggestions.length ? { didYouMean: suggestions } : {}),
        });
      }
    }
  }

  findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.ref.localeCompare(b.ref));
  const missingPaths = findings.filter((f) => f.kind === 'path').length;
  const missingScripts = findings.length - missingPaths;

  return {
    total: findings.length,
    missingPaths,
    missingScripts,
    findings,
  };
}

export function formatDocsPathFindings(report) {
  const lines = report.findings.map((finding) => {
    if (finding.kind === 'script') {
      return `${finding.file}:${finding.line} missing script: ${finding.ref}`;
    }
    const hint = finding.didYouMean?.length ? ` (did you mean: ${finding.didYouMean.join(', ')})` : '';
    return `${finding.file}:${finding.line} missing path: ${finding.ref}${hint}`;
  });
  lines.push(
    `Total: ${report.total} stale references (${report.missingPaths} missing paths, ${report.missingScripts} missing scripts)`,
  );
  return lines.join('\n');
}

if (isDirectlyInvoked(import.meta.url)) {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        json: { type: 'boolean' },
        help: { type: 'boolean' },
      },
    }));
  } catch {
    console.error('Expected --json or --help.');
    process.exitCode = 1;
  }

  if (values?.help) {
    console.log('Docs path and script audit: --json');
  } else if (values) {
    const report = collectDocsPathFindings();
    console.log(values.json ? JSON.stringify(report, null, 2) : formatDocsPathFindings(report));
  }
}
