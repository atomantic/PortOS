import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import * as nodeFs from 'node:fs';
import * as nodePath from 'node:path';
import { computeTestMemoKeys } from './lib/testMemo/analyzer.js';
import { createDiskFs, relatedTests } from './lib/testMemo.js';
import { vitestShardSlice } from './lib/testMemoRunner.js';
import { toWorkspacePath } from './lib/workspaceTests.js';
import { getAlwaysRunTests } from './lib/ciPlanRules.js';
import { REPORTING_NPM, installFakeNpm } from './lib/fakeNpmFixture.js';

// Keep nested Vitest's own scratch under its separately owned pvt-* root,
// just like the workspace configs; reporter diagnostics stay outside it.
const FIXTURE_CONFIG = `
  import { bootstrapVitestTempRoot } from ${JSON.stringify(new URL('./lib/vitestTempRoot.js', import.meta.url).href)};
  // Beside the config, not in <fixture>/node_modules/.vite, so removing the fixture removes the cache.
  const cacheDir = import.meta.dirname + '/.vitest-cache';
  bootstrapVitestTempRoot();
  export default { cacheDir,
    test: { globals: true, maxWorkers: 1, testTimeout: 60000,
    globalSetup: [${JSON.stringify(new URL('./vitestTempRootSetup.js', import.meta.url).href)}] } };
`;

// The fake npm process stands in for the Vitest worker and reports its empty
// repository read set when dependency recording is active.
const FAKE_WORKER_READS = `
  if (process.argv.includes('--experimental.recordDependencies')) selection.include.forEach((file, index) => {
    const path = require('node:path');
    const test = path.posix.join('server', file);
    fs.writeFileSync(path.join(process.env.PORTOS_TEST_MEMO_SERVED_DIR, index + '.reads'), JSON.stringify({ test, files: [], directories: [] }));
  });
`;

it('hands Vitest the selection as a file, sliced by the runner for the matrix shard, never as --shard', () => {
  const fixture = mkdtempSync(join(tmpdir(), 'portos-related-shard-'));
  try {
    installFakeNpm(fixture, REPORTING_NPM);
    // The planner fans a large selection out (runnerShardCount in lib/ciPlanOutput.js), so
    // each shard must hand Vitest its slice rather than run the whole selection twice.
    // Related mode reaches this same handoff after planTestMemo widens the
    // selection; that union is pinned in lib/testMemoRunner.sharding.test.js and its
    // parity with `vitest related` on the fixture graph below, without walking
    // this whole repository's import graph here.
    const files = ['server/lib/example.test.js', 'scripts/example.test.js'];
    for (const [mode, shard, sources, expected] of [
      ['files', '', [], ['lib/example.test.js', '../scripts/example.test.js']],
      // Two explicit files split three ways: shard 2 of 3 gets exactly one of them.
      ['files', '2/3', [], [vitestShardSlice(files, { repoRoot: join(import.meta.dirname, '..'), scope: 'server', index: 2, count: 3 })].flat().map((rel) => toWorkspacePath('server', rel))],
    ]) {
      const result = spawnSync(process.execPath, [join(import.meta.dirname, 'run-ci-tests.js'), 'server'], {
        encoding: 'utf8', timeout: 120000,
        env: { ...process.env, PATH: `${fixture}${delimiter}${process.env.PATH}`,
          CI_TEST_MODE: mode, CI_SHARD: shard, PORTOS_TEST_MEMO: 'off',
          CI_TEST_SOURCES: JSON.stringify(sources),
          CI_TEST_FILES: JSON.stringify(files),
          GITHUB_ENV: '', GITHUB_STEP_SUMMARY: '' },
      });
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
      const { args, selection } = JSON.parse(result.stdout.split('\n').find(line => line.startsWith('{"args"')));
      expect(args.slice(0, 5), mode).toEqual(['run', 'test:ci', '--prefix', 'server', '--']);
      expect(args.some(arg => arg.startsWith('--shard')), mode).toBe(false);
      expect(args, mode).not.toContain('--experimental.recordDependencies');
      expect(selection.exclude, mode).toEqual([]);
      expect(selection.include, `${mode} ${shard}`).toEqual(expect.arrayContaining(expected));
      if (mode === 'files') expect(selection.include, shard).toHaveLength(expected.length);
    }
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
}, 150_000);

it.skipIf(process.platform === 'win32')('hands the browser plan to the supervised runner, refreshes it when audio changes, and rejects foreign files', () => {
  const fixture = mkdtempSync(join(tmpdir(), 'portos-preplanned-browser-'));
  const preplanned = join(fixture, 'browser-run.json');
  const output = join(fixture, 'github-output');
  const owned = 'server/services/musicVideo/animaticCapture.browser.test.js';
  const otherShard = 'server/services/musicVideo/composition/documentRenderAudioTimeline.browser.test.js';
  try {
    installFakeNpm(fixture, [
      REPORTING_NPM,
      'const report = process.argv.find(arg => arg.startsWith("--outputFile.json=")).slice("--outputFile.json=".length);',
      'require("fs").writeFileSync(report, JSON.stringify({ numPassedTests: 1, numFailedTests: 0, testResults: [] }));',
    ].join('\n'));
    const invoke = (script, args = [], env = {}) => spawnSync(process.execPath, [join(import.meta.dirname, script), 'server', ...args], {
      encoding: 'utf8', timeout: 120000,
      env: { ...process.env, PATH: `${fixture}${delimiter}${process.env.PATH}`, CI: '',
        CI_TEST_MODE: 'files', CI_SHARD: '3/7', CI_TEST_FILES: JSON.stringify([owned, otherShard]),
        PORTOS_CI_BROWSER_OWNER: 'browser', PORTOS_BROWSER_TEST_PROFILE: 'full', PORTOS_TEST_MEMO: 'off',
        PORTOS_CI_PREPLANNED_RUN: preplanned, PORTOS_CI_BEFORE_AUDIO_SETUP: '',
        PORTOS_CI_DIAGNOSTICS_DIR: join(fixture, 'diagnostics'),
        GITHUB_OUTPUT: output, GITHUB_ENV: '', GITHUB_STEP_SUMMARY: '', ...env,
      },
    });

    const plan = invoke('run-ci-tests.js', ['--check-remaining'], { PORTOS_CI_BEFORE_AUDIO_SETUP: '1' });
    expect(plan.status, plan.stderr).toBe(0);
    expect(readFileSync(output, 'utf8')).toBe('remaining=1\n');
    expect(JSON.parse(readFileSync(preplanned, 'utf8'))).toEqual({ run: [owned] });

    const run = invoke('watch-ci-tests.js');
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain('Using the preplanned selection of 1 browser test files.');
    const { args, selection } = JSON.parse(run.stdout.split('\n').find(line => line.startsWith('{"args"')));
    expect(args).toContain('--testNamePattern=^(?!.*\\[local-performance\\]).*$');
    expect(selection).toEqual({ include: [toWorkspacePath('server', owned)], exclude: [] });

    // A plan that matched earlier audio can no longer skip the whole shard.
    writeFileSync(preplanned, JSON.stringify({ run: [], ffmpeg: 'ffmpeg version fixture-before-setup' }));
    writeFileSync(output, '');
    const recheck = invoke('run-ci-tests.js', ['--check-remaining']);
    expect(recheck.status, recheck.stderr).toBe(0);
    expect(readFileSync(output, 'utf8')).toBe('remaining=1\n');
    expect(JSON.parse(readFileSync(preplanned, 'utf8'))).toEqual({ run: [owned] });

    writeFileSync(preplanned, JSON.stringify({ run: [otherShard] }));
    const invalid = invoke('run-ci-tests.js');
    expect(invalid.status).toBe(1);
    expect(invalid.stderr).toContain('Invalid preplanned browser test selection for this shard.');
    expect(invalid.stdout).not.toContain('{"args"');
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
}, 150_000);

it.skipIf(process.platform === 'win32')('runs the fake npm CommonJS payload from a checkout-local Vitest temp root', () => {
  const checkout = mkdtempSync(join(import.meta.dirname, '.fake-npm-esm-'));
  const fixture = join(checkout, 'temp');
  const selectionPath = join(fixture, 'selection.json');
  mkdirSync(fixture);
  try {
    writeFileSync(join(checkout, 'package.json'), JSON.stringify({ type: 'module' }));
    writeFileSync(selectionPath, JSON.stringify({ include: ['scripts/example.test.js'], exclude: [] }));
    installFakeNpm(fixture, REPORTING_NPM);
    const result = spawnSync(join(fixture, 'npm'), ['run', 'test:ci', '--', '--reporter=json'], {
      cwd: checkout, encoding: 'utf8', env: { ...process.env, PORTOS_CI_TEST_SELECTION: selectionPath },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ args: ['run', 'test:ci', '--', '--reporter=json'],
      selection: { include: ['scripts/example.test.js'], exclude: [] } });
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

it('runs the db scope through the server workspace\'s test:db:ci script with the same selection file', () => {
  const fixture = mkdtempSync(join(tmpdir(), 'portos-db-scope-'));
  try {
    installFakeNpm(fixture, REPORTING_NPM);
    const result = spawnSync(process.execPath, [join(import.meta.dirname, 'run-ci-tests.js'), 'db'], {
      encoding: 'utf8', timeout: 120000,
      env: { ...process.env, PATH: `${fixture}${delimiter}${process.env.PATH}`,
        CI_TEST_MODE: 'files', CI_SHARD: '', PORTOS_TEST_MEMO: 'off',
        CI_TEST_FILES: JSON.stringify(['server/services/dbAdmin.db.test.js']),
        GITHUB_ENV: '', GITHUB_STEP_SUMMARY: '' },
    });
    expect(result.status, result.stderr).toBe(0);
    const { args, selection } = JSON.parse(result.stdout.split('\n').find(line => line.startsWith('{"args"')));
    expect(args.slice(0, 5)).toEqual(['run', 'test:db:ci', '--prefix', 'server', '--']);
    expect(selection.include).toEqual(['services/dbAdmin.db.test.js']);
    expect(result.stdout).toMatch(/⏱ db files|⏱ db selected tests/);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
}, 150_000);

it('hands the DB plan, whole or by file, to the runner and reuses PR facts without writing to the memo', () => {
  const fixture = mkdtempSync(join(tmpdir(), 'portos-preplanned-db-'));
  const memoDir = join(fixture, 'memo');
  const preplanned = join(fixture, 'db-run.json');
  const output = join(fixture, 'github-output');
  try {
    installFakeNpm(fixture, REPORTING_NPM);
    const invoke = (args = [], env = {}) => spawnSync(process.execPath, [join(import.meta.dirname, 'run-ci-tests.js'), 'db', ...args], {
      encoding: 'utf8', timeout: 120000,
      env: { ...process.env, PATH: `${fixture}${delimiter}${process.env.PATH}`, CI: '',
        // Exercise the full DB inventory path without analyzing all DB suites twice.
        CI_TEST_MODE: 'full', CI_SHARD: '1/64', CI_TEST_FILES: '[]', CI_TEST_SOURCES: '[]',
        GITHUB_EVENT_NAME: 'pull_request', GITHUB_OUTPUT: output, GITHUB_ENV: '', GITHUB_STEP_SUMMARY: '',
        PORTOS_TEST_MEMO: '', PORTOS_TEST_MEMO_DIR: memoDir, PORTOS_TEST_MEMO_READ_DIRS: '',
        PORTOS_CI_PREPLANNED_RUN: preplanned, RUNNER_TEMP: fixture, ...env,
      },
    });
    const selectionOf = (result) => JSON.parse(result.stdout.split('\n').find(line => line.startsWith('{"args"')));
    const plan = invoke(['--check-remaining']);
    expect(plan.status, plan.stderr).toBe(0);
    const coldParses = Number(plan.stdout.match(/Parsed (\d+) files/)?.[1]);
    expect(coldParses).toBeGreaterThan(0);
    const { run } = JSON.parse(readFileSync(preplanned, 'utf8'));
    expect(run.length).toBeGreaterThan(0);
    expect(run.every(file => /(?:^|[/.])db\.test\.js$/.test(file))).toBe(true);
    expect(readFileSync(output, 'utf8')).toBe(`remaining=${run.length}\n`);
    expect(existsSync(join(fixture, 'portos-facts-cache', 'facts', 'db.json'))).toBe(true);
    expect(existsSync(memoDir)).toBe(false);

    const warm = invoke(['--check-remaining']);
    expect(warm.status, warm.stderr).toBe(0);
    const [, warmParses, reused] = warm.stdout.match(/Parsed (\d+) files, reused (\d+)/) ?? [];
    expect(Number(warmParses)).toBeLessThan(coldParses);
    expect(Number(reused)).toBeGreaterThan(0);
    expect(JSON.parse(readFileSync(preplanned, 'utf8')).run).toEqual(run);
    expect(existsSync(memoDir)).toBe(false);

    const executed = invoke();
    expect(executed.status, executed.stderr).toBe(0);
    expect(executed.stdout).toContain(`Using the preplanned selection of ${run.length} DB test files.`);
    const { args, selection } = selectionOf(executed);
    expect(args).not.toContain('--experimental.recordDependencies');
    expect(selection.include).toEqual(run.map(rel => toWorkspacePath('db', rel)));
    expect(existsSync(memoDir)).toBe(false);

    // A pull request names its DB files.
    const named = { CI_TEST_MODE: 'files', CI_SHARD: '', CI_TEST_FILES: JSON.stringify([run[0]]) };
    expect(invoke(['--check-remaining'], named).status).toBe(0);
    expect(JSON.parse(readFileSync(preplanned, 'utf8')).run).toEqual([run[0]]);
    expect(selectionOf(invoke([], named)).selection.include).toEqual([toWorkspacePath('db', run[0])]);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
}, 150_000);

describe('test memo through the real runner', () => {
  it('runs a selected file once, then skips it while its inputs are unchanged, and runs it again when they change', () => {
    const fixture = mkdtempSync(join(tmpdir(), 'portos-memo-e2e-'));
    const memoDir = join(fixture, 'memo');
    try {
      // A fake npm that reports every selected file as passed, so the contract
      // covers the runner's bookkeeping without a nested Vitest run.
      installFakeNpm(fixture, [
        'const fs = require("fs");',
        'const selection = JSON.parse(fs.readFileSync(process.env.PORTOS_CI_TEST_SELECTION, "utf8"));',
        FAKE_WORKER_READS,
        'const out = process.argv.find(a => a.startsWith("--outputFile.json=")).slice("--outputFile.json=".length);',
        `const repo = ${JSON.stringify(join(import.meta.dirname, '..'))};`,
        'const testResults = selection.include.map(rel => ({ name: require("path").resolve(repo, "server", rel), status: "passed", assertionResults: [{ status: "passed" }] }));',
        'fs.writeFileSync(out, JSON.stringify({ testResults }));',
        // The run-level report scripts/vitestRunDiagnostics.js would write; PORTOS_FAKE_LATE_ERROR simulates a rejection after the last test.
        'fs.writeFileSync(process.env.PORTOS_CI_DIAGNOSTICS_PATH, JSON.stringify({ reason: "passed", errorCount: process.env.PORTOS_FAKE_LATE_ERROR ? 1 : 0, errors: [] }));',
        'process.stdout.write("RAN " + JSON.stringify(selection.include) + "\\n");',
        'process.stdout.write("ARGS " + JSON.stringify(process.argv.slice(2)) + "\\n");',
      ].join('\n'));
      const test = 'scripts/lib/releaseTitle.test.js';
      const run = (extraEnv = {}) => spawnSync(process.execPath, [join(import.meta.dirname, 'run-ci-tests.js'), 'server'], {
        encoding: 'utf8', timeout: 120000,
        env: { ...process.env, PATH: `${fixture}${delimiter}${process.env.PATH}`,
          CI_TEST_MODE: 'files', CI_TEST_FILES: JSON.stringify([test]), CI_TEST_SOURCES: '[]',
          // An inherited PORTOS_TEST_MEMO=off (a developer's shell, a recording run) must not turn this contract off,
          // and an inherited CI_SHARD (a matrix job) must not slice the one selected file away.
          PORTOS_TEST_MEMO: '', CI_SHARD: '', PORTOS_TEST_MEMO_DIR: memoDir, PORTOS_TEST_MEMO_VERBOSE: '1', GITHUB_ENV: '', GITHUB_STEP_SUMMARY: '', GITHUB_EVENT_NAME: 'push', ...extraEnv },
      });
      // A green-looking report with a run-level error records nothing.
      const tainted = run({ PORTOS_FAKE_LATE_ERROR: '1' });
      expect(tainted.status, tainted.stderr).toBe(0);
      expect(tainted.stdout).toContain('RAN ');
      expect(tainted.stdout).not.toContain('recorded');

      // Pull-request jobs restore trusted memos but never publish them. Their
      // green test result must not pay to compute a disposable replacement.
      const pullRequestMemo = join(fixture, 'pull-request-memo');
      for (let attempt = 0; attempt < 2; attempt++) {
        const pr = run({ GITHUB_EVENT_NAME: 'pull_request', PORTOS_TEST_MEMO_DIR: pullRequestMemo });
        expect(pr.status, pr.stderr).toBe(0);
        expect(pr.stdout).toContain('RAN ["../scripts/lib/releaseTitle.test.js"]');
        expect(pr.stdout).not.toContain('recorded');
        expect(pr.stdout).not.toContain('--experimental.recordDependencies');
        expect(existsSync(pullRequestMemo) && readdirSync(pullRequestMemo).length > 0).toBe(false);
      }

      const first = run();
      expect(first.status, first.stderr).toBe(0);
      expect(first.stdout).toContain('🧠 Test memo: skipped 0 of 1 selected files (closure unchanged); running 1.');
      expect(first.stdout).toContain('RAN ["../scripts/lib/releaseTitle.test.js"]');
      // Two entries when this checkout's Vitest cache already holds a depfile for the file (a recorded key), one otherwise.
      expect(first.stdout).toMatch(/recorded [12] green entries for 1 passed files/);
      expect(first.stdout).toContain('--experimental.recordDependencies');

      const second = run();
      expect(second.status, second.stderr).toBe(0);
      expect(second.stdout).toContain('🧠 Test memo: skipped 1 of 1 selected files (closure unchanged); running 0.');
      expect(second.stdout).toMatch(new RegExp(`skipped ${test.replace(/[./]/g, '\\$&')} \\((?:recorded|floor) key\\)`));
      expect(second.stdout).not.toContain('RAN ');

      const trustedPr = run({ GITHUB_EVENT_NAME: 'pull_request' });
      expect(trustedPr.status, trustedPr.stderr).toBe(0);
      expect(trustedPr.stdout).toContain('skipped 1 of 1 selected files');
      expect(trustedPr.stdout).not.toContain('RAN ');

      // A passed file that stores nothing says why on a trusted run (#16545). The
      // stuck file can read checkout Git state, so neither key exists. A
      // declared guard is only counted.
      const stuck = 'scripts/ci-base-sha.test.js';
      const [guard] = getAlwaysRunTests();
      const unrecorded = { CI_TEST_FILES: JSON.stringify([stuck, guard]), PORTOS_TEST_MEMO_DIR: join(fixture, 'unrecorded-memo') };
      const trusted = run(unrecorded);
      expect(trusted.status, trusted.stderr).toBe(0);
      expect(trusted.stdout).toContain('recorded 0 green entries for 2 passed files');
      expect(trusted.stdout).toMatch(new RegExp(`🧠   not recorded: ${stuck.replace(/[./]/g, '\\$&')} \\(floor key: [^;]+; recorded key: [^)]+\\)\n`));
      expect(trusted.stdout).toContain('🧠   not recorded: 1 files never memoized by declaration (tree guard or always-run test, TEST_MEMO_NEVER or the test-memo: never marker).');
      expect(trusted.stdout.match(/not recorded:/g)).toHaveLength(2);
      const untrusted = run({ ...unrecorded, GITHUB_EVENT_NAME: 'pull_request' });
      expect(untrusted.status, untrusted.stderr).toBe(0);
      expect(untrusted.stdout).not.toContain('not recorded');

      // A gating environment variable is part of the key.
      const other = run({ PORTOS_TEST_QUIET: process.env.PORTOS_TEST_QUIET === '1' ? '' : '1' });
      expect(other.stdout).toContain('skipped 0 of 1 selected files');
      // Off restores the pre-memo behavior: no summary, the file runs.
      const off = run({ PORTOS_TEST_MEMO: 'off' });
      expect(off.stdout).not.toContain('🧠');
      expect(off.stdout).toContain('RAN ');
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  }, 200_000);

  it.each([
    ['server', 'scripts/lib/releaseTitle.test.js'],
    ['db', 'server/lib/db/schema/initDbSql.db.test.js'],
  ])('reports remaining %s tests via --check-remaining without running tests', (scope, test) => {
    const fixture = mkdtempSync(join(tmpdir(), 'portos-check-remaining-'));
    const memoDir = join(fixture, 'memo');
    const outputFile = join(fixture, 'github_output');
    try {
      installFakeNpm(fixture, [
        'const fs = require("fs");',
        'const selection = JSON.parse(fs.readFileSync(process.env.PORTOS_CI_TEST_SELECTION, "utf8"));',
        FAKE_WORKER_READS,
        'const out = process.argv.find(a => a.startsWith("--outputFile.json=")).slice("--outputFile.json=".length);',
        `const repo = ${JSON.stringify(join(import.meta.dirname, '..'))};`,
        'const testResults = selection.include.map(rel => ({ name: require("path").resolve(repo, "server", rel), status: "passed", assertionResults: [{ status: "passed" }] }));',
        'fs.writeFileSync(out, JSON.stringify({ testResults }));',
        'fs.writeFileSync(process.env.PORTOS_CI_DIAGNOSTICS_PATH, JSON.stringify({ reason: "passed", errorCount: 0, errors: [] }));',
        'process.stdout.write("RAN " + JSON.stringify(selection.include) + "\\n");',
      ].join('\n'));
      const invoke = (args, extraEnv = {}) => spawnSync(process.execPath, [join(import.meta.dirname, 'run-ci-tests.js'), scope, ...args], {
        encoding: 'utf8', timeout: 120000,
        env: { ...process.env, PATH: `${fixture}${delimiter}${process.env.PATH}`,
          CI_TEST_MODE: 'files', CI_TEST_FILES: JSON.stringify([test]), CI_TEST_SOURCES: '[]',
          PORTOS_TEST_MEMO: '', CI_SHARD: '', PORTOS_TEST_MEMO_DIR: memoDir,
          ...(scope === 'db' ? { PGDATABASE: 'portos_test', PORTOS_REQUIRE_DB: '1' } : {}),
          GITHUB_ENV: '', GITHUB_STEP_SUMMARY: '', GITHUB_OUTPUT: outputFile, GITHUB_EVENT_NAME: 'push', ...extraEnv },
      });

      writeFileSync(outputFile, '');
      const coldPlan = invoke(['--check-remaining']);
      expect(coldPlan.status, coldPlan.stderr).toBe(0);
      expect(coldPlan.stdout).not.toContain('RAN ');
      expect(readFileSync(outputFile, 'utf8')).toBe('remaining=1\n');
      expect(existsSync(join(memoDir, 'facts', `${scope}.json`))).toBe(true);

      const record = invoke([]);
      expect(record.status, record.stderr).toBe(0);
      expect(record.stdout).toContain('RAN ');

      writeFileSync(outputFile, '');
      const factsPath = join(memoDir, 'facts', `${scope}.json`);
      rmSync(factsPath);
      const warmPlan = invoke(['--check-remaining'], { GITHUB_EVENT_NAME: 'pull_request' });
      expect(warmPlan.status, warmPlan.stderr).toBe(0);
      expect(warmPlan.stdout).toContain('skipped 1 of 1 selected files');
      expect(existsSync(factsPath)).toBe(false);
      expect(warmPlan.stdout).toContain(`No ${scope} tests left to run.`);
      expect(warmPlan.stdout).not.toContain('RAN ');
      expect(readFileSync(outputFile, 'utf8')).toBe('remaining=0\n');

      if (scope === 'server') {
        writeFileSync(outputFile, '');
        const deferred = invoke(['--check-remaining'], {
          PORTOS_BROWSER_TEST_PROFILE: 'smoke',
          CI_TEST_FILES: JSON.stringify(['server/routes/musicVideoRichAuthoring.browser.test.js']),
        });
        expect(deferred.status, deferred.stderr).toBe(0);
        expect(deferred.stdout).toContain('Fidelity-only inputs require separate evidence.');
        expect(readFileSync(outputFile, 'utf8')).toBe('remaining=0\n');
      }
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  }, 150_000);

  it('selects the same files as `vitest related` on a fixture graph with a dynamic import', () => {
    const fixture = mkdtempSync(join(tmpdir(), 'portos-related-parity-'));
    try {
      const host = join(fixture, 'host');
      mkdirSync(host);
      writeFileSync(join(fixture, 'vitest.config.mjs'), FIXTURE_CONFIG);
      writeFileSync(join(fixture, 'a.js'), 'export const a = 1;\n');
      writeFileSync(join(fixture, 'b.js'), "export const load = () => import('./c.js');\n");
      writeFileSync(join(fixture, 'c.js'), 'export const c = 1;\n');
      writeFileSync(join(fixture, 'a.test.js'), "import { a } from './a.js';\ntest('a', () => { expect(a).toBe(1); });\n");
      writeFileSync(join(fixture, 'b.test.js'), "import { load } from './b.js';\ntest('b', async () => { expect((await load()).c).toBe(1); });\n");
      writeFileSync(join(fixture, 'plain.test.js'), "test('plain', () => { expect(1).toBe(1); });\n");
      // Vitest's JS entry through node: the .bin shim cannot be started by spawnSync on Windows.
      const vitest = join(import.meta.dirname, '..', 'server', 'node_modules', 'vitest', 'vitest.mjs');
      const env = { ...process.env, NODE_ENV: 'test', TMPDIR: host, TMP: host, TEMP: host, NODE_DISABLE_COMPILE_CACHE: '1', PORTOS_CI_TEST_SELECTION: '' };
      delete env.PORTOS_TEST_TEMP_ROOT;
      const viaVitest = (source) => {
        const report = join(fixture, `${source}.json`);
        const result = spawnSync(process.execPath, [vitest, 'related', `./${source}`, '--run', '--config', join(fixture, 'vitest.config.mjs'), '--root', fixture,
          '--reporter=json', `--outputFile=${report}`, '--passWithNoTests'], { cwd: fixture, encoding: 'utf8', env, timeout: 60000 });
        expect(result.error).toBeUndefined();
        return JSON.parse(readFileSync(report, 'utf8')).testResults.map(suite => suite.name.replace(/\\/g, '/').split('/').pop()).sort();
      };
      const keys = computeTestMemoKeys(['a.test.js', 'b.test.js', 'plain.test.js'], { fs: createDiskFs(fixture, nodeFs, nodePath), workspace: '.', env: {} });
      for (const source of ['a.js', 'b.js', 'c.js']) {
        expect(relatedTests(keys, [source]).sort(), source).toEqual(viaVitest(source));
      }
      expect(relatedTests(keys, ['c.js'])).toEqual(['b.test.js']);
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  }, 120_000);
});
