/**
 * Reuse trusted green test results and record new results for CI and pregate.
 *
 * A plan covers a whole workspace (`full`) or a list of test files (`files`).
 * A file whose inputs hash to a key that a trusted run verified green is skipped
 * (`testMemo.js`). Vitest receives the exact rest through a selection file
 * (`vitestRunnerSelection` in `scripts/vitestCiPool.js`).
 *
 * Recording: Vitest's `experimental.recordDependencies` depfile names the
 * modules each test actually loaded. A passed file gets a memo record (that
 * list) and an entry under its recorded key, plus an entry under its floor
 * key when the static closure is fully resolvable — so the next run can hit
 * either. Entries come only from a run with no error outside its tests
 * (`passedTestFiles`), and only when the inputs hash the same after the run
 * as before it. A passed file that gets no entry is
 * reported with the reason each key was refused (`recordTestMemo`), and a
 * run under a browser profile's name pattern is seeded so Vitest records it
 * at all (`seedVitestDependencies`). A real-Chromium suite's record also
 * names what its fixture's Vite server served (`readServedFiles` in
 * `browserServedFiles.js`), which
 * narrows the root it hands to Vite to those files (`servedTree`).
 *
 * Sharding: the runner partitions the memo-independent candidate inventory
 * (`serverShardSlice` pins costly server and client suites over the hash),
 * then evaluates memo hits within the owned slice. Each file has one owner
 * across shards even when their memo records differ.
 * Vitest itself never receives `--shard`.
 */

import { spawnSync } from 'node:child_process';
import * as nodeFs from 'node:fs';
import { readFileSync, writeFileSync } from 'node:fs';
import * as nodePath from 'node:path';
import { join } from 'node:path';
import { collectionFixtureSources } from '../perf/collectionFixtureSources.js';
import { uniqueSorted, getAlwaysRunTests } from './ciPlanRules.js';
import { isGuardTest } from './guardScanners.js';
import { NEVER_MARKER, TEST_MEMO_NEVER, WORKSPACE_BASE_INPUTS, WORKSPACE_SETUP_ENTRIES, createDiskFs, createTestMemoAnalyzer } from './testMemo.js';
import { createReadCoverageCheck } from './testMemo/readCoverage.js';
import { loadFactsCache } from './testMemo/factsCache.js';
import { memoDirs, pruneMemoStore, readMemoEntry, readMemoRecord, writeMemoEntry, writeMemoRecord } from './testMemoStore.js';
import { listWorkspaceTests, toRepoPath, workspaceOf } from './workspaceTests.js';
import { serverShardSlice } from './testMemoSharding.js';

export { vitestShardRange, vitestShardHashInput, vitestShardSlice, SERVER_HEAVY_SHARD_OWNERS, serverShardSlice } from './testMemoSharding.js';
export {
  writeSelectionFile, fileResultsFromReport, passedTestFiles, readVitestDependencies, clearVitestDependencies,
  VITEST_PROJECT_NAMES, vitestDependenciesPath, seedVitestDependencies, findVitestDependenciesFile,
} from './testMemoVitestDeps.js';
export { createToolVersionResolver } from './testMemoToolVersions.js';

/**
 * True when the analyzer could only conclude "not memoizable" for `test`: it is
 * a tree guard (`*.guard.test.js`) or another always-run test, is named in
 * `TEST_MEMO_NEVER`, or carries the
 * `// test-memo: never` marker itself. Deciding that here is what spares a
 * plan of tree-wide guards the closure walk (seconds per stage) whose only
 * possible answer is "run it". An unreadable file is not decided
 * here; the analyzer reports it.
 */
const neverMemoized = (test, repoRoot, alwaysRun) => {
  if (alwaysRun.has(test) || isGuardTest(test) || TEST_MEMO_NEVER[test]) return true;
  try { return NEVER_MARKER.test(readFileSync(join(repoRoot, ...test.split('/')), 'utf8')); } catch { return false; }
};

function createMemoRunAnalysis({ scope, repoRoot, env = process.env, platform, arch, nodeVersion, toolVersion, freshToolVersion = toolVersion,
  requireToolVersions, planBeforeClientSetup, planBeforeServerSetup, caseFilter = [], acceptVerdictsFrom, listFiles = listRepositoryFiles, factsCache }) {
  const fs = createDiskFs(repoRoot, nodeFs, nodePath, {
    collectionFixtureSources: () => {
      try { return collectionFixtureSources(repoRoot); } catch { return null; }
    },
  });
  const options = { fs, workspaceRel: workspaceOf(scope), env, platform, arch, nodeVersion, toolVersion, requireToolVersions,
    planBeforeClientSetup, planBeforeServerSetup, caseFilter, acceptVerdictsFrom, listFiles: () => listFiles(repoRoot), factsCache };
  // Built on first use: a plan whose candidates are all unmemoizable never pays for the base closure.
  let primary = null;
  const analyze = (test, recorded, served = null) => {
    if (!primary) {
      const analyzer = createTestMemoAnalyzer(options);
      primary = { analyzer, baseClosure: analyzer.workspaceBase(WORKSPACE_BASE_INPUTS[scope], WORKSPACE_SETUP_ENTRIES[scope]) };
    }
    return primary.analyzer.analyzeTest(test, { baseClosure: primary.baseClosure, recorded, served });
  };
  // A second analyzer with empty caches re-reads every input after the run,
  // so an entry is written only for inputs that did not change meanwhile.
  let fresh = null;
  const freshAnalyze = (test, recorded, served = null) => {
    if (!fresh) {
      const again = createTestMemoAnalyzer({ ...options, toolVersion: freshToolVersion });
      fresh = { analyzer: again, baseClosure: again.workspaceBase(WORKSPACE_BASE_INPUTS[scope], WORKSPACE_SETUP_ENTRIES[scope]) };
    }
    return fresh.analyzer.analyzeTest(test, { baseClosure: fresh.baseClosure, recorded, served, readCoverage: scope === 'server' });
  };
  return { analyze, freshAnalyze };
}

/**
 * Snapshot only the previously selected suites, using the installed tools
 * and packages so trusted CI can verify and record results after Vitest.
 */
export function prepareMemoRun(run, { memoDir, ...options }) {
  if (!memoDir) return { run };
  const { scope, repoRoot } = options;
  const factsCache = loadFactsCache(memoDir, scope);
  const analysis = createMemoRunAnalysis({ ...options, factsCache });
  const alwaysRun = new Set(getAlwaysRunTests());
  const unmemoizable = new Set();
  const verdicts = new Map();
  for (const test of run) {
    if (neverMemoized(test, repoRoot, alwaysRun)) {
      unmemoizable.add(test);
      continue;
    }
    const record = readMemoRecord(memoDir, scope, test);
    const info = analysis.analyze(test, record?.modules ?? null, record?.served ?? null);
    // Capture the static floor now. recordTestMemo compares it after Vitest.
    verdicts.set(test, { floor: info.floor });
  }
  return { ...analysis, run, unmemoizable, verdicts, factsCache };
}

/** Partition the complete memo-independent inventory before skipping green tests. */
export function sliceTestCandidates({ scope, mode, repoFiles, repoRoot, shard, env, platform,
  shardSlice = serverShardSlice, listTests = listWorkspaceTests }) {
  const candidates = mode === 'files' ? uniqueSorted(repoFiles)
    : uniqueSorted([...listTests(scope, { repoRoot, platform, env }).map((rel) => toRepoPath(scope, rel)), ...repoFiles]);
  const owned = shard ? shardSlice(candidates, { repoRoot, scope, ...shard }) : candidates;
  return { candidates, owned };
}

/**
 * The runner's selection (`slice`: this shard's files) and memo verdicts for one workspace.
 *
 * @param {object} options
 * @param {'server'|'client'|'db'} options.scope
 * @param {'full'|'files'} options.mode
 * @param {string[]} options.repoFiles planner-selected test files (repo-relative)
 * @param {string|string[]|null} options.memoDir null when the memo is off; several directories read in order (`testMemoStore.js`)
 * @param {object|null} [options.factsCache] parsed file facts from earlier runs (`factsCache.js`); loaded from the store by default
 * @param {Array<{label: string, env: object, caseFilter: string[]}>} [options.acceptVerdictsFrom]
 *   settings whose green entry may also skip a file here (`createTestMemoAnalyzer`)
 * @param {string} [options.provisionableTool] tool that setup can change, for counting misses that may still become hits
 * @param {string[]|null} [options.inspectOnly] preflight subset to inspect after determining the complete shard ownership
 * @returns {{ slice: string[], run: string[], skipped: Array<{test: string, via: 'recorded'|'floor', from?: string}>,
 *   unsettled: number, unmemoizable: Set<string>, analyze: (test: string, recorded: string[]) => object, verdicts: Map }}
 */
export function planTestMemo({ scope, mode, repoFiles, memoDir, repoRoot, shard = null, env = process.env, platform, arch, nodeVersion, toolVersion = () => null, freshToolVersion = toolVersion, requireToolVersions = false, provisionableTool, planBeforeClientSetup = false, planBeforeServerSetup = false, caseFilter = [], acceptVerdictsFrom = [], listFiles = listRepositoryFiles, shardSlice = serverShardSlice, listTests = listWorkspaceTests, readRecord = readMemoRecord, readEntry = readMemoEntry, factsCache = memoDir ? loadFactsCache(memoDir, scope) : null, inspectOnly = null }) {
  const { owned } = sliceTestCandidates({ scope, mode, repoFiles, repoRoot, shard, env, platform, shardSlice, listTests });
  // Preflight callers may inspect a subset, but only after ownership is computed from the full inventory.
  const slice = inspectOnly === null ? owned : owned.filter((test) => inspectOnly.includes(test));
  const alwaysRun = new Set(getAlwaysRunTests());
  const unmemoizable = new Set(memoDir ? slice.filter((test) => neverMemoized(test, repoRoot, alwaysRun)) : []);
  const analysis = createMemoRunAnalysis({ scope, repoRoot, env, platform, arch, nodeVersion, toolVersion, freshToolVersion,
    requireToolVersions, planBeforeClientSetup, planBeforeServerSetup, caseFilter, acceptVerdictsFrom, listFiles, factsCache });
  const { analyze } = analysis;

  // With the memo off a plan is just its list: the analysis of a whole workspace (~10s)
  // must not sit in front of Vitest, least of all for a launcher the browser supervisor
  // holds to a deadline.
  const verdicts = new Map();
  if (memoDir) {
    for (const test of slice) {
      if (unmemoizable.has(test)) continue;
      const record = readRecord(memoDir, scope, test);
      verdicts.set(test, analyze(test, record?.modules ?? null, record?.served ?? null));
    }
  }

  const skipped = [];
  const run = [];
  let unsettled = 0;
  let unanalyzed = 0;
  // This run's own entry first, then one written under settings whose verdict
  // also proves this run's cases (`acceptVerdictsFrom`); `from` names those.
  const hit = (test, verdict) => {
    if (!verdict?.memoizable) return null;
    const meta = { test, workspace: scope };
    if (readEntry(memoDir, verdict.key, meta)) return {};
    const accepted = verdict.acceptedKeys.find(({ key }) => readEntry(memoDir, key, meta));
    return accepted ? { from: accepted.label } : null;
  };
  for (const test of slice) {
    const info = verdicts.get(test);
    if (unmemoizable.has(test)) unanalyzed += 1;
    // The recorded key first: `info.floor` walks the whole static closure on
    // first read (`analyzeTest`), so a recorded hit never pays for it. Every
    // file that runs has had its floor read here, before Vitest starts, which
    // `recordTestMemo`'s changed-during-the-run check relies on.
    const recorded = memoDir && info ? hit(test, info.recorded) : null;
    if (recorded) { skipped.push({ test, via: 'recorded', ...recorded }); continue; }
    const floor = memoDir && info ? hit(test, info.floor) : null;
    if (floor) { skipped.push({ test, via: 'floor', ...floor }); continue; }
    run.push(test);
    if (provisionableTool && memoDir && info && [info.recorded, info.floor].some(verdict =>
      verdict?.tools?.has(provisionableTool) && !verdict.unavailableTools?.some(tool => tool !== provisionableTool))) {
      unsettled += 1;
    }
  }
  return { slice, run, skipped, unsettled, unmemoizable, unanalyzed, ...analysis, verdicts, factsCache };
}

export function memoSummaryLine(plan) {
  const facts = plan.factsCache?.stats();
  return `🧠 Test memo: skipped ${plan.skipped.length} of ${plan.slice.length} selected files (closure unchanged); running ${plan.run.length}.${plan.unanalyzed ? ` ${plan.unanalyzed} never-memoized guards not analyzed.` : ''}${facts && (facts.hits || facts.misses) ? ` Parsed ${facts.misses} files, reused ${facts.hits}.` : ''}`;
}

/**
 * Every working-tree file git does not ignore, repo-relative: tracked files
 * plus untracked ones a commit would pick up. One `git ls-files`; null when
 * git cannot answer (not a checkout), which leaves an oversized directory
 * input failing closed. The analyzer hashes working-tree bytes of what this
 * names, so no repository state enters a key through it.
 */
export function listRepositoryFiles(repoRoot) {
  const result = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: repoRoot, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (result.error || result.status !== 0) return null;
  return result.stdout.split('\0').filter(Boolean);
}

/** Best-effort commit identity for the entry; never a reason to fail the run. */
export function currentCommit(repoRoot, env = process.env) {
  if (env.GITHUB_SHA) return env.GITHUB_SHA;
  const result = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : null;
}

const DECLARED_NEVER = 'never memoized by declaration (tree guard or always-run test, TEST_MEMO_NEVER or the test-memo: never marker)';
const CHANGED_DURING_RUN = 'an input changed while the run was in flight';

/**
 * Record green results: a memo record and entries for every passed file the
 * plan knows. Each key is recomputed from the tree as it is after the run
 * and written only when it still equals the key computed before (floor) or
 * from the pre-run hashes (recorded): a file edited while Vitest ran is not
 * attributed to the verdict.
 *
 * `served` (`readServedFiles`, `browserServedFiles.js`) narrows a real-Chromium suite's recorded key
 * to what its fixture served, and is stored in its record.
 *
 * `unrecorded` names every passed file that got no entry under either key,
 * with why each key was refused, so a suite that re-runs forever says so in
 * the log instead of only lowering a count. `declared` marks the files that
 * are never memoized on purpose; the runner counts those and lists the rest.
 *
 * @returns {{ written: number, unrecorded: Array<{ test: string, reason: string, declared: boolean }> }}
 */
export function recordTestMemo({ scope, repoRoot, memoDir, plan, passed, dependencies, reads, served = new Map(), source, commit, writeEntry = writeMemoEntry, writeRecord = writeMemoRecord }) {
  let written = 0;
  const unrecorded = [];
  const checkReads = scope === 'server' ? createReadCoverageCheck(repoRoot, reads) : null;
  for (const test of passed) {
    const info = plan.verdicts.get(test);
    if (!info) {
      const declared = plan.unmemoizable?.has(test) === true;
      unrecorded.push({ test, reason: declared ? DECLARED_NEVER : 'not analyzed by this plan', declared });
      continue;
    }
    const meta = { test, workspace: scope, source, commit };
    const modules = dependencies?.get(test) ?? null;
    const servedFiles = served.get(test) ?? null;
    // Re-read inputs only if the floor or recorded key could be written.
    // Still compute the recorded candidate from Vitest's actual modules.
    let after;
    const fresh = () => (after ??= plan.freshAnalyze(test, modules, servedFiles));
    const refused = [];
    const refusal = (candidate, kind) => {
      if (!candidate) return 'not computed';
      if (!candidate.memoizable) return candidate.reason;
      const current = fresh()[kind];
      return candidate.key === current?.key ? checkReads?.(test, current) : CHANGED_DURING_RUN;
    };
    const floorReason = refusal(info.floor, 'floor');
    if (floorReason) refused.push(`floor key: ${floorReason}`);
    else { writeEntry(memoDir, info.floor.key, meta); written += 1; }
    const recorded = modules ? plan.analyze(test, modules, servedFiles).recorded : null;
    const missingModules = dependencies ? 'Vitest recorded no modules for this file' : 'no readable Vitest dependency file';
    const recordedReason = modules ? refusal(recorded, 'recorded') : missingModules;
    if (recordedReason) refused.push(`recorded key: ${recordedReason}`);
    else {
      writeRecord(memoDir, scope, test, modules, servedFiles);
      writeEntry(memoDir, recorded.key, meta);
      written += 1;
    }
    if (refused.length === 2) unrecorded.push({ test, reason: refused.join('; '), declared: info.floor.declared === true });
  }
  return { written, unrecorded };
}

/** How often the developer's shared store drops expired or excess entries (`pruneTestMemo`). */
export const LOCAL_PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** Max cached entries per `(workspace, test)` kept in the local store across branches/worktrees. */
export const LOCAL_MAX_ENTRIES_PER_TEST = 8;

/**
 * Bound the store at the end of a run that may publish it (`pruneMemoStore`).
 * A trusted CI job owns its store outright: drop expired entries, keep the
 * newest few per test and forget test files this checkout no longer has, so
 * the cache it saves stays the size of the suite rather than of its history.
 * The developer's store is shared by every worktree and branch, so it skips
 * the existence check (another worktree may own the test) but still caps
 * per-test history (`LOCAL_MAX_ENTRIES_PER_TEST`) and drops expired entries
 * at most once per `LOCAL_PRUNE_INTERVAL_MS` (a `pruned-at` stamp in the store),
 * preventing tens of thousands of stale JSON files from accumulating on disk.
 * Returns the prune counts, or null when nothing was pruned.
 */
export function pruneTestMemo({ memoDir, repoRoot, trustedCi, now = Date.now(), prune = pruneMemoStore }) {
  if (!memoDir) return null;
  if (trustedCi) {
    return prune(memoDir, { now, testExists: (_workspace, test) => nodeFs.existsSync(join(repoRoot, ...test.split('/'))) });
  }
  const [root] = memoDirs(memoDir);
  const stampPath = join(root, 'pruned-at');
  let last = Number.NaN;
  try { last = Date.parse(readFileSync(stampPath, 'utf8').trim()); } catch { /* never pruned */ }
  if (Number.isFinite(last) && last <= now && now - last < LOCAL_PRUNE_INTERVAL_MS) return null;
  const counts = prune(root, { now, maxEntriesPerTest: LOCAL_MAX_ENTRIES_PER_TEST });
  try {
    nodeFs.mkdirSync(root, { recursive: true });
    writeFileSync(stampPath, new Date(now).toISOString());
  } catch { /* the next run prunes again */ }
  return counts;
}

/** How many unrecorded files `memoUnrecordedLines` names before it counts the rest. */
export const MEMO_UNRECORDED_LINE_LIMIT = 40;

/**
 * The log lines for `recordTestMemo`'s `unrecorded` list: one per file,
 * capped, then one count for the overflow and one for the files that are
 * never memoized on purpose (a full run passes dozens of those every time;
 * listing them would bury the suites that should have been recorded).
 */
export function memoUnrecordedLines(unrecorded, limit = MEMO_UNRECORDED_LINE_LIMIT) {
  const listed = unrecorded.filter((entry) => !entry.declared);
  const declared = unrecorded.length - listed.length;
  const lines = listed.slice(0, limit).map(({ test, reason }) => `🧠   not recorded: ${test} (${reason})`);
  if (listed.length > limit) lines.push(`🧠   not recorded: ${listed.length - limit} more files not listed.`);
  if (declared > 0) lines.push(`🧠   not recorded: ${declared} files ${DECLARED_NEVER}.`);
  return lines;
}
