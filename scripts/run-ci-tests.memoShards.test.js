import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import { VITEST_PROJECT_NAMES, listRepositoryFiles, vitestDependenciesPath, vitestShardSlice } from './lib/testMemoRunner.js';
import { toWorkspacePath } from './lib/workspaceTests.js';
import { BROWSER_SUITES } from './lib/browserSuites.js';
import { destroyGitSandbox } from '../server/lib/gitTestRepo.js';
import { installFakeNpm } from './lib/fakeNpmFixture.js';
import { mergeTestMemoDirs } from './merge-test-memo.js';
import { createRunnerSandbox, FAKE_WORKER_READS } from './lib/runCiTestsFixture.js';

it('keeps the passed files of a failed shard, so the rerun runs only the file that failed', async () => {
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
      'fs.writeFileSync(process.env.PORTOS_CI_DIAGNOSTICS_PATH, JSON.stringify({ reason: failed ? "failed" : "passed", errorCount: 0, errors: [], processExit: { eventCode: failed ? 1 : 0 } }));',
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
    // Shard 2 needs a passing file beside the failing one.
    expect(slices[1].length).toBeGreaterThan(1);
    const failing = toWorkspacePath('server', slices[1][0]);

    const first = run(1, failing);
    expect(first.status, first.stderr).toBe(0);
    expect(first.stdout).toMatch(/recorded \d+ green entries/);

    const second = run(2, failing);
    expect(second.status).not.toBe(0);
    expect(second.stdout).toContain(`green entries for ${slices[1].length - 1} passed files`);

    // After the bounded fixture correction, shard 1 is skipped by the memo and shard 2 runs the file that failed.
    const rerunFirst = run(1);
    expect(rerunFirst.status, rerunFirst.stderr).toBe(0);
    expect(rerunFirst.stdout).toContain(`skipped ${slices[0].length} of ${slices[0].length} selected files`);
    expect(rerunFirst.stdout).not.toContain('RAN ');
    const rerunSecond = run(2);
    expect(rerunSecond.status, rerunSecond.stderr).toBe(0);
    expect(rerunSecond.stdout).toContain(`skipped ${slices[1].length - 1} of ${slices[1].length} selected files`);
    expect(rerunSecond.stdout).toContain(`RAN ${JSON.stringify([failing])}`);
  } finally {
    await destroyGitSandbox(fixture);
  }
}, 150_000);

it('publishes and times a flaky or red run, and stores nothing after an error outside the tests', async () => {
  const files = ['server/lib/flakyA.test.js', 'server/lib/flakyB.test.js', 'server/lib/flakyC.test.js'];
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
    // FAKE_FAIL fails one file: every time, or only in the first run when FAKE_ONCE names a marker.
    // FAKE_OUTSIDE is what the run report says went wrong outside the tests.
    installFakeNpm(fixture, [
      'const fs = require("fs"), path = require("path");',
      'const args = process.argv.slice(2);',
      'const selection = JSON.parse(fs.readFileSync(process.env.PORTOS_CI_TEST_SELECTION, "utf8"));',
      FAKE_WORKER_READS,
      'const { FAKE_FAIL: bad, FAKE_ONCE: once, FAKE_OUTSIDE: outside } = process.env;',
      'const failed = selection.include.includes(bad) && !(once && fs.existsSync(once));',
      'if (failed && once) fs.writeFileSync(once, "");',
      'const report = args.find(a => a.startsWith("--outputFile.json=")).slice("--outputFile.json=".length);',
      'fs.writeFileSync(report, JSON.stringify({ testResults: selection.include.map(file => ({ name: path.resolve("server", file), startTime: 0, endTime: 5,',
      '  status: failed && file === bad ? "failed" : "passed",',
      '  assertionResults: [{ status: failed && file === bad ? "failed" : "passed", title: "case", fullName: "case", ancestorTitles: [], failureMessages: [] }] })) }));',
      'const run = { reason: failed ? "failed" : "passed", errorCount: outside === "unhandled" ? 1 : 0, processExit: {} };',
      'if (outside === "teardown") delete run.processExit;',
      'if (outside !== "no-report") fs.writeFileSync(process.env.PORTOS_CI_DIAGNOSTICS_PATH, JSON.stringify(run));',
      'process.stdout.write("RAN " + JSON.stringify(selection.include) + "\\n");',
      'process.exitCode = failed || outside ? 1 : 0;',
    ].join('\n'));
    let runs = 0;
    const run = (memo, env = {}) => {
      const output = join(fixture, `output-${runs}`);
      const timings = join(fixture, `timings-${runs++}.json`);
      writeFileSync(output, '');
      const result = spawnSync(process.execPath, [join(root, 'scripts/run-ci-tests.js'), 'server'], {
        cwd: root, encoding: 'utf8', timeout: 120000,
        env: { ...process.env, PATH: `${fixture}${delimiter}${process.env.PATH}`, CI: 'true', CI_BASE_SHA: '',
          CI_TEST_MODE: 'files', CI_TEST_FILES: JSON.stringify(files), CI_TEST_SOURCES: '[]', CI_SHARD: '',
          PORTOS_TEST_MEMO: '', PORTOS_TEST_MEMO_DIR: join(fixture, memo), PORTOS_CI_TIMINGS_FILE: timings,
          GITHUB_EVENT_NAME: 'push', GITHUB_ACTIONS: 'true', GITHUB_ENV: '', GITHUB_STEP_SUMMARY: '', GITHUB_OUTPUT: output, ...env },
      });
      const published = readFileSync(output, 'utf8').includes('memo-written');
      const ran = [...result.stdout.matchAll(/^RAN (.*)$/gm)].map((line) => JSON.parse(line[1]));
      return { ...result, published, timed: existsSync(timings), ran };
    };
    const bad = toWorkspacePath('server', files[1]);
    const all = files.map((file) => toWorkspacePath('server', file));

    const flaky = run('flaky', { FAKE_FAIL: bad, FAKE_ONCE: join(fixture, 'failed-once') });
    expect(flaky.status, flaky.stderr).toBe(0);
    expect(flaky.ran).toEqual([all, [bad]]);
    expect(flaky).toMatchObject({ published: true, timed: true });
    // The second run's pass is not a record of the file: only the other two are stored.
    expect(run('flaky').ran).toEqual([[bad]]);

    // A red run of an edited file keeps what the green run before it stored, through the prune.
    expect(run('red').status).toBe(0);
    writeFileSync(join(root, files[1]), '// edited\n');
    const red = run('red', { FAKE_FAIL: bad });
    expect(red.status, red.stderr).toBe(1);
    expect(red).toMatchObject({ published: false, timed: false, ran: [[bad], [bad]] });
    writeFileSync(join(root, files[1]), '// synthetic runner selection fixture\n');
    expect(run('red').ran).toEqual([]);

    const cold = run('cold-red', { FAKE_FAIL: bad });
    expect(cold.status, cold.stderr).toBe(1);
    expect(cold).toMatchObject({ published: true, timed: false });
    expect(run('cold-red').ran).toEqual([[bad]]);

    for (const outside of ['unhandled', 'no-report', 'teardown']) {
      const broken = run(outside, { FAKE_FAIL: bad, FAKE_OUTSIDE: outside });
      expect(broken.status, outside).toBe(1);
      expect(broken.published, outside).toBe(false);
      expect(run(outside).ran, outside).toEqual([all]);
    }

    const pullRequest = run('pull-request', { FAKE_FAIL: bad, GITHUB_EVENT_NAME: 'pull_request' });
    expect(pullRequest.status, pullRequest.stderr).toBe(1);
    expect(pullRequest.published).toBe(false);
    expect(existsSync(join(fixture, 'pull-request', 'entries'))).toBe(false);
  } finally {
    await destroyGitSandbox(fixture);
  }
}, 240_000);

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
    expect(owner('services/musicVideo/composition/documentRender.browser.test.js')).not.toBe(owner('services/htmlComposition/index.test.js'));
    expect(owner('services/musicVideo/composition/documentRenderAudioTimeline.browser.test.js')).not.toBe(owner('services/musicVideo/composition/documentRender.browser.test.js'));
    // The serial capture and parallel parity suite share an owner so the other
    // runner can absorb the rich authoring and catalog capture workload.
    const animaticOwner = owner('services/musicVideo/animaticCapture.browser.test.js');
    expect(animaticOwner).toBe(owner('services/musicVideo/composition/documentTemplateParity.browser.test.js'));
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
