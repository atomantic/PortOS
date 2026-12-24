/** Shared plans and isolated Git repositories for pregate tests. */

import { afterAll, afterEach, beforeAll, beforeEach } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { cp } from 'node:fs/promises';
import { delimiter, dirname, join, relative } from 'node:path';
import { destroyGitSandbox, makeGitSandbox } from '../../server/lib/gitTestRepo.js';
import { staticImportClosure, toModuleKey } from '../../server/lib/staticImportGraph.js';
import { WINDOWS_CONTRACT_TESTS } from './ciPlanRules.js';
import { BROWSER_SUITES } from './browserSuites.js';

export const REPO_ROOT = join(import.meta.dirname, '..', '..');
export const PREGATE_CLI_FILES = [
  'lib/gitMergeTree.js', 'scripts/pregate.js', 'scripts/checkNodeVersion.js',
  'scripts/scan-diff-hidden-content.js', 'scripts/ci-test-plan.js', 'scripts/release-version-change.js',
  'scripts/lib/moduleCatalog.js', 'scripts/ci-base-sha.js', 'server/lib/staticImportGraph.js',
  'scripts/lib/directInvocation.js', 'scripts/lib/serverLintSurface.js', 'scripts/lib/importReach.js',
  'scripts/lib/moduleGraph.js', 'scripts/lib/ciPlanRules.js', 'scripts/lib/ciPlanRiskRules.js',
  'server/lib/apiRouteCallerAllowlist.js', 'scripts/lib/ciPlanDependencies.js', 'scripts/lib/ciPlanOutput.js',
  'scripts/lib/ciPlanInputs.js', 'scripts/lib/browserServedFiles.js', 'scripts/lib/workspaceTests.js',
  'scripts/lib/browserFidelity.js', 'scripts/lib/browserTestProfiles.js', 'scripts/lib/githubOutput.js',
  'scripts/lib/dbTestFiles.js', 'scripts/lib/guardScanners.js', 'scripts/lib/trackedFiles.js',
  'lib/trackedFiles.js', 'lib/gitWorktree.js', 'scripts/lib/browserSuites.js', 'scripts/lib/sourceTokens.js',
  'scripts/lib/workspaceDependencies.js', 'scripts/lib/pregateTreeStability.js', 'scripts/lib/pregateGitState.js',
  'scripts/lib/pregateProcessGroup.js', 'scripts/lib/pregateTestSlot.js', 'scripts/lib/pregateStages.js', 'scripts/lib/pregateFocusedPlan.js',
  'scripts/lib/nearestTests.js', 'scripts/lib/removedWording.js', 'scripts/lib/testMemoSharding.js',
  'scripts/lib/guardBudget.js', 'scripts/lib/actionlint.js', 'scripts/run-actionlint.js',
  'scripts/lib/shellcheck.js', 'scripts/lib/compositeActions.js', 'scripts/run-shellcheck.js',
  'scripts/lib/ruff.js', 'scripts/run-ruff.js', 'ruff.toml', 'scripts/lib/testChrome.js',
  'scripts/lib/cosWorkerBudget.js', 'scripts/vitestCiPool.js', 'scripts/migrations/shippedPromptHistory.js',
  'server/lib/aiToolkit/internal/windowsSafeSpawn.js', 'server/lib/diffHiddenContentScan.js',
  'server/lib/modelAbuseGuard.js', 'server/lib/textUtils.js', 'server/lib/workspaceTestCacheRoots.js',
  'server/lib/yamlLoad.js',
];

export const planWith = (overrides = {}) => ({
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

export const DEFAULT_OPTIONS = {
  base: null, tests: false, full: false, skipLint: false, planOnly: false, help: false, guardsOnly: false,
  skipDb: false, skipBrowser: false, skipBuild: false, skipSmoke: false,
};

export function usePregateFixture() {
  let scratch;
  let root;
  let base;
  let template;
  const trackedPath = 'docs/tracked note.md';
  const clean = '# Example\n';
  const hidden = `${clean}hidden: \u200B\n`;
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const write = (path, content) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  };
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
      ...PREGATE_CLI_FILES, 'scripts/lib/githubActionsApi.js',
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
    // This fixture guard (selected by the socket inventory rule) pins a header failure at the CLI boundary; the real
    // module-summary structural guard separately owns the complete header contract.
    write('server/lib/socketEventInventory.test.js', `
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
      if (files.includes('server/lib/socketEventInventory.test.js')) {
        await import(pathToFileURL(resolve('server/lib/socketEventInventory.test.js')));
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
  return {
    get scratch() { return scratch; },
    get root() { return root; },
    set root(value) { root = value; },
    get base() { return base; },
    set base(value) { base = value; },
    trackedPath, clean, hidden, git, write, run, snapshot, prepareWindowsInventory, prepareGuardFixture,
  };
}
