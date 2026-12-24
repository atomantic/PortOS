import * as nodeFs from 'node:fs';
import * as nodePath from 'node:path';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  clearVitestDependencies,
  fileResultsFromReport,
  findVitestDependenciesFile,
  passedTestFiles,
  planTestMemo,
  readVitestDependencies,
  seedVitestDependencies,
  vitestDependenciesPath,
} from './testMemoRunner.js';
import { computeTestMemoKeys } from './testMemo/analyzer.js';
import { createDiskFs } from './testMemo.js';
import { readMemoRecord } from './testMemoStore.js';
import { browserTestProfileArgs } from './browserTestProfiles.js';
import { FILES, TESTS, recordTestMemo, writeRepo } from './testMemoRunner.testFixtures.js';

const PROBE = {
  ...FILES,
  'server/vitest.probe.config.mjs': "export default { cacheDir: '.cache/vitest', test: { globals: true, include: ['lib/**/*.test.js'], maxWorkers: 1 } };\n",
};

describe('planTestMemo and recordTestMemo', () => {
  let root;
  let memoDir;
  afterEach(() => { for (const dir of [root, memoDir]) if (dir) rmSync(dir, { recursive: true, force: true }); });

  const plan = (overrides = {}) => planTestMemo({
    scope: 'server', mode: 'files', repoFiles: TESTS.map((t) => `server/${t}`), memoDir, repoRoot: root,
    env: { NODE_ENV: 'test' }, platform: 'linux', arch: 'x64', nodeVersion: '24.1.0', listTests: () => TESTS, ...overrides,
  });

  // Test files in the synthetic repository use globals, because its vitest package is a stub.
  const vitest = (files, ...args) => spawnSync(process.execPath, [join(import.meta.dirname, '../../server/node_modules/vitest/vitest.mjs'),
    'run', ...files.map((rel) => posix.relative('server', rel)), '--config', 'vitest.probe.config.mjs', ...args], {
    cwd: join(root, 'server'), encoding: 'utf8', timeout: 60000,
    env: { ...process.env, PORTOS_CI_TEST_SELECTION: '', PORTOS_TEST_MEMO: 'off' },
  });

  // Real Vitest records what each test loaded. Breaking a lazily imported module then reruns the
  // test that loaded it, and the memo still skips the one that only imports its importer (#16424).
  it('reruns the test that loaded a broken lazy module and skips the one that never did, from a real Vitest depfile', () => {
    // realpath: Vitest reports resolved paths, and macOS tmpdir is a symlink.
    root = realpathSync(mkdtempSync(join(tmpdir(), 'portos-memo-probe-')));
    memoDir = mkdtempSync(join(tmpdir(), 'portos-memo-probe-store-'));
    writeRepo(root, {
      ...PROBE,
      'server/lib/probeHub.js': "export const load = () => import('./probeLazy.js');\nexport const hub = 1;\n",
      'server/lib/probeLazy.js': 'export const answer = () => 42;\n',
      'server/lib/user.test.js': "import { load } from './probeHub.js';\nit('reads the lazy answer', async () => { expect((await load()).answer()).toBe(42); });\n",
      'server/lib/bystander.test.js': "import { hub } from './probeHub.js';\nit('never loads the lazy module', () => { expect(hub).toBe(1); });\n",
    });
    const user = 'server/lib/user.test.js';
    const bystander = 'server/lib/bystander.test.js';
    const report = join(root, 'report.json');
    const reporting = ['--reporter=json', `--outputFile=${report}`];

    // A trusted green run records both suites.
    const cold = plan({ repoFiles: [user, bystander] });
    const green = vitest(cold.run, ...reporting, '--experimental.recordDependencies');
    expect(green.status, green.stderr).toBe(0);
    const dependencies = readVitestDependencies(findVitestDependenciesFile(root, 'server'), 'server');
    expect(dependencies?.get(user)).toContain('server/lib/probeLazy.js');
    expect(dependencies.get(bystander)).not.toContain('server/lib/probeLazy.js');
    const passed = passedTestFiles(fileResultsFromReport(report), { repoRoot: root, status: 0, runReport: { reason: 'passed', errorCount: 0 } });
    expect(passed).toEqual(expect.arrayContaining([user, bystander]));
    recordTestMemo({ scope: 'server', repoRoot: root, memoDir, plan: cold, passed, dependencies, source: 'ci', commit: 'abc' });
    expect(plan({ repoFiles: [user, bystander] }).run).toEqual([]);

    writeFileSync(join(root, 'server/lib/probeLazy.js'), 'export const answer = () => 41;\n');
    const warm = plan({ repoFiles: [user, bystander] });
    expect(warm.skipped).toEqual([{ test: bystander, via: 'recorded' }]);
    expect(warm.run).toEqual([user]);
    const red = vitest(warm.run, ...reporting);
    expect(red.status).toBe(1);
    expect(fileResultsFromReport(report)).toEqual([expect.objectContaining({ file: join(root, user), status: 'failed' })]);
  }, 120000);

  // Vitest records a mocked module, but nothing behind it. So a suite that mocks the
  // migration entry keeps its key when the runner or a migration behind that entry changes.
  it('keys a suite on the migration runner and its migrations only when the suite executed them', () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'portos-migration-record-')));
    const entry = 'scripts/run-migrations.js';
    const runner = 'scripts/lib/fileMigrationRunner.js';
    const scanner = 'scripts/lib/migrationFiles.js';
    const executes = 'server/lib/executes.test.js';
    const mocks = 'server/lib/mocks.test.js';
    const files = {
      ...PROBE,
      [entry]: "export { runMigrations } from './lib/fileMigrationRunner.js';\n",
      [runner]: [
        "import { join } from 'node:path';",
        "import { pathToFileURL } from 'node:url';",
        "import { scanMigrationFiles } from './migrationFiles.js';",
        "const DIRECTORY = join(import.meta.dirname, '../migrations');",
        'export async function runMigrations() {',
        '  const files = await scanMigrationFiles(DIRECTORY);',
        '  for (const file of files) {',
        '    await import(pathToFileURL(join(DIRECTORY, file)).href);',
        '  }',
        '  return files.length;',
        '}',
        '',
      ].join('\n'),
      [scanner]: "import { readdir } from 'node:fs/promises';\nexport const scanMigrationFiles = (directory) => readdir(directory);\n",
      'scripts/migrations/001-first.js': 'export const up = () => {};\n',
      [executes]: "import { runMigrations } from '../../scripts/run-migrations.js';\nit('runs', async () => { expect(await runMigrations()).toBe(1); });\n",
      [mocks]: "import { runMigrations } from '../../scripts/run-migrations.js';\nvi.mock('../../scripts/run-migrations.js', () => ({ runMigrations: () => 'mocked' }));\nit('mocks', () => { expect(runMigrations()).toBe('mocked'); });\n",
    };
    writeRepo(root, files);
    const run = vitest([executes, mocks], '--experimental.recordDependencies');
    expect(run.status, run.stderr).toBe(0);
    const records = readVitestDependencies(findVitestDependenciesFile(root, 'server'), 'server');
    expect(records.get(executes)).toEqual(expect.arrayContaining([entry, runner]));
    expect(records.get(mocks)).toContain(entry);
    expect(records.get(mocks)).not.toContain(runner);

    const verdicts = (changes = {}) => {
      writeRepo(root, { ...files, ...changes });
      const keys = computeTestMemoKeys([executes, mocks], { workspace: 'server', fs: createDiskFs(root, nodeFs, nodePath), records });
      return [executes, mocks].map((test) => keys.get(test).recorded);
    };
    const baseline = verdicts();
    for (const verdict of baseline) expect(verdict, verdict.reason).toMatchObject({ memoizable: true, key: expect.any(String) });
    expect(verdicts({ 'server/lib/a.js': 'export const a = 2;\n' }).map(({ key }) => key)).toEqual(baseline.map(({ key }) => key));
    for (const changed of [runner, 'scripts/migrations/001-first.js']) {
      const [executed, mocked] = verdicts({ [changed]: `${files[changed]}\n` });
      expect(executed.memoizable).toBe(true);
      expect(executed.key).not.toBe(baseline[0].key);
      expect(mocked.key).toBe(baseline[1].key);
    }

    // Replacing the scanner itself removes the basename guarantee.
    const [replaced] = verdicts({ [executes]: `${files[executes]}vi.mock('../../${scanner}', () => ({}));\n` });
    expect(replaced).toMatchObject({
      memoizable: false,
      reasons: expect.arrayContaining([`${runner}: names a path through ${scanner}, which the test mocks`]),
    });
  }, 120000);

  // The cause #16545 found: a browser profile runs under `--testNamePattern`,
  // Vitest calls that run partial and writes no dependency record for a file
  // without a previous one, and the runner clears the depfile before each run.
  // Pinned against the installed Vitest so a release that changes either side
  // fails here instead of silently stopping the records again.
  it.each(['full', 'smoke'])('records only seeded files with complete %s profile coverage from real Vitest reports', (profile) => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'portos-memo-filtered-')));
    memoDir = mkdtempSync(join(tmpdir(), 'portos-memo-filtered-store-'));
    const filtered = 'server/lib/filtered.test.js';
    const capabilityGated = 'server/lib/capabilityGated.test.js';
    const idle = 'server/lib/idle.test.js';
    writeRepo(root, {
      ...PROBE,
      'server/lib/onlyFast.js': 'export const fast = 1;\n',
      'server/lib/onlySlow.js': 'export const slow = 1;\n',
      [filtered]: [
        "it('fast case', async () => { expect((await import('./onlyFast.js')).fast).toBe(1); });",
        "describe('[fidelity] [local-performance]', () => {",
        "  it('slow case', async () => { expect((await import('./onlySlow.js')).slow).toBe(1); });",
        "});",
      ].join('\n'),
      [capabilityGated]: [
        "it('fast case', () => { expect(true).toBe(true); });",
        "it.skipIf(true)('requires a host capability', () => { throw new Error('must be skipped'); });",
      ].join('\n'),
      [idle]: "it('never selected', () => {});\n",
    });
    const caseFilter = browserTestProfileArgs(profile);
    const report = join(root, 'report.json');
    const runCases = (files) => vitest(files, '--reporter=json', `--outputFile=${report}`, '--experimental.recordDependencies', ...caseFilter);
    const filteredPlan = () => plan({
      listTests: () => ['lib/filtered.test.js', 'lib/capabilityGated.test.js', 'lib/idle.test.js'],
      repoFiles: [filtered, capabilityGated], caseFilter,
    });
    const record = (planned) => recordTestMemo({ scope: 'server', repoRoot: root, memoDir, plan: planned, source: 'ci', commit: 'abc',
      passed: passedTestFiles(fileResultsFromReport(report), { repoRoot: root, caseFilter, status: 0, runReport: { reason: 'passed', errorCount: 0 } }),
      dependencies: readVitestDependencies(findVitestDependenciesFile(root, 'server'), 'server') });

    // Unseeded: Vitest writes the depfile but no record for the file.
    const unseeded = filteredPlan();
    expect(runCases(unseeded.run).status).toBe(0);
    expect(findVitestDependenciesFile(root, 'server')).toBe(vitestDependenciesPath(root, 'server'));
    expect(readVitestDependencies(findVitestDependenciesFile(root, 'server'), 'server').get(filtered)).toBeUndefined();

    // Seeded: the record is what the cases that ran loaded. The seed for a file that never ran stays empty and is dropped.
    clearVitestDependencies(root, 'server');
    const seeded = filteredPlan();
    seedVitestDependencies(root, 'server', [...seeded.run, idle]);
    expect(runCases(seeded.run).status).toBe(0);
    const dependencies = readVitestDependencies(findVitestDependenciesFile(root, 'server'), 'server');
    expect(dependencies.get(filtered)).toEqual(['server/lib/filtered.test.js', 'server/lib/onlyFast.js']);
    expect(dependencies.get(capabilityGated)).toEqual([capabilityGated]);
    expect(dependencies.has(idle)).toBe(false);
    expect(record(seeded)).toEqual({ written: 2, unrecorded: [] });
    expect(readMemoRecord(memoDir, 'server', filtered)).toEqual({ modules: ['server/lib/filtered.test.js', 'server/lib/onlyFast.js'], served: null });
    expect(filteredPlan().skipped).toEqual([{ test: filtered, via: 'recorded' }]);
    expect(filteredPlan().run).toEqual([capabilityGated]);

    // The entry vouches for this filter only: no filter, or another one, runs the file.
    expect(plan({ listTests: () => ['lib/filtered.test.js'], repoFiles: [filtered] }).skipped).toEqual([]);
    expect(plan({ listTests: () => ['lib/filtered.test.js'], repoFiles: [filtered], caseFilter: ['--testNamePattern=\\[fidelity\\]'] }).skipped).toEqual([]);
    // A module only the skipped case loads is outside this filter's verdict; one a case that ran loads is inside it.
    writeFileSync(join(root, 'server/lib/onlySlow.js'), 'export const slow = 2;\n');
    expect(filteredPlan().skipped).toEqual([{ test: filtered, via: 'recorded' }]);
    writeFileSync(join(root, 'server/lib/onlyFast.js'), 'export const fast = 2;\n');
    expect(filteredPlan().skipped).toEqual([]);
  }, 120000);

});
