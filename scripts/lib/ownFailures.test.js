import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { vitestEntry } from './ciNpmRunner.js';
import { splitFailures, statusOfOwnFailures } from './ownFailures.js';
import { fileResultsFromReport } from './testMemoRunner.js';

const REPO_ROOT = join(import.meta.dirname, '../..');

describe('splitFailures', () => {
  const result = (failures, skipped = []) => ({ file: 'server/a.test.js', skipped, failures: failures.map(([name, message]) => ({ name, message })) });

  it('counts a failure as inherited only when the base commit has it in the same words', () => {
    const here = [result([['same', 'expected 1 to be 2'], ['worse', "expected [ 'a.js', 'b.js' ] to equal []"], ['new', 'boom']])];
    const base = [result([['same', 'expected 1 to be 2'], ['worse', "expected [ 'a.js' ] to equal []"]])];
    expect(splitFailures(here, base)).toEqual({
      inherited: ['server/a.test.js: same'],
      own: ['server/a.test.js: worse (fails on main too, but not with this message)', 'server/a.test.js: new'],
    });
    expect(splitFailures(here, []).inherited).toEqual([]);
  });

  it('counts a failed setup hook, which leaves no message, as the pull request\'s own', () => {
    expect(splitFailures([result([], ['a > b'])], [result([], ['a > b'])]).own).toHaveLength(1);
    // The hook kept `a > b` from running here, beside a failure that main has too.
    expect(splitFailures([result([['same', 'x']], ['a > b'])], [result([['same', 'x']])])).toEqual({
      inherited: ['server/a.test.js: same'], own: ['server/a.test.js: a setup hook failed'],
    });
  });
});

describe.skipIf(process.platform === 'win32')('statusOfOwnFailures', () => {
  let root;
  let failed;
  let env;
  const git = (...args) => {
    const { status, stdout, stderr } = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: root, encoding: 'utf8' });
    if (status !== 0) throw new Error(`git ${args[0]}: ${stderr}`);
    return stdout.trim();
  };
  const commit = (files) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    git('add', '-A');
    git('commit', '-qm', 'change');
    return git('rev-parse', 'HEAD');
  };
  const judge = (results, overrides, options) => statusOfOwnFailures({ status: 1, failed: results, conclusive: true, ...overrides }, { scope: 'server', repoRoot: root, env, ...options });

  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'portos-inherited-')));
    git('init', '-q');
    const base = commit({
      '.gitignore': 'node_modules\n',
      'server/package.json': '{ "type": "module" }',
      'server/vitest.config.js': `import { readFileSync } from 'node:fs';
        const { include } = JSON.parse(readFileSync(process.env.PORTOS_CI_TEST_SELECTION, 'utf8'));
        export default { cacheDir: import.meta.dirname + '/.cache', test: { include, maxWorkers: 1 } };`,
      'server/broken.js': "export const broken = () => { throw new Error(import.meta.dirname); };",
      'server/fine.js': 'export const fine = true;',
      'server/two.test.js': `import { expect, it } from 'vitest';
        import { broken } from './broken.js';
        import { fine } from './fine.js';
        it('is broken on the base commit', () => broken());
        it('works on the base commit', () => expect(fine).toBe(true));`,
    });
    symlinkSync(join(REPO_ROOT, 'server/node_modules'), join(root, 'server/node_modules'), 'dir');
    commit({
      'server/broken.js': "// Moves the line that throws.\nexport const broken = () => { throw new Error(import.meta.dirname); };",
      'server/fine.js': 'export const fine = false;',
    });
    env = { ...process.env, CI_BASE_SHA: base, RUNNER_TEMP: '', PORTOS_CI_TEST_SELECTION: join(root, 'selection.json') };
    writeFileSync(env.PORTOS_CI_TEST_SELECTION, JSON.stringify({ include: ['two.test.js'] }));
    const report = join(root, 'report.json');
    spawnSync(process.execPath, [vitestEntry(join(root, 'server')), 'run', '--reporter=json', `--outputFile.json=${report}`], { cwd: join(root, 'server'), env });
    failed = fileResultsFromReport(report);
  }, 30_000);
  afterEach(() => { vi.restoreAllMocks(); });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it('passes a pull request whose failures are all on its base commit, and fails one with its own', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(failed.map(({ failures }) => failures.map(({ name }) => name))).toEqual([['is broken on the base commit', 'works on the base commit']]);

    expect(await judge(failed.map(result => ({ ...result, failures: result.failures.slice(0, 1) })))).toBe(0);
    expect(log.mock.calls.at(-1)[0]).toMatch(/^::warning title=Already broken on main::/);

    log.mockClear();
    expect(await judge(failed)).toBe(1);
    const lines = log.mock.calls.flat();
    expect(lines.at(-2)).toMatch(/caused 1 test failure:\n {3}server\/two\.test\.js: works on the base commit$/);
    expect(lines.at(-1)).toMatch(/alone.*:\n {3}server\/two\.test\.js: is broken on the base commit$/);
    expect(git('worktree', 'list').split('\n')).toHaveLength(1);
  }, 60_000);

  it('counts every failure without a base run when the comparison would prove nothing', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await judge(failed, { conclusive: false })).toBe(1);
    expect(await judge([])).toBe(1);
    expect(await judge(failed, {}, { compareWithBase: false })).toBe(1);
    // An edited test is the pull request's own, and a changed manifest means other packages.
    const head = git('rev-parse', 'HEAD');
    commit({ 'server/two.test.js': '// edited' });
    const runAgain = vi.fn();
    expect(await judge(failed, {}, { runAgain })).toBe(1);
    expect(runAgain).not.toHaveBeenCalled();
    git('reset', '-q', '--hard', head);
    commit({ 'server/package.json': '{ "type": "module", "version": "2.0.0" }' });
    expect(await judge(failed)).toBe(1);
    git('reset', '-q', '--hard', head);
    expect(log.mock.calls.flat().filter(line => !line.startsWith('❌ 2 test failures:'))).toEqual([]);
  });
});

describe('statusOfOwnFailures on main', () => {
  const result = (...names) => ({ file: '/repo/server/a.test.js', skipped: [], failures: names.map(name => ({ name, message: 'x' })) });
  let output;
  /** The status after a second run that ends as `again`. */
  const judge = (again) => {
    const runAgain = vi.fn(async () => ({ status: 1, conclusive: true, failed: [], ...again }));
    return statusOfOwnFailures({ status: 1, conclusive: true, failed: [result('one', 'two')] }, { scope: 'server', repoRoot: '/repo', env: {}, runAgain });
  };

  beforeEach(() => {
    output = join(realpathSync(mkdtempSync(join(tmpdir(), 'portos-flaky-'))), 'output');
    writeFileSync(output, '');
    vi.stubEnv('GITHUB_OUTPUT', output);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(dirname(output), { recursive: true, force: true });
  });

  it('passes a run whose failures do not come back, and marks it as flaky', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await judge({ status: 0 })).toBe(0);
    expect(log.mock.calls.flat()).toEqual([expect.stringMatching(/^::warning title=Flaky test::2 test failures not counted.*a\.test\.js: one%0A.*a\.test\.js: two$/)]);
    expect(readFileSync(output, 'utf8')).toBe('flaky=true\n');
  });

  it('fails a run with one failure that comes back, and names only that one', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await judge({ failed: [result('two')] })).toBe(1);
    expect(log.mock.calls.at(-1)[0]).toBe('❌ 1 test failure:\n   server/a.test.js: two');
  });

  it.each([['crashes', { conclusive: false }], ['ends red without a failed test', {}]])('counts every failure when the second run %s', async (_, again) => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await judge(again)).toBe(1);
    expect(log.mock.calls.at(-1)[0]).toContain('❌ 2 test failures:');
    expect(readFileSync(output, 'utf8')).toBe('');
  });
});
