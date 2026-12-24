#!/usr/bin/env node

/**
 * The CI impact planner: builds the test plan for a diff (`buildCiTestPlan`) and emits it for ci.yml.
 *
 * Its path rules, manifest verdicts, repository inputs and output live in
 * `scripts/lib/ciPlan*.js`. Builtins only: the planner runs before `npm ci`.
 */

import { isDirectlyInvoked } from './lib/directInvocation.js';
import { resolveDbTestFiles } from './lib/dbTestFiles.js';
import { BROWSER_SUITES, browserShardSlice } from './lib/browserSuites.js';
import { browserTestProfileFiles } from './lib/browserTestProfiles.js';
import { formatReachSummary, isClientBrowserSuite } from './lib/importReach.js';
import { guardRunnerFor, isGuardCheck } from './lib/guardScanners.js';
import {
  DB_RISK_RULES, DB_SCHEMA_TEST_RE, DOCKER_CONTAINMENT_LIVE_PATH_RE, LINUX_CONTAINMENT_PATH_RE, MACOS_NATIVE_PATH_RE,
  MAX_CHANGED_CODE_FILES, NODE_MINIMUM_PATH_RE, SLASHDO_CONTRACT_SOURCE_FILES, SLASHDO_CONTRACT_TEST_FILES,
  SUPERCOLLIDER_LIVE_PATH_RE, browserSuitesIn, featureDirectory, fixtureOwnerFor,
  fullTriggersFor, getAlwaysRunTests, hasWindowsRiskFile, isDocumentationOnly, isExecutable, isGateToolingTest, isGeneratedData,
  isKnownByName, isLintSurface, isServerRunnerFile, isServerSeed, isSharedClientDependency,
  isTestFile, pathMatchesFeature, runnerForTest, serverSeedTestsFor, splitByRunner,
  structuralTestsFor, toolingTestsFor, touchesJobInputs, uniqueSorted, windowsContractTests, windowsSelectionFor,
} from './lib/ciPlanRules.js';
import {
  FULL_SUITE_SHARDS, MAX_TARGETED_TEST_FILES, PR_DB_TEST_FILES, emitGitHubPlan, reachCount, runnerShardCount, shardIndexes,
  suiteReasonsFor,
} from './lib/ciPlanOutput.js';
import { collectPlanInputs, collectPreviousTexts } from './lib/ciPlanInputs.js';
import { DEPENDENCY_MANIFEST_RE, macosDependencyRisk } from './lib/ciPlanDependencies.js';
import { selectShellFiles } from './lib/shellcheck.js';
import { changedReleaseVersion } from './release-version-change.js';

/**
 * Whether this plan's server job needs `lib/slashdo` initialized.
 *
 * A broad related run can include the real review workflow through transitive
 * dependencies even when few tests were selected explicitly. Use the same
 * server fan-out decision as the job matrix for that case.
 */
export const needsSlashdoSubmodule = (plan) => Boolean(
  plan.full
  || plan.shards?.server?.length > 1
  || plan.server.files.length > MAX_TARGETED_TEST_FILES
  || plan.server.files.some((path) => SLASHDO_CONTRACT_TEST_FILES.includes(path))
  || plan.server.sources.some((path) => SLASHDO_CONTRACT_SOURCE_FILES.includes(path))
);

// Guarded by trackedSet like every other selector: an untracked path handed to
// Vitest as an exact selector makes the run exit non-zero.
const alwaysRunTests = (trackedSet) => getAlwaysRunTests([...trackedSet]).filter((path) => trackedSet.has(path));

const skippedRunner = () => ({ mode: 'skip', files: [], sources: [] });

const isDatabaseRisk = (path) => DB_RISK_RULES.some((rule) => rule.test(path));

/**
 * Build a conservative PR test plan.
 *
 * "files" mode is used only when every executable change belongs to a
 * directory-scoped feature (for example services/sprites + components/sprites).
 * Flat/shared files fall back to Vitest's import-graph-aware "related" mode,
 * while dependency, build and test configuration force the complete suite.
 */
/**
 * Whether a forced-full push to main may run the generated-data plan: the last green run is this push's first parent (`predecessorGreenSha`, from scripts/ci-base-sha.js) and the complete two-tree diff against it lists only generated data. `gatedChangedFiles` is the --no-renames diff, so moving the snapshot to another path lists that path too and keeps the full plan; a missing, empty or unreadable diff does as well.
 */
export function isGeneratedSnapshotPush({
  forceFull = false, gatedBaseSha, predecessorGreenSha, gatedChangedFiles = null,
} = {}) {
  return forceFull && Boolean(gatedBaseSha) && gatedBaseSha === predecessorGreenSha
    && Array.isArray(gatedChangedFiles) && gatedChangedFiles.length > 0
    && gatedChangedFiles.every(isGeneratedData);
}

function snapshotPushPlan({ gatedBaseSha, gatedChangedFiles, trackedFiles = [] }) {
  const plan = buildSuitePlan(gatedChangedFiles, { trackedFiles });
  return { ...plan, reason: `generated snapshot push: only ${plan.changedFiles.join(', ')} changed since the green first parent ${gatedBaseSha.slice(0, 9)}` };
}

/**
 * The CI plan for a diff: the test-suite selection plus whether each
 * path-gated job (Linux containment, SuperCollider live, Docker containment
 * live, macOS native, Node minimum) runs.
 *
 * The static import closures of the single-purpose jobs come from
 * collectPlanInputs(). A missing closure (null) runs its job.
 *
 * A forced-full plan runs every gated job, except when `gatedChangedFiles` is
 * an array: a push to `main` whose diff against the last green push or
 * schedule run is known (`CI_GATED_BASE_SHA`). Then the gated jobs and the
 * Windows native job are decided from that diff exactly as a pull request
 * would decide them, while the primary suites stay full. null keeps them all.
 */
export function buildCiTestPlan(changedFiles, options = {}) {
  const snapshotScoped = isGeneratedSnapshotPush(options);
  const rawTier = options.ciTier ?? null;
  // Release version bumps and explicit full runs always certify the complete matrix.
  const ciTier = options.releaseVersionChanged ? 'full' : rawTier;
  const effectiveOptions = { ...options, ciTier };
  const plan = snapshotScoped
    ? snapshotPushPlan(effectiveOptions)
    : buildSuitePlan(changedFiles, effectiveOptions);
  const {
    forceFull = false, linuxContainmentInputs = null, supercolliderLiveInputs = null,
    dockerContainmentLiveInputs = null, serverReach = null, clientReach = null, trackedFiles = [],
    gatedChangedFiles = null, gatedDependencyChanges = {},
  } = effectiveOptions;
  const gatedFull = forceFull && Array.isArray(gatedChangedFiles);
  const gateFiles = gatedFull ? uniqueSorted(gatedChangedFiles.filter(Boolean)) : plan.changedFiles;
  // Forced full without a known green base: every gated job runs.
  const gate = (decide) => (forceFull && !gatedFull) || decide(gateFiles);
  // Informational: names the changed source behind a large related selection
  // (#12285). It never changes what runs.
  const reachNote = (runner, report) => (!plan.full && plan[runner].mode === 'related' ? formatReachSummary(report) : '');
  const reachNotes = { server: reachNote('server', serverReach), client: reachNote('client', clientReach) };
  const suiteReasons = Object.fromEntries(Object.entries(plan.suiteReasons).map(([suite, reason]) => [suite,
    reachNotes[suite] ? `${reason}; ${reachNotes[suite]}` : reason]));

  // Tiered CI placement (docs/TESTING_STRATEGY.md):
  // - `pr`: fast PR gate — the tests nearest to the diff (pullRequestSuitePlan), no
  //   server/client real-Chromium browser suites, no native/container/Node-minimum
  //   jobs, and direct-path DB gating only.
  // - `push`: post-merge main verification — full server + 2-shard happy-dom
  //   client + lint/build + merged test-memo seeding, direct-path DB only, and
  //   browser/native/container coverage left to schedule/release.
  // - `full` (schedule, dispatch, release, workflow_call): complete matrix.
  if (ciTier === 'pr' || (ciTier === 'push' && !snapshotScoped)) {
    // null: a push with no green base to compare with runs every DB test.
    const dbFiles = ciTier === 'pr' ? plan.changedFiles
      : Array.isArray(gatedChangedFiles) ? gatedChangedFiles.filter(Boolean) : null;
    const dbLiveRestore = dbFiles === null || dbFiles.some(isDatabaseRisk);
    return {
      ...finishPlan({
        ...plan,
        skipClientBrowser: true,
        browserFiles: [],
        db: dbLiveRestore || resolveDbTestFiles(dbFiles).some((path) => trackedFiles.includes(path)),
        dbLiveRestore,
        windows: false,
        windowsFiles: [],
        windowsNote: ciTier === 'pr'
          ? 'deferred to schedule and release (docs/TESTING_STRATEGY.md)'
          : 'deferred to schedule and release on ordinary main pushes (docs/TESTING_STRATEGY.md)',
      }, { ...effectiveOptions, skipClientBrowser: true }),
      nativeGated: ciTier === 'push',
      releaseVersionChanged: Boolean(options.releaseVersionChanged),
      snapshotScoped,
      linuxContainment: false,
      supercolliderLive: false,
      dockerContainmentLive: false,
      macosNative: false,
      nodeMinimum: false,
    };
  }

  let gatedWindows = {};
  if (gatedFull) {
    const { windows, windowsNote } = windowsSelectionFor(gateFiles, gatedDependencyChanges);
    const fields = {
      windows,
      windowsFiles: windows ? windowsContractTests(new Set(trackedFiles)) : [],
      windowsNote: [`native jobs gated on ${gateFiles.length} file(s) changed since the last green main run`, windowsNote]
        .filter(Boolean).join('; '),
    };
    gatedWindows = { ...fields, suiteReasons: { ...suiteReasons, windows: suiteReasonsFor({ ...plan, ...fields }).windows } };
  }
  return {
    ...plan,
    suiteReasons,
    ...gatedWindows,
    // A gated push still is not complete-run evidence: ci.yml withholds the
    // Full CI Gate marker that release reuse trusts (scripts/verify-ci-status.js).
    nativeGated: gatedFull,
    releaseVersionChanged: Boolean(options.releaseVersionChanged),
    snapshotScoped,
    linuxContainment: gate((files) => touchesJobInputs(files, linuxContainmentInputs, LINUX_CONTAINMENT_PATH_RE)),
    supercolliderLive: gate((files) => touchesJobInputs(files, supercolliderLiveInputs, SUPERCOLLIDER_LIVE_PATH_RE)),
    dockerContainmentLive: gate((files) => touchesJobInputs(files, dockerContainmentLiveInputs, DOCKER_CONTAINMENT_LIVE_PATH_RE)),
    macosNative: gate((files) => files.some((path) => MACOS_NATIVE_PATH_RE.test(path) && !DEPENDENCY_MANIFEST_RE.test(path))
      || macosDependencyRisk(files, gatedFull ? gatedDependencyChanges : options.dependencyChanges)),
    nodeMinimum: gate((files) => files.some((path) => NODE_MINIMUM_PATH_RE.test(path))),
  };
}

function buildSuitePlan(changedFiles, {
  trackedFiles = [],
  // Import reach reports explain fan-out. When a scoped server plan stays on
  // one shard, the planner measures diff-dependent reach (including non-JS /
  // bounded-dynamic / path inputs) to confirm whether it stays under the cap.
  serverReach = null,
  clientReach = null,
  serverRelatedCount,
  // clientBrowserSuiteReach(): the real-Chromium client suites the change
  // reaches; 4–7 fan out to 2 shards and 8+ to the full client matrix.
  clientBrowserReach = null,
  ciTier = null,
  forceFull = false,
  forceFullReason = 'full CI requested',
  browserProfile,
  // Changed source path → tracked test files naming its basename (see
  // sourceReferencePattern). Covers every changed source, not only python
  // scripts — see rule 1 of issue #6363.
  pathContractTests = {},
  // Repository-derived browser dependencies; null means discovery failed and
  // a shared-source change must retain conservative full coverage.
  clientDependencies = [],
  // Client test → shared dependencies; null conservatively retains that test.
  // Kept separate from production dependencies so fixtures never force a build.
  clientTestDependencies = {},
  // What the live restore test can load, literal deferred imports included; null means
  // discovery was inconclusive. The other database tests' imports never select the DB job
  // (docs/TESTING_STRATEGY.md, decision 3).
  dbLiveRestoreInputs = [],
  // The tests nearest to the diff, nearest first (scripts/lib/nearestTests.js); read by the `pr` tier only.
  nearestTests = [],
  // Registered suite → reachable files; null retains that suite conservatively.
  browserDependencies = {},
  // Changed dependency manifest → classifyDependencyChange() verdict. A
  // manifest with no verdict escalates Windows (fail closed).
  dependencyChanges = {},
  // Precomputed shebang-verified POSIX shell scripts among changed present files.
  shellFiles = null,
} = {}) {
  const changed = uniqueSorted(changedFiles.filter(Boolean));
  const trackedSet = new Set(trackedFiles);

  const effectiveBrowserProfile = browserProfile ?? (forceFull ? 'full' : 'smoke');
  const { earlyPlan, relevant } = selectEarlySuitePlan(changed, trackedSet, {
    ciTier, forceFull, forceFullReason, dependencyChanges, browserProfile: effectiveBrowserProfile,
  });
  if (earlyPlan) return earlyPlan;
  if (ciTier === 'pr') {
    return pullRequestSuitePlan(changed, relevant, trackedSet, { nearestTests, browserProfile: effectiveBrowserProfile, shellFiles });
  }

  const { executable, fixtureTests, unknown, missingFixtureOwners } = classifyNonExecutableChanges(relevant, trackedSet);
  if (unknown.length > 0) {
    return fullPlan(changed, `unclassified changed file: ${unknown[0]}`, { trackedSet, browserProfile: effectiveBrowserProfile });
  }
  if (missingFixtureOwners.length > 0) {
    return fullPlan(changed, `fixture owner not tracked: ${missingFixtureOwners[0]}`, { trackedSet, browserProfile: effectiveBrowserProfile });
  }
  const executableSources = executable.filter((path) => !isTestFile(path));
  if (executableSources.length > MAX_CHANGED_CODE_FILES) {
    return fullPlan(changed, `wide change (${executableSources.length} executable source files)`, { trackedSet, windowsRelevant: false, browserProfile: effectiveBrowserProfile });
  }

  // `changed` includes deleted paths (diff-filter ACMRD), but a deleted test
  // file passed as an exact Vitest selector makes the runner exit non-zero on
  // an otherwise-valid deletion PR — trackedSet (git ls-files) excludes it.
  const directTests = executable.filter(isTestFile).filter((path) => trackedSet.has(path));
  const { jsSources, namedSources, serverSources, clientSources, serverSeeds, unscopedReason } =
    classifySources(executable, trackedSet, clientDependencies);
  if (unscopedReason) return fullPlan(changed, unscopedReason, { trackedSet, browserProfile: effectiveBrowserProfile });

  const hasServerSource = serverSources.length > 0;
  const hasClientSource = clientSources.length > 0;
  const hasServerSeed = serverSeeds.length > 0;
  const serverFeatures = uniqueSorted(serverSources.map(featureDirectory).filter(Boolean));
  const clientFeatures = uniqueSorted(clientSources.map(featureDirectory).filter(Boolean));
  const { selectedTests, serverFiles, clientFiles, unnamedSource } = collectExplicitTests({
    changed, trackedFiles, trackedSet, directTests, fixtureTests, serverSeeds,
    serverFeatures, clientFeatures, namedSources, jsSources, clientTestDependencies, pathContractTests,
  });
  if (unnamedSource) {
    return fullPlan(changed, `no test names this file: ${unnamedSource}`, { trackedSet, browserProfile: effectiveBrowserProfile });
  }

  const server = buildRunnerSelection(serverFiles, serverSources);
  const client = buildRunnerSelection(clientFiles, clientSources);

  const dbTests = new Set(resolveDbTestFiles(trackedFiles));
  const dbLiveRestore = executable.some(isDatabaseRisk)
    || serverSources.some((path) => dbLiveRestoreInputs === null || dbLiveRestoreInputs.includes(path));
  const db = dbLiveRestore || selectedTests.some((path) => dbTests.has(path));

  const windows = hasWindowsRiskFile(changed);

  const reason = selectScopedReason({
    serverFeatures, clientFeatures, serverSources, clientSources, namedSources, jsSources, fixtureTests, serverSeeds,
  });

  // Deleted paths cannot be passed as exact lint selectors.
  const shellSet = shellFiles ? new Set(shellFiles) : null;
  const lintFiles = changed.filter((path) => isLintSurface(path, { shellFiles: shellSet }) && trackedSet.has(path));
  const shellLint = lintFiles.some((path) => (shellSet ? shellSet.has(path) : selectShellFiles([path]).length > 0));

  return finishPlan({
    full: false,
    reason,
    changedFiles: changed,
    server,
    client,
    browserFiles: browserSuitesIn([
      ...serverFiles,
      ...BROWSER_SUITES.filter((suite) => trackedSet.has(suite)
        && serverSources.some((source) => browserDependencies[suite] === null
          || browserDependencies[suite]?.includes(source))),
    ]),
    db,
    dbLiveRestore,
    lint: { mode: lintFiles.length > 0 ? 'files' : 'skip', files: lintFiles },
    shellLint,
    build: hasClientSource,
    smoke: hasServerSource || hasServerSeed,
    windows,
    windowsFiles: windows ? windowsContractTests(trackedSet) : [],
  }, {
    serverReach, clientReach, clientBrowserReach, browserProfile: effectiveBrowserProfile,
    serverRelatedCount,
  });
}

/**
 * A pull request's plan: its own tests and the guards, then the tests nearest to its sources while each suite's
 * single runner has room. No file widens it to a full run, however many modules import it: `main` runs every test
 * after the merge, and no automatic update installs a commit it did not pass (docs/TESTING_STRATEGY.md).
 */
function pullRequestSuitePlan(changed, relevant, trackedSet, { nearestTests, browserProfile, shellFiles = null }) {
  const sources = relevant.filter((path) => isExecutable(path) && !isTestFile(path));
  const own = [
    ...relevant.filter(isTestFile),
    ...relevant.flatMap((path) => fixtureOwnerFor(path)?.tests ?? []),
    ...relevant.flatMap((path) => serverSeedTestsFor(path, trackedSet)),
    ...structuralTestsFor(changed, trackedSet),
    ...alwaysRunTests(trackedSet),
    ...(sources.some(isDatabaseRisk) ? [...trackedSet].filter((path) => DB_SCHEMA_TEST_RE.test(path)) : []),
  ];
  // A structural guard check runs only inside its runner (#16996).
  const selectable = (paths, runner) => uniqueSorted(paths.map((path) => guardRunnerFor(path) ?? path))
    .filter((path) => trackedSet.has(path) && runnerForTest(path) === runner && !isClientBrowserSuite(path) && !BROWSER_SUITES.includes(path));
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
  const shellLint = lintFiles.some((path) => (shellSet ? shellSet.has(path) : selectShellFiles([path]).length > 0));
  return finishPlan({
    full: false,
    reason: 'pull request check: edited tests, guards and the nearest tests',
    changedFiles: changed,
    server: buildRunnerSelection(select('server'), []),
    client: buildRunnerSelection(select('client'), []),
    dbFiles: select('db', PR_DB_TEST_FILES),
    browserFiles: [],
    db: false,
    dbLiveRestore: false,
    lint: { mode: lintFiles.length > 0 ? 'files' : 'skip', files: lintFiles },
    shellLint,
    // The browser bundle imports server/lib modules too.
    build: sources.some((path) => path.startsWith('client/') || path.startsWith('server/lib/')),
    smoke: sources.some((path) => isServerSeed(path) || (isServerRunnerFile(path) && !isKnownByName(path))),
    windows: false,
    windowsFiles: [],
  }, { browserProfile, skipClientBrowser: true });
}

function selectEarlySuitePlan(changed, trackedSet, {
  ciTier, forceFull, forceFullReason, dependencyChanges, browserProfile,
}) {
  // Full validation widens the primary jobs; Windows still proves only its
  // supported native boundary, including scheduled and release validation.
  if (forceFull) {
    return { earlyPlan: fullPlan(changed, forceFullReason, { trackedSet, windowsRelevant: true, browserProfile }) };
  }

  // The first trigger determines the reason; Windows considers all triggers, so
  // an earlier client-only one never hides a lockfile change in the same diff.
  const { fullTriggers, windowsNote } = fullTriggersFor(changed, dependencyChanges, { ciTier });
  const relevant = changed.filter((path) => !isDocumentationOnly(path) && !isGeneratedData(path));
  if (fullTriggers.length > 0) {
    const reason = `${fullTriggers[0].reason}: ${fullTriggers[0].path}`;
    // A pull request that changes only one workspace's manifests or test, build or lint
    // configuration proves that workspace alone; `main` runs the other one (docs/TESTING_STRATEGY.md).
    const workspace = ciTier === 'pr' && relevant.length > 0 && !relevant.some(isSharedClientDependency)
      && ['client', 'server'].find((name) => relevant.every((path) => path.startsWith(`${name}/`)));
    if (workspace) {
      const suiteOf = (name) => (name === workspace ? { mode: 'full', files: [], sources: [] } : skippedRunner());
      return {
        earlyPlan: finishPlan({
          full: false,
          reason,
          changedFiles: changed,
          server: suiteOf('server'),
          client: suiteOf('client'),
          browserFiles: [],
          db: false,
          dbLiveRestore: false,
          lint: { mode: 'full', files: [] },
          shellLint: true,
          build: workspace === 'client',
          smoke: workspace === 'server',
          windows: false,
          windowsFiles: [],
        }, { browserProfile, skipClientBrowser: true }),
      };
    }
    const windowsRelevant = fullTriggers.some((trigger) => trigger.windowsRelevant);
    return { earlyPlan: fullPlan(changed, reason, { trackedSet, windowsRelevant, windowsNote, browserProfile }) };
  }

  if (relevant.length > 0) return { relevant };

  const dataOnly = changed.length > 0 && changed.every(isGeneratedData);
  const alwaysRun = dataOnly ? [] : alwaysRunTests(trackedSet);

  const { server: alwaysRunServer, client: alwaysRunClient } = splitByRunner(alwaysRun);
  const reason = dataOnly ? 'generated data-only change'
    : changed.length ? 'documentation-only change' : 'no changed files';
  const plan = {
    full: false,
    reason,
    changedFiles: changed,
    server: buildRunnerSelection(alwaysRunServer, []),
    client: buildRunnerSelection(alwaysRunClient, []),
    browserFiles: browserSuitesIn(alwaysRun),
    db: false,
    dbLiveRestore: false,
    lint: { mode: 'skip', files: [] },
    shellLint: false,
    build: false,
    smoke: false,
    windows: false,
    windowsFiles: [],
  };
  return { earlyPlan: finishPlan(plan, { browserProfile }) };
}

function classifyNonExecutableChanges(relevant, trackedSet) {
  const executable = [];
  const fixtureTests = [];
  const unknown = [];
  const missingFixtureOwners = [];
  for (const path of relevant) {
    const owner = fixtureOwnerFor(path);
    if (isExecutable(path)) executable.push(path);
    else if (!owner) unknown.push(path);
    if (!owner) continue;
    if (owner.tests.some((test) => !trackedSet.has(test) || !runnerForTest(test))) {
      missingFixtureOwners.push(path);
      continue;
    }
    fixtureTests.push(...owner.tests);
  }
  return { executable, fixtureTests, unknown, missingFixtureOwners };
}

function classifySources(executable, trackedSet, clientDependencies) {
  const sourceFiles = executable.filter((path) => !isTestFile(path));
  const unsupportedSource = sourceFiles.find((path) => (
    !isKnownByName(path) && !isServerRunnerFile(path) && !isServerSeed(path) && !path.startsWith('client/')
  ));
  if (unsupportedSource) {
    return { unscopedReason: `unmapped executable surface: ${unsupportedSource}` };
  }
  const deletedSource = sourceFiles.find((path) => !trackedSet.has(path));
  if (deletedSource) {
    // `vitest related` needs a real source path. A deleted module can still
    // affect importers, so widening is safer than silently dropping its side of
    // the graph.
    return { unscopedReason: `deleted executable source: ${deletedSource}` };
  }
  // Files known only by name never enter the import graph or a feature directory:
  // their selectors are the tests naming them, so they leave the JS-only scoping below.
  const namedSources = sourceFiles.filter(isKnownByName);
  const jsSources = sourceFiles.filter((path) => !isKnownByName(path));
  if (clientDependencies === null && jsSources.some((path) => path.startsWith('server/lib/'))) {
    return { unscopedReason: 'client dependency discovery unresolved' };
  }
  const clientDependencySet = new Set(clientDependencies || []);
  return {
    jsSources,
    namedSources,
    serverSources: jsSources.filter(isServerRunnerFile),
    clientSources: jsSources.filter((path) => path.startsWith('client/') || clientDependencySet.has(path)),
    serverSeeds: jsSources.filter(isServerSeed),
  };
}

function collectExplicitTests({
  changed, trackedFiles, trackedSet, directTests, fixtureTests, serverSeeds,
  serverFeatures, clientFeatures, namedSources, jsSources, clientTestDependencies, pathContractTests,
}) {
  const selectedTests = [
    ...directTests,
    ...fixtureTests,
    ...serverSeeds.flatMap((seed) => serverSeedTestsFor(seed, trackedSet)),
    ...structuralTestsFor(changed, trackedSet),
    ...alwaysRunTests(trackedSet),
    ...toolingTestsFor(changed, trackedSet),
    ...Object.entries(clientTestDependencies)
      .filter(([test, dependencies]) => trackedSet.has(test) && runnerForTest(test) === 'client'
        && jsSources.some((source) => isSharedClientDependency(source)
          && (dependencies === null || dependencies.includes(source))))
      .map(([test]) => test),
  ];

  // Gate-tooling suites name many paths while proving the planner, so such a hit
  // proves no coverage; toolingTestsFor and the memo closure are the selectors
  // that actually own them.
  const namingTests = (source) => (pathContractTests[source] || [])
    .filter((path) => trackedSet.has(path) && runnerForTest(path) && !isGateToolingTest(path));

  for (const source of namedSources) {
    const tests = namingTests(source);
    // A declared fixture owner already joined fixtureTests.
    if (tests.length === 0 && !fixtureOwnerFor(source)) return { unnamedSource: source };
    selectedTests.push(...tests);
  }

  // Every other changed source rides the same basename `git grep` lookup, but
  // additively: unlike a file known only by name, a JS/TS source is already
  // reachable through the import graph or a feature directory, so an empty hit
  // list here is not an error — it just means nothing reads this file as text.
  for (const source of jsSources) selectedTests.push(...namingTests(source));

  // Scope feature-directory matching by workspace (#17895): a client-only
  // component edit must not select server/DB/browser suites, and a server-only
  // service edit must not fan out client tests. Cross-workspace edges stay
  // explicit through pathContractTests, clientDependencies and clientTestDependencies.
  for (const testFile of trackedFiles.filter(isTestFile)) {
    const runner = runnerForTest(testFile);
    if ((runner === 'server' || runner === 'db')
      && serverFeatures.some((feature) => pathMatchesFeature(testFile, feature))) {
      selectedTests.push(testFile);
    } else if (runner === 'client'
      && clientFeatures.some((feature) => pathMatchesFeature(testFile, feature))) {
      selectedTests.push(testFile);
    }
  }

  // A structural guard check runs only inside its runner (#16996): the Vitest
  // configs exclude its directory, so a selector that names one means the runner.
  const runnable = selectedTests.map((path) => (isGuardCheck(path) ? guardRunnerFor(path) : path))
    .filter((path) => trackedSet.has(path));
  const serverFiles = uniqueSorted(runnable.filter((path) => runnerForTest(path) === 'server'));
  const clientFiles = uniqueSorted(runnable.filter((path) => runnerForTest(path) === 'client'));

  return { selectedTests, serverFiles, clientFiles };
}

// Explicit selectors are additive to import-graph traversal. Any behavioral
// source needs a related invocation, even without an explicit test match.
function buildRunnerSelection(files, sources) {
  if (sources.length > 0) return { mode: 'related', files, sources };
  if (files.length > 0) return { mode: 'files', files, sources: [] };
  return skippedRunner();
}

function selectScopedReason({
  serverFeatures, clientFeatures, serverSources, clientSources, namedSources, jsSources, fixtureTests, serverSeeds,
}) {
  const features = uniqueSorted([...serverFeatures, ...clientFeatures]);
  if (features.length) return `targeted features: ${features.join(', ')}`;
  if (jsSources.length === 0 && namedSources.length > 0) return 'tests that name the changed files';
  if (jsSources.length === 0 && fixtureTests.length > 0) return 'text fixture owners';
  if (serverSources.length === 0 && clientSources.length === 0 && namedSources.length === 0 && serverSeeds.length > 0) {
    return 'server seed contracts';
  }
  return 'Vitest related-test fallback';
}

/** The derived fields every plan carries: per-suite reasons and shard matrices. */
const finishPlan = (plan, options = {}) => {
  const reachSelected = { server: reachCount(options.serverReach), client: reachCount(options.clientReach) };
  // Explicit real-Chromium selectors, plus the ones a related walk reaches.
  const browserSuites = {
    server: 0,
    client: new Set([
      ...plan.client.files.filter(isClientBrowserSuite),
      ...(plan.client.mode === 'related' ? options.clientBrowserReach?.suites ?? [] : []),
    ]).size,
  };
  const skipClientBrowser = Boolean(options.skipClientBrowser || plan.skipClientBrowser);
  const linuxShards = (runner) => {
    const reach = runner === 'server' ? options.serverRelatedCount ?? reachSelected.server : reachSelected.client;
    const count = runnerShardCount(runner, plan[runner], reach, browserSuites[runner], { skipClientBrowser });
    return shardIndexes(count > 1 ? 'full' : plan[runner].mode, count);
  };
  const browserSuitesSelected = plan.browserFiles.length;
  const browserShardCount = browserSuitesSelected >= FULL_SUITE_SHARDS.browser ? FULL_SUITE_SHARDS.browser
    : browserSuitesSelected >= 4 ? 4
      : browserSuitesSelected > 1 ? 2 : 1;
  const browserProfile = options.browserProfile ?? (options.forceFull ? 'full' : 'smoke');
  const activeBrowserFiles = browserTestProfileFiles(browserProfile, plan.browserFiles);
  // Filter out empty browser shards while preserving `browserShardCount` so
  // CI_SHARD (<index>/<browserShardCount>) and memo partition keys stay stable.
  const activeBrowserShards = browserSuitesSelected === 0
    ? [1]
    : shardIndexes('full', browserShardCount).filter((index) => (
      browserShardSlice(activeBrowserFiles, { index, count: browserShardCount }, browserProfile).length > 0
    ));
  const shards = {
    server: linuxShards('server'),
    client: linuxShards('client'),
    browser: activeBrowserShards.length > 0 ? activeBrowserShards : [1],
  };
  return {
    ...plan,
    browserShardCount,
    slashdo: needsSlashdoSubmodule({ ...plan, shards }),
    suiteReasons: suiteReasonsFor({ ...plan, shards, reachSelected, browserSuites, serverRelatedCount: options.serverRelatedCount }),
    shards,
  };
};

/** Full primary coverage, with native Windows contracts only when relevant. */
function fullPlan(changedFiles, reason, options = {}) {
  const { trackedSet = new Set(), windowsRelevant = true, windowsNote = '' } = options;
  const windows = windowsRelevant || hasWindowsRiskFile(changedFiles);
  return finishPlan({
    full: true,
    reason,
    changedFiles,
    server: { mode: 'full', files: [], sources: [] },
    client: { mode: 'full', files: [], sources: [] },
    browserFiles: browserSuitesIn([...trackedSet]),
    db: true,
    dbLiveRestore: true,
    lint: { mode: 'full', files: [] },
    shellLint: true,
    build: true,
    smoke: true,
    windows,
    windowsFiles: windows ? windowsContractTests(trackedSet) : [],
    windowsNote,
  }, options);
}

/**
 * `--prune-browser-shards`: the impact job's second pass, after the plan step. Never fails the job: any
 * error leaves the planner's matrix in place, because ci.yml reads the pruned outputs only when set.
 */
async function pruneBrowserShardsMain() {
  try {
    const { pruneBrowserShardsFromEnv } = await import('./lib/browserShardPrune.js');
    pruneBrowserShardsFromEnv();
  } catch (error) {
    console.log(`🧠 Browser shard pre-filter skipped, keeping the planned shards: ${String(error?.message ?? error).split('\n')[0]}`);
  }
}

async function main() {
  if (process.argv.includes('--prune-browser-shards')) return pruneBrowserShardsMain();
  const requestedFull = process.env.CI_FORCE_FULL === 'true';
  const rawEventTier = process.env.CI_EVENT_TIER || '';
  const ciTier = ['pr', 'push', 'full'].includes(rawEventTier) ? rawEventTier : null;
  // A pull-request checkout is GitHub's merge ref; its first parent is the
  // base used for this exact plan. Non-PR full runs need no PR diff base.
  const base = process.env.CI_BASE_SHA;
  if (!requestedFull && !base) {
    throw new Error('CI_BASE_SHA is required unless CI_FORCE_FULL=true.');
  }
  const releaseVersionChanged = Boolean(base && changedReleaseVersion(base));
  const forceFull = requestedFull || releaseVersionChanged;
  const forceFullReason = releaseVersionChanged ? 'release gate: root package.json version changed' : undefined;
  const changedFilesOverride = process.env.CI_CHANGED_FILES === undefined
    ? undefined
    : JSON.parse(process.env.CI_CHANGED_FILES);
  if (changedFilesOverride !== undefined
    && (!Array.isArray(changedFilesOverride) || changedFilesOverride.some((path) => typeof path !== 'string'))) {
    throw new Error('CI_CHANGED_FILES must be a JSON array of repository-relative path strings.');
  }
  const browserProfile = process.env.PORTOS_BROWSER_TEST_PROFILE || undefined;
  const gatedBaseSha = process.env.CI_GATED_BASE_SHA || undefined;
  const predecessorGreenSha = process.env.CI_PREDECESSOR_GREEN_SHA || undefined;
  let moduleGraph = null;
  const {
    changedFiles, trackedFiles, shellFiles, pathContractTests, clientDependencies, clientTestDependencies,
    dbLiveRestoreInputs, browserDependencies,
    dependencyChanges, linuxContainmentInputs, supercolliderLiveInputs, dockerContainmentLiveInputs, serverReach,
    clientReach, clientBrowserReach, gatedChangedFiles, gatedDependencyChanges,
  } = collectPlanInputs({
    baseSha: base,
    forceFull,
    changedFiles: changedFilesOverride,
    gatedBaseSha,
    ciTier,
    onModuleGraph: (graph) => { moduleGraph = graph; },
  });
  const options = {
    trackedFiles,
    shellFiles,
    ciTier,
    forceFull,
    forceFullReason,
    browserProfile,
    releaseVersionChanged,
    pathContractTests,
    clientDependencies,
    clientTestDependencies,
    dbLiveRestoreInputs,
    browserDependencies,
    dependencyChanges,
    linuxContainmentInputs,
    supercolliderLiveInputs,
    dockerContainmentLiveInputs,
    serverReach,
    clientReach,
    clientBrowserReach,
    gatedChangedFiles,
    gatedDependencyChanges,
    gatedBaseSha,
    predecessorGreenSha,
  };
  if (ciTier === 'pr' && !forceFull) {
    const { nearestTests } = await import('./lib/nearestTests.js');
    const cwd = process.cwd();
    const previousTexts = collectPreviousTexts(changedFiles, { cwd, baseSha: base });
    ({ tests: options.nearestTests } = await nearestTests(trackedFiles, changedFiles, undefined,
      { pathContractTests, previousTexts, workingTreeFiles: [], database: true, cwd }));
  }
  let plan = buildCiTestPlan(changedFiles, options);
  if (plan.server.mode === 'related' && plan.shards.server.length === 1) {
    const { countServerRelatedTests } = await import('./lib/testMemoRunner.js');
    const serverRelatedCount = countServerRelatedTests(plan.server, process.cwd(), MAX_TARGETED_TEST_FILES + 1, {
      graph: moduleGraph,
    });
    if (serverRelatedCount > MAX_TARGETED_TEST_FILES) {
      plan = buildCiTestPlan(changedFiles, { ...options, serverRelatedCount });
    }
  }
  emitGitHubPlan(plan, { gatedBaseSha });
}

if (isDirectlyInvoked(import.meta.url)) await main();
