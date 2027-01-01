// @vitest-environment node
/**
 * Client happy-dom worker half of the test memo read-coverage contract.
 * Runs in the client workspace where client/node_modules (including happy-dom)
 * is installed; the server CI job only installs server/node_modules.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import {
  findVitestDependenciesFile,
  planTestMemo,
  readVitestDependencies,
  recordTestMemo,
} from '../../../scripts/lib/testMemoRunner.js';
import { readMemoReads } from '../../../scripts/lib/testMemo/readCoverage.js';
import { readMemoRecord } from '../../../scripts/lib/testMemoStore.js';
import { FILES, writeRepo } from '../../../scripts/lib/testMemoRunner.testFixtures.js';

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..');

let root;
let memoDir;

afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  if (memoDir) rmSync(memoDir, { recursive: true, force: true });
  root = null;
  memoDir = null;
});

it('enforces runtime read-coverage checks in happy-dom client workers', () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'client-memo-read-')));
  memoDir = mkdtempSync(join(tmpdir(), 'client-memo-read-store-'));
  const clientReadsDir = join(memoDir, 'client-reads');
  const nestedReadsDir = join(memoDir, 'nested-reads');
  mkdirSync(clientReadsDir, { recursive: true });
  mkdirSync(nestedReadsDir, { recursive: true });

  const imports = "import { readFileSync } from 'node:fs'; import { dirname, join, resolve } from 'node:path'; import { fileURLToPath } from 'node:url';";
  const rootFromModule = "resolve(dirname(fileURLToPath(import.meta.url)), '../..')";
  const clientFiles = ['client/src/escaping.test.js', 'client/src/keyed.test.js', 'client/src/whole.test.js'];
  const clientVitest = join(REPO_ROOT, 'client', 'node_modules', 'vitest', 'vitest.mjs');

  writeRepo(root, {
    ...FILES,
    'client/package.json': '{"name":"client","type":"module"}',
    'client/package-lock.json': '{}',
    'client/node_modules/vitest/package.json': '{"name":"vitest","version":"5.0.4"}',
    'client/fixtures/tracked.css': '.tracked { color: red; }\n',
    'scripts/lib/cosWorkerBudget.js': 'export const cosWorkerBudget = ({ maxWorkers = 4 } = {}) => maxWorkers;\n',
    'scripts/vitestCiPool.js': readFileSync(join(REPO_ROOT, 'scripts/vitestCiPool.js'), 'utf8'),
    'scripts/lib/testMemo/readObserver.js': readFileSync(join(REPO_ROOT, 'scripts/lib/testMemo/readObserver.js'), 'utf8'),
    'client/src/test/setup.js': [
      "import { afterAll, inject } from 'vitest';",
      "import { dirname } from 'node:path';",
      "import { observeMemoReads } from '../../../scripts/lib/testMemo/readObserver.js';",
      "const readDirectory = inject('memoReadDirectory');",
      'const worker = globalThis.__vitest_worker__;',
      'if (readDirectory && worker.dependencies) {',
      '  afterAll(observeMemoReads(readDirectory, dirname(worker.config.root), worker));',
      '}',
    ].join('\n'),
    'client/vitest.config.js': [
      "import { vitestCaptureProjects } from '../scripts/vitestCiPool.js';",
      'const test = {',
      '  globals: true,',
      "  environment: 'happy-dom',",
      '  provide: { memoReadDirectory: process.env.PORTOS_CI_TEST_SELECTION ? process.env.PORTOS_TEST_MEMO_SERVED_DIR : undefined },',
      "  setupFiles: ['./src/test/setup.js'],",
      "  include: ['src/**/*.test.js'],",
      '  exclude: [],',
      '  maxWorkers: 1,',
      '};',
      "test.projects = vitestCaptureProjects(test, { cacheDir: '.cache/vitest', exclusiveTests: [] });",
      "export default { cacheDir: '.cache/vitest', test };",
    ].join('\n'),
    'client/src/escapingClient.js': `${imports} const DEFAULT_ROOT = ${rootFromModule}; const target = r => join(r, 'client', 'fixtures', 'tracked.css'); export function readCss({ repoRoot = DEFAULT_ROOT } = {}) { return readFileSync(target(repoRoot), 'utf8'); }`,
    'client/src/keyedClient.js': `${imports} const ROOT = ${rootFromModule}; export function readCss() { return readFileSync(join(ROOT, 'client/fixtures/tracked.css'), 'utf8'); }`,
    [clientFiles[0]]: "import { readCss } from './escapingClient.js'; it('reads in happy-dom', () => { expect(typeof document).toBe('object'); expect(readCss()).toContain('red'); });",
    [clientFiles[1]]: "import { readCss } from './keyedClient.js'; it('reads in happy-dom', () => { expect(typeof document).toBe('object'); expect(readCss()).toContain('red'); });",
    [clientFiles[2]]: "vi.mock('node:fs', () => ({ readFileSync: vi.fn() })); it('mocks in happy-dom', () => { expect(typeof document).toBe('object'); });",
  });
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['add', '.'], { cwd: root });

  const prepared = planTestMemo({
    scope: 'client',
    mode: 'files',
    repoRoot: root,
    memoDir,
    repoFiles: clientFiles,
    listTests: () => clientFiles.map((file) => file.slice('client/'.length)),
    readSources: 'disk',
  });
  const run = spawnSync(process.execPath, [clientVitest,
    'run', ...clientFiles.map((file) => file.slice('client/'.length)), '--experimental.recordDependencies'], {
    cwd: join(root, 'client'), encoding: 'utf8', timeout: 60000,
    env: { ...process.env, PORTOS_CI_TEST_SELECTION: 'active', PORTOS_TEST_MEMO_SERVED_DIR: clientReadsDir },
  });
  expect(run.status, run.stdout + run.stderr).toBe(0);

  const dependencies = readVitestDependencies(findVitestDependenciesFile(root, 'client'), 'client');
  const reads = readMemoReads(clientReadsDir);
  expect(reads.get(clientFiles[0]).files).toContain('client/fixtures/tracked.css');
  expect(reads.get(clientFiles[1]).files).toContain('client/fixtures/tracked.css');
  reads.delete(clientFiles[2]); // Wholesale fs mock survives missing worker read record.

  const recorded = recordTestMemo({
    scope: 'client', repoRoot: root, memoDir, plan: prepared, passed: clientFiles, dependencies, reads, source: 'ci',
  });
  expect(recorded.unrecorded.map(({ test }) => test)).toEqual([clientFiles[0]]);
  expect(recorded.unrecorded[0].reason).toContain('read outside key: client/fixtures/tracked.css');
  expect(readMemoRecord(memoDir, 'client', clientFiles[0])).toBeNull();
  for (const file of [clientFiles[1], clientFiles[2]]) expect(readMemoRecord(memoDir, 'client', file)).toBeTruthy();

  // Nested Vitest isolation: clearing PORTOS_CI_TEST_SELECTION keeps memoReadDirectory undefined.
  const nestedRun = spawnSync(process.execPath, [clientVitest,
    'run', clientFiles[1].slice('client/'.length), '--experimental.recordDependencies'], {
    cwd: join(root, 'client'), encoding: 'utf8', timeout: 60000,
    env: { ...process.env, PORTOS_CI_TEST_SELECTION: '', PORTOS_TEST_MEMO_SERVED_DIR: nestedReadsDir },
  });
  expect(nestedRun.status, nestedRun.stdout + nestedRun.stderr).toBe(0);
  expect(readMemoReads(nestedReadsDir).size).toBe(0);
}, 120000);
