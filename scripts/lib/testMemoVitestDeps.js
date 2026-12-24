/** Read and write Vitest selections, results and dependency records. */

import { createHash } from 'node:crypto';
import * as nodeFs from 'node:fs';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as nodePath from 'node:path';
import { join, relative, sep } from 'node:path';
import { TEST_SCOPES, toRepoPath, toWorkspacePath, workspaceOf } from './workspaceTests.js';
import { uniqueSorted } from './ciPlanRules.js';

const VIRTUAL_MODULE = /(?:^|\/)@vite\/|^\0|^virtual:/;

/**
 * Write the selection Vitest will read (`PORTOS_CI_TEST_SELECTION`). `include`
 * null keeps the config's globs (a full run with memo-excluded files).
 */
export function writeSelectionFile({ scope, include, exclude }) {
  const dir = mkdtempSync(join(tmpdir(), 'portos-test-selection-'));
  const path = join(dir, 'selection.json');
  writeFileSync(path, JSON.stringify({
    include: include === null ? null : include.map((test) => toWorkspacePath(scope, test)),
    exclude: exclude.map((test) => toWorkspacePath(scope, test)),
  }));
  return { dir, path };
}

/**
 * Per-file outcomes from Vitest's JSON report, including the names of skipped cases and what each failure says.
 * Any read or schema problem yields an empty list — nothing gets memoized.
 */
export function fileResultsFromReport(reportPath) {
  try {
    const report = JSON.parse(readFileSync(reportPath, 'utf8'));
    if (!Array.isArray(report?.testResults)) return [];
    return report.testResults.map((suite) => {
      const assertions = Array.isArray(suite.assertionResults) ? suite.assertionResults : [];
      // Summed test time per top-level describe: a structural guard runner's checks (#16996).
      const checks = {};
      const skipped = [];
      // The file's own message is the one of a failure outside its cases, such as an import that does not resolve.
      const failures = suite.message ? [{ name: '', message: String(suite.message) }] : [];
      let passed = 0;
      let failed = 0;
      for (const { ancestorTitles, duration, status, title, fullName, failureMessages } of assertions) {
        if (status === 'passed') passed++;
        else if (status === 'failed') {
          failed++;
          failures.push({ name: String(fullName ?? title), message: [failureMessages].flat().join('\n') });
        } else {
          // The JSON fullName joins titles with spaces. Vitest's pattern
          // matches the same titles joined by " > ".
          const name = typeof fullName === 'string' && fullName.length > 0
            && Array.isArray(ancestorTitles)
            && ancestorTitles.every(part => typeof part === 'string') && typeof title === 'string'
            ? [...ancestorTitles, title].join(' > ') : null;
          skipped.push(name);
        }
        if (Array.isArray(ancestorTitles) && ancestorTitles.length > 0 && Number.isFinite(duration)) {
          checks[ancestorTitles[0]] = (checks[ancestorTitles[0]] ?? 0) + duration;
        }
      }
      return { file: String(suite.name ?? ''), status: suite.status, durationMs: Number.isFinite(suite.endTime - suite.startTime) ? suite.endTime - suite.startTime : null, checks, passed, failed, skipped, failures };
    }).filter((result) => result.file);
  } catch {
    return [];
  }
}

/**
 * Files a run proved green. Its run-level report
 * (`scripts/vitestRunDiagnostics.js`) must show no unhandled error — a late
 * rejection after the last test still marks every file `passed` in the JSON
 * report — and either the process exited 0 and the run ended `passed`, or it
 * exited 1, ended `failed` and is `settled`: the process reached its own exit
 * with nothing failing it outside the tests (a leak found at teardown also
 * exits 1, and a failed test would hide it). Then per file: status passed, at least
 * one passed case, no failed case, and every skipped case outside the
 * active browser profile's name pattern. Host capability skips among the
 * selected cases leave coverage incomplete.
 */
export function passedTestFiles(fileResults, { repoRoot, caseFilter = [], status, runReport }) {
  const green = status === 0 && runReport?.reason === 'passed';
  const testsFailed = status === 1 && runReport?.reason === 'failed' && runReport.settled === true;
  if (!(green || testsFailed) || runReport.errorCount !== 0) return [];
  const prefix = '--testNamePattern=';
  const patternArg = caseFilter.find(arg => arg.startsWith(prefix));
  const namePattern = patternArg && new RegExp(patternArg.slice(prefix.length));
  const out = [];
  for (const result of fileResults) {
    if (result.status !== 'passed' || result.passed < 1 || result.failed > 0) continue;
    if (result.skipped.some(name => name === null || !namePattern || namePattern.test(name))) continue;
    const rel = relative(repoRoot, result.file).split(sep).join('/');
    if (rel.startsWith('..') || nodePath.isAbsolute(rel)) continue;
    out.push(rel);
  }
  return out;
}

/**
 * Vitest's recorded depfile: test -> modules it loaded, both repo-relative.
 * A test recorded by several projects gets the union, so a stale project
 * entry can only widen a record. Null when absent, unreadable, or a format
 * this reader does not know. Version 1 maps a test to its module indexes;
 * version 2 (Vitest 5.1's `DependenciesCache`) to `{ at, deps }`. Reading
 * only version 1 silently stopped every record and recorded-key entry after
 * the 5.1 bump, so the runner tests pin the installed Vitest's real output.
 */
export function readVitestDependencies(path, scope) {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    if (![1, 2].includes(parsed?.version) || typeof parsed.projects !== 'object') return null;
    const out = new Map();
    for (const project of Object.values(parsed.projects)) {
      if (!Array.isArray(project?.modules) || typeof project.files !== 'object') continue;
      for (const [test, entry] of Object.entries(project.files)) {
        const indexes = parsed.version === 1 ? entry : entry?.deps;
        if (!Array.isArray(indexes)) continue;
        // Vite's own virtual modules (`/@vite/client` under happy-dom) are not files.
        const modules = indexes.map((index) => project.modules[index])
          .filter((module) => typeof module === 'string' && !VIRTUAL_MODULE.test(module))
          .map((module) => toRepoPath(scope, module));
        const key = toRepoPath(scope, test);
        out.set(key, uniqueSorted([...(out.get(key) ?? []), ...modules]));
      }
    }
    // A file Vitest loaded always names itself and the setup files. An empty
    // list is a seed (`seedVitestDependencies`) the run never filled in, and
    // keying on it would hash nothing but the test file.
    for (const [test, modules] of out) if (modules.length === 0) out.delete(test);
    return out;
  } catch {
    return null;
  }
}

/**
 * Remove every depfile under the workspace's Vitest cache before recording, so
 * the records read afterwards come from this run alone: Vitest merges the
 * file across runs, and CI restores it through a near-miss cache key.
 */
export function clearVitestDependencies(repoRoot, scope) {
  for (;;) {
    const path = findVitestDependenciesFile(repoRoot, scope);
    if (!path) return;
    rmSync(path, { force: true });
  }
}

/** Every project name a workspace config runs files under: the root, and `vitestCaptureProjects`' two. */
export const VITEST_PROJECT_NAMES = Object.freeze(['', 'parallel', 'capture']);

/**
 * Where Vitest keeps a workspace's depfile: `<cacheDir>/vitest/<sha1 of the
 * root project name>/dependencies.json` (`resolveTestCacheDir` in Vitest;
 * no workspace config names its root project).
 */
export function vitestDependenciesPath(repoRoot, scope) {
  return join(repoRoot, workspaceOf(scope), TEST_SCOPES[scope]?.cacheDir ?? '.cache/vitest', 'vitest', createHash('sha1').update('').digest('hex'), 'dependencies.json');
}

/**
 * Give every file about to run an empty previous record, for a run with a
 * case filter (a browser profile's `--testNamePattern`).
 *
 * Vitest calls such a run partial and writes a file's dependency record only
 * by merging into one it already has (`DependenciesCache.update`): cases the
 * filter skipped may import modules the record would then lack, which matters
 * to Vitest because it reuses the record for unfiltered runs. This runner
 * clears the depfile before recording, so without a seed a filtered run
 * recorded nothing and the real-Chrome suites, whose closures have
 * non-literal imports and therefore no floor key, never got an entry
 * (#16545). The memo does not share Vitest's concern: the filter is in the
 * key (`caseFilter`), so an entry only ever vouches for a run that skips the
 * same cases, and `recordTestMemo` stores a filtered record without digests,
 * so it never narrows related selection for another profile.
 *
 * A seed the run does not fill in stays empty, and `readVitestDependencies`
 * drops it. If Vitest moves or reshapes the file the seed is ignored and the
 * runner reports each suite as unrecorded; the runner tests pin both against
 * the installed Vitest.
 */
export function seedVitestDependencies(repoRoot, scope, tests) {
  const files = Object.fromEntries(tests.map((test) => [toWorkspacePath(scope, test), { at: 0, deps: [] }]));
  const path = vitestDependenciesPath(repoRoot, scope);
  nodeFs.mkdirSync(nodePath.dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ version: 2, projects: Object.fromEntries(VITEST_PROJECT_NAMES.map((name) => [name, { modules: [], files }])) }));
}

/**
 * Vitest writes the depfile under its config-hashed cache directory
 * (`<workspace>/.cache/vitest[-db]/vitest/<hash>/dependencies.json`); the newest
 * one is this run's. Null when none exists.
 */
export function findVitestDependenciesFile(repoRoot, scope) {
  const root = join(repoRoot, workspaceOf(scope), TEST_SCOPES[scope]?.cacheDir ?? '.cache/vitest');
  let newest = null;
  const walk = (dir, depth) => {
    let entries;
    try { entries = nodeFs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory() && depth < 3) walk(path, depth + 1);
      else if (entry.isFile() && entry.name === 'dependencies.json') {
        const mtime = nodeFs.statSync(path).mtimeMs;
        if (!newest || mtime > newest.mtime) newest = { path, mtime };
      }
    }
  };
  walk(root, 0);
  return newest?.path ?? null;
}
