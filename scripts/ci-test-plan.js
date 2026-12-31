#!/usr/bin/env node

/**
 * The CI test planner: builds the plan of one run (`buildCiTestPlan`) and emits it for ci.yml.
 *
 * Its path rules, repository inputs and output live in `scripts/lib/ciPlan*.js`. Builtins only: the planner runs
 * before `npm ci`.
 */

import { isDirectlyInvoked } from './lib/directInvocation.js';
import { resolveDbTestFiles } from './lib/dbTestFiles.js';
import { BROWSER_SUITES, FULL_BROWSER_SHARD_COUNT } from './lib/browserSuites.js';
import { guardRunnerFor } from './lib/guardScanners.js';
import {
  DB_RISK_RULES, DB_SCHEMA_TEST_RE, SLASHDO_CONTRACT_TEST_FILES, WINDOWS_CONTRACT_TESTS, fixtureOwnerFor, fullTriggerFor,
  getAlwaysRunTests, hygieneAffected, isDocumentationOnly, isExecutable, isGeneratedData, isKnownByName, isLintSurface, isRootLibPath, isServerRunnerFile,
  isServerSeed, isSharedClientDependency, isTestFile, runnerForTest, serverSeedTestsFor, structuralTestsFor, uniqueSorted,
} from './lib/ciPlanRules.js';
import {
  MAX_TARGETED_TEST_FILES, PR_DB_TEST_FILES, emitGitHubPlan, runnerShardCount, shardIndexes, suiteReasonsFor,
} from './lib/ciPlanOutput.js';
import { collectPlanInputs, collectPreviousTexts } from './lib/ciPlanInputs.js';
import { nearestTests as selectNearestTests, SLOW_SUITE_CAP } from './lib/nearestTests.js';
import { selectShellFiles } from './lib/shellcheck.js';
import { changedReleaseVersion } from './release-version-change.js';

/** What a run proves: `pr` the tests nearest to the diff, `push` both complete suites, `full` every job (docs/TESTING_STRATEGY.md). */
const CI_TIERS = ['pr', 'push', 'full'];

const skippedRunner = () => ({ mode: 'skip', files: [] });
const wholeSuite = () => ({ mode: 'full', files: [] });
const testFiles = (files) => (files.length > 0 ? { mode: 'files', files } : skippedRunner());

/** Lint, build, smoke boot, repository hygiene and both complete test suites. */
const everySuite = (reason) => ({
  full: true, reason, server: wholeSuite(), client: wholeSuite(), lint: { mode: 'full', files: [] }, shellLint: true, build: true, smoke: true, hygiene: true,
});

const hasHarnessPath = (collection, path) => (collection instanceof Set ? collection.has(path) : Array.isArray(collection) && collection.includes(path));

const isDatabaseRisk = (path, vitestHarness = null) => DB_RISK_RULES.some((rule) => rule.test(path))
  || hasHarnessPath(vitestHarness?.db, path);

const hasRelevantChange = (changedFiles) => changedFiles.some((path) => !isDocumentationOnly(path) && !isGeneratedData(path));

/**
 * Union of suites (`server`, `client`) forced to run full for a triggered PR.
 * Harness-owned files resolve by their owning Vitest closure(s) rather than
 * physical path prefix, and any workspace with an incomplete harness closure
 * fails closed into the forced set. Returns the single forced workspace when
 * only one suite is affected, or null when both suites must run full.
 */
function forcedFullWorkspace(relevant, vitestHarness = null) {
  if (relevant.length === 0) return null;
  const scopes = new Set();
  if (hasHarnessPath(vitestHarness?.incomplete, 'server')) scopes.add('server');
  if (hasHarnessPath(vitestHarness?.incomplete, 'client')) scopes.add('client');
  for (const path of relevant) {
    const inServer = hasHarnessPath(vitestHarness?.server, path);
    const inClient = hasHarnessPath(vitestHarness?.client, path);
    if (inServer || inClient) {
      if (inServer) scopes.add('server');
      if (inClient) scopes.add('client');
      continue;
    }
    if (isSharedClientDependency(path)) {
      scopes.add('server');
      scopes.add('client');
    } else if (path.startsWith('client/')) {
      scopes.add('client');
    } else if (path.startsWith('server/')) {
      scopes.add('server');
    } else {
      scopes.add('server');
      scopes.add('client');
    }
  }
  return scopes.size === 1 ? [...scopes][0] : null;
}

/** The database job runs for a changed database source, DB harness helper or test, and for a diff nobody knows (null). */
function databaseJob(changedFiles, trackedSet, vitestHarness = null) {
  const dbLiveRestore = changedFiles === null
    || (hasHarnessPath(vitestHarness?.incomplete, 'db') && hasRelevantChange(changedFiles))
    || changedFiles.some((path) => isDatabaseRisk(path, vitestHarness));
  return { dbLiveRestore, db: dbLiveRestore || resolveDbTestFiles(changedFiles).some((path) => trackedSet.has(path)) };
}

/** Schedule, dispatch and release: every job, the native, container and server browser ones included. */
const completePlan = (reason, trackedSet) => ({
  ...everySuite(reason),
  native: true,
  db: true,
  dbLiveRestore: true,
  browserFiles: BROWSER_SUITES.filter((path) => trackedSet.has(path)).sort(),
  windowsFiles: WINDOWS_CONTRACT_TESTS.filter((path) => trackedSet.has(path)).sort(),
});

/**
 * A push to `main` runs every server and client test. One that only refreshes generated data runs nothing:
 * the last green run is then its first parent (`predecessorGreenSha`, from scripts/ci-base-sha.js) and the two-tree
 * diff against that run lists nothing else. The diff follows no rename, so moving the snapshot lists its new path too.
 */
function pushPlan(trackedSet, { gatedBaseSha, predecessorGreenSha, gatedChangedFiles = null, vitestHarness = null }) {
  if (gatedBaseSha && gatedBaseSha === predecessorGreenSha && gatedChangedFiles?.length > 0 && gatedChangedFiles.every(isGeneratedData)) {
    const changedFiles = uniqueSorted(gatedChangedFiles);
    return {
      changedFiles,
      reason: `generated snapshot push: only ${changedFiles.join(', ')} changed since the green first parent ${gatedBaseSha.slice(0, 9)}`,
    };
  }
  return { ...everySuite('full CI requested'), ...databaseJob(gatedChangedFiles, trackedSet, vitestHarness) };
}

/**
 * A pull request's plan: its own tests and the guards, then the tests nearest to its sources while each suite's
 * single runner has room. Only a change to how code is installed, built, linted or tested runs whole suites: `main`
 * runs every test after the merge, and no automatic update installs a commit it did not pass (docs/TESTING_STRATEGY.md).
 */
function pullRequestPlan(changed, trackedSet, { nearestTests = [], shellFiles = null, vitestHarness = null }) {
  const relevant = changed.filter((path) => !isDocumentationOnly(path) && !isGeneratedData(path));
  const database = databaseJob(changed, trackedSet, vitestHarness);
  const hygiene = hygieneAffected(changed);
  const alwaysRun = getAlwaysRunTests([...trackedSet]);
  // Vitest exits non-zero for a selector it cannot find, and a structural guard check runs only inside its runner (#16996).
  const selectable = (paths, runner) => uniqueSorted(paths.map((path) => guardRunnerFor(path) ?? path))
    .filter((path) => trackedSet.has(path) && runnerForTest(path) === runner && !BROWSER_SUITES.includes(path));
  const trigger = fullTriggerFor(changed, vitestHarness);
  if (trigger) {
    const reason = `${trigger.reason}: ${trigger.path}`;
    // A change to one workspace's manifests, harness closure, or build/lint configuration proves that workspace's
    // full suite, while still running always-run guards and diff-matched structural tests on the other runner.
    const workspace = forcedFullWorkspace(relevant, vitestHarness);
    // `main` runs the real-Chromium client suites after the merge; here they would add minutes.
    const suites = { ...everySuite(reason), ...database, hygiene, skipClientBrowser: true };
    if (!workspace) return suites;
    const otherRunner = workspace === 'client' ? 'server' : 'client';
    const otherSuite = testFiles(selectable([...alwaysRun, ...structuralTestsFor(changed, trackedSet)], otherRunner));
    return {
      ...suites,
      full: false,
      [otherRunner]: otherSuite,
      ...(workspace === 'client' ? { smoke: false } : { build: false }),
    };
  }

  if (relevant.length === 0) {
    if (changed.length > 0 && changed.every(isGeneratedData)) return { reason: 'generated data-only change' };
    return {
      ...database,
      hygiene,
      reason: changed.length > 0 ? 'documentation-only change' : 'no changed files',
      server: testFiles(selectable(alwaysRun, 'server')),
      client: testFiles(selectable(alwaysRun, 'client')),
    };
  }

  const sources = relevant.filter((path) => isExecutable(path) && !isTestFile(path));
  const own = [
    ...relevant.filter(isTestFile),
    ...relevant.flatMap((path) => fixtureOwnerFor(path)?.tests ?? []),
    ...relevant.flatMap((path) => serverSeedTestsFor(path, trackedSet)),
    ...structuralTestsFor(changed, trackedSet),
    ...alwaysRun,
    ...(sources.some((path) => isDatabaseRisk(path, vitestHarness))
      || (sources.length > 0 && hasHarnessPath(vitestHarness?.incomplete, 'db'))
      ? [...trackedSet].filter((path) => DB_SCHEMA_TEST_RE.test(path)) : []),
  ];
  const select = (runner, cap = MAX_TARGETED_TEST_FILES) => {
    const files = new Set(selectable(own, runner));
    for (const path of nearestTests) {
      if (files.size >= cap) break;
      selectable([path], runner).forEach((test) => files.add(test));
    }
    return uniqueSorted(files);
  };
  const shellSet = shellFiles ? new Set(shellFiles) : null;
  const lintFiles = changed.filter((path) => isLintSurface(path, { shellFiles: shellSet }) && trackedSet.has(path));
  return {
    ...database,
    hygiene,
    reason: 'pull request check: edited tests, guards and the nearest tests',
    server: testFiles(select('server')),
    client: testFiles(select('client')),
    dbFiles: select('db', PR_DB_TEST_FILES),
    lint: { mode: lintFiles.length > 0 ? 'files' : 'skip', files: lintFiles },
    shellLint: lintFiles.some((path) => (shellSet ? shellSet.has(path) : selectShellFiles([path]).length > 0)),
    // The browser bundle imports server/lib and root lib modules too.
    build: sources.some((path) => path.startsWith('client/') || path.startsWith('server/lib/') || isRootLibPath(path)),
    smoke: sources.some((path) => isServerSeed(path) || (isServerRunnerFile(path) && !isKnownByName(path))),
  };
}

/** The plan of one run; a pull request that bumps the release version certifies every job. */
export function buildCiTestPlan(changedFiles, options = {}) {
  const { ciTier = 'pr', trackedFiles = [], releaseVersionChanged = false } = options;
  const changed = uniqueSorted(changedFiles.filter(Boolean));
  const trackedSet = new Set(trackedFiles);
  const selected = releaseVersionChanged ? completePlan('release gate: root package.json version changed', trackedSet)
    : ciTier === 'full' ? completePlan('full CI requested', trackedSet)
      : ciTier === 'push' ? pushPlan(trackedSet, options)
        : pullRequestPlan(changed, trackedSet, options);
  const plan = {
    full: false,
    native: false,
    changedFiles: changed,
    releaseVersionChanged,
    server: skippedRunner(),
    client: skippedRunner(),
    skipClientBrowser: false,
    browserFiles: [],
    windowsFiles: [],
    db: false,
    dbLiveRestore: false,
    lint: { mode: 'skip', files: [] },
    shellLint: false,
    build: false,
    smoke: false,
    hygiene: false,
    ...selected,
  };
  const shards = {
    server: shardIndexes(runnerShardCount('server', plan)),
    client: shardIndexes(runnerShardCount('client', plan)),
    browser: shardIndexes(plan.native ? FULL_BROWSER_SHARD_COUNT : 1),
  };
  return {
    ...plan,
    shards,
    // A server run this broad includes suites that render the bundled review workflow.
    slashdo: shards.server.length > 1 || plan.server.files.some((path) => SLASHDO_CONTRACT_TEST_FILES.includes(path)),
    suiteReasons: suiteReasonsFor(plan),
  };
}

async function main() {
  const eventTier = process.env.CI_EVENT_TIER;
  if (!CI_TIERS.includes(eventTier)) throw new Error(`CI_EVENT_TIER must be one of ${CI_TIERS.join(', ')}.`);
  // A pull-request checkout is GitHub's merge ref; its first parent is the base used for this exact plan.
  const baseSha = process.env.CI_BASE_SHA;
  if (eventTier === 'pr' && !baseSha) throw new Error('CI_BASE_SHA is required to plan a pull request.');
  const releaseVersionChanged = Boolean(baseSha && changedReleaseVersion(baseSha));
  const ciTier = releaseVersionChanged ? 'full' : eventTier;
  const gatedBaseSha = process.env.CI_GATED_BASE_SHA || undefined;
  const cwd = process.cwd();
  const { pathContractTests, ...inputs } = collectPlanInputs({ ciTier, baseSha, gatedBaseSha, cwd });
  const { changedFiles, trackedFiles } = inputs;
  const { tests, clientBrowser } = ciTier === 'pr'
    ? await selectNearestTests(trackedFiles, changedFiles, undefined, {
      pathContractTests, previousTexts: collectPreviousTexts(changedFiles, { cwd, baseSha }), workingTreeFiles: [], database: true, cwd,
    }) : { tests: [], clientBrowser: { related: [] } };
  const plan = buildCiTestPlan(changedFiles, {
    ...inputs, ciTier, releaseVersionChanged, gatedBaseSha,
    // The changed page's real-browser suites go first: no other test shows a layout fault.
    nearestTests: [...clientBrowser.related.slice(0, SLOW_SUITE_CAP), ...tests],
    predecessorGreenSha: process.env.CI_PREDECESSOR_GREEN_SHA || undefined,
  });
  emitGitHubPlan(plan, { gatedBaseSha });
}

if (isDirectlyInvoked(import.meta.url)) await main();
