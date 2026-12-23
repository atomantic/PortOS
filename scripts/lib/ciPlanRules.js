/**
 * Path rules of the CI impact planner: which changed path forces a full plan, selects Windows, a runner, a fixture owner or a guard.
 *
 * Pure data and predicates over repo-relative paths, split out of
 * `scripts/ci-test-plan.js` (#16998), which re-exports the public names.
 * Builtins only: the planner runs before `npm ci`.
 */

import { join } from 'path';
import { OPERATOR_SCRIPT_CALLER_FILES } from '../../server/lib/apiRouteCallerAllowlist.js';
import { CLIENT_LINT_RE, SERVER_LINT_RE } from './serverLintSurface.js';
import { selectShellFiles } from './shellcheck.js';
import { resolveDbTestFiles } from './dbTestFiles.js';
import { guardTestFiles, isGuardTest } from './guardScanners.js';
import { BROWSER_SUITES } from './browserSuites.js';
import { describeDependencyVerdict, escalated, windowsInstalls } from './ciPlanDependencies.js';
import { escapeRegExp } from '../../server/lib/textUtils.js';
import {
  FULL_TRIGGER_RULES, WINDOWS_RISK_RULES, WINDOWS_CONTRACT_TESTS, IRREVERSIBLE_RULES, DOCUMENTATION_RULES, GENERATED_DATA_RULES, FIXTURE_OWNERS,
} from './ciPlanRiskRules.js';

export {
  WINDOWS_RISK_RULES, WINDOWS_CONTRACT_TESTS, DB_RISK_RULES, FIXTURE_OWNERS, SLASHDO_GITLINK_PATH,
  SLASHDO_CONTRACT_TEST_FILES, SLASHDO_CONTRACT_SOURCE_FILES, LINUX_CONTAINMENT_TESTS, LINUX_CONTAINMENT_ENTRIES,
  LINUX_CONTAINMENT_PATH_RE, SUPERCOLLIDER_LIVE_ENTRIES, SUPERCOLLIDER_LIVE_PATH_RE,
  DOCKER_CONTAINMENT_LIVE_ENTRIES, DOCKER_CONTAINMENT_LIVE_PATH_RE, MACOS_NATIVE_TESTS, MACOS_NATIVE_PATH_RE,
  NODE_MINIMUM_PATH_RE,
} from './ciPlanRiskRules.js';

const TEST_FILE_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$/i;
// `git grep` pathspecs matching every extension TEST_FILE_RE recognizes. A
// hardcoded `*.test.js`/`.jsx` pair would silently stop finding a `.test.ts(x)`
// or `.spec.*` contract test added later, reopening the exact under-selection
// bug the basename lookup in ciPlanInputs.js exists to close — the later trackedSet +
// runnerForTest(isTestFile) filter already narrows a broad hit back down, so
// over-matching here costs nothing.
export const TEST_FILE_GLOBS = ['*.test.*', '*.spec.*'];
export const PROMPT_STAGE_GUARD = 'scripts/generate-prompt-stage-call-sites.test.js';
// CLIENT_LINT_RE and SERVER_LINT_RE live in scripts/lib/serverLintSurface.js
// so the planner and the runner cannot drift, and so a pregate fixture can stub
// the lint runner without unloading the planner.
export const isLintSurface = (path) => CLIENT_LINT_RE.test(path) || SERVER_LINT_RE.test(path) || selectShellFiles([path]).length > 0;
const EXECUTABLE_RE = /\.(?:cjs|css|html|js|jsx|json|mjs|sql|ts|tsx|ya?ml)$/i;
export const MAX_CHANGED_CODE_FILES = 100;

// Python sidecar scripts (`scripts/ml/generate_ltx2.py`, …). Vitest's import graph
// cannot reach into them, but their contracts are pinned by suites that read
// the .py source as text, so collectPlanInputs() finds the suites naming each changed script
// with `git grep` and the plan runs exactly those — failing closed to the full
// suite for a script nothing names.
const PYTHON_SCRIPT_RE = /^scripts\/(?:ml\/(?:[^/]+\/)*)?[^/]+\.py$/;

// Contract tests read a subject file with `readFileSync` (a cross-tree mirror
// parity test, `server/lib/navManifest.js` reading 20+ client files by path)
// instead of importing it, so no `vitest related` import edge reaches them
// either. `collectPlanInputs()` finds the tests naming a changed file's basename,
// the same mechanism the python case above uses, and generalizes
// it to every changed source — not only `.py` (issue #6363).
/** Matches a test that names this source file by its literal basename. */
export const sourceReferencePattern = (sourcePath) => (
  `(^|[^A-Za-z0-9_])${escapeRegExp(sourcePath.slice(sourcePath.lastIndexOf('/') + 1))}([^A-Za-z0-9_]|$)`
);

// Contract guards that run on EVERY plan, whatever the impact scope selects.
//
// Two kinds of test land here, and both share one property: no impact scope can
// be trusted to select them, because what they assert is not reachable through
// the import graph the scoped modes walk.
//
//   1. Cross-install contract snapshots. `taskPromptDefaults.test.js` pins the
//      prompt-upgrade contract (AGENTS.md "Distribution model"): edit a
//      preserved historical default and other installs stop recognizing their
//      stored prompt, so they are treated as having customized it and stay on
//      it forever. Nothing else in the suite notices.
//
//   2. Repo-hygiene guards that enumerate the tracked tree with `git grep` /
//      `git ls-files` and assert over files they never import (issue #5055).
//      Impact selection is import-graph-driven by construction, so it has no
//      edge that can reach them: the violating file is some *other* file, in
//      some other directory, that the guard only ever sees as a path string.
//      They sat structurally unselectable — the agent-instructions guard
//      went red on `main` and stayed there while every PR reported green — and
//      the always-run list is the only mechanism that can reach them at all.
//      This half is selected by filename (#16553): every tracked
//      `*.guard.test.js` (getGuardTests). Nearly all of them are checks in a
//      `server/test/guards/<subject>/` directory that the subject's runner
//      (`<subject>.guard.test.js` beside it) runs in one worker over one shared
//      corpus (#16996), so a new scanner registers by being placed there; the
//      doc-parity guards, which compare a .md against source they read rather
//      than import, are checks there too.
//      server/test/guards/repo/repo-scan-guards.test.js fails a scanner that is
//      neither suffixed nor in a guard directory.
//
// Everything here is deliberately cheap: it reads only prompt data or `git`
// output, which is affordable on every PR including documentation-only ones,
// where the alternative is reasoning per-scope about what can reach it. The
// separate guard files once measured ~23s of a 27s focused pregate (#16086),
// mostly per-file worker startup and the same tree listed and read dozens of
// times; one runner per subject over one corpus is what keeps the set cheap. A
// behavioural test that no scan needs does not belong here: a suite that mixes
// the two keeps its scan in a check module.
//
// The explicit list holds only what the suffix does not: guards whose file is
// not named as one.
export const EXPLICIT_ALWAYS_RUN_TESTS = [
  // Route policy scans depend on independently changed files (#13224).
  'server/lib/apiRouteParity.test.js',
  'server/lib/hostControlRoutes.test.js',
  // Base-relative server import-growth guard (#7993): a new eager edge in a widely
  // reached module multiplies across suites this file does not import. Reads CI_BASE_SHA
  // and fails closed when that commit cannot be read; pregate forwards the plan's base.
  'server/lib/importScoping.test.js',
  // Prompt-upgrade contract: JSON edits have no import edge here.
  'server/services/taskPromptDefaults.test.js',
  // Size ratchet over rendered claim prompts (#16409): growth comes from edits to any prompt
  // fragment the claim composers import, which no scope reliably selects it for.
  'server/services/taskPromptDefaults/claimPromptSize.test.js',
];

const REPO_ROOT = join(import.meta.dirname, '..', '..');

/**
 * Tracked tree guards, selected by the `*.guard.test.js` suffix (#16553). One
 * `git ls-files`, no test source read. Lazy and memoized: listing spawns git,
 * and pregate must not start a subprocess before it has validated its arguments.
 */
let guardTests;
export const getGuardTests = () => (guardTests ??= guardTestFiles(REPO_ROOT));

/** Client guards are reached by structuralTestsFor on any client/src js(x) change. */
const isClientGuard = (path) => path.startsWith('client/src/');

let alwaysRun;
const alwaysRunFrom = (guards) => [...new Set([
  ...EXPLICIT_ALWAYS_RUN_TESTS,
  ...guards.filter((path) => !isClientGuard(path)),
])].sort();

export const getAlwaysRunTests = (trackedFiles) => trackedFiles
  ? alwaysRunFrom(trackedFiles.filter(isGuardTest))
  : (alwaysRun ??= alwaysRunFrom(getGuardTests()));

// The gate-tooling suites exercise CI/pregate machinery. Suites that spawn git
// or carry `test-memo: never` cannot earn a narrowing record, and `related`
// selection used to fail closed into every plan whatever the diff touched (#16798).
// The planner now selects them when a diff touches a TOOLING_OWNER_RE path, and
// `planTestMemo` keeps one from the related walk only when a changed source reaches
// its closure or inputs. Full plans and every push to main still run all of them.
// Before adding a file, audit its real-tree reads: each must sit under
// TOOLING_OWNER_RE or inside the test's module closure. A test that asserts over
// other tracked files stays out (runCiTestsClientFixture.test.js is that half of
// run-ci-tests.test.js, split off so the rest can be listed).
export const TOOLING_TESTS = [
  'scripts/browser-fidelity.test.js',
  'scripts/ci-base-sha.test.js',
  'scripts/ci-dependabot-admission.test.js',
  'scripts/ci-test-diagnostics.test.js',
  'scripts/ci-test-memo-cache.test.js',
  'scripts/ci-test-plan.test.js',
  'scripts/lib/guardScanners.test.js',
  'scripts/lib/importReach.test.js',
  'scripts/lib/testMemo.test.js',
  'scripts/lib/testMemo.dynamicPaths.test.js',
  'scripts/lib/testMemo.fileFacts.test.js',
  'scripts/lib/testMemo.gitAndTools.test.js',
  'scripts/lib/testMemo.recorded.test.js',
  'scripts/lib/testMemo/factsCache.test.js',
  'scripts/lib/testMemoRunner.test.js',
  'scripts/lib/testMemoRunner.sharding.test.js',
  'scripts/lib/testMemoRunner.vitestRecord.test.js',
  'scripts/pregate.test.js',
  'scripts/lib/pregateStages.test.js',
  'scripts/lib/pregateResources.test.js',
  'scripts/lib/pregateGitState.test.js',
  'scripts/lib/pregateFocusedPlan.test.js',
  'scripts/lib/pregateTreeStability.test.js',
  'scripts/lib/pregateProcessGroup.test.js',
  'scripts/lib/pregateProcessGroup.darwin.test.js',
  'scripts/rebalance-server-shards.test.js',
  'scripts/run-ci-tests.test.js',
  'scripts/run-ci-tests.launcherIntegration.test.js',
  'scripts/run-ci-tests.selection.test.js',
  'scripts/run-ci-tests.admission.test.js',
  'scripts/run-ci-tests.memoShards.test.js',
  'scripts/run-ci-tests.guardBudget.test.js',
  'scripts/run-ci-tests.ctcAndTimings.test.js',
  'scripts/run-ci-tests.workflow.test.js',
  'scripts/vitestCiPool.test.js',
  'scripts/vitestSiblingSweep.test.js',
  'scripts/vitestTempRoot.test.js',
  'scripts/vitestTempRoot.darwin.test.js',
  'scripts/workspaceCacheCancellation.test.js',
  'scripts/workspaceCaches.test.js',
];

// Split planner suites contain synthetic path literals like the integration suite.
// Their real dependencies select them; unrelated tooling diffs need no explicit selector.
const PLANNER_MODULE_TEST_RE = /^scripts\/lib\/ciPlan(?:Rules|Inputs|Dependencies|Output)\.test\.js$/;

export const isGateToolingTest = (path) => TOOLING_TESTS.includes(path) || PLANNER_MODULE_TEST_RE.test(path);

// Paths whose edit can break a tooling test with no import edge reaching it: the
// scripts and workflows themselves, every dependency manifest, the Vitest configs,
// and the Vitest environment modules the real configs load in the fixtures' child runs.
export const TOOLING_OWNER_RE = /^(?:scripts\/|\.github\/|(?:[^/]+\/)*(?:package(?:-lock)?\.json|\.npmrc)$|(?:server|client)\/vitest[^/]*\.js$|server\/test\/(?:admissionSetup|dbRunExclusivity|mediaRegistryEnvironment|runTempRoot)\.js$)/;

export const toolingTestsFor = (changedFiles, trackedSet) => (
  changedFiles.some((path) => TOOLING_OWNER_RE.test(path)) ? TOOLING_TESTS.filter((path) => trackedSet.has(path)) : []);

export const fixtureOwnerFor = (path) => FIXTURE_OWNERS.find(({ re }) => re.test(path));

/** True when the diff reaches a gated job's inputs; null inputs fail open to running it. */
export const touchesJobInputs = (changed, inputs, pattern) => inputs === null
  || changed.some((path) => pattern.test(path) || inputs.includes(path));

const RUNNER_ROOTS = {
  server: [
    'server/',
    'scripts/',
    'lib/',
    'autofixer/',
    'browser/',
    // server/vitest.config.js globs ../docs/**/*.test.js for the doc-parity
    // guards colocated with the documents they check.
    'docs/',
  ],
  client: ['client/src/'],
};

const FEATURE_DIRECTORY_RULES = [
  /^server\/(?:integrations|lib|routes|services|sockets)\/([^/]+)\//,
  /^client\/src\/components\/([^/]+)\//,
];

const normalizeFeature = (value) => String(value || '')
  .replace(/\.(?:test|spec)$/i, '')
  .replace(/[^a-z0-9]/gi, '')
  .toLowerCase();

const featureVariants = (feature) => {
  const normalized = normalizeFeature(feature);
  const singular = normalized.endsWith('s') ? normalized.slice(0, -1) : normalized;
  return new Set([normalized, singular].filter(Boolean));
};

const normalizedPathParts = (path) => path
  .split('/')
  .flatMap((part) => {
    const withoutExt = part.replace(/\.[^.]+$/, '').replace(/\.(?:test|spec)$/i, '');
    const camelParts = withoutExt.split(/[-_.]|(?=[A-Z])/).filter(Boolean);
    const normalized = normalizeFeature(withoutExt);
    const withoutPrefix = normalizeFeature(withoutExt.replace(/^(?:api|use)/i, ''));
    return [normalized, withoutPrefix, ...camelParts.map(normalizeFeature)].filter(Boolean);
  });

export const pathMatchesFeature = (path, feature) => {
  const variants = featureVariants(feature);
  return normalizedPathParts(path).some((part) => variants.has(part));
};

export const isTestFile = (path) => TEST_FILE_RE.test(path);
export const isPythonScript = (path) => PYTHON_SCRIPT_RE.test(path);
export const isExecutable = (path) => EXECUTABLE_RE.test(path) || isPythonScript(path);
// A documentation directory can also contain runnable contracts and helpers.
export const isDocumentationOnly = (path) => !isExecutable(path) && DOCUMENTATION_RULES.some((rule) => rule.test(path));
export const isGeneratedData = (path) => GENERATED_DATA_RULES.some((rule) => rule.test(path));
/**
 * The changed sources a plan traces to every test that reaches them. A pull request traces only those whose
 * damage a later fix cannot undo; `main` runs both full suites after the merge (docs/TESTING_STRATEGY.md).
 * `deletingSources` are the changed sources that match DELETION_RE.
 */
export const tracedSources = (sources, ciTier, deletingSources = []) => (ciTier === 'pr'
  ? sources.filter((path) => deletingSources.includes(path) || IRREVERSIBLE_RULES.some((rule) => rule.test(path)))
  : sources);
export const isServerRunnerFile = (path) => RUNNER_ROOTS.server.some((root) => path.startsWith(root));
const isClientRunnerFile = (path) => RUNNER_ROOTS.client.some((root) => path.startsWith(root));

// Model-capability fixtures ship deliberately broken `*.test.mjs` sandboxes that
// a model is asked to repair. They are data, not suites: no runner collects them,
// and a feature-name match ("models") must not hand one to vitest as a target.
const RUNNER_EXCLUDED_FIXTURES = /^server\/fixtures\//;

export const runnerForTest = (path) => {
  if (!isTestFile(path) || RUNNER_EXCLUDED_FIXTURES.test(path)) return null;
  if (isClientRunnerFile(path)) return 'client';
  if (resolveDbTestFiles([path]).length > 0) return 'db';
  if (isServerRunnerFile(path)) return 'server';
  return null;
};

// Server-owned JSON seeds under `data.reference/` (provider catalog, prompt
// defaults, shipped hashes, starter configs). Client production code and native
// Windows contracts do not consume them, so updates stay scoped to server contract
// tests + boot smoke rather than forcing a full matrix (#18220). Client test suites
// do read some seeds directly; they are selected by path reference
// (collectPathContractTests), so each must import the seed by its path, not a helper.
const SERVER_SEED_RE = /^data\.reference\/.+\.json$/i;
export const isServerSeed = (path) => SERVER_SEED_RE.test(path);

export const SERVER_SEED_OWNERS = [
  {
    re: /^data\.reference\/providers\.json$/i,
    tests: [
      'scripts/generate-provider-samples.test.js',
      'server/cos-runner/allowedCommands.test.js',
      'server/lib/aiToolkit/defaults/providersSeedParity.test.js',
      'server/services/provider/providers.shape.test.js',
      'server/services/provider/providerPresets.test.js',
      'server/services/provider/providerReadiness.test.js',
    ],
  },
  {
    re: /^data\.reference\/prompts\/[^/]+\.json$/i,
    tests: [
      'scripts/migrations/shippedPromptHashes.test.js',
      'scripts/regen-shipped-prompt-hashes.test.js',
      'server/lib/promptSystemStages.test.js',
    ],
  },
];

export const serverSeedTestsFor = (path, trackedSet) => (
  SERVER_SEED_OWNERS
    .filter(({ re }) => re.test(path))
    .flatMap(({ tests }) => tests)
    .filter((test) => trackedSet.has(test) && runnerForTest(test))
);

export const featureDirectory = (path) => {
  for (const rule of FEATURE_DIRECTORY_RULES) {
    const match = path.match(rule);
    if (match) return normalizeFeature(match[1]);
  }
  return null;
};

// The cache boundary copies configs/helpers into synthetic checkouts and reads
// launcher arguments as data. Those runtime edges are invisible to Vitest's
// import graph; select their shared contract explicitly instead of running its
// subprocesses on every unrelated or documentation-only change.
const WORKSPACE_CACHE_COMMON_INPUTS = new Set([
  '.github/workflows/ci.yml', '.github/actions/setup-server/action.yml', '.github/actions/vitest-cache/action.yml',
  'package.json', 'scripts/lib/workspaceCacheFixture.js',
  'scripts/lib/vitestTempRootFixture.js', 'scripts/lib/vitestTempRoot.js',
  'scripts/lib/vitestWatch.js', 'scripts/lib/testOwnedProcesses.js', 'scripts/lib/darwinTestProcesses.py',
  'scripts/lib/vitestStaleRunRoots.js', 'scripts/lib/dbTestFiles.js', 'scripts/lib/workspaceTests.js',
  'scripts/vitestCiPool.js', 'scripts/vitestTempRootSetup.js', 'scripts/lib/localTestAdmission.js', 'server/lib/killWithEscalation.js',
  'server/lib/mockPathsDataRoot.js',
]);
const WORKSPACE_CACHE_SERVER_INPUTS = new Set([
  'server/package.json', 'server/package-lock.json',
  'server/vitest.config.js', 'server/vitest.config.db.js', 'server/vitest.setup.js',
  'server/test/admissionSetup.js', 'server/test/mediaRegistryEnvironment.js',
]);
const WORKSPACE_CACHE_CLIENT_INPUTS = new Set([
  'ecosystem.config.cjs', 'client/package.json', 'client/package-lock.json',
  'client/vite.config.js', 'lib/viteBuildEnv.js', 'client/vite.bundleReport.js', 'client/vite.chunkGroups.js',
  'client/vite.react.js', 'client/postcss.config.js', 'client/postcss.stripColorMixPolyfill.js', 'client/vitest.config.js', 'client/src/test/timeouts.js',
  'scripts/dev-start.js', 'scripts/publish-client-build.js',
  'scripts/lib/envFile.cjs', 'scripts/lib/databaseSettings.cjs',
  'lib/portosAuthCore.js', 'server/lib/eidoverse/eidoverseProxyRoutes.js',
]);

const ENSURE_DEPS_INPUTS = new Set([
  'scripts/ensure-deps.js', 'scripts/update.mjs', 'update.sh', 'update.ps1',
  'package-lock.json', 'client/package-lock.json', 'server/package-lock.json',
]);

export const structuralTestsFor = (changedFiles, trackedSet) => {
  const selected = [];
  const add = (path) => {
    if (trackedSet.has(path)) selected.push(path);
  };

  const sharedCacheInputChanged = changedFiles.some((path) => WORKSPACE_CACHE_COMMON_INPUTS.has(path));
  if (sharedCacheInputChanged || changedFiles.some((path) => WORKSPACE_CACHE_SERVER_INPUTS.has(path))) {
    add('scripts/workspaceCaches.test.js');
  }
  if (sharedCacheInputChanged || changedFiles.some((path) => WORKSPACE_CACHE_CLIENT_INPUTS.has(path))) {
    add('client/src/test/workspaceCaches.test.js');
    // The runner's client enumeration is pinned against `vitest list` from the client workspace, where the client job runs it.
    add('client/src/test/workspaceTests.test.js');
  }
  // Behavioural temp-directory test: it imports ensure-deps.js (so the graph
  // selects it for that file) but only reads the update scripts and lockfiles.
  if (changedFiles.some((path) => ENSURE_DEPS_INPUTS.has(path))) {
    add('scripts/ensure-deps.test.js');
  }
  // These guards read the tree rather than importing it, so no import edge
  // selects them: the parity guard catches a client wrapper stranded by a
  // renamed mount, and the prompt-stage drift test a stale manifest — which is
  // what a scoped plan let merge before this rule existed (#5898). The
  // route-graph guard (a route file nothing mounts) is a structural guard
  // check (server/test/guards/modules/apiRouteGraph.test.js) and rides every plan.
  const changedApiSources = changedFiles.some((path) => /^server\/.*\.js$/.test(path) || /^server\/lib\/.*\.generated\.json$/.test(path) || /^client\/src\/services\/api.*\.js$/.test(path));
  if (changedApiSources || changedFiles.some((path) => OPERATOR_SCRIPT_CALLER_FILES.includes(path))) {
    add('server/lib/apiRouteParity.test.js');
  }
  if (changedApiSources) {
    add('scripts/generate-prompt-stage-call-sites.test.js');
  }
  // The open-GET probe suite loads every mounted router from disk, so no import edge selects it (#25250).
  if (changedFiles.some((path) => /^server\/.*\.js$/.test(path))) {
    add('server/routes/openGetRouteProbes.test.js');
  }
  // The socket inventory scans server and client source without importing it.
  if (changedFiles.some((path) => /^(?:server|client\/src)\/.*\.jsx?$/.test(path))) {
    add('server/lib/socketEventInventory.test.js');
  }
  // The fresh-install schema check reads init-db.sql and its base file rather
  // than importing them, so a hand edit to either would otherwise select only
  // the DB suite, which never compares the file with its generator (#16092).
  if (changedFiles.some((path) => /^server\/scripts\/init-db(?:\.base)?\.sql$/.test(path))) {
    add('server/lib/db.ddlParity.test.js');
  }
  // The socket guard walks server/sockets/, server/services/socket(.js|/),
  // and server/cos-runner/runnerSockets.js rather than importing them, so no
  // import edge reaches it — a handler added or edited there would otherwise
  // only be checked on a full suite.
  if (changedFiles.some((path) => /^(?:server\/sockets\/|server\/services\/socket(?:\/|\.js$)|server\/cos-runner\/runnerSockets\.js$)/.test(path))) {
    add('server/sockets/asyncHandlerGuard.test.js');
  }
  // The chunk-budget test builds the client and measures every route's closure,
  // but imports only the Vite config, so no import edge reaches it from the
  // sources it measures. Any shipped client source can move bytes between
  // chunks: #23765 grew the shared icon chunk past its budget with no plan
  // selecting the test (#23924).
  if (changedFiles.some((path) => /^client\/src\/.*\.(?:jsx?|css)$/.test(path) && !isTestFile(path))) {
    add('client/src/test/viteChunkGroups.test.js');
  }
  // The client structural guard runners (src/test/guards/{a11y,ui}.guard.test.js,
  // #16996) read class strings, storage accesses, declarations, JSX markup and test
  // files out of both extensions; none has a source sibling or imports an app
  // module, so nothing else selects them. Both `.js` and `.jsx`: the StrictMode
  // mounted-ref bug one check covers reached its widest blast radius through a
  // plain-`.js` hook (`useAsyncAction`).
  if (changedFiles.some((path) => /^client\/src\/.*\.jsx?$/.test(path))) {
    for (const path of trackedSet) if (isClientGuard(path) && isGuardTest(path)) add(path);
  }

  return selected;
};

export const uniqueSorted = (values) => [...new Set(values)].sort();

/**
 * Split a set of always-run selectors across the two Vitest runners.
 *
 * The docs-only plan names its files directly instead of going through the
 * runner split the scoped branches use, so it has to do that split itself: an
 * entry added to the always-run set under client/src would otherwise be handed to
 * the server runner, which does not glob client/, and the guard would report
 * green having run nowhere.
 */
export const splitByRunner = (paths) => ({
  server: paths.filter((path) => runnerForTest(path) === 'server'),
  client: paths.filter((path) => runnerForTest(path) === 'client'),
});
export const windowsContractTests = (trackedSet) => {
  return WINDOWS_CONTRACT_TESTS.filter(path => trackedSet.has(path)).sort();
};

/**
 * Does this diff touch a surface only a real Windows runner can prove?
 *
 * Deliberately NOT restricted to isExecutable() paths: .ps1/.cmd/.bat are not
 * in EXECUTABLE_RE, so a PowerShell change used to reach the Windows job only
 * as a side effect of being an "unclassified changed file". This answers the
 * question directly, and is what selects the native job alongside a primary-only trigger.
 */
export const hasWindowsRiskFile = (paths) => paths.some((path) => (
  !isDocumentationOnly(path) && WINDOWS_RISK_RULES.some((rule) => rule.test(path))
));

/**
 * Every FULL_TRIGGER_RULES match in `changed`, each with its Windows relevance
 * resolved (a manifest through its dependency verdict), plus the verdict notes.
 */
export function fullTriggersFor(changed, dependencyChanges) {
  const dependencyVerdicts = [];
  const fullTriggers = changed
    .flatMap((path) => FULL_TRIGGER_RULES
      .filter(({ re }) => re.test(path))
      .map(({ reason, windowsRelevant }) => {
        const scopedToWindows = windowsRelevant === 'dependencies' || (windowsRelevant === true && /(?:^|\/)\.npmrc$/.test(path));
        if (!scopedToWindows) return { path, reason, windowsRelevant };
        if (!windowsInstalls(path)) {
          dependencyVerdicts.push(`${path} does not select Windows native contracts: dependency changes in this workspace do not schedule the Windows job`);
          return { path, reason, windowsRelevant: false };
        }
        if (windowsRelevant === true) return { path, reason, windowsRelevant };
        const verdict = dependencyChanges[path] ?? escalated('no manifest comparison available');
        dependencyVerdicts.push(describeDependencyVerdict(path, verdict));
        return { path, reason, windowsRelevant: verdict.escalate };
      }));
  return { fullTriggers, windowsNote: dependencyVerdicts.join('; ') };
}

/**
 * Whether a diff selects the native Windows contract job: the same answer a
 * pull request with this diff gets, whatever its primary plan.
 */
export const windowsSelectionFor = (changed, dependencyChanges) => {
  const { fullTriggers, windowsNote } = fullTriggersFor(changed, dependencyChanges);
  return {
    windows: fullTriggers.some((trigger) => trigger.windowsRelevant) || hasWindowsRiskFile(changed),
    windowsNote,
  };
};

/**
 * A route declaration or lazy page import is a safe, client-only subset of the
 * App composition root. Everything else in App.jsx can alter providers, boot
 * hooks, eager imports, or authentication boundaries and must retain the
 * complete matrix.
 *
 * This intentionally accepts only one-line Route additions/removals and
 * single-line `const PageName = lazyWithReload(() => import('./pages/...'));`
 * declarations. Unknown diff shapes (including comments, formatting, non-page
 * imports, or multiline JSX/calls) are unsafe by default, so a future route
 * style cannot silently narrow CI.
 */
const ROUTE_LINE_RE = /^[-+]\s*<\/?Route\b.*>(?:\s*)$/;
const LAZY_PAGE_LINE_RE = /^[-+]\s*const\s+[A-Z][A-Za-z0-9_$]*\s*=\s*lazyWithReload\(\(\s*\)\s*=>\s*import\((['"])\.\/pages\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*(?:\.(?:jsx?|tsx?))?\1\)\);?\s*$/;

export const isRouteOnlyAppDiff = (diff) => {
  if (typeof diff !== 'string' || !diff.trim()) return false;
  const changedLines = diff.split('\n').filter((line) => /^[+-]/.test(line) && !/^(?:\+\+\+|---)/.test(line));
  return changedLines.length > 0 && changedLines.every((line) => ROUTE_LINE_RE.test(line) || LAZY_PAGE_LINE_RE.test(line));
};

export function isSharedClientDependency(path) {
  return path.startsWith('server/lib/') || path.startsWith('scripts/lib/');
}

export const browserSuitesIn = (paths) => uniqueSorted(paths.filter((path) => BROWSER_SUITES.includes(path)));
