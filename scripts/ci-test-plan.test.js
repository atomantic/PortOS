import { afterAll, describe, expect, it, vi } from 'vitest';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
const execFileAsync = promisify(execFile);
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveDbTestFiles } from './lib/dbTestFiles.js';
import { CLIENT_FANOUT_TEST_FILES, emitGitHubPlan, githubPlanOutput, MAX_TARGETED_TEST_FILES, PR_DB_TEST_FILES } from './lib/ciPlanOutput.js';
import { buildCiTestPlan, isGeneratedSnapshotPush } from './ci-test-plan.js';
import { planTestMemo, serverShardSlice } from './lib/testMemoRunner.js';
import {
  DB_SCHEMA_TEST_RE,
  getAlwaysRunTests,
  FIXTURE_OWNERS,
  DOCKER_CONTAINMENT_LIVE_ENTRIES,
  LINUX_CONTAINMENT_TESTS,
  MACOS_NATIVE_TESTS,
  splitByRunner,
  runnerForTest,
  SUPERCOLLIDER_LIVE_ENTRIES,
  TOOLING_OWNER_RE,
  TOOLING_TESTS,
  WINDOWS_CONTRACT_TESTS,
} from './lib/ciPlanRules.js';
import { classifyDependencyChange } from './lib/ciPlanDependencies.js';
import { collectPlanInputs, collectSuperColliderLiveInputs } from './lib/ciPlanInputs.js';
import { LOCK_PROFILES } from '../server/lib/pythonLockProfiles.js';
import { staticImportClosure } from '../server/lib/staticImportGraph.js';
import { readCiJobs } from './lib/ciWorkflowJobs.js';
import { workflowJobs } from './lib/workflowJobs.js';
import { BROWSER_SUITES, browserShardSlice } from './lib/browserSuites.js';
import { browserTestProfileFiles, BROWSER_FIDELITY_ONLY_FILES } from './lib/browserTestProfiles.js';
import { browserShardsRemaining, pruneBrowserShardsFromEnv, selectBrowserShards } from './lib/browserShardPrune.js';
import { writeMemoEntry } from './lib/testMemoStore.js';
import { createFactsCache } from './lib/testMemo/factsCache.js';

// Capture the planner's stderr so a spawn adds nothing to the run's output; a
// failing spawn still reports it on the thrown error.
const PLANNER_STDIO = ['ignore', 'pipe', 'pipe'];

// Every read-only real-tree case shares ONE whole-repository collection (1-2s
// each). It is collected with the union of the sources those cases plan, then
// each case plans its own source alone: the collected maps are keyed per
// source/test/suite, and buildCiTestPlan consults only the entries for the
// files it is handed, so the union is a superset that never widens a plan.
const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));
const MIND_PROMPT_SOURCE = 'server/services/cos/cosToolRegistry.js';
const PROMPT_SURFACE_DIR = 'server/test/fixtures/prompt-surface';
const MIND_PROMPT_SNAPSHOT = `${PROMPT_SURFACE_DIR}/prompts/mind.all-families.txt`;
const REAL_TREE_SOURCES = [
  MIND_PROMPT_SOURCE,
  'server/lib/post/postScoring.js', 'server/lib/editorial/checkInfra/taxonomy.js',
  'server/routes/decks.js', 'server/services/modelPinRecords.js', 'server/services/backup.js',
  'server/services/backup/snapshots.js', 'server/services/backup/restore.js', 'server/services/backup/dbRestore.js',
  'server/services/backup/restoreVerify.js', 'server/services/backup/restoreMigrations.js',
  'client/src/components/catalog/GreyboxViewer.jsx', 'client/src/components/catalog/GreyboxCapture.jsx',
  'client/src/components/catalog/GreyboxPanel.jsx', 'client/src/pages/CatalogIngredient.jsx', 'server/lib/greybox/greyboxCapture.js',
  'client/src/lib/musicVideoFrameCapture.js', 'client/src/components/musicVideo/document/DocumentTemplateCanvas.jsx',
  'client/src/components/musicVideo/FrameStepper.jsx', 'client/src/components/musicVideo/PreviewVideo.jsx',
  'client/src/components/musicVideo/ProductionReviewPanel.jsx',
  'server/lib/eidoverse/eidoversePort.js', 'server/services/eidoverse/eidoverse.js', 'server/services/catalog/catalogSync.js', 'server/services/musicVideo/composition/documentRender.js',
  'server/services/maintenanceRun.js', 'scripts/lib/guardBudget.js', 'scripts/pregate.js', 'server/test/admissionSetup.js',
  'server/lib/testHelper.js',
];
let realTreeInputs;
const realTree = () => (realTreeInputs ??= collectPlanInputs({ baseSha: 'HEAD', changedFiles: REAL_TREE_SOURCES, cwd: REPO_ROOT }));

it('requires every fixture owner and the schema test rule to match a tracked file', () => {
  const { trackedFiles } = realTree();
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
])('selects a test exercising the fixed-path lock reader for a lock-only change to %s', (lock, test) => {
  const plan = buildCiTestPlan([`scripts/ml/requirements/${lock}`], realTree());
  expect(plan).toMatchObject({ full: false });
  expect(plan.server.files).toContain(test);
});

it.each(Object.values(LOCK_PROFILES))('selects the lock-content suite for a lock-only change to the $id profile', ({ lockFile }) => {
  const plan = buildCiTestPlan([`scripts/ml/requirements/${basename(lockFile)}`], realTree());
  expect(plan).toMatchObject({ full: false });
  expect(plan.server.files).toContain('server/lib/pythonLockProfiles.test.js');
});

it('scopes prompt-surface fixture changes to the repo guard without selecting Windows', () => {
  const owner = 'server/test/guards/repo.guard.test.js';
  expect(runnerForTest(owner)).toBe('server');
  for (const fixture of [
    MIND_PROMPT_SNAPSHOT,
    `${PROMPT_SURFACE_DIR}/surfaces.json`,
    `${PROMPT_SURFACE_DIR}/tools/brain.search.json`,
  ]) {
    expect(buildCiTestPlan([fixture], realTree())).toMatchObject({
      full: false,
      windows: false,
      windowsFiles: [],
      server: { files: expect.arrayContaining([owner]) },
    });
  }
});

it('preserves the normal source plan when its prompt snapshot also changes', () => {
  const sourcePlan = buildCiTestPlan([MIND_PROMPT_SOURCE], realTree());
  expect(sourcePlan).toMatchObject({ full: false, server: { sources: [MIND_PROMPT_SOURCE] } });
  const combined = buildCiTestPlan([MIND_PROMPT_SOURCE, MIND_PROMPT_SNAPSHOT], realTree());
  expect(combined).toMatchObject({
    full: false,
    windowsFiles: sourcePlan.windowsFiles,
    server: sourcePlan.server,
    client: sourcePlan.client,
  });
});

it('includes the CTC contract in the related plan for changes to its Python test helper', () => {
  const source = 'server/lib/testHelper.js';
  const { server } = buildCiTestPlan([source], realTree());
  expect(server.mode).toBe('related');
  expect(server.files).toContain('scripts/ml/align_lyrics_ctc.test.js');
});

it('recognizes a release only when a commit changes the root version', () => {
  const root = mkdtempSync(join(tmpdir(), 'portos-ci-release-'));
  const planner = fileURLToPath(new URL('./ci-test-plan.js', import.meta.url));
  const detect = fileURLToPath(new URL('./release-version-change.js', import.meta.url));
  const output = join(root, 'release-output');
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const commit = (version, description) => {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ version, description }));
    git('add', 'package.json');
    git('-c', 'user.name=Example Contributor', '-c', 'user.email=contributor@example.com',
      '-c', 'commit.gpgsign=false', 'commit', '-qm', description);
    return git('rev-parse', 'HEAD');
  };
  const plan = (base) => JSON.parse(execFileSync(process.execPath, [planner], {
    cwd: root, encoding: 'utf8', stdio: PLANNER_STDIO,
    env: { ...process.env, CI_BASE_SHA: base, CI_FORCE_FULL: 'false', GITHUB_OUTPUT: '' },
  }));
  const detectPushVersion = () => {
    writeFileSync(output, '');
    // Pin the push path: on workflow_dispatch the script reports the current version without a diff.
    execFileSync(process.execPath, [detect], {
      cwd: root, env: { ...process.env, GITHUB_EVENT_NAME: 'push', GITHUB_OUTPUT: output },
    });
    return readFileSync(output, 'utf8').trim();
  };
  try {
    git('init', '-q');
    git('config', 'core.hooksPath', join(root, 'empty-hooks'));
    for (const path of WINDOWS_CONTRACT_TESTS) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), '// Windows contract fixture\n');
    }
    git('add', '.');
    const base = commit('1.2.3', 'base');
    const edited = commit('1.2.3', 'ordinary manifest edit');
    expect(plan(base)).toMatchObject({ release_version_changed: false });
    expect(detectPushVersion()).toBe('version=');

    commit('1.2.4', 'release version');
    expect(plan(edited)).toMatchObject({
      release_version_changed: true, full: true, reason: 'release gate: root package.json version changed',
      server_mode: 'full', client_mode: 'full', windows: true, native_gated: false,
      linux_containment: true, node_minimum: true, macos_native: true,
    });
    expect(detectPushVersion()).toBe('version=1.2.4');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('runs the test that states a message a pull request rewords, however far away it is', () => {
  const root = mkdtempSync(join(tmpdir(), 'portos-ci-wording-'));
  const planner = fileURLToPath(new URL('./ci-test-plan.js', import.meta.url));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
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
  try {
    git('init', '-q');
    git('config', 'core.hooksPath', join(root, 'empty-hooks'));
    write('server/services/printer.js', "export const hint = 'The printer is offline. Check its cable.';\n");
    write('server/routes/stating.test.js', 'export const pattern = /printer is offline/i;\n');
    write('server/routes/other.test.js', 'export const pattern = /printer is busy/i;\n');
    const base = commit();
    write('server/services/printer.js', "export const hint = 'Turn the printer on.';\n");
    commit();
    const plan = JSON.parse(execFileSync(process.execPath, [planner], {
      cwd: root, encoding: 'utf8', stdio: PLANNER_STDIO,
      env: { ...process.env, CI_BASE_SHA: base, CI_FORCE_FULL: 'false', CI_EVENT_TIER: 'pr', GITHUB_OUTPUT: '' },
    }));
    expect(plan.server_files).toEqual(['server/routes/stating.test.js']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('preserves Git-quoted source and contract paths through the planner CLI', () => {
  const root = mkdtempSync(join(tmpdir(), 'portos-ci-paths-'));
  const planner = fileURLToPath(new URL('./ci-test-plan.js', import.meta.url));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const source = 'server/lib/example.js';
  const unicodeSource = 'server/lib/café.js';
  const contract = 'server/lib/café.test.js';
  const write = (path, body) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), body);
  };
  const commit = () => {
    git('add', '--all');
    git('-c', 'user.name=Example Contributor', '-c', 'user.email=contributor@example.com',
      '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture');
  };
  const plan = (base) => JSON.parse(execFileSync(process.execPath, [planner], {
    cwd: root,
    encoding: 'utf8', stdio: PLANNER_STDIO,
    env: { ...process.env, CI_BASE_SHA: base, CI_FORCE_FULL: 'false', GITHUB_OUTPUT: '' },
  }));
  try {
    git('init', '-q');
    git('config', 'core.hooksPath', join(root, 'empty-hooks'));
    git('config', 'core.quotePath', 'true');
    write(source, 'export const value = 1;\n');
    write(unicodeSource, 'export const value = 1;\n');
    write(contract, '// Reads example.js as text rather than importing it.\n');
    commit();
    const base = git('rev-parse', 'HEAD');
    write(source, 'export const value = 2;\n');
    commit();
    const sourcePlan = plan(base);
    expect(sourcePlan.full).toBe(false);
    expect(sourcePlan.server_files).toContain(contract);

    write(unicodeSource, 'export const value = 2;\n');
    commit();
    const unicodePlan = plan(base);
    expect(unicodePlan.full).toBe(false);
    expect(unicodePlan.changed_files).toEqual([unicodeSource, source]);
    expect(unicodePlan.server_sources).toContain(unicodeSource);
    expect(unicodePlan.server_files).toContain(contract);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

describe('real shared-source import chains', () => {
  const cwd = REPO_ROOT;
  // Collect this static repository fixture before timed hooks/tests: the
  // synchronous whole-tree walk can exceed their budget on a loaded Windows host.
  const inputs = realTree();
  // Synthetic mutation and recollection regressions below keep their separate
  // per-call snapshots.

  it('schedules the real client precision-copy import chain for a shared scoring change', () => {
    const source = 'server/lib/post/postScoring.js';
    const plan = buildCiTestPlan([source], inputs);

    expect(plan.full).toBe(false);
    expect(plan.server.mode).toBe('related');
    expect(plan.server.sources).toContain(source);
    expect(plan.client.mode).toBe('related');
    expect(plan.client.sources).toContain(source);
    expect(plan.build).toBe(true);
    // The test names its client helper, not postScoring: only import-graph
    // selection can reach this regression through the intermediate module.
    expect(inputs.pathContractTests[source]).not.toContain('client/src/lib/estimationTolerance.test.js');
    expect(staticImportClosure(join(cwd, 'client/src/lib/estimationTolerance.test.js')).files)
      .toContain(join(cwd, source));
  });

  it('schedules the real taxonomy-to-validation consumer chain for a nested editorial leaf', () => {
    const source = 'server/lib/editorial/checkInfra/taxonomy.js';
    const plan = buildCiTestPlan([source], inputs);

    expect(plan.full).toBe(false);
    expect(plan.server.mode).toBe('related');
    expect(plan.server.sources).toEqual([source]);
    // Explicit guards stay additive to the traversal.
    expect(plan.server.files).toEqual(expect.arrayContaining(getAlwaysRunTests().filter((path) => path.startsWith('server/'))));
    // domainSchemas.test.js reaches the leaf only through pipelineValidation; it names
    // neither the leaf nor the editorial feature, so only traversal selects it.
    expect(plan.server.files).not.toContain('server/lib/domainSchemas.test.js');
    expect(staticImportClosure(join(cwd, 'server/lib/domainSchemas.test.js')).files)
      .toContain(join(cwd, source));
  });
});

describe('provider seed consumers in client tests (#25245)', () => {
  // Both provider suites import the shipped catalog directly; the planner must reach
  // each one by path reference, or a catalog change ships red to main.
  const seed = 'data.reference/providers.json';
  const suites = [
    'client/src/components/ProviderModelSelector.test.jsx',
    'client/src/lib/providers/providers.test.js',
    'client/src/lib/providers/providers.presentation.test.js',
  ];
  // The seed is the diff itself, so collect its path references for that diff.
  const inputs = collectPlanInputs({ baseSha: 'HEAD', changedFiles: [seed], cwd: REPO_ROOT });

  it('selects every client suite that reads the seed, and no browser, build or Windows work', () => {
    const plan = buildCiTestPlan([seed], inputs);

    expect(plan.full).toBe(false);
    expect(plan.client.files).toEqual(expect.arrayContaining(suites));
    expect(plan.build).toBe(false);
    expect(plan.browserFiles).toEqual([]);
    expect(plan.windows).toBe(false);
  });

  it('keeps each suite reachable through the seed path, not a helper file', () => {
    expect(inputs.pathContractTests[seed]).toEqual(expect.arrayContaining(suites));
  });
});

// The gate-tooling suites spawn git or carry `test-memo: never`, so none can earn a
// narrowing record and `related` selection used to fail closed into every plan (#16798).
describe('gate-tooling tests in a related plan', () => {
  const inputs = realTree();
  const relatedPlan = (path) => {
    const plan = buildCiTestPlan([path], inputs);
    expect(plan.full, path).toBe(false);
    expect(plan.server.mode, path).toBe('related');
    return plan;
  };

  it('lists the gate-tooling suites, each an existing file under an owner path', () => {
    expect(TOOLING_TESTS).toContain('scripts/ci-test-plan.test.js');
    expect(TOOLING_TESTS).toHaveLength(40);
    const pregateSuites = inputs.trackedFiles.filter(path => /^scripts\/(?:lib\/)?pregate\w*(?:\.darwin)?\.test\.js$/.test(path));
    expect(TOOLING_TESTS).toEqual(expect.arrayContaining(pregateSuites));
    for (const test of TOOLING_TESTS) {
      expect(existsSync(join(REPO_ROOT, test)), test).toBe(true);
      expect(TOOLING_OWNER_RE.test(test), test).toBe(true);
    }
  });

  it('adds none of them for a diff that touches no tooling', () => {
    const plan = relatedPlan('server/services/maintenanceRun.js');
    expect(plan.server.files.filter((path) => TOOLING_TESTS.includes(path))).toEqual([]);
  });

  it.each(['scripts/lib/guardBudget.js', 'scripts/pregate.js', 'server/test/admissionSetup.js'])(
    'selects every gate-tooling suite for a diff of %s, an owner path', (path) => {
      const plan = relatedPlan(path);
      expect(plan.server.files).toEqual(expect.arrayContaining(TOOLING_TESTS));
    });

  it.each([
    ['server/vitest.config.js', 'a Vitest config'],
    ['.github/workflows/ci.yml', 'a workflow'],
    ['server/package.json', 'a dependency manifest'],
  ])('still runs everything for %s (%s), which forces a full plan', (path) => {
    expect(buildCiTestPlan([path], inputs)).toMatchObject({ full: true, server: { mode: 'full' } });
  });

  it('matches every dependency manifest and Vitest config owner and nothing broader', () => {
    for (const path of ['package.json', 'package-lock.json', 'client/package.json', 'server/package-lock.json', 'server/.npmrc', 'client/vitest.config.js', 'server/vitest.setup.js']) {
      expect(TOOLING_OWNER_RE.test(path), path).toBe(true);
    }
    for (const path of ['server/services/maintenanceRun.js', 'server/lib/vitestHelper.js', 'client/src/vitest.js', 'docs/package.json.md', 'server/test/browserFixture.js']) {
      expect(TOOLING_OWNER_RE.test(path), path).toBe(false);
    }
  });

  it('keeps both the integration and split planner suites out of memo-resolved selection for an unrelated diff', async () => {
    const { planTestMemo } = await import('./lib/testMemoRunner.js');
    const { toWorkspacePath } = await import('./lib/workspaceTests.js');
    const plannerTests = [
      'scripts/ci-test-plan.test.js',
      'scripts/lib/ciPlanDependencies.test.js',
      'scripts/lib/ciPlanInputs.test.js',
      'scripts/lib/ciPlanOutput.test.js',
      'scripts/lib/ciPlanRules.test.js',
    ];
    expect(inputs.trackedFiles).toEqual(expect.arrayContaining(plannerTests));

    const { server } = relatedPlan('server/services/maintenanceRun.js');
    const { selected } = planTestMemo({
      scope: 'server', mode: server.mode, repoSources: server.sources,
      memoDir: null, repoRoot: REPO_ROOT, env: process.env, platform: process.platform, arch: process.arch, nodeVersion: process.version,
      // The runner adds explicit selectors to its inventory. Project both lists
      // to the real planner suites so unrelated tooling and guard closures stay out.
      repoFiles: server.files.filter((test) => plannerTests.includes(test)),
      listTests: () => plannerTests.map((test) => toWorkspacePath('server', test)),
    });
    expect(selected).toEqual([]);
  }, 120_000);
});

it('selects source-tree inventories for client listener and mounted route changes', () => {
  const listener = 'client/src/components/cos/dashboard/MindPanel.jsx';
  const route = 'server/routes/apiDocs.js';
  const socketInventory = 'server/lib/socketEventInventory.test.js';
  const modulesGuard = 'server/test/guards/modules.guard.test.js';
  const trackedFiles = [listener, route, socketInventory, modulesGuard];

  const clientPlan = buildCiTestPlan([listener], { trackedFiles });
  expect(clientPlan.server.mode).toBe('files');
  expect(clientPlan.server.files).toContain(socketInventory);

  const routePlan = buildCiTestPlan([route], { trackedFiles });
  expect(routePlan.server.mode).toBe('related');
  // The modules runner discovers hostControlCoverage alongside its other checks.
  expect(routePlan.server.files).toEqual(expect.arrayContaining([socketInventory, modulesGuard]));
});

it('carries transitive browser re-exports through the planner CLI and fails closed on unresolved edges', () => {
  const root = mkdtempSync(join(tmpdir(), 'portos-ci-browser-deps-'));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const write = (path, source) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), source);
  };
  const leaf = 'server/lib/shared/leaf.js';
  const clientSource = 'client/src/lib/consumer.js';
  const clientTest = 'client/src/lib/consumer.test.js';
  const serverOnly = 'server/lib/privateOnly.js';
  const plan = (changedFiles) => {
    const inputs = collectPlanInputs({ baseSha: 'HEAD', forceFull: false, changedFiles, cwd: root });
    return githubPlanOutput(buildCiTestPlan(inputs.changedFiles, inputs));
  };
  try {
    git('init', '-q');
    WINDOWS_CONTRACT_TESTS.forEach(path => write(path, '// native inventory fixture\n'));
    write(leaf, 'export const value = 1;\n');
    write('server/lib/shared/leaf.ts', 'export const value = 3;\n');
    write('server/lib/bridge.js', "export { value } from './shared/leaf';\n");
    write(clientSource, "export { value } from '../../../server/lib/bridge.js';\n");
    write(clientTest, "import { value } from './consumer.js';\n");
    write(serverOnly, 'export const privateValue = 2;\n');
    write('client/vite.config.js', 'export default {};\n');
    git('add', '--all');

    const shared = plan([leaf]);
    expect(shared).toMatchObject({ full: false, build: true,
      client_mode: 'related', client_sources: [leaf] });
    expect(shared.server_mode).not.toBe('skip');
    expect(plan(['server/lib/shared/leaf.ts'])).toMatchObject({ build: true,
      client_mode: 'related', client_sources: ['server/lib/shared/leaf.ts'] });

    const mixed = plan([leaf, clientSource, clientTest]);
    expect(mixed).toMatchObject({ client_mode: 'related', client_sources: [clientSource, leaf],
      client_files: [clientTest] });
    expect(mixed.build).toBe(true);
    expect(plan([serverOnly])).toMatchObject({ full: false, build: false, client_mode: 'skip' });
    expect(plan([leaf, 'client/vite.config.js'])).toMatchObject({ full: true, build: true, client_mode: 'full' });

    write('server/lib/bridge.js', "export { value } from './missing.js';\n");
    expect(plan([leaf])).toMatchObject({ full: true, build: true, client_mode: 'full',
      reason: 'client dependency discovery unresolved' });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('projects test-only shared re-exports and retains unresolved consumers without selecting a build', () => {
  const root = mkdtempSync(join(tmpdir(), 'portos-ci-client-test-deps-'));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const write = (path, source) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), source);
  };
  const leaf = 'scripts/lib/cleanupLeaf.js';
  const unused = 'scripts/lib/unconsumed.js';
  const consumer = 'client/src/test/lifecycle.test.js';
  const unrelated = 'client/src/test/unrelated.test.js';
  const plan = (source) => {
    const inputs = collectPlanInputs({ baseSha: 'HEAD', forceFull: false, changedFiles: [source], cwd: root });
    return githubPlanOutput(buildCiTestPlan(inputs.changedFiles, inputs));
  };
  try {
    git('init', '-q');
    write(leaf, 'export const value = 1;\n');
    write(unused, 'export const unused = 1;\n');
    write('scripts/lib/cleanupBridge.js', "export { value } from './cleanupLeaf.js';\n");
    write('client/src/test/fixture.js', "export { value } from '../../../scripts/lib/cleanupBridge.js';\nimport './generic';\n");
    write('client/src/test/generic.ts', 'const identity = <T,>(value: T) => value; const asserted = <Thing>value;\n');
    write(consumer, "const fixture = await import('./fixture.js');\n");
    write(unrelated, [
      '// import (#2895)',
      'const fixture = `import value from "./ProbeGood"; import(unknown)`;',
      'export const unrelated = 1;',
    ].join('\n'));
    git('add', '--all');

    expect(plan(leaf)).toMatchObject({
      full: false,
      build: false,
      client_mode: 'files',
      client_files: [consumer],
      suite_reasons: {
        client: 'client test and contract coverage selected',
        build: 'skipped: no client-impacting source changed',
      },
    });
    expect(plan(unused)).toMatchObject({ full: false, build: false, client_mode: 'skip' });

    write('client/src/test/fixture.js', "export { value } from './missing.js';\n");
    expect(plan(leaf)).toMatchObject({ full: false, build: false,
      client_mode: 'files', client_files: [consumer] });

    write(consumer, "const fixture = await import(globalThis.fixturePath);\n");
    expect(plan(leaf)).toMatchObject({ full: false, build: false,
      client_mode: 'files', client_files: [consumer] });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('resolves the bounded dynamic imports so an unrelated edit does not poison DB or browser dependencies', () => {
  const inputs = realTree();
  expect(inputs.dbLiveRestoreInputs).not.toBeNull();
  expect(Object.entries(inputs.browserDependencies).filter(([, deps]) => deps === null)).toEqual([]);
});

it('requests DB verification for every shape of suite in the real canonical inventory without widening the matrix', () => {
  const inputs = realTree();
  const dbTests = resolveDbTestFiles(inputs.trackedFiles);
  expect(dbTests.length).toBeGreaterThan(50);
  // Routing keys on the same resolver that built this list, so one real suite
  // per inventory shape proves the rule; planning all 50+ only repeated it.
  const shapes = {
    scripts: (path) => path.startsWith('scripts/'),
    store: (path) => path.endsWith('/db.test.js'),
    realBrowser: (path) => path.includes('.realBrowser.db.'),
    named: (path) => path.startsWith('server/') && /\.db\.test\.js$/.test(path) && !path.includes('.realBrowser.'),
  };
  const representatives = Object.entries(shapes).map(([shape, matches]) => {
    const suite = dbTests.find(matches);
    expect(suite, shape).toBeDefined();
    return suite;
  });
  for (const suite of representatives) {
    const plan = buildCiTestPlan([suite], inputs);
    expect(plan, suite).toMatchObject({ full: false, db: true, server: { mode: 'files' } });
    expect(plan.server.files, suite).not.toContain(suite);
  }
});

it('keeps PostgreSQL tests out of ordinary server runner selection and routes them to the DB stage (#13455)', () => {
  const dbSuite = 'server/services/github/githubNotifications.db.test.js';
  const plan = buildCiTestPlan([dbSuite], { trackedFiles: [dbSuite] });
  expect(plan.server.files).not.toContain(dbSuite);
  expect(plan.server.mode).toBe('skip');
  expect(plan.db).toBe(true);
});

it('runs the whole-tree import-cycle guard on a PR that touches one server/services file (#14327)', () => {
  const plan = buildCiTestPlan(['server/services/auth.js'], realTree());
  // The cycle check is a module the structural guard runner loads (#16996).
  expect(existsSync(join(REPO_ROOT, 'server/test/guards/modules/serviceImportCycles.test.js'))).toBe(true);
  expect(plan.server.files).toContain('server/test/guards/modules.guard.test.js');
});

it('requests DB verification for the real deck, model pin and backup source contracts', () => {
  // backup.db.test.js imports the snapshot, file-restore and database-restore
  // modules, so a change to any of them must still reach it.
  const sources = ['server/routes/decks.js', 'server/services/modelPinRecords.js', 'server/services/backup.js',
    'server/services/backup/snapshots.js', 'server/services/backup/restore.js', 'server/services/backup/dbRestore.js',
    'server/services/backup/restoreVerify.js', 'server/services/backup/restoreMigrations.js'];
  const inputs = realTree();
  for (const source of sources) {
    expect(buildCiTestPlan([source], inputs), source).toMatchObject({ full: false, db: true });
  }
});

it('keeps document generation and provider inputs out of the render-only browser closure', () => {
  const { browserDependencies } = realTree();
  const renderSuites = [
    'server/services/musicVideo/composition/documentRender.browser.test.js',
    'server/services/musicVideo/composition/documentRenderAudioTimeline.browser.test.js',
    'server/services/musicVideo/composition/documentRenderEffects.browser.test.js',
  ];
  const generation = browserDependencies['server/services/musicVideo/composition/documentRenderGeneration.browser.test.js'];
  const generationInputs = [
    'server/services/musicVideo/composition/documentGeneration.js',
    'server/lib/aiToolkit/internal/providerCatalogService.js',
    'server/lib/systemCapabilities.js',
  ];
  for (const suite of renderSuites) {
    const render = browserDependencies[suite];
    expect(render).toContain('server/services/musicVideo/composition/documentRender.js');
    for (const input of generationInputs) expect(render).not.toContain(input);
  }
  expect(generation).toEqual(expect.arrayContaining(generationInputs));
});

describe('late-bound hubs keep unrelated suites out of browser and DB plans (#17896)', () => {
  const planFor = (source) => buildCiTestPlan([source], realTree());

  it('plans no DB job or browser suite for the Eidoverse installer', () => {
    expect(planFor('server/services/eidoverse/eidoverse.js')).toMatchObject({ full: false, db: false, browserFiles: [] });
  });

  it('keeps DB and browser jobs isolated from the late-bound managed visitor credential restore port', () => {
    expect(planFor('server/lib/eidoverse/eidoversePort.js')).toMatchObject({
      full: false, db: false, dbLiveRestore: false, browserFiles: [],
    });
  });

  it('plans the DB job but no media or vault browser suite for the catalog sync service', () => {
    const plan = planFor('server/services/catalog/catalogSync.js');
    expect(plan).toMatchObject({ full: false, db: true });
    expect(plan.browserFiles.filter((suite) => !/catalog/i.test(suite))).toEqual([]);
  });

  it('still selects real direct and transitive dependents', () => {
    const inputs = realTree();
    const render = 'server/services/musicVideo/composition/documentRender.js';
    expect(planFor(render).browserFiles).toEqual(expect.arrayContaining([
      'server/services/musicVideo/composition/documentRender.browser.test.js',
      'server/services/musicVideo/composition/documentRenderAudioTimeline.browser.test.js',
      'server/services/musicVideo/composition/documentRenderEffects.browser.test.js',
      'server/services/musicVideo/composition/documentVignette.browser.test.js',
    ]));
    // Reached only through a lazy import, several modules below the suite.
    expect(inputs.browserDependencies['server/services/musicVideo/composition/documentVignette.browser.test.js']).toContain('server/services/htmlComposition/index.js');
  });
});

it('plans the DB job for what the live restore test can load, never for what another database test imports (#26153)', () => {
  const root = mkdtempSync(join(tmpdir(), 'portos-ci-db-deps-'));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const write = (path, source) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), source);
  };
  const leaf = 'server/services/example/leaf.js';
  const contract = 'server/routes/decks.db.test.js';
  const liveRestore = 'server/services/backupDatabaseDump.restore.live.test.js';
  const plan = (changedFiles) => {
    const inputs = collectPlanInputs({ baseSha: 'HEAD', forceFull: false, changedFiles, cwd: root });
    return githubPlanOutput(buildCiTestPlan(inputs.changedFiles, inputs));
  };
  try {
    git('init', '-q');
    write(leaf, 'export const value = 1;\n');
    write('server/services/bridge.js', [
      '// import (#1945)',
      'const fixture = `import value from "./ProbeGood"; import(unknown)`;',
      "export const load = () => import('./example/leaf.js');",
    ].join('\n'));
    write(contract, "import '../services/bridge.js';\n");
    write(liveRestore, "import './bridge.js';\n");
    write('server/services/unrelated.js', 'export const value = 2;\n');
    git('add', '--all');

    // Nothing names leaf.js or shares its feature; only the live restore
    // test's deferred import can request the DB job.
    const related = plan([leaf]);
    expect(related).toMatchObject({ full: false, db: true, db_live_restore: true, server_mode: 'related' });
    expect(related.server_files).not.toContain(contract);
    write(liveRestore, '// No shared dependencies.\n');
    expect(plan([leaf])).toMatchObject({ full: false, db: false, db_live_restore: false, server_mode: 'related' });
    expect(plan([contract])).toMatchObject({ full: false, db: true, db_live_restore: false });
    expect(plan(['server/services/unrelated.js'])).toMatchObject({ full: false, db: false });
    expect(plan(['docs/README.md'])).toMatchObject({ full: false, db: false });

    const restoreOnly = 'server/services/restoreInput.js';
    write(restoreOnly, 'export const value = 3;\n');
    write(liveRestore, "import './restoreInput.js';\n");
    expect(plan([restoreOnly])).toMatchObject({ full: false, db: true, db_live_restore: true });
    write(liveRestore, "import './missing.js';\n");
    expect(plan([restoreOnly])).toMatchObject({ full: false, db: true, db_live_restore: true });
    write(liveRestore, '// No shared dependencies.\n');

    // Basename and feature selectors must trigger DB coverage too.
    write('server/services/bridge.js', 'export const value = 2;\n');
    write(contract, '// Reads leaf.js as text.\n');
    expect(plan([leaf])).toMatchObject({ full: false, db: true });
    write(contract, '// A deck contract.\n');
    write('server/services/decks/leaf.js', 'export const value = 1;\n');
    git('add', '--all');
    expect(plan(['server/services/decks/leaf.js'])).toMatchObject({ full: false, db: true });

    for (const importExpression of ["'./missing.js'", 'modulePath']) {
      write('server/services/bridge.js', `export const load = () => import(${importExpression});\n`);
      write(contract, "import '../services/bridge.js';\n");
      write(liveRestore, '// No shared dependencies.\n');
      expect(plan([leaf])).toMatchObject({ full: false, db: false });
      write(liveRestore, "import './bridge.js';\n");
      expect(plan([leaf])).toMatchObject({ full: false, db: true, db_live_restore: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('projects transitive browser consumers through the planner CLI without replacing related selection (#10838)', () => {
  const root = mkdtempSync(join(tmpdir(), 'portos-ci-related-browser-'));
  const planner = fileURLToPath(new URL('./ci-test-plan.js', import.meta.url));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const write = (path, source) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), source);
  };
  const leaf = 'server/services/example/leaf.js';
  const unrelated = 'server/services/unrelated.js';
  const [staticSuite, deferredSuite, independentSuite] = BROWSER_SUITES;
  const plan = (changedFiles, forceFull = false) => JSON.parse(execFileSync(process.execPath, [planner], {
    cwd: root,
    encoding: 'utf8', stdio: PLANNER_STDIO,
    env: { ...process.env, CI_BASE_SHA: 'HEAD', CI_FORCE_FULL: String(forceFull),
      CI_CHANGED_FILES: JSON.stringify(changedFiles), GITHUB_OUTPUT: '', GITHUB_STEP_SUMMARY: '' },
  }));
  const browsers = (result) => result.browser_files;
  try {
    git('init', '-q');
    WINDOWS_CONTRACT_TESTS.forEach(path => write(path, '// native inventory fixture\n'));
    write(leaf, 'export const value = 1;\n');
    write(unrelated, 'export const value = 2;\n');
    write('server/services/bridge.js', "export { value } from './example/leaf';\n");
    // Resolve the bridge from each suite's own directory: the registry decides how deep a suite sits.
    const bridgeFrom = (suite) => posix.relative(posix.dirname(suite), 'server/services/bridge.js');
    write(staticSuite, `import '${bridgeFrom(staticSuite)}';\n`);
    write(deferredSuite, `export const load = () => import('${bridgeFrom(deferredSuite)}');\n`);
    write(independentSuite, [
      '// import (#2120)',
      'const fixture = `export * from "./ProbeBarrel"; import(unknown)`;',
      'export const value = 3;',
    ].join('\n'));
    git('add', '--all');

    // Neither browser suite shares leaf's feature or names its basename. Only
    // transitive import discovery can report the real related-test consumers.
    const related = plan([leaf]);
    expect(related).toMatchObject({ full: false, server_mode: 'related', server_sources: [leaf] });
    expect(related.server_files).not.toContain(staticSuite);
    expect(related.server_files).not.toContain(deferredSuite);
    expect(browsers(related)).toEqual([staticSuite, deferredSuite]);
    expect(related.browser_shards).toEqual([1, 2]);
    expect(related.browser_shard_count).toBe(2);
    expect(related.suite_reasons.browser).toBe('2 cross-workspace browser suite(s) selected');
    expect(browsers(plan([leaf, staticSuite]))).toEqual([staticSuite, deferredSuite]);
    expect(browsers(plan([unrelated]))).toEqual([]);
    expect(browsers(plan(['docs/README.md']))).toEqual([]);
    expect(plan([staticSuite])).toMatchObject({ browser: true, browser_files: [staticSuite], browser_shards: [1], browser_shard_count: 1 });
    expect(browsers(plan([], true))).toEqual([staticSuite, deferredSuite, independentSuite]);

    // Inconclusive discovery widens only the affected registered suite while
    // the ordinary server run keeps its existing related sources/selectors.
    for (const expression of ["'../services/missing.js'", 'modulePath']) {
      write(independentSuite, `export const load = () => import(${expression});\n`);
      const conservative = plan([unrelated]);
      expect(conservative).toMatchObject({ full: false, server_mode: 'related', server_sources: [unrelated] });
      expect(browsers(conservative)).toEqual([independentSuite]);
      expect(browsers(plan([leaf]))).toEqual([staticSuite, deferredSuite, independentSuite]);
      // No behavioral source traversal on test-only edits or documentation.
      expect(browsers(plan([staticSuite]))).toEqual([staticSuite]);
      expect(browsers(plan(['docs/README.md']))).toEqual([]);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

describe('cross-workspace browser suites (#10312)', () => {

  it('selects greybox pixel parity when the bundled viewer or capture contract changes', () => {
    const suite = 'server/services/greyboxRender.browser.test.js';
    const inputs = realTree();
    const trackedFiles = inputs.trackedFiles.filter((path) => !/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(path) || BROWSER_SUITES.includes(path));
    for (const source of ['client/src/components/catalog/GreyboxViewer.jsx', 'client/src/components/catalog/GreyboxCapture.jsx', 'server/lib/greybox/greyboxCapture.js']) {
      expect(buildCiTestPlan([source], { ...inputs, trackedFiles }).browserFiles, source).toContain(suite);
    }
  });

  it('selects animatic pixel coverage when only the compositor or Save frame control changes', () => {
    const suites = [
      'server/services/musicVideo/animaticCapture.browser.test.js',
      'server/services/musicVideo/animaticCaptureOverlays.browser.test.js',
    ];
    const inputs = realTree();
    const trackedFiles = inputs.trackedFiles.filter((path) => !/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(path) || BROWSER_SUITES.includes(path));
    for (const source of ['client/src/lib/musicVideoFrameCapture.js', 'client/src/components/musicVideo/FrameStepper.jsx', 'client/src/components/musicVideo/PreviewVideo.jsx']) {
      const plan = buildCiTestPlan([source], { ...inputs, trackedFiles });
      expect(plan.full, source).toBe(false);
      expect(plan.browserFiles, source).toEqual(expect.arrayContaining(suites));
    }
  });

  it('keeps unrelated catalog edits out of composition and music-video browser suites (#18337)', () => {
    const suites = [
      'server/services/htmlComposition/index.test.js',
      'server/services/musicVideo/animaticCapture.browser.test.js',
      'server/services/musicVideo/animaticCaptureOverlays.browser.test.js',
      'server/services/musicVideo/composition/documentTemplateParity.browser.test.js',
      'server/services/musicVideo/composition/documentFilmLook.browser.test.js',
      'server/services/musicVideo/lyrics/lyricPlaythrough.browser.test.js',
    ];
    const catalogFiles = [
      'server/lib/localLlmCatalog.js', 'server/lib/aiToolkit/internal/providerCatalogService.js',
      'server/lib/localModelHeuristics.js', 'server/lib/systemCapabilities.js',
    ];
    const inputs = realTree();
    const trackedFiles = inputs.trackedFiles.filter((path) =>
      !/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(path) || BROWSER_SUITES.includes(path));
    const plan = buildCiTestPlan(catalogFiles, { ...inputs, trackedFiles });
    expect(plan.full).toBe(false);
    for (const suite of suites) {
      for (const file of catalogFiles) {
        expect(inputs.browserDependencies[suite], `${suite} reaches ${file}`).not.toContain(file);
      }
      expect(plan.browserFiles).not.toContain(suite);
    }
    // Code-animation export reaches systemCapabilities.js through the media
    // queue's model registry, which checks hardware compatibility.
    const openCodeConfig = 'server/lib/opencodeConfig.js';
    for (const suite of [...suites, 'server/services/codeAnimation/export.realBrowser.test.js']) {
      expect(inputs.browserDependencies[suite], `${suite} reaches ${openCodeConfig}`).not.toContain(openCodeConfig);
    }
  });

  it('selects only the music-video browser suites that mount ProductionReviewPanel when it changes', () => {
    const source = 'client/src/components/musicVideo/ProductionReviewPanel.jsx';
    const inputs = realTree();
    // Keep the real source/import walk, with a bounded test corpus. Unrelated
    // feature-test growth must not route this scoped-browser contract through
    // the safety-cap fallback (the full-plan contract is checked separately).
    const trackedFiles = inputs.trackedFiles.filter((path) =>
      !/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(path) || BROWSER_SUITES.includes(path));
    const plan = buildCiTestPlan([source], { ...inputs, trackedFiles });

    // Only the three route suites mount ProductionReviewPanel.jsx (via pathContractTests);
    // server-only musicVideo render/publish/title-card suites do not mount it (#17895).
    const mountedSuites = [
      'server/routes/musicVideoProductionReview.browser.test.js',
      'server/routes/musicVideoRichAuthoring.browser.test.js',
      'server/routes/musicVideoSongRevision.browser.test.js',
    ];
    expect(plan.full).toBe(false);
    expect(plan.browserFiles).toEqual(mountedSuites);
    expect(plan.browserFiles).not.toContain('server/routes/catalogGreyboxViewer.browser.test.js');
    expect(plan.browserFiles).not.toContain('server/services/musicVideo/composition/documentRender.browser.test.js');
    expect(plan.suiteReasons.browser).toMatch(/browser suite/);
  });

  it('selects greybox pixel coverage for its lazy viewer, editor and Environment route', () => {
    const inputs = realTree();
    const trackedFiles = inputs.trackedFiles.filter((path) => !/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(path) || BROWSER_SUITES.includes(path));
    for (const source of ['client/src/components/catalog/GreyboxViewer.jsx', 'client/src/components/catalog/GreyboxPanel.jsx', 'client/src/pages/CatalogIngredient.jsx']) {
      const plan = buildCiTestPlan([source], { ...inputs, trackedFiles });
      expect(plan.full, source).toBe(false);
      expect(plan.browserFiles, source).toContain('server/routes/catalogGreyboxViewer.browser.test.js');
    }
  });

  it('runs every registered browser suite on a full plan, and no unregistered browser test', () => {
    const trackedFiles = [
      ...BROWSER_SUITES,
      'client/src/pages/Shell.browser.test.js',
      'server/routes/browser.test.js',
      'server/services/musicVideo/composition/documentRender.browser.test.js',
    ];
    const plan = buildCiTestPlan(['package.json'], { trackedFiles });

    expect(plan.full).toBe(true);
    // Planning sorts selectors. The registry assigns shard owners by path.
    expect(plan.browserFiles).toEqual([...BROWSER_SUITES].sort());
  });

  it('selects nothing when the diff names no browser suite, and ignores a deleted suite', () => {
    const trackedFiles = [...BROWSER_SUITES, 'server/services/auth.js', 'server/services/auth.test.js'];

    expect(buildCiTestPlan(['server/services/auth.js'], { trackedFiles }).browserFiles).toEqual([]);
    expect(buildCiTestPlan(['README.md'], { trackedFiles }).browserFiles).toEqual([]);
    // A deleted path is not in trackedFiles, so it cannot become a vitest selector.
    expect(buildCiTestPlan(['server/routes/gone.browser.test.js'], { trackedFiles }).browserFiles).toEqual([]);
  });

  it('selects a browser suite that is itself the changed file', () => {
    const plan = buildCiTestPlan([BROWSER_SUITES[0]], { trackedFiles: BROWSER_SUITES });

    expect(plan.browserFiles).toEqual([BROWSER_SUITES[0]]);
  });

  it('omits empty browser shards while preserving browser_shard_count partition identity and full suite coverage', () => {
    // Seven suites that leave shards 3, 4, and 6 empty under smoke (and shard 1 under full).
    const seven = BROWSER_SUITES.slice(0, 7);
    for (const [browserProfile, expectedShards] of [
      ['smoke', [2, 5, 7]],
      ['full', [2, 3, 4, 5, 7]],
    ]) {
      const plan = buildCiTestPlan(seven, { trackedFiles: BROWSER_SUITES, browserProfile });
      expect(plan.browserShardCount, browserProfile).toBe(7);
      expect(plan.shards.browser, browserProfile).toEqual(expectedShards);
      const activeFiles = browserTestProfileFiles(browserProfile, plan.browserFiles);
      const covered = plan.shards.browser.flatMap((index) => {
        const slice = browserShardSlice(activeFiles, { index, count: plan.browserShardCount }, browserProfile);
        expect(slice.length, `${browserProfile} shard ${index}`).toBeGreaterThan(0);
        return slice;
      });
      expect(covered.sort(), browserProfile).toEqual([...activeFiles].sort());
    }

    // Four suites leaving shard 1 empty under the four-shard partition keep count 4.
    const four = BROWSER_SUITES.slice(0, 4);
    const fourPlan = buildCiTestPlan(four, { trackedFiles: BROWSER_SUITES });
    expect(fourPlan.browserShardCount).toBe(4);
    expect(fourPlan.shards.browser).toEqual([2, 3, 4]);
    expect(fourPlan.shards.browser.flatMap((index) => browserShardSlice(fourPlan.browserFiles, { index, count: 4 }, 'smoke')).sort())
      .toEqual([...four].sort());

    // Two suites that share shard 1 in full profile split across shards 1 and 2 in smoke.
    const two = BROWSER_SUITES.slice(0, 2);
    const twoFull = buildCiTestPlan(two, { trackedFiles: BROWSER_SUITES, browserProfile: 'full' });
    expect(twoFull.browserShardCount).toBe(2);
    expect(twoFull.shards.browser).toEqual([1]);
    const twoSmoke = buildCiTestPlan(two, { trackedFiles: BROWSER_SUITES, browserProfile: 'smoke' });
    expect(twoSmoke.browserShardCount).toBe(2);
    expect(twoSmoke.shards.browser).toEqual([1, 2]);

    // A fidelity-only suite alone still keeps [1]/1 so the browser job records deferred-only output.
    const fidelityOnly = BROWSER_FIDELITY_ONLY_FILES[0];
    const deferredPlan = buildCiTestPlan([fidelityOnly], { trackedFiles: BROWSER_SUITES, browserProfile: 'smoke' });
    expect(deferredPlan.browserShardCount).toBe(1);
    expect(deferredPlan.shards.browser).toEqual([1]);

    // When paired with a smoke suite on shard 1, smoke omits shard 2 while full keeps both.
    const paired = [BROWSER_SUITES[0], fidelityOnly];
    const pairedSmoke = buildCiTestPlan(paired, { trackedFiles: BROWSER_SUITES, browserProfile: 'smoke' });
    expect(pairedSmoke.browserShardCount).toBe(2);
    expect(pairedSmoke.shards.browser).toEqual([1]);
    const pairedFull = buildCiTestPlan(paired, { trackedFiles: BROWSER_SUITES, browserProfile: 'full' });
    expect(pairedFull.browserShardCount).toBe(2);
    expect(pairedFull.shards.browser).toEqual([1, 2]);
  });
});

describe('path-gated single-purpose jobs', () => {
  const repo = REPO_ROOT;
  // The gates read only the static input lists, which do not depend on the
  // diff; walking the repository once per case exceeded the 5 s test timeout (#12461).
  const realPlan = (changedFiles) => {
    const { linuxContainmentInputs, supercolliderLiveInputs, dockerContainmentLiveInputs } = realTree();
    return buildCiTestPlan(changedFiles, { linuxContainmentInputs, supercolliderLiveInputs, dockerContainmentLiveInputs });
  };
  const gates = (plan) => ({
    linuxContainment: plan.linuxContainment, supercolliderLive: plan.supercolliderLive,
  });

  it('runs each job only when the real diff reaches its inputs', () => {
    expect(gates(realPlan(['docs/README.md'])))
      .toEqual({ linuxContainment: false, supercolliderLive: false });
    // Shared helper reached through the containment suite's import closure.
    expect(gates(realPlan(['server/lib/spawnCwd.js']))).toMatchObject({ linuxContainment: true });
    expect(gates(realPlan(['server/lib/codeAnimation/containment.js'])))
      .toEqual({ linuxContainment: true, supercolliderLive: false });
    expect(gates(realPlan(['server/package-lock.json']))).toMatchObject({ linuxContainment: true, supercolliderLive: true });
    // The workflow, and the composite action these jobs install through.
    for (const file of ['.github/workflows/ci.yml', '.github/actions/setup-server/action.yml']) {
      expect(gates(realPlan([file])), file).toEqual({ linuxContainment: true, supercolliderLive: true });
      expect(realPlan([file]).dockerContainmentLive, file).toBe(true);
    }
    // What that action reads and runs to build server dependencies.
    for (const file of ['server/.npmrc', 'scripts/trusted-rebuilds.js', 'scripts/trusted-rebuild-stamp.js']) {
      expect(gates(realPlan([file])), file).toEqual({ linuxContainment: true, supercolliderLive: true });
      expect(realPlan([file]).dockerContainmentLive, file).toBe(true);
    }
  });

  it('keeps fileUtils/jsonIo/auth/browser barrels out of containment closures (#18218)', () => {
    const { trackedFiles, linuxContainmentInputs, dockerContainmentLiveInputs } = realTree();
    for (const excluded of ['server/lib/jsonIo.js', 'server/lib/secureAuthStore.js', 'server/lib/fileUtils.js']) {
      expect(linuxContainmentInputs).not.toContain(excluded);
      expect(dockerContainmentLiveInputs).not.toContain(excluded);
    }
    for (const excluded of ['server/services/authGate.js', 'server/services/browserService.js', 'server/services/pm2.js']) {
      expect(linuxContainmentInputs).not.toContain(excluded);
    }
    expect(buildCiTestPlan(['server/lib/jsonIo.js'], {
      trackedFiles, linuxContainmentInputs, dockerContainmentLiveInputs,
    })).toMatchObject({ linuxContainment: false, dockerContainmentLive: false });
    expect(buildCiTestPlan(['server/lib/secureAuthStore.js'], {
      trackedFiles, linuxContainmentInputs, dockerContainmentLiveInputs,
    })).toMatchObject({ linuxContainment: false });
  });

  it('selects the SuperCollider live job for the spawn plumbing its containment cases depend on, not for unrelated files (#12612)', () => {
    // Transitive dependencies of the live suite that the old hand-kept path
    // list never named.
    for (const file of ['server/lib/bufferedSpawn.js', 'server/lib/streamingSpawn.js', 'server/lib/processEnv.js']) {
      expect(realPlan([file]).supercolliderLive, file).toBe(true);
    }
    for (const file of ['docker/supercollider/Dockerfile', 'scripts/setup-supercollider.js']) {
      expect(realPlan([file]).supercolliderLive, file).toBe(true);
    }
    expect(realPlan(['client/src/App.jsx']).supercolliderLive).toBe(false);
    expect(realPlan(['docs/SUPERCOLLIDER.md']).supercolliderLive).toBe(false);
  });

  it('covers a module newly imported by the SuperCollider runtime without editing any list (#12612)', () => {
    const root = mkdtempSync(join(tmpdir(), 'ci-plan-supercollider-'));
    try {
      const write = (path, text) => {
        mkdirSync(dirname(join(root, path)), { recursive: true });
        writeFileSync(join(root, path), text);
      };
      write('server/services/superColliderRender.live.test.js', "import '../lib/superColliderRuntime.js';\n");
      write('server/lib/superColliderRuntime.js', "import './brandNewHelper.js';\n");
      write('server/lib/brandNewHelper.js', 'export const x = 1;\n');
      write('server/lib/unrelated.js', 'export const y = 1;\n');
      // The planner's module graph covers tracked files, as in CI.
      execFileSync('git', ['init', '-q'], { cwd: root });
      execFileSync('git', ['add', '.'], { cwd: root });
      const inputs = collectSuperColliderLiveInputs(root);
      expect(inputs).toContain('server/lib/brandNewHelper.js');
      expect(inputs).not.toContain('server/lib/unrelated.js');
      // Every entry is an input even when absent, so deleting one still runs the job.
      for (const entry of SUPERCOLLIDER_LIVE_ENTRIES) expect(inputs).toContain(entry);
      expect(buildCiTestPlan(['server/lib/brandNewHelper.js'], { supercolliderLiveInputs: inputs }).supercolliderLive).toBe(true);
      expect(buildCiTestPlan(['server/lib/unrelated.js'], { supercolliderLiveInputs: inputs }).supercolliderLive).toBe(false);
      // An entry on disk the tracked graph cannot see has unknown edges: the job runs.
      write('scripts/setup-supercollider.js', "import '../server/lib/brandNewHelper.js';\n");
      expect(collectSuperColliderLiveInputs(root)).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('gates linux-containment on the whole closure of the tests the job runs', () => {
    // A transitive dependency of the route test that its name never mentions:
    // only the import walk can select it.
    const inputs = realTree();
    const closure = staticImportClosure(join(repo, 'server/routes/codeAnimationExecution.test.js')).files;
    expect(closure).toContain(join(repo, 'server/services/codeAnimation/execution.js'));
    for (const file of closure) {
      expect(inputs.linuxContainmentInputs).toContain(file.slice(repo.length).split('\\').join('/'));
    }
  });

  it('runs every gated job when forced full or when an input walk is inconclusive', () => {
    expect(gates(buildCiTestPlan(['docs/README.md'], { forceFull: true })))
      .toEqual({ linuxContainment: true, supercolliderLive: true });
    expect(gates(buildCiTestPlan(['docs/README.md'], {
      linuxContainmentInputs: null, supercolliderLiveInputs: null,
    }))).toEqual({ linuxContainment: true, supercolliderLive: true });
    expect(gates(buildCiTestPlan(['docs/README.md'], {
      linuxContainmentInputs: [], supercolliderLiveInputs: [],
    }))).toEqual({ linuxContainment: false, supercolliderLive: false });
  });

  it('emits both decisions and ci.yml gates the jobs on them', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      emitGitHubPlan(buildCiTestPlan(['docs/README.md'], {
        linuxContainmentInputs: [], supercolliderLiveInputs: [],
      }));
      const outputs = JSON.parse(log.mock.calls.at(-1)[0]);
      expect(outputs).toMatchObject({ linux_containment: false, supercollider_live: false });
    } finally {
      log.mockRestore();
    }

    const jobs = workflowJobs(readFileSync(join(repo, '.github/workflows/ci.yml'), 'utf8'));
    expect(jobs['linux-containment']).toContain('if: fromJSON(needs.impact.outputs.plan).linux_containment\n');
    // The gate walks LINUX_CONTAINMENT_TESTS, so the job must run exactly those.
    const run = jobs['linux-containment'].match(/run: bash scripts\/ci-install-containment-tools\.sh npm test --prefix server -- --run (.*)/)[1];
    expect(run.split(' ').map((path) => posix.normalize(posix.join('server', path)))).toEqual(LINUX_CONTAINMENT_TESTS);
    // A skipped gated job still reports to CI Gate, which treats skipped as passing.
    expect(jobs.gate).toContain('CI_GATE_RESULT_LINUX_CONTAINMENT: ${{ needs.linux-containment.result }}');

    // The native SuperCollider matrix lives in ci.yml, is planner-gated, and a
    // red run fails CI Gate (#12612). No second workflow may run it on a PR.
    expect(jobs['supercollider-live']).toContain('needs: impact');
    expect(jobs['supercollider-live']).toContain('if: fromJSON(needs.impact.outputs.plan).supercollider_live\n');
    expect(jobs['supercollider-live']).toContain('runs-on: ${{ matrix.runner }}');
    expect(jobs.gate).toMatch(/needs: \[[^\]]*\bsupercollider-live\]/);
    expect(jobs.gate).toContain('CI_GATE_RESULT_SUPERCOLLIDER_LIVE: ${{ needs.supercollider-live.result }}');
    expect(existsSync(join(repo, '.github/workflows/supercollider-live.yml'))).toBe(false);

    // The Docker containment live suite (#12844) is planner-gated the same way.
    expect(jobs['docker-containment-live']).toContain('if: fromJSON(needs.impact.outputs.plan).docker_containment_live\n');
    expect(jobs['docker-containment-live']).toContain("PORTOS_DOCKER_CONTAINMENT_LIVE: '1'");
    expect(jobs['docker-containment-live']).toContain(`vitest run --configLoader native ${DOCKER_CONTAINMENT_LIVE_ENTRIES[0].replace('server/', '')}`);
    expect(jobs.gate).toMatch(/needs: \[[^\]]*\bdocker-containment-live\b/);
    expect(jobs.gate).toContain('CI_GATE_RESULT_DOCKER_CONTAINMENT_LIVE: ${{ needs.docker-containment-live.result }}');
  });

  // #18633: a scheduled run in the main ref group was the pending run a push
  // dropped, so its enforced budget, ungated native jobs and cache seeding lapsed.
  it('keeps scheduled runs in their own concurrency group and cancels only superseded PR runs', () => {
    const ci = readFileSync(join(repo, '.github/workflows/ci.yml'), 'utf8');
    expect(ci).toContain(
      "group: ci-${{ github.workflow }}-${{ github.event.pull_request.number || (github.event_name == 'schedule' && 'schedule') || github.ref }}",
    );
    expect(ci).toContain("cancel-in-progress: ${{ github.event_name == 'pull_request' }}");
  });

  // #16555: ci.yml reads every decision from the one `plan` output. A read of
  // a key the planner never emits is `null` in Actions, which silently skips
  // the job (or, in a gate's `!…` test, silently passes it) instead of failing.
  it('emits every plan key ci.yml reads, with JSON types the expressions compare correctly', () => {
    const output = githubPlanOutput(buildCiTestPlan(['docs/README.md'], {
      linuxContainmentInputs: [], supercolliderLiveInputs: [],
    }));
    const ci = readFileSync(join(repo, '.github/workflows/ci.yml'), 'utf8');
    const reads = [...ci.matchAll(/fromJSON\(needs\.impact\.outputs\.plan\)\.(\w+)(\s*[!=]=\s*'[^']*')?/g)];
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

  it('gates actionlint setup, execution and fixture proof on workflow coverage', () => {
    const workflow = '.github/workflows/ci.yml';
    const lint = (mode, files) => githubPlanOutput({
      ...buildCiTestPlan(['docs/README.md']),
      lint: { mode, files },
    }).workflow_lint;
    expect(lint('full', [])).toBe(true);
    expect(lint('files', [workflow])).toBe(true);
    expect(lint('files', ['client/src/App.test.jsx'])).toBe(false);
    expect(lint('skip', [])).toBe(false);
    expect(githubPlanOutput(buildCiTestPlan([workflow], { trackedFiles: [workflow] })).workflow_lint).toBe(true);
    const { lint: job } = readCiJobs();
    for (const name of ['Install pinned actionlint', 'Lint workflows with actionlint', 'Prove actionlint rejects the known-bad fixture']) {
      expect(job).toContain(`- name: ${name}\n        if: fromJSON(needs.impact.outputs.plan).workflow_lint`);
    }
  });

  it('gates shellcheck execution and fixture proof on shell script coverage', () => {
    const shellScript = 'scripts/db.sh';
    const lint = (mode, files) => githubPlanOutput({
      ...buildCiTestPlan(['docs/README.md']),
      lint: { mode, files },
    }).shell_lint;
    expect(lint('full', [])).toBe(true);
    expect(lint('files', [shellScript])).toBe(true);
    expect(lint('files', ['shell/ghostty.sh'])).toBe(false);
    expect(lint('files', ['client/src/App.test.jsx'])).toBe(false);
    expect(lint('skip', [])).toBe(false);
    expect(githubPlanOutput(buildCiTestPlan([shellScript], { trackedFiles: [shellScript] })).shell_lint).toBe(true);
    expect(githubPlanOutput(buildCiTestPlan(['scripts/run-shellcheck.js'], { trackedFiles: ['scripts/run-shellcheck.js'] })).full).toBe(true);
    expect(githubPlanOutput(buildCiTestPlan(['scripts/lib/shellcheck.js'], { trackedFiles: ['scripts/lib/shellcheck.js'] })).full).toBe(true);
    expect(githubPlanOutput(buildCiTestPlan(['scripts/fixtures/shellcheck/unquoted-expansion.sh'], { trackedFiles: ['scripts/fixtures/shellcheck/unquoted-expansion.sh'] })).full).toBe(true);
    const { lint: job } = readCiJobs();
    for (const name of ['Lint shell scripts with shellcheck', 'Prove shellcheck rejects the known-bad fixture']) {
      expect(job).toContain(`- name: ${name}\n        if: fromJSON(needs.impact.outputs.plan).shell_lint`);
    }
  });

  it('selects a newly tracked extensionless POSIX shell script in the focused PR plan while ignoring non-shell extensionless files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ci-plan-extensionless-sh-'));
    try {
      const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
      git('init', '-q');
      git('config', 'user.email', 'test@example.com');
      git('config', 'user.name', 'Test');
      mkdirSync(join(dir, 'scripts'), { recursive: true });
      writeFileSync(join(dir, 'README.md'), 'init\n');
      git('add', 'README.md');
      git('commit', '-qm', 'init');
      const baseSha = git('rev-parse', 'HEAD');

      writeFileSync(join(dir, 'scripts/my-tool'), '#!/bin/sh\necho "$1"\n');
      writeFileSync(join(dir, 'scripts/my-notes'), 'plain text notes\n');
      git('add', 'scripts/my-tool', 'scripts/my-notes');
      git('commit', '-qm', 'add extensionless files');

      const inputs = collectPlanInputs({ baseSha, ciTier: 'pr', cwd: dir });
      expect(inputs.shellFiles).toEqual(['scripts/my-tool']);

      const plan = buildCiTestPlan(inputs.changedFiles, { ...inputs, ciTier: 'pr' });
      expect(plan.full).toBe(false);
      expect(plan.lint).toEqual({ mode: 'files', files: ['scripts/my-tool'] });
      expect(plan.shellLint).toBe(true);
      expect(githubPlanOutput(plan)).toMatchObject({
        lint_mode: 'files',
        lint_files: ['scripts/my-tool'],
        shell_lint: true,
      });

      // A diff touching only a non-shell extensionless file does not trigger shellcheck.
      const nonShellInputs = collectPlanInputs({ baseSha, ciTier: 'pr', changedFiles: ['scripts/my-notes'], cwd: dir });
      expect(nonShellInputs.shellFiles).toEqual([]);
      const nonShellPlan = buildCiTestPlan(nonShellInputs.changedFiles, { ...nonShellInputs, ciTier: 'pr' });
      expect(nonShellPlan.lint).toEqual({ mode: 'skip', files: [] });
      expect(githubPlanOutput(nonShellPlan)).toMatchObject({
        lint_mode: 'skip',
        lint_files: [],
        shell_lint: false,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('gates ruff setup, execution and fixture proof on Python file coverage', () => {
    const pythonFiles = [
      'scripts/ml/_runner_common.py',
      'server/services/codeAnimation/blenderStarter.py',
      'server/lib/darwinAgentSupervisor.py',
      'scripts/lib/darwinTestProcesses.py',
      'scripts/fixtures/ltx_prompt_encoding.py',
    ];
    const lint = (mode, files) => githubPlanOutput({
      ...buildCiTestPlan(['docs/README.md']),
      lint: { mode, files },
    }).python_lint;
    expect(lint('full', [])).toBe(true);
    for (const file of pythonFiles) {
      expect(lint('files', [file]), file).toBe(true);
      const output = githubPlanOutput(buildCiTestPlan([file], { trackedFiles: [file] }));
      expect(output.python_lint, file).toBe(true);
      expect(output.lint_mode, file).not.toBe('skip');
    }
    expect(lint('files', ['scripts/fixtures/ruff/undefined-name.py'])).toBe(false);
    expect(lint('files', ['client/src/App.test.jsx'])).toBe(false);
    expect(lint('skip', [])).toBe(false);
    for (const trigger of ['ruff.toml', 'scripts/install-ruff.js', 'scripts/run-ruff.js', 'scripts/lib/ruff.js', 'scripts/fixtures/ruff/undefined-name.py']) {
      expect(githubPlanOutput(buildCiTestPlan([trigger], { trackedFiles: [trigger] })).full, trigger).toBe(true);
    }
    const { lint: job } = readCiJobs();
    for (const name of ['Install pinned ruff', 'Lint Python scripts with ruff', 'Prove ruff rejects the known-bad fixture']) {
      expect(job).toContain(`- name: ${name}\n        if: fromJSON(needs.impact.outputs.plan).python_lint`);
    }
  });

  it('selects the Docker containment live job for the profile, executor and engine resolver only', () => {
    for (const file of ['server/lib/dockerContainment.js', 'server/lib/dockerEgressProxy.js', 'server/services/dockerContainment.js', 'server/services/dockerEngine.js', 'server/lib/bufferedSpawn.js']) {
      expect(realPlan([file]).dockerContainmentLive, file).toBe(true);
    }
    expect(realPlan(['client/src/App.jsx']).dockerContainmentLive).toBe(false);
    expect(realPlan(['docs/CONTAINMENT.md']).dockerContainmentLive).toBe(false);
    expect(buildCiTestPlan(['docs/README.md'], { forceFull: true }).dockerContainmentLive).toBe(true);
  });

  // The launchd-coalition suites skip on Linux and Windows, so this job is the
  // only CI proof of macOS release recovery (#14781).
  it('runs the macOS supervision suites only for the native supervision path and its harness', () => {
    for (const file of [
      'server/lib/windowsAgentProcess.js', 'server/lib/windowsAgentProcess.darwin.test.js', 'server/lib/darwinAgentSupervisor.py',
      'server/vitest.config.js', 'server/package-lock.json', 'server/.npmrc',
      'scripts/trusted-rebuilds.js', '.github/workflows/ci.yml', '.github/actions/setup-server/action.yml',
      '.github/actions/vitest-cache/action.yml',
    ]) expect(buildCiTestPlan([file]).macosNative, file).toBe(true);
    for (const file of [
      'server/lib/windowsAgentSupervisor.ps1', 'server/lib/linuxAgentSupervisor.py', 'server/lib/bufferedSpawn.js',
      'server/services/releasePreflight.js', 'client/src/App.jsx', 'docs/internal/GITHUB_ACTIONS.md',
      '.github/workflows/release.yml', 'package-lock.json', 'client/.npmrc', '.github/actions/setup-client/action.yml',
    ]) expect(buildCiTestPlan([file]).macosNative, file).toBe(false);
    expect(buildCiTestPlan(['docs/README.md'], { forceFull: true }).macosNative).toBe(true);

    const jobs = workflowJobs(readFileSync(join(repo, '.github/workflows/ci.yml'), 'utf8'));
    expect(jobs['macos-native']).toContain('if: fromJSON(needs.impact.outputs.plan).macos_native\n');
    expect(jobs['macos-native']).toContain('runs-on: macos-latest');
    const run = jobs['macos-native'].match(/npm test --prefix server -- --run (.+)/)[1].trim();
    expect(run.split(' ').map((path) => posix.join('server', path))).toEqual(MACOS_NATIVE_TESTS);
    for (const test of MACOS_NATIVE_TESTS) expect(existsSync(join(repo, test)), test).toBe(true);
    expect(jobs.gate).toMatch(/needs: \[[^\]]*\bmacos-native\b/);
    expect(jobs.gate).toContain('CI_GATE_RESULT_MACOS_NATIVE: ${{ needs.macos-native.result }}');
  });

  it('runs the Node minimum job only for the manifests, runtime gate and workflow that can change its answer', () => {
    for (const file of ['package.json', 'server/package-lock.json', 'client/.npmrc', '.nvmrc',
      'scripts/checkNodeVersion.js', 'scripts/lib/directInvocation.js', 'server/test/guards/repo/node-version-drift.test.js', 'server/test/guards/repo.guard.test.js', '.github/workflows/ci.yml',
    ]) expect(buildCiTestPlan([file]).nodeMinimum, file).toBe(true);
    for (const file of ['docs/README.md', 'server/lib/processEnv.js', 'client/src/App.jsx', 'browser/package.json', '.github/workflows/release.yml']) {
      expect(buildCiTestPlan([file]).nodeMinimum, file).toBe(false);
    }
    expect(buildCiTestPlan(['docs/README.md'], { forceFull: true }).nodeMinimum).toBe(true);

    const jobs = workflowJobs(readFileSync(join(repo, '.github/workflows/ci.yml'), 'utf8'));
    expect(jobs['node-minimum']).toContain('if: fromJSON(needs.impact.outputs.plan).node_minimum\n');
    expect(jobs.gate).toContain('CI_GATE_RESULT_NODE_MINIMUM: ${{ needs.node-minimum.result }}');
  });
});

// A push to main runs the complete primary suites, but the native
// single-purpose jobs follow the tree diff since the last green push or
// schedule run (CI_GATED_BASE_SHA from scripts/ci-base-sha.js), so a client
// change no longer queues the macOS, Windows and SuperCollider runners.
describe('native jobs on a push to main', () => {
  const NATIVE_OUTPUTS = ['linux_containment', 'supercollider_live', 'docker_containment_live',
    'macos_native', 'node_minimum', 'windows'];
  const nativeOutputs = (outputs) => Object.fromEntries(NATIVE_OUTPUTS.map((name) => [name, outputs[name]]));
  const allNative = (value) => Object.fromEntries(NATIVE_OUTPUTS.map((name) => [name, value]));
  const gatedPlan = (gatedChangedFiles, extra = {}) => {
    const { linuxContainmentInputs, supercolliderLiveInputs, dockerContainmentLiveInputs } = realTree();
    return buildCiTestPlan([], {
      forceFull: true, forceFullReason: 'full CI requested', trackedFiles: WINDOWS_CONTRACT_TESTS, gatedChangedFiles,
      linuxContainmentInputs, supercolliderLiveInputs, dockerContainmentLiveInputs, ...extra,
    });
  };
  const gates = (plan) => ({
    linuxContainment: plan.linuxContainment, supercolliderLive: plan.supercolliderLive,
    dockerContainmentLive: plan.dockerContainmentLive, macosNative: plan.macosNative, nodeMinimum: plan.nodeMinimum, windows: plan.windows,
  });
  const none = { linuxContainment: false, supercolliderLive: false, dockerContainmentLive: false,
    macosNative: false, nodeMinimum: false, windows: false };

  it('plans the push through the CLI from the diff against the last green main commit, and falls back to every job', () => {
    const root = mkdtempSync(join(tmpdir(), 'portos-ci-gated-push-'));
    const planner = fileURLToPath(new URL('./ci-test-plan.js', import.meta.url));
    const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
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
    const plan = (gatedBase) => JSON.parse(execFileSync(process.execPath, [planner], {
      cwd: root, encoding: 'utf8', stdio: PLANNER_STDIO,
      env: { ...process.env, CI_BASE_SHA: '', CI_FORCE_FULL: 'true', CI_CHANGED_FILES: undefined,
        CI_GATED_BASE_SHA: gatedBase, GITHUB_OUTPUT: '', GITHUB_STEP_SUMMARY: '' },
    }));
    try {
      git('init', '-q');
      git('config', 'core.hooksPath', join(root, 'empty-hooks'));
      // The forced-full Windows plan checks its contract inventory is tracked.
      for (const test of WINDOWS_CONTRACT_TESTS) write(test, '// fixture\n');
      write('client/src/pages/Example.jsx', 'export const value = 1;\n');
      write('server/lib/darwinAgentSupervisor.py', 'print("fixture")\n');
      const green = commit();

      write('client/src/pages/Example.jsx', 'export const value = 2;\n');
      commit();
      const clientOnly = plan(green);
      // The primary suites stay complete; only the native jobs are gated.
      expect(clientOnly).toMatchObject({ full: true, server_mode: 'full', client_mode: 'full', db: true, build: true, smoke: true });
      expect(nativeOutputs(clientOnly)).toEqual(allNative(false));
      // Native gating withholds the Full CI Gate.
      expect(clientOnly.native_gated).toBe(true);

      write('server/lib/darwinAgentSupervisor.py', 'print("changed")\n');
      commit();
      expect(nativeOutputs(plan(green))).toEqual({ ...allNative(false), macos_native: true });

      // A base git cannot diff against (a failed fetch) fails open.
      const unresolvable = plan('0'.repeat(40));
      expect(nativeOutputs(unresolvable)).toEqual(allNative(true));
      expect(unresolvable.native_gated).toBe(false);
      // As does a push whose lookup exported nothing.
      expect(nativeOutputs(plan(''))).toEqual(allNative(true));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('decides each native job from the gated diff exactly as a pull request would', () => {
    expect(gates(gatedPlan(['client/src/App.jsx', 'client/src/components/Layout.jsx']))).toEqual(none);
    expect(gates(gatedPlan([]))).toEqual(none);
    expect(gates(gatedPlan(['server/lib/darwinAgentSupervisor.py']))).toEqual({ ...none, macosNative: true });
    expect(gates(gatedPlan(['server/lib/codeAnimation/containment.js']))).toMatchObject({ linuxContainment: true, macosNative: false, nodeMinimum: false, windows: false });
    expect(gates(gatedPlan(['server/services/dockerEngine.js']))).toMatchObject({ dockerContainmentLive: true, macosNative: false });
    expect(gates(gatedPlan(['package.json']))).toMatchObject({ nodeMinimum: true, supercolliderLive: true, macosNative: false });
    expect(gates(gatedPlan(['server/lib/bufferedSpawn.js']))).toMatchObject({ windows: true, supercolliderLive: true, macosNative: false });
    expect(gates(gatedPlan(['.github/workflows/ci.yml']))).toEqual(Object.fromEntries(Object.keys(none).map((key) => [key, true])));

    // A gated Windows run carries the same native contract set as any other.
    const windowsPlan = gatedPlan(['scripts/fix-windows-console.js']);
    expect(windowsPlan).toMatchObject({ full: true, windows: true, windowsFiles: [...WINDOWS_CONTRACT_TESTS].sort() });
    expect(windowsPlan.suiteReasons.windows).toContain('native jobs gated on 1 file(s) changed since the last green main run');
    expect(gatedPlan([]).suiteReasons.windows).toMatch(/^skipped: no Windows native contract changed/);
  });

  it('lets only a proven platform-neutral server manifest change skip Windows', () => {
    const LOCK = 'server/package-lock.json';
    const lock = (packages) => JSON.stringify({ name: 'server', lockfileVersion: 3, packages: { '': { name: 'server' }, ...packages } });
    const base = lock({ 'node_modules/express': { version: '5.0.0' } });
    const neutral = classifyDependencyChange(LOCK, base, lock({ 'node_modules/express': { version: '5.1.0' } }));
    const sensitive = classifyDependencyChange(LOCK, base, lock({ 'node_modules/express': { version: '5.0.0' }, 'node_modules/node-pty': { version: '1.0.0' } }));
    expect(gatedPlan([LOCK], { gatedDependencyChanges: { [LOCK]: neutral } }).windows).toBe(false);
    expect(gatedPlan([LOCK], { gatedDependencyChanges: { [LOCK]: sensitive } }).windows).toBe(true);
    // No comparison available fails closed.
    expect(gatedPlan([LOCK]).windows).toBe(true);
  });

  it('runs every native job when forced full without a gated diff', () => {
    expect(gates(buildCiTestPlan([], { forceFull: true, trackedFiles: WINDOWS_CONTRACT_TESTS, gatedChangedFiles: null })))
      .toEqual(Object.fromEntries(Object.keys(none).map((key) => [key, true])));
    // An inconclusive closure walk still runs its job.
    expect(gatedPlan(['client/src/App.jsx'], { linuxContainmentInputs: null }).linuxContainment).toBe(true);
    // A pull request never takes the gated path, even if handed a list.
    expect(buildCiTestPlan(['docs/README.md'], { gatedChangedFiles: ['server/lib/darwinAgentSupervisor.py'] }).macosNative).toBe(false);
  });

  describe('generated snapshot push (#18457)', () => {
    const GREEN = 'a'.repeat(40);
    const snapshotPlan = (gatedChangedFiles, extra = {}) => gatedPlan(gatedChangedFiles, {
      gatedBaseSha: GREEN, predecessorGreenSha: GREEN, ...extra,
    });
    const jobsRun = (plan) => githubPlanOutput(plan);

    it.each([
      ['run 45350192457 diff', ['.quality.json']],
      ['run 45337587297 diff', ['.quality.json']],
    ])('runs the generated-data plan for %s and never offers release evidence', (_name, diff) => {
      const plan = snapshotPlan(diff);
      const out = jobsRun(plan);
      expect(out).toMatchObject({
        full: false, server_mode: 'skip', client_mode: 'skip', db: false, build: false, smoke: false,
        windows: false, native_gated: true, snapshot_scoped: true, lint_mode: 'skip',
      });
      expect(out.reason).toMatch(/^generated snapshot push: only \.quality\.json changed since the green first parent aaaaaaaaa/);
      expect(gates(plan)).toEqual(none);
    });

    it.each([
      ['a concurrent code change', ['.quality.json', 'server/lib/db.js']],
      ['the snapshot renamed into another path', ['.quality.json', 'docs/quality.json']],
      ['an empty diff', []],
      ['an unreadable diff', null],
    ])('keeps the full plan for %s', (_name, diff) => {
      const out = jobsRun(snapshotPlan(diff));
      expect(out).toMatchObject({ full: true, snapshot_scoped: false });
      expect(out.reason).toBe('full CI requested');
    });

    it('keeps the full plan without proof the green run is the first parent', () => {
      expect(jobsRun(snapshotPlan(['.quality.json'], { predecessorGreenSha: undefined })).full).toBe(true);
      expect(jobsRun(snapshotPlan(['.quality.json'], { predecessorGreenSha: 'b'.repeat(40) })).full).toBe(true);
      expect(jobsRun(snapshotPlan(['.quality.json'], { gatedBaseSha: undefined })).full).toBe(true);
    });

    it('never scopes a run that is not forced full', () => {
      expect(isGeneratedSnapshotPush({ forceFull: false, gatedBaseSha: GREEN, predecessorGreenSha: GREEN,
        gatedChangedFiles: ['.quality.json'] })).toBe(false);
    });
  });

});

it('selects live restore for DB risks and its real closure, separately from general DB dependencies', () => {
  const inputs = realTree();
  const planFor = (source) => githubPlanOutput(buildCiTestPlan([source], inputs));
  for (const source of ['scripts/rehearsal-scratch-db.js', 'scripts/lib/migrationFiles.js', 'server/lib/databaseMaintenanceSchema.js',
    'server/services/backupDatabaseDump.js', 'server/services/backupDatabaseDump.restore.live.test.js', 'scripts/lib/dbImage.js',
    'server/scripts/init-db.sql', 'server/services/backupDatabaseReset.js', 'server/routes/catalogIngest.js']) {
    expect(planFor(source), source).toMatchObject({ full: false, db: true, db_live_restore: true });
  }
  expect(planFor('docker-compose.yml')).toMatchObject({ full: true, db: true, db_live_restore: true });
  expect(planFor('server/services/catalog/catalogSync.js')).toMatchObject({ full: false, db: true, db_live_restore: false });
  expect(planFor('docs/README.md')).toMatchObject({ db: false, db_live_restore: false });
  expect(githubPlanOutput(buildCiTestPlan([], { forceFull: true }))).toMatchObject({ full: true, db: true, db_live_restore: true });
});

it('runs the shipped prompt-hash guard on every plan', () => {
  expect(existsSync(join(REPO_ROOT, 'server/test/guards/repo/shippedPromptHashes.test.js'))).toBe(true);
  expect(getAlwaysRunTests()).toContain('server/test/guards/repo.guard.test.js');
});

describe('workspace-scoped featureDirectory matching (#17895)', () => {
  it('plans DocumentTemplateCanvas.jsx on the real tree with documentTemplateParity and the scoped server guards', () => {
    const source = 'client/src/components/musicVideo/document/DocumentTemplateCanvas.jsx';
    const paritySuite = 'server/services/musicVideo/composition/documentTemplateParity.browser.test.js';
    const inputs = realTree();
    const plan = buildCiTestPlan([source], inputs);
    const expectedServerFiles = [
      paritySuite,
      'server/lib/socketEventInventory.test.js',
      ...splitByRunner(getAlwaysRunTests(inputs.trackedFiles)).server,
    ].sort();

    expect(plan).toMatchObject({
      full: false,
      db: false,
      build: true,
      smoke: false,
      browserFiles: [paritySuite],
      client: { mode: 'related', sources: [source] },
      server: { mode: 'files', files: expectedServerFiles, sources: [] },
    });
  });

  it('plans server/services/catalog/catalogSync.js on the real tree with client_mode skip', () => {
    const source = 'server/services/catalog/catalogSync.js';
    const plan = buildCiTestPlan([source], realTree());

    expect(plan).toMatchObject({
      full: false,
      db: true,
      build: false,
      smoke: true,
      client: { mode: 'skip', files: [], sources: [] },
    });
    expect(githubPlanOutput(plan).client_mode).toBe('skip');
  });
});

it('emits stepped 2-shard client matrices for 4–7 browser suites and 6 shards for 8+ or >400 files without dropping coverage (#21379)', () => {
  const source = 'client/src/components/settings/SettingsPanel.jsx';
  const browserSuites = Array.from({ length: 8 }, (_, i) => `client/src/components/settings/s${i}.browser.test.js`);
  const unitTests = Array.from({ length: CLIENT_FANOUT_TEST_FILES }, (_, i) => `client/src/components/settings/u${String(i).padStart(3, '0')}.test.jsx`);
  const trackedFiles = [source, ...browserSuites, ...unitTests];
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const emit = (plan) => {
    emitGitHubPlan(plan);
    return JSON.parse(log.mock.calls.at(-1)[0]);
  };
  try {
    // 3 browser suites via related reach stay on [1].
    const three = buildCiTestPlan([source], {
      trackedFiles: [source, ...browserSuites.slice(0, 3)],
      clientBrowserReach: { selected: 3, suites: browserSuites.slice(0, 3) },
    });
    expect(emit(three).client_shards).toEqual([1]);

    // 4 and 7 browser suites with <= 400 files emit [1, 2] and cover every selected test.
    for (const browserCount of [4, 7]) {
      const selected = [...browserSuites.slice(0, browserCount), ...unitTests.slice(0, 6)];
      const plan = buildCiTestPlan(selected, { trackedFiles });
      expect(emit(plan).client_shards, `${browserCount} browser suites`).toEqual([1, 2]);
      const covered = plan.shards.client.flatMap((index) => serverShardSlice(plan.client.files, {
        repoRoot: REPO_ROOT, scope: 'client', index, count: plan.shards.client.length,
      }));
      expect(covered.sort(), `${browserCount} browser suites coverage`).toEqual([...selected].sort());
    }

    // Related mode reaching 7 browser suites at <= 400 client reach emits [1, 2].
    const relatedSeven = buildCiTestPlan([source], {
      trackedFiles: [source, ...browserSuites.slice(0, 2)],
      clientReach: { selected: CLIENT_FANOUT_TEST_FILES, rows: [] },
      clientBrowserReach: { selected: 7, suites: browserSuites.slice(0, 7) },
    });
    expect(emit(relatedSeven).client_shards).toEqual([1, 2]);

    // 8 browser suites emit [1..6], and > 400 files/reach with 4–7 browser suites also emit [1..6].
    const relatedEight = buildCiTestPlan([source], {
      trackedFiles: [source, ...browserSuites.slice(0, 2)],
      clientReach: { selected: 20, rows: [] },
      clientBrowserReach: { selected: 8, suites: browserSuites },
    });
    expect(emit(relatedEight).client_shards).toEqual([1, 2, 3, 4, 5, 6]);

    const overFiles = buildCiTestPlan([source], {
      trackedFiles: [source, ...browserSuites.slice(0, 4), ...unitTests.slice(0, CLIENT_FANOUT_TEST_FILES - 3)],
    });
    expect(overFiles.full).toBe(false);
    expect(overFiles.client.files).toHaveLength(CLIENT_FANOUT_TEST_FILES + 1);
    expect(emit(overFiles).client_shards).toEqual([1, 2, 3, 4, 5, 6]);
    const coveredOver = overFiles.shards.client.flatMap((index) => serverShardSlice(overFiles.client.files, {
      repoRoot: REPO_ROOT, scope: 'client', index, count: overFiles.shards.client.length,
    }));
    expect(coveredOver.sort()).toEqual([...overFiles.client.files].sort());

    const overReach = buildCiTestPlan([source], {
      trackedFiles: [source, ...browserSuites.slice(0, 4)],
      clientReach: { selected: CLIENT_FANOUT_TEST_FILES + 1, rows: [] },
      clientBrowserReach: { selected: 4, suites: browserSuites.slice(0, 4) },
    });
    expect(emit(overReach).client_shards).toEqual([1, 2, 3, 4, 5, 6]);

    // Scoped client plans prefer the single merged full-run memo lineage.
    expect(readCiJobs().client).toContain("prefer-merged: ${{ fromJSON(needs.impact.outputs.plan).client_mode != 'full' }}");
  } finally {
    log.mockRestore();
  }
});

it('keeps real leaf server edits on one shard and fans out wide server hubs (#23360)', async () => {
  const planner = fileURLToPath(new URL('./ci-test-plan.js', import.meta.url));
  const plan = async (changedFiles) => {
    const { stdout } = await execFileAsync(process.execPath, [planner], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: {
        ...process.env,
        CI_BASE_SHA: 'HEAD',
        CI_FORCE_FULL: 'false',
        CI_CHANGED_FILES: JSON.stringify(changedFiles),
        GITHUB_OUTPUT: '',
        GITHUB_STEP_SUMMARY: '',
      },
    });
    return JSON.parse(stdout);
  };

  const [leaf, hub] = await Promise.all([
    plan(['server/routes/agentActivity.js']),
    plan(['server/lib/jsonIo.js']),
  ]);
  expect(leaf).toMatchObject({ full: false, server_mode: 'related', server_shards: [1] });
  expect(leaf.suite_reasons.server).not.toMatch(/sharded/);

  expect(hub).toMatchObject({ full: false, server_mode: 'related', server_shards: [1, 2, 3, 4] });
  expect(hub.suite_reasons.server).toMatch(/sharded 4 ways/);
}, 60_000);

it('keeps real native launch, prompt, ownership and filesystem proof in the registry', () => {
  expect(WINDOWS_CONTRACT_TESTS).toEqual(expect.arrayContaining([
    'server/lib/cliProviderRun.test.js', 'server/lib/detachedSpawn.test.js', 'server/lib/detachedSpawn.win32.test.js',
    'server/services/shell.windows.test.js', 'server/services/tuiPromptRunner.test.js',
    'server/lib/execGit.test.js', 'server/lib/windowsGitProcess.test.js', 'server/lib/windowsGitProcess.protocol.test.js',
    'server/lib/windowsAgentProcess.test.js',
    'server/lib/gitRepositoryIdentity.test.js',
    'server/lib/nativeTrash.smoke.test.js',
  ]));
  const repo = fileURLToPath(new URL('../', import.meta.url));
  expect(WINDOWS_CONTRACT_TESTS.every(path => existsSync(join(repo, path)))).toBe(true);
});

describe('browser shard pre-filter (#24522)', () => {
  const scratchDirs = [];
  const scratchDir = (prefix) => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    scratchDirs.push(dir);
    return dir;
  };
  afterAll(() => {
    for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true });
  });
  const remainingOf = (entries) => new Map(Object.entries(entries).map(([index, count]) => [Number(index), count]));

  describe('selectBrowserShards', () => {
    it('drops covered shards and keeps any shard the memo did not answer for', () => {
      expect(selectBrowserShards({ shards: [1, 2, 3, 4], remaining: remainingOf({ 1: 0, 2: 3, 3: 0 }), retainOne: false }))
        .toEqual({ shards: [2, 4], browser: true });
    });

    it('keeps the first shard when everything is covered and the Full CI Gate needs a green browser job', () => {
      expect(selectBrowserShards({ shards: [2, 3, 5], remaining: remainingOf({ 2: 0, 3: 0, 5: 0 }), retainOne: true }))
        .toEqual({ shards: [2], browser: true });
    });

    it('skips the browser job when everything is covered and nothing reads its result', () => {
      expect(selectBrowserShards({ shards: [1, 2], remaining: remainingOf({ 1: 0, 2: 0 }), retainOne: false }))
        .toEqual({ shards: [1, 2], browser: false });
    });
  });

  describe('pruneBrowserShardsFromEnv', () => {
    const plan = { full: true, browser: true, browser_files: ['server/lib/film/filmLook.browser.test.js'], suite_reasons: {} };
    const scratch = scratchDir('portos-prune-');
    const baseEnv = (extra = {}) => ({
      CI_PLAN: JSON.stringify(plan), CI_BROWSER_SHARDS: '[1,2,3]', CI_BROWSER_SHARD_COUNT: '3', GITHUB_EVENT_NAME: 'push',
      PORTOS_BROWSER_TEST_PROFILE: 'full', PORTOS_TEST_MEMO_DIR: scratch, ...extra,
    });
    const run = (env, remaining) => {
      const outputFile = join(scratch, `out-${Math.random().toString(36).slice(2)}`);
      writeFileSync(outputFile, '');
      vi.stubEnv('GITHUB_OUTPUT', outputFile);
      vi.stubEnv('GITHUB_STEP_SUMMARY', '');
      const remainingFor = vi.fn(() => remaining);
      try {
        const result = pruneBrowserShardsFromEnv(env, { repoRoot: scratch, remainingFor });
        return { result, remainingFor, outputs: readFileSync(outputFile, 'utf8').trim().split('\n').filter(Boolean) };
      } finally {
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

    it('drops the browser job for a pull request the Full CI Gate does not read when all shards are covered', () => {
      const covered = remainingOf({ 1: 0, 2: 0, 3: 0 });
      const { outputs } = run(baseEnv({ GITHUB_EVENT_NAME: 'pull_request', CI_FULL_GATE_ELIGIBLE: 'false' }), covered);
      expect(outputs).toHaveLength(1);
      expect(JSON.parse(outputs[0].replace(/^plan=/, ''))).toEqual({ ...plan, browser: false });
    });

    it('keeps one shard when all are covered and the Full CI Gate is eligible, or on any non-PR event', () => {
      const covered = remainingOf({ 1: 0, 2: 0, 3: 0 });
      expect(run(baseEnv({ GITHUB_EVENT_NAME: 'pull_request', CI_FULL_GATE_ELIGIBLE: 'true' }), covered).outputs)
        .toEqual(['browser_shards=[1]']);
      expect(run(baseEnv({ CI_FULL_GATE_ELIGIBLE: 'false' }), covered).outputs).toEqual(['browser_shards=[1]']);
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
    const SECOND_SHARD_SUITE = 'server/services/musicVideo/composition/documentFilmLook.browser.test.js';
    const tools = (versions) => (tool) => versions[tool] ?? null;
    const input = (extra) => ({
      shards: [1, 2], shardCount: 2, browserFiles: [FILM_LOOK, GREYBOX], profile: 'full', repoRoot, env: { CI: 'true' },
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
      const remaining = browserShardsRemaining(input({ memoDir, plan, profile: 'smoke' }));
      expect([...remaining]).toEqual([[1, 0], [2, 1]]);
      expect(plan).toHaveBeenCalledTimes(1);
      const call = plan.mock.calls[0][0];
      expect(call).toMatchObject({
        scope: 'server', mode: 'files', memoDir, requireToolVersions: true,
        planBeforeClientSetup: true, planBeforeServerSetup: true,
      });
      expect(call.shard).toBeUndefined();
      expect(call.repoFiles).toEqual([FILM_LOOK, GREYBOX]);
      expect(call.caseFilter).toEqual(['--testNamePattern=^(?!.*\\[fidelity\\]).*$']);
      expect(call.acceptVerdictsFrom.map(({ label }) => label)).toEqual(['full profile']);
    });

    it('prunes the shard whose suite has a recorded green verdict and keeps the one that does not', () => {
      const memoDir = scratchDir('portos-prune-hit-');
      writeMemoEntry(memoDir, 'b'.repeat(64), { test: 'unrelated.test.js', workspace: 'server', source: 'ci', commit: null });
      // A non-Vite suite on the other shard keeps the real-repo hashing cheap; one facts cache is shared by every call.
      const factsCache = createFactsCache();
      const files = { browserFiles: [FILM_LOOK, SECOND_SHARD_SUITE], factsCache };
      const miss = browserShardsRemaining(input({ memoDir, ...files }));
      expect([...miss]).toEqual([[1, 1], [2, 1]]);

      // Record a verdict under the key the planner computes for the first suite, then ask again.
      const planned = planTestMemo({
        scope: 'server', mode: 'files', repoFiles: [FILM_LOOK], repoRoot, memoDir, env: { CI: 'true' },
        toolVersion: tools({ ffmpeg: 'ffmpeg version 9', chrome: 'Chrome 9', osJail: 'none' }), requireToolVersions: true,
        planBeforeClientSetup: true, planBeforeServerSetup: true, caseFilter: ['--testNamePattern=^(?!.*\\[local-performance\\]).*$'],
        shard: { index: 1, count: 2 }, shardSlice: (files, slice) => browserShardSlice(files, slice, 'full'), factsCache,
      });
      const verdict = planned.verdicts.get(FILM_LOOK).floor;
      expect(verdict.memoizable).toBe(true);
      writeMemoEntry(memoDir, verdict.key, { test: FILM_LOOK, workspace: 'server', source: 'ci', commit: null });
      const hit = browserShardsRemaining(input({ memoDir, ...files }));
      expect([...hit]).toEqual([[1, 0], [2, 1]]);
    }, 60_000);
  });
});

describe('tiered CI placement (docs/TESTING_STRATEGY.md)', () => {
  const trackedFiles = [
    ...BROWSER_SUITES,
    ...WINDOWS_CONTRACT_TESTS,
    'client/src/App.jsx',
    'client/src/components/settings/SettingsPanel.jsx',
    'client/src/components/settings/SettingsPanel.test.jsx',
    'client/src/components/settings/SettingsPanel.browser.test.js',
    'client/src/test/guards/a11y.guard.test.js',
    'client/src/test/guards/ui.guard.test.js',
    'server/lib/bufferedSpawn.js',
    'server/lib/darwinAgentSupervisor.py',
    'server/services/auth.js',
    'server/services/auth.test.js',
    'server/services/catalog/catalogDB.js',
    'server/services/catalog/catalogDB.db.test.js',
    'package.json',
  ];

  it('pr tier defers browser, native, containment and transitive DB off ordinary PRs, and keeps the client guards', () => {
    const plan = buildCiTestPlan(
      ['server/lib/bufferedSpawn.js', 'server/lib/darwinAgentSupervisor.py', 'client/src/components/settings/SettingsPanel.jsx'],
      {
        trackedFiles,
        ciTier: 'pr',
        browserDependencies: { [BROWSER_SUITES[0]]: ['server/lib/bufferedSpawn.js'] },
      },
    );
    expect(plan.browserFiles).toEqual([]);
    expect(plan.db).toBe(false);
    expect(plan.windows).toBe(false);
    expect(plan.macosNative).toBe(false);
    expect(plan.linuxContainment).toBe(false);
    expect(plan.dockerContainmentLive).toBe(false);
    expect(plan.supercolliderLive).toBe(false);
    expect(plan.nodeMinimum).toBe(false);
    expect(plan.skipClientBrowser).toBe(true);
    expect(plan.client.files).toEqual(['client/src/test/guards/a11y.guard.test.js', 'client/src/test/guards/ui.guard.test.js']);
    expect(githubPlanOutput(plan).skip_client_browser).toBe(true);

    // Direct DB-risk edits still run DB tests on PRs, and so does a new record version.
    const versionSlice = 'server/lib/schemaVersions/music.js';
    for (const path of ['server/services/catalog/catalogDB.js', versionSlice]) {
      expect(buildCiTestPlan([path], { trackedFiles: [...trackedFiles, versionSlice], ciTier: 'pr' }), path)
        .toMatchObject({ db: true, dbLiveRestore: true });
    }
  });

  it('pr tier runs only the suite of the workspace whose manifests or test configuration changed', () => {
    const plan = (...changed) => buildCiTestPlan(changed, { trackedFiles: [...trackedFiles, ...changed], ciTier: 'pr' });
    const full = { mode: 'full' }, skip = { mode: 'skip' };
    // A new linter version or rule can flag files the diff leaves alone, so lint covers everything.
    const client = plan('client/package.json', 'client/package-lock.json', 'client/src/pages/Weather.jsx');
    expect(client).toMatchObject({ full: false, client: full, server: skip, lint: full, build: true, smoke: false, db: false });
    expect(client.shards.client).toEqual([1, 2]);
    expect(plan('server/package.json', 'server/package-lock.json', 'server/services/weather.js'))
      .toMatchObject({ full: false, server: full, client: skip, lint: full, build: false, smoke: true, db: false });

    // The client imports server/lib too, and a change outside the workspace belongs to neither suite alone.
    for (const other of ['server/lib/bufferedSpawn.js', 'client/src/App.jsx', 'package.json']) {
      expect(plan('server/package-lock.json', other), other).toMatchObject({ full: true, server: full, client: full });
    }
  });

  it('pr tier runs the tests a pull request edits and the guards, then the nearest tests while its one runner has room', () => {
    const own = ['server/lib/apiRouteParity.test.js', 'server/routes/weather.test.js', 'server/test/guards/repo.guard.test.js'];
    const nearest = Array.from({ length: MAX_TARGETED_TEST_FILES }, (_, i) => `server/services/near${i}.test.js`);
    const page = 'client/src/pages/Settings.test.jsx';
    const changed = [
      'server/services/weather/forecast.js', 'server/services/weather/removed.js', 'server/routes/weather.test.js',
      'client/src/components/settings/SettingsPanel.jsx', 'client/src/components/settings/SettingsPanel.test.jsx',
    ];
    const plan = buildCiTestPlan(changed, {
      trackedFiles: [...trackedFiles, ...own, ...nearest, page, 'server/services/weather/forecast.js'],
      nearestTests: [page, 'client/src/components/settings/SettingsPanel.browser.test.js', ...nearest],
      ciTier: 'pr',
    });

    expect(plan).toMatchObject({ full: false, build: true, smoke: true, db: false, lint: { mode: 'files' }, shards: { server: [1], client: [1] } });
    expect(plan.server).toEqual({
      mode: 'files', sources: [], files: [...own, ...nearest.slice(0, MAX_TARGETED_TEST_FILES - own.length)].sort(),
    });
    expect(plan.client.files).toEqual([
      'client/src/components/settings/SettingsPanel.test.jsx', page,
      'client/src/test/guards/a11y.guard.test.js', 'client/src/test/guards/ui.guard.test.js',
    ]);
  });

  it.each([
    ['a file no test names', ['server/tools/helper.py']],
    ['an unclassified file', ['docker/umbrel/entrypoint.sh']],
    ['a deleted source', ['server/services/weather/removed.js']],
    ['a change to a hundred sources', Array.from({ length: 100 }, (_, i) => `server/lib/wide${i}.js`)],
    ['a module everything imports', ['server/index.js', 'server/lib/fileUtils.js']],
    ['a CI script', ['scripts/run-ci-tests.js', 'scripts/ci-test-plan.js', '.github/workflows/release.yml']],
  ])('pr tier keeps %s on one runner, and main runs every test', (_, changed) => {
    const guard = 'server/test/guards/repo.guard.test.js';
    expect(buildCiTestPlan(changed, { trackedFiles: [...trackedFiles, guard], ciTier: 'pr' }))
      .toMatchObject({ full: false, server: { mode: 'files' }, shards: { server: [1], client: [1] } });
    expect(buildCiTestPlan([], { trackedFiles: [...trackedFiles, guard], forceFull: true, ciTier: 'push', gatedChangedFiles: changed }))
      .toMatchObject({ full: true, server: { mode: 'full' } });
  });

  it('pr tier still proves a change to its own workflow against both suites, since a broken one stops every pull request', () => {
    const plan = (path) => buildCiTestPlan([path], { trackedFiles: [...trackedFiles, path], ciTier: 'pr' });
    for (const path of ['.github/workflows/ci.yml', '.github/actions/test-memo/action.yml']) expect(plan(path).full, path).toBe(true);
    // Another workflow needs only the workflow linter, which is the one check GitHub never makes.
    const release = plan('.github/workflows/release.yml');
    expect(release).toMatchObject({ full: false, build: false, smoke: false });
    expect(githubPlanOutput(release)).toMatchObject({ workflow_lint: true, shell_lint: false });
  });

  it('pr tier runs the schema and migration tests and the nearest database tests for a database source', () => {
    const schema = ['server/lib/db/schema/index.db.test.js', 'server/scripts/db-migrations/001-notes.db.test.js'];
    const nearest = Array.from({ length: PR_DB_TEST_FILES }, (_, i) => `server/services/near${i}.db.test.js`);
    const options = { trackedFiles: [...trackedFiles, ...schema, ...nearest], nearestTests: nearest };
    const plan = buildCiTestPlan(['server/services/catalog/catalogDB.js'], { ...options, ciTier: 'pr' });
    expect(plan).toMatchObject({ db: true, dbFiles: [...schema, ...nearest.slice(0, PR_DB_TEST_FILES - schema.length)].sort() });
    expect(githubPlanOutput(plan)).toMatchObject({ db_mode: 'files', db_files: plan.dbFiles });

    // An edited database test needs its job, not the schema tests; a source elsewhere needs neither.
    const edited = 'server/services/catalog/catalogDB.db.test.js';
    expect(buildCiTestPlan([edited], { ...options, nearestTests: [], ciTier: 'pr' })).toMatchObject({ db: true, dbFiles: [edited] });
    expect(buildCiTestPlan(['server/services/auth.js'], { ...options, ciTier: 'pr' }).db).toBe(false);

    const push = buildCiTestPlan([], { ...options, forceFull: true, ciTier: 'push', gatedChangedFiles: [edited] });
    expect(githubPlanOutput(push)).toMatchObject({ db: true, db_mode: 'full', db_files: [] });
  });

  it('push tier runs full primary server + 2-shard happy-dom client and defers browser/native to schedule', () => {
    const plan = buildCiTestPlan([], {
      trackedFiles,
      forceFull: true,
      ciTier: 'push',
      gatedChangedFiles: ['server/services/auth.js'],
    });
    expect(plan.server.mode).toBe('full');
    expect(plan.shards.server).toEqual([1, 2, 3, 4]);
    expect(plan.client.mode).toBe('full');
    expect(plan.shards.client).toEqual([1, 2]);
    expect(plan.skipClientBrowser).toBe(true);
    expect(plan.browserFiles).toEqual([]);
    expect(plan.db).toBe(false);
    expect(plan.windows).toBe(false);
    expect(plan.macosNative).toBe(false);
    expect(plan.nativeGated).toBe(true);
  });

  it('keeps DB tests enabled on pr and push tiers when DB runner config, suite selection or DB-tool setup changes', () => {
    const dbRunnerInputs = [
      'server/vitest.config.db.js',
      'scripts/lib/dbTestFiles.js',
      'server/test/dbRunExclusivity.js',
      'server/test/dbPhaseDiagnostics.js',
      '.github/actions/db-tools/action.yml',
      'scripts/ci-install-db-tools.sh',
      'scripts/setup-db.js',
      'scripts/db.sh',
      'scripts/lib/dbPgvector.sh',
    ];
    const extendedTracked = [...trackedFiles, ...dbRunnerInputs, 'server/vitest.config.js'];

    for (const path of dbRunnerInputs) {
      const prPlan = buildCiTestPlan([path], { trackedFiles: extendedTracked, ciTier: 'pr' });
      expect(prPlan.db, `pr:${path}`).toBe(true);
      expect(prPlan.dbLiveRestore, `pr:${path}`).toBe(true);
      expect(prPlan.browserFiles, `pr:${path}`).toEqual([]);
      expect(prPlan.windows, `pr:${path}`).toBe(false);
      expect(prPlan.macosNative, `pr:${path}`).toBe(false);
      expect(prPlan.skipClientBrowser, `pr:${path}`).toBe(true);

      const pushPlan = buildCiTestPlan([], {
        trackedFiles: extendedTracked,
        forceFull: true,
        ciTier: 'push',
        gatedChangedFiles: [path],
      });
      expect(pushPlan.db, `push:${path}`).toBe(true);
      expect(pushPlan.dbLiveRestore, `push:${path}`).toBe(true);
      expect(pushPlan.browserFiles, `push:${path}`).toEqual([]);
      expect(pushPlan.windows, `push:${path}`).toBe(false);
    }

    // Non-DB runner config edits stay fast without pulling DB tests onto ordinary PRs or pushes.
    const serverConfigPr = buildCiTestPlan(['server/vitest.config.js'], { trackedFiles: extendedTracked, ciTier: 'pr' });
    expect(serverConfigPr.db).toBe(false);
    expect(serverConfigPr.dbLiveRestore).toBe(false);

    const serverConfigPush = buildCiTestPlan([], {
      trackedFiles: extendedTracked,
      forceFull: true,
      ciTier: 'push',
      gatedChangedFiles: ['server/vitest.config.js'],
    });
    expect(serverConfigPush.db).toBe(false);
    expect(serverConfigPush.dbLiveRestore).toBe(false);
  });

  it('release version-bump PRs promote to full tier and certify the complete matrix', () => {
    const plan = buildCiTestPlan(['package.json'], {
      trackedFiles,
      forceFull: true,
      ciTier: 'pr',
      releaseVersionChanged: true,
    });
    expect(plan.full).toBe(true);
    expect(plan.shards.client).toEqual([1, 2, 3, 4, 5, 6]);
    expect(plan.skipClientBrowser).toBeFalsy();
    expect(plan.browserFiles.length).toBe(BROWSER_SUITES.length);
    expect(plan.db).toBe(true);
    expect(plan.windows).toBe(true);
    expect(plan.macosNative).toBe(true);
  });

  it('wires CI_EVENT_TIER and PORTOS_CI_SKIP_CLIENT_BROWSER in ci.yml', () => {
    const jobs = readCiJobs();
    expect(jobs.impact).toContain('CI_EVENT_TIER:');
    expect(jobs.client).toContain('PORTOS_CI_SKIP_CLIENT_BROWSER:');
    expect(jobs.server).toContain('PORTOS_TEMP_LEAK_WARN_ONLY:');
    expect(jobs.client).toContain('PORTOS_TEMP_LEAK_WARN_ONLY:');
  });
});
