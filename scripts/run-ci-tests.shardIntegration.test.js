import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, dirname, join, relative } from 'path';
import { describe, expect, it } from 'vitest';
import { VITEST_PROJECT_NAMES, listRepositoryFiles, vitestDependenciesPath, vitestShardSlice } from './lib/testMemoRunner.js';
import { toWorkspacePath } from './lib/workspaceTests.js';
import { BROWSER_SUITES } from './lib/browserSuites.js';
import { staticImportClosure } from '../server/lib/staticImportGraph.js';
import { destroyGitSandbox, makeGitSandbox } from '../server/lib/gitTestRepo.js';
import { REPORTING_NPM, installFakeNpm } from './lib/fakeNpmFixture.js';
import { mergeTestMemoDirs } from './merge-test-memo.js';
import { readCiJobs } from './lib/ciWorkflowJobs.js';

const WORKFLOW = readFileSync(join(import.meta.dirname, '..', '.github', 'workflows', 'ci.yml'), 'utf8');

// The fake npm process stands in for the Vitest worker and reports its empty
// repository read set when dependency recording is active.
const FAKE_WORKER_READS = `
  if (process.argv.includes('--experimental.recordDependencies')) selection.include.forEach((file, index) => {
    const path = require('node:path');
    const test = path.posix.join('server', file);
    fs.writeFileSync(path.join(process.env.PORTOS_TEST_MEMO_SERVED_DIR, index + '.reads'), JSON.stringify({ test, files: [], directories: [] }));
  });
`;

// Guard admission hashes tree/index/status/refs. Keep synthetic proofs off
// the shared checkout, where other real suites may create source fixtures.
async function createRunnerSandbox(files) {
  const sandbox = await makeGitSandbox({ prefix: 'portos-runner-proof-' });
  const { scratch, repo } = sandbox;
  try {
    const sourceRoot = join(import.meta.dirname, '..');
    for (const source of staticImportClosure(join(sourceRoot, 'scripts/run-ci-tests.js')).files) {
      const destination = join(repo, relative(sourceRoot, source));
      mkdirSync(dirname(destination), { recursive: true });
      copyFileSync(source, destination);
    }
    writeFileSync(join(repo, 'package.json'), '{"type":"module"}');
    for (const path of files) {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), '// synthetic runner selection fixture\n');
    }
    const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
    git('config', 'core.hooksPath', join(scratch, 'empty-hooks'));
    git('add', '--all');
    git('commit', '-qm', 'runner selection fixture');
    // The nested CLI calls block this worker's event loop. Observe the idle
    // broker's exit first so a delayed IPC event cannot exceed its close budget.
    await globalThis.__portosGitSupervisorCleanup?.();
    return sandbox;
  } catch (error) {
    await destroyGitSandbox(scratch);
    throw error;
  }
}

it('classifies runner selections for local Vitest admission using their original mode', async () => {
  const selected = 'server/lib/selected.test.js';
  const source = 'server/lib/selected.js';
  const other = 'server/lib/other.test.js';
  const { scratch, repo } = await createRunnerSandbox([selected, source, other]);
  try {
    writeFileSync(join(repo, selected), "import './selected.js';\n");
    const setupUrl = new URL('./vitestTempRootSetup.js', import.meta.url).href;
    installFakeNpm(scratch, `
      const fs = require('node:fs');
      import(${JSON.stringify(setupUrl)}).then(({ isFocusedRun }) => {
        const { include } = JSON.parse(fs.readFileSync(process.env.PORTOS_CI_TEST_SELECTION, 'utf8'));
        console.log('ADMISSION ' + JSON.stringify({ include, focused: isFocusedRun({ _cliFilters: [] }) }));
      });
    `);
    for (const [mode, shard, files, sources, focused] of [
      ['files', '', [selected], [], true],
      ['related', '', [], [source], true],
      ['files', '1/2', [selected, other], [], false],
      ['full', '1/2', [], [], false],
    ]) {
      const result = spawnSync(process.execPath, [join(repo, 'scripts/run-ci-tests.js'), 'server'], {
        cwd: repo, encoding: 'utf8', timeout: 30_000,
        env: { ...process.env, PATH: `${scratch}${delimiter}${process.env.PATH}`,
          CI_TEST_MODE: mode, CI_SHARD: shard, PORTOS_TEST_MEMO: 'off', PORTOS_CI_TEST_FOCUSED: '1',
          CI_TEST_FILES: JSON.stringify(files), CI_TEST_SOURCES: JSON.stringify(sources) },
      });
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
      const evidence = result.stdout.split('\n').find(line => line.startsWith('ADMISSION '));
      expect(evidence, result.stdout).toBeDefined();
      const admission = JSON.parse(evidence.slice('ADMISSION '.length));
      expect(admission.focused, `${mode} ${shard}`).toBe(focused);
      expect(admission.include).toHaveLength(1);
      if (focused) expect(admission.include).toEqual(['lib/selected.test.js']);
    }
  } finally {
    await destroyGitSandbox(scratch);
  }
}, 120_000);

it('keeps a green shard\'s memo entries when a later sequential shard fails and skips only that shard on the rerun', async () => {
  const files = ['server/lib/shardA.test.js', 'server/lib/shardB.test.js', 'server/lib/shardC.test.js', 'server/lib/shardD.test.js'];
  const sandbox = await createRunnerSandbox(files);
  const { scratch: fixture, repo: root } = sandbox;
  try {
    for (const [file, source] of Object.entries({
      'server/vitest.config.js': 'export default {};',
      'server/vitest.setup.js': 'export {};',
      'scripts/vitestCiPool.js': 'export const vitestCiPool = () => ({});',
      'server/package.json': '{"name":"server"}',
      'server/package-lock.json': '{}',
      'server/node_modules/vitest/package.json': '{"version":"5.0.5"}',
    })) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), source);
    }
    // PORTOS_FAKE_FAIL names the one selected file that fails; the fake npm
    // supplies only the process/report boundary, never selection or memo logic.
    installFakeNpm(fixture, [
      'const fs = require("fs"), path = require("path");',
      'const args = process.argv.slice(2);',
      'const selection = JSON.parse(fs.readFileSync(process.env.PORTOS_CI_TEST_SELECTION, "utf8"));',
      FAKE_WORKER_READS,
      'const bad = process.env.PORTOS_FAKE_FAIL;',
      'const failed = selection.include.includes(bad);',
      'const report = args.find(a => a.startsWith("--outputFile.json=")).slice("--outputFile.json=".length);',
      'fs.writeFileSync(report, JSON.stringify({ numPassedTests: selection.include.length - (failed ? 1 : 0), numFailedTests: failed ? 1 : 0,',
      'testResults: selection.include.map(file => ({ name: path.resolve("server", file), status: file === bad ? "failed" : "passed", assertionResults: [{ status: file === bad ? "failed" : "passed" }] })) }));',
      'fs.writeFileSync(process.env.PORTOS_CI_DIAGNOSTICS_PATH, JSON.stringify({ reason: failed ? "failed" : "passed", errorCount: 0, errors: [] }));',
      'process.stdout.write("RAN " + JSON.stringify(selection.include) + "\\n");',
      'process.exitCode = failed ? 1 : 0;',
    ].join('\n'));
    const memoDir = join(fixture, 'memo');
    const run = (index, fail = '') => spawnSync(process.execPath, [join(root, 'scripts/run-ci-tests.js'), 'server'], {
      cwd: root, encoding: 'utf8', timeout: 120000,
      env: { ...process.env, PATH: `${fixture}${delimiter}${process.env.PATH}`,
        CI_TEST_MODE: 'files', CI_TEST_FILES: JSON.stringify(files), CI_TEST_SOURCES: '[]', CI_SHARD: `${index}/2`,
        PORTOS_TEST_MEMO: '', PORTOS_TEST_MEMO_DIR: memoDir, PORTOS_FAKE_FAIL: fail,
        GITHUB_EVENT_NAME: 'push', GITHUB_ENV: '', GITHUB_STEP_SUMMARY: '' },
    });
    const slices = [1, 2].map(index => vitestShardSlice(files, { repoRoot: root, scope: 'server', index, count: 2 }));
    // The two shards partition the selection exactly: no omitted or duplicated file.
    expect(slices.flat().sort()).toEqual([...files].sort());
    const failing = toWorkspacePath('server', slices[1][0]);

    const first = run(1, failing);
    expect(first.status, first.stderr).toBe(0);
    expect(first.stdout).toMatch(/recorded \d+ green entries/);

    const second = run(2, failing);
    expect(second.status).not.toBe(0);
    expect(second.stdout).not.toMatch(/recorded \d+ green entries/);

    // After the bounded fixture correction, shard 1 is skipped by the memo and shard 2 runs.
    const rerunFirst = run(1);
    expect(rerunFirst.status, rerunFirst.stderr).toBe(0);
    expect(rerunFirst.stdout).toContain(`skipped ${slices[0].length} of ${slices[0].length} selected files`);
    expect(rerunFirst.stdout).not.toContain('RAN ');
    const rerunSecond = run(2);
    expect(rerunSecond.status, rerunSecond.stderr).toBe(0);
    expect(rerunSecond.stdout).toContain('skipped 0 of');
    expect(rerunSecond.stdout).toContain('RAN ');
  } finally {
    await destroyGitSandbox(fixture);
  }
}, 150_000);

it('partitions complete browser profiles before per-shard memo reuse and preserves scoped owners', async () => {
  const sandbox = await createRunnerSandbox(BROWSER_SUITES);
  const { scratch: fixture, repo: root } = sandbox;
  try {
    // A tiny, deterministic base lets the real runner persist genuine memo
    // entries; fake npm supplies only the process/report boundary, not selection.
    for (const [file, source] of Object.entries({
      'server/vitest.config.js': 'export default {};',
      'server/vitest.setup.js': 'export {};',
      'scripts/vitestCiPool.js': 'export const vitestCiPool = () => ({});',
      'server/package.json': '{"name":"server"}',
      'server/package-lock.json': '{}',
      'server/node_modules/vitest/package.json': '{"version":"5.0.5"}',
    })) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), source);
    }
    installFakeNpm(fixture, [
      'const fs = require("fs"), path = require("path");',
      'const args = process.argv.slice(2);',
      'const selection = JSON.parse(fs.readFileSync(process.env.PORTOS_CI_TEST_SELECTION, "utf8"));',
      FAKE_WORKER_READS,
      'const report = args.find(a => a.startsWith("--outputFile.json=")).slice("--outputFile.json=".length);',
      'fs.writeFileSync(report, JSON.stringify({ numPassedTests: selection.include.length, numFailedTests: 0,',
      'testResults: selection.include.map(file => ({ name: path.resolve("server", file), status: "passed", assertionResults: [{ status: "passed" }] })) }));',
      'fs.writeFileSync(process.env.PORTOS_CI_DIAGNOSTICS_PATH, JSON.stringify({ reason: "passed", errorCount: 0 }));',
      // The depfile Vitest would merge into: which files the runner seeded, per project.
      `const depfile = ${JSON.stringify(vitestDependenciesPath(root, 'server'))};`,
      'const seeded = fs.existsSync(depfile) ? Object.fromEntries(Object.entries(JSON.parse(fs.readFileSync(depfile, "utf8")).projects).map(([name, project]) => [name, Object.keys(project.files).sort()])) : null;',
      // Then what Vitest does with a seeded file: merge the modules the run loaded into its record.
      'if (seeded && args.includes("--experimental.recordDependencies")) fs.writeFileSync(depfile, JSON.stringify({ version: 2, projects: { "": { modules: selection.include,',
      '  files: Object.fromEntries(selection.include.map((file, index) => [file, { at: 1, deps: [index] }])) } } }));',
      'process.stdout.write(JSON.stringify({ args, selection, seeded }) + "\\n");',
    ].join('\n'));
    const run = (index, { profile = 'full', files = BROWSER_SUITES, memo = null, event = 'push' } = {}) => {
      const result = spawnSync(process.execPath, [join(root, 'scripts/run-ci-tests.js'), 'server'], {
        cwd: root, encoding: 'utf8', timeout: 120000,
        env: { ...process.env, PATH: `${fixture}${delimiter}${process.env.PATH}`,
          CI_TEST_MODE: 'files', CI_TEST_FILES: JSON.stringify(files), CI_SHARD: `${index}/2`,
          PORTOS_CI_BROWSER_OWNER: 'browser', PORTOS_BROWSER_TEST_PROFILE: profile,
          PORTOS_TEST_MEMO: memo ? '' : 'off', PORTOS_TEST_MEMO_DIR: memo || '',
          GITHUB_EVENT_NAME: event, GITHUB_ENV: '', GITHUB_STEP_SUMMARY: '' },
      });
      const line = result.stdout.split('\n').find(line => line.startsWith('{"args"'));
      return { ...result, reported: line ? JSON.parse(line) : null };
    };
    // The listing a directory past the limit is keyed from: tracked files and
    // untracked ones a commit would pick up, never what git ignores; no answer outside a checkout.
    // The fixture states its own ignore rules: a runner has no global one for installs or caches.
    writeFileSync(join(root, '.gitignore'), 'ignored.log\nnode_modules\n/server/.cache/\n');
    writeFileSync(join(root, 'ignored.log'), 'local\n');
    writeFileSync(join(root, 'untracked.js'), 'export {};\n');
    const listed = listRepositoryFiles(root);
    expect(listed).toEqual(expect.arrayContaining(['.gitignore', 'untracked.js', 'scripts/run-ci-tests.js', ...BROWSER_SUITES]));
    expect(listed).not.toContain('ignored.log');
    expect(listed.some(file => file.startsWith('server/.cache/') || file.includes('node_modules/'))).toBe(false);
    expect(listRepositoryFiles(fixture)).toBeNull();
    const selections = {};
    for (const profile of ['full', 'smoke']) {
      const runs = [1, 2].map(index => run(index, { profile }));
      for (const result of runs) {
        expect(result.status, result.stderr).toBe(0);
        expect(result.reported.args.some(arg => arg.startsWith('--shard'))).toBe(false);
      }
      const slices = runs.map(result => result.reported.selection.include);
      const expected = BROWSER_SUITES.filter(file => profile !== 'smoke' || !file.endsWith('/musicVideoRichAuthoring.browser.test.js'))
        .map(file => toWorkspacePath('server', file)).sort();
      expect(slices.flat().sort()).toEqual(expected);
      expect(new Set(slices.flat()).size).toBe(expected.length);
      selections[profile] = slices;
    }
    const firstCount = selections.full[0].length;
    const owner = file => selections.full.findIndex(files => files.includes(file));
    expect(owner('services/musicVideo/documentRender.browser.test.js')).not.toBe(owner('services/htmlComposition/index.test.js'));
    expect(owner('services/musicVideo/documentRenderAudioTimeline.browser.test.js')).not.toBe(owner('services/musicVideo/documentRender.browser.test.js'));
    // The serial capture and parallel parity suite share an owner so the other
    // runner can absorb the rich authoring and catalog capture workload.
    const animaticOwner = owner('services/musicVideo/animaticCapture.browser.test.js');
    expect(animaticOwner).toBe(owner('services/musicVideo/documentTemplateParity.browser.test.js'));
    expect(animaticOwner).not.toBe(owner('routes/musicVideoRichAuthoring.browser.test.js'));
    const gpu = 'lib/film/filmLookGpu.browser.test.js';
    expect(owner(gpu)).toBe(0);
    expect(selections.smoke[1]).toContain(gpu);
    expect(selections.smoke[0]).toContain('services/musicVideo/animaticCapture.browser.test.js');
    // A scoped list must retain the canonical owners rather than re-numbering
    // its entries. Memo entries in only one shard must not move another file.
    const subset = BROWSER_SUITES.filter(file => /documentRender|filmLookGpu|htmlComposition|RichAuthoring/.test(file));
    for (const [profile, slices] of Object.entries(selections)) {
      for (const index of [1, 2]) {
        const scoped = run(index, { files: subset, profile });
        expect(scoped.status, scoped.stderr).toBe(0);
        expect(scoped.reported.selection.include).toEqual(slices[index - 1].filter(file => subset.includes(`server/${file}`)));
      }
    }
    // Vitest records nothing for a name-filtered run unless each file has a record to merge
    // into (#16545): a recording run seeds one per file and project, and no other run does.
    for (const result of Object.values(selections).flat()) expect(result).not.toBeNull();
    const depfile = vitestDependenciesPath(root, 'server');
    const staleDepfile = JSON.stringify({ version: 2, projects: { '': { modules: [], files: { 'stale.test.js': { deps: [] } } } } });
    mkdirSync(dirname(depfile), { recursive: true });
    writeFileSync(depfile, staleDepfile);
    const otherDepfile = join(dirname(depfile), '..', 'old-project', 'dependencies.json');
    mkdirSync(dirname(otherDepfile), { recursive: true });
    writeFileSync(otherDepfile, staleDepfile);
    const readOnly = run(1, { memo: join(fixture, 'pull-request-memo'), event: 'pull_request' });
    expect(readOnly.status, readOnly.stderr).toBe(0);
    expect(readOnly.reported.args).not.toContain('--experimental.recordDependencies');
    expect(readFileSync(depfile, 'utf8')).toBe(staleDepfile);
    expect(readFileSync(otherDepfile, 'utf8')).toBe(staleDepfile);
    const memo = join(fixture, 'first-shard-memo');
    const seed = run(1, { memo });
    expect(seed.status, seed.stderr).toBe(0);
    expect(existsSync(otherDepfile)).toBe(false);
    expect(seed.stdout).toMatch(/recorded \d+ green entries/);
    expect(seed.reported.args).toEqual(expect.arrayContaining(['--experimental.recordDependencies', '--testNamePattern=^(?!.*\\[local-performance\\]).*$']));
    expect(seed.reported.seeded).toEqual(Object.fromEntries(VITEST_PROJECT_NAMES.map(name => [name, [...selections.full[0]].sort()])));
    // The filtered run's records feed its own recorded key and carry no digests, so they never narrow another profile's selection.
    const records = readdirSync(join(memo, 'records', 'server')).map(name => JSON.parse(readFileSync(join(memo, 'records', 'server', name), 'utf8')));
    expect(records.map(record => record.test).sort()).toEqual(selections.full[0].map(file => `server/${file}`).sort());
    for (const record of records) expect(record).toEqual({ test: record.test, modules: [record.test], recordedAt: expect.any(String) });
    const recordedDepfile = readFileSync(depfile, 'utf8');
    const reused = run(1, { memo });
    expect(readFileSync(depfile, 'utf8')).toBe(recordedDepfile);
    expect(reused.status, reused.stderr).toBe(0);
    expect(reused.stdout).toContain(`skipped ${firstCount} of ${firstCount} selected files`);
    expect(reused.reported).toBeNull();
    const secondMemo = join(fixture, 'second-shard-memo');
    const fresh = run(2, { memo: secondMemo });
    expect(fresh.status, fresh.stderr).toBe(0);
    expect(fresh.reported.selection.include).toEqual(selections.full[1]);
    const smoke = { profile: 'smoke', event: 'pull_request' };
    const withoutFormerOwner = run(2, { ...smoke, memo: secondMemo });
    expect(withoutFormerOwner.status, withoutFormerOwner.stderr).toBe(0);
    expect(withoutFormerOwner.reported.selection.include).toEqual([gpu]);
    expect(withoutFormerOwner.reported.args).not.toContain('--experimental.recordDependencies');

    const mergedMemo = join(fixture, 'merged-memo');
    expect(mergeTestMemoDirs(mergedMemo, [memo, secondMemo]).sources).toBe(2);
    const withFormerOwner = run(2, { ...smoke, memo: mergedMemo });
    expect(withFormerOwner.status, withFormerOwner.stderr).toBe(0);
    const smokeCount = selections.smoke[1].length;
    expect(withFormerOwner.stdout).toContain(`skipped ${smokeCount} of ${smokeCount} selected files`);
    expect(withFormerOwner.reported).toBeNull();

    writeFileSync(join(root, 'server', gpu), 'export const changed = true;\n');
    const changedInputs = run(2, { ...smoke, memo: mergedMemo });
    expect(changedInputs.status, changedInputs.stderr).toBe(0);
    expect(changedInputs.reported.selection.include).toEqual([gpu]);
    const mixed = run(1, { files: [...BROWSER_SUITES, 'server/lib/example.test.js'] });
    expect(mixed.status).not.toBe(0);
    expect(mixed.stderr).toContain('Unregistered browser shard inputs');
    expect(mixed.reported).toBeNull();
  } finally {
    await destroyGitSandbox(fixture);
  }
}, 150_000);

it('keeps explicit browser selectors with their owner', async () => {
  const browser = 'server/services/musicVideo/documentTemplates/shared/toonWorld.browser.test.js';
  const ordinary = 'scripts/example.test.js';
  const { scratch: fixture, repo: root } = await createRunnerSandbox([browser, ordinary]);
  const run = ({ owner, files }) => spawnSync(process.execPath, [join(root, 'scripts/run-ci-tests.js'), 'server'], {
    cwd: root, encoding: 'utf8', timeout: 10000,
    env: { ...process.env, PATH: `${fixture}${delimiter}${process.env.PATH}`, CI_SHARD: '',
      CI_TEST_MODE: 'files', CI_TEST_FILES: JSON.stringify(files), CI_TEST_SOURCES: '[]',
      CI: 'true', PORTOS_CI_BROWSER_OWNER: owner, PORTOS_BROWSER_TEST_PROFILE: undefined,
      PORTOS_TEST_MEMO: 'off', GITHUB_ENV: '', GITHUB_STEP_SUMMARY: '' },
  });
  try {
    expect(BROWSER_SUITES).toContain(browser);
    installFakeNpm(fixture, REPORTING_NPM);
    const unitOnly = run({ owner: 'unit', files: [browser] });
    expect(unitOnly.error).toBeUndefined();
    expect(unitOnly.status, unitOnly.stderr).toBe(0);
    expect(unitOnly.stdout).toContain('No server tests selected');
    expect(unitOnly.stdout).not.toContain('{"args"');

    // A mixed selection still runs its ordinary contract, and dedicated
    // browser / local / Windows callers keep explicitly selected coverage.
    const mixed = run({ owner: 'unit', files: [ordinary, browser] });
    expect(mixed.status, mixed.stderr).toBe(0);
    const selectionOf = (result) => JSON.parse(result.stdout.split('\n').find(line => line.startsWith('{"args"'))).selection.include;
    expect(selectionOf(mixed)).toEqual(['../scripts/example.test.js']);
    const owned = run({ owner: 'browser', files: [browser] });
    expect(owned.status, owned.stderr).toBe(0);
    expect(selectionOf(owned)).toEqual([toWorkspacePath('server', browser)]);
    const local = run({ owner: '', files: [browser] });
    expect(local.status, local.stderr).toBe(0);
    expect(selectionOf(local)).toEqual([toWorkspacePath('server', browser)]);
  } finally {
    await destroyGitSandbox(fixture);
  }
});

it('keeps explicit DB selectors with the DB runner (#13455)', async () => {
  const dbTest = 'server/services/github/githubNotifications.db.test.js';
  const ordinary = 'scripts/example.test.js';
  const { scratch: fixture, repo: root } = await createRunnerSandbox([dbTest, ordinary]);
  const run = ({ files }) => spawnSync(process.execPath, [join(root, 'scripts/run-ci-tests.js'), 'server'], {
    cwd: root, encoding: 'utf8', timeout: 10000,
    env: { ...process.env, PATH: `${fixture}${delimiter}${process.env.PATH}`, CI_SHARD: '',
      CI_TEST_MODE: 'files', CI_TEST_FILES: JSON.stringify(files), CI_TEST_SOURCES: '[]',
      CI: 'true',
      PORTOS_TEST_MEMO: 'off', GITHUB_ENV: '', GITHUB_STEP_SUMMARY: '' },
  });
  try {
    installFakeNpm(fixture, REPORTING_NPM);
    // A mixed selection runs only the ordinary non-DB server contract.
    const mixed = run({ files: [ordinary, dbTest] });
    expect(mixed.status, mixed.stderr).toBe(0);
    const selectionOf = (res) => JSON.parse(res.stdout.split('\n').find(line => line.startsWith('{"args"'))).selection.include;
    expect(selectionOf(mixed)).toEqual(['../scripts/example.test.js']);

    // A DB-only selection prints "No server tests selected" and exits 0 without invoking Vitest.
    const soleDb = run({ files: [dbTest] });
    expect(soleDb.status, soleDb.stderr).toBe(0);
    expect(soleDb.stdout).toContain('No server tests selected');
    expect(soleDb.stdout).not.toContain('{"args"');
  } finally {
    await destroyGitSandbox(fixture);
  }
});

it('rejects empty browser coverage except explicitly deferred smoke-only inputs', () => {
  for (const [profile, files, expected] of [
    ['fidelity', [], 1], ['fidelity', ['server/lib/film/filmLook.browser.test.js'], 1],
    ['full', [], 1], ['smoke', [], 1],
    ['smoke', ['server/routes/musicVideoRichAuthoring.browser.test.js'], 0],
  ]) {
    const result = spawnSync(process.execPath, [join(import.meta.dirname, 'run-ci-tests.js'), 'server'], {
      encoding: 'utf8', timeout: 10000,
      env: { ...process.env, PORTOS_BROWSER_TEST_PROFILE: profile, CI_TEST_MODE: 'files',
        CI_TEST_FILES: JSON.stringify(files), GITHUB_ENV: '', GITHUB_STEP_SUMMARY: '' },
    });
    expect(result.error).toBeUndefined();
    expect(result.status, `${profile}: ${result.stderr}`).toBe(expected);
  }
});

describe('always-run guard time budget through the real runner (#16551, #16996)', () => {
  it('fails the run on a guard or a runner check over budget only when enforced in isolated passes', () => {
    const fixture = mkdtempSync(join(tmpdir(), 'portos-guard-budget-'));
    try {
      // Every selected file passes. The standalone guard reports a wall time over the CI
      // budget; the runner's total is long, but only its slow check is over, and one more
      // check is over only by the load time the runner logs for it.
      installFakeNpm(fixture, [
        'const fs = require("fs");',
        'const selection = JSON.parse(fs.readFileSync(process.env.PORTOS_CI_TEST_SELECTION, "utf8"));',
        'const out = process.argv.find(a => a.startsWith("--outputFile.json=")).slice("--outputFile.json=".length);',
        `const repo = ${JSON.stringify(join(import.meta.dirname, '..'))};`,
        'const slow = process.env.FAKE_SLOW_GUARD;',
        'const testResults = selection.include.map(rel => rel.endsWith("repo.guard.test.js")',
        '  ? { name: require("path").resolve(repo, "server", rel), status: "passed", startTime: 0, endTime: 9000, assertionResults: [',
        '    { status: "passed", ancestorTitles: ["slowCheck", "case"], duration: slow === "no-such-file" ? 5 : 4500 },',
        '    { status: "passed", ancestorTitles: ["fastCheck", "case"], duration: 5 }] }',
        '  : { name: require("path").resolve(repo, "server", rel), status: "passed", startTime: 0,',
        '    endTime: rel === slow ? 6500 : 10, assertionResults: [{ status: "passed" }] });',
        'if (process.env.PORTOS_GUARD_LOAD_LOG) process.stdout.write("GUARD_LOAD_LOG\\n");',
        'if (selection.include.some(rel => rel.endsWith("repo.guard.test.js")) && process.env.PORTOS_GUARD_LOAD_LOG) {',
        '  fs.appendFileSync(process.env.PORTOS_GUARD_LOAD_LOG, JSON.stringify({ runner: "server/test/guards/repo.guard.test.js", check: "fastCheck", ms: slow === "no-such-file" ? 1 : 4600 }) + "\\n");',
        '}',
        'fs.writeFileSync(out, JSON.stringify({ testResults }));',
        'fs.writeFileSync(process.env.PORTOS_CI_DIAGNOSTICS_PATH, JSON.stringify({ reason: "passed", errorCount: 0, errors: [] }));',
        'process.stdout.write("RAN " + JSON.stringify(selection.include) + "\\n");',
      ].join('\n'));
      const guard = 'server/lib/apiRouteParity.test.js';
      const guardSelector = 'lib/apiRouteParity.test.js';
      const runner = 'server/test/guards/repo.guard.test.js';
      const scheduled = 'scripts/generate-prompt-stage-call-sites.test.js';
      const other = 'scripts/lib/releaseTitle.test.js';
      const run = (extraEnv) => spawnSync(process.execPath, [join(import.meta.dirname, 'run-ci-tests.js'), 'server'], {
        encoding: 'utf8', timeout: 120000,
        env: { ...process.env, PATH: `${fixture}${delimiter}${process.env.PATH}`, FAKE_SLOW_GUARD: guardSelector,
          CI_TEST_MODE: 'files', CI_TEST_FILES: JSON.stringify([other, guard, runner, scheduled]), CI_TEST_SOURCES: '[]',
          PORTOS_TEST_MEMO: 'off', CI_SHARD: '', CI_GUARD_BUDGET: '', GITHUB_ENV: '', GITHUB_STEP_SUMMARY: '', ...extraEnv },
      });
      const over = `${guard} 6.5s; ${runner} > fastCheck 4.6s; ${runner} > slowCheck 4.5s over the 4.0s per-guard budget.`;
      const ranSets = (stdout) => (stdout.match(/^RAN .*$/gm) ?? []).map((line) => JSON.parse(line.slice(4)).sort());

      const enforced = run({ CI_GUARD_BUDGET: 'enforce' });
      expect(enforced.status).toBe(1);
      expect(enforced.stdout.match(/^GUARD_LOAD_LOG$/gm)).toHaveLength(2);
      expect(enforced.stderr).toContain(`::error title=Guard over its time budget::${over}`);
      expect(enforced.stderr).toContain(`❌ run-ci-tests: Guard over its time budget: ${over}`);
      expect(ranSets(enforced.stdout)).toEqual([[guardSelector, 'test/guards/repo.guard.test.js'], [`../${scheduled}`], [`../${other}`]]);
      const timings = enforced.stdout.split('\n')
        .filter(line => line.startsWith('⏱️ Guard timing '));
      expect(timings.sort()).toEqual([
        `⏱️ Guard timing ${guard} 6500.0ms`,
        `⏱️ Guard timing ${runner} > slowCheck 4500.0ms`,
        `⏱️ Guard timing ${runner} > fastCheck 4605.0ms`,
        `⏱️ Guard timing ${scheduled} 10.0ms`,
      ].sort());

      const slowScheduled = run({ CI_GUARD_BUDGET: 'enforce', FAKE_SLOW_GUARD: `../${scheduled}` });
      expect(slowScheduled.status).toBe(1);
      expect(slowScheduled.stderr).toContain(`❌ run-ci-tests: Guard over its time budget: ${scheduled} 6.5s over the 4.0s per-guard budget.`);

      // An over-budget fixture stays in the normal pass and emits no guard timing.
      const ordinary = run({});
      expect(ordinary.status, ordinary.stderr).toBe(0);
      expect(ranSets(ordinary.stdout)).toEqual([[guardSelector, `../${other}`, `../${scheduled}`, 'test/guards/repo.guard.test.js'].sort()]);
      expect(ordinary.stdout + ordinary.stderr).not.toMatch(/GUARD_LOAD_LOG|Guard over its time budget|Guard timing |Guards, slowest of /);

      const fast = run({ CI_GUARD_BUDGET: 'enforce', FAKE_SLOW_GUARD: 'no-such-file' });
      expect(fast.status, fast.stderr).toBe(0);
      expect(fast.stdout).toContain(`⏱️ Guards, slowest of 3: ${guard} 0.0s; ${runner} > fastCheck 0.0s; ${runner} > slowCheck 0.0s (budget 4.0s).`);
      expect(fast.stdout).toContain(`⏱️ Guards, slowest of 1: ${scheduled} 0.0s (budget 4.0s).`);
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  }, 120_000);

  it('enforces it on the scheduled Linux server run and the opt-in manual run only', () => {
    const jobs = readCiJobs();
    const expression = "CI_GUARD_BUDGET: ${{ (github.event_name == 'schedule' || (github.event_name == 'workflow_dispatch' && inputs.enforce_guard_budget)) && 'enforce' || '' }}";
    expect(WORKFLOW).toMatch(/workflow_dispatch:\n {4}inputs:\n {6}enforce_guard_budget:\n {8}description: [^\n]+\n {8}type: boolean\n {8}default: false/);
    expect(Object.entries(jobs).filter(([, body]) => body.includes('CI_GUARD_BUDGET:')).map(([id]) => id)).toEqual(['server']);
    expect(jobs.server).toContain(expression);
  });
});

describe('ci.yml shard wiring', () => {
  it('requires NumPy for CTC in related, explicit and full plans on its owning shard', () => {
    const fixture = mkdtempSync(join(tmpdir(), 'portos-check-ctc-'));
    const output = join(fixture, 'github_output');
    const ctc = 'scripts/ml/align_lyrics_ctc.test.js';
    try {
      const sources = ['server/lib/testHelper.js'];
      const requiresNumpy = (mode, files, sources = [], shard = '1/1') => {
        writeFileSync(output, '');
        execFileSync(process.execPath, [join(import.meta.dirname, 'run-ci-tests.js'), 'server', '--check-ctc'], {
          env: { ...process.env, CI_TEST_MODE: mode, CI_TEST_FILES: JSON.stringify(files), CI_TEST_SOURCES: JSON.stringify(sources),
            CI_SHARD: shard, GITHUB_OUTPUT: output, PORTOS_TEST_MEMO: 'off', PORTOS_CI_BROWSER_OWNER: 'unit', PORTOS_BROWSER_TEST_PROFILE: undefined },
        });
        return readFileSync(output, 'utf8').trim();
      };
      expect(requiresNumpy('related', [ctc], sources)).toBe('required=true');
      expect(requiresNumpy('related', [], sources)).toBe('required=true');
      // Related reach decides, not the candidate inventory: an unrelated source needs no venv (#24007).
      expect(requiresNumpy('related', [], ['server/routes/health.js'])).toBe('required=false');
      expect(requiresNumpy('files', [ctc])).toBe('required=true');
      expect(requiresNumpy('files', ['scripts/ml/avatarforcing/avatarforcing.test.js'])).toBe('required=true');
      expect(requiresNumpy('files', ['scripts/run-ci-tests.test.js'])).toBe('required=false');
      // Two numpy suites exist; every full-plan shard that owns either one requires the venv.
      expect(['1/2', '2/2'].map(shard => requiresNumpy('full', [], [], shard))).toContain('required=true');
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
    // Each related plan analyzes the real server workspace.
  }, 600_000);

  it('writes per-file timings to PORTOS_CI_TIMINGS_FILE only when tests pass', () => {
    const fixture = mkdtempSync(join(tmpdir(), 'portos-timings-file-'));
    const timingsPath = join(fixture, 'timings.json');
    try {
      installFakeNpm(fixture, [
        'const fs = require("fs"), path = require("path");',
        'const selection = JSON.parse(fs.readFileSync(process.env.PORTOS_CI_TEST_SELECTION, "utf8"));',
        'const out = process.argv.find(a => a.startsWith("--outputFile.json=")).slice("--outputFile.json=".length);',
        `const repo = ${JSON.stringify(join(import.meta.dirname, '..'))};`,
        'const failed = process.env.PORTOS_FAKE_FAIL === "1";',
        'const testResults = selection.include.map((rel, idx) => ({',
        '  name: path.resolve(repo, "server", rel), status: failed ? "failed" : "passed",',
        '  startTime: 1000, endTime: 1000 + (idx + 1) * 1250,',
        '  assertionResults: [{ status: failed ? "failed" : "passed" }],',
        '}));',
        'fs.writeFileSync(out, JSON.stringify({ testResults }));',
        'fs.writeFileSync(process.env.PORTOS_CI_DIAGNOSTICS_PATH, JSON.stringify({ reason: failed ? "failed" : "passed", errorCount: 0 }));',
        'process.exitCode = failed ? 1 : 0;',
      ].join('\n'));
      const files = ['scripts/lib/releaseTitle.test.js', 'server/lib/apiRouteParity.test.js'];
      const run = (fail) => spawnSync(process.execPath, [join(import.meta.dirname, 'run-ci-tests.js'), 'server'], {
        encoding: 'utf8', timeout: 30_000,
        env: { ...process.env, PATH: `${fixture}${delimiter}${process.env.PATH}`,
          CI_TEST_MODE: 'files', CI_TEST_FILES: JSON.stringify(files), CI_TEST_SOURCES: '[]',
          CI_SHARD: '1/1', PORTOS_TEST_MEMO: 'off', PORTOS_CI_TIMINGS_FILE: timingsPath,
          PORTOS_FAKE_FAIL: fail ? '1' : '0', GITHUB_ENV: '', GITHUB_STEP_SUMMARY: '' },
      });

      const red = run(true);
      expect(red.status).toBe(1);
      expect(existsSync(timingsPath)).toBe(false);

      const green = run(false);
      expect(green.status, green.stderr).toBe(0);
      expect(existsSync(timingsPath)).toBe(true);
      const written = JSON.parse(readFileSync(timingsPath, 'utf8'));
      expect(written).toEqual({
        version: 1,
        scope: 'server',
        shard: '1/1',
        files: [
          { file: 'scripts/lib/releaseTitle.test.js', ms: 1250 },
          { file: 'server/lib/apiRouteParity.test.js', ms: 2500 },
        ],
      });
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  }, 60_000);
});
