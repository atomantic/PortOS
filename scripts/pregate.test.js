/** Local validation selection, stage execution, process ownership and working-tree stability. */
import { cosWorkerBudget } from './lib/cosWorkerBudget.js';
import { EXISTING_SUITE_GROWTH_LIMIT } from './lib/importGrowth.js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, it, expect } from 'vitest';
import { execFileSync, spawn, spawnSync } from 'child_process';
import { pathToFileURL } from 'url';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, symlinkSync, existsSync, lstatSync, utimesSync } from 'fs';
import { tmpdir } from 'os';
import { cp } from 'fs/promises';
import { delimiter, dirname, join, relative } from 'path';
import { fileURLToPath } from 'url';
import { destroyGitSandbox, makeGitSandbox } from '../server/lib/gitTestRepo.js';
import { staticImportClosure, toModuleKey } from '../server/lib/staticImportGraph.js';
import { buildCiTestPlan } from './ci-test-plan.js';
import { collectPlanInputs } from './lib/ciPlanInputs.js';
import { getAlwaysRunTests, WINDOWS_CONTRACT_TESTS } from './lib/ciPlanRules.js';
import { FULL_SUITE_SHARDS } from './lib/ciPlanOutput.js';
import { collectPregateInputs } from './lib/pregateGitState.js';
import {
  planPregateStages,
  resolvePlanStages,
  describeBrowserSelection,
  describeStageCommand,
  suiteSelected,
  uncoveredSuites,
  workflowLintSelected,
  UNCOVERED_SUITES,
} from './lib/pregateStages.js';
import { downgradeFullPlan, focusedLocalPlan, RELATED_SUITE_CAP, SECOND_HOP_RUN_CAP } from './lib/pregateFocusedPlan.js';
import { parseArgs } from './pregate.js';
import { pregateWorkerEnv, stageSpawnEnv, sweepStageGroup } from './lib/pregateProcessGroup.js';
import { createWorkingTreeHasher } from './lib/pregateTreeStability.js';
import { probeTestDatabase, TEST_DATABASE, uncreatableExtensions, testDatabaseStageEnv } from './lib/pregateResources.js';

import { BROWSER_SUITES } from './lib/browserSuites.js';
import { BROWSER_FIDELITY_FILES } from './lib/browserTestProfiles.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TRACKED_FILES_FIXTURE = ['scripts/lib/trackedFiles.js', 'lib/trackedFiles.js', 'lib/gitWorktree.js'];

const planWith = (overrides = {}) => ({
  full: false,
  reason: 'test plan',
  server: { mode: 'files', files: ['server/lib/a.test.js'], sources: [] },
  client: { mode: 'skip', files: [], sources: [] },
  lint: { mode: 'skip', files: [] },
  browser: { files: [] },
  db: false,
  windows: false,
  build: false,
  smoke: false,
  linuxContainment: false,
  supercolliderLive: false,
  dockerContainmentLive: false,
  macosNative: false,
  ...overrides,
});

const DEFAULT_OPTIONS = {
  base: null, full: false, skipLint: false, planOnly: false, help: false, guardsOnly: false,
  skipDb: false, skipBrowser: false, skipBuild: false, skipSmoke: false,
};

describe('owned stage group settlement', () => {
  const pgid = 424242;
  const fail = code => { throw Object.assign(new Error(code), { code }); };

  it('waits through a zombie-only EPERM until a fresh exact-group probe returns ESRCH', async () => {
    let elapsed = 0;
    const calls = [];
    const result = await sweepStageGroup(pgid, {
      kill: (pid, signal) => {
        calls.push([pid, signal]);
        // Reproduce the held-zombie -> reaped transition without timing sleeps.
        return fail(elapsed === 0 ? 'EPERM' : 'ESRCH');
      },
      now: () => elapsed,
      wait: async ms => { elapsed += ms; },
      inspect: group => { expect(group).toBe(pgid); return `${pgid}:Z`; },
    });
    expect(result).toEqual({ settled: true, lingered: true });
    expect(calls).toEqual([[-pgid, 'SIGKILL'], [-pgid, 0], [-pgid, 0]]);
    expect(elapsed).toBe(25);
  });

  it.each([
    ['live', 'present', '424242:S'],
    ['uninspectable', 'EPERM', 'unavailable (EACCES)'],
    ['zombie-only', 'EPERM', '424242:Z'],
    ['empty snapshot with denied probe', 'EPERM', 'none observed'],
    ['failed probe', 'EIO', 'unavailable (EIO)'],
  ])('refuses a %s group without a fresh ESRCH', async (_state, probe, members) => {
    let elapsed = 0;
    const signals = [];
    const result = await sweepStageGroup(pgid, {
      kill: (pid, signal) => {
        expect(pid).toBe(-pgid);
        signals.push(signal);
        if (signal === 'SIGKILL') return fail('EPERM');
        if (probe !== 'present') return fail(probe);
      },
      now: () => elapsed,
      wait: async ms => { elapsed += ms; },
      inspect: group => { expect(group).toBe(pgid); return members; },
    });
    expect(result).toEqual({ settled: false, reason: `group kill failed (EPERM); pgid=${pgid}; probe=${probe}; members=${members}` });
    expect(signals[0]).toBe('SIGKILL');
    expect(signals.slice(1).every(signal => signal === 0)).toBe(true);
    expect(elapsed).toBe(probe === 'EIO' ? 0 : 5000);
  });
});

describe('resolvePlanStages', () => {
  it('runs only the scopes the plan selected', () => {
    const stages = resolvePlanStages(planWith());
    expect(stages.map((stage) => stage.name)).toEqual(['hidden-content scan', 'repository hygiene', 'server tests']);
  });

  it('hands each runner the plan\'s own selector lists', () => {
    const [, , stage] = resolvePlanStages(planWith({
      server: { mode: 'related', files: ['server/lib/a.test.js'], sources: ['server/lib/a.js'] },
    }));
    expect(stage.script).toBe('run-ci-tests.js');
    expect(stage.args).toEqual(['server']);
    expect(stage.env).toEqual({
      PORTOS_CI_BROWSER_OWNER: 'unit',
      PORTOS_TEST_QUIET: '1',
      CI_TEST_MODE: 'related',
      CI_TEST_FILES: '["server/lib/a.test.js"]',
      CI_TEST_SOURCES: '["server/lib/a.js"]',
    });
  });

  it('scans hidden content before lint and tests using the resolved base', () => {
    const stages = resolvePlanStages(planWith({
      lint: { mode: 'files', files: ['client/src/App.jsx'] },
      client: { mode: 'files', files: ['client/src/App.test.jsx'], sources: [] },
    }), { baseSha: 'resolved-base' });
    expect(stages.map((stage) => stage.name)).toEqual(['hidden-content scan', 'repository hygiene', 'client/server lint', 'server tests', 'client tests']);
    expect(stages[0]).toEqual({
      name: 'hidden-content scan', suite: 'scan', script: 'scan-diff-hidden-content.js',
      args: ['--base', 'resolved-base', '--worktree'], env: {},
    });
    expect(stages[2].env).toEqual({ CI_LINT_MODE: 'files', CI_LINT_FILES: '["client/src/App.jsx"]' });
    for (const stage of stages.filter((item) => item.script === 'run-ci-tests.js')) {
      expect(stage.env.CI_BASE_SHA).toBe('resolved-base');
    }
  });

  it('drops the lint stage under --skip-lint but keeps the test stages', () => {
    const stages = resolvePlanStages(
      planWith({ lint: { mode: 'files', files: ['client/src/App.jsx'] } }),
      { skipLint: true },
    );
    expect(stages.map((stage) => stage.name)).toEqual(['hidden-content scan', 'repository hygiene', 'server tests']);
  });

  it('runs each focused structural guard once while retaining direct regressions in both workspaces', () => {
    const plan = planWith({
      server: { mode: 'files', files: ['server/guard.test.js', 'server/service.test.js'], sources: [] },
      client: { mode: 'files', files: ['client/src/guard.test.js'], sources: [] }
    });
    const guardPlan = {
      server: { files: ['server/guard.test.js'] },
      client: { files: ['client/src/guard.test.js'] }
    };
    const stages = resolvePlanStages(plan, { guardPlan });
    expect(stages.map(stage => stage.name)).toEqual([
      'hidden-content scan', 'repository hygiene', 'server structural guards', 'client structural guards', 'server tests'
    ]);
    for (const scope of ['server', 'client']) {
      const files = stages.filter(stage => stage.suite === scope).flatMap(stage => JSON.parse(stage.env.CI_TEST_FILES));
      expect(files).toEqual(plan[scope].files);
    }
    expect(plan.server.files).toEqual(['server/guard.test.js', 'server/service.test.js']);
  });

  describe('shared local guard slot', () => {
    const REPO_GUARD = 'server/test/guards/repo.guard.test.js';
    const RUNTIME_GUARD = 'server/test/guards/runtime.guard.test.js';
    const ORDINARY = 'server/lib/a.test.js';
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    const ci = process.env.CI;
    const planLocal = (platformName, files) => {
      Object.defineProperty(process, 'platform', { ...platform, value: platformName });
      delete process.env.CI;
      try {
        return planPregateStages(planWith({ server: { mode: 'files', files, sources: [] } }), { options: DEFAULT_OPTIONS, downgraded: true }).stages;
      } finally {
        Object.defineProperty(process, 'platform', platform);
        if (ci === undefined) delete process.env.CI;
        else process.env.CI = ci;
      }
    };
    const selections = stages => stages.filter(stage => stage.suite === 'server')
      .map(({ name, sharedTestSlot, env }) => ({ name, sharedTestSlot, files: JSON.parse(env.CI_TEST_FILES) }));

    it('queues both selected aggregate guards in one slot stage and drops them from the later stage on macOS', () => {
      expect(selections(planLocal('darwin', [ORDINARY, RUNTIME_GUARD, REPO_GUARD]))).toEqual([
        { name: 'server structural guards', sharedTestSlot: true, files: [REPO_GUARD, RUNTIME_GUARD] },
        { name: 'server tests', sharedTestSlot: undefined, files: [ORDINARY] },
      ]);
    });

    it('queues only the aggregate guard a macOS plan selected', () => {
      expect(selections(planLocal('darwin', [ORDINARY, RUNTIME_GUARD]))).toEqual([
        { name: 'server structural guards', sharedTestSlot: true, files: [RUNTIME_GUARD] },
        { name: 'server tests', sharedTestSlot: undefined, files: [ORDINARY] },
      ]);
    });

    it('adds no guard stage when a macOS plan selects neither aggregate guard', () => {
      expect(selections(planLocal('darwin', [ORDINARY]))).toEqual([
        { name: 'server tests', sharedTestSlot: undefined, files: [ORDINARY] },
      ]);
    });

    it('keeps the aggregate guards in the ordinary stage off macOS', () => {
      expect(selections(planLocal('linux', [ORDINARY, RUNTIME_GUARD, REPO_GUARD]))).toEqual([
        { name: 'server tests', sharedTestSlot: undefined, files: [ORDINARY, RUNTIME_GUARD, REPO_GUARD] },
      ]);
    });
  });

  it.each(['related', 'full'])('runs shared guards before every costly %s stage without changing the broad selection', (mode) => {
    const tracked = ['server/lib/moduleSummaries.test.js', getAlwaysRunTests()[0], 'client/src/fooConventions.guard.test.js'];
    const plan = planWith({
      server: { mode, files: tracked.slice(0, 2), sources: ['server/lib/helper.js'] },
      client: { mode, files: tracked.slice(2), sources: [] },
      lint: { mode: 'full', files: [] },
      build: true, smoke: true, db: true, browser: { files: BROWSER_SUITES.slice(0, 1) },
    });
    const stages = resolvePlanStages(plan, { guardPlan: downgradeFullPlan(plan, tracked, ['server/lib/helper.js', 'client/src/App.jsx']) });
    // A full plan runs CI's shard split one shard per stage; related stays whole.
    const unit = (scope) => mode === 'full'
      ? Array.from({ length: FULL_SUITE_SHARDS[scope] }, (_, index) => `${scope} tests (shard ${index + 1}/${FULL_SUITE_SHARDS[scope]})`)
      : [`${scope} tests`];
    expect(stages.map(stage => stage.name)).toEqual([
      'hidden-content scan', 'repository hygiene', 'server structural guards', 'client structural guards',
      'client/server lint', 'workflow lint (actionlint)', ...unit('server'), ...unit('client'), 'client build',
      'boot smoke', 'browser suites', 'DB provision (portos_test)', 'DB suite (portos_test)',
    ]);
    for (const scope of ['server', 'client']) {
      for (const name of unit(scope)) {
        expect(stages.find(stage => stage.name === name).env).toMatchObject({
          CI_TEST_MODE: mode, CI_TEST_FILES: JSON.stringify(plan[scope].files), CI_TEST_SOURCES: JSON.stringify(plan[scope].sources),
        });
      }
    }
    expect(stages.filter(stage => stage.guard).flatMap(stage => stage.files).sort()).toEqual(tracked.sort());
  });
});

// These regressions need the actual CLI and Git, not mocked stage dispatch:
// a later Git state can hide an earlier addition, no-index uses exit 1 for
// success, and even a read-only `git status` can refresh the caller's index.
describe('pregate hidden-content invocation', () => {
  let scratch;
  let root;
  let base;
  let template;
  const trackedPath = 'docs/tracked note.md';
  const clean = '# Example\n';
  const hidden = `${clean}hidden: \u200B\n`;
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const write = (path, content) => writeFileSync(join(root, path), content);
  const run = (...args) => spawnSync(process.execPath, ['scripts/pregate.js', '--base', base, ...args], {
    cwd: root, encoding: 'utf8',
    env: { ...process.env, PATH: `${join(scratch, 'fake-bin')}${delimiter}${process.env.PATH}` },
  });
  const snapshot = () => ({
    status: git('--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all'),
    index: readFileSync(join(root, '.git', 'index')),
  });

  beforeAll(async () => {
    template = await makeGitSandbox({ prefix: 'portos-pregate-template-' });
    root = template.repo;
    scratch = template.scratch;
    git('config', 'core.hooksPath', join(scratch, 'empty-hooks'));
    git('config', 'core.excludesFile', join(scratch, 'empty-excludes'));
    // The missing-blob case deletes one loose object from the committed fixture.
    git('config', 'maintenance.auto', 'false');
    git('config', 'gc.auto', '0');
    // Copy the real builtin-only entrypoints so REPO_ROOT targets this fixture.
    // Docs-only changes select no test owners; full plans still have a native inventory.
    // Full local planning can also size a scoped server plan through the launcher.
    const { files: launcherModules } = staticImportClosure(join(REPO_ROOT, 'scripts/lib/testMemoRunner.js'));
    for (const path of new Set([
      'lib/gitMergeTree.js', 'scripts/pregate.js', 'scripts/checkNodeVersion.js', 'scripts/scan-diff-hidden-content.js', 'scripts/lib/githubActionsApi.js',
      'scripts/ci-test-plan.js', 'scripts/release-version-change.js', 'scripts/lib/moduleCatalog.js', 'scripts/ci-base-sha.js', 'server/lib/staticImportGraph.js',
      'scripts/lib/directInvocation.js', 'scripts/lib/serverLintSurface.js', 'scripts/lib/importReach.js', 'scripts/lib/moduleGraph.js', 'scripts/lib/ciPlanRules.js', 'server/lib/apiRouteCallerAllowlist.js', 'scripts/lib/ciPlanDependencies.js', 'scripts/lib/ciPlanOutput.js', 'scripts/lib/ciPlanInputs.js', 'scripts/lib/browserServedFiles.js', 'scripts/lib/workspaceTests.js', 'scripts/lib/browserFidelity.js', 'scripts/lib/browserTestProfiles.js', 'scripts/lib/githubOutput.js', 'scripts/lib/dbTestFiles.js', 'scripts/lib/guardScanners.js', ...TRACKED_FILES_FIXTURE,
      'scripts/lib/browserSuites.js', 'scripts/lib/sourceTokens.js', 'scripts/lib/workspaceDependencies.js', 'scripts/lib/pregateTreeStability.js', 'scripts/lib/pregateGitState.js', 'scripts/lib/pregateProcessGroup.js', 'scripts/lib/pregateStages.js', 'scripts/lib/pregateFocusedPlan.js', 'scripts/lib/guardBudget.js', 'scripts/lib/actionlint.js', 'scripts/run-actionlint.js', 'scripts/lib/cosWorkerBudget.js', 'scripts/vitestCiPool.js',
      'scripts/migrations/shippedPromptHistory.js', 'server/lib/aiToolkit/internal/windowsSafeSpawn.js',
      'server/lib/diffHiddenContentScan.js', 'server/lib/modelAbuseGuard.js',
      'server/lib/textUtils.js',
      'server/lib/workspaceTestCacheRoots.js',
      ...[...launcherModules].map((path) => toModuleKey(relative(REPO_ROOT, path))),
    ])) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      copyFileSync(join(REPO_ROOT, path), join(root, path));
    }
    write('scripts/repo-health-audit.js', 'export {};\n');
    // The real npm script and its Windows shim, so the harness exercises what `npm run pregate` runs.
    write('package.json', JSON.stringify({ type: 'module', scripts: { pregate: JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')).scripts.pregate } }) + '\n');
    copyFileSync(join(REPO_ROOT, 'exec.cmd'), join(root, 'exec.cmd'));
    write('.gitignore', 'node_modules\n/.cache/\n');
    for (const workspace of ['', 'client', 'server']) {
      mkdirSync(join(root, workspace, 'node_modules'), { recursive: true });
      write(join(workspace, 'package-lock.json'), JSON.stringify({ packages: { '': {} } }));
    }
    write('server/lib/bufferedSpawn.test.js', '// Native inventory fixture\n');
    // Keep the live restore closure resolvable so unrelated fixture edits do
    // not select the DB job through the planner's fail-closed path.
    mkdirSync(join(root, 'server/services'), { recursive: true });
    write('server/services/backupDatabaseDump.restore.live.test.js', '// Live restore inventory fixture\n');
    mkdirSync(join(root, 'docs'));
    write(trackedPath, clean);
    git('add', '--all');
    git('commit', '-qm', 'pregate fixture');
    base = git('rev-parse', 'HEAD');
  });

  beforeEach(async () => {
    scratch = mkdtempSync(join(tmpdir(), 'portos-pregate-cli-'));
    root = join(scratch, 'primary');
    // Clone the fully committed fixture, not the raw git template. Windows
    // otherwise repeats source copies, git add and git commit for every case.
    await cp(template.repo, root, { recursive: true });
    // The copied index still holds the template files' stat data. Refresh it
    // before the test snapshots its bytes, or the CLI's ordinary Git reads
    // appear to mutate the index even when they only notice the copy.
    git('update-index', '--refresh');
    base = git('rev-parse', 'HEAD');
  });

  afterEach(async () => {
    await destroyGitSandbox(scratch);
  });

  afterAll(async () => {
    if (template?.scratch) await destroyGitSandbox(template.scratch);
  });

  // Only cases that select Windows need its complete tracked inventory.
  // Putting it in the common template would also select unrelated guards.
  function prepareWindowsInventory() {
    for (const path of WINDOWS_CONTRACT_TESTS) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      write(path, '// Native inventory fixture\n');
    }
    git('add', '--all');
    git('commit', '-qm', 'native contract inventory fixture');
    base = git('rev-parse', 'HEAD');
  }

  function prepareGuardFixture({ browser = false } = {}) {
    // This fixture guard pins the catalog failure at the CLI boundary; the real
    // module-summary suite separately owns the complete header contract.
    write('server/lib/moduleSummaries.test.js', `
      import { appendFileSync, existsSync, readFileSync } from 'fs';
      appendFileSync('.cache/events', 'catalog\\n');
      if (existsSync('server/lib/helper.js') &&
          !readFileSync('server/lib/helper.js', 'utf8').startsWith('// ')) {
        throw new Error('Missing helper module summary');
      }
    `);
    write('server/lib/expensive.test.js', 'export {};\n');
    write('scripts/run-ci-tests.js', `
      import { appendFileSync } from 'fs';
      import { resolve } from 'path';
      import { pathToFileURL } from 'url';
      const files = JSON.parse(process.env.CI_TEST_FILES);
      appendFileSync('.cache/test-selections', JSON.stringify(files) + '\\n');
      if (process.env.PORTOS_PREGATE_REPO_GUARD_SLOT === '1') appendFileSync('.cache/slot-selections', JSON.stringify(files) + '\\n');
      const broad = process.env.CI_TEST_MODE !== 'files' || files.includes('server/lib/expensive.test.js');
      appendFileSync('.cache/events', JSON.stringify({ broad }) + '\\n');
      if (files.includes('server/lib/moduleSummaries.test.js')) {
        await import(pathToFileURL(resolve('server/lib/moduleSummaries.test.js')));
      }
    `);
    write('scripts/run-ci-lint.js', `
      import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'fs';
      appendFileSync('.cache/events', 'lint\\n');
      writeFileSync('.cache/lint-mode', process.env.CI_LINT_MODE);
      if (existsSync('.cache/mutate')) {
        writeFileSync('server/lib/helper.js', '// Helper.\\nexport const helper = 2;\\n');
        rmSync('server/lib/removed.js');
        const count = Number(readFileSync('.cache/mutate', 'utf8'));
        for (let index = 0; index < count; index++) {
          writeFileSync('server/lib/new-' + String(index).padStart(2, '0') + '.js', 'export {};\\n');
        }
      }
    `);
    write('scripts/smoke-boot.js', `
      import { appendFileSync } from 'fs';
      appendFileSync('.cache/events', 'smoke\\n');
    `);
    if (browser) {
      write(BROWSER_SUITES[0], 'export {};\n');
      write('scripts/lib/pregateResources.js', `
        import { writeFileSync } from 'fs';
        writeFileSync('.cache/probe-started', 'unexpected probe');
        throw new Error('Resource probe ran before structural refusal');
      `);
    }
    git('add', '--all');
    git('commit', '-qm', 'structural gate fixture');
    base = git('rev-parse', 'HEAD');
    mkdirSync(join(root, '.cache'), { recursive: true });
    write('.cache/events', '');
    write('server/lib/helper.js', 'export const helper = 1;\n');
    if (browser) write(BROWSER_SUITES[0], 'export const changed = true;\n');
  }

  it('runs the unreferenced-module gate before optional validation stages', () => {
    write('scripts/repo-health-audit.js', `
      if (JSON.stringify(process.argv.slice(2)) !== '["--section","hygiene","--fail-on","unreferenced"]') {
        process.exit(2);
      }
      console.log('fixture found an unreferenced module');
      process.exit(1);
    `);
    const result = run();
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('fixture found an unreferenced module');
    expect(result.stderr).toContain('repository hygiene failed');
  });

  it('enforces import growth against the selected base even when the old release ref is selected', () => {
    copyFileSync(join(REPO_ROOT, 'scripts/lib/importGrowth.js'), join(root, 'scripts/lib/importGrowth.js'));
    copyFileSync(join(REPO_ROOT, 'lib/guardCorpus.js'), join(root, 'lib/guardCorpus.js'));
    // Exercise the real guard in a child stage against a real Git base. Each
    // existing suite gains enough leaves to exceed the configured limit.
    const suiteCount = 1000;
    const leafNames = Array.from({ length: Math.floor(EXISTING_SUITE_GROWTH_LIMIT / suiteCount) + 1 }, (_, index) => `leaf-${index}.js`);
    const expectedGrowth = leafNames.length * suiteCount;
    write('server/lib/wide.js', 'export const wide = true;\n');
    for (let index = 0; index < suiteCount; index++) {
      write(`server/lib/fixture-${index}.test.js`, "import './wide.js';\n");
    }
    write('server/lib/importScoping.test.js', `
      import { appendFileSync } from 'fs';
      import { evaluateWorkingTreeImportGrowth, formatImportGrowthReport } from '../../scripts/lib/importGrowth.js';
      const report = evaluateWorkingTreeImportGrowth({ repoRoot: process.cwd() });
      appendFileSync('.cache/growth-results', JSON.stringify({ sha: process.env.CI_BASE_SHA, report }) + '\\n');
      if (!report.ok) throw new Error(formatImportGrowthReport(report));
    `);
    write('scripts/run-ci-tests.js', "await import('../server/lib/importScoping.test.js');\n");
    git('add', '--all');
    git('commit', '-qm', 'import growth stage fixture');
    base = git('rev-parse', 'HEAD');
    for (const ref of ['refs/remotes/origin/release', 'refs/remotes/origin/main']) git('update-ref', ref, base);
    mkdirSync(join(root, '.cache'), { recursive: true });
    const imports = leafNames.map(name => `import './${name}';`).join('\n');
    write('server/lib/wide.js', `${imports}\nexport const wide = true;\n`);
    for (const name of leafNames) write(`server/lib/${name}`, 'export const value = true;\n');
    const invoke = (ref) => spawnSync(process.execPath, ['scripts/pregate.js', '--base', ref, '--full',
      '--skip-lint', '--skip-db', '--skip-browser', '--skip-build', '--skip-smoke'], {
      cwd: root, encoding: 'utf8', env: { ...process.env, GITHUB_BASE_REF: '', GITHUB_EVENT_NAME: '', GITHUB_REF_NAME: '' },
    });
    const main = invoke('origin/main');
    expect(main.status, main.stdout).toBe(1);
    expect(main.stderr).toContain(`Existing-suite growth ${expectedGrowth} (limit ${EXISTING_SUITE_GROWTH_LIMIT})`);
    const release = invoke('origin/release');
    expect(release.status, release.stderr).toBe(1);
    expect(release.stderr).toContain(`Existing-suite growth ${expectedGrowth} (limit ${EXISTING_SUITE_GROWTH_LIMIT})`);
    const observations = readFileSync(join(root, '.cache/growth-results'), 'utf8').trim().split('\n').map(JSON.parse);
    expect(observations).toEqual(Array.from({ length: 2 }, () => ({
      sha: base, report: expect.objectContaining({ ok: false, existingSuiteGrowth: expectedGrowth }),
    })));
  });

  it('prints the selected guard, broad and browser stages without starting any process', () => {
    prepareGuardFixture({ browser: true });
    const result = run('--plan-only', '--full');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('Planning against');
    expect(result.stdout).toContain('changed file');
    expect(result.stdout).toContain('server structural guards');
    expect(result.stdout).toContain('server tests');
    expect(result.stdout).toContain('Browser suites: 1 selected');
    expect(readFileSync(join(root, '.cache/events'), 'utf8')).toBe('');
    expect(existsSync(join(root, '.cache/probe-started'))).toBe(false);
    expect(existsSync(join(root, '.cache/pregate'))).toBe(false);
  });

  // A structural refusal must precede both related-test dispatch and Chrome's prerequisite probe.
  it('refuses a missing helper module summary before broad tests or browser probes start', () => {
    prepareGuardFixture({ browser: true });
    const result = run('--skip-lint', '--full');
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Missing helper module summary');
    const events = readFileSync(join(root, '.cache/events'), 'utf8');
    expect(events).not.toContain('"broad":true');
    expect(existsSync(join(root, '.cache/probe-started'))).toBe(false);
    expect(result.stderr).toContain('server structural guards failed');
    expect(result.stdout).not.toContain('▶️ server tests');
    expect(result.stdout).not.toContain('▶️ browser suites');
    expect(result.stdout).not.toContain('Pregate passed');
  });

  it.each([0, 1, 21])('verifies tree stability after all full-plan stages (%i added files)', (added) => {
    prepareGuardFixture();
    write('server/lib/helper.js', '// Helper.\nexport const helper = 1;\n');
    write('server/lib/removed.js', 'export {};\n');
    if (added) write('.cache/mutate', String(added));
    const trace = join(root, '.cache/git-trace.jsonl');
    const result = spawnSync(process.execPath, ['scripts/pregate.js', '--base', base, '--full'], {
      cwd: root, encoding: 'utf8',
      env: { ...process.env, PATH: `${join(scratch, 'fake-bin')}${delimiter}${process.env.PATH}`, GIT_TRACE2_EVENT: trace },
    });
    expect(result.status, result.stderr).toBe(added ? 1 : 0);
    const snapshotDiffs = readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line))
      .filter(({ event, argv }) => event === 'start' && argv.includes('diff-tree') && !argv.includes('--stdin'));
    expect(snapshotDiffs).toHaveLength(added ? 1 : 0);
    if (added) {
      expect(result.stderr).toContain('The working tree changed while pregate ran');
      expect(result.stdout).not.toContain('Pregate passed');
      const paths = result.stderr.match(/^ {2}[ADM]\t.+$/gm);
      expect(paths).toHaveLength(Math.min(added + 2, 20));
      expect(paths).toContain('  M\tserver/lib/helper.js');
      expect(paths).toContain('  A\tserver/lib/new-00.js');
      if (added === 1) expect(paths).toContain('  D\tserver/lib/removed.js');
      else expect(result.stderr).toContain('\n  and 3 more\n');
    } else {
      expect(result.stdout).toContain('Pregate passed');
    }
    const events = readFileSync(join(root, '.cache/events'), 'utf8').trim().split('\n');
    expect(events.indexOf('catalog')).toBeLessThan(events.indexOf('lint'));
    expect(events.at(-1)).toBe('smoke');
    expect(events).toContain('{"broad":true}');
    expect(result.stdout).toContain('boot smoke passed');
  });

  it.each([false, true])('fails validation when a dirty file changes during focused selection (hash error: %s)', (hashError) => {
    prepareGuardFixture();
    write('server/lib/helper.js', '// Helper.\nexport const helper = 1;\n');
    const preload = `
      import fsPromises from 'node:fs/promises';
      import childProcess from 'node:child_process';
      import { writeFileSync } from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      const original = fsPromises.readFile;
      const execFileSync = childProcess.execFileSync;
      let edited = false;
      childProcess.execFileSync = (file, args, ...options) => {
        if (${hashError} && edited && file === 'git' && args[0] === 'add' && args[1] === '-A') {
          throw new Error('fixture cannot hash the final tree');
        }
        return execFileSync(file, args, ...options);
      };
      fsPromises.readFile = (path, ...args) => {
        if (!edited && path.endsWith('moduleSummaries.test.js')) {
          writeFileSync('server/lib/helper.js', '// Helper.\\nexport const helper = 2;\\n');
          edited = true;
        }
        return original(path, ...args);
      };
      syncBuiltinESMExports();
    `;
    const result = spawnSync(process.execPath, [
      '--import', `data:text/javascript,${encodeURIComponent(preload)}`, 'scripts/pregate.js', '--base', base,
    ], { cwd: root, encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(hashError ? 2 : 1);
    if (hashError) {
      expect(result.stderr).toContain('❌ Cannot verify working tree stability: fixture cannot hash the final tree\n');
      expect(result.stderr).not.toMatch(/^ {2}[ADM]\t/m);
    } else {
      expect(result.stderr).toContain('The working tree changed while pregate ran');
      expect(result.stderr).toContain('  M\tserver/lib/helper.js');
    }
    expect(result.stdout).toContain('server tests passed');
    expect(result.stdout).not.toContain('Pregate passed');
  });

  it.each(['tracked', 'untracked', 'missing'])('plans and runs Python changes with a %s contract', (contractState) => {
    prepareGuardFixture();
    rmSync(join(root, 'server/lib/helper.js'));
    const script = 'scripts/ml/sample_runner.py';
    const wrapper = 'server/lib/sampleRunner.test.js';
    const clientGuard = 'client/src/ui.guard.test.js';
    mkdirSync(join(root, 'scripts/ml'), { recursive: true });
    mkdirSync(join(root, 'client/src'), { recursive: true });
    write(script, 'VALUE = 1\n');
    write(clientGuard, 'export {};\n');
    // The basename appears inside a longer literal, where the generic
    // quoted-path selector would miss the tracked wrapper.
    const wrapperText = 'export const contract = "usage: sample_runner.py --help";\n';
    if (contractState === 'tracked') write(wrapper, wrapperText);
    git('add', '--all');
    git('commit', '-qm', 'python contract fixture');
    base = git('rev-parse', 'HEAD');
    write(script, 'VALUE = 2\n');
    if (contractState === 'untracked') write(wrapper, wrapperText);

    const result = run();
    expect(result.status, result.stderr).toBe(0);
    const selections = readFileSync(join(root, '.cache/test-selections'), 'utf8').trim().split('\n').flatMap(JSON.parse);
    if (contractState === 'missing') {
      expect(result.stdout).toContain(`python script with no parsing contract: ${script}`);
      expect(readFileSync(join(root, '.cache/lint-mode'), 'utf8')).toBe('full');
      expect(selections).toContain(clientGuard);
      return;
    }
    expect(result.stdout).toContain('python script parsing contracts');
    if (contractState === 'tracked') {
      expect(result.stdout).not.toContain('▶️ client/server lint');
    } else {
      expect(readFileSync(join(root, '.cache/lint-mode'), 'utf8')).toBe('files');
    }
    expect(result.stdout).not.toContain('▶️ client tests');
    expect(selections).toContain(wrapper);
    expect(selections).not.toContain(clientGuard);
  });

  it('runs each focused guard and test once without guard timing advisories', () => {
    prepareGuardFixture();
    for (const path of [
      'server/test/guards/modules.guard.test.js',
      'server/test/guards/repo.guard.test.js',
      'server/test/guards/runtime.guard.test.js',
      'scripts/ensure-deps.test.js',
      'scripts/ensure-deps.js',
      'scripts/generate-prompt-stage-call-sites.test.js',
    ]) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      write(path, 'export {};\n');
    }
    mkdirSync(join(root, 'client/src'));
    const clientGuard = 'client/src/ui.guard.test.js';
    const clientTest = 'client/src/helper.test.js';
    write(clientGuard, 'export {};\n');
    write(clientTest, 'export {};\n');
    write('server/lib/helper.js', '// Helper.\nexport const helper = 1;\n');
    write('scripts/ensure-deps.js', 'export {};\n');
    write('scripts/ensure-deps.js', `${readFileSync(join(root, 'scripts/ensure-deps.js'), 'utf8')} `);
    write('server/lib/expensive.test.js', 'export const serverFixture = true;\n');
    const slotGuards = ['server/test/guards/repo.guard.test.js', 'server/test/guards/runtime.guard.test.js'];
    const serverFiles = [
      'scripts/ensure-deps.test.js',
      'scripts/generate-prompt-stage-call-sites.test.js',
      'server/lib/expensive.test.js',
      'server/lib/moduleSummaries.test.js',
      'server/test/guards/modules.guard.test.js',
    ];
    const clientFiles = [clientTest, clientGuard];
    const sharedSlot = process.platform === 'darwin' && !process.env.CI;
    const expectedSelections = sharedSlot
      ? [slotGuards, serverFiles, clientFiles]
      : [[...serverFiles, ...slotGuards], clientFiles];
    const expectedStages = ['hidden-content scan', 'repository hygiene'];
    if (sharedSlot) expectedStages.push('server structural guards');
    expectedStages.push('client/server lint', 'server tests', 'client tests');

    for (let runNumber = 1; runNumber <= 2; runNumber += 1) {
      const result = run();
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain(`Pregate passed: ${expectedStages.join(', ')}.`);
      expect(result.stdout).not.toContain('🐢');
      const selections = readFileSync(join(root, '.cache/test-selections'), 'utf8').trim().split('\n').map(JSON.parse);
      expect(selections).toHaveLength(expectedSelections.length * runNumber);
      expect(selections.slice(-expectedSelections.length).map(files => files.sort())).toEqual(
        expectedSelections.map(files => files.toSorted()),
      );
      const slotSelections = sharedSlot
        ? readFileSync(join(root, '.cache/slot-selections'), 'utf8').trim().split('\n').map(JSON.parse)
        : [];
      expect(slotSelections).toEqual(sharedSlot ? Array.from({ length: runNumber }, () => slotGuards) : []);
      const events = readFileSync(join(root, '.cache/events'), 'utf8').trim().split('\n');
      expect(events.filter(event => event === 'catalog')).toHaveLength(runNumber);
      expect(events.filter(event => event === 'lint')).toHaveLength(runNumber);
    }
  });

  it.each([false, true])('keeps focused Git work bounded and reserves the planner subprocess for full mode (dirty: %s)', (dirty) => {
    git('update-ref', 'refs/remotes/origin/development', base);
    git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/development');
    mkdirSync(join(root, 'client/src'), { recursive: true });
    write('client/src/example.js', 'export const example = true;\n');
    git('add', 'client/src/example.js');
    git('commit', '-qm', 'focused source change');
    if (dirty) {
      write(trackedPath, `${clean}worktree change\n`);
      write('docs/untracked note.md', '# Untracked\n');
    }
    const preload = `
      import childProcess from 'node:child_process';
      import { syncBuiltinESMExports } from 'node:module';
      for (const name of ['execFileSync', 'spawnSync']) {
        const original = childProcess[name];
        childProcess[name] = (command, args, options) => {
          if (command === 'git') console.log('fixture-git ' + args[0]);
          if (command === process.execPath && args[0]?.endsWith('ci-test-plan.js')) console.log('fixture-planner');
          return original(command, args, options);
        };
      }
      syncBuiltinESMExports();
    `;
    const invoke = (...args) => spawnSync(process.execPath, [
      '--import', `data:text/javascript,${encodeURIComponent(preload)}`, 'scripts/pregate.js', '--skip-lint', ...args,
    ], { cwd: root, encoding: 'utf8' });
    const focused = invoke();
    expect(focused.status, focused.stderr).toBe(0);
    expect(focused.stdout).toContain('Planning against origin/development');
    expect(focused.stdout).not.toContain('fixture-planner');
    const gitCommands = focused.stdout.split('\n').filter(line => line.startsWith('fixture-git '));
    expect(gitCommands).toHaveLength(dirty ? 7 : 5);
    expect(gitCommands.filter(cmd => cmd === 'fixture-git grep')).toHaveLength(1);
    expect(gitCommands).not.toContain('fixture-git check-attr');
    expect(gitCommands.filter(cmd => cmd === 'fixture-git write-tree')).toHaveLength(dirty ? 1 : 0);
    git('add', '-A');
    const tree = git('write-tree').slice(0, 12);
    const head = git('rev-parse', 'HEAD').slice(0, 9);
    expect(focused.stdout).toContain(`Validating working tree ${tree} at HEAD ${head}.`);
    expect(focused.stdout).toContain('Pregate passed');
    const full = invoke('--full', '--plan-only');
    expect(full.status, full.stderr).toBe(0);
    expect(full.stdout).toContain('fixture-planner');
  });

  it.each([false, true])('keeps both import hops with tracked and dirty paths (grep failure: %s)', (grepFailure) => {
    prepareGuardFixture();
    const direct = 'server/lib/direct consumer.test.js';
    const modified = 'server/lib/modified consumer.test.js';
    const modifiedModule = 'server/lib/modified consumer.js';
    const indirect = 'server/lib/indirect consumer.test.js';
    const untrackedConsumer = 'server/lib/untracked consumer.test.js';
    write('server/lib/helper.js', '// Helper.\nexport const helper = 1;\n');
    write(direct, "import './helper.js';\n");
    write(modifiedModule, 'export {};\n');
    write(modified, "import './modified consumer.js';\n");
    write('server/lib/bridge.js', "import './helper.js';\n");
    write(indirect, "import './bridge.js';\n");
    write(untrackedConsumer, "import './untracked.js';\n");
    write('server/lib/unrelated.test.js', 'export {};\n');
    git('add', '--all');
    git('commit', '-qm', 'import inventory fixture');
    base = git('rev-parse', 'HEAD');
    write('server/lib/helper.js', '// Helper.\nexport const helper = 2;\n');
    write(modifiedModule, "import './helper.js';\n");
    write('server/lib/untracked.js', "import './helper.js';\n");
    const preload = `
      import childProcess from 'node:child_process';
      import fsPromises from 'node:fs/promises';
      import { syncBuiltinESMExports } from 'node:module';
      const { spawnSync } = childProcess;
      const { readFile } = fsPromises;
      childProcess.spawnSync = (command, args, ...options) => {
        if (command === 'git' && args[0] === 'grep' && ${grepFailure}) return { status: 128 };
        return spawnSync(command, args, ...options);
      };
      fsPromises.readFile = (path, ...args) => {
        if (path.endsWith('unrelated.test.js')) console.log('fixture-unrelated-read');
        return readFile(path, ...args);
      };
      syncBuiltinESMExports();
    `;
    const result = spawnSync(process.execPath, [
      '--import', `data:text/javascript,${encodeURIComponent(preload)}`, 'scripts/pregate.js', '--base', base, '--skip-lint',
    ], { cwd: root, encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
    const selected = readFileSync(join(root, '.cache/test-selections'), 'utf8').trim().split('\n').flatMap(JSON.parse);
    expect(selected.sort()).toEqual([direct, indirect, 'server/lib/moduleSummaries.test.js', modified, untrackedConsumer].sort());
    expect(result.stdout.includes('fixture-unrelated-read')).toBe(grepFailure);
  });

  it('probes actionlint and shellcheck once through planning and stage execution', () => {
    prepareGuardFixture();
    write('server/lib/helper.js', '// Helper.\nexport const helper = 1;\n');
    mkdirSync(join(root, '.github/workflows'), { recursive: true });
    const workflow = '.github/workflows/fixture.yml';
    write(workflow, 'name: Fixture\n');
    const preload = `
      import childProcess from 'node:child_process';
      import { appendFileSync } from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      const { spawnSync } = childProcess;
      childProcess.spawnSync = (command, args, ...options) => {
        if (command === 'fixture-actionlint' || command === 'shellcheck') {
          appendFileSync('.cache/actionlint-calls', JSON.stringify([command, ...args]) + '\\n');
          return { status: 0, stdout: '1.7.12\\n' };
        }
        return spawnSync(command, args, ...options);
      };
      syncBuiltinESMExports();
    `;
    const result = spawnSync(process.execPath, ['scripts/pregate.js', '--base', base], {
      cwd: root, encoding: 'utf8', env: {
        ...process.env, ACTIONLINT_BIN: 'fixture-actionlint',
        NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(preload)}`,
      },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('workflow lint (actionlint) passed');
    expect(readFileSync(join(root, '.cache/actionlint-calls'), 'utf8').trim().split('\n').map(JSON.parse)).toEqual([
      ['fixture-actionlint', '-version'], ['shellcheck', '--version'], ['fixture-actionlint', workflow],
    ]);
  });

  // Exercise the real branch and working-tree inventory before stage dispatch.
  // Pregate can provision fresh links (#16802) without repairing the source install.
  it.each(['matching', 'stale', 'stale-with-lock-edit', 'stale-with-manifest-edit',
    'missing-package', 'unreadable-package', 'dangling', 'missing-link', 'unlinked'])(
    'checks %s linked dependencies read-only before executing stages', (state) => {
      // The server lockfile selects the native Windows job.
      prepareWindowsInventory();
      const lock = version => JSON.stringify({ packages: {
        '': {}, 'node_modules/express': { version },
        'node_modules/optional-platform-package': { version: '1.0.0', optional: true },
      } });
      write('server/package-lock.json', lock('5.3.0'));
      // The linker only visits workspaces that have a manifest.
      write('server/package.json', '{}');
      git('add', 'server/package.json', 'server/package-lock.json');
      git('commit', '-qm', 'commit workspace dependency baseline');
      base = git('rev-parse', 'HEAD');

      const worktree = join(scratch, 'linked-worktree');
      git('worktree', 'add', '--detach', worktree, base);
      root = worktree;
      for (const workspace of ['', 'client', 'server']) mkdirSync(join(root, workspace, 'node_modules'), { recursive: true });
      const shared = join(scratch, 'primary', 'server', 'node_modules');
      const autoLinks = ['missing-link', 'unlinked'].includes(state);
      const stale = state.startsWith('stale');
      // The sandbox copies only pregate's builtin-only entrypoints, so the
      // linker entrypoint delegates to the real worktreeManager module.
      write('scripts/link-worktree-deps.js', `import { linkWorktreeDependencies } from ${JSON.stringify(pathToFileURL(join(REPO_ROOT, 'server/services/worktreeManager.js')).href)};
await linkWorktreeDependencies(process.argv[2], process.argv[3]);\n`);
      const installed = join(shared, 'express', 'package.json');
      const modules = join(root, 'server', 'node_modules');
      mkdirSync(dirname(installed), { recursive: true });
      writeFileSync(installed, state === 'unreadable-package' ? '{broken' : JSON.stringify({ version: stale ? '5.2.1' : '5.3.0' }));
      if (state === 'missing-package') rmSync(installed);
      mkdirSync(join(scratch, 'source'));
      const sourceReceipt = join(scratch, 'source', 'deps-hashes.json');
      writeFileSync(sourceReceipt, '{"server":"legacy"}');
      writeFileSync(join(shared, '.package-lock.json'), '{"packages":{"node_modules/express":{"version":"5.3.0"}}}');
      const sourceSnapshot = () => Object.fromEntries([installed, join(shared, '.package-lock.json'), sourceReceipt]
        .map(path => [path, existsSync(path) ? readFileSync(path, 'utf8') : null]));
      const before = sourceSnapshot();
      const fakeBin = join(scratch, 'fake-bin');
      mkdirSync(fakeBin);
      writeFileSync(join(fakeBin, 'npm'), '#!/usr/bin/env node\nrequire("fs").writeFileSync("unexpected-npm", "called");', { mode: 0o755 });
      writeFileSync(join(fakeBin, 'npm.cmd'), '@node "%~dp0npm" %*\r\n');
      rmSync(modules, { recursive: true });
      const target = state === 'dangling' ? join(scratch, 'absent-deps') : shared;
      if (state === 'unlinked') mkdirSync(join(modules, '.cache'), { recursive: true });
      else if (state !== 'missing-link') symlinkSync(target, modules, process.platform === 'win32' ? 'junction' : 'dir');
      if (state === 'stale-with-lock-edit') {
        write('server/package-lock.json', lock('5.3.1'));
        git('add', 'server/package-lock.json');
        git('commit', '-qm', 'change server lockfile');
      }
      if (state === 'stale-with-manifest-edit') write('server/package.json', '{"dependencies":{"express":"^5.3.0"}}');
      const focusedTest = 'server/lib/bufferedSpawn.test.js';
      write(focusedTest, '// Changed test fixture\n');
      // Changing scripts selects full lint. Record each stage independently.
      for (const name of ['run-ci-lint.js', 'run-actionlint.js', 'run-ci-tests.js', 'ensure-deps.js']) {
        write(`scripts/${name}`, `import { mkdirSync, appendFileSync } from 'fs';
          mkdirSync('.cache', { recursive: true });
          appendFileSync('.cache/stages', '${name}\\n');
          if (process.env.CI_TEST_MODE) console.log('fixture-tests', process.env.CI_TEST_MODE, process.env.CI_TEST_FILES);`);
      }
      const result = run();
      const stagesPath = join(root, '.cache/stages');
      if (state === 'matching' || state === 'stale' || autoLinks) {
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout.includes('Linked worktree dependencies from the primary checkout')).toBe(autoLinks);
        const stages = readFileSync(stagesPath, 'utf8').trim().split('\n');
        expect(stages).toContain('run-ci-lint.js');
        expect(stages).toContain('run-ci-tests.js');
        expect(stages).not.toContain('ensure-deps.js');
        if (stale) {
          expect(result.stdout).toContain('Linked dependency version drift; continuing');
          expect(result.stdout).toContain('expected 5.3.0, installed 5.2.1');
          expect(result.stdout).not.toContain('Dependency consistency preflight passed');
          expect(result.stdout).toMatch(/^fixture-tests files .*$/m);
          expect(result.stdout).toContain(focusedTest);
          expect(result.stdout).toContain('server tests passed');
        } else {
          expect(result.stdout).toContain('Dependency consistency preflight passed');
        }
      } else {
        expect(result.status).toBe(1);
        expect(result.stderr).toContain('Dependency consistency preflight failed');
        const needsLink = state === 'dangling';
        expect(result.stderr).toContain('server (linked node_modules)');
        if (needsLink) expect(result.stderr).toContain('Re-link with: node scripts/link-worktree-deps.js');
        else {
          expect(result.stderr).toContain('owning source checkout');
          expect(result.stderr).toContain('separate clone with its own locked installs');
          expect(result.stderr).toContain('Never run npm install/ci through worktree links');
          expect(result.stderr).not.toContain('missing or unlinked');
          expect(result.stderr).not.toContain('Re-link with:');
        }
        const diagnostic = {
          'stale-with-lock-edit': 'expected 5.3.1, installed 5.2.1',
          'stale-with-manifest-edit': 'expected 5.3.0, installed 5.2.1',
          'missing-package': 'missing package.json (ENOENT)',
          'unreadable-package': 'unreadable package.json (invalid JSON)',
          dangling: 'linked target unavailable',
        }[state];
        expect(result.stderr).toContain(diagnostic);
        expect(existsSync(stagesPath)).toBe(false);
      }
      expect(lstatSync(modules).isSymbolicLink()).toBe(true);
      expect(sourceSnapshot()).toEqual(before);
      expect(existsSync(join(root, 'unexpected-npm'))).toBe(false);
      expect(readFileSync(sourceReceipt, 'utf8')).toBe('{"server":"legacy"}');
      if (state === 'dangling') expect(existsSync(target)).toBe(false);
    },
  );

  it('falls back to origin/main when the remote default ref is unset', () => {
    git('update-ref', 'refs/remotes/origin/main', base);
    const preload = `
      import childProcess from 'node:child_process';
      import { syncBuiltinESMExports } from 'node:module';
      const original = childProcess.spawnSync;
      childProcess.spawnSync = (command, args, options) => {
        if (command !== 'git' || !args.includes('refs/remotes/origin/HEAD')) return original(command, args, options);
        const result = original(command, args.slice(0, 8), options);
        return { ...result, status: 128 };
      };
      syncBuiltinESMExports();
    `;
    const result = spawnSync(process.execPath, [
      '--import', `data:text/javascript,${encodeURIComponent(preload)}`, 'scripts/pregate.js', '--plan-only',
    ], { cwd: root, encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('Planning against origin/main');
  });

  it('combines committed and worktree changes while keeping staged path membership', () => {
    const committed = 'docs/committed.md';
    const staged = 'docs/staged add.md';
    const intent = 'docs/intent.md';
    const untracked = 'docs/untracked.md';
    write(committed, '# Committed\n');
    git('add', committed);
    git('commit', '-qm', 'branch change');
    git('rm', trackedPath);
    write(trackedPath, clean); // A staged deletion can have untracked content at the same path.
    write(staged, '# Staged\n');
    git('add', staged);
    write(intent, '# Intent to add\n');
    git('add', '-N', intent);
    write(untracked, '# Untracked\n');

    const inputs = collectPregateInputs(base, git('rev-parse', 'HEAD^{tree}'), { cwd: root });
    expect(inputs.changedFiles.filter(path => path.startsWith('docs/'))).toEqual(
      [committed, staged, intent, untracked, trackedPath].sort(),
    );
    expect(inputs.trackedFiles.filter(path => path.startsWith('docs/'))).toEqual([committed, staged, intent].sort());
  });

  it('does not link or check dependencies for --plan-only, even in a bare worktree', () => {
    const worktree = join(scratch, 'plan-only-worktree');
    git('worktree', 'add', '--detach', worktree, base);
    root = worktree;
    const result = run('--plan-only');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toContain('Linked worktree dependencies');
    expect(existsSync(join(root, 'server', 'node_modules'))).toBe(false);
  });

  it('diagnoses a production-only install before spawning development checks', () => {
    prepareWindowsInventory();
    write('server/package-lock.json', JSON.stringify({ packages: {
      '': {}, 'node_modules/vitest': { version: '5.0.4', dev: true },
    } }));
    write('scripts/run-ci-tests.js', 'throw new Error("unexpected test stage");');
    const result = run();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('node_modules/vitest: missing package.json');
    expect(result.stderr).toContain('pregate requires development dependencies (--include=dev)');
    expect(result.stderr).not.toContain('unexpected test stage');
  });

  it('refuses missing and unreadable lock evidence rather than calling it a match', () => {
    rmSync(join(root, 'client', 'package-lock.json'));
    write('server/package-lock.json', '{invalid');
    const result = run();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('client (owned node_modules)');
    expect(result.stderr).toContain('package-lock.json missing (ENOENT)');
    expect(result.stderr).toContain('server (owned node_modules)');
    expect(result.stderr).toContain('package-lock.json unreadable (invalid JSON)');
  });

  it.each(['committed', 'staged', 'unstaged', 'untracked'])(
    'rejects %s hidden content without changing files or staging state', (state) => {
      const path = state === 'untracked' ? 'docs/untracked note.md' : trackedPath;
      write(path, hidden);
      if (state === 'committed' || state === 'staged') git('add', '--', path);
      if (state === 'committed') git('commit', '-qm', 'hidden fixture');
      // A clean worktree must not conceal the staged or committed addition.
      if (state === 'committed' || state === 'staged') write(path, clean);
      const before = snapshot();
      const contents = readFileSync(join(root, path));
      const result = run('--skip-lint');
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain(`${path}:2 — hidden-unicode:`);
      expect(result.stdout).not.toContain('Pregate passed');
      expect(snapshot()).toEqual(before);
      expect(readFileSync(join(root, path))).toEqual(contents);

      if (state === 'committed') {
        const ci = spawnSync(process.execPath, ['scripts/scan-diff-hidden-content.js', '--base', base], {
          cwd: root, encoding: 'utf8',
        });
        expect(ci.status).toBe(1);
        expect(result.stderr).toContain(ci.stderr.trim());
      }
    },
  );

  it.skipIf(process.platform !== 'darwin')('queues test stages across worktrees and cancels an individual waiter', async () => {
    const testPath = 'server/test/guards/repo.guard.test.js';
    const runtimeGuard = 'server/test/guards/runtime.guard.test.js';
    const otherTest = 'server/lib/apiRouteParity.test.js';
    write('scripts/scan-diff-hidden-content.js', 'export {};\n');
    write('scripts/run-ci-tests.js', `
      const files = JSON.parse(process.env.CI_TEST_FILES);
      const repoGuardSelected = files.includes(${JSON.stringify(testPath)}) || files.includes(${JSON.stringify(runtimeGuard)});
      if (repoGuardSelected !== (process.env.PORTOS_PREGATE_REPO_GUARD_SLOT === '1')) {
        throw new Error('Shared guard slot marker did not match the selection');
      }
      console.log('fixture test stage entered', files.join(','));
      if (repoGuardSelected && process.env.FIXTURE_HOLD_TEST_SLOT === '1') process.stdin.resume();
    `);
    mkdirSync(dirname(join(root, testPath)), { recursive: true });
    write(testPath, '// Shared test selection fixture\n');
    write(runtimeGuard, '// Shared runtime guard selection fixture\n');
    write(otherTest, '// Always-run test selection fixture\n');
    git('add', '--all');
    git('commit', '-qm', 'shared test slot fixture');
    base = git('rev-parse', 'HEAD');
    const linked = join(scratch, 'linked-worktree');
    git('worktree', 'add', '--detach', linked, 'HEAD');
    for (const workspace of ['', 'client', 'server']) {
      mkdirSync(join(linked, workspace, 'node_modules'));
    }

    const runs = [];
    const start = (cwd, hold = false) => {
      const env = { ...process.env, FIXTURE_HOLD_TEST_SLOT: hold ? '1' : '0' };
      delete env.CI;
      const child = spawn(process.execPath, ['scripts/pregate.js', '--base', base, '--skip-lint'], {
        cwd, env, stdio: ['pipe', 'pipe', 'pipe'],
      });
      let output = '';
      child.stdout.on('data', data => { output += data; });
      child.stderr.on('data', data => { output += data; });
      const closed = new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('close', (status, signal) => resolve({ status, signal }));
      });
      const run = { child, closed, output: () => output };
      runs.push(run);
      return run;
    };
    const entered = 'fixture test stage entered';
    const waiting = 'waiting for the shared local test slot';
    const first = start(root, true);
    try {
      await expect.poll(first.output, { timeout: 10000 }).toContain(entered);
      const cancelled = start(linked);
      await expect.poll(cancelled.output, { timeout: 10000 }).toContain(waiting);
      cancelled.child.kill('SIGTERM');
      expect(await cancelled.closed).toEqual({ status: null, signal: 'SIGTERM' });
      expect(cancelled.output()).not.toContain(entered);

      const next = start(linked);
      await expect.poll(next.output, { timeout: 10000 }).toContain(waiting);
      expect(next.output()).not.toContain(entered);
      first.child.stdin.end();
      expect(await first.closed).toEqual({ status: 0, signal: null });
      expect(await next.closed).toEqual({ status: 0, signal: null });
      expect(next.output()).toContain(entered);
      const selections = next.output().split('\n').filter(line => line.startsWith(entered));
      expect(selections).toEqual([`${entered} ${testPath},${runtimeGuard}`, `${entered} ${otherTest}`]);
      expect(next.output()).toContain('Pregate passed');
    } finally {
      for (const { child } of runs) {
        child.stdin.end();
        child.kill('SIGTERM');
      }
      await Promise.allSettled(runs.map(({ closed }) => closed));
    }
  });

  // Only the fixture-owned scan process is signaled; no real test runner starts.
  it.skipIf(process.platform === 'win32')('attributes owner cancellation to its active stage and preserves SIGTERM', async () => {
    write('scripts/scan-diff-hidden-content.js', `
      console.log('fixture-stage-ready');
      setInterval(() => {}, 1000);
    `);
    const runner = spawn(process.execPath, ['scripts/pregate.js', '--base', base, '--skip-lint'], {
      cwd: root, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    runner.stderr.on('data', (data) => { stderr += data; });
    runner.stdout.on('data', (data) => {
      stdout += data;
      if (stdout.includes('fixture-stage-ready')) runner.kill('SIGTERM');
    });
    try {
      const result = await new Promise((resolve, reject) => {
        runner.once('error', reject);
        runner.once('close', (status, signal) => resolve({ status, signal }));
      });
      expect(result).toEqual({ status: null, signal: 'SIGTERM' });
      expect(stderr).toContain(`Pregate incomplete: stage="hidden-content scan" owner_pid=${runner.pid}`);
      expect(stderr).toMatch(/child_pid=\d+ received_signal=SIGTERM/);
      expect(stdout).not.toContain('Pregate passed');
    } finally {
      runner.kill('SIGKILL');
    }
  });

  // #12641/#12670: a Ctrl-C reaches pregate from the terminal group AND from
  // npm's forwarding; the duplicate used to kill pregate before it signalled the
  // stage, orphaning the runner. A group SIGTERM also kills the `sh -c` wrapper
  // npm runs the script under (dash on Linux does not always exec its last
  // command), and npm exits the moment that wrapper dies. The simulated shell
  // below never execs on its own, so only the script's own `exec` keeps the
  // wrapper out of the way. The fixture stage mirrors run-ci-tests.js: a
  // launcher that settles its own separately grouped child on a signal, plus
  // an in-group descendant that ignores signals and keeps writing.
  it.skipIf(process.platform === 'win32').each(['SIGINT', 'SIGTERM'])('settles every owned stage process before npm exits on a group %s', async (signal) => {
    const heartbeat = join(scratch, 'heartbeat');
    write('scripts/scan-diff-hidden-content.js', `
      import { spawn } from 'child_process';
      import { existsSync } from 'fs';
      const straggler = spawn(process.execPath, ['-e', "process.on('SIGINT', () => {}); process.on('SIGTERM', () => {});"
        + " setInterval(() => require('fs').appendFileSync(process.env.FIXTURE_HEARTBEAT, '.'), 10);"], { stdio: 'ignore' });
      const launched = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: true });
      const settle = () => {
        process.kill(-launched.pid, 'SIGKILL');
        launched.once('exit', () => setTimeout(() => process.exit(1), 100));
      };
      process.on('SIGINT', settle);
      process.on('SIGTERM', settle);
      // Ready only once the straggler is provably writing.
      const ready = setInterval(() => {
        if (!existsSync(process.env.FIXTURE_HEARTBEAT)) return;
        clearInterval(ready);
        console.log('fixture-stage-ready ' + JSON.stringify([process.ppid, process.pid, straggler.pid, launched.pid]));
      }, 10);
      setInterval(() => {}, 1000);
    `);
    const unrelated = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: true });
    const nonExecShell = join(scratch, 'non-exec-shell');
    writeFileSync(nonExecShell, '#!/bin/sh\nexec /bin/sh "$1" "$2 ; :"\n', { mode: 0o755 });
    const npm = spawn('npm', ['run', 'pregate', '--', '--base', base, '--skip-lint'], {
      cwd: root, stdio: ['ignore', 'pipe', 'pipe'], detached: true,
      env: { ...process.env, FIXTURE_HEARTBEAT: heartbeat, npm_config_script_shell: nonExecShell },
    });
    const alive = (pid) => {
      try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
    };
    let pregatePid = null;
    let owned = [];
    let stdout = '';
    let stderr = '';
    npm.stderr.on('data', (data) => { stderr += data; });
    npm.stdout.on('data', (data) => {
      stdout += data;
      const ready = /fixture-stage-ready (\[[\d,]+\])/.exec(stdout);
      if (ready && owned.length === 0) {
        [pregatePid, ...owned] = JSON.parse(ready[1]);
        // Ctrl-C reaches the whole foreground group: npm and pregate alike.
        process.kill(-npm.pid, signal);
      }
    });
    try {
      const closed = new Promise((resolve) => npm.once('close', resolve));
      const result = await new Promise((resolve, reject) => {
        npm.once('error', reject);
        npm.once('exit', (status, exitSignal) => resolve({ status, signal: exitSignal }));
      });
      // The boundary is npm's own exit: nothing pregate owns may outlive it.
      expect(alive(pregatePid)).toBe(false);
      expect(owned).toHaveLength(3);
      expect(owned.filter(alive)).toEqual([]);
      // Output is read after `close`, which a survivor holding the pipes would delay.
      await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 5000))]);
      expect(result.status === null ? result.signal : result.status).not.toBe(0);
      expect(stderr).toMatch(new RegExp(`stage="hidden-content scan" owner_pid=${pregatePid} child_pid=${owned[0]} received_signal=${signal}`));
      expect(stderr).toContain(`stage="hidden-content scan" cancelled by ${signal}; its process group has exited.`);
      expect(stdout).not.toContain('Pregate passed');
      const written = readFileSync(heartbeat, 'utf8').length;
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(readFileSync(heartbeat, 'utf8').length).toBe(written);
      expect(alive(unrelated.pid)).toBe(true);
    } finally {
      for (const pid of [npm.pid, unrelated.pid, ...owned].filter(Boolean)) {
        try { process.kill(-pid, 'SIGKILL'); } catch { /* not a live group */ }
        try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
      }
    }
  });

  // #13458: replay the kernel's exit/signal crossing at the CLI boundary.
  // Only an actually absent group gets the injected refusal; the subsequent
  // probe must still go to the kernel before the stage is reported as passed.
  it.skipIf(process.platform === 'win32')('verifies exact group absence after an exit-crossing EPERM', () => {
    const preload = join(scratch, 'exit-crossing.cjs');
    writeFileSync(preload, `
      const kill = process.kill.bind(process);
      process.kill = (pid, signal) => {
        if (pid < 0 && signal === 'SIGKILL') {
          try { kill(pid, 0); } catch (error) {
            if (error.code !== 'ESRCH') throw error;
            console.log('fixture-exit-crossing pgid=' + -pid);
            throw Object.assign(new Error('exit crossing'), { code: 'EPERM' });
          }
        }
        return kill(pid, signal);
      };
    `);
    write(trackedPath, `${clean}updated\n`);
    const result = spawnSync(process.execPath, ['--require', preload, 'scripts/pregate.js', '--base', base, '--skip-lint'], {
      cwd: root, encoding: 'utf8',
    });
    expect(result.stdout).toMatch(/fixture-exit-crossing pgid=\d+/);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('Pregate passed');
    expect(result.stdout).toContain('hidden-content scan passed');
  });

  // run-ci-tests.js leaves npm and Vitest in pregate's stage group, so pregate
  // owns them on every exit path, not only on cancellation.
  it.skipIf(process.platform === 'win32')('kills a descendant still running in the stage group after the stage exits', () => {
    const marker = join(scratch, 'straggler-pid');
    write('scripts/scan-diff-hidden-content.js', `
      import { spawn } from 'child_process';
      import { writeFileSync } from 'fs';
      const straggler = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"], { stdio: 'ignore' });
      writeFileSync(${JSON.stringify(marker)}, String(straggler.pid));
      setTimeout(() => process.exit(0), 200);
    `);
    const result = run('--skip-lint');
    const pid = Number(readFileSync(marker, 'utf8'));
    let alive = true;
    try { process.kill(pid, 0); } catch (error) { alive = error.code !== 'ESRCH'; }
    if (alive) process.kill(pid, 'SIGKILL');
    expect(alive).toBe(false);
    // Later stages are not fixtures here; only the scan stage's outcome matters.
    expect(result.stdout).toContain('hidden-content scan passed');
    expect(result.stderr).toContain('Stage "hidden-content scan" exited before its process group settled; verified group exit.');
  });

  // #12833: a stage's exit status is its only verdict; a failing provisioning
  // command must never be reported as passed.
  it('reports a stage that exits non-zero as failed and ends with its status', () => {
    write('scripts/scan-diff-hidden-content.js', "console.error('fixture provisioning failure'); process.exit(3);\n");
    const result = run('--skip-lint');
    expect(result.status).toBe(3);
    expect(result.stderr).toContain('hidden-content scan failed after');
    expect(result.stdout).not.toContain('Pregate passed');
    expect(result.stdout).not.toContain('hidden-content scan passed');
    expect(result.stderr).not.toContain('Receipt:');
    expect(existsSync(join(root, '.cache/pregate'))).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('reports cancellation between stages with the signal status', () => {
    prepareGuardFixture();
    write('server/lib/helper.js', '// Helper.\nexport const helper = 1;\n');
    // Deliver the signal event at the completed-stage boundary so it cannot
    // race with the next child spawn. Pregate re-raises the real signal on exit.
    const preload = `
      const log = console.log;
      console.log = (...args) => {
        log(...args);
        if (args[0]?.startsWith('✔️ hidden-content scan passed')) process.emit('SIGTERM');
      };
    `;
    const result = spawnSync(process.execPath, [
      '--import', `data:text/javascript,${encodeURIComponent(preload)}`, 'scripts/pregate.js', '--base', base, '--full',
    ], { cwd: root, encoding: 'utf8' });
    expect(result.signal).toBe('SIGTERM');
    expect(result.stderr).toMatch(/Pregate incomplete: owner_pid=\d+ received_signal=SIGTERM between stages/);
    expect(result.stderr).toContain('cancelled by SIGTERM before every stage ran.');
    expect(result.stdout).not.toContain('▶️ server structural guards');
    expect(result.stdout).not.toContain('Pregate passed');
    expect(existsSync(join(root, '.cache/pregate'))).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('reports a stage child signal as incomplete rather than an ordinary assertion failure', () => {
    write('scripts/scan-diff-hidden-content.js', "process.kill(process.pid, 'SIGTERM');\n");
    const result = run('--skip-lint');
    expect(result.status).toBe(143);
    expect(result.stderr).toMatch(/Pregate incomplete: stage="hidden-content scan" owner_pid=\d+ child_pid=\d+ child_signal=SIGTERM/);
    expect(result.stderr).not.toContain('failed — fix it');
    expect(result.stdout).not.toContain('Pregate passed');
  });

  it.skipIf(process.platform === 'win32')('reports a stage that cannot be spawned as failed with exit 1', () => {
    const preload = join(scratch, 'spawn-error.cjs');
    writeFileSync(preload, `
      const cp = require('child_process');
      const spawn = cp.spawn;
      cp.spawn = (command, args, options) => spawn('/nonexistent/pregate-fixture-binary', [], options);
    `);
    const result = spawnSync(process.execPath, ['--require', preload, 'scripts/pregate.js', '--base', base, '--skip-lint'], {
      cwd: root, encoding: 'utf8',
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/❌ hidden-content scan could not start: spawn \/nonexistent\/pregate-fixture-binary ENOENT/);
    expect(result.stdout).not.toContain('Pregate passed');
  });

  it.skipIf(process.platform === 'win32')('reports a stage group that cannot be stopped as failed with exit 1', () => {
    const preload = join(scratch, 'unsettled-group.cjs');
    writeFileSync(preload, `
      const kill = process.kill.bind(process);
      process.kill = (pid, signal) => {
        if (pid < 0 && signal === 'SIGKILL') throw Object.assign(new Error('denied'), { code: 'EACCES' });
        return kill(pid, signal);
      };
    `);
    const result = spawnSync(process.execPath, ['--require', preload, 'scripts/pregate.js', '--base', base, '--skip-lint'], {
      cwd: root, encoding: 'utf8',
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/❌ hidden-content scan left processes in its group that could not be stopped \(group kill failed \(EACCES\); pgid=\d+;/);
    expect(result.stdout).not.toContain('Pregate passed');
  });

  it('passes clean uncommitted changes even when the plan selects no lint or tests', () => {
    git('config', 'core.autocrlf', 'true');
    write(trackedPath, `${clean}staged\n`);
    git('add', '--', trackedPath);
    write(trackedPath, `${clean}unstaged\n`);
    write('docs/new note.md', 'ordinary text\n');
    const before = snapshot();
    const result = run('--skip-lint');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('Pregate passed: hidden-content scan, repository hygiene.');
    expect(snapshot()).toEqual(before);
  });

  it('lists the mandatory scan in plan-only mode without scanning hidden content', () => {
    write('docs/new note.md', hidden);
    const before = snapshot();
    const result = run('--plan-only', '--skip-lint');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(`hidden-content scan: node scripts/scan-diff-hidden-content.js --base ${base} --worktree`);
    expect(result.stdout).not.toContain('▶️');
    expect(result.stderr).toBe('');
    expect(snapshot()).toEqual(before);
  });

  it('leaves DB-only changes to hosted CI by default and plans portos_test only with explicit full validation', () => {
    mkdirSync(join(root, 'server/routes'), { recursive: true });
    write('server/routes/decks.db.test.js', "import { it } from 'vitest';\nit('db contract', () => {});\n");
    const focused = run('--plan-only');
    expect(focused.status, focused.stderr).toBe(0);
    expect(focused.stdout).toContain('Hosted CI may also run: db');
    expect(focused.stdout).not.toContain('• DB suite');
    const result = run('--plan-only', '--full');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('• DB provision (portos_test): npm run setup:db:test --prefix server');
    expect(result.stdout).toContain('• DB suite (portos_test): npm run test:db:ci --prefix server');
    expect(result.stdout).not.toContain('CI will also run: db');
    expect(result.stdout).not.toContain('FULL suite');

    const skipped = run('--plan-only', '--skip-db');
    expect(skipped.status, skipped.stderr).toBe(0);
    expect(skipped.stdout).toContain('Hosted CI may also run: db — not run here (skipped by --skip-db)');
    expect(skipped.stdout).not.toContain('DB suite (portos_test)');
  });

  it('summarizes the validated tree without writing a receipt', () => {
    write(trackedPath, `${clean}edited\n`);
    write('docs/new note.md', 'untracked addition\n');
    const result = run('--skip-lint');
    expect(result.status, result.stderr).toBe(0);
    const head = git('rev-parse', 'HEAD').slice(0, 9);
    expect(result.stdout).toContain(`Planning against ${base} (${base.slice(0, 9)}).`);
    expect(result.stdout).toContain('Pregate passed: hidden-content scan, repository hygiene.');
    expect(result.stdout).not.toContain('Receipt:');
    expect(existsSync(join(root, '.cache/pregate'))).toBe(false);

    git('add', '--all');
    git('commit', '-qm', 'validated state');
    const tree = git('rev-parse', 'HEAD^{tree}').slice(0, 12);
    expect(result.stdout).toContain(`Validating working tree ${tree} at HEAD ${head}.`);
  });

  it('preserves binary, empty-file, and stdin-like path findings for untracked additions', () => {
    prepareWindowsInventory();
    const emptyPath = 'docs/empty\u200B.md';
    write(emptyPath, '');
    write('docs/payload.bin', Buffer.from([0, 1, 2]));
    write('-', hidden);
    const before = snapshot();
    const result = run('--skip-lint');
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain(`${emptyPath}:1 — hidden-unicode: filename`);
    expect(result.stderr).toContain('docs/payload.bin:1 — opaque-binary:');
    expect(result.stderr).toContain('./-:2 — hidden-unicode:');
    expect(snapshot()).toEqual(before);
  });

  it('rejects a no-index read error even when Git reports the difference exit code', () => {
    // Git lists an untracked nested repository as a directory. Comparing that
    // path with /dev/null fails with exit 1 and no patch, rather than exit 2.
    git('init', '-q', 'docs/nested');
    write('docs/nested/example.md', clean);
    const result = run('--skip-lint');
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('Cannot read untracked diff for docs/nested/');
    expect(result.stdout).not.toContain('Pregate passed');
  });

  it('fails closed when Git cannot read a blob in the requested committed diff', () => {
    const blob = git('rev-parse', `HEAD:${trackedPath}`);
    write(trackedPath, `${clean}ordinary addition\n`);
    git('add', '--', trackedPath);
    git('commit', '-qm', 'changed fixture');
    expect(git('cat-file', '-t', blob)).toBe('blob');
    rmSync(join(root, '.git', 'objects', blob.slice(0, 2), blob.slice(2)));
    const probe = execFileSync('git', ['cat-file', '--batch-check'], {
      cwd: root, encoding: 'utf8', input: `${blob}\n`,
    });
    expect(probe.trim()).toBe(`${blob} missing`);
    const result = run('--skip-lint');
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('Hidden-content scan failed:');
    expect(result.stdout).not.toContain('Pregate passed');
  });
});

describe('pregateWorkerEnv', () => {
  it('derives the budget from the CoS settings but honors an explicit handoff', () => {
    expect(pregateWorkerEnv({}).PORTOS_PREGATE_MAX_WORKERS).toBe(String(cosWorkerBudget()));
    expect(pregateWorkerEnv({ PORTOS_PREGATE_MAX_WORKERS: '2' }).PORTOS_PREGATE_MAX_WORKERS).toBe('2');
  });
});

describe('downgradeFullPlan', () => {
  it('replaces the full suite with the tracked always-run guards', () => {
    const serverGuards = getAlwaysRunTests().slice(0, 3);
    const clientGuards = [
      'client/src/components/ui/fooPanel.guard.test.jsx',
      'client/src/test/guards/a11y.guard.test.js',
      'client/src/test/guards/ui.guard.test.js',
    ];
    // A convention-sounding name without the suffix is not a tree guard.
    const tracked = [...serverGuards, ...clientGuards,
      'client/src/App.test.jsx', 'client/src/fooConventions.js', 'client/src/fooConventions.test.js',
      'server/fooConventions.test.js',
    ];
    const downgraded = downgradeFullPlan(planWith({ full: true }), tracked);
    expect(downgraded.full).toBe(false);
    expect(downgraded.server).toEqual({ mode: 'files', files: serverGuards, sources: [] });
    expect(downgraded.client).toEqual({ mode: 'files', files: clientGuards, sources: [] });
    const stages = resolvePlanStages(downgraded);
    expect(stages.map((stage) => stage.name)).toContain('client tests');
    expect(stages.find((stage) => stage.name === 'client tests').env).toMatchObject({
      CI_TEST_MODE: 'files', CI_TEST_FILES: JSON.stringify(clientGuards), CI_TEST_SOURCES: '[]',
    });
  });

  it('drops a guard this checkout does not track, so Vitest is never given a missing path', () => {
    // A fork that deleted a guard, or a branch predating one, still has it in
    // getAlwaysRunTests(); passing that path to Vitest is an error, not a skip.
    const downgraded = downgradeFullPlan(planWith({ full: true }), []);
    expect(downgraded.server.files).toEqual([]);
  });

  it('keeps structural guards selected by a large diff when downgrading a full plan', () => {
    const tracked = [...getAlwaysRunTests(), 'server/lib/moduleSummaries.test.js'];
    const changedFiles = Array.from({ length: 31 }, (_, index) => `server/lib/module-${index}.js`);
    const downgraded = downgradeFullPlan(planWith({ full: true }), tracked, changedFiles);

    expect(downgraded.server.files).toContain('server/lib/moduleSummaries.test.js');
  });
});

describe('downgradeFullPlan scoped plans', () => {
  const tracked = [
    'client/src/test/guards/a11y.guard.test.js',
    'client/src/test/guards/ui.guard.test.js',
    'client/src/App.jsx',
    'server/lib/foo.js',
  ];
  const scoped = (lint) => planWith({ full: false, lint });

  it('keeps a scoped plan lint, skips client guards and no actionlint on a server-only diff', () => {
    const lint = { mode: 'files', files: ['server/lib/foo.js'] };
    const downgraded = downgradeFullPlan(scoped(lint), tracked, ['server/lib/foo.js']);
    expect(downgraded.lint).toEqual(lint);
    expect(downgraded.client).toEqual({ mode: 'skip', files: [], sources: [] });
    expect(workflowLintSelected(downgraded)).toBe(false);
  });

  it('keeps a skipped lint on a docs-only diff', () => {
    const downgraded = downgradeFullPlan(scoped({ mode: 'skip', files: [] }), tracked, ['docs/README.md']);
    expect(downgraded.lint.mode).toBe('skip');
    expect(downgraded.client.mode).toBe('skip');
  });

  it('adds the client guards when a client source changed', () => {
    const downgraded = downgradeFullPlan(scoped({ mode: 'files', files: ['client/src/App.jsx'] }), tracked, ['client/src/App.jsx']);
    expect(downgraded.client.files).toEqual(expect.arrayContaining([
      'client/src/test/guards/a11y.guard.test.js', 'client/src/test/guards/ui.guard.test.js',
    ]));
  });

  it('still lints everything and runs client guards for a full plan', () => {
    const downgraded = downgradeFullPlan(planWith({ full: true }), tracked, []);
    expect(downgraded.lint).toEqual({ mode: 'full', files: [] });
    expect(downgraded.client.files.length).toBeGreaterThan(0);
    expect(workflowLintSelected(downgraded)).toBe(true);
  });
});

describe('parseArgs', () => {
  it('reads --base as a value, not a boolean', () => {
    expect(parseArgs(['--base', 'origin/release', '--full'])).toEqual({
      ...DEFAULT_OPTIONS, base: 'origin/release', full: true,
    });
  });

  it('accepts guard-only validation and refuses conflicting or retired flags', () => {
    expect(parseArgs(['--guards-only', '--base', 'origin/main'])).toMatchObject({ guardsOnly: true, base: 'origin/main' });
    expect(() => parseArgs(['--guards-only', '--full'])).toThrow('cannot be combined');
    expect(() => parseArgs(['--guards-only', '--skip-lint'])).toThrow('cannot be combined');
    expect(() => parseArgs(['--guards-only', '--merged-with', 'origin/main'])).toThrow('Unknown option: --merged-with');
  });

  it('accepts one skip flag per resource suite', () => {
    expect(parseArgs(['--skip-db', '--skip-browser', '--skip-build', '--skip-smoke'])).toEqual({
      ...DEFAULT_OPTIONS, skipDb: true, skipBrowser: true, skipBuild: true, skipSmoke: true,
    });
  });

  it('keeps the first --base when the option is repeated', () => {
    expect(parseArgs(['--base', 'origin/release', '--base', 'origin/main']).base).toBe('origin/release');
  });

  it('defaults to a null base so the caller resolves the remote default branch', () => {
    expect(parseArgs([])).toEqual(DEFAULT_OPTIONS);
  });

  it('recognizes both help flags and rejects unknown flags or a missing base value', () => {
    expect(parseArgs(['--help']).help).toBe(true);
    expect(parseArgs(['-h']).help).toBe(true);
    expect(() => parseArgs(['--unexpected'])).toThrow('Unknown option: --unexpected.');
    expect(() => parseArgs(['--base'])).toThrow('--base requires a value.');
    expect(() => parseArgs(['--base', '--full'])).toThrow('--base requires a value.');
  });
});

describe('UNCOVERED_SUITES', () => {
  /**
   * The gate reports these by reading `plan[key]`. A rename in ci-test-plan.js
   * would make every one of them read `undefined` — the warnings would just
   * stop appearing, and a DB-risk diff would leave here looking fully covered.
   */
  it('names plan fields the planner actually emits', () => {
    const plan = buildCiTestPlan([], { trackedFiles: BROWSER_SUITES, forceFull: true, forceFullReason: 'test' });
    Object.keys(UNCOVERED_SUITES).forEach((key) => {
      if (key === 'browser') {
        expect(Array.isArray(plan.browserFiles)).toBe(true);
        return;
      }
      // actionlint is a tool probe over the lint selection, not a plan flag.
      if (key === 'actionlint') {
        expect(typeof workflowLintSelected(plan)).toBe('boolean');
        return;
      }
      expect(plan, `plan has no '${key}' field`).toHaveProperty(key);
      expect(typeof plan[key]).toBe('boolean');
    });
    const normalized = { ...plan, browser: { files: plan.browserFiles } };
    expect(Object.keys(UNCOVERED_SUITES).filter((key) => key !== 'actionlint').every((key) => suiteSelected(normalized, key))).toBe(true);
  });
});

describe('the gate end to end', () => {
  it.each([
    { args: ['--help'], status: 0, expected: 'Usage: node scripts/pregate.js', stderr: false },
    { args: ['-h'], status: 0, expected: 'Usage: node scripts/pregate.js', stderr: false },
    { args: ['--unknown'], status: 2, expected: 'Unknown option: --unknown.', stderr: true },
    { args: ['--base'], status: 2, expected: '--base requires a value.', stderr: true },
    { args: ['--base', '--full'], status: 2, expected: '--base requires a value.', stderr: true },
  ])('handles $args before starting any subprocess', ({ args, status, expected, stderr }) => {
    const preload = `
      import childProcess from 'node:child_process';
      import { syncBuiltinESMExports } from 'node:module';
      const unexpectedSubprocess = () => { throw new Error('Subprocess started before argument validation'); };
      childProcess.spawn = unexpectedSubprocess;
      childProcess.exec = unexpectedSubprocess;
      childProcess.execFile = unexpectedSubprocess;
      childProcess.fork = unexpectedSubprocess;
      childProcess.execSync = unexpectedSubprocess;
      childProcess.spawnSync = unexpectedSubprocess;
      childProcess.execFileSync = unexpectedSubprocess;
      syncBuiltinESMExports();
    `;
    const result = spawnSync(process.execPath, [
      '--import', `data:text/javascript,${encodeURIComponent(preload)}`,
      join(REPO_ROOT, 'scripts', 'pregate.js'), ...args,
    ], { cwd: REPO_ROOT, encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(status);
    expect(stderr ? result.stderr : result.stdout).toContain(expected);
    expect(`${result.stdout}\n${result.stderr}`).toContain('Usage: node scripts/pregate.js');
    expect(`${result.stdout}\n${result.stderr}`).not.toContain('Subprocess started before argument validation');
    expect(result.stdout).not.toContain('Planning against');
  });

  // This catches validation deferred until after Git/planning, even when no
  // expensive check would run (plan-only). Every subprocess is a tripwire.
  it.each([{ flags: [] }, { flags: ['--full'] }, { flags: ['--plan-only'] }])('rejects unsupported Node before any subprocess with flags $flags', ({ flags }) => {
    const preload = `
      import childProcess from 'node:child_process';
      import { syncBuiltinESMExports } from 'node:module';
      Object.defineProperty(process.versions, 'node', { value: '24.14.1' });
      const unexpectedSubprocess = () => { throw new Error('Subprocess started before runtime validation'); };
      childProcess.spawnSync = unexpectedSubprocess;
      childProcess.execFileSync = unexpectedSubprocess;
      syncBuiltinESMExports();
    `;
    const result = spawnSync(process.execPath, [
      '--import', `data:text/javascript,${encodeURIComponent(preload)}`,
      join(REPO_ROOT, 'scripts', 'pregate.js'), ...flags,
    ], { cwd: REPO_ROOT, encoding: 'utf8' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('required (found v24.14.1)');
    expect(result.stderr).toContain('see .nvmrc');
    expect(result.stderr).not.toContain('Subprocess started');
    expect(result.stdout).toBe('');
  });

  it('passes an uncommitted new test through the planner override', () => {
    const root = mkdtempSync(join(tmpdir(), 'portos-pregate-'));
    const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
    const test = 'server/services/example/newBehavior.test.js';
    try {
      git('init', '-q');
      git('config', 'core.hooksPath', join(root, 'empty-hooks'));
      writeFileSync(join(root, 'README.md'), 'fixture\n');
      git('add', '--all');
      git('-c', 'user.name=Example Contributor', '-c', 'user.email=contributor@example.com',
        '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture');
      const base = git('rev-parse', 'HEAD');
      mkdirSync(dirname(join(root, test)), { recursive: true });
      writeFileSync(join(root, test), "import { it } from 'vitest';\nit('works', () => {});\n");

      const { changedFiles, workingTreeFiles } = collectPregateInputs(base, git('rev-parse', 'HEAD^{tree}'), { cwd: root });
      const inputs = collectPlanInputs({ baseSha: base, changedFiles, cwd: root });
      const plan = buildCiTestPlan(inputs.changedFiles, {
        trackedFiles: inputs.trackedFiles,
        appRouteOnly: false,
        pathContractTests: inputs.pathContractTests,
      });

      expect(workingTreeFiles).toContain(test);
      expect(plan.server.files).toContain(test);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses a base this checkout cannot resolve instead of planning against nothing', () => {
    const run = () => execFileSync(
      process.execPath,
      [join(REPO_ROOT, 'scripts', 'pregate.js'), '--plan-only', '--base', 'origin/no-such-branch-for-tests'],
      { cwd: REPO_ROOT, encoding: 'utf8', stdio: 'pipe' },
    );
    // Exit 2, not 0: an unresolvable base is a broken invocation. Planning an
    // empty diff instead would report a green gate that checked nothing —
    // exactly the false green this whole script exists to prevent.
    expect(run).toThrow(/Cannot resolve a merge base/);
  });

  it('refuses an actual unresolved merge before planning or running checks', () => {
    const root = mkdtempSync(join(tmpdir(), 'portos-pregate-conflict-'));
    const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
    const run = () => spawnSync(process.execPath, [join(root, 'scripts', 'pregate.js'), '--plan-only', '--base', 'HEAD'], {
      cwd: root, encoding: 'utf8',
    });
    try {
      git('init', '-q', '-b', 'main');
      git('config', 'core.hooksPath', join(root, 'empty-hooks'));
      git('config', 'user.name', 'Example Contributor');
      git('config', 'user.email', 'contributor@example.com');
      for (const path of [
        'lib/gitMergeTree.js', 'scripts/pregate.js', 'scripts/checkNodeVersion.js', 'scripts/scan-diff-hidden-content.js',
        'scripts/ci-test-plan.js', 'scripts/release-version-change.js', 'scripts/lib/moduleCatalog.js', 'scripts/ci-base-sha.js', 'server/lib/staticImportGraph.js',
        'scripts/lib/directInvocation.js', 'scripts/lib/serverLintSurface.js', 'scripts/lib/importReach.js', 'scripts/lib/moduleGraph.js', 'scripts/lib/ciPlanRules.js', 'server/lib/apiRouteCallerAllowlist.js', 'scripts/lib/ciPlanDependencies.js', 'scripts/lib/ciPlanOutput.js', 'scripts/lib/ciPlanInputs.js', 'scripts/lib/browserServedFiles.js', 'scripts/lib/workspaceTests.js', 'scripts/lib/browserFidelity.js', 'scripts/lib/browserTestProfiles.js', 'scripts/lib/githubOutput.js', 'scripts/lib/dbTestFiles.js', 'scripts/lib/guardScanners.js', ...TRACKED_FILES_FIXTURE,
        'scripts/lib/browserSuites.js', 'scripts/lib/sourceTokens.js', 'scripts/lib/workspaceDependencies.js', 'scripts/lib/pregateTreeStability.js', 'scripts/lib/pregateGitState.js', 'scripts/lib/pregateProcessGroup.js', 'scripts/lib/pregateStages.js', 'scripts/lib/pregateFocusedPlan.js', 'scripts/lib/guardBudget.js', 'scripts/lib/actionlint.js', 'scripts/run-actionlint.js', 'scripts/lib/cosWorkerBudget.js', 'scripts/vitestCiPool.js',
        'scripts/migrations/shippedPromptHistory.js', 'server/lib/aiToolkit/internal/windowsSafeSpawn.js',
        'server/lib/diffHiddenContentScan.js', 'server/lib/modelAbuseGuard.js',
        'server/lib/textUtils.js', 'server/lib/workspaceTestCacheRoots.js',
      ]) {
        mkdirSync(dirname(join(root, path)), { recursive: true });
        copyFileSync(join(REPO_ROOT, path), join(root, path));
      }
      writeFileSync(join(root, 'package.json'), '{"type":"module"}\n');
      writeFileSync(join(root, 'conflict.txt'), 'base\n');
      git('add', 'conflict.txt');
      git('commit', '-qm', 'base');
      const base = git('rev-parse', 'HEAD');
      git('checkout', '-qb', 'other');
      writeFileSync(join(root, 'conflict.txt'), 'other\n');
      git('commit', '-qam', 'other change');
      git('checkout', '-q', 'main');
      writeFileSync(join(root, 'conflict.txt'), 'main\n');
      git('commit', '-qam', 'main change');
      const merge = spawnSync('git', ['merge', 'other'], { cwd: root, encoding: 'utf8' });
      expect(merge.status).not.toBe(0);
      writeFileSync(join(root, 'staged.txt'), 'staged\n');
      git('add', 'staged.txt');
      writeFileSync(join(root, 'ordinary.txt'), 'unstaged\n');
      git('add', 'ordinary.txt');
      writeFileSync(join(root, 'ordinary.txt'), 'staged and unstaged\n');
      writeFileSync(join(root, 'untracked.txt'), 'untracked\n');

      const result = run();
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('unresolved Git conflicts:');
      expect(result.stderr).toContain('  conflict.txt');
      expect(result.stdout).not.toContain('Planning against');
      expect(result.stdout).not.toContain('Pregate passed');
      expect(git('--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all'))
        .toContain('staged.txt');
      expect(git('rev-parse', 'HEAD')).not.toBe(base);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('describeBrowserSelection', () => {
  const selected = BROWSER_SUITES.slice(0, 10);
  const fidelity = BROWSER_FIDELITY_FILES[0];

  it('distinguishes no selection from a selection with fidelity cases', () => {
    expect(describeBrowserSelection([]).join('\n')).toContain('none selected');
    const some = describeBrowserSelection([fidelity, ...selected]).join('\n');
    expect(some).toContain('selected');
    expect(some).toContain('nightly and on the release PR');
    expect(describeBrowserSelection(selected.filter((file) => !BROWSER_FIDELITY_FILES.includes(file))).join('\n'))
      .not.toContain('Fidelity cases');
  });


});

describe('full-suite unit shards', () => {
  const fullPlan = planWith({
    server: { mode: 'full', files: [], sources: [] },
    client: { mode: 'full', files: [], sources: [] },
    browser: { files: BROWSER_SUITES.slice(0, 1) },
  });
  const unitStages = (stages, scope) => stages.filter((stage) => stage.suite === scope && stage.script === 'run-ci-tests.js' && !stage.guard);

  it('runs CI\'s documented shard split sequentially with one shared per-scope env', () => {
    const stages = resolvePlanStages(fullPlan, { baseSha: 'base' });
    for (const scope of ['server', 'client']) {
      const shards = unitStages(stages, scope);
      const count = FULL_SUITE_SHARDS[scope];
      expect(shards.map((stage) => stage.env.CI_SHARD)).toEqual(Array.from({ length: count }, (_, index) => `${index + 1}/${count}`));
      expect(shards.map((stage) => stage.name)).toEqual(shards.map((_, index) => `${scope} tests (shard ${index + 1}/${count})`));
      const { CI_SHARD: _shard, ...shared } = shards[0].env;
      for (const stage of shards) expect({ ...stage.env, CI_SHARD: undefined }).toEqual({ ...shared, CI_SHARD: undefined });
    }
    expect(unitStages(stages, 'server')[0].env).toMatchObject({ PORTOS_CI_BROWSER_OWNER: 'unit', PORTOS_TEST_QUIET: '1' });
    expect(unitStages(stages, 'client')[0].env).not.toHaveProperty('PORTOS_CI_BROWSER_OWNER');
  });

  it('keeps scoped plans, guards and the browser stage on one unslice invocation', () => {
    const scoped = resolvePlanStages(planWith({ server: { mode: 'related', files: [], sources: ['server/lib/a.js'] } }), { baseSha: 'base' });
    expect(unitStages(scoped, 'server')).toHaveLength(1);
    const browser = resolvePlanStages(fullPlan, { baseSha: 'base' }).find((stage) => stage.suite === 'browser');
    expect(browser.env).toHaveProperty('CI_SHARD', undefined);
    // An inherited matrix shard cannot slice a non-sharded stage.
    expect(stageSpawnEnv({ CI_SHARD: '1/2' }, browser.env, { ownsGroup: false })).not.toHaveProperty('CI_SHARD');
    expect(stageSpawnEnv({ CI_SHARD: '1/2' }, unitStages(scoped, 'server')[0].env, { ownsGroup: false })).not.toHaveProperty('CI_SHARD');
    const guards = resolvePlanStages(planWith(), { baseSha: 'base', guardPlan: { server: { files: ['server/lib/a.test.js'] }, client: { files: [] } } })
      .find((stage) => stage.guard);
    expect(stageSpawnEnv({ CI_SHARD: '1/2' }, guards.env, { ownsGroup: false })).not.toHaveProperty('CI_SHARD');
  });
});

describe('resource suite stages', () => {
  const fullPlan = planWith({
    lint: { mode: 'full', files: [] },
    client: { mode: 'files', files: ['client/src/App.test.jsx'], sources: [] },
    browser: { files: BROWSER_SUITES.slice(0, 2) },
    db: true, build: true, smoke: true, windows: true,
  });
  const databaseEnv = { PGDATABASE: TEST_DATABASE, TEST_DB_OK: undefined };

  it('orders every selected stage the way CI depends on them, DB suite last', () => {
    const stages = resolvePlanStages(fullPlan, { baseSha: 'base', databaseEnv });
    expect(stages.map((stage) => stage.name)).toEqual([
      'hidden-content scan', 'repository hygiene', 'client/server lint', 'workflow lint (actionlint)', 'server tests', 'client tests',
      'client build', 'boot smoke', 'browser suites',
      'DB provision (portos_test)', 'DB suite (portos_test)',
    ]);
    expect(stages.map(describeStageCommand)).toEqual([
      'node scripts/scan-diff-hidden-content.js --base base --worktree',
      'node scripts/repo-health-audit.js --section hygiene --fail-on unreferenced',
      'node scripts/run-ci-lint.js',
      'node scripts/run-actionlint.js',
      'node scripts/run-ci-tests.js server',
      'node scripts/run-ci-tests.js client',
      'npm run build --prefix client',
      'node scripts/smoke-boot.js',
      'node scripts/run-ci-tests.js server',
      'npm run setup:db:test --prefix server',
      'npm run test:db:ci --prefix server',
    ]);
  });

  it('gives the browser stage the exact env CI\'s browser job sets', () => {
    const browser = resolvePlanStages(fullPlan, { baseSha: 'base' }).find((stage) => stage.name === 'browser suites');
    expect(browser.env).toEqual({
      CI_TEST_MODE: 'files',
      CI_TEST_FILES: JSON.stringify(BROWSER_SUITES.slice(0, 2)),
      CI_TEST_SOURCES: '[]',
      PORTOS_BROWSER_TEST_PROFILE: 'smoke',
      PORTOS_REQUIRE_BROWSER_SUITES: '1',
      PORTOS_TEST_QUIET: '1',
      CI_BASE_SHA: 'base',
    });
  });

  it('hands both DB stages the pinned portos_test environment', () => {
    const dbStages = resolvePlanStages(fullPlan, { databaseEnv }).filter((stage) => stage.suite === 'db');
    expect(dbStages).toHaveLength(2);
    for (const stage of dbStages) {
      expect(stage.env).toBe(databaseEnv);
      expect(stage.npm).toContain('server');
    }
  });

  it('drops each skipped suite\'s stages and nothing else', () => {
    const names = (skip) => resolvePlanStages(fullPlan, { skip }).map((stage) => stage.suite);
    expect(names({ db: true })).not.toContain('db');
    expect(names({ browser: true })).not.toContain('browser');
    expect(names({ build: true })).not.toContain('build');
    expect(names({ smoke: true })).not.toContain('smoke');
    expect(names({ db: true, browser: true, build: true, smoke: true })).toEqual(['scan', 'hygiene', 'lint', 'actionlint', 'server', 'client']);
    expect(names({})).toEqual(['scan', 'hygiene', 'lint', 'actionlint', 'server', 'client', 'build', 'smoke', 'browser', 'db', 'db']);
  });

  it('plans no resource stage the planner did not select', () => {
    expect(resolvePlanStages(planWith(), { databaseEnv }).map((stage) => stage.suite)).toEqual(['scan', 'hygiene', 'server']);
  });
});

describe('uncoveredSuites', () => {
  const selected = planWith({ browser: { files: [BROWSER_SUITES[0]] }, db: true, build: true, smoke: true, windows: true });

  it('reports only the CI-only jobs when every selected suite can run', () => {
    expect(uncoveredSuites(selected, { prerequisites: { db: { ok: true }, browser: { ok: true } } }))
      .toEqual([{ suite: 'windows', reason: 'a Windows runner has no local equivalent', remedy: UNCOVERED_SUITES.windows }]);
    expect(uncoveredSuites(planWith({ linuxContainment: true })))
      .toEqual([{ suite: 'linuxContainment', reason: 'needs a Linux host with bubblewrap namespaces', remedy: UNCOVERED_SUITES.linuxContainment }]);
    expect(uncoveredSuites(planWith({ supercolliderLive: true })))
      .toEqual([{ suite: 'supercolliderLive', reason: 'needs a native Linux Docker engine on amd64 and arm64', remedy: UNCOVERED_SUITES.supercolliderLive }]);
    expect(uncoveredSuites(planWith({ dockerContainmentLive: true })))
      .toEqual([{ suite: 'dockerContainmentLive', reason: 'needs a real Docker engine and pulls the pinned Node image', remedy: UNCOVERED_SUITES.dockerContainmentLive }]);
    expect(uncoveredSuites(planWith({ macosNative: true })))
      .toEqual([{ suite: 'macosNative', reason: 'a dedicated macOS CI job; the focused local stages do not select it', remedy: UNCOVERED_SUITES.macosNative }]);
    expect(uncoveredSuites(planWith())).toEqual([]);
  });

  it('keeps a suite with CI for a flag, a downgraded full plan, or a failed probe — in that precedence', () => {
    const flagged = uncoveredSuites(selected, { options: { skipDb: true, skipBuild: true }, downgraded: true });
    expect(flagged.map(({ suite, reason }) => [suite, reason])).toEqual([
      ['build', 'skipped by --skip-build'],
      ['smoke', 'local focused mode; hosted CI determines coverage (opt in locally with --full)'],
      ['browser', 'local focused mode; hosted CI determines coverage (opt in locally with --full)'],
      ['db', 'skipped by --skip-db'],
      ['windows', 'a Windows runner has no local equivalent'],
    ]);
    const probed = uncoveredSuites(selected, {
      prerequisites: {
        db: { ok: false, reason: 'Postgres not reachable (ECONNREFUSED)' },
        browser: { ok: false, reason: 'missing ffmpeg' },
      },
    });
    expect(probed.map(({ suite, reason }) => [suite, reason])).toEqual([
      ['browser', 'prerequisite missing: missing ffmpeg'],
      ['db', 'prerequisite missing: Postgres not reachable (ECONNREFUSED)'],
      ['windows', 'a Windows runner has no local equivalent'],
    ]);
    expect(probed.find(({ suite }) => suite === 'db').remedy).toBe(UNCOVERED_SUITES.db);
  });

  it('reports a probe lifecycle failure apart from a missing prerequisite and keeps browser uncovered', () => {
    const probeFailed = uncoveredSuites(selected, {
      prerequisites: { browser: { ok: false, reason: 'Chrome with H.264 probe failed (teardown-failed)', category: 'probe-failed' } },
    }).find(({ suite }) => suite === 'browser');
    expect(probeFailed.reason).toBe('probe failed: Chrome with H.264 probe failed (teardown-failed)');
    expect(probeFailed.category).toBe('probe-failed');
    expect(probeFailed.remedy).not.toBe(UNCOVERED_SUITES.browser);
    expect(probeFailed.remedy).not.toMatch(/installed/);

    const missing = uncoveredSuites(selected, {
      prerequisites: { browser: { ok: false, reason: 'missing ffmpeg', category: 'missing' } },
    }).find(({ suite }) => suite === 'browser');
    expect(missing).toMatchObject({ reason: 'prerequisite missing: missing ffmpeg', category: 'missing', remedy: UNCOVERED_SUITES.browser });

    const skip = Object.fromEntries([probeFailed].map(({ suite }) => [suite, true]));
    expect(resolvePlanStages(selected, { skip }).some((stage) => stage.suite === 'browser')).toBe(false);
  });

  it('turns a failed probe into a skipped stage with the prerequisite diagnostic', () => {
    const prerequisites = { db: { ok: false, reason: 'Postgres not reachable (ECONNREFUSED)' } };
    const uncovered = uncoveredSuites(selected, { prerequisites, options: { skipBrowser: true, skipBuild: true, skipSmoke: true } });
    const skip = Object.fromEntries(uncovered.map(({ suite }) => [suite, true]));
    const stages = resolvePlanStages(selected, { skip });
    expect(stages.map((stage) => stage.suite)).toEqual(['scan', 'hygiene', 'server']);
    expect(uncovered.map(({ suite }) => suite)).toEqual(['build', 'smoke', 'browser', 'db', 'windows']);
    expect(uncovered.find(({ suite }) => suite === 'db').reason).toBe('prerequisite missing: Postgres not reachable (ECONNREFUSED)');
  });
});

describe('stageSpawnEnv', () => {
  it('applies stage values and removes the variables a stage sets to undefined', () => {
    const env = stageSpawnEnv({ TEST_DB_OK: '1', PGDATABASE: 'portos', KEEP: 'x' }, { TEST_DB_OK: undefined, PGDATABASE: 'portos_test' }, { ownsGroup: false });
    expect(env).toEqual({ KEEP: 'x', PGDATABASE: 'portos_test', PORTOS_PREGATE_MAX_WORKERS: String(cosWorkerBudget()) });
    expect('TEST_DB_OK' in env).toBe(false);
  });

  it('keeps the test runner\'s npm and Vitest inside the stage group pregate owns', () => {
    expect(stageSpawnEnv({}, {}, { ownsGroup: true }).PORTOS_CI_TEST_SUPERVISED_GROUP).toBe('1');
  });
});

describe('testDatabaseStageEnv', () => {
  it('pins both database names to portos_test and strips the escape hatch and libpq routing', () => {
    const env = testDatabaseStageEnv({
      env: { PGDATABASE: 'portos', PGTESTDATABASE: 'other_test', TEST_DB_OK: '1', PGHOSTADDR: '192.0.2.10', PGSERVICE: 'x' },
    });
    expect(env.PGDATABASE).toBe('portos_test');
    expect(env.PGTESTDATABASE).toBe('portos_test');
    expect(env.PORTOS_REQUIRE_DB).toBe('1');
    expect(env).toHaveProperty('TEST_DB_OK', undefined);
    expect(env).toHaveProperty('PGHOSTADDR', undefined);
    expect(env).toHaveProperty('PGSERVICE', undefined);
    expect(env).toHaveProperty('PGSERVICEFILE', undefined);
    expect(env).toHaveProperty('PGOPTIONS', undefined);
  });

  it('resolves the endpoint like setup-db.js: exported env, then the saved .env, then defaults', () => {
    expect(testDatabaseStageEnv({})).toMatchObject({ PGHOST: 'localhost', PGPORT: '5432', PGUSER: 'portos', PGPASSWORD: 'portos' });
    expect(testDatabaseStageEnv({ env: { PGPORT: '6543' }, saved: { PGPORT: '7000', PGHOST: 'db.example.com' } }))
      .toMatchObject({ PGHOST: 'db.example.com', PGPORT: '6543' });
    // A declared Docker mode selects the Docker port; an undeclared mode keeps
    // the native port the plain `npm run test:db` already connects to.
    expect(testDatabaseStageEnv({ saved: { PGMODE: 'docker' } }).PGPORT).toBe('5561');
    expect(testDatabaseStageEnv({ saved: { PGMODE: 'docker', PGPORT_DOCKER: '5599' } }).PGPORT).toBe('5599');
    expect(testDatabaseStageEnv({ saved: { PGMODE: 'native', PGPORT: '5433' } }).PGPORT).toBe('5433');
  });
});

describe('uncreatableExtensions', () => {
  it('flags a missing extension a non-superuser cannot create, and nothing else', () => {
    expect(uncreatableExtensions({ installed: ['pgcrypto'], trusted: [], superuser: false })).toEqual(['vector']);
    expect(uncreatableExtensions({ installed: [], trusted: ['vector', 'pgcrypto'], superuser: false })).toEqual([]);
    expect(uncreatableExtensions({ installed: ['vector', 'pgcrypto'], trusted: [], superuser: false })).toEqual([]);
    expect(uncreatableExtensions({ installed: [], trusted: [], superuser: true })).toEqual([]);
  });
});

describe('probeTestDatabase', () => {
  it('reports an unreachable server as a missing prerequisite without the endpoint in the reason', async () => {
    const { createServer } = await import('node:net');
    // Bind then close a port so nothing answers there.
    const port = await new Promise((resolve) => {
      const server = createServer();
      server.listen(0, '127.0.0.1', () => {
        const { port: bound } = server.address();
        server.close(() => resolve(bound));
      });
    });
    const result = await probeTestDatabase(
      { PGHOST: '127.0.0.1', PGPORT: String(port), PGUSER: 'portos', PGPASSWORD: 'portos' },
      { repoRoot: REPO_ROOT },
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/^Postgres not reachable \(/);
    expect(result.reason).not.toContain(String(port));
    expect(result.endpoint).toBe(`127.0.0.1:${port}/portos_test`);
  });

  // A single pg connection queues overlapping queries (and pg@9 drops that), so the probe must await them in turn.
  const fakeClient = ({ installed = [], trusted = [], superuser = true }) => {
    let inFlight = false;
    const respond = (sql) => {
      if (sql.includes('pg_extension')) return { rows: installed.map((extname) => ({ extname })) };
      if (sql.includes('pg_available_extension_versions')) return { rows: trusted.map((name) => ({ name })) };
      if (sql.includes('pg_roles')) return { rows: [{ rolsuper: superuser }] };
      return { rows: [] };
    };
    return {
      connect: async () => {},
      end: async () => {},
      query(sql) {
        if (inFlight) throw new Error('overlapping query on one client');
        inFlight = true;
        return Promise.resolve().then(() => {
          inFlight = false;
          return respond(sql);
        });
      },
    };
  };
  const probeWith = (opts) => probeTestDatabase(
    { PGHOST: '127.0.0.1', PGPORT: '5432', PGUSER: 'portos', PGPASSWORD: 'portos' },
    { repoRoot: REPO_ROOT, createClient: () => fakeClient(opts) },
  );

  it('awaits its extension and role probes in turn on the single client', async () => {
    const result = await probeWith({ installed: ['vector', 'pgcrypto'] });
    expect(result).toEqual({ ok: true, endpoint: `127.0.0.1:5432/${TEST_DATABASE}`, provision: false });
  });

  it('still names a missing extension a non-superuser cannot create', async () => {
    const result = await probeWith({ installed: ['pgcrypto'], superuser: false });
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/^Postgres extension\(s\) vector missing/);
    expect(result.reason).toContain('CREATE EXTENSION IF NOT EXISTS "vector";');
    expect(result.reason).not.toContain('pgcrypto');
  });
});

describe('working tree snapshots', () => {
  it('hashes the working tree — modified, deleted, untracked, not ignored — exactly as a commit of it would', () => {
    const root = mkdtempSync(join(tmpdir(), 'portos-pregate-tree-'));
    const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
    try {
      git('init', '-q');
      git('config', 'core.hooksPath', join(root, 'empty-hooks'));
      git('config', 'user.name', 'Example Contributor');
      git('config', 'user.email', 'contributor@example.com');
      git('config', 'commit.gpgsign', 'false');
      writeFileSync(join(root, '.gitignore'), '/.cache/\n*.log\n');
      writeFileSync(join(root, 'kept.txt'), 'kept\n');
      writeFileSync(join(root, 'edited.txt'), 'before\n');
      writeFileSync(join(root, 'removed.txt'), 'gone\n');
      git('add', '--all');
      git('commit', '-qm', 'base');
      const committedTree = git('rev-parse', 'HEAD^{tree}');

      writeFileSync(join(root, 'edited.txt'), 'after\n');
      rmSync(join(root, 'removed.txt'));
      mkdirSync(join(root, 'nested'));
      writeFileSync(join(root, 'nested', 'added.txt'), 'new\n');
      writeFileSync(join(root, 'noise.log'), 'ignored\n');
      mkdirSync(join(root, '.cache'));
      writeFileSync(join(root, '.cache', 'report.json'), '{}');
      const indexBefore = readFileSync(join(root, '.git', 'index'));
      const statusBefore = git('status', '--porcelain=v1', '--untracked-files=all');

      const hashWorkingTree = createWorkingTreeHasher(root);
      const hash = hashWorkingTree();

      expect(hash).not.toBe(committedTree);
      expect(readFileSync(join(root, '.git', 'index'))).toEqual(indexBefore);
      expect(git('status', '--porcelain=v1', '--untracked-files=all')).toBe(statusBefore);
      expect(hashWorkingTree()).toBe(hash);

      git('add', '--all');
      git('commit', '-qm', 'validated state');
      expect(git('rev-parse', 'HEAD^{tree}')).toBe(hash);
      expect(git('ls-tree', '-r', '--name-only', 'HEAD').split('\n')).toEqual(['.gitignore', 'edited.txt', 'kept.txt', 'nested/added.txt']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // A same-size edit whose stat data matches the index entry is caught only by
  // Git's racy-clean check against the index file's own mtime, which a plain
  // copy of the index resets to "now".
  it('hashes a racily clean same-size edit as its current content', () => {
    const root = mkdtempSync(join(tmpdir(), 'portos-pregate-racy-'));
    const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
    try {
      git('init', '-q');
      git('config', 'core.hooksPath', join(root, 'empty-hooks'));
      git('config', 'user.name', 'Example Contributor');
      git('config', 'user.email', 'contributor@example.com');
      git('config', 'commit.gpgsign', 'false');
      // Compare only size and whole-second mtime, so the edit is stat-identical.
      git('config', 'core.checkStat', 'minimal');
      git('config', 'core.trustctime', 'false');
      const past = new Date(Math.floor(Date.now() / 1000) * 1000 - 60_000);
      writeFileSync(join(root, 'value.js'), 'export const value = 1;\n');
      utimesSync(join(root, 'value.js'), past, past);
      git('add', '--all');
      git('commit', '-qm', 'base');
      utimesSync(join(root, '.git', 'index'), past, past);
      writeFileSync(join(root, 'value.js'), 'export const value = 2;\n');
      utimesSync(join(root, 'value.js'), past, past);

      const tree = createWorkingTreeHasher(root)();

      expect(git('rev-parse', `${tree}:value.js`)).toBe(git('hash-object', 'value.js'));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('focused local policy', () => {
  it('adds focused tests to the supplied guard plan without changing its original scopes', async () => {
    const guard = 'server/test/guards/existing.guard.test.js';
    const edited = 'server/lib/edited.test.js';
    const plan = planWith();
    const guardPlan = downgradeFullPlan(plan, [guard]);

    const local = await focusedLocalPlan(plan, [edited], [edited], () => null, { basePlan: { ...guardPlan } });

    expect(local.server.files).toEqual([guard, edited]);
    expect(guardPlan.server.files).toEqual([guard]);
  });

  it('runs direct behavior owners and edited unit tests without transitive or resource suites', async () => {
    const tracked = ['server/lib/a.js', 'server/lib/a.test.js', 'server/lib/unrelated.test.js', 'server/lib/a.db.test.js', 'server/lib/a.browser.test.js', 'client/src/Card.jsx', 'client/src/Card.test.jsx', 'scripts/tool.test.js', 'server/services/htmlComposition/index.test.js'];
    const changed = ['server/lib/a.js', 'client/src/Card.jsx', 'scripts/tool.test.js', 'server/lib/a.db.test.js', 'server/lib/a.browser.test.js', 'docs/README.md', 'server/services/htmlComposition/index.test.js'];
    const local = await focusedLocalPlan(planWith({ browser: { files: ['server/services/htmlComposition/index.test.js'] }, server: { mode: 'related', files: ['server/lib/unrelated.test.js'], sources: ['server/lib/a.js'] } }), tracked, changed);
    expect(local.server).toEqual({ mode: 'files', files: ['server/lib/a.test.js', 'scripts/tool.test.js'], sources: [] });
    expect(local.client.files).toContain('client/src/Card.test.jsx');
    expect(resolvePlanStages(local, { skip: { db: true, browser: true, build: true, smoke: true } }).every(stage => !['db', 'browser', 'build', 'smoke'].includes(stage.suite))).toBe(true);
  });
});

describe('focused local policy: referencing suites within two import hops', () => {
  const plan = () => planWith({ browser: { files: [] }, server: { mode: 'related', files: [], sources: [] } });
  const reader = files => path => files[path] ?? null;
  const plant = (files, extraTracked = []) => ({ tracked: [...new Set([...Object.keys(files), ...extraTracked])], read: reader(files) });

  it('bounds concurrent reads and preserves selection when reads finish out of order', async () => {
    const files = {
      'server/lib/source.js': '',
      'server/lib/mid.js': "import './source.js';",
      'config.json': '{}',
      ...Object.fromEntries(Array.from({ length: 70 }, (_, index) => [
        `server/lib/reader-${String(index).padStart(2, '0')}.test.js`,
        index % 3 === 0 ? "import './mid.js';" : "readFileSync('config.json');",
      ])),
    };
    const { tracked, read } = plant(files);
    const changed = ['server/lib/source.js', 'config.json'];
    const ordered = await focusedLocalPlan(plan(), tracked, changed, read);
    const reads = new Map();
    let active = 0;
    let peak = 0;
    const unordered = await focusedLocalPlan(plan(), tracked, changed, async path => {
      reads.set(path, (reads.get(path) ?? 0) + 1);
      peak = Math.max(peak, ++active);
      await new Promise(resolve => setTimeout(resolve, path.endsWith('0.test.js') ? 10 : 1));
      active -= 1;
      return read(path);
    });

    expect(peak).toBe(32);
    expect([...reads.values()].every(count => count === 1)).toBe(true);
    expect(unordered).toEqual(ordered);
  });

  it('selects a differently named suite that mocks or imports a changed source, but not an unresolved or lookalike one', async () => {
    const files = {
      'server/routes/x.test.js': "vi.mock('../services/x.js', () => ({}));",
      'server/routes/lazy.test.js': "const m = await import('../services/x');",
      'server/routes/direct.test.js': "import { a } from '../services/x.js';",
      'server/routes/unresolved.test.js': "import { r } from './routeUsingX.js';",
      'server/routes/lookalike.test.js': "import { a } from '../other/x.js';",
    };
    const { tracked, read } = plant(files, ['server/services/x.js', 'server/other/x.js']);
    const local = await focusedLocalPlan(plan(), tracked, ['server/services/x.js'], read);
    expect(local.server.files.sort()).toEqual(['server/routes/direct.test.js', 'server/routes/lazy.test.js', 'server/routes/x.test.js']);
    expect(local.relatedOverflow).toEqual([]);
  });

  it('hands a structural guard check to its runner, never to Vitest directly (#16996)', async () => {
    const runner = 'client/src/test/guards/a11y.guard.test.js';
    const files = {
      'client/src/lib/x.js': 'export const x = 1;',
      'client/src/test/guards/a11y/reader.test.js': "import { x } from '../../../lib/x.js';",
      'client/src/test/guards/a11y/edited.test.js': 'export {};',
      [runner]: 'export {};',
    };
    const { tracked, read } = plant(files);
    const local = await focusedLocalPlan(plan(), tracked, ['client/src/lib/x.js', 'client/src/test/guards/a11y/edited.test.js'], read);
    expect(local.client.files).toContain(runner);
    expect(local.client.files.filter(path => path.startsWith('client/src/test/guards/a11y/'))).toEqual([]);
  });

  // The two pre-fix heads from #16863 whose failing suite sits two imports from the edit.
  it.each([
    ['server/lib/dispatchLabels.js', 'server/lib/quotaBurnPresets.js', 'server/lib/quotaBurnPresets.test.js', "import { LABELS } from './dispatchLabels.js';", "import { presets } from './quotaBurnPresets.js';"],
    ['server/services/promptSections/prAttribution.js', 'server/services/agent/agentPromptBuilder.js', 'server/services/cos/cosTaskClaimWork.composition.test.js', "import { attribution } from '../promptSections/prAttribution.js';", "import { buildAgentPrompt } from '../agent/agentPromptBuilder.js';"],
  ])('selects the suite two hops from %s through %s', async (source, importer, test, importerText, testText) => {
    const files = { [source]: 'export const x = 1;', [importer]: importerText, [test]: testText };
    const { tracked, read } = plant(files);
    const local = await focusedLocalPlan(plan(), tracked, [source], read);
    expect(local.server.files).toContain(test);
    expect(local.relatedOverflow).toEqual([]);
  });

  it('follows a non-test helper that mocks or lazily imports the source, and stops at the second hop', async () => {
    const files = {
      'server/lib/a.js': '',
      'server/lib/viaLazy.js': "export const load = () => import('./a.js');",
      'server/lib/viaMock.js': "vi.mock('./a.js');",
      'server/lib/hop3.js': "import { load } from './viaLazy.js';",
      'server/lib/lazy.test.js': "import { load } from './viaLazy.js';",
      'server/lib/mock.test.js': "import './viaMock.js';",
      'server/lib/deep.test.js': "import './hop3.js';",
    };
    const { tracked, read } = plant(files);
    const local = await focusedLocalPlan(plan(), tracked, ['server/lib/a.js'], read);
    expect(local.server.files.sort()).toEqual(['server/lib/lazy.test.js', 'server/lib/mock.test.js']);
  });

  it('follows a directory import of a changed index module at both hops', async () => {
    const files = {
      'client/src/components/micrographics/index.js': '',
      'client/src/components/Widget.jsx': "import { Spark } from './micrographics';",
      'client/src/components/Widget.test.jsx': "import Widget from './Widget.jsx';",
      'client/src/components/micrographics/Sub.jsx': "import { Spark } from '.';",
      'client/src/components/micrographics/Sub.test.jsx': "import Sub from './Sub.jsx';",
      'client/src/components/direct.test.jsx': "import { Spark } from './micrographics';",
    };
    const { tracked, read } = plant(files);
    const local = await focusedLocalPlan(plan(), tracked, ['client/src/components/micrographics/index.js'], read);
    expect(local.client.files.sort()).toEqual(['client/src/components/Widget.test.jsx', 'client/src/components/direct.test.jsx', 'client/src/components/micrographics/Sub.test.jsx']);
  });

  it('leaves a heavy suite out of the second hop but keeps it when it references the source directly', async () => {
    const files = {
      'scripts/lib/tool.js': '',
      'scripts/lib/toolUser.js': "import './tool.js';",
      'scripts/run-ci-tests.test.js': "import './lib/toolUser.js';",
      'scripts/ci-test-plan.test.js': "import './lib/toolUser.js';",
      'scripts/lib/toolUser.test.js': "import './toolUser.js';",
    };
    const { tracked, read } = plant(files);
    expect((await focusedLocalPlan(plan(), tracked, ['scripts/lib/tool.js'], read)).server.files).toEqual(['scripts/lib/toolUser.test.js']);
    const direct = { ...files, 'scripts/run-ci-tests.test.js': "import './lib/tool.js';" };
    const withDirect = plant(direct);
    expect((await focusedLocalPlan(plan(), withDirect.tracked, ['scripts/lib/tool.js'], withDirect.read)).server.files.sort())
      .toEqual(['scripts/lib/toolUser.test.js', 'scripts/run-ci-tests.test.js']);
  });

  it('does not count a suite already selected for another reason against the second hop', async () => {
    const files = {
      'server/lib/a.js': '',
      'server/lib/mid.js': "import './a.js';",
      'server/lib/both.test.js': "import './a.js'; import './mid.js';",
    };
    const { tracked, read } = plant(files);
    const local = await focusedLocalPlan(plan(), tracked, ['server/lib/a.js'], read);
    expect(local.server.files).toEqual(['server/lib/both.test.js']);
    expect(local.relatedOverflow).toEqual([]);
  });

  it('caps suites per changed source and reports the overflow as skipped', async () => {
    const files = Object.fromEntries(Array.from({ length: RELATED_SUITE_CAP + 3 }, (_, i) => [`server/routes/s${String(i).padStart(2, '0')}.test.js`, "vi.mock('../services/x.js');"]));
    const { tracked, read } = plant(files, ['server/services/x.js']);
    const local = await focusedLocalPlan(plan(), tracked, ['server/services/x.js'], read);
    expect(local.server.files).toHaveLength(RELATED_SUITE_CAP);
    expect(local.relatedOverflow).toEqual([{ source: 'server/services/x.js', count: 3, hop: 1 }]);
    const skipped = uncoveredSuites(local);
    expect(skipped).toHaveLength(1);
    expect(skipped[0]).toMatchObject({ suite: 'related tests' });
    expect(skipped[0].reason).toContain('3 suite(s) referencing server/services/x.js');
  });

  it('caps the second hop per source, ranks the importer\'s own suite first and reports the overflow', async () => {
    const files = {
      'server/lib/a.js': '',
      'server/lib/mid.js': "import './a.js';",
      ...Object.fromEntries(Array.from({ length: RELATED_SUITE_CAP + 2 }, (_, i) => [`server/aaa/s${String(i).padStart(2, '0')}.test.js`, "import '../lib/mid.js';"])),
      'server/lib/mid.test.js': "import './mid.js';",
    };
    const { tracked, read } = plant(files);
    const local = await focusedLocalPlan(plan(), tracked, ['server/lib/a.js'], read);
    expect(local.server.files).toHaveLength(RELATED_SUITE_CAP);
    expect(local.server.files).toContain('server/lib/mid.test.js');
    expect(local.relatedOverflow).toEqual([{ source: 'server/lib/a.js', count: 3, hop: 2 }]);
    const [skipped] = uncoveredSuites(local);
    expect(skipped.reason).toContain('3 suite(s) two imports away from server/lib/a.js');
  });

  it('keeps a suite that factory-mocks a module the changed source imports when the first-hop cap bites', async () => {
    const files = {
      'server/services/x.js': "import { store } from '../lib/fileUtils.js';",
      'server/lib/fileUtils.js': '',
      ...Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`server/routes/s${String(i).padStart(2, '0')}.test.js`, "vi.mock('../services/x.js');"])),
    };
    files['server/routes/s39.test.js'] = "vi.mock('../services/x.js');\nvi.mock('../lib/fileUtils.js', () => ({ readJSONFile: vi.fn() }));";
    files['server/routes/s38.test.js'] = "vi.mock('../services/x.js');\nvi.mock('../lib/fileUtils.js');";
    const { tracked, read } = plant(files);
    const local = await focusedLocalPlan(plan(), tracked, ['server/services/x.js'], read);
    expect(local.server.files).toHaveLength(RELATED_SUITE_CAP);
    expect(local.server.files).toContain('server/routes/s39.test.js');
    expect(local.server.files).not.toContain('server/routes/s38.test.js');
    expect(local.relatedOverflow).toEqual([{ source: 'server/services/x.js', count: 40 - RELATED_SUITE_CAP, hop: 1 }]);
  });

  it('does not rank a passthrough factory (importOriginal spread) as a load-breaking mock', async () => {
    const files = {
      'server/services/x.js': "import { store } from '../lib/fileUtils.js';",
      ...Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`server/routes/s${String(i).padStart(2, '0')}.test.js`, "vi.mock('../services/x.js');"])),
    };
    files['server/routes/s29.test.js'] = "vi.mock('../services/x.js');\nvi.mock('../lib/fileUtils.js', async (importOriginal) => ({ ...(await importOriginal()), readJSONFile: vi.fn() }));";
    const { tracked, read } = plant(files);
    const local = await focusedLocalPlan(plan(), tracked, ['server/services/x.js'], read);
    expect(local.server.files).not.toContain('server/routes/s29.test.js');
  });

  it('bounds a sealed factory at the next mock call of any shape, so a later passthrough does not hide it', async () => {
    const files = {
      'server/services/x.js': "import { store } from '../lib/fileUtils.js';",
      ...Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`server/routes/s${String(i).padStart(2, '0')}.test.js`, "vi.mock('../services/x.js');"])),
    };
    files['server/routes/s29.test.js'] = "vi.mock('../services/x.js');\nvi.mock('../lib/fileUtils.js', () => ({ readJSONFile: vi.fn() }));\nvi.mock(import('../lib/other.js'), async (importOriginal) => ({ ...(await importOriginal()) }));";
    const { tracked, read } = plant(files);
    const local = await focusedLocalPlan(plan(), tracked, ['server/services/x.js'], read);
    expect(local.server.files).toContain('server/routes/s29.test.js');
  });

  it('ranks same-directory suites after factory mocks and before the rest', async () => {
    const files = {
      'server/services/x.js': "import { store } from '../lib/fileUtils.js';",
      'server/services/x.test.js': "import './x.js';",
      ...Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`server/routes/s${String(i).padStart(2, '0')}.test.js`, "vi.mock('../services/x.js');"])),
      'server/services/zzNeighbor.test.js': "vi.mock('./x.js');",
    };
    const { tracked, read } = plant(files);
    const local = await focusedLocalPlan(plan(), tracked, ['server/services/x.js'], read);
    expect(local.server.files).toHaveLength(RELATED_SUITE_CAP + 1);
    expect(local.server.files).toContain('server/services/zzNeighbor.test.js');
  });

  it('selects a suite two imports away that mocks a shared module with a factory ahead of unrelated second-hop suites (#22473)', async () => {
    const files = {
      'server/services/github.js': "import { createCachedStore } from '../lib/fileUtils.js';",
      'server/services/jobs.js': "import './github.js';",
      ...Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`server/aaa/s${String(i).padStart(2, '0')}.test.js`, "import '../services/jobs.js';"])),
      'server/zzz/jobs.test.js': "vi.mock('../lib/fileUtils.js', () => ({ readJSONFile: vi.fn() }));\nimport '../services/jobs.js';",
    };
    const { tracked, read } = plant(files);
    const local = await focusedLocalPlan(plan(), tracked, ['server/services/github.js'], read);
    expect(local.server.files).toHaveLength(RELATED_SUITE_CAP);
    expect(local.server.files.length).toBeLessThanOrEqual(SECOND_HOP_RUN_CAP);
    expect(local.server.files).toContain('server/zzz/jobs.test.js');
    expect(local.relatedOverflow).toEqual([{ source: 'server/services/github.js', count: 40 + 1 - RELATED_SUITE_CAP, hop: 2 }]);
  });

  it('names the command that runs the dropped suites from the owning workspace', async () => {
    const overflow = [
      { source: 'server/services/x.js', count: 2, hop: 1 },
      { source: 'scripts/lib/tool.js', count: 1, hop: 2 },
      { source: 'client/src/a.js', count: 1, hop: 1 },
    ];
    const remedies = uncoveredSuites({ ...plan(), relatedOverflow: overflow }).map(entry => entry.remedy);
    expect(remedies[0]).toContain('cd server && PORTOS_TEST_MEMO=off npx vitest related --run services/x.js');
    expect(remedies[1]).toContain('cd server && PORTOS_TEST_MEMO=off npx vitest related --run ../scripts/lib/tool.js');
    expect(remedies[2]).toContain('cd client && PORTOS_TEST_MEMO=off npx vitest related --run src/a.js');
  });

  it('caps the second hop per run across sources and never displaces a first-hop suite', async () => {
    const sources = Array.from({ length: 4 }, (_, i) => `server/lib/src${i}.js`);
    const files = {};
    for (const [i, source] of sources.entries()) {
      files[source] = '';
      files[`server/lib/mid${i}.js`] = `import './src${i}.js';`;
      for (let n = 0; n < RELATED_SUITE_CAP; n += 1) files[`server/hop2/${i}/t${String(n).padStart(2, '0')}.test.js`] = `import '../../lib/mid${i}.js';`;
    }
    files['server/hop1/direct.test.js'] = "import '../lib/src3.js';";
    const { tracked, read } = plant(files);
    const local = await focusedLocalPlan(plan(), tracked, sources, read);
    const added = local.server.files.filter(file => file.startsWith('server/hop2/'));
    expect(local.server.files).toContain('server/hop1/direct.test.js');
    expect(added).toHaveLength(SECOND_HOP_RUN_CAP);
    expect(local.relatedOverflow.every(entry => entry.hop === 2)).toBe(true);
    expect(local.relatedOverflow.reduce((sum, entry) => sum + entry.count, 0)).toBe(4 * RELATED_SUITE_CAP - SECOND_HOP_RUN_CAP);
    expect(uncoveredSuites(local).every(entry => entry.reason.includes('-per-run caps'))).toBe(true);
  });

  describe('suites that read a changed non-module file as text', () => {
    it('selects the suite reading package.json and setup.ps1 through a joined path, but not a lookalike or an import-only suite', async () => {
      const files = {
        'scripts/checkNpmVersion.test.js': "const readJson = rel => JSON.parse(readFileSync(join(REPO_ROOT, rel)));\nreadJson('package.json');\nreadFileSync(join(ROOT, \"setup.ps1\"));",
        'scripts/lookalike.test.js': "readFileSync(join(ROOT, 'package.json.bak')); // setup.ps1 in a comment, unquoted",
        'scripts/imports.test.js': "import './lib/tool.js';",
        'server/lib/viaName.test.js': 'readFileSync(`package.json`);',
      };
      const { tracked, read } = plant(files, ['package.json', 'setup.ps1']);
      const local = await focusedLocalPlan(plan(), tracked, ['package.json', 'setup.ps1'], read);
      expect(local.server.files.sort()).toEqual(['scripts/checkNpmVersion.test.js', 'server/lib/viaName.test.js']);
      expect(local.relatedOverflow).toEqual([]);
    });

    it('ignores an untracked or deleted changed file and a heavy suite', async () => {
      const files = { 'scripts/gone.test.js': "readFileSync('gone.json')", 'scripts/pregate.test.js': "readFileSync('package.json')" };
      const { tracked, read } = plant(files, ['package.json']);
      expect((await focusedLocalPlan(plan(), tracked, ['gone.json'], read)).server.files).toEqual([]);
      expect((await focusedLocalPlan(plan(), tracked, ['package.json'], read)).server.files).not.toContain('scripts/pregate.test.js');
    });

    it('caps readers per changed file, prefers suites spelling more changed files, and reports the overflow', async () => {
      const files = Object.fromEntries(Array.from({ length: RELATED_SUITE_CAP + 4 }, (_, i) => [`server/lib/a${String(i).padStart(2, '0')}.test.js`, "readFileSync('package.json')"]));
      files['server/lib/zz.test.js'] = "readFileSync('package.json'); readFileSync('setup.ps1');";
      const { tracked, read } = plant(files, ['package.json', 'setup.ps1']);
      const local = await focusedLocalPlan(plan(), tracked, ['package.json', 'setup.ps1'], read);
      expect(local.server.files).toHaveLength(RELATED_SUITE_CAP);
      expect(local.server.files).toContain('server/lib/zz.test.js');
      expect(local.relatedOverflow).toEqual([{ source: 'package.json', count: 5, hop: 'text' }]);
      const [skipped] = uncoveredSuites(local);
      expect(skipped).toMatchObject({ suite: 'related tests' });
      expect(skipped.reason).toContain('5 suite(s) reading package.json as text');
    });

    it('answers a nested file by its full path, and by base name only while the name is rare', async () => {
      const nested = { 'client/package.json': '' };
      const rare = { ...nested, 'scripts/full.test.js': "readFileSync('client/package.json')", 'scripts/name.test.js': "readFileSync(join(dir, 'package.json'))" };
      const { tracked, read } = plant(rare);
      expect((await focusedLocalPlan(plan(), tracked, ['client/package.json'], read)).server.files.sort()).toEqual(['scripts/full.test.js', 'scripts/name.test.js']);
      const common = { ...nested, 'scripts/full.test.js': "readFileSync('client/package.json')" };
      for (let i = 0; i <= RELATED_SUITE_CAP; i += 1) common[`scripts/n${String(i).padStart(2, '0')}.test.js`] = "readFileSync('package.json')";
      const planted = plant(common);
      expect((await focusedLocalPlan(plan(), planted.tracked, ['client/package.json'], planted.read)).server.files).toEqual(['scripts/full.test.js']);
    });
  });
});

describe('workflow lint (actionlint) stage', () => {
  const workflowPlan = planWith({ lint: { mode: 'files', files: ['.github/workflows/ci.yml'] } });
  const available = { actionlint: { ok: true, bin: 'actionlint', version: '1.7.12' } };
  const missing = { actionlint: { ok: false, bin: 'actionlint', reason: 'no actionlint at PATH (need 1.7.12)' } };

  it('selects the stage only when the plan lints a workflow file', () => {
    expect(workflowLintSelected(workflowPlan)).toBe(true);
    expect(workflowLintSelected(planWith({ lint: { mode: 'files', files: ['client/src/App.jsx'] } }))).toBe(false);
    expect(workflowLintSelected(planWith({ lint: { mode: 'full', files: [] } }))).toBe(true);
  });

  it('runs actionlint with the same CI lint env as the client/server lint stage', () => {
    const stage = resolvePlanStages(workflowPlan, { skip: {} }).find((item) => item.suite === 'actionlint');
    expect(stage).toEqual({
      name: 'workflow lint (actionlint)', suite: 'actionlint', script: 'run-actionlint.js', args: [],
      env: { CI_LINT_MODE: 'files', CI_LINT_FILES: '[".github/workflows/ci.yml"]' },
    });
  });

  it('is reported as not covered, with no stage, when the pinned tool is unavailable', () => {
    const uncovered = uncoveredSuites(workflowPlan, { prerequisites: missing });
    expect(uncovered).toEqual([{
      suite: 'actionlint', reason: 'prerequisite missing: no actionlint at PATH (need 1.7.12)', remedy: UNCOVERED_SUITES.actionlint,
    }]);
    const stages = resolvePlanStages(workflowPlan, { skip: { actionlint: true } });
    expect(stages.map((stage) => stage.suite)).not.toContain('actionlint');
  });

  it('stays out of a JavaScript-only plan and under --skip-lint', () => {
    const jsPlan = planWith({ lint: { mode: 'files', files: ['client/src/App.jsx'] } });
    expect(uncoveredSuites(jsPlan, { prerequisites: missing })).toEqual([]);
    expect(uncoveredSuites(workflowPlan, { options: { skipLint: true }, prerequisites: missing })).toEqual([]);
    expect(resolvePlanStages(workflowPlan, { skipLint: true }).map((stage) => stage.suite)).not.toContain('actionlint');
    expect(uncoveredSuites(workflowPlan, { prerequisites: available })).toEqual([]);
  });
});
