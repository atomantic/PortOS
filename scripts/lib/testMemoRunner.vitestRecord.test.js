import * as nodeFs from 'node:fs';
import * as nodePath from 'node:path';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  listRepositoryFiles,
  clearVitestDependencies,
  fileResultsFromReport,
  findVitestDependenciesFile,
  passedTestFiles,
  planTestMemo,
  readVitestDependencies,
  seedVitestDependencies,
  vitestDependenciesPath,
  vitestShardSlice,
} from './testMemoRunner.js';
import { computeTestMemoKeys } from './testMemo/analyzer.js';
import { createFactsCache } from './testMemo/factsCache.js';
import { createDiskFs } from './testMemo.js';
import { readMemoRecord } from './testMemoStore.js';
import { browserTestProfileArgs } from './browserTestProfiles.js';
import { FILES, TESTS, recordTestMemo, writeRepo } from './testMemoRunner.testFixtures.js';

const repoRootDir = fileURLToPath(new URL('../..', import.meta.url));

describe('planTestMemo and recordTestMemo', () => {
  let root;
  let memoDir;
  afterEach(() => { for (const dir of [root, memoDir]) if (dir) rmSync(dir, { recursive: true, force: true }); });

  const plan = (overrides = {}) => planTestMemo({
    scope: 'server', mode: 'files', repoFiles: TESTS.map((t) => `server/${t}`), repoSources: [], memoDir, repoRoot: root,
    env: { NODE_ENV: 'test' }, platform: 'linux', arch: 'x64', nodeVersion: '24.1.0', listTests: () => TESTS, ...overrides,
  });

  // The #16424 probe: real Vitest records what each test loaded, the record
  // narrows related selection, and a deliberately broken lazily imported
  // module is still caught by the tests the narrowed plan selects.
  it('catches a broken lazily imported module through record-narrowed selection, from a real Vitest depfile', () => {
    // realpath: Vitest reports resolved paths, and macOS tmpdir is a symlink.
    root = realpathSync(mkdtempSync(join(tmpdir(), 'portos-memo-probe-')));
    memoDir = mkdtempSync(join(tmpdir(), 'portos-memo-probe-store-'));
    const probe = {
      ...FILES,
      'server/lib/probeHub.js': "export const load = () => import('./probeLazy.js');\nexport const hub = 1;\n",
      'server/lib/probeLazy.js': 'export const answer = () => 42;\n',
      // Globals, not `import … from 'vitest'`: the fixture's vitest package is a stub.
      'server/lib/user.test.js': "import { load } from './probeHub.js';\nit('reads the lazy answer', async () => { expect((await load()).answer()).toBe(42); });\n",
      'server/lib/bystander.test.js': "import { hub } from './probeHub.js';\nit('never loads the lazy module', () => { expect(hub).toBe(1); });\n",
      'server/vitest.probe.config.mjs': "export default { cacheDir: '.cache/vitest', test: { globals: true, include: ['lib/**/*.test.js'], maxWorkers: 1 } };\n",
    };
    writeRepo(root, probe);
    const tests = ['lib/a.test.js', 'lib/b.test.js', 'lib/bystander.test.js', 'lib/c.test.js', 'lib/user.test.js'];
    const user = 'server/lib/user.test.js';
    const bystander = 'server/lib/bystander.test.js';
    const report = join(root, 'report.json');
    const vitest = (files, extra = []) => spawnSync(process.execPath, [join(import.meta.dirname, '../../server/node_modules/vitest/vitest.mjs'),
      'run', ...files.map((rel) => rel.replace(/^server\//, '')), '--config', 'vitest.probe.config.mjs', '--reporter=json', `--outputFile=${report}`, ...extra], {
      cwd: join(root, 'server'), encoding: 'utf8', timeout: 60000,
      env: { ...process.env, PORTOS_CI_TEST_SELECTION: '', PORTOS_TEST_MEMO: 'off' },
    });

    // A trusted green full run records both suites (v2 records, with digests).
    const full = plan({ listTests: () => tests, repoFiles: [user, bystander] });
    const green = vitest(full.run, ['--experimental.recordDependencies']);
    expect(green.status, green.stderr).toBe(0);
    const dependencies = readVitestDependencies(findVitestDependenciesFile(root, 'server'), 'server');
    expect(dependencies?.get(user)).toContain('server/lib/probeLazy.js');
    expect(dependencies.get(bystander)).not.toContain('server/lib/probeLazy.js');
    const passed = passedTestFiles(fileResultsFromReport(report), { repoRoot: root, status: 0, runReport: { reason: 'passed', errorCount: 0 } });
    expect(passed).toEqual(expect.arrayContaining([user, bystander]));
    recordTestMemo({ scope: 'server', repoRoot: root, memoDir, plan: full, passed, dependencies, source: 'ci', commit: 'abc' });
    expect(readMemoRecord(memoDir, 'server', bystander).digests).toHaveLength(dependencies.get(bystander).length);

    // Break the lazy module. Before #16424 the hub's lazy edge selected every importer.
    writeFileSync(join(root, 'server/lib/probeLazy.js'), 'export const answer = () => 41;\n');
    const related = (overrides = {}) => plan({ mode: 'related', listTests: () => tests, repoFiles: [], repoSources: ['server/lib/probeLazy.js'], ...overrides });
    const unnarrowed = related({ readRecord: (dir, scope, test) => ({ modules: readMemoRecord(dir, scope, test)?.modules ?? null, digests: null }) });
    expect(unnarrowed.selected).toEqual([bystander, user]);
    const narrowed = related();
    expect(narrowed.narrowed).toBeGreaterThanOrEqual(2);
    expect(narrowed.selected).toEqual([user]);
    expect(narrowed.run).toEqual([user]);

    // A restored narrowing record exists only on the bystander's shard.
    // Its absence on siblings cannot change ownership or drop an explicit file.
    const candidates = tests.map((test) => `server/${test}`);
    const count = candidates.length;
    const siblingPlans = (repoFiles) => Array.from({ length: count }, (_, i) => {
      const shard = { index: i + 1, count };
      const owned = vitestShardSlice(candidates, { ...shard, repoRoot: root, scope: 'server' });
      const reads = [];
      const result = related({ repoFiles, shard, readRecord: (dir, scope, test) => {
        reads.push(test);
        return owned.includes(bystander) ? readMemoRecord(dir, scope, test) : null;
      } });
      expect(reads).toEqual(owned);
      return { owned, result };
    });
    expect(siblingPlans([]).flatMap(({ result }) => result.run)).toEqual([user]);
    for (const { owned, result } of siblingPlans([bystander])) {
      expect(result.slice).toEqual(owned.filter((test) => test === user || test === bystander));
    }

    const red = vitest(narrowed.run);
    expect(red.status).toBe(1);
    expect(fileResultsFromReport(report)).toEqual([expect.objectContaining({ file: join(root, user), status: 'failed' })]);
  }, 120000);

  it('keys the backup and bootstrap suites according to whether the migration runner executed', () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'portos-backup-record-')));
    const server = join(repoRootDir, 'server');
    const config = join(root, 'probe.mjs');
    const cacheDir = join(root, 'server/.cache/vitest');
    const mocked = 'server/services/bootstrap.test.js';
    const suite = 'server/services/backup.manifestScope.test.js';
    const reader = 'scripts/lib/fileMigrationRunner.js';
    // Keep the depfile and transform cache in the fixture while both full suites run.
    writeFileSync(config, `import server from ${JSON.stringify(pathToFileURL(join(server, 'vitest.config.js')).href)};
      const { projects, ...test } = server.test;
      export default { ...server, cacheDir: ${JSON.stringify(cacheDir)}, test: { ...test, fsModuleCachePath: ${JSON.stringify(join(cacheDir, 'modules'))} } };`);
    const env = { ...process.env, PORTOS_CI_TEST_SELECTION: '', PORTOS_PREGATE_MAX_WORKERS: '1' };
    delete env.PORTOS_TEST_TEMP_ROOT;
    delete env.VITEST_POOL_ID;
    delete env.VITEST_WORKER_ID;
    const result = spawnSync(process.execPath, [join(server, 'node_modules/vitest/vitest.mjs'),
      'run', posix.relative('server', suite), posix.relative('server', mocked), '--configLoader', 'native', '--config', config,
      '--experimental.recordDependencies', '--maxWorkers', '1', '--reporter=dot'], { cwd: server, env, encoding: 'utf8', timeout: 240_000 });
    expect(result.status, [result.error?.message, result.stdout, result.stderr].filter(Boolean).join('\n')).toBe(0);
    const bySuite = readVitestDependencies(vitestDependenciesPath(root, 'server'), 'server');
    expect(bySuite.get(suite)).toContain('scripts/run-migrations.js');
    expect(bySuite.get(suite)).toContain(reader);
    expect(bySuite.get(mocked)).toContain('scripts/run-migrations.js');
    expect(bySuite.get(mocked)).not.toContain(reader);

    const disk = createDiskFs(repoRootDir, nodeFs, nodePath);
    const tracked = listRepositoryFiles(repoRootDir);
    // The cases are overlays on one disk snapshot. Read unchanged inputs once
    // while each analyzer still resolves and validates the overlay's facts.
    const snapshot = readInput => {
      const inputs = new Map();
      return rel => {
        if (!inputs.has(rel)) inputs.set(rel, readInput(rel));
        return inputs.get(rel);
      };
    };
    const read = snapshot(disk.read);
    const list = snapshot(disk.list);
    const kind = snapshot(disk.kind);
    const factsCache = createFactsCache();
    const verdicts = (tests, changed, appended = '\n') => {
      const keys = computeTestMemoKeys(tests, {
        workspace: 'server', listFiles: () => tracked, records: bySuite, factsCache,
        fs: {
          ...disk,
          read: rel => rel === changed ? Buffer.concat([read(rel), Buffer.from(appended)]) : read(rel),
          kind,
          list: rel => [...list(rel)],
        },
      });
      return tests.map(test => keys.get(test).recorded);
    };
    const [baseline, mockedBaseline] = verdicts([suite, mocked]);
    expect(baseline, baseline.reason).toMatchObject({ memoizable: true, key: expect.any(String) });
    expect(verdicts([suite], 'scripts/doctor.js')[0].key).toBe(baseline.key);
    const [changed] = verdicts([suite], 'server/services/backup/restore.js');
    expect(changed.memoizable).toBe(true);
    expect(changed.key).not.toBe(baseline.key);
    const [changedReader, mockedChangedReader] = verdicts([suite, mocked], reader);
    expect(changedReader.key).not.toBe(baseline.key);
    expect(mockedBaseline, mockedBaseline.reason).toMatchObject({ memoizable: true, key: expect.any(String) });
    expect(mockedChangedReader.key).toBe(mockedBaseline.key);

    // Replacing the scanner itself removes the basename guarantee.
    const scannerMock = "\nvi.mock('../../scripts/lib/migrationFiles.js', () => ({}));\n";
    expect(verdicts([suite], suite, scannerMock)[0]).toMatchObject({
      memoizable: false,
      reasons: expect.arrayContaining([`${reader}: names a path through scripts/lib/migrationFiles.js, which the test mocks`]),
    });
  }, 270_000);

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
      ...FILES,
      'server/lib/onlyFast.js': 'export const fast = 1;\n',
      'server/lib/onlySlow.js': 'export const slow = 1;\n',
      // Globals, not `import … from 'vitest'`: the fixture's vitest package is a stub.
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
      'server/vitest.probe.config.mjs': "export default { cacheDir: '.cache/vitest', test: { globals: true, include: ['lib/**/*.test.js'], maxWorkers: 1 } };\n",
    });
    const caseFilter = browserTestProfileArgs(profile);
    const report = join(root, 'report.json');
    const vitest = (files) => spawnSync(process.execPath, [join(import.meta.dirname, '../../server/node_modules/vitest/vitest.mjs'),
      'run', ...files.map((rel) => rel.replace(/^server\//, '')), '--config', 'vitest.probe.config.mjs', '--reporter=json', `--outputFile=${report}`,
      '--experimental.recordDependencies', ...caseFilter], {
      cwd: join(root, 'server'), encoding: 'utf8', timeout: 60000,
      env: { ...process.env, PORTOS_CI_TEST_SELECTION: '', PORTOS_TEST_MEMO: 'off' },
    });
    const filteredPlan = () => plan({
      listTests: () => ['lib/filtered.test.js', 'lib/capabilityGated.test.js', 'lib/idle.test.js'],
      repoFiles: [filtered, capabilityGated], caseFilter,
    });
    const record = (planned) => recordTestMemo({ scope: 'server', repoRoot: root, memoDir, plan: planned, source: 'ci', commit: 'abc',
      passed: passedTestFiles(fileResultsFromReport(report), { repoRoot: root, caseFilter, status: 0, runReport: { reason: 'passed', errorCount: 0 } }),
      dependencies: readVitestDependencies(findVitestDependenciesFile(root, 'server'), 'server') });

    // Unseeded: Vitest writes the depfile but no record for the file.
    const unseeded = filteredPlan();
    expect(vitest(unseeded.run).status).toBe(0);
    expect(findVitestDependenciesFile(root, 'server')).toBe(vitestDependenciesPath(root, 'server'));
    expect(readVitestDependencies(findVitestDependenciesFile(root, 'server'), 'server').get(filtered)).toBeUndefined();

    // Seeded: the record is what the cases that ran loaded. The seed for a file that never ran stays empty and is dropped.
    clearVitestDependencies(root, 'server');
    const seeded = filteredPlan();
    seedVitestDependencies(root, 'server', [...seeded.run, idle]);
    expect(vitest(seeded.run).status).toBe(0);
    const dependencies = readVitestDependencies(findVitestDependenciesFile(root, 'server'), 'server');
    expect(dependencies.get(filtered)).toEqual(['server/lib/filtered.test.js', 'server/lib/onlyFast.js']);
    expect(dependencies.get(capabilityGated)).toEqual([capabilityGated]);
    expect(dependencies.has(idle)).toBe(false);
    expect(record(seeded)).toEqual({ written: 2, unrecorded: [] });
    // Stored without digests: a filtered record must never narrow related selection for a run that skips nothing.
    expect(readMemoRecord(memoDir, 'server', filtered)).toEqual({ modules: ['server/lib/filtered.test.js', 'server/lib/onlyFast.js'], digests: null, served: null });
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
