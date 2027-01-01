import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildCiTestPlan } from '../ci-test-plan.js';
import { touchesClientLintConfig, touchesLintConfig } from '../run-ci-lint.js';
import { collectPlanInputs } from './ciPlanInputs.js';
import { FULL_TRIGGER_RULES } from './ciPlanRiskRules.js';
import {
  EXPLICIT_ALWAYS_RUN_TESTS, FIXTURE_OWNERS, SERVER_SEED_OWNERS, SLASHDO_CONTRACT_TEST_FILES, SLASHDO_GITLINK_PATH, fullTriggerFor,
  getAlwaysRunTests, isLintConfig, isLintSurface, isSharedClientDependency, sourceReferencePattern,
} from './ciPlanRules.js';
import { pythonLintSelected, shellLintSelected, workflowLintSelected } from './pregateStages.js';
import { touchesRuffConfig } from './ruff.js';
import { WORKSPACE_SELECTION_MODULES } from './testMemo/constants.js';
import { extractVitestConfigPaths, resolveVitestHarnessClosures } from './vitestHarness.js';

const REPO_ROOT = join(import.meta.dirname, '..', '..');

/** The plan of a pull request that edits `changed` in a repository that also has `tests`. */
const planFor = (changed, tests = [], options = {}) => buildCiTestPlan(changed, { trackedFiles: [...changed, ...tests], ...options });

describe('edited tests', () => {
  it.each([
    ['server/lib/sample.test.js', 'server'],
    ['scripts/lib/sample.test.js', 'server'],
    ['autofixer/sample.test.js', 'server'],
    ['browser/server.test.js', 'server'],
    ['lib/sample.test.js', 'server'],
    // A documentation directory can hold runnable contracts.
    ['docs/features/sample.test.js', 'server'],
    ['client/src/pages/Sample.test.jsx', 'client'],
  ])('runs %s in the %s suite alone', (test, runner) => {
    const other = runner === 'server' ? 'client' : 'server';
    expect(planFor([test])).toMatchObject({ full: false, [runner]: { mode: 'files', files: [test] }, [other]: { mode: 'skip' }, db: false });
  });

  it('runs a database test in the database job and never on the server runner', () => {
    const test = 'server/services/sample.db.test.js';
    expect(planFor([test])).toMatchObject({ server: { mode: 'skip' }, db: true, dbFiles: [test] });
  });

  it('hands no runner a deleted test or a sandbox that a model is asked to repair', () => {
    const sandbox = 'server/fixtures/model-tests/sandbox/cart/cart.test.mjs';
    const plan = buildCiTestPlan(['server/lib/gone.test.js', 'client/src/Gone.test.jsx', sandbox], { trackedFiles: [sandbox], nearestTests: [sandbox] });
    expect(plan).toMatchObject({ server: { mode: 'skip' }, client: { mode: 'skip' }, db: false });
  });
});

describe('guards that every plan runs', () => {
  const guards = getAlwaysRunTests();

  it.each([
    ['a documentation change', ['docs/README.md', '.changelog/NEXT.md']],
    ['an empty diff', []],
  ])('runs them, and nothing else, for %s', (_, changed) => {
    expect(planFor(changed, guards)).toMatchObject({
      full: false, server: { mode: 'files', files: guards }, client: { mode: 'skip' }, db: false, lint: { mode: 'skip' }, build: false, smoke: false,
    });
  });

  it('runs them beside the tests of any source', () => {
    for (const source of ['server/services/auth.js', 'client/src/pages/Sample.jsx', 'scripts/sample.js']) {
      expect(planFor([source], guards).server.files, source).toEqual(expect.arrayContaining(guards));
    }
  });

  it('runs them and diff-matched server structural tests on one shard for client full-trigger PRs', () => {
    const structural = [
      'scripts/ensure-deps.test.js',
      'server/lib/navManifest.test.js',
      'server/lib/socketEventInventory.test.js',
    ];
    const manifestPlan = planFor(['client/package.json', 'docs/DEPS.md'], guards);
    expect(manifestPlan).toMatchObject({
      full: false,
      skipClientBrowser: true,
      client: { mode: 'full', files: [] },
      server: { mode: 'files', files: guards },
      shards: { server: [1], client: [1, 2, 3] },
      smoke: false,
      slashdo: false,
    });

    const combinedPlan = planFor(
      ['client/package.json', 'client/package-lock.json', 'client/src/App.jsx'],
      [...guards, ...structural],
    );
    expect(combinedPlan).toMatchObject({
      full: false,
      skipClientBrowser: true,
      client: { mode: 'full', files: [] },
      server: { mode: 'files', files: [...guards, ...structural].sort() },
      shards: { server: [1], client: [1, 2, 3] },
      smoke: false,
      slashdo: false,
    });

    // Without tracked guard or structural files, minimal synthetic fixtures still skip the other runner.
    expect(planFor(['client/package.json']).server).toEqual({ mode: 'skip', files: [] });
  });

  it('leaves out a guard that does not exist, because Vitest fails on a selector it cannot find', () => {
    expect(planFor(['docs/README.md']).server).toEqual({ mode: 'skip', files: [] });
  });

  // A quality snapshot lands through its own pull request, and nothing in the checkout reads it.
  it('runs nothing for a generated-data change, and the guards once anything else changes too', () => {
    expect(planFor(['.quality.json'], guards)).toMatchObject({
      reason: 'generated data-only change', server: { mode: 'skip' }, client: { mode: 'skip' }, lint: { mode: 'skip' },
    });
    expect(planFor(['.quality.json', 'docs/README.md'], guards).server.files).toEqual(guards);
  });
});

describe('changes that run whole suites', () => {
  const BOTH = ['server', 'client'];

  it.each([
    ['.github/workflows/ci.yml', BOTH],
    ['.github/actions/test-memo/action.yml', BOTH],
    ['package.json', BOTH],
    ['.npmrc', BOTH],
    ['scripts/trusted-rebuilds.js', BOTH],
    ['scripts/trusted-rebuild-stamp.js', BOTH],
    ['scripts/vitestCiPool.js', BOTH],
    ['biome.jsonc', BOTH],
    ['biome.rules.jsonc', BOTH],
    ['lint-no-raw-pm2-jlist.grit', BOTH],
    ['ruff.toml', BOTH],
    ['server/package.json', ['server']],
    ['server/.npmrc', ['server']],
    ['server/vitest.config.js', ['server']],
    ['server/vitest.config.db.js', ['server']],
    ['server/vitest.setup.js', ['server']],
    ['server/biome.jsonc', ['server']],
    ['server/lint-pg-json.grit', ['server']],
    ['client/package-lock.json', ['client']],
    ['client/vitest.config.js', ['client']],
    ['client/src/test/setup.js', ['client']],
    ['client/vite.config.js', ['client']],
    ['client/vite.react.js', ['client']],
    ['client/vite.reactRefreshRuntime.js', ['client']],
    ['client/biome.jsonc', ['client']],
    ['client/lint-no-random-uuid.grit', ['client']],
  ])('%s runs every test of %j', (path, suites) => {
    // A renamed configuration file would silently stop matching its rule.
    expect(existsSync(join(REPO_ROOT, path))).toBe(true);
    const plan = planFor([path, 'docs/README.md']);
    expect(plan.reason).toContain(path);
    expect(plan.lint.mode).toBe('full');
    expect(BOTH.filter((suite) => plan[suite].mode === 'full')).toEqual(suites);
    expect(BOTH.filter((suite) => plan[suite].mode === 'skip')).toEqual(BOTH.filter((suite) => !suites.includes(suite)));
  });

  it.each(['client/src/sample.grit', 'client/biome.json', 'clientx/biome.jsonc'])('%s is no lint configuration', (path) => {
    expect(planFor([path]).lint.mode).not.toBe('full');
  });

  it.each([
    'scripts/trusted-rebuilds.js',
    'scripts/trusted-rebuild-stamp.js',
  ])('%s runs full server and client suites, build, and smoke boot with browser suites skipped on PRs', (path) => {
    const plan = planFor([path]);
    expect(plan).toMatchObject({
      full: true,
      server: { mode: 'full', files: [] },
      client: { mode: 'full', files: [] },
      lint: { mode: 'full', files: [] },
      build: true,
      smoke: true,
      skipClientBrowser: true,
    });
  });

  it.each([
    'scripts/trusted-rebuilds.test.js',
    'scripts/trusted-rebuild-stamp.test.js',
  ])('%s does not trigger whole suites', (path) => {
    expect(existsSync(join(REPO_ROOT, path))).toBe(true);
    expect(fullTriggerFor([path])).toBeNull();
    expect(planFor([path])).toMatchObject({
      full: false,
      server: { mode: 'files', files: [path] },
      client: { mode: 'skip', files: [] },
      build: false,
      smoke: false,
    });
  });

  it('keeps every setup-server and setup-client install input covered by FULL_TRIGGER_RULES', () => {
    const actions = [
      '.github/actions/setup-server/action.yml',
      '.github/actions/setup-client/action.yml',
    ];
    const inputs = new Set();
    for (const actionPath of actions) {
      const yaml = readFileSync(join(REPO_ROOT, actionPath), 'utf8')
        .split('\n')
        .filter((line) => !/^\s*#/.test(line))
        .join('\n');
      for (const [, args] of yaml.matchAll(/hashFiles\(([^)]+)\)/g)) {
        for (const [, filePath] of args.matchAll(/['"]([^'"]+)['"]/g)) {
          inputs.add(filePath);
        }
      }
      for (const [, scriptPath] of yaml.matchAll(/\bnode\s+(scripts\/[^\s'"]+)/g)) {
        inputs.add(scriptPath);
      }
    }

    const found = [...inputs].sort();
    expect(found).toEqual(expect.arrayContaining([
      'client/.npmrc',
      'client/package-lock.json',
      'client/package.json',
      'scripts/trusted-rebuild-stamp.js',
      'scripts/trusted-rebuilds.js',
      'server/.npmrc',
      'server/package-lock.json',
      'server/package.json',
    ]));

    for (const path of found) {
      expect(existsSync(join(REPO_ROOT, path)), path).toBe(true);
      expect(fullTriggerFor([path]), path).not.toBeNull();
    }
  });
});

// Each guard reads files that it does not import, so only the changed path can select it. Every diff pairs the
// path with an unrelated one: a rule must fire for one file, not only when all of them match.
describe('guards selected by the changed path', () => {
  const HANDLER_GUARD = 'server/sockets/asyncHandlerGuard.test.js';
  const BOOTSTRAP_TEST = 'server/services/bootstrap.test.js';
  const DDL_PARITY = 'server/lib/db.ddlParity.test.js';
  const STAGE_CALLS = 'scripts/generate-prompt-stage-call-sites.test.js';
  const SOCKET_INVENTORY = 'server/lib/socketEventInventory.test.js';
  const NAV_MANIFEST = 'server/lib/navManifest.test.js';
  const SIDEBAR = 'client/src/components/Layout.test.jsx';
  const ENSURE_DEPS = 'scripts/ensure-deps.test.js';
  const SERVER_CACHES = 'scripts/workspaceCaches.test.js';
  const CLIENT_CACHES = ['client/src/test/workspaceCaches.test.js', 'client/src/test/workspaceTests.test.js'];
  const CHUNK_BUDGET = 'client/src/test/viteChunkGroups.test.js';
  const CLIENT_GUARDS = ['client/src/test/guards/a11y.guard.test.js', 'client/src/test/guards/ui.guard.test.js'];
  const ALL = [
    HANDLER_GUARD, BOOTSTRAP_TEST, DDL_PARITY, STAGE_CALLS, SOCKET_INVENTORY, NAV_MANIFEST, SIDEBAR, ENSURE_DEPS, SERVER_CACHES, ...CLIENT_CACHES, CHUNK_BUDGET, ...CLIENT_GUARDS,
    ...SLASHDO_CONTRACT_TEST_FILES,
  ];

  it.each([
    ['server/services/auth.js', [STAGE_CALLS, SOCKET_INVENTORY]],
    ['server/services/bootstrap/schedulersPhase.js', [BOOTSTRAP_TEST, STAGE_CALLS, SOCKET_INVENTORY]],
    ['server/services/bootstrap/socketOptions.js', [BOOTSTRAP_TEST, STAGE_CALLS, SOCKET_INVENTORY]],
    ['server/services/bootstrap/nested/customPhase.js', [BOOTSTRAP_TEST, STAGE_CALLS, SOCKET_INVENTORY]],
    ['server/services/bootstrap/schedulersPhase.test.js', [STAGE_CALLS, SOCKET_INVENTORY]],
    ['server/lib/promptStageCallSites.generated.json', [STAGE_CALLS]],
    ['server/sockets/voice/turnHandlers.js', [HANDLER_GUARD, STAGE_CALLS, SOCKET_INVENTORY]],
    ['server/services/socket.js', [HANDLER_GUARD, STAGE_CALLS, SOCKET_INVENTORY]],
    ['server/services/socket/domainBridges.js', [HANDLER_GUARD, STAGE_CALLS, SOCKET_INVENTORY]],
    ['server/cos-runner/runnerSockets.js', [HANDLER_GUARD, STAGE_CALLS, SOCKET_INVENTORY]],
    ['server/scripts/init-db.sql', [DDL_PARITY]],
    ['server/scripts/init-db.base.sql', [DDL_PARITY]],
    ['server/lib/navManifest.js', [SIDEBAR, STAGE_CALLS, SOCKET_INVENTORY]],
    ['client/src/App.jsx', [NAV_MANIFEST, SOCKET_INVENTORY, CHUNK_BUDGET, ...CLIENT_GUARDS]],
    // A plain `.js` hook can break a client rule as well as a component can.
    ['client/src/hooks/useAsyncAction.js', [SOCKET_INVENTORY, CHUNK_BUDGET, ...CLIENT_GUARDS]],
    ['client/src/index.css', [CHUNK_BUDGET, ...CLIENT_GUARDS]],
    ['client/src/styles/tokens.css', [CHUNK_BUDGET, ...CLIENT_GUARDS]],
    ['client/src/styles/themes/day.css', [CHUNK_BUDGET, ...CLIENT_GUARDS]],
    ['client/src/styles/themes/wizardry.css', [CHUNK_BUDGET, ...CLIENT_GUARDS]],
    // The guards read test files too; the chunk budget covers only what ships.
    ['client/src/pages/Sample.test.jsx', [SOCKET_INVENTORY, ...CLIENT_GUARDS]],
    ['update.sh', [ENSURE_DEPS]],
    ['update.ps1', [ENSURE_DEPS]],
    ['scripts/update.mjs', [ENSURE_DEPS]],
    ['scripts/lib/workspaceTests.js', [SERVER_CACHES, ...CLIENT_CACHES]],
    ['server/test/admissionSetup.js', [SERVER_CACHES, STAGE_CALLS, SOCKET_INVENTORY]],
    ['client/postcss.config.js', CLIENT_CACHES],
    // The diff names the submodule's gitlink, never the files behind it.
    [SLASHDO_GITLINK_PATH, SLASHDO_CONTRACT_TEST_FILES],
  ])('%s selects %j', (path, guards) => {
    const plan = planFor([path, 'docs/README.md'], ALL);
    expect(plan.full).toBe(false);
    const selected = [...plan.server.files, ...plan.client.files];
    expect(ALL.filter((guard) => selected.includes(guard)).sort()).toEqual([...guards].sort());
  });

  it('checks out the slashdo submodule only for a plan with a suite that renders it', () => {
    const slashdo = (changed, options) => planFor(changed, ALL, options).slashdo;
    expect(slashdo([SLASHDO_GITLINK_PATH])).toBe(true);
    expect(slashdo([SLASHDO_CONTRACT_TEST_FILES[0]])).toBe(true);
    expect(slashdo(['server/lib/slashdoLoader.js'], { nearestTests: ['server/lib/slashdoLoader.test.js'] })).toBe(true);
    expect(slashdo([], { ciTier: 'push' })).toBe(true);
    expect(slashdo(['server/services/auth.js'])).toBe(false);
    expect(slashdo(['docs/README.md'])).toBe(false);
  });
});

describe('lint', () => {
  it.each([
    'server/lib/sample.js', 'client/src/pages/Sample.jsx', 'client/src/pages/Sample.test.jsx', 'scripts/lib/sample.js', 'lib/portosAuthCore.js',
    'autofixer/server.js', 'client/vite.chunkGroups.js', 'client/public/sw.js', 'client/public/voice-rig/head-audio/headworklet.mjs', 'client/test/fixtures/realtimeServer.js',
    'client/test/helpers/Harness.jsx', 'scripts/db.sh', 'scripts/ml/_runner_common.py', '.github/workflows/release.yml',
    'scripts/fixtures/actionlint/runner-context-in-job-env.yml',
    'scripts/fixtures/shellcheck/unquoted-expansion.sh',
    'scripts/fixtures/shellcheck/unquoted-composite-action.yml',
    'scripts/fixtures/ruff/undefined-name.py',
  ])('lints a changed %s', (path) => {
    expect(planFor([path, 'docs/README.md']).lint).toEqual({ mode: 'files', files: [path] });
  });

  it.each([
    'lib/slashdo/lib/sample.js', 'scripts/node_modules/pkg/index.js', 'autofixer/node_modules/pkg/index.js', 'client/public/app.jsx',
    'client/dist/index.js', 'client/node_modules/pkg/index.js', 'shell/ghostty.sh', 'docs/README.md',
  ])('leaves %s alone', (path) => {
    expect(planFor([path]).lint).toEqual({ mode: 'skip', files: [] });
  });

  it('keeps every lint config in FULL_TRIGGER_RULES aligned with isLintSurface and its owning linter selectors', () => {
    const lintRule = FULL_TRIGGER_RULES.find(({ reason }) => reason === 'lint configuration changed');
    expect(lintRule).toBeDefined();

    const realLintConfigs = [
      'biome.jsonc',
      'biome.rules.jsonc',
      'client/biome.jsonc',
      'client/lint-no-global-shadow.grit',
      'client/lint-no-obsolete-web-global-guards.grit',
      'client/lint-no-random-uuid.grit',
      'client/lint-no-raw-react-lazy.grit',
      'client/lint-no-raw-tabpanel.grit',
      'client/lint-no-raw-web-storage.grit',
      'client/lint-no-textarea-max-length.grit',
      'client/lint-no-view-interval.grit',
      'client/lint-no-webkit-audio-context.grit',
      'client/lint-react-legacy-apis.grit',
      'client/lint-use-shared-number-formatters.grit',
      'client/lint-use-shared-progress-bar.grit',
      'lint-no-file-url-to-path-import-meta.grit',
      'lint-no-raw-pm2-jlist.grit',
      'ruff.toml',
      'server/biome.jsonc',
      'server/lint-glab-list-flags.grit',
      'server/lint-pg-json.grit',
      'server/lint-promise-tail.grit',
    ];
    for (const path of realLintConfigs) expect(existsSync(join(REPO_ROOT, path)), path).toBe(true);

    // Cover both every real lint config and synthetic paths for each branch of FULL_TRIGGER_RULES.
    const candidates = [
      ...realLintConfigs,
      'client/custom-rule.grit',
      'lint-custom-root.grit',
      'server/lint-custom-server.grit',
    ];

    for (const path of candidates) {
      expect(lintRule.re.test(path), path).toBe(true);
      expect(isLintConfig(path), path).toBe(true);
      expect(isLintSurface(path), path).toBe(true);

      const filesPlan = { lint: { mode: 'files', files: [path] }, shellLint: false };
      const selectsClient = touchesClientLintConfig([path]);
      const selectsServer = touchesLintConfig([path]);
      const selectsRuff = pythonLintSelected(filesPlan);

      // Every lint config triggers at least one owning linter and never triggers workflow/shell linters.
      expect(selectsClient || selectsServer || selectsRuff, path).toBe(true);
      expect(workflowLintSelected(filesPlan), path).toBe(false);
      expect(shellLintSelected(filesPlan), path).toBe(false);

      if (path === 'ruff.toml') {
        expect(selectsRuff, path).toBe(true);
        expect(touchesRuffConfig([path]), path).toBe(true);
        expect(selectsClient, path).toBe(false);
        expect(selectsServer, path).toBe(false);
      } else if (path.startsWith('client/')) {
        expect(selectsClient, path).toBe(true);
        expect(selectsServer, path).toBe(false);
        expect(selectsRuff, path).toBe(false);
      } else if (path === 'biome.rules.jsonc' || /^lint-[^/]+\.grit$/.test(path)) {
        expect(selectsClient, path).toBe(true);
        expect(selectsServer, path).toBe(true);
        expect(selectsRuff, path).toBe(false);
      } else {
        expect(selectsServer, path).toBe(true);
        expect(selectsClient, path).toBe(false);
        expect(selectsRuff, path).toBe(false);
      }
    }

    // Every shared config or GritQL plugin referenced from client/biome.jsonc must expand client lint.
    const clientBiome = readFileSync(join(REPO_ROOT, 'client/biome.jsonc'), 'utf8');
    const sharedRefs = [...clientBiome.matchAll(/"\.\.\/([^"]+\.(?:jsonc|grit))"/g)].map((match) => match[1]);
    expect(sharedRefs).toEqual(expect.arrayContaining(['biome.rules.jsonc', 'lint-no-file-url-to-path-import-meta.grit']));
    for (const ref of sharedRefs) {
      expect(isLintConfig(ref), ref).toBe(true);
      expect(isLintSurface(ref), ref).toBe(true);
      expect(touchesClientLintConfig([ref]), ref).toBe(true);
      expect(touchesLintConfig([ref]), ref).toBe(true);
    }

    // Source files are lintable targets, not lint configs (deleted sources must stay skipped).
    for (const source of ['client/src/pages/Sample.jsx', 'server/lib/sample.js', 'scripts/ml/_runner_common.py', '.github/workflows/ci.yml']) {
      expect(isLintConfig(source), source).toBe(false);
    }
  });
});

describe('files that no test imports', () => {
  it.each([
    ['docker/supercollider/verify-snapshot.sh', ['server/lib/superColliderSnapshot.test.js']],
    ['server/test/fixtures/supercollider-snapshot/older-trixie-updates.InRelease', ['server/lib/superColliderSnapshot.test.js']],
    ['server/services/promptSections/__snapshots__/reviewLoopMatrix/local-gh.txt', ['server/services/promptSections/reviewLifecycleMatrix.test.js']],
    ['server/test/fixtures/prompt-surface/tools/sample.json', ['server/test/guards/repo.guard.test.js']],
    ['scripts/setup-trellis2-mps.sh', ['scripts/ml/setup-trellis2-mps.test.js', 'server/routes/imageTo3d.test.js']],
    ['scripts/ml/requirements/requirements-trellis2-mps.lock.txt', ['scripts/ml/setup-trellis2-mps.test.js', 'server/routes/imageTo3d.test.js']],
    ['server/services/worldBuilder/fixtures/world-starter-1/kit/stage.py.txt', ['server/routes/worldBuilder/scene.test.js', 'server/services/film/worldStarter.test.js']],
    ['scripts/fixtures/world-builder-room/desk.py', ['scripts/world-builder-room-acceptance.test.js']],
  ])('%s selects its owners', (path, owners) => {
    expect(planFor([path], owners)).toMatchObject({ full: false, server: { mode: 'files', files: owners }, client: { mode: 'skip' }, build: false, db: false });
  });

  it.each([
    ['data.reference/providers.json', ['server/services/provider/providers.shape.test.js', 'server/services/provider/providerReadiness.test.js']],
    ['data.reference/prompts/stage-config.json', ['server/lib/promptSystemStages.test.js', 'scripts/migrations/shippedPromptHashes.test.js']],
    ['data.reference/settings.json', []],
  ])('%s, a server seed, runs its contract tests and the boot smoke without a client build', (path, owners) => {
    const tests = SERVER_SEED_OWNERS.flatMap((owner) => owner.tests);
    const plan = planFor([path], tests);
    expect(plan).toMatchObject({ full: false, client: { mode: 'skip' }, build: false, smoke: true, db: false });
    expect(plan.server.files).toEqual(expect.arrayContaining(owners));
    expect(plan.server.files.length).toBeLessThan(tests.length);
  });

  it('names only tests that exist, because a plan drops an unknown one without a word', () => {
    const named = [
      ...EXPLICIT_ALWAYS_RUN_TESTS, ...SLASHDO_CONTRACT_TEST_FILES, ...[...FIXTURE_OWNERS, ...SERVER_SEED_OWNERS].flatMap(({ tests }) => tests),
    ];
    expect(named.filter((path) => !existsSync(join(REPO_ROOT, path)))).toEqual([]);
  });

  it('matches a file name as a whole word, so a similar name selects nothing', () => {
    const re = new RegExp(sourceReferencePattern('scripts/ml/generate_ltx2.py'));
    for (const text of ["join(SCRIPTS, 'generate_ltx2.py')", 'readFileSync("scripts/ml/generate_ltx2.py", "utf8")']) expect(re.test(text), text).toBe(true);
    for (const text of ["'generate_ltx2_cuda.py'", "'my_generate_ltx2.py'", "'generate_ltx2.pyc'", "'generate_ltx2xpy'"]) expect(re.test(text), text).toBe(false);
  });
});

describe('isSharedClientDependency', () => {
  it.each([
    ['server/lib/bufferedSpawn.js', true],
    ['scripts/lib/ciPlanRules.js', true],
    ['lib/ports.js', true],
    ['lib/viteBuildEnv.js', true],
    ['lib/slashdo', false],
    ['lib/slashdo/lib/sample.js', false],
    ['server/services/auth.js', false],
    ['client/src/App.jsx', false],
  ])('%s -> %s', (path, expected) => {
    expect(isSharedClientDependency(path)).toBe(expected);
  });
});

describe('derived Vitest harness closures', () => {
  const { trackedFiles } = collectPlanInputs({ ciTier: 'full', cwd: REPO_ROOT });
  const vitestHarness = resolveVitestHarnessClosures(trackedFiles, { cwd: REPO_ROOT });
  const guards = getAlwaysRunTests(trackedFiles);

  it.each([
    'client/vite.fsAllow.js',
    'client/src/test/storagePolyfill.js',
    'client/src/test/networkGuard.js',
    'client/src/test/formValidityPolyfill.js',
    'client/src/test/timeouts.js',
    'client/src/test/actWarnings.js',
  ])('triggers client full and scoped server guards for client harness helper %s', (path) => {
    expect(vitestHarness.client.has(path), path).toBe(true);
    expect(vitestHarness.server.has(path), path).toBe(false);
    expect(vitestHarness.db.has(path), path).toBe(false);
    const plan = buildCiTestPlan([path], { trackedFiles, vitestHarness });
    expect(plan).toMatchObject({
      full: false,
      client: { mode: 'full', files: [] },
      server: { mode: 'files' },
      db: false,
    });
    expect(plan.server.files).toEqual(expect.arrayContaining(guards));
  });

  it.each([
    'server/vitest.setup.js',
    'server/test/mediaRegistryEnvironment.js',
    'server/test/admissionSetup.js',
  ])('triggers server full and db for server/DB harness helper %s', (path) => {
    expect(vitestHarness.server.has(path), path).toBe(true);
    expect(vitestHarness.db.has(path), path).toBe(true);
    expect(vitestHarness.client.has(path), path).toBe(false);
    const plan = buildCiTestPlan([path], { trackedFiles, vitestHarness });
    expect(plan).toMatchObject({
      full: false,
      server: { mode: 'full', files: [] },
      client: { mode: 'skip', files: [] },
      db: true,
      dbLiveRestore: true,
    });
  });

  it.each([
    'scripts/vitestTempRootSetup.js',
    'scripts/lib/vitestTempRoot.js',
    'scripts/lib/vitestWatch.js',
    'scripts/lib/testMemo/readObserver.js',
  ])('triggers server full, client full, and db for shared harness helper %s', (path) => {
    expect(vitestHarness.server.has(path), path).toBe(true);
    expect(vitestHarness.client.has(path), path).toBe(true);
    expect(vitestHarness.db.has(path), path).toBe(true);
    const plan = buildCiTestPlan([path], { trackedFiles, vitestHarness });
    expect(plan).toMatchObject({
      full: true,
      server: { mode: 'full', files: [] },
      client: { mode: 'full', files: [] },
      db: true,
      dbLiveRestore: true,
    });
  });

  it('stops the harness walk at WORKSPACE_SELECTION_MODULES and general application libraries', () => {
    const excluded = [
      ...WORKSPACE_SELECTION_MODULES,
      'server/lib/fileWriteQueue.js',
      'server/lib/dataRoot.js',
      'server/lib/killWithEscalation.js',
      'server/lib/fileCore.js',
      'lib/ports.js',
      'lib/createKeyCachedQueue.js',
    ];
    for (const path of excluded) {
      expect(vitestHarness.server.has(path), `server:${path}`).toBe(false);
      expect(vitestHarness.client.has(path), `client:${path}`).toBe(false);
      expect(vitestHarness.db.has(path), `db:${path}`).toBe(false);
    }
    expect(buildCiTestPlan(['scripts/lib/dbTestFiles.js'], { trackedFiles, vitestHarness }))
      .toMatchObject({ full: false, server: { mode: 'files' }, db: true });
    expect(buildCiTestPlan(['server/lib/fileWriteQueue.js'], { trackedFiles, vitestHarness }))
      .toMatchObject({ full: false, server: { mode: 'files' }, db: false });
  });

  it('resolves all real repo harness closures cleanly without incomplete fallback', () => {
    expect([...vitestHarness.incomplete]).toEqual([]);
  });

  it('extracts setupFiles, globalSetup, and custom environment paths including quoted keys and root-relative paths', () => {
    const known = new Set([
      'server/vitest.config.db.js',
      'server/vitest.setup.js',
      'server/test/customEnv.js',
      'server/test/extraGlobal.js',
      'server/test/quotedGlobal.js',
      'server/test/rootRelativeSetup.js',
      'scripts/globalHook.js',
    ]);
    const configSource = [
      "import { join } from 'node:path';",
      'export default {',
      '  test: {',
      "    // setupFiles: ['./ignoredInComment.js'],",
      "    environment: join(import.meta.dirname, './test/customEnv.js'),",
      "    setupFiles: ['./vitest.setup.js', 'test/rootRelativeSetup.js'],",
      "    'globalSetup': ['./test/quotedGlobal.js', new URL('./test/extraGlobal.js', import.meta.url), join(__dirname, '../scripts/globalHook.js')],",
      "    label: cond ? 'globalSetup' : 'other',",
      '  },',
      '};',
    ].join('\n');
    expect(extractVitestConfigPaths(configSource, 'server/vitest.config.db.js', known).sort()).toEqual([
      'scripts/globalHook.js',
      'server/test/customEnv.js',
      'server/test/extraGlobal.js',
      'server/test/quotedGlobal.js',
      'server/test/rootRelativeSetup.js',
      'server/vitest.setup.js',
    ]);
    expect(extractVitestConfigPaths("export default { test: { environment: 'happy-dom' } };", 'client/vitest.config.js', known))
      .toEqual([]);
  });

  it('selects forced-full suites from owning harness closures rather than physical path prefixes', () => {
    const syntheticTracked = [
      'client/vitest.config.js',
      'client/src/test/setup.js',
      'client/src/test/serverOnlyHelper.js',
      'server/vitest.config.js',
      'server/vitest.setup.js',
      'server/test/clientOnlyHelper.js',
      'server/test/sharedCrossHelper.js',
    ];
    const files = {
      'client/vitest.config.js': "export default { test: { environment: 'happy-dom', setupFiles: ['src/test/setup.js'] } };\n",
      'client/src/test/setup.js': "import '../../../server/test/clientOnlyHelper.js';\nimport '../../../server/test/sharedCrossHelper.js';\n",
      'client/src/test/serverOnlyHelper.js': 'export const s = 1;\n',
      'server/vitest.config.js': "export default { test: { setupFiles: ['vitest.setup.js'] } };\n",
      'server/vitest.setup.js': "import '../client/src/test/serverOnlyHelper.js';\nimport './test/sharedCrossHelper.js';\n",
      'server/test/clientOnlyHelper.js': 'export const c = 1;\n',
      'server/test/sharedCrossHelper.js': 'export const both = 1;\n',
    };
    const harness = resolveVitestHarnessClosures(syntheticTracked, { readText: (rel) => files[rel] ?? null });
    expect([...harness.incomplete]).toEqual([]);
    expect(harness.client.has('server/test/clientOnlyHelper.js')).toBe(true);
    expect(harness.server.has('server/test/clientOnlyHelper.js')).toBe(false);
    expect(harness.server.has('client/src/test/serverOnlyHelper.js')).toBe(true);
    expect(harness.client.has('client/src/test/serverOnlyHelper.js')).toBe(false);

    // Client-owned helper living under server/ must force client full, not server full.
    expect(buildCiTestPlan(['server/test/clientOnlyHelper.js'], { trackedFiles: syntheticTracked, vitestHarness: harness }))
      .toMatchObject({
        full: false,
        client: { mode: 'full', files: [] },
        server: { mode: 'skip', files: [] },
        build: true,
        smoke: false,
      });

    // Server-owned helper living under client/ must force server full, not client full.
    expect(buildCiTestPlan(['client/src/test/serverOnlyHelper.js'], { trackedFiles: syntheticTracked, vitestHarness: harness }))
      .toMatchObject({
        full: false,
        server: { mode: 'full', files: [] },
        client: { mode: 'skip', files: [] },
        smoke: true,
        build: false,
      });

    // Shared cross-scope helper or changes touching both owning closures force both suites full.
    expect(buildCiTestPlan(['server/test/sharedCrossHelper.js'], { trackedFiles: syntheticTracked, vitestHarness: harness }))
      .toMatchObject({ full: true, server: { mode: 'full', files: [] }, client: { mode: 'full', files: [] } });
    expect(buildCiTestPlan(
      ['server/test/clientOnlyHelper.js', 'client/src/test/serverOnlyHelper.js'],
      { trackedFiles: syntheticTracked, vitestHarness: harness },
    )).toMatchObject({ full: true, server: { mode: 'full', files: [] }, client: { mode: 'full', files: [] } });
  });

  it('fails closed conservatively when harness dependency analysis is inconclusive or throws', () => {
    const syntheticTracked = [
      'client/vitest.config.js',
      'client/src/test/setup.js',
      'client/src/App.jsx',
      'server/vitest.config.js',
      'server/vitest.setup.js',
      'server/vitest.config.db.js',
      'server/routes/health.js',
    ];

    // 1. Inconclusive dynamic import in client setup forces client full fallback on relevant changes.
    const dynamicFiles = {
      'client/vitest.config.js': "export default { test: { environment: 'happy-dom', setupFiles: ['./src/test/setup.js'] } };\n",
      'client/src/test/setup.js': 'export const load = (name) => import(name);\n',
      'server/vitest.config.js': "export default { test: { setupFiles: ['./vitest.setup.js'] } };\n",
      'server/vitest.setup.js': 'export const ok = true;\n',
      'server/vitest.config.db.js': "export default { test: { setupFiles: ['./vitest.setup.js'] } };\n",
    };
    const dynamicHarness = resolveVitestHarnessClosures(syntheticTracked, { readText: (rel) => dynamicFiles[rel] ?? null });
    expect([...dynamicHarness.incomplete]).toEqual(['client']);
    expect(buildCiTestPlan(['client/src/App.jsx'], { trackedFiles: syntheticTracked, vitestHarness: dynamicHarness }))
      .toMatchObject({ full: false, client: { mode: 'full', files: [] }, server: { mode: 'skip', files: [] }, db: false });
    expect(buildCiTestPlan(['server/routes/health.js'], { trackedFiles: syntheticTracked, vitestHarness: dynamicHarness }))
      .toMatchObject({ full: true, client: { mode: 'full', files: [] }, server: { mode: 'full', files: [] }, db: false });
    // Documentation-only changes stay outside the fallback.
    expect(buildCiTestPlan(['docs/README.md'], { trackedFiles: syntheticTracked, vitestHarness: dynamicHarness }))
      .toMatchObject({ full: false, client: { mode: 'skip', files: [] }, server: { mode: 'skip', files: [] }, db: false });

    // 2. Caught read/tokenize failure on server/db config marks server and db incomplete and forces conservative fallback.
    const failingHarness = resolveVitestHarnessClosures(syntheticTracked, {
      readText: (rel) => {
        if (rel === 'server/vitest.setup.js') throw new Error('EACCES');
        if (rel === 'server/vitest.config.db.js') return 'export default { test: { globalSetup: [dynamicGlobal] } };\n';
        return dynamicFiles[rel] ?? null;
      },
    });
    expect(failingHarness.incomplete.has('server')).toBe(true);
    expect(failingHarness.incomplete.has('db')).toBe(true);
    expect(failingHarness.incomplete.has('client')).toBe(true);
    expect(buildCiTestPlan(['server/routes/health.js'], { trackedFiles: syntheticTracked, vitestHarness: failingHarness }))
      .toMatchObject({
        full: true,
        server: { mode: 'full', files: [] },
        client: { mode: 'full', files: [] },
        db: true,
        dbLiveRestore: true,
      });
  });
});
