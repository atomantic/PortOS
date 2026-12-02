import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { collectTestDiagnostics, replayContext, replayDiagnostic } from './ci-test-diagnostics.js';
import vitestRunDiagnostics from './vitestRunDiagnostics.js';
import { WINDOWS_WATCHDOG_MS } from './watch-ci-tests.js';
import { workflowJobs } from './lib/workflowJobs.js';

const launcher = new URL('./run-ci-tests.js', import.meta.url).href;
const reporter = new URL('./vitestRunDiagnostics.js', import.meta.url).href;

function fixture(abrupt) {
  const root = mkdtempSync(join(tmpdir(), 'ci-diagnostics-'));
  const reports = join(root, 'reports');
  mkdirSync(reports);
  const npmScript = join(root, 'npm.mjs');
  writeFileSync(npmScript, `
    import reporter from ${JSON.stringify(reporter)};
    import { writeFileSync } from 'node:fs';
    if (process.env.PORTOS_CI_DIAGNOSTICS_DIR) throw Error('nested launcher inherited durable ownership');
    const hooks = reporter();
    hooks.onInit({ onClose() {} });
    hooks.onTestModuleQueued?.({ moduleId: 'server/lib/synthetic.test.js' });
    if (${abrupt}) {
      // Only this fixture's known launcher PID; no process discovery or live jobs.
      process.kill(Number(process.env.FIXTURE_LAUNCHER_PID), 'SIGKILL');
    } else {
      hooks.onTestModuleEnd?.({ moduleId: 'server/lib/synthetic.test.js' });
      hooks.onTestRunEnd([], [], 'failed');
      const output = process.argv.find(arg => arg.startsWith('--outputFile.json=')).split('=').slice(1).join('=');
      writeFileSync(output, JSON.stringify({ testResults: [{
        name: 'server/lib/synthetic.test.js', status: 'failed', assertionResults: [],
        message: 'example-private-message C:/Users/example-private/secret',
      }] }));
    }
    process.exitCode = 17;
  `);
  writeFileSync(join(root, 'npm'), `#!${process.execPath}\nimport(${JSON.stringify(pathToFileURL(npmScript).href)});`, { mode: 0o755 });
  writeFileSync(join(root, 'npm.cmd'), `@"${process.execPath}" "${npmScript}" %*\r\n`);
  return { root, reports };
}

async function launchAndCollect(abrupt) {
  const { root, reports } = fixture(abrupt);
  try {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { runNpm } from ${JSON.stringify(launcher)};
      process.env.FIXTURE_LAUNCHER_PID = String(process.pid);
      process.exitCode = (await runNpm('server', 'test:ci', ['./lib/synthetic.test.js'])).status;
    `], {
      encoding: 'utf8', timeout: 15_000,
      env: { ...process.env, PATH: `${root}${delimiter}${process.env.PATH}`,
        TMPDIR: root, TMP: root, TEMP: root, NODE_DISABLE_COMPILE_CACHE: '1',
        PORTOS_CI_DIAGNOSTICS_DIR: reports, GITHUB_STEP_SUMMARY: '', GITHUB_ENV: '' },
    });
    expect(result.error).toBeUndefined();
    if (abrupt) expect(result.signal === 'SIGKILL' || result.status !== 0).toBe(true);
    else expect(result.status, result.stderr).toBe(17);
    const attempts = readdirSync(reports);
    expect(attempts).toHaveLength(1);
    const invocation = JSON.parse(readFileSync(join(reports, attempts[0], 'invocation.json'), 'utf8'));
    expect(invocation.completed).toBe(!abrupt);
    const options = { diagnose: vi.fn(), logger: { warn: vi.fn() }, writeSummary: vi.fn() };
    await collectTestDiagnostics(reports, options);
    const output = options.writeSummary.mock.calls[0][0];
    expect(output).toContain('server/lib/synthetic.test.js');
    expect(output).not.toMatch(/example-private|Users|secret/);
    expect(options.diagnose).toHaveBeenCalledWith(invocation.startedAt);
    return output;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe('independent CI test failure recovery (#11552)', () => {
  // Use the same direct-launch opt-in as Windows CI and the real workspace
  // Vitest binary. Dying during config load leaves no reporter running.
  it.each(['abrupt', 'failed', 'passed', 'cancelled'])('observes the actual Vitest child for a %s run', async (outcome) => {
    const root = mkdtempSync(join(tmpdir(), 'ci-vitest-child-'));
    try {
      const reports = join(root, 'reports');
      const ready = join(root, 'config-loaded');
      const config = join(root, 'vitest.config.mjs');
      writeFileSync(config, `
        import { writeFileSync } from 'node:fs';
        writeFileSync(${JSON.stringify(ready)}, '');
        if (${outcome === 'abrupt'}) process.kill(process.pid, 'SIGKILL');
        if (${outcome === 'cancelled'}) await new Promise(resolve => setTimeout(resolve, 10000));
        export default { root: ${JSON.stringify(root)}, test: { globals: true } };
      `);
      writeFileSync(join(root, 'fixture.test.js'),
        `test('synthetic assertion', () => expect(${outcome !== 'failed'}).toBe(true));`);
      const args = ['--config', config, './fixture.test.js'];
      const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
        import { existsSync } from 'node:fs';
        import { runNpm } from ${JSON.stringify(launcher)};
        const controller = new AbortController();
        const watcher = ${outcome === 'cancelled'} && setInterval(() => {
          if (existsSync(${JSON.stringify(ready)})) controller.abort();
        }, 20);
        try {
          process.exitCode = (await runNpm('server', 'test:ci', ${JSON.stringify(args)}, { signal: controller.signal })).status;
        } finally { clearInterval(watcher); }
      `], { encoding: 'utf8', timeout: 25_000, env: { ...process.env, PORTOS_CI_OBSERVE_VITEST: '1',
        PORTOS_CI_DIAGNOSTICS_DIR: reports, PORTOS_CI_TEST_SELECTION: '', PORTOS_TEST_TEMP_ROOT: '',
        TMPDIR: root, TMP: root, TEMP: root, NODE_DISABLE_COMPILE_CACHE: '1', GITHUB_STEP_SUMMARY: '', GITHUB_ENV: '' } });
      expect(result.error).toBeUndefined();
      expect(existsSync(ready), result.stderr).toBe(true);
      if (outcome === 'abrupt') {
        expect(result.status, result.stderr).not.toBeNull();
        expect(result.status, result.stderr).not.toBe(0);
      } else {
        expect(result.status, result.stderr).toBe({ failed: 1, passed: 0, cancelled: 143 }[outcome]);
      }
      const lines = await collectTestDiagnostics(reports, { logger: { warn() {} }, diagnose: async () => {}, writeSummary() {} });
      const output = lines.join('\n');
      expect(output).toContain('Observed command boundary: direct Vitest process.');
      expect(output).toMatch(/Observed Vitest child close: code=(?:-?\d+|unavailable); signal=(?:SIG\w+|none)\./);
      expect(output).toContain(`Launcher completed; exit=${result.status}`);
      if (outcome === 'abrupt' || outcome === 'cancelled') {
        expect(output).toContain('Vitest progress unavailable');
        expect(output).toContain('structured test report missing');
        expect(output).not.toContain('Failed suites');
      } else {
        expect(output).toContain(`Vitest progress: reason=${outcome}`);
        expect(output).toContain(`Observed Vitest child close: code=${result.status}; signal=none.`);
      }
      expect(output).not.toContain(root);
      expect(output).not.toContain(root.replaceAll('\\', '/'));
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 30_000);

  it('recovers a failed launcher result after its normal report callback', async () => {
    const output = await launchAndCollect(false);
    expect(output).toContain('Launcher completed; exit=17');
    expect(output).toContain('reason=failed; completed=1');
    expect(output).toContain('Vitest process exit event: code=17; exitCode=17.');
    expect(output).toContain('Command exit: code=17; signal=none.');
    expect(output).toContain('Failed suites (up to 10): server/lib/synthetic.test.js');
  });

  it('recovers an unfinished module after abrupt launcher death without claiming a test failure cause', async () => {
    const output = await launchAndCollect(true);
    expect(output).toContain('Launcher interrupted or completion not recorded; exit=unavailable');
    expect(output).toContain('reason=not-finished; completed=0');
    expect(output).toContain('structured test report missing');
  });

  it.each([0, 17])('diagnostic write failure preserves process exit %i', (code) => {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import reporter from ${JSON.stringify(reporter)};
      const hooks = reporter();
      hooks.onInit({ onClose(callback) { callback(); } });
      hooks.onTestRunEnd([], [], 'passed');
      process.exitCode = ${code};
    `], { encoding: 'utf8', timeout: 15_000,
      env: { ...process.env, PORTOS_CI_DIAGNOSTICS_PATH: new URL(import.meta.url).pathname + '/missing/run.json' } });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(code);
    expect(result.stderr).toContain('Unable to persist CI test diagnostics.');
  });

  it('recovers bounded completed outcomes without final JSON or private error details', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ci-diagnostics-outcomes-'));
    const prior = process.env.PORTOS_CI_DIAGNOSTICS_PATH;
    const priorExitListeners = new Set(process.listeners('exit'));
    try {
      const attempt = join(root, 'portos-vitest-fixture'); mkdirSync(attempt);
      const path = join(attempt, 'run.json');
      process.env.PORTOS_CI_DIAGNOSTICS_PATH = path;
      const hooks = vitestRunDiagnostics();
      hooks.onInit({ onClose() {} });
      for (let i = 0; i < 105; i++) hooks.onTestModuleEnd({ moduleId: 'server/lib/synthetic.test.js', state: () => 'passed' });
      hooks.onTestModuleEnd({
        moduleId: 'server/lib/synthetic.test.js',
        state: () => 'failed',
        errors: () => [],
        children: { allSuites: () => [] },
      });
      const moduleError = {
        name: 'Error',
        message: `Cannot load ${join(root, 'dependency.js')}. ${'x'.repeat(9000)}`,
        stack: 'private-sentinel',
      };
      hooks.onTestModuleEnd({
        moduleId: join(root, 'collection.test.js'),
        state: () => 'failed',
        errors: () => Array(11).fill(moduleError),
        children: { allSuites: () => [] },
      });
      hooks.onTestModuleEnd({ moduleId: 'server/lib/unknown.test.js', state: () => 'private-sentinel' });
      const persisted = JSON.parse(readFileSync(path, 'utf8'));
      expect(persisted.suiteErrors).toHaveLength(10);
      expect(persisted.suiteErrors[0]).toMatchObject({
        file: '<outside-repository>/collection.test.js',
        suite: '<module>',
        summary: expect.stringContaining('<test-directory>/dependency.js'),
      });
      expect(persisted.suiteErrors[0].summary).toHaveLength(2000);
      expect(JSON.stringify(persisted.suiteErrors)).not.toContain(root.replace(/\\/g, '/'));
      expect(persisted.moduleResults).toHaveLength(100);
      expect(persisted.moduleResults.at(-1).state).toBe('unavailable');
      expect(JSON.stringify(persisted)).not.toContain('private-sentinel');
      const lines = await collectTestDiagnostics(root, { logger: { warn() {} }, diagnose: async () => {}, writeSummary() {} });
      expect(lines.join('\n')).toContain('server/lib/synthetic.test.js=failed');
      expect(lines.join('\n')).toContain('structured test report missing');
      expect(lines.join('\n')).toContain('Vitest process exit event unavailable');
      expect(lines.join('\n')).not.toContain('private-sentinel');
    } finally {
      for (const listener of process.listeners('exit')) if (!priorExitListeners.has(listener)) process.removeListener('exit', listener);
      if (prior === undefined) delete process.env.PORTOS_CI_DIAGNOSTICS_PATH;
      else process.env.PORTOS_CI_DIAGNOSTICS_PATH = prior;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps unavailable and invalid reports inconclusive even when summary and native collection fail', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ci-diagnostics-invalid-'));
    try {
      const attempt = join(root, 'portos-vitest-fixture');
      mkdirSync(attempt);
      writeFileSync(join(attempt, 'invocation.json'), '{');
      writeFileSync(join(attempt, 'run.json'), JSON.stringify({ reason: 'passed', activeModules: [] }));
      writeFileSync(join(attempt, 'failures.json'), '{}');
      writeFileSync(join(attempt, 'vitest-child.json'), JSON.stringify({ phase: 'close', code: 2 ** 32, signal: 'example-private' }));
      const logger = { warn: vi.fn() };
      const lines = await collectTestDiagnostics(root, { logger,
        diagnose: async () => { throw Error('example-private'); },
        writeSummary: () => { throw Error('example-private'); },
      });
      expect(lines.join('\n')).toContain('launcher completion is unverified');
      expect(lines.join('\n')).toContain('active test file is unknown');
      expect(lines.join('\n')).toContain('Vitest child exit or close record unavailable');
      expect(lines.join('\n')).not.toContain('example-private');
      expect(lines.join('\n')).toContain('Inconclusive failure');
      expect(logger.warn.mock.calls.flat().join('\n')).not.toContain('example-private');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it.each([
    ['windows-server', 'Run server tests on Windows', 'Preserve Windows test failure diagnostics', 'watch-ci-tests.js'],
    ['browser', 'Run cross-workspace browser suites', 'Preserve browser test failure diagnostics', 'watch-ci-tests.js'],
  ])('%s collects after failure with bounded, non-masking failure handling', (jobId, testName, collectorName, launcherName) => {
    const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
    const job = workflowJobs(workflow)[jobId];
    const start = job.indexOf(`      - name: ${collectorName}`);
    const launch = job.indexOf(`run: node scripts/${launcherName} server`);
    expect(launch).toBeGreaterThanOrEqual(0);
    expect(start).toBeGreaterThan(launch);
    const step = job.slice(start);
    expect(step).toContain('if: failure()');
    expect(step).toContain('continue-on-error: true');
    expect(step).toContain('timeout-minutes: 1');
    expect(step).toContain('run: node scripts/ci-test-diagnostics.js');
    const testStep = job.slice(job.indexOf(`- name: ${testName}`), start);
    const durable = 'PORTOS_CI_DIAGNOSTICS_DIR: ${{ runner.temp }}/portos-ci-diagnostics';
    expect(testStep).toContain(durable);
    expect(step).toContain(durable);
    const testMinutes = Number(testStep.match(/timeout-minutes:\s*(\d+)/)?.[1]);
    const jobMinutes = Number(job.match(/^ {4}timeout-minutes:\s*(\d+)/m)?.[1]);
    if (jobId === 'windows-server') {
      expect(testStep).toContain('PORTOS_CI_OBSERVE_VITEST: 1');
      const launcherMinutes = Number(testStep.match(/PORTOS_CI_TEST_DEADLINE_MINUTES:\s*(\d+)/)?.[1]);
      expect(WINDOWS_WATCHDOG_MS / 60_000).toBeGreaterThan(launcherMinutes);
      expect(WINDOWS_WATCHDOG_MS / 60_000).toBeLessThan(testMinutes);
    }
    expect(testMinutes).toBeGreaterThan(0);
    expect(testMinutes).toBeLessThan(jobMinutes - 1);
    expect(testStep).not.toContain('continue-on-error');
  });
});

// Uniquely guards the privacy boundary: replay evidence is an allowlist, so hostile
// environment values and argv can never reach a persisted or rendered diagnostic.
describe('effective replay context allowlist', () => {
  it('keeps only validated settings and renders no secret, argv or path', () => {
    const head = 'a'.repeat(40);
    const replay = replayContext({
      env: { CI_SHARD: '2/3', PORTOS_CI_BROWSER_OWNER: 'browser', PORTOS_BROWSER_TEST_PROFILE: '/Users/x/secret',
        PORTOS_TEST_QUIET: '1', PORTOS_TEST_MEMO: 'off', PORTOS_API_TOKEN: 'token-value', HOME: '/Users/x' },
      scope: 'client', script: 'test:ci', extraArgs: ['--silent', '--token=hunter2', '/Users/x/file.test.js'], head,
    });
    expect(replay).toEqual({ head, node: process.version, scope: 'client', script: 'test:ci', shard: '2/3',
      browserOwner: 'browser', browserProfile: 'unset', quiet: true, silent: true, memo: 'off' });
    const line = replayDiagnostic({ replay: { ...replay, head: 'rm -rf /', scope: '/Users/x' }, selectors: ['a', 'b'] }, { workers: 4 });
    expect(line).toContain('head=unavailable');
    expect(line).toContain('scope=unavailable');
    expect(line).toContain('selectors=2; workers=4;');
    expect(line).not.toMatch(/hunter2|token-value|\/Users\//);
    expect(replayDiagnostic({}, {})).toContain('Diagnostic gap');
  });
});
