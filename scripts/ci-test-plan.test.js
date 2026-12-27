import { afterAll, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, posix } from 'node:path';
import { runInNewContext } from 'node:vm';
import { buildCiTestPlan } from './ci-test-plan.js';
import { resolveDbTestFiles } from './lib/dbTestFiles.js';
import { MAX_TARGETED_TEST_FILES, PR_DB_TEST_FILES, githubPlanOutput } from './lib/ciPlanOutput.js';
import {
  DB_SCHEMA_TEST_RE, FIXTURE_OWNERS, MACOS_NATIVE_TESTS, TOOLING_OWNER_RE, TOOLING_TESTS, WINDOWS_CONTRACT_TESTS,
} from './lib/ciPlanRules.js';
import { collectPathContractTests, collectPlanInputs } from './lib/ciPlanInputs.js';
import { nearestTests } from './lib/nearestTests.js';
import { planTestMemo } from './lib/testMemoRunner.js';
import { LOCK_PROFILES } from '../server/lib/pythonLockProfiles.js';
import { readCiJobs } from './lib/ciWorkflowJobs.js';
import { workflowJobs } from './lib/workflowJobs.js';
import { BROWSER_SUITES, browserShardSlice, FULL_BROWSER_SHARD_COUNT } from './lib/browserSuites.js';
import { browserShardsRemaining, pruneBrowserShardsFromEnv, selectBrowserShards } from './lib/browserShardPrune.js';
import { writeMemoEntry } from './lib/testMemoStore.js';
import { createFactsCache } from './lib/testMemo/factsCache.js';

const REPO_ROOT = join(import.meta.dirname, '..');
const PLANNER = join(import.meta.dirname, 'ci-test-plan.js');
// Capture the planner's stderr so a spawn adds nothing to the run's output; a
// failing spawn still reports it on the thrown error.
const PLANNER_STDIO = ['ignore', 'pipe', 'pipe'];

const scratchDirs = [];
const scratchDir = (prefix) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratchDirs.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true });
});

describe('planner CLI', () => {
  /** A scratch repository, and the planner run in it with the environment ci.yml gives the impact job. */
  const createRepo = () => {
    const root = scratchDir('portos-ci-plan-');
    const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: PLANNER_STDIO }).trim();
    git('init', '-q');
    git('config', 'core.hooksPath', join(root, 'empty-hooks'));
    git('config', 'core.quotePath', 'true');
    const write = (path, body) => {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), body);
    };
    const commit = () => {
      git('add', '--all');
      git('-c', 'user.name=Example Contributor', '-c', 'user.email=contributor@example.com',
        '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture');
      return git('rev-parse', 'HEAD');
    };
    const plan = (env) => JSON.parse(execFileSync(process.execPath, [PLANNER], {
      cwd: root, encoding: 'utf8', stdio: PLANNER_STDIO,
      env: {
        ...process.env, CI_EVENT_TIER: '', CI_BASE_SHA: '', CI_GATED_BASE_SHA: '', CI_PREDECESSOR_GREEN_SHA: '',
        GITHUB_OUTPUT: '', GITHUB_STEP_SUMMARY: '', ...env,
      },
    }));
    return { root, write, commit, plan, pullRequest: (base) => plan({ CI_EVENT_TIER: 'pr', CI_BASE_SHA: base }) };
  };

  it('refuses a run that names no tier, and a pull request without its base', () => {
    const { plan } = createRepo();
    for (const CI_EVENT_TIER of ['', 'nightly']) expect(() => plan({ CI_EVENT_TIER })).toThrow('CI_EVENT_TIER must be one of pr, push, full.');
    expect(() => plan({ CI_EVENT_TIER: 'pr' })).toThrow('CI_BASE_SHA is required to plan a pull request.');
  });

  it('certifies a pull request with every job only when it changes the root version', () => {
    const { root, write, commit, pullRequest } = createRepo();
    const output = join(scratchDir('portos-ci-release-'), 'output');
    const detectPushVersion = () => {
      writeFileSync(output, '');
      // Pin the push path: on workflow_dispatch the script reports the current version without a diff.
      execFileSync(process.execPath, [join(import.meta.dirname, 'release-version-change.js')], {
        cwd: root, env: { ...process.env, GITHUB_EVENT_NAME: 'push', GITHUB_OUTPUT: output },
      });
      return readFileSync(output, 'utf8').trim();
    };
    const release = (version, description) => {
      write('package.json', JSON.stringify({ version, description }));
      return commit();
    };
    // A complete plan checks that its Windows tests are tracked.
    for (const path of WINDOWS_CONTRACT_TESTS) write(path, '// fixture\n');
    const base = release('1.2.3', 'base');
    const edited = release('1.2.3', 'ordinary manifest edit');
    expect(pullRequest(base)).toMatchObject({ release_version_changed: false, full: true, native: false });
    expect(detectPushVersion()).toBe('version=');

    release('1.2.4', 'release version');
    expect(pullRequest(edited)).toMatchObject({
      release_version_changed: true, full: true, native: true, reason: 'release gate: root package.json version changed',
      server_mode: 'full', client_mode: 'full', db: true, db_live_restore: true, client_shards: [1, 2, 3, 4, 5, 6],
    });
    expect(detectPushVersion()).toBe('version=1.2.4');
  });

  it('runs the test that states a message a pull request rewords, however far away it is', () => {
    const { write, commit, pullRequest } = createRepo();
    write('server/services/printer.js', "export const hint = 'The printer is offline. Check its cable.';\n");
    write('server/routes/stating.test.js', 'export const pattern = /printer is offline/i;\n');
    write('server/routes/other.test.js', 'export const pattern = /printer is busy/i;\n');
    const base = commit();
    write('server/services/printer.js', "export const hint = 'Turn the printer on.';\n");
    commit();
    expect(pullRequest(base).server_files).toEqual(['server/routes/stating.test.js']);
  });

  it('runs the browser tests of the page a pull request changes', () => {
    const { write, commit, pullRequest } = createRepo();
    write('client/src/components/Dial.jsx', 'export const Dial = 1;\n');
    write('client/src/pages/Clock.jsx', "export { Dial } from '../components/Dial';\n");
    for (const page of ['Clock', 'Other']) write(`client/src/pages/${page}.browser.test.js`, 'export {};\n');
    const base = commit();
    write('client/src/components/Dial.jsx', 'export const Dial = 2;\n');
    commit();
    expect(pullRequest(base).client_files).toEqual(['client/src/pages/Clock.browser.test.js']);
  });

  it('runs the tests that still import a module the pull request deletes', () => {
    const { root, write, commit, pullRequest } = createRepo();
    write('server/lib/gone.js', 'export const value = 1;\n');
    write('server/routes/reader.test.js', "import { value } from '../lib/gone.js';\n");
    const base = commit();
    rmSync(join(root, 'server/lib/gone.js'));
    commit();
    expect(pullRequest(base)).toMatchObject({ changed_files: ['server/lib/gone.js'], server_files: ['server/routes/reader.test.js'] });
  });

  it('keeps the exact path of a file whose name Git quotes', () => {
    const { write, commit, pullRequest } = createRepo();
    const plain = 'server/lib/example.js', quoted = 'server/lib/café.js', reader = 'server/lib/café.test.js';
    write(plain, 'export const value = 1;\n');
    write(quoted, 'export const value = 1;\n');
    write(reader, '// Reads example.js as text rather than importing it.\n');
    const base = commit();
    write(plain, 'export const value = 2;\n');
    const plainChanged = commit();
    expect(pullRequest(base).server_files).toEqual([reader]);

    write(quoted, 'export const value = 2;\n');
    commit();
    expect(pullRequest(plainChanged)).toMatchObject({ changed_files: [quoted], server_files: [reader], lint_files: [quoted] });
  });

  it('lints an extensionless file only when its first line makes it a shell script', () => {
    const { write, commit, pullRequest } = createRepo();
    write('README.md', 'fixture\n');
    const base = commit();
    write('scripts/my-notes', 'plain text notes\n');
    const notes = commit();
    expect(pullRequest(base)).toMatchObject({ lint_mode: 'skip', lint_files: [], shell_lint: false });
    write('scripts/my-tool', '#!/bin/sh\necho "$1"\n');
    commit();
    expect(pullRequest(notes)).toMatchObject({ lint_mode: 'files', lint_files: ['scripts/my-tool'], shell_lint: true });
  });

  it('plans a push from what changed since the last green run of main, and runs the database tests when nobody knows', () => {
    const { write, commit, plan } = createRepo();
    const push = (green, firstParent = '') => plan({ CI_EVENT_TIER: 'push', CI_GATED_BASE_SHA: green, CI_PREDECESSOR_GREEN_SHA: firstParent });
    const everySuite = { full: true, native: false, server_mode: 'full', client_mode: 'full', lint_mode: 'full', build: true, smoke: true };
    write('client/src/pages/Example.jsx', 'export const value = 1;\n');
    const green = commit();
    write('client/src/pages/Example.jsx', 'export const value = 2;\n');
    commit();
    expect(push(green)).toMatchObject({ ...everySuite, db: false });

    write('server/scripts/init-db.sql', 'SELECT 1;\n');
    const parent = commit();
    expect(push(green)).toMatchObject({ ...everySuite, db: true, db_mode: 'full', db_files: [] });
    // A base that Git cannot read (a failed fetch), then a lookup that found none.
    for (const base of ['0'.repeat(40), '']) expect(push(base), base).toMatchObject({ ...everySuite, db: true });

    // The quality snapshot that a scheduled run commits on top of a green main.
    write('.quality.json', '{}\n');
    commit();
    expect(push(parent, parent)).toMatchObject({ full: false, native: false, server_mode: 'skip', client_mode: 'skip', lint_mode: 'skip', db: false });
    expect(push(parent)).toMatchObject(everySuite);
  });
});

describe('pull request check', () => {
  const GUARD = 'server/test/guards/repo.guard.test.js';

  it('runs the tests it edits and the guards, then the nearest tests while its one runner has room', () => {
    const own = ['server/lib/apiRouteParity.test.js', 'server/routes/weather.test.js', GUARD];
    const nearest = Array.from({ length: MAX_TARGETED_TEST_FILES }, (_, i) => `server/services/near${i}.test.js`);
    const page = 'client/src/pages/Settings.test.jsx';
    const clientGuards = ['client/src/test/guards/a11y.guard.test.js', 'client/src/test/guards/ui.guard.test.js'];
    const chromium = 'client/src/components/settings/SettingsPanel.browser.test.js';
    const source = 'server/services/weather/forecast.js';
    const changed = [
      source, 'server/services/weather/removed.js', 'server/routes/weather.test.js', BROWSER_SUITES[1],
      'client/src/components/settings/SettingsPanel.jsx', 'client/src/components/settings/SettingsPanel.test.jsx',
      'client/src/components/settings/ToolsTab.browser.test.js',
    ];
    const plan = buildCiTestPlan(changed, {
      trackedFiles: [...BROWSER_SUITES, ...own, ...nearest, ...clientGuards, page, chromium, source, ...changed.slice(3)],
      // The server's real-Chromium suites wait for the complete matrix, however near they are.
      nearestTests: [page, chromium, BROWSER_SUITES[0], ...nearest],
    });

    expect(plan).toMatchObject({
      full: false, native: false, build: true, smoke: true, db: false, browserFiles: [], windowsFiles: [], lint: { mode: 'files' }, shards: { server: [1], client: [1] },
    });
    expect(plan.server).toEqual({
      mode: 'files', files: [...own, ...nearest.slice(0, MAX_TARGETED_TEST_FILES - own.length)].sort(),
    });
    expect(plan.client.files).toEqual([
      chromium, 'client/src/components/settings/SettingsPanel.test.jsx', 'client/src/components/settings/ToolsTab.browser.test.js', page, ...clientGuards,
    ]);
  });

  it('includes server/services/bootstrap.test.js ahead of nearestTests caps when a bootstrap phase changes', () => {
    const bootstrapTest = 'server/services/bootstrap.test.js';
    const phase = 'server/services/bootstrap/schedulersPhase.js';
    const nearest = Array.from({ length: MAX_TARGETED_TEST_FILES + 5 }, (_, i) => `server/services/near${i}.test.js`);
    const plan = buildCiTestPlan([phase], {
      ciTier: 'pr',
      trackedFiles: [phase, bootstrapTest, GUARD, ...nearest],
      nearestTests: nearest,
    });
    expect(plan.server.mode).toBe('files');
    expect(plan.server.files).toContain(bootstrapTest);
    expect(plan.server.files).toHaveLength(MAX_TARGETED_TEST_FILES);
  });

  it.each([
    ['a file no test names', ['server/tools/helper.py']],
    ['an unclassified file', ['docker/umbrel/entrypoint.sh']],
    ['a deleted source', ['server/services/weather/removed.js']],
    ['a change to a hundred sources', Array.from({ length: 100 }, (_, i) => `server/lib/wide${i}.js`)],
    ['a module everything imports', ['server/index.js', 'server/lib/fileUtils.js']],
    ['a CI script', ['scripts/run-ci-tests.js', 'scripts/ci-test-plan.js', '.github/workflows/release.yml']],
  ])('keeps %s on one runner, because main runs every test', (_, changed) => {
    expect(buildCiTestPlan(changed, { trackedFiles: [GUARD] }))
      .toMatchObject({ full: false, server: { mode: 'files', files: [GUARD] }, shards: { server: [1], client: [1] } });
  });

  it.each([
    ['server/services/auth.js', { build: false, smoke: true }],
    // The client bundle imports server/lib and root lib modules too.
    ['server/lib/bufferedSpawn.js', { build: true, smoke: true }],
    ['lib/viteBuildEnv.js', { build: true, smoke: true }],
    ['lib/portosAuthCore.js', { build: true, smoke: true }],
    ['lib/navRouteLookups.js', { build: true, smoke: true }],
    ['lib/ports.js', { build: true, smoke: true }],
    ['lib/certMeta.test.js', { build: false, smoke: false }],
    ['lib/README.md', { build: false, smoke: false }],
    ['lib/slashdo', { build: false, smoke: false }],
    ['lib/slashdo/lib/sample.js', { build: false }],
    ['client/src/pages/Weather.jsx', { build: true, smoke: false }],
    ['scripts/ml/generate_ltx2.py', { build: false, smoke: false }],
    ['server/lib/bufferedSpawn.test.js', { build: false, smoke: false }],
  ])('%s sets %j', (path, jobs) => {
    expect(buildCiTestPlan([path], { trackedFiles: [path] })).toMatchObject(jobs);
  });

  it('runs only the suite of the workspace whose manifests or test configuration changed', () => {
    const plan = (...changed) => buildCiTestPlan(changed, { trackedFiles: changed });
    const full = { mode: 'full' }, skip = { mode: 'skip' };
    // A new linter version or rule can flag files the diff leaves alone, so lint covers everything.
    const client = plan('client/package.json', 'client/package-lock.json', 'client/src/pages/Weather.jsx');
    expect(client).toMatchObject({ full: false, client: full, server: skip, lint: full, build: true, smoke: false, db: false });
    expect(client.shards.client).toEqual([1, 2, 3]);
    expect(plan('server/package.json', 'server/package-lock.json', 'server/services/weather.js'))
      .toMatchObject({ full: false, server: full, client: skip, lint: full, build: false, smoke: true, db: false });

    // Only `main` and the complete matrix add the real-Chromium suites to a whole client suite. A selection names its own.
    const skipsBrowser = (...args) => githubPlanOutput(buildCiTestPlan(...args)).skip_client_browser;
    expect([githubPlanOutput(client).skip_client_browser, skipsBrowser(['.github/workflows/ci.yml'])]).toEqual([true, true]);
    expect([skipsBrowser([], { ciTier: 'push' }), skipsBrowser([], { ciTier: 'full' }), skipsBrowser(['client/src/App.jsx'])]).toEqual([false, false, false]);

    // The client imports server/lib and root lib too, and a change outside the workspace belongs to neither suite alone.
    for (const other of ['server/lib/bufferedSpawn.js', 'lib/ports.js', 'client/src/App.jsx', 'package.json']) {
      expect(plan('server/package-lock.json', other), other).toMatchObject({ full: true, native: false, server: full, client: full });
    }
  });

  it('runs the schema and migration tests and the nearest database tests for a database source', () => {
    const source = 'server/services/catalog/catalogDB.js', edited = 'server/services/catalog/catalogDB.db.test.js';
    const schema = ['server/lib/db/schema/index.db.test.js', 'server/scripts/db-migrations/001-notes.db.test.js'];
    const nearest = Array.from({ length: PR_DB_TEST_FILES }, (_, i) => `server/services/near${i}.db.test.js`);
    const trackedFiles = [source, edited, 'server/services/auth.js', ...schema, ...nearest];
    const plan = buildCiTestPlan([source], { trackedFiles, nearestTests: nearest });
    expect(plan).toMatchObject({ db: true, dbFiles: [...schema, ...nearest.slice(0, PR_DB_TEST_FILES - schema.length)].sort() });
    expect(githubPlanOutput(plan)).toMatchObject({ db_mode: 'files', db_files: plan.dbFiles });

    // An edited database test needs its job, not the schema tests; a source elsewhere needs neither.
    expect(buildCiTestPlan([edited], { trackedFiles })).toMatchObject({ db: true, dbLiveRestore: true, dbFiles: [edited] });
    expect(buildCiTestPlan(['server/services/auth.js'], { trackedFiles, nearestTests: nearest }).db).toBe(false);
  });
});

describe('database job', () => {
  const plans = (path) => [
    buildCiTestPlan([path], { trackedFiles: [path] }),
    buildCiTestPlan([], { ciTier: 'push', trackedFiles: [path], gatedChangedFiles: [path] }),
  ];

  it.each([
    'docker-compose.yml', 'server/scripts/init-db.sql', 'server/lib/databaseMaintenanceSchema.js', 'server/lib/schemaVersions/music.js',
    'server/services/catalog/catalogDB.js', 'server/services/backupDatabaseDump.js', 'server/routes/catalogIngest.js',
    'scripts/rehearsal-scratch-db.js', 'scripts/lib/migrationFiles.js', 'scripts/lib/dbImage.js',
    // How the database tests are chosen, started and given their tools.
    'server/vitest.config.db.js', 'server/test/dbRunExclusivity.js', 'server/test/dbPhaseDiagnostics.js', 'scripts/lib/dbTestFiles.js',
    'scripts/setup-db.js', 'scripts/db.sh', 'scripts/lib/dbPgvector.sh', 'scripts/ci-install-db-tools.sh', '.github/actions/db-tools/action.yml',
  ])('runs with its live restore for %s, on the pull request and on main', (path) => {
    // A renamed file would silently stop matching its rule.
    expect(existsSync(join(REPO_ROOT, path))).toBe(true);
    for (const plan of plans(path)) expect(plan).toMatchObject({ db: true, dbLiveRestore: true, native: false });
  });

  it.each(['server/vitest.config.js', 'server/services/auth.js', 'client/src/App.jsx', 'docs/README.md'])('stays off for %s', (path) => {
    for (const plan of plans(path)) expect(plan).toMatchObject({ db: false, dbLiveRestore: false });
  });
});

// Only the quality snapshot, on a first parent that is green, proves that a push changed nothing any test reads (#18457).
describe('generated snapshot push', () => {
  const GREEN = 'a'.repeat(40);
  const push = (gatedChangedFiles, options = {}) => buildCiTestPlan([], {
    ciTier: 'push', gatedBaseSha: GREEN, predecessorGreenSha: GREEN, gatedChangedFiles, ...options,
  });

  it('runs nothing', () => {
    const plan = push(['.quality.json']);
    expect(plan.reason).toBe('generated snapshot push: only .quality.json changed since the green first parent aaaaaaaaa');
    expect(plan).toMatchObject({
      full: false, native: false, server: { mode: 'skip' }, client: { mode: 'skip' }, lint: { mode: 'skip' }, db: false, build: false, smoke: false,
    });
  });

  it.each([
    ['a concurrent code change', ['.quality.json', 'server/services/auth.js']],
    ['the snapshot renamed into another path', ['.quality.json', 'docs/quality.json']],
    ['an empty diff', []],
    ['an unreadable diff', null],
    ['a green run further back', ['.quality.json'], { predecessorGreenSha: undefined }],
    ['another green first parent', ['.quality.json'], { predecessorGreenSha: 'b'.repeat(40) }],
    ['no green run', ['.quality.json'], { gatedBaseSha: undefined, predecessorGreenSha: undefined }],
  ])('runs every test for %s', (_, diff, options) => {
    expect(push(diff, options)).toMatchObject({ full: true, reason: 'full CI requested', server: { mode: 'full' }, client: { mode: 'full' } });
  });
});

describe('the real repository', () => {
  const { trackedFiles } = collectPlanInputs({ ciTier: 'full', cwd: REPO_ROOT });

  it('gives the nightly run every registered browser and Windows suite', () => {
    const plan = buildCiTestPlan([], { ciTier: 'full', trackedFiles });
    expect(plan).toMatchObject({ full: true, native: true, db: true, dbLiveRestore: true });
    expect(plan.browserFiles).toEqual([...BROWSER_SUITES].sort());
    expect(plan.windowsFiles).toEqual([...WINDOWS_CONTRACT_TESTS].sort());
  });

  it('has a file for every fixture owner and for the schema test rule', () => {
    for (const re of [...FIXTURE_OWNERS.map((owner) => owner.re), DB_SCHEMA_TEST_RE]) {
      expect(trackedFiles.some((path) => re.test(path)), String(re)).toBe(true);
    }
  });

  it.each([
    ['requirements-mkserve-mlx.lock.txt', 'server/services/mkserveRuntimeInstall.test.js'],
    ['requirements-demucs.lock.txt', 'server/services/stemSeparation/demucsRuntime.test.js'],
    ['requirements-avatarforcing-mps.lock.txt', 'server/services/voice/avatarInstall.test.js'],
    ['requirements-sophon-mlx.lock.txt', 'server/services/voice/realtimeInstall.test.js'],
    ['requirements-auk-mlx.lock.txt', 'server/services/voice/aukRuntime.test.js'],
    ['requirements-reactor.txt', 'server/services/videoGen/reactorRuntime.test.js'],
    // Compares the direct pin with the lock, so either file alone must select it.
    ['requirements-reactor.txt', 'scripts/setup-reactor.test.js'],
    ['requirements-reactor.lock.txt', 'scripts/setup-reactor.test.js'],
    ['requirements-mtplx-mlx.lock.txt', 'server/services/mtplxServerManager.test.js'],
    ['requirements-conversational-gemma-converter.lock.txt', 'server/services/voice/conversationalGemmaSetup.test.js'],
    ['requirements-qwen3-tts-mlx.lock.txt', 'server/services/voice/qwen3TtsInstall.test.js'],
    ['requirements-uv-bootstrap.lock.txt', 'server/lib/privateUv.test.js'],
    ['requirements-flux3-mlx.lock.txt', 'server/services/imageGen/flux3Runtime.test.js'],
    ['requirements-lyric-align.lock.txt', 'server/services/musicVideo/lyrics/lyricForcedAlign.test.js'],
    ...Object.values(LOCK_PROFILES).map(({ lockFile }) => [basename(lockFile), 'server/lib/pythonLockProfiles.test.js']),
  ])('answers a change to %s alone with %s', (lock, test) => {
    const path = `scripts/ml/requirements/${lock}`;
    expect(trackedFiles).toContain(path);
    const plan = buildCiTestPlan([path], { trackedFiles });
    expect(plan.full).toBe(false);
    expect(plan.server.files).toContain(test);
  });

  it.each([
    'server/runtimes/whatsapp/package-lock.json',
    'server/runtimes/vivix-live/package.json',
    'server/runtimes/telegram/sdk.mjs.template',
  ])('routes PR edits to %s to both optional runtime security guards while keeping full: false', (path) => {
    expect(trackedFiles).toContain(path);
    const plan = buildCiTestPlan([path], { trackedFiles });
    expect(plan.full).toBe(false);
    expect(plan.server.mode).toBe('files');
    expect(plan.server.files).toEqual(expect.arrayContaining([
      'scripts/trusted-rebuilds.test.js',
      'server/services/messageBridges/bridgeSdk.test.js',
    ]));
  });

  // They read the shipped catalog by its path; no import of theirs and no rule names it (#25245).
  it('answers a change to the shipped provider catalog with the client suites that read it', async () => {
    const seed = 'data.reference/providers.json';
    const { tests } = await nearestTests(trackedFiles, [seed], undefined, {
      pathContractTests: collectPathContractTests([seed], trackedFiles, { cwd: REPO_ROOT }), database: true,
    });
    const plan = buildCiTestPlan([seed], { trackedFiles, nearestTests: tests });
    expect(plan).toMatchObject({ full: false, build: false });
    expect(plan.client.files).toEqual(expect.arrayContaining([
      'client/src/components/ProviderModelSelector.test.jsx',
      'client/src/lib/providers/providers.presentation.test.js',
      'client/src/lib/providers/providers.test.js',
    ]));
  });

  it('sends a database test of every naming shape to the database job alone', () => {
    const databaseTests = resolveDbTestFiles(trackedFiles);
    expect(databaseTests.length).toBeGreaterThan(50);
    const shapes = {
      scripts: (path) => path.startsWith('scripts/'),
      store: (path) => path.endsWith('/db.test.js'),
      realBrowser: (path) => path.includes('.realBrowser.db.'),
      named: (path) => path.startsWith('server/') && /\.db\.test\.js$/.test(path) && !path.includes('.realBrowser.'),
    };
    for (const [shape, matches] of Object.entries(shapes)) {
      const suite = databaseTests.find(matches);
      expect(suite, shape).toBeDefined();
      const plan = buildCiTestPlan([suite], { trackedFiles });
      expect(plan, suite).toMatchObject({ full: false, db: true, dbFiles: [suite], server: { mode: 'files' } });
      expect(plan.server.files, suite).not.toContain(suite);
    }
  });

  it.each([
    ['prompt hashes that other installs recognize', 'server/test/guards/repo/shippedPromptHashes.test.js', 'server/test/guards/repo.guard.test.js'],
    ['import cycles between services', 'server/test/guards/modules/serviceImportCycles.test.js', 'server/test/guards/modules.guard.test.js'],
  ])('checks %s on every pull request', (_, check, runner) => {
    expect(trackedFiles).toContain(check);
    expect(buildCiTestPlan(['docs/README.md'], { trackedFiles }).server.files).toContain(runner);
  });

  it('lists the gate-tooling suites, each an existing file under an owner path', () => {
    expect(TOOLING_TESTS).toContain('scripts/ci-test-plan.test.js');
    expect(TOOLING_TESTS).toHaveLength(40);
    const pregateSuites = trackedFiles.filter(path => /^scripts\/(?:lib\/)?pregate\w*(?:\.darwin)?\.test\.js$/.test(path));
    expect(TOOLING_TESTS).toEqual(expect.arrayContaining(pregateSuites));
    for (const test of TOOLING_TESTS) {
      expect(existsSync(join(REPO_ROOT, test)), test).toBe(true);
      expect(TOOLING_OWNER_RE.test(test), test).toBe(true);
    }
  });

  it('matches every dependency manifest and Vitest config owner and nothing broader', () => {
    for (const path of ['package.json', 'package-lock.json', 'client/package.json', 'server/package-lock.json', 'server/.npmrc', 'client/vitest.config.js', 'server/vitest.setup.js']) {
      expect(TOOLING_OWNER_RE.test(path), path).toBe(true);
    }
    for (const path of ['server/services/maintenanceRun.js', 'server/lib/vitestHelper.js', 'client/src/vitest.js', 'docs/package.json.md', 'server/test/browserFixture.js']) {
      expect(TOOLING_OWNER_RE.test(path), path).toBe(false);
    }
  });
});

describe('ci.yml', () => {
  const ci = readFileSync(join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8');
  const jobs = readCiJobs();
  const NATIVE_JOBS = ['browser', 'windows-server', 'node-minimum', 'linux-containment', 'docker-containment-live', 'macos-native', 'supercollider-live'];

  it.each([
    ['pr', { event_name: 'pull_request' }, {}],
    ['push', { event_name: 'push' }, {}],
    ['full', { event_name: 'schedule' }, {}],
    ['full', { event_name: 'workflow_dispatch' }, {}],
    // release.yml calls the workflow from a push.
    ['full', { event_name: 'push' }, { full: true }],
  ])('asks for the %s tier on %j with inputs %j', (tier, github, inputs) => {
    const [, expression] = jobs.impact.match(/^ +CI_EVENT_TIER: \$\{\{ (.+) \}\}$/m);
    expect(runInNewContext(expression, { github, inputs })).toBe(tier);
  });

  // #16555: ci.yml reads every decision from the one `plan` output. A read of
  // a key the planner never emits is `null` in Actions, which silently skips
  // the job (or, in a gate's `!…` test, silently passes it) instead of failing.
  it('reads only plan keys that the planner emits, and compares no boolean with a string', () => {
    const output = githubPlanOutput(buildCiTestPlan(['docs/README.md']));
    const reads = [...ci.matchAll(/fromJSON\((?:needs\.impact|steps\.plan)\.outputs\.plan\)\.(\w+)(\s*[!=]=\s*'[^']*')?/g)];
    expect(reads.length).toBeGreaterThan(20);
    for (const [, key, comparison] of reads) {
      expect(Object.keys(output), `ci.yml reads plan.${key}`).toContain(key);
      // After fromJSON a boolean never equals the string 'true' (Actions
      // coerces both to numbers), so a boolean key is tested bare.
      if (typeof output[key] === 'boolean') expect(comparison, `plan.${key} compared as a string`).toBeUndefined();
    }
    // Every other impact output stays a declared, separately emitted value.
    const impactOutputs = [...workflowJobs(ci).impact.matchAll(/^ {6}(\w+): \$\{\{/gm)].map(([, name]) => name);
    expect(impactOutputs).toEqual(['plan', 'server_shards', 'client_shards', 'browser_shards', 'browser_shard_count', 'db_image', 'db_major']);
    for (const [, name] of ci.matchAll(/needs\.impact\.outputs\.(\w+)/g)) expect(impactOutputs, name).toContain(name);
  });

  it('starts the browser, native and container jobs from one decision, and waits for them in the gate', () => {
    const started = Object.keys(jobs).filter((id) => /^ {4}if: fromJSON\(needs\.impact\.outputs\.plan\)\.native$/m.test(jobs[id]));
    expect(started).toEqual(NATIVE_JOBS);
    expect(jobs.gate.match(/needs: \[([^\]]+)\]/)[1].split(', ')).toEqual(expect.arrayContaining(NATIVE_JOBS));
    // These suites skip themselves without the variable or off macOS, and a skipped suite is green.
    expect(jobs['linux-containment']).toContain("PORTOS_REQUIRE_LINUX_CONTAINMENT: '1'");
    expect(jobs['docker-containment-live']).toContain("PORTOS_DOCKER_CONTAINMENT_LIVE: '1'");
    expect(jobs['macos-native']).toContain('runs-on: macos-latest');
  });

  // Vitest takes a path as a filter: it stays green while one path of several still matches a file.
  it('names no test file that does not exist', () => {
    const named = Object.entries(jobs).flatMap(([id, body]) => body.split('\n')
      .filter((line) => /\b(?:vitest run|npm (?:run )?test)/.test(line))
      .flatMap((line) => (line.match(/\S+\.test\.jsx?\b/g) ?? []).map((path) => [id, posix.join(/--prefix client\b/.test(line) ? 'client' : 'server', path)])));
    expect(new Set(named.map(([id]) => id))).toEqual(new Set([...NATIVE_JOBS.filter((id) => id !== 'browser'), 'database']));
    expect(named.filter(([, path]) => !existsSync(join(REPO_ROOT, path)))).toEqual([]);
    // `npm run pregate` runs the macOS suites on a Mac from this list.
    expect(named.filter(([id]) => id === 'macos-native').map(([, path]) => path)).toEqual(MACOS_NATIVE_TESTS);
  });

  // #18633: a scheduled run in the main ref group was the pending run a push
  // dropped, so its enforced budget, native jobs and cache seeding lapsed.
  it('keeps scheduled runs in their own concurrency group and cancels only superseded PR runs', () => {
    expect(ci).toContain(
      "group: ci-${{ github.workflow }}-${{ github.event.pull_request.number || (github.event_name == 'schedule' && 'schedule') || github.ref }}",
    );
    expect(ci).toContain("cancel-in-progress: ${{ github.event_name == 'pull_request' }}");
  });

  it.each([
    ['workflow_lint', '.github/workflows/release.yml', 'client/src/App.test.jsx',
      ['Install pinned actionlint', 'Lint workflows with actionlint', 'Prove actionlint rejects the known-bad fixture']],
    ['shell_lint', 'scripts/db.sh', 'shell/ghostty.sh',
      ['Lint shell scripts with shellcheck', 'Prove shellcheck rejects the known-bad fixture']],
    ['python_lint', 'server/lib/darwinAgentSupervisor.py', 'scripts/fixtures/ruff/undefined-name.py',
      ['Install pinned ruff', 'Lint Python scripts with ruff', 'Prove ruff rejects the known-bad fixture']],
  ])('gates the steps of %s on a change such as %s, not %s', (key, linted, other, steps) => {
    const decision = (path) => githubPlanOutput(buildCiTestPlan([path], { trackedFiles: [path] }))[key];
    expect([linted, other, 'package.json'].map(decision)).toEqual([true, false, true]);
    for (const name of steps) expect(jobs.lint).toContain(`- name: ${name}\n        if: fromJSON(needs.impact.outputs.plan).${key}`);
  });

  it('hands the tier of the run to the test jobs', () => {
    expect(jobs.client).toContain("PORTOS_CI_SKIP_CLIENT_BROWSER: ${{ fromJSON(needs.impact.outputs.plan).skip_client_browser && '1' || '' }}");
    for (const id of ['server', 'client']) {
      expect(jobs[id], id).toContain('PORTOS_TEMP_LEAK_WARN_ONLY:');
      // A selection restores the single merged memo of a complete run.
      expect(jobs[id], id).toContain(`prefer-merged: \${{ fromJSON(needs.impact.outputs.plan).${id}_mode != 'full' }}`);
    }
  });
});

describe('browser shard pre-filter (#24522)', () => {
  const remainingOf = (entries) => new Map(Object.entries(entries).map(([index, count]) => [Number(index), count]));

  it('drops the covered shards, keeps one that the memo did not answer for, and always leaves one for the Full CI Gate', () => {
    expect(selectBrowserShards([1, 2, 3, 4], remainingOf({ 1: 0, 2: 3, 3: 0 }))).toEqual([2, 4]);
    expect(selectBrowserShards([2, 3, 5], remainingOf({ 2: 0, 3: 0, 5: 0 }))).toEqual([2]);
  });

  describe('pruneBrowserShardsFromEnv', () => {
    const plan = { native: true, browser_files: ['server/lib/film/filmLook.browser.test.js'] };
    const scratch = scratchDir('portos-prune-');
    const baseEnv = (extra = {}) => ({
      CI_PLAN: JSON.stringify(plan), CI_BROWSER_SHARDS: '[1,2,3]', CI_BROWSER_SHARD_COUNT: '3',
      PORTOS_BROWSER_TEST_PROFILE: 'full', PORTOS_TEST_MEMO_DIR: scratch, ...extra,
    });
    const run = (env, remaining) => {
      const outputFile = join(scratch, `out-${Math.random().toString(36).slice(2)}`);
      writeFileSync(outputFile, '');
      vi.stubEnv('GITHUB_OUTPUT', outputFile);
      vi.stubEnv('GITHUB_STEP_SUMMARY', '');
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const remainingFor = vi.fn(() => remaining);
      try {
        pruneBrowserShardsFromEnv(env, { repoRoot: scratch, remainingFor });
        return { remainingFor, outputs: readFileSync(outputFile, 'utf8').trim().split('\n').filter(Boolean) };
      } finally {
        log.mockRestore();
        vi.unstubAllEnvs();
      }
    };

    it('writes only the pruned shard list and leaves the shard count and plan alone', () => {
      const { outputs, remainingFor } = run(baseEnv(), remainingOf({ 1: 0, 2: 2, 3: 0 }));
      expect(outputs).toEqual(['browser_shards=[2]']);
      expect(remainingFor).toHaveBeenCalledWith(expect.objectContaining({
        shards: [1, 2, 3], shardCount: 3, browserFiles: plan.browser_files, profile: 'full', memoDir: scratch,
      }));
    });

    it('writes nothing when no shard is covered', () => {
      expect(run(baseEnv(), remainingOf({ 1: 1, 2: 1, 3: 4 })).outputs).toEqual([]);
    });

    it('fails closed: no answer, or not a multi-shard plan, keeps the planned matrix', () => {
      expect(run(baseEnv(), null).outputs).toEqual([]);
      const single = run(baseEnv({ CI_BROWSER_SHARDS: '[1]', CI_BROWSER_SHARD_COUNT: '1' }), remainingOf({ 1: 0 }));
      expect(single.outputs).toEqual([]);
      expect(single.remainingFor).not.toHaveBeenCalled();
      expect(() => run(baseEnv({ CI_PLAN: 'not json' }), null)).toThrow(/CI_PLAN/);
    });

    it('never fails the impact step: the CLI swallows an error and writes no outputs', () => {
      const outputFile = join(scratch, 'cli-out');
      writeFileSync(outputFile, '');
      const result = execFileSync(process.execPath, [join(import.meta.dirname, 'ci-test-plan.js'), '--prune-browser-shards'], {
        env: { PATH: process.env.PATH, CI_PLAN: 'not json', GITHUB_OUTPUT: outputFile }, encoding: 'utf8', stdio: PLANNER_STDIO,
      });
      expect(result).toContain('Browser shard pre-filter skipped');
      expect(readFileSync(outputFile, 'utf8')).toBe('');
    });
  });

  describe('browserShardsRemaining', () => {
    const repoRoot = dirname(import.meta.dirname);
    const FILM_LOOK = 'server/lib/film/filmLook.browser.test.js';
    const GREYBOX = 'server/routes/catalogGreyboxViewer.browser.test.js';
    const VIGNETTE = 'server/services/musicVideo/composition/documentVignette.browser.test.js';
    const [greyboxShard, vignetteShard, filmLookShard] = [GREYBOX, VIGNETTE, FILM_LOOK].map((file) => (
      Array.from({ length: FULL_BROWSER_SHARD_COUNT }, (_, i) => i + 1).find((index) => browserShardSlice([file], { index, count: FULL_BROWSER_SHARD_COUNT }).length > 0)));
    const tools = (versions) => (tool) => versions[tool] ?? null;
    const input = (extra) => ({
      shards: [greyboxShard, filmLookShard], shardCount: FULL_BROWSER_SHARD_COUNT, browserFiles: [FILM_LOOK, GREYBOX], profile: 'full', repoRoot, env: { CI: 'true' },
      toolVersion: tools({ ffmpeg: 'ffmpeg version 9', chrome: 'Chrome 9', osJail: 'none' }), ...extra,
    });
    const memoWith = () => {
      const dir = scratchDir('portos-prune-memo-');
      writeMemoEntry(dir, 'a'.repeat(64), { test: 'unrelated.test.js', workspace: 'server', source: 'ci', commit: null });
      return dir;
    };

    it('answers null without a memo, without entries, or without a verified ffmpeg and Chrome', () => {
      const plan = vi.fn();
      const empty = scratchDir('portos-prune-empty-');
      const memoDir = memoWith();
      expect(browserShardsRemaining(input({ memoDir: null, plan }))).toBeNull();
      expect(browserShardsRemaining(input({ memoDir: empty, plan }))).toBeNull();
      expect(browserShardsRemaining(input({ memoDir, plan, toolVersion: tools({ chrome: 'Chrome 9' }) }))).toBeNull();
      expect(browserShardsRemaining(input({ memoDir, plan, toolVersion: tools({ ffmpeg: 'ffmpeg version 9' }) }))).toBeNull();
      expect(plan).not.toHaveBeenCalled();
    });

    it('answers null when the profile selects no executable case', () => {
      const plan = vi.fn();
      const only = ['server/routes/musicVideoRichAuthoring.browser.test.js'];
      expect(browserShardsRemaining(input({ memoDir: memoWith(), plan, profile: 'smoke', browserFiles: only }))).toBeNull();
      expect(plan).not.toHaveBeenCalled();
    });

    it('plans each shard the way the browser job does, before either workspace is installed', () => {
      const plan = vi.fn(() => ({ run: [GREYBOX] }));
      const memoDir = memoWith();
      const remaining = browserShardsRemaining(input({ memoDir, plan }));
      expect([...remaining]).toEqual([[greyboxShard, 1], [filmLookShard, 0]]);
      expect(plan).toHaveBeenCalledTimes(1);
      const call = plan.mock.calls[0][0];
      expect(call).toMatchObject({
        scope: 'server', mode: 'files', memoDir, requireToolVersions: true,
        planBeforeClientSetup: true, planBeforeServerSetup: true,
      });
      expect(call.shard).toBeUndefined();
      expect([...call.repoFiles].sort()).toEqual([FILM_LOOK, GREYBOX]);
      expect(call.caseFilter).toEqual(['--testNamePattern=^(?!.*\\[local-performance\\]).*$']);
    });

    it('prunes the shard whose suite has a recorded green verdict and keeps the one that does not', () => {
      const memoDir = scratchDir('portos-prune-hit-');
      writeMemoEntry(memoDir, 'b'.repeat(64), { test: 'unrelated.test.js', workspace: 'server', source: 'ci', commit: null });
      // A non-Vite suite on the other shard keeps the real-repo hashing cheap; one facts cache is shared by every call.
      const factsCache = createFactsCache();
      const files = { shards: [vignetteShard, filmLookShard], browserFiles: [FILM_LOOK, VIGNETTE], factsCache };
      const miss = browserShardsRemaining(input({ memoDir, ...files }));
      expect([...miss]).toEqual([[vignetteShard, 1], [filmLookShard, 1]]);

      // Record a verdict under the key the planner computes for the first suite, then ask again.
      const planned = planTestMemo({
        scope: 'server', mode: 'files', repoFiles: [FILM_LOOK], repoRoot, memoDir, env: { CI: 'true' },
        toolVersion: tools({ ffmpeg: 'ffmpeg version 9', chrome: 'Chrome 9', osJail: 'none' }), requireToolVersions: true,
        planBeforeClientSetup: true, planBeforeServerSetup: true, caseFilter: ['--testNamePattern=^(?!.*\\[local-performance\\]).*$'],
        shard: { index: filmLookShard, count: FULL_BROWSER_SHARD_COUNT }, shardSlice: browserShardSlice, factsCache,
      });
      const verdict = planned.verdicts.get(FILM_LOOK).floor;
      expect(verdict.memoizable).toBe(true);
      writeMemoEntry(memoDir, verdict.key, { test: FILM_LOOK, workspace: 'server', source: 'ci', commit: null });
      const hit = browserShardsRemaining(input({ memoDir, ...files }));
      expect([...hit]).toEqual([[vignetteShard, 1], [filmLookShard, 0]]);
    }, 60_000);
  });
});
