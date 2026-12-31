import { EXISTING_SUITE_GROWTH_LIMIT } from './lib/importGrowth.js';
import { describe, it, expect } from 'vitest';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
const execFileAsync = promisify(execFile);
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parseArgs } from './pregate.js';

import { REPO_ROOT, PREGATE_CLI_FILES, DEFAULT_OPTIONS, usePregateFixture } from './lib/pregateTestFixtures.js';

// For cases that start the real CLI: their time is Node and Git start-up, which
// grows with machine load. The import-growth case (two --full runs, about ten
// Node and seventy Git processes) took 2.7 s, 6.5 s and 11.3 s at load averages
// 20 to 27 on 18 cores. Set here, not inherited, because a run that misses
// server/vitest.config.js (from the repo root) gets Vitest's 5 s default.
const PREGATE_CLI_TIMEOUT_MS = 30_000;

describe('parseArgs', () => {
  it('reads --base as a value, not a boolean', () => {
    expect(parseArgs(['--base', 'origin/release', '--full'])).toEqual({
      ...DEFAULT_OPTIONS, base: 'origin/release', full: true,
    });
  });

  it('accepts guard-only validation and refuses conflicting or retired flags', () => {
    expect(parseArgs(['--guards-only', '--base', 'origin/main'])).toMatchObject({ guardsOnly: true, base: 'origin/main' });
    expect(() => parseArgs(['--guards-only', '--full'])).toThrow('cannot be combined');
    expect(() => parseArgs(['--guards-only', '--tests'])).toThrow('cannot be combined');
    expect(() => parseArgs(['--tests', '--full'])).toThrow('cannot be combined');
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

describe('the gate end to end', { timeout: PREGATE_CLI_TIMEOUT_MS }, () => {
  const runNodeAsync = (args) => execFileAsync(process.execPath, args, { cwd: REPO_ROOT, encoding: 'utf8' })
    .then(({ stdout, stderr }) => ({ status: 0, stdout, stderr }))
    .catch((error) => ({ status: error.code, stdout: error.stdout ?? '', stderr: error.stderr ?? '' }));

  it.concurrent.each([
    { args: ['--help'], status: 0, expected: 'Usage: node scripts/pregate.js', stderr: false },
    { args: ['-h'], status: 0, expected: 'Usage: node scripts/pregate.js', stderr: false },
    { args: ['--unknown'], status: 2, expected: 'Unknown option: --unknown.', stderr: true },
    { args: ['--base'], status: 2, expected: '--base requires a value.', stderr: true },
    { args: ['--base', '--full'], status: 2, expected: '--base requires a value.', stderr: true },
  ])('handles $args before starting any subprocess', async ({ args, status, expected, stderr }) => {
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
    const result = await runNodeAsync([
      '--import', `data:text/javascript,${encodeURIComponent(preload)}`,
      join(REPO_ROOT, 'scripts', 'pregate.js'), ...args,
    ]);
    expect(result.status, result.stderr).toBe(status);
    expect(stderr ? result.stderr : result.stdout).toContain(expected);
    expect(`${result.stdout}\n${result.stderr}`).toContain('Usage: node scripts/pregate.js');
    expect(`${result.stdout}\n${result.stderr}`).not.toContain('Subprocess started before argument validation');
    expect(result.stdout).not.toContain('Planning against');
  });

  // This catches validation deferred until after Git/planning, even when no
  // expensive check would run (plan-only). Every subprocess is a tripwire.
  it.concurrent.each([{ flags: [] }, { flags: ['--full'] }, { flags: ['--plan-only'] }])('rejects unsupported Node before any subprocess with flags $flags', async ({ flags }) => {
    const preload = `
      import childProcess from 'node:child_process';
      import { syncBuiltinESMExports } from 'node:module';
      Object.defineProperty(process.versions, 'node', { value: '24.14.1' });
      const unexpectedSubprocess = () => { throw new Error('Subprocess started before runtime validation'); };
      childProcess.spawnSync = unexpectedSubprocess;
      childProcess.execFileSync = unexpectedSubprocess;
      syncBuiltinESMExports();
    `;
    const result = await runNodeAsync([
      '--import', `data:text/javascript,${encodeURIComponent(preload)}`,
      join(REPO_ROOT, 'scripts', 'pregate.js'), ...flags,
    ]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('required (found v24.14.1)');
    expect(result.stderr).toContain('see .nvmrc');
    expect(result.stderr).not.toContain('Subprocess started');
    expect(result.stdout).toBe('');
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
      for (const path of PREGATE_CLI_FILES) {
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

// These regressions need the actual CLI and Git, not mocked stage dispatch:
// a later Git state can hide an earlier addition, no-index uses exit 1 for
// success, and even a read-only `git status` can refresh the caller's index.
describe('pregate hidden-content invocation', { timeout: PREGATE_CLI_TIMEOUT_MS }, () => {
  const fixture = usePregateFixture();
  const { trackedPath, clean, hidden, git, write, copyModule, run, snapshot, prepareGuardFixture } = fixture;

  it('scans and lints by default, and leaves every guard and test to hosted CI', () => {
    prepareGuardFixture();
    write('scripts/repo-health-audit.js', 'process.exit(1);\n');
    const result = run();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('Pregate passed: hidden-content scan, import case check, client/server lint.');
    expect(readFileSync(join(fixture.root, '.cache/events'), 'utf8')).toBe('lint\n');
    expect(readFileSync(join(fixture.root, '.cache/lint-mode'), 'utf8')).toBe('files');
  });

  // A push must not wait for an install: hosted CI lints with the locked tools.
  it('still scans, and leaves lint to hosted CI, when the installed tools do not match the lockfile', () => {
    prepareGuardFixture();
    write('server/package-lock.json', JSON.stringify({ packages: { '': {}, 'node_modules/fixture-tool': { version: '2.0.0' } } }));
    const result = run();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('Lint is left to hosted CI');
    expect(result.stdout).toContain('Pregate passed: hidden-content scan, import case check.');
    expect(readFileSync(join(fixture.root, '.cache/events'), 'utf8')).toBe('');
    expect(run('--tests').status).toBe(1);
  });

  it('runs an uncommitted new test', () => {
    const test = 'server/services/example/newBehavior.test.js';
    write(test, 'export {};\n');
    const result = run('--tests', '--plan-only');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toMatch(new RegExp(`• server tests: [^\\n]*\\n {4}${test}\\n`));
  });

  it('selects FIXTURE_OWNERS, SERVER_SEED_OWNERS, and path-contract tests in --tests --plan-only', () => {
    const runtimeManifest = 'server/runtimes/vivix-live/package.json';
    const lockfile = 'scripts/ml/requirements/requirements-auk-mlx.lock.txt';
    const providersSeed = 'data.reference/providers.json';
    const runtimeOwners = ['scripts/trusted-rebuilds.test.js', 'server/services/messageBridges/bridgeSdk.test.js'];
    const lockOwners = [
      'server/lib/pythonLockProfiles.test.js',
      'server/lib/pythonSetup.install.test.js',
      'server/services/voice/aukRuntime.test.js',
    ];
    const providerOwners = [
      'scripts/generate-provider-samples.test.js',
      'server/cos-runner/allowedCommands.test.js',
      'server/lib/aiToolkit/defaults/providersSeedParity.test.js',
      'server/services/provider/providers.shape.test.js',
      'server/services/provider/providerPresets.test.js',
      'server/services/provider/providerReadiness.test.js',
    ];
    const runtimeContract = 'server/services/vivixContract.test.js';
    const seedContract = 'server/services/providerContract.test.js';
    for (const test of [...runtimeOwners, ...lockOwners, ...providerOwners]) write(test, 'export {};\n');
    write(runtimeContract, "readFileSync(join(root, 'server/runtimes/vivix-live/package.json'));\n");
    write(seedContract, "readFileSync(join(root, 'data.reference', 'providers.json'));\n");
    write(runtimeManifest, '{"name":"vivix-live"}\n');
    write(lockfile, 'mlx==0.1.0\n');
    write(providersSeed, '{"providers":[]}\n');
    git('add', '--all');
    git('commit', '-qm', 'fixture and seed owners');
    fixture.base = git('rev-parse', 'HEAD');

    write(runtimeManifest, '{"name":"vivix-live","version":"1.0.1"}\n');
    const runtimePlan = run('--tests', '--plan-only', '--skip-lint');
    expect(runtimePlan.status, runtimePlan.stderr).toBe(0);
    for (const suite of [...runtimeOwners, runtimeContract]) expect(runtimePlan.stdout).toContain(`    ${suite}\n`);
    git('checkout', '--', runtimeManifest);

    write(lockfile, 'mlx==0.2.0\n');
    const lockPlan = run('--tests', '--plan-only', '--skip-lint');
    expect(lockPlan.status, lockPlan.stderr).toBe(0);
    for (const suite of lockOwners) expect(lockPlan.stdout).toContain(`    ${suite}\n`);
    git('checkout', '--', lockfile);

    write(providersSeed, '{"providers":["codex"]}\n');
    const seedPlan = run('--tests', '--plan-only', '--skip-lint');
    expect(seedPlan.status, seedPlan.stderr).toBe(0);
    for (const suite of [...providerOwners, seedContract]) expect(seedPlan.stdout).toContain(`    ${suite}\n`);
  });

  it('runs the unreferenced-module gate before optional validation stages', () => {
    write('scripts/repo-health-audit.js', `
      if (JSON.stringify(process.argv.slice(2)) !== '["--section","hygiene","--fail-on","unreferenced"]') {
        process.exit(2);
      }
      console.log('fixture found an unreferenced module');
      process.exit(1);
    `);
    const result = run('--tests');
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('fixture found an unreferenced module');
    expect(result.stderr).toContain('repository hygiene failed');
  });

  it('enforces import growth against the selected base even when the old release ref is selected', () => {
    copyModule('scripts/lib/importGrowth.js');
    // Exercise the real guard in a child stage against a real Git base. Each
    // existing suite gains enough leaves to exceed the configured limit (importGrowth
    // also requires a minimum server test-file count to avoid a truncated walk).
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
    fixture.base = git('rev-parse', 'HEAD');
    for (const ref of ['refs/remotes/origin/release', 'refs/remotes/origin/main']) git('update-ref', ref, fixture.base);
    mkdirSync(join(fixture.root, '.cache'), { recursive: true });
    const imports = leafNames.map(name => `import './${name}';`).join('\n');
    write('server/lib/wide.js', `${imports}\nexport const wide = true;\n`);
    for (const name of leafNames) write(`server/lib/${name}`, 'export const value = true;\n');
    const invoke = (ref) => spawnSync(process.execPath, ['scripts/pregate.js', '--base', ref, '--full',
      '--skip-lint', '--skip-db', '--skip-browser', '--skip-build', '--skip-smoke'], {
      cwd: fixture.root, encoding: 'utf8', env: { ...process.env, GITHUB_BASE_REF: '', GITHUB_EVENT_NAME: '', GITHUB_REF_NAME: '' },
    });
    const main = invoke('origin/main');
    expect(main.status, main.stdout).toBe(1);
    expect(main.stderr).toContain(`Existing-suite growth ${expectedGrowth} (limit ${EXISTING_SUITE_GROWTH_LIMIT})`);
    const release = invoke('origin/release');
    expect(release.status, release.stderr).toBe(1);
    expect(release.stderr).toContain(`Existing-suite growth ${expectedGrowth} (limit ${EXISTING_SUITE_GROWTH_LIMIT})`);
    const observations = readFileSync(join(fixture.root, '.cache/growth-results'), 'utf8').trim().split('\n').map(JSON.parse);
    expect(observations).toEqual(Array.from({ length: 2 }, () => ({
      sha: fixture.base, report: expect.objectContaining({ ok: false, existingSuiteGrowth: expectedGrowth }),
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
    expect(readFileSync(join(fixture.root, '.cache/events'), 'utf8')).toBe('');
    expect(existsSync(join(fixture.root, '.cache/probe-started'))).toBe(false);
    expect(existsSync(join(fixture.root, '.cache/pregate'))).toBe(false);
  });

  // A structural refusal must precede both related-test dispatch and Chrome's prerequisite probe.
  it('refuses a missing helper module summary before broad tests or browser probes start', () => {
    prepareGuardFixture({ browser: true });
    const result = run('--skip-lint', '--full');
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Missing helper module summary');
    const events = readFileSync(join(fixture.root, '.cache/events'), 'utf8');
    expect(events).not.toContain('"broad":true');
    expect(existsSync(join(fixture.root, '.cache/probe-started'))).toBe(false);
    expect(result.stderr).toContain('server structural guards failed');
    expect(result.stdout).not.toContain('▶️ server tests');
    expect(result.stdout).not.toContain('▶️ browser suites');
    expect(result.stdout).not.toContain('Pregate passed');
  });


  it('probes actionlint and shellcheck once through planning and stage execution', () => {
    prepareGuardFixture();
    write('server/lib/helper.js', '// Helper.\nexport const helper = 1;\n');
    mkdirSync(join(fixture.root, '.github/workflows'), { recursive: true });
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
          return { status: 0, stdout: command === 'shellcheck' ? 'ShellCheck - shell script analysis tool\\nversion: 0.12.0\\n' : '1.7.12\\n' };
        }
        return spawnSync(command, args, ...options);
      };
      syncBuiltinESMExports();
    `;
    const result = spawnSync(process.execPath, ['scripts/pregate.js', '--base', fixture.base], {
      cwd: fixture.root, encoding: 'utf8', env: {
        ...process.env, ACTIONLINT_BIN: 'fixture-actionlint',
        NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(preload)}`,
      },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('workflow lint (actionlint) passed');
    expect(readFileSync(join(fixture.root, '.cache/actionlint-calls'), 'utf8').trim().split('\n').map(JSON.parse)).toEqual([
      ['fixture-actionlint', '-version'], ['shellcheck', '--version'], ['fixture-actionlint', workflow],
    ]);
  });

  it('runs shellcheck in focused pregate for a newly added extensionless POSIX sh script and ignores non-shell extensionless files', () => {
    prepareGuardFixture();
    const newScript = 'scripts/my-tool';
    const nonShell = 'scripts/my-notes';
    write(newScript, '#!/bin/sh\necho "$1"\n');
    write(nonShell, 'plain text notes\n');
    const preload = `
      import childProcess from 'node:child_process';
      import { appendFileSync } from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      const { spawnSync } = childProcess;
      childProcess.spawnSync = (command, args, ...options) => {
        if (command === 'shellcheck') {
          appendFileSync('.cache/shellcheck-calls', JSON.stringify([command, ...args]) + '\\n');
          return { status: 0, stdout: 'ShellCheck - shell script analysis tool\\nversion: 0.11.0\\n' };
        }
        return spawnSync(command, args, ...options);
      };
      syncBuiltinESMExports();
    `;
    const result = spawnSync(process.execPath, ['scripts/pregate.js', '--base', fixture.base], {
      cwd: fixture.root, encoding: 'utf8', env: {
        ...process.env,
        NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(preload)}`,
      },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('shell lint (shellcheck) passed');
    expect(readFileSync(join(fixture.root, '.cache/shellcheck-calls'), 'utf8').trim().split('\n').map(JSON.parse)).toEqual([
      ['shellcheck', '--version'],
      ['shellcheck', newScript],
    ]);
  });

  it('selects client/server lint in quick pregate for client Biome config and GritQL plugin edits without running unrelated linters', () => {
    write('scripts/run-ci-lint.js', `
      import { writeFileSync } from 'node:fs';
      writeFileSync('.cache/lint-env.json', JSON.stringify({
        mode: process.env.CI_LINT_MODE,
        files: JSON.parse(process.env.CI_LINT_FILES || '[]'),
      }));
    `);
    write('client/biome.jsonc', '{}\n');
    write('client/lint-no-random-uuid.grit', 'language js\n');
    git('add', '--all');
    git('commit', '-qm', 'client lint config fixture');
    fixture.base = git('rev-parse', 'HEAD');
    mkdirSync(join(fixture.root, '.cache'), { recursive: true });

    for (const file of ['client/biome.jsonc', 'client/lint-no-random-uuid.grit']) {
      write(file, file.endsWith('.jsonc') ? '{ /* edited */ }\n' : 'language js // edited\n');
      const result = run();
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain('Pregate passed: hidden-content scan, import case check, client/server lint.');
      expect(JSON.parse(readFileSync(join(fixture.root, '.cache/lint-env.json'), 'utf8'))).toEqual({
        mode: 'files',
        files: [file],
      });
      git('checkout', '--', file);
    }
  });

  it('selects ruff over tracked and untracked eligible Python files in quick pregate when ruff.toml changes', () => {
    write('scripts/run-ci-lint.js', 'export {};\n');
    write('scripts/ml/sample.py', 'x = 1\n');
    git('add', '--all');
    git('commit', '-qm', 'ruff config fixture');
    fixture.base = git('rev-parse', 'HEAD');
    mkdirSync(join(fixture.root, '.cache'), { recursive: true });
    write('ruff.toml', `${readFileSync(join(fixture.root, 'ruff.toml'), 'utf8')}\n# edited\n`);
    write('scripts/ml/untracked_helper.py', 'y = 2\n');

    const preload = `
      import childProcess from 'node:child_process';
      import { appendFileSync } from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      const { spawnSync } = childProcess;
      childProcess.spawnSync = (command, args, ...options) => {
        if (command === 'fixture-ruff') {
          appendFileSync('.cache/ruff-calls', JSON.stringify([command, ...args]) + '\\n');
          return { status: 0, stdout: 'ruff 0.17.6\\n' };
        }
        return spawnSync(command, args, ...options);
      };
      syncBuiltinESMExports();
    `;
    const result = spawnSync(process.execPath, ['scripts/pregate.js', '--base', fixture.base], {
      cwd: fixture.root, encoding: 'utf8', env: {
        ...process.env, RUFF_BIN: 'fixture-ruff',
        NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(preload)}`,
      },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('python lint (ruff) passed');
    const calls = readFileSync(join(fixture.root, '.cache/ruff-calls'), 'utf8').trim().split('\n').map(JSON.parse);
    expect(calls[0]).toEqual(['fixture-ruff', '--version']);
    expect(calls[1].slice(0, 5)).toEqual(['fixture-ruff', 'check', '--no-cache', '--config', join(realpathSync(fixture.root), 'ruff.toml')]);
    expect(calls[1]).toContain('scripts/ml/sample.py');
    expect(calls[1]).toContain('scripts/ml/untracked_helper.py');

    // When pinned ruff is unavailable, pregate reports ruff in uncovered suites instead of passing silently.
    const missing = spawnSync(process.execPath, ['scripts/pregate.js', '--base', fixture.base], {
      cwd: fixture.root, encoding: 'utf8', env: { ...process.env, RUFF_BIN: '/no/such/ruff' },
    });
    expect(missing.status, missing.stderr).toBe(0);
    expect(missing.stdout).toContain('CI will also run: ruff');
    expect(missing.stdout).toContain('Not run here');
  });

  it('preserves staged lint config deletions in quick pregate while continuing to skip deleted source files', () => {
    write('scripts/run-ci-lint.js', `
      import { writeFileSync } from 'node:fs';
      writeFileSync('.cache/lint-env.json', JSON.stringify({
        mode: process.env.CI_LINT_MODE,
        files: JSON.parse(process.env.CI_LINT_FILES || '[]'),
      }));
    `);
    write('lint-no-file-url-to-path-import-meta.grit', 'language js\n');
    write('client/biome.jsonc', '{}\n');
    write('client/lint-no-random-uuid.grit', 'language js\n');
    write('client/src/Deleted.jsx', 'export default function Deleted() { return null; }\n');
    write('server/lib/deleted.js', 'export const deleted = true;\n');
    write('scripts/ml/sample.py', 'x = 1\n');
    write('scripts/ml/deleted.py', 'y = 2\n');
    git('add', '--all');
    git('commit', '-qm', 'staged delete lint fixture');
    fixture.base = git('rev-parse', 'HEAD');
    mkdirSync(join(fixture.root, '.cache'), { recursive: true });

    // Staged deletion of source files alone must still skip lint completely.
    git('rm', '-q', 'client/src/Deleted.jsx', 'server/lib/deleted.js', 'scripts/ml/deleted.py');
    const sourcesOnly = run();
    expect(sourcesOnly.status, sourcesOnly.stderr).toBe(0);
    expect(sourcesOnly.stdout).toContain('Pregate passed: hidden-content scan, import case check.');
    expect(existsSync(join(fixture.root, '.cache/lint-env.json'))).toBe(false);

    // Staged deletion of Biome/Grit configs must reach run-ci-lint while keeping deleted sources out.
    for (const configFile of [
      'lint-no-file-url-to-path-import-meta.grit',
      'client/biome.jsonc',
      'client/lint-no-random-uuid.grit',
    ]) {
      git('rm', '-q', configFile);
      const result = run();
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain('Pregate passed: hidden-content scan, import case check, client/server lint.');
      expect(JSON.parse(readFileSync(join(fixture.root, '.cache/lint-env.json'), 'utf8'))).toEqual({
        mode: 'files',
        files: [configFile],
      });
      git('reset', '-q', 'HEAD', '--', configFile);
      git('checkout', '--', configFile);
    }

    // Staged deletion of ruff.toml must reach ruff (or report it uncovered when absent) without deleted .py files or JS lint.
    rmSync(join(fixture.root, '.cache/lint-env.json'), { force: true });
    git('rm', '-q', 'ruff.toml');
    const preload = `
      import childProcess from 'node:child_process';
      import { appendFileSync } from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      const { spawnSync } = childProcess;
      childProcess.spawnSync = (command, args, ...options) => {
        if (command === 'fixture-ruff') {
          appendFileSync('.cache/ruff-delete-calls', JSON.stringify([command, ...args]) + '\\n');
          return { status: 0, stdout: 'ruff 0.17.6\\n' };
        }
        return spawnSync(command, args, ...options);
      };
      syncBuiltinESMExports();
    `;
    const ruffDeleted = spawnSync(process.execPath, ['scripts/pregate.js', '--base', fixture.base], {
      cwd: fixture.root, encoding: 'utf8', env: {
        ...process.env, RUFF_BIN: 'fixture-ruff',
        NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(preload)}`,
      },
    });
    expect(ruffDeleted.status, ruffDeleted.stderr).toBe(0);
    expect(ruffDeleted.stdout).toContain('python lint (ruff) passed');
    expect(ruffDeleted.stdout).not.toContain('client/server lint');
    expect(existsSync(join(fixture.root, '.cache/lint-env.json'))).toBe(false);
    const ruffCalls = readFileSync(join(fixture.root, '.cache/ruff-delete-calls'), 'utf8').trim().split('\n').map(JSON.parse);
    expect(ruffCalls[0]).toEqual(['fixture-ruff', '--version']);
    expect(ruffCalls[1]).toContain('scripts/ml/sample.py');
    expect(ruffCalls[1]).not.toContain('scripts/ml/deleted.py');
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
      const contents = readFileSync(join(fixture.root, path));
      const result = run('--skip-lint');
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain(`${path}:2 — hidden-unicode:`);
      expect(result.stdout).not.toContain('Pregate passed');
      expect(snapshot()).toEqual(before);
      expect(readFileSync(join(fixture.root, path))).toEqual(contents);

      if (state === 'committed') {
        const ci = spawnSync(process.execPath, ['scripts/scan-diff-hidden-content.js', '--base', fixture.base], {
          cwd: fixture.root, encoding: 'utf8',
        });
        expect(ci.status).toBe(1);
        expect(result.stderr).toContain(ci.stderr.trim());
      }
    },
  );

  it('passes clean uncommitted changes even when the plan selects no lint or tests', () => {
    git('config', 'core.autocrlf', 'true');
    write(trackedPath, `${clean}staged\n`);
    git('add', '--', trackedPath);
    write(trackedPath, `${clean}unstaged\n`);
    write('docs/new note.md', 'ordinary text\n');
    const before = snapshot();
    const result = run('--skip-lint');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('Pregate passed: hidden-content scan, import case check.');
    expect(snapshot()).toEqual(before);
  });

  it('rejects a local relative import case mismatch without mutating .git/index', () => {
    write('src/Foo.js', 'export const foo = 1;\n');
    git('add', 'src/Foo.js');
    git('commit', '-qm', 'add Foo module');
    fixture.base = git('rev-parse', 'HEAD');
    write('src/caller.js', "import { foo } from './foo.js';\n");
    const before = snapshot();
    const result = run('--skip-lint');
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain("import src/caller.js: './foo.js' → tracked as src/Foo.js");
    expect(result.stderr).toContain('import case check failed');
    expect(result.stdout).not.toContain('Pregate passed');
    expect(snapshot()).toEqual(before);
  });

  it('lists the selected page suites and client browser suites in plan-only mode (#25554, #25555)', () => {
    write('client/src/components/film/Shot.jsx', '');
    write('client/src/pages/Film.jsx', "import Shot from '../components/film/Shot';\n");
    for (const path of ['Film.shot.test.jsx', 'Film.browser.test.js', 'Other.browser.test.js']) write(`client/src/pages/${path}`, 'export {};\n');
    git('add', '--all');
    git('commit', '-qm', 'film fixture');
    write('client/src/components/film/Shot.jsx', 'export default null;\n');
    write('client/src/pages/Other.browser.test.js', 'export const edited = true;\n');
    const result = spawnSync(process.execPath, ['scripts/pregate.js', '--tests', '--base', 'HEAD', '--plan-only', '--skip-lint'], {
      cwd: fixture.root, encoding: 'utf8', env: { ...process.env, CHROME_PATH: process.execPath },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toContain('none selected');
    expect(result.stdout).toContain('Client browser suites: 2 matched');
    expect(result.stdout).toContain('vitest run --configLoader native src/pages/Film.browser.test.js');
    expect(result.stdout).toMatch(/• client tests: [^\n]*\n {4}client\/src\/pages\/Film\.shot\.test\.jsx\n/);
    expect(result.stdout).toMatch(/• edited client browser suites: [^\n]*\n {4}client\/src\/pages\/Other\.browser\.test\.js\n/);
  });

  it('lists the mandatory scan in plan-only mode without scanning hidden content', () => {
    write('docs/new note.md', hidden);
    const before = snapshot();
    const result = run('--plan-only', '--skip-lint');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(`hidden-content scan: node scripts/scan-diff-hidden-content.js --base ${fixture.base} --worktree`);
    expect(result.stdout).toContain(`import case check: node scripts/check-import-case.js --base ${fixture.base} --worktree`);
    expect(result.stdout).not.toContain('▶️');
    expect(result.stderr).toBe('');
    expect(snapshot()).toEqual(before);
  });

  it('leaves DB-only changes to hosted CI and plans portos_test only with explicit full validation', () => {
    mkdirSync(join(fixture.root, 'server/routes'), { recursive: true });
    write('server/routes/decks.db.test.js', "import { it } from 'vitest';\nit('db contract', () => {});\n");
    const focused = run('--tests', '--plan-only');
    expect(focused.status, focused.stderr).toBe(0);
    expect(focused.stdout).toContain('Hosted CI may also run: db');
    expect(focused.stdout).not.toContain('• DB suite');
    const result = run('--plan-only', '--full');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('• DB provision (portos_test): npm run setup:db:test --prefix server');
    expect(result.stdout).toContain('• DB suite (portos_test): npm run test:db:ci --prefix server');
    expect(result.stdout).not.toContain('CI will also run: db');
    expect(result.stdout).not.toContain('FULL suite');

    const skipped = run('--tests', '--plan-only', '--skip-db');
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
    expect(result.stdout).toContain(`Planning against ${fixture.base} (${fixture.base.slice(0, 9)}).`);
    expect(result.stdout).toContain('Pregate passed: hidden-content scan, import case check.');
    expect(result.stdout).not.toContain('Receipt:');
    expect(existsSync(join(fixture.root, '.cache/pregate'))).toBe(false);

    git('add', '--all');
    git('commit', '-qm', 'validated state');
    const tree = git('rev-parse', 'HEAD^{tree}').slice(0, 12);
    expect(result.stdout).toContain(`Validating working tree ${tree} at HEAD ${head}.`);
  });

  it('preserves binary, empty-file, and stdin-like path findings for untracked additions', () => {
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
    rmSync(join(fixture.root, '.git', 'objects', blob.slice(0, 2), blob.slice(2)));
    const probe = execFileSync('git', ['cat-file', '--batch-check'], {
      cwd: fixture.root, encoding: 'utf8', input: `${blob}\n`,
    });
    expect(probe.trim()).toBe(`${blob} missing`);
    const result = run('--skip-lint');
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('Hidden-content scan failed:');
    expect(result.stdout).not.toContain('Pregate passed');
  });
});
