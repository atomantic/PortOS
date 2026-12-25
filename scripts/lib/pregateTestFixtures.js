/** Shared plans and isolated Git repositories for pregate tests. */

import { afterAll, afterEach, beforeAll, beforeEach } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { cp } from 'node:fs/promises';
import { delimiter, dirname, join, relative } from 'node:path';
import { destroyGitSandbox, makeGitSandbox } from '../../server/lib/gitTestRepo.js';
import { staticImportClosure, toModuleKey } from '../../server/lib/staticImportGraph.js';
import { BROWSER_SUITES } from './browserSuites.js';

export const REPO_ROOT = join(import.meta.dirname, '..', '..');
const modulesOf = (entry) => [...staticImportClosure(join(REPO_ROOT, entry)).files].map((file) => toModuleKey(relative(REPO_ROOT, file)));

/** What the real CLI and the scripts its first stages start load, for a fixture repository to run them. */
export const PREGATE_CLI_FILES = [...new Set([
  ...['scripts/pregate.js', 'scripts/scan-diff-hidden-content.js', 'scripts/check-import-case.js', 'scripts/run-actionlint.js', 'scripts/run-shellcheck.js', 'scripts/run-ruff.js'].flatMap(modulesOf),
  'ruff.toml',
])];

export const planWith = (overrides = {}) => ({
  full: false,
  reason: 'test plan',
  server: { mode: 'files', files: ['server/lib/a.test.js'] },
  client: { mode: 'skip', files: [] },
  lint: { mode: 'skip', files: [] },
  browser: { files: [] },
  db: false,
  build: false,
  smoke: false,
  native: false,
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
  const copy = (path) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    copyFileSync(join(REPO_ROOT, path), join(root, path));
  };
  /** Copy a real module and everything it imports. */
  const copyModule = (entry) => modulesOf(entry).forEach(copy);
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
    PREGATE_CLI_FILES.forEach(copy);
    write('scripts/repo-health-audit.js', 'export {};\n');
    // The real npm script and its Windows shim, so the harness exercises what `npm run pregate` runs.
    write('package.json', JSON.stringify({ type: 'module', scripts: { pregate: JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')).scripts.pregate } }) + '\n');
    copy('exec.cmd');
    write('.gitignore', 'node_modules\n/.cache/\n');
    for (const workspace of ['', 'client', 'server']) {
      mkdirSync(join(root, workspace, 'node_modules'), { recursive: true });
      write(join(workspace, 'package-lock.json'), JSON.stringify({ packages: { '': {} } }));
    }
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
    trackedPath, clean, hidden, git, write, copyModule, run, snapshot, prepareGuardFixture,
  };
}
