import { spawnSync } from 'node:child_process';
import { delimiter, join } from 'node:path';
import { expect, it } from 'vitest';
import { toWorkspacePath } from './lib/workspaceTests.js';
import { BROWSER_SUITES } from './lib/browserSuites.js';
import { destroyGitSandbox } from '../server/lib/gitTestRepo.js';
import { REPORTING_NPM, installFakeNpm } from './lib/fakeNpmFixture.js';
import { createRunnerSandbox } from './lib/runCiTestsFixture.js';

it('classifies runner selections for local Vitest admission using their original mode', async () => {
  const selected = 'server/lib/selected.test.js';
  const other = 'server/lib/other.test.js';
  const { scratch, repo } = await createRunnerSandbox([selected, other]);
  try {
    const setupUrl = new URL('./vitestTempRootSetup.js', import.meta.url).href;
    installFakeNpm(scratch, `
      const fs = require('node:fs');
      import(${JSON.stringify(setupUrl)}).then(({ isFocusedRun }) => {
        const { include } = JSON.parse(fs.readFileSync(process.env.PORTOS_CI_TEST_SELECTION, 'utf8'));
        console.log('ADMISSION ' + JSON.stringify({ include, focused: isFocusedRun({ _cliFilters: [] }) }));
      });
    `);
    const launch = (mode, shard, files) => spawnSync(process.execPath, [join(repo, 'scripts/run-ci-tests.js'), 'server'], {
      cwd: repo, encoding: 'utf8', timeout: 30_000,
      env: { ...process.env, PATH: `${scratch}${delimiter}${process.env.PATH}`,
        CI_TEST_MODE: mode, CI_SHARD: shard, PORTOS_TEST_MEMO: 'off', PORTOS_CI_TEST_FOCUSED: '1',
        CI_TEST_FILES: JSON.stringify(files) },
    });
    for (const [mode, shard, files, focused] of [
      ['files', '', [selected], true],
      ['files', '1/2', [selected, other], false],
      ['full', '1/2', [], false],
    ]) {
      const result = launch(mode, shard, files);
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
      const evidence = result.stdout.split('\n').find(line => line.startsWith('ADMISSION '));
      expect(evidence, result.stdout).toBeDefined();
      const admission = JSON.parse(evidence.slice('ADMISSION '.length));
      expect(admission.focused, `${mode} ${shard}`).toBe(focused);
      expect(admission.include).toHaveLength(1);
      if (focused) expect(admission.include).toEqual(['lib/selected.test.js']);
    }
    // A mode the runner does not know stops the job instead of passing with nothing run.
    const unknown = launch('changed', '', [selected]);
    expect(unknown.status).toBe(2);
    expect(unknown.stderr).toContain('Unsupported CI test mode: changed');
  } finally {
    await destroyGitSandbox(scratch);
  }
}, 120_000);

it('keeps explicit browser selectors with their owner', async () => {
  const browser = 'server/services/musicVideo/documentTemplates/shared/toonWorld.browser.test.js';
  const ordinary = 'scripts/example.test.js';
  const { scratch: fixture, repo: root } = await createRunnerSandbox([browser, ordinary]);
  const run = ({ owner, files }) => spawnSync(process.execPath, [join(root, 'scripts/run-ci-tests.js'), 'server'], {
    cwd: root, encoding: 'utf8', timeout: 10000,
    env: { ...process.env, PATH: `${fixture}${delimiter}${process.env.PATH}`, CI_SHARD: '',
      CI_TEST_MODE: 'files', CI_TEST_FILES: JSON.stringify(files),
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
      CI_TEST_MODE: 'files', CI_TEST_FILES: JSON.stringify(files),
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
