import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildCiTestPlan } from '../ci-test-plan.js';
import {
  EXPLICIT_ALWAYS_RUN_TESTS, FIXTURE_OWNERS, SERVER_SEED_OWNERS, SLASHDO_CONTRACT_TEST_FILES, SLASHDO_GITLINK_PATH, getAlwaysRunTests,
  sourceReferencePattern,
} from './ciPlanRules.js';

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

  it('leaves out a guard that does not exist, because Vitest fails on a selector it cannot find', () => {
    expect(planFor(['docs/README.md']).server).toEqual({ mode: 'skip', files: [], sources: [] });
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
});

// Each guard reads files that it does not import, so only the changed path can select it. Every diff pairs the
// path with an unrelated one: a rule must fire for one file, not only when all of them match.
describe('guards selected by the changed path', () => {
  const HANDLER_GUARD = 'server/sockets/asyncHandlerGuard.test.js';
  const DDL_PARITY = 'server/lib/db.ddlParity.test.js';
  const STAGE_CALLS = 'scripts/generate-prompt-stage-call-sites.test.js';
  const SOCKET_INVENTORY = 'server/lib/socketEventInventory.test.js';
  const NAV_MANIFEST = 'server/lib/navManifest.test.js';
  const ENSURE_DEPS = 'scripts/ensure-deps.test.js';
  const SERVER_CACHES = 'scripts/workspaceCaches.test.js';
  const CLIENT_CACHES = ['client/src/test/workspaceCaches.test.js', 'client/src/test/workspaceTests.test.js'];
  const CHUNK_BUDGET = 'client/src/test/viteChunkGroups.test.js';
  const CLIENT_GUARDS = ['client/src/test/guards/a11y.guard.test.js', 'client/src/test/guards/ui.guard.test.js'];
  const ALL = [
    HANDLER_GUARD, DDL_PARITY, STAGE_CALLS, SOCKET_INVENTORY, NAV_MANIFEST, ENSURE_DEPS, SERVER_CACHES, ...CLIENT_CACHES, CHUNK_BUDGET, ...CLIENT_GUARDS,
    ...SLASHDO_CONTRACT_TEST_FILES,
  ];

  it.each([
    ['server/services/auth.js', [STAGE_CALLS, SOCKET_INVENTORY]],
    ['server/lib/promptStageCallSites.generated.json', [STAGE_CALLS]],
    ['server/sockets/voice/turnHandlers.js', [HANDLER_GUARD, STAGE_CALLS, SOCKET_INVENTORY]],
    ['server/services/socket.js', [HANDLER_GUARD, STAGE_CALLS, SOCKET_INVENTORY]],
    ['server/services/socket/domainBridges.js', [HANDLER_GUARD, STAGE_CALLS, SOCKET_INVENTORY]],
    ['server/cos-runner/runnerSockets.js', [HANDLER_GUARD, STAGE_CALLS, SOCKET_INVENTORY]],
    ['server/scripts/init-db.sql', [DDL_PARITY]],
    ['server/scripts/init-db.base.sql', [DDL_PARITY]],
    ['client/src/App.jsx', [NAV_MANIFEST, SOCKET_INVENTORY, CHUNK_BUDGET, ...CLIENT_GUARDS]],
    // A plain `.js` hook can break a client rule as well as a component can.
    ['client/src/hooks/useAsyncAction.js', [SOCKET_INVENTORY, CHUNK_BUDGET, ...CLIENT_GUARDS]],
    ['client/src/index.css', [CHUNK_BUDGET]],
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
    'autofixer/server.js', 'client/vite.chunkGroups.js', 'client/public/sw.js', 'client/test/fixtures/realtimeServer.js',
    'client/test/helpers/Harness.jsx', 'scripts/db.sh', 'scripts/ml/_runner_common.py', '.github/workflows/release.yml',
  ])('lints a changed %s', (path) => {
    expect(planFor([path, 'docs/README.md']).lint).toEqual({ mode: 'files', files: [path] });
  });

  it.each([
    'lib/slashdo/lib/sample.js', 'scripts/node_modules/pkg/index.js', 'autofixer/node_modules/pkg/index.js', 'client/public/app.jsx',
    'client/dist/index.js', 'client/node_modules/pkg/index.js', 'shell/ghostty.sh', 'docs/README.md',
  ])('leaves %s alone', (path) => {
    expect(planFor([path]).lint).toEqual({ mode: 'skip', files: [] });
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
