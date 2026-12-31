/**
 * Path rules of the CI planner: which changed path needs whole suites, a runner, a fixture owner or a guard.
 *
 * Pure data and predicates over repo-relative paths. Builtins only: the planner runs before `npm ci`.
 */

import { join } from 'node:path';
import { CLIENT_LINT_CONFIG_RE, CLIENT_LINT_RE, SERVER_LINT_CONFIG_RE, SERVER_LINT_RE } from './serverLintSurface.js';
import { selectWorkflowFiles, touchesActionlintTooling } from './actionlint.js';
import { selectShellFiles, touchesShellcheckTooling } from './shellcheck.js';
import { RUFF_CONFIG_RE, selectPythonFiles, touchesRuffTooling } from './ruff.js';
import { resolveDbTestFiles } from './dbTestFiles.js';
import { guardTestFiles, isGuardTest } from './guardScanners.js';
import { escapeRegExp } from '../../server/lib/textUtils.js';
import {
  DOCUMENTATION_RULES, FIXTURE_OWNERS, FULL_TRIGGER_RULES, GENERATED_DATA_RULES, SLASHDO_CONTRACT_TEST_FILES, SLASHDO_GITLINK_PATH,
} from './ciPlanRiskRules.js';

export {
  DB_RISK_RULES, DB_SCHEMA_TEST_RE, FIXTURE_OWNERS, MACOS_NATIVE_TESTS, SLASHDO_CONTRACT_TEST_FILES, SLASHDO_GITLINK_PATH,
  WINDOWS_CONTRACT_TESTS,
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
const hasShellFile = (shellFiles, path) => (shellFiles instanceof Set ? shellFiles.has(path) : shellFiles.includes(path));
export const isLintConfig = (path) => CLIENT_LINT_CONFIG_RE.test(path)
  || SERVER_LINT_CONFIG_RE.test(path)
  || RUFF_CONFIG_RE.test(path);
export const isLintSurface = (path, { shellFiles = null } = {}) => CLIENT_LINT_RE.test(path)
  || SERVER_LINT_RE.test(path)
  || isLintConfig(path)
  || (shellFiles ? hasShellFile(shellFiles, path) : selectShellFiles([path]).length > 0)
  || selectWorkflowFiles([path]).length > 0
  || selectPythonFiles([path]).length > 0
  || touchesActionlintTooling([path])
  || touchesShellcheckTooling([path])
  || touchesRuffTooling([path]);
const EXECUTABLE_RE = /\.(?:cjs|css|html|js|jsx|json|mjs|sql|ts|tsx|ya?ml)$/i;

// Files known only by name: Python sidecars, shell scripts, git hooks and `.env.example`.
// No import reaches them, but their contracts are pinned by suites that read them as text,
// so collectPlanInputs() finds the suites naming each changed one with `git grep`.
// `docker/` and the `scripts/ci-*.sh` that CI jobs run stay unclassified.
const KNOWN_BY_NAME_RE = /^(?:(?:scripts|server)\/.+\.py|(?!docker\/|scripts\/ci-[^/]*\.sh$).+\.(?:sh|ps1|cmd)|\.githooks\/.+|\.env\.example)$/;

// Contract tests read a subject file with `readFileSync` (a cross-tree mirror
// parity test, `server/lib/navManifest.js` reading 20+ client files by path)
// instead of importing it, so the lookup by name covers every changed source (issue #6363).
/** Matches a test that names this source file by its literal basename. */
export const sourceReferencePattern = (sourcePath) => (
  `(^|[^A-Za-z0-9_])${escapeRegExp(sourcePath.slice(sourcePath.lastIndexOf('/') + 1))}([^A-Za-z0-9_]|$)`
);

// Contract guards that run on EVERY plan, whatever the impact scope selects.
//
// Two kinds of test land here, and both share one property: the nearest tests
// cannot be trusted to include them, because what they assert is not reachable
// through imports.
//
//   1. Cross-install contract snapshots. `taskPromptDefaults.test.js` pins the
//      prompt-upgrade contract (AGENTS.md "Distribution model"): edit a
//      preserved historical default and other installs stop recognizing their
//      stored prompt, so they are treated as having customized it and stay on
//      it forever. Nothing else in the suite notices.
//
//   2. Repo-hygiene guards that enumerate the tracked tree with `git grep` /
//      `git ls-files` and assert over files they never import (issue #5055).
//      No import reaches them: the violating file is some *other* file, in
//      some other directory, that the guard only ever sees as a path string.
//      The agent-instructions guard went red on `main` and stayed there while
//      every PR reported green.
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

/** Client guards are reached by structuralTestsFor on any client/src .js, .jsx, or .css change. */
const isClientGuard = (path) => path.startsWith('client/src/');

/** Client source, test, and stylesheet paths checked by client structural guard runners. */
const CLIENT_GUARD_INPUT_RE = /^client\/src\/.*\.(?:jsx?|css)$/;
export const isClientGuardInput = (path) => CLIENT_GUARD_INPUT_RE.test(path);

let alwaysRun;
const alwaysRunFrom = (guards) => [...new Set([
  ...EXPLICIT_ALWAYS_RUN_TESTS,
  ...guards.filter((path) => !isClientGuard(path)),
])].sort();

export const getAlwaysRunTests = (trackedFiles) => trackedFiles
  ? alwaysRunFrom(trackedFiles.filter(isGuardTest))
  : (alwaysRun ??= alwaysRunFrom(getGuardTests()));

// The gate-tooling suites exercise CI/pregate machinery and spawn whole runs of it, so the nearest tests take
// one only for a change its closure reaches or one that touches a TOOLING_OWNER_RE path (#16798).
// Every push to `main` runs all of them.
// Before adding a file, audit its real-tree reads: each must sit under
// TOOLING_OWNER_RE or inside the test's module closure. A test that asserts over
// other tracked files stays out.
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
const PLANNER_MODULE_TEST_RE = /^scripts\/lib\/ciPlan(?:Rules|Inputs|Output)\.test\.js$/;

export const isGateToolingTest = (path) => TOOLING_TESTS.includes(path) || PLANNER_MODULE_TEST_RE.test(path);

// Paths whose edit can break a tooling test with no import edge reaching it: the
// scripts and workflows themselves, every dependency manifest, the Vitest configs,
// and the Vitest environment modules the real configs load in the fixtures' child runs.
export const TOOLING_OWNER_RE = /^(?:scripts\/|\.github\/|(?:[^/]+\/)*(?:package(?:-lock)?\.json|\.npmrc)$|(?:server|client)\/vitest[^/]*\.js$|server\/test\/(?:admissionSetup|dbRunExclusivity|mediaRegistryEnvironment|runTempRoot)\.js$)/;

export const fixtureOwnerFor = (path) => FIXTURE_OWNERS.find(({ re }) => re.test(path));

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

export const isTestFile = (path) => TEST_FILE_RE.test(path);
export const isKnownByName = (path) => KNOWN_BY_NAME_RE.test(path);
export const isExecutable = (path) => EXECUTABLE_RE.test(path) || isKnownByName(path);
// A documentation directory can also contain runnable contracts and helpers.
export const isDocumentationOnly = (path) => !isExecutable(path) && DOCUMENTATION_RULES.some((rule) => rule.test(path));
export const isGeneratedData = (path) => GENERATED_DATA_RULES.some((rule) => rule.test(path));
export const isServerRunnerFile = (path) => RUNNER_ROOTS.server.some((root) => path.startsWith(root));
const isClientRunnerFile = (path) => RUNNER_ROOTS.client.some((root) => path.startsWith(root));

// Repository hygiene scans these workspaces' sources and loaders; a diff
// elsewhere (or a generated snapshot) cannot change its verdict.
const HYGIENE_ROOT = /^(?:server|client|scripts|autofixer|browser|lib)\//;

/**
 * Whether a focused diff can change the hygiene verdict: any changed file under
 * a scanned workspace other than generated data. Edits to existing tests and
 * client root loaders count because the scanner tracks test-only imports and
 * walks all of `client/`.
 */
export function hygieneAffected(changedFiles) {
  return changedFiles.some((path) => HYGIENE_ROOT.test(path) && !isGeneratedData(path));
}

// Model-capability fixtures ship deliberately broken `*.test.mjs` sandboxes that
// a model is asked to repair. They are data, not suites: no runner collects them,
// and a lookup by name must not hand one to vitest as a target.
const RUNNER_EXCLUDED_FIXTURES = /^server\/fixtures\//;

export const runnerForTest = (path) => {
  if (!isTestFile(path) || RUNNER_EXCLUDED_FIXTURES.test(path)) return null;
  if (isClientRunnerFile(path)) return 'client';
  if (resolveDbTestFiles([path]).length > 0) return 'db';
  if (isServerRunnerFile(path)) return 'server';
  return null;
};

// Server-owned JSON seeds under `data.reference/` (provider catalog, prompt
// defaults, shipped hashes, starter configs). Client production code does not
// consume them, so a change runs server contract tests and the boot smoke, and no
// client build (#18220). Client test suites do read some seeds directly; they are
// selected by path reference (collectPathContractTests), so each must import the
// seed by its path, not a helper.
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

// The cache boundary copies configs/helpers into synthetic checkouts and reads
// launcher arguments as data. No import shows those runtime edges, so select
// their shared contract explicitly instead of running its subprocesses on every
// unrelated or documentation-only change.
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
  // Regenerates the manifest of literal prompt-stage calls from every server source, and imports none of them (#5898).
  if (changedFiles.some((path) => /^server\/(?:.+\.js|lib\/.+\.generated\.json)$/.test(path))) {
    add(PROMPT_STAGE_GUARD);
  }
  // The submodule's files never appear in the diff, only its gitlink.
  if (changedFiles.includes(SLASHDO_GITLINK_PATH)) SLASHDO_CONTRACT_TEST_FILES.forEach(add);
  // Reads the route tree out of App.jsx as text and requires a navigation entry for each page.
  if (changedFiles.includes('client/src/App.jsx')) {
    add('server/lib/navManifest.test.js');
  }
  // Only the slow sidebar suite renders every entry of the menu list. In a wide diff the nearest tests have no room for it.
  if (changedFiles.includes('server/lib/navManifest.js')) {
    add('client/src/components/Layout.test.jsx');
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
  // Bootstrap phase modules (server/services/bootstrap/*) can sit three import
  // hops from bootstrap.test.js (bootstrap.js -> backgroundPhase.js -> schedulersPhase.js),
  // beyond nearestTests' two-hop import limit. Select bootstrap.test.js directly
  // whenever any non-test module under server/services/bootstrap/ changes.
  if (changedFiles.some((path) => path.startsWith('server/services/bootstrap/') && !isTestFile(path))) {
    add('server/services/bootstrap.test.js');
  }
  // The chunk-budget test builds the client and measures every route's closure,
  // but imports only the Vite config, so no import edge reaches it from the
  // sources it measures. Any shipped client source can move bytes between
  // chunks: #23765 grew the shared icon chunk past its budget with no plan
  // selecting the test (#23924).
  if (changedFiles.some((path) => isClientGuardInput(path) && !isTestFile(path))) {
    add('client/src/test/viteChunkGroups.test.js');
  }
  // The client structural guard runners (src/test/guards/{a11y,ui}.guard.test.js,
  // #16996) read class strings, storage accesses, declarations, JSX markup, test
  // files, and client CSS stylesheets directly (index.css, styles/tokens.css,
  // styles/themes/*.css); none has a source sibling or imports an app module, so
  // nothing else selects them. Both `.js` and `.jsx` are covered (the StrictMode
  // mounted-ref bug one check covers reached its widest blast radius through a
  // plain-`.js` hook, `useAsyncAction`), alongside `.css` stylesheets.
  if (changedFiles.some(isClientGuardInput)) {
    for (const path of trackedSet) if (isClientGuard(path) && isGuardTest(path)) add(path);
  }

  return selected;
};

export const uniqueSorted = (values) => [...new Set(values)].sort();

const hasPath = (collection, path) => (collection instanceof Set ? collection.has(path) : Array.isArray(collection) && collection.includes(path));

/** The first changed path that needs whole suites, with its reason; null when the nearest tests are enough. */
export function fullTriggerFor(changed, vitestHarness = null) {
  for (const path of changed) {
    const rule = FULL_TRIGGER_RULES.find(({ re }) => re.test(path));
    if (rule) return { path, reason: rule.reason };
    const inServer = hasPath(vitestHarness?.server, path);
    const inClient = hasPath(vitestHarness?.client, path);
    if (inServer && inClient) return { path, reason: 'shared test harness helper changed' };
    if (inServer) return { path, reason: 'server test harness helper changed' };
    if (inClient) return { path, reason: 'client test harness helper changed' };
  }
  const incompleteServer = hasPath(vitestHarness?.incomplete, 'server');
  const incompleteClient = hasPath(vitestHarness?.incomplete, 'client');
  if (incompleteServer || incompleteClient) {
    const firstRelevant = changed.find((path) => !isDocumentationOnly(path) && !isGeneratedData(path));
    if (firstRelevant) {
      const reason = incompleteServer && incompleteClient
        ? 'test harness closure incomplete'
        : incompleteServer
          ? 'server test harness closure incomplete'
          : 'client test harness closure incomplete';
      return { path: firstRelevant, reason };
    }
  }
  return null;
}

export const isRootLibPath = (path) => path.startsWith('lib/')
  && path !== SLASHDO_GITLINK_PATH
  && !path.startsWith(`${SLASHDO_GITLINK_PATH}/`);

const CLIENT_BUILD_SCRIPT_PATHS = new Set([
  'scripts/publish-client-build.js',
  'scripts/lib/directInvocation.js',
]);

/**
 * Whether an executable non-test source can affect `npm run build --prefix client`.
 * The browser bundle imports `server/lib/` and root `lib/`, and `client/package.json`
 * invokes `scripts/publish-client-build.js` (which imports `scripts/lib/directInvocation.js`).
 */
export const isClientBuildSource = (path) => path.startsWith('client/')
  || path.startsWith('server/lib/')
  || isRootLibPath(path)
  || CLIENT_BUILD_SCRIPT_PATHS.has(path);

export function isSharedClientDependency(path) {
  return path.startsWith('server/lib/') || path.startsWith('scripts/lib/') || isRootLibPath(path);
}
