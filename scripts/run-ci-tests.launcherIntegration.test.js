import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { structuredFailureDiagnostics } from './lib/ciTestDiagnosticsFormat.js';
import { killProcessTree } from '../server/lib/bufferedSpawn.js';
import { readTestProcesses } from './lib/testOwnedProcesses.js';
import { OWNER_FILE, STALE_ROOT_AGE_MS, sweepStaleRunRoots } from './lib/vitestStaleRunRoots.js';
import { installFakeNpm } from './lib/fakeNpmFixture.js';

// Synthetic crash/retry cases must not print a fabricated crash as a real
// Actions annotation. Duration/summary tests retain real I/O.
vi.mock('./lib/githubOutput.js', async (importOriginal) => ({
  ...await importOriginal(),
  formatErrorAnnotation: vi.fn((title, message) => `${title}: ${message}`),
}));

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

describe('structured failure diagnostics', () => {
  // This uniquely pins shutdown after the ordinary reporter snapshot through
  // real Vitest assertions, npm, and the launcher's durable collection boundary.
  it('retains passing assertions and late process exit provenance without changing status (#12536)', async () => {
    const fixture = mkdtempSync(join(tmpdir(), 'portos-final-exit-'));
    try {
      writeFileSync(join(fixture, 'fixture.test.js'), "test('passing control', () => expect(true).toBe(true));");
      const lateReporter = join(fixture, 'late-reporter.mjs');
      writeFileSync(lateReporter, `export default function () { return {
        onInit(vitest) { vitest.onClose(() => { process.once('beforeExit', () => { process.exitCode = Number(process.env.FIXTURE_FINAL_CODE); }); }); }
      }; }`);
      writeFileSync(join(fixture, 'vitest.config.mjs'), FIXTURE_CONFIG);
      for (const code of [17, 0]) {
        const durable = join(fixture, 'durable-' + code);
        const args = ['--config', join(fixture, 'vitest.config.mjs'), '--root', fixture, './fixture.test.js', '--reporter=default', '--reporter=' + lateReporter];
        const env = { ...process.env, NODE_ENV: 'test', NODE_DISABLE_COMPILE_CACHE: '1',
          PORTOS_CI_DIAGNOSTICS_DIR: durable, FIXTURE_FINAL_CODE: String(code) };
        delete env.PORTOS_TEST_TEMP_ROOT;
        const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
          import { runNpm } from ${JSON.stringify(new URL('./run-ci-tests.js', import.meta.url).href)};
          process.exitCode = (await runNpm('server', 'test:ci', ${JSON.stringify(args)})).status;
        `], { encoding: 'utf8', timeout: 30_000, env });
        expect(result.error).toBeUndefined();
        expect(result.status, result.stderr).toBe(code);
        expect(stripVTControlCharacters(result.stdout)).toMatch(/Test Files\s+1 passed/);
        const attempt = join(durable, readdirSync(durable)[0]);
        const run = JSON.parse(readFileSync(join(attempt, 'run.json'), 'utf8'));
        expect(run).toMatchObject({ reason: 'passed', errorCount: 0,
          processExit: { eventCode: code, exitCode: code } });
        // The diagnostic reporter's close callback ran before the late callback.
        expect(run.exitCode ?? 0).toBe(0);
        const invocation = JSON.parse(readFileSync(join(attempt, 'invocation.json'), 'utf8'));
        expect(invocation).toMatchObject({ completed: true, status: code,
          childExit: { code, signal: null }, childClose: { code, signal: null } });
        expect(['direct npm process', 'cmd.exe -> npm.cmd']).toContain(invocation.commandBoundary);
        expect(invocation.replay).toMatchObject({ scope: 'server', script: 'test:ci', node: process.version, silent: false });
        expect(Number.isInteger(run.workers) && run.workers > 0).toBe(true);
        const { collectTestDiagnostics } = await import('./ci-test-diagnostics.js');
        const lines = await collectTestDiagnostics(durable, { logger: { warn() {} }, diagnose: async () => {}, writeSummary() {} });
        expect(lines.join('\n')).toContain(`Vitest process exit event: code=${code}; exitCode=${code}.`);
        expect(lines.join('\n')).toMatch(new RegExp(`Replay context: head=[a-f0-9]{40}; node=${process.version.replace(/\./g, '\\.')}; scope=server; script=test:ci;.* workers=\\d+;`));
      }
    } finally { rmSync(fixture, { recursive: true, force: true }); }
  }, 65_000);

  it('reports a nested suite hook timeout when Vitest JSON has no failure message', () => {
    const fixture = mkdtempSync(join(tmpdir(), 'portos-suite-hook-'));
    try {
      writeFileSync(join(fixture, 'vitest.config.mjs'), FIXTURE_CONFIG);
      writeFileSync(join(fixture, 'fixture.test.js'), `
        describe('outer suite', () => {
          describe('setup suite', () => {
            beforeAll(() => new Promise(() => {}), 20);
            it('waits for setup', () => {});
          });
        });`);
      const durable = join(fixture, 'durable');
      const args = ['--config', join(fixture, 'vitest.config.mjs'), '--root', fixture, './fixture.test.js'];
      const env = { ...process.env, NODE_ENV: 'test', NODE_DISABLE_COMPILE_CACHE: '1',
        PORTOS_CI_DIAGNOSTICS_DIR: durable };
      delete env.PORTOS_TEST_TEMP_ROOT;
      const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
        import { runNpm } from ${JSON.stringify(new URL('./run-ci-tests.js', import.meta.url).href)};
        process.exitCode = (await runNpm('server', 'test:ci', ${JSON.stringify(args)})).status;
      `], { encoding: 'utf8', timeout: 30_000, env });

      expect(result.error).toBeUndefined();
      expect(result.status).toBe(1);
      const attempt = join(durable, readdirSync(durable)[0]);
      const reportPath = join(attempt, 'failures.json');
      const runPath = join(attempt, 'run.json');
      expect(JSON.parse(readFileSync(reportPath, 'utf8')).testResults).toMatchObject([
        { status: 'failed', message: '', assertionResults: [{ status: 'skipped' }] },
      ]);
      expect(JSON.parse(readFileSync(runPath, 'utf8'))).toMatchObject({
        errorCount: 0,
        errors: [],
        suiteErrors: [{
          file: '<outside-repository>/fixture.test.js',
          suite: 'outer suite > setup suite',
          summary: expect.stringMatching(/HookTimeoutError: Hook timed out in 20ms/),
        }],
      });
      const diagnostic = structuredFailureDiagnostics(reportPath, runPath);
      expect(diagnostic).toContain('fixture.test.js > outer suite > setup suite');
      expect(diagnostic).toContain('HookTimeoutError: Hook timed out in 20ms');
      expect(diagnostic).not.toContain('Inconclusive');
      expect(diagnostic).not.toContain(fixture);
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  }, 35_000);

  it('reports a run-level rejection and worker cause when every test passed (#11244)', () => {
    const fixture = mkdtempSync(join(tmpdir(), 'portos-diagnostics-'));
    try {
      const host = join(fixture, 'host');
      mkdirSync(host);
      writeFileSync(join(host, 'host-cache'), 'preserve');
      writeFileSync(join(fixture, 'vitest.config.mjs'), FIXTURE_CONFIG);
      writeFileSync(join(fixture, 'fixture.test.js'), `
        test('passing assertion with unhandled rejection', async () => {
          Promise.reject(new Error('synthetic run-level rejection', {
            cause: new Error('Worker exited unexpectedly with exit code 3221226505'),
          }));
          await new Promise(resolve => setImmediate(resolve));
          expect(true).toBe(true);
        });`);
      const runnerUrl = new URL('./run-ci-tests.js', import.meta.url).href;
      const args = ['--config', join(fixture, 'vitest.config.mjs'), '--root', fixture, './fixture.test.js'];
      const env = { ...process.env, NODE_ENV: 'test', TMPDIR: host, TMP: host, TEMP: host, NODE_DISABLE_COMPILE_CACHE: '1' };
      delete env.PORTOS_TEST_TEMP_ROOT;
      const result = spawnSync(process.execPath, ['--input-type=module', '-e',
        `import { runNpm } from ${JSON.stringify(runnerUrl)};
         import { passedTestFiles } from ${JSON.stringify(new URL('./lib/testMemoRunner.js', import.meta.url).href)};
         const result = await runNpm('server', 'test:ci', ${JSON.stringify(args)});
         console.log('MEMO ' + JSON.stringify({ status: result.status, runReport: result.runReport, files: result.fileResults.map(f => f.status),
           passed: passedTestFiles(result.fileResults, { repoRoot: ${JSON.stringify(fixture)}, status: result.status, runReport: result.runReport }) }));
         process.exitCode = result.status;`,
      ], { encoding: 'utf8', timeout: 30_000, env });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(1);
      expect(stripVTControlCharacters(result.stdout)).toMatch(/Test Files\s+1 passed/);
      // The JSON report calls the file passed; the process and run-level report say otherwise, and the memo believes them.
      const memo = JSON.parse(result.stdout.split('\n').find(line => line.startsWith('MEMO ')).slice(5));
      expect(memo).toMatchObject({ status: 1, files: ['passed'], passed: [] });
      expect(memo.runReport.errorCount).toBe(1);
      const diagnostic = result.stderr.slice(result.stderr.indexOf('Test launcher exited:'));
      expect(diagnostic).toContain('code=1, signal=none');
      expect(diagnostic).toContain('unhandledErrors=1');
      const errors = diagnostic.slice(diagnostic.indexOf('Vitest unhandled errors'), diagnostic.indexOf('Inconclusive'));
      expect(errors).toContain('synthetic run-level rejection');
      expect(errors).toContain('fixture.test.js:');
      expect(errors).toContain('Worker exited unexpectedly with exit code 3221226505');
      expect(diagnostic).toContain('Vitest output tail');
      // Host/tool caches are not launcher-owned report roots.
      expect(readdirSync(host).filter(name => /^(?:portos-vitest-|pvt-)/.test(name))).toEqual([]);
      expect(readFileSync(join(host, 'host-cache'), 'utf8')).toBe('preserve');
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  }, 35_000);

  it('keeps the passed files of a red run unless something outside the tests failed it (#26281)', () => {
    const fixture = mkdtempSync(join(tmpdir(), 'portos-diagnostics-'));
    try {
      const sources = {
        'pass.test.js': "test('passes', () => {});",
        'fail.test.js': "test('fails', () => { expect(1).toBe(2); });",
        'hook.test.js': "describe('outer', () => { describe('inner', () => { afterAll(() => { throw new Error('hook'); }); it('passes', () => {}); }); });",
        'leak.test.js': "import { mkdtempSync, writeFileSync } from 'node:fs'; import { tmpdir } from 'node:os';\n"
          + "test('leaks', () => { writeFileSync(mkdtempSync(tmpdir() + '/leaked-') + '/file', 'x'); });",
        'crash.test.js': "test('crashes', () => { process.kill(process.pid, 'SIGKILL'); });",
      };
      for (const [name, source] of Object.entries(sources)) writeFileSync(join(fixture, name), source);
      writeFileSync(join(fixture, 'vitest.config.mjs'), FIXTURE_CONFIG);
      const env = { ...process.env, NODE_ENV: 'test', NODE_DISABLE_COMPILE_CACHE: '1' };
      delete env.PORTOS_TEST_TEMP_ROOT;
      delete env.PORTOS_TEMP_LEAK_WARN_ONLY;
      const passedFrom = (...names) => {
        const args = ['--config', join(fixture, 'vitest.config.mjs'), '--root', fixture, ...names.map(name => `./${name}`)];
        const result = spawnSync(process.execPath, ['--input-type=module', '-e',
          `import { runNpm } from ${JSON.stringify(new URL('./run-ci-tests.js', import.meta.url).href)};
           import { passedTestFiles } from ${JSON.stringify(new URL('./lib/testMemoRunner.js', import.meta.url).href)};
           const result = await runNpm('server', 'test:ci', ${JSON.stringify(args)});
           console.log('MEMO ' + JSON.stringify({ status: result.status,
             passed: passedTestFiles(result.fileResults, { repoRoot: ${JSON.stringify(realpathSync(fixture))}, status: result.status, runReport: result.runReport }) }));`,
        ], { encoding: 'utf8', timeout: 30_000, env });
        return JSON.parse(result.stdout.split('\n').find(line => line.startsWith('MEMO ')).slice(5));
      };

      expect(passedFrom('pass.test.js', 'fail.test.js', 'hook.test.js')).toEqual({ status: 1, passed: ['pass.test.js'] });
      expect(passedFrom('pass.test.js', 'fail.test.js', 'leak.test.js')).toEqual({ status: 1, passed: [] });
      // Windows has no SIGKILL for a worker to send itself.
      if (process.platform !== 'win32') {
        expect(passedFrom('pass.test.js', 'crash.test.js')).toEqual({ status: 1, passed: [] });
      }
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  }, 100_000);

  it('reports every failing file in one run, with default and GitHub reporters even if their summary is incomplete', () => {
    const fixture = mkdtempSync(join(tmpdir(), 'portos-diagnostics-'));
    try {
      const host = join(fixture, 'host');
      mkdirSync(host);
      writeFileSync(join(host, 'host-cache'), 'preserve');
      const report = join(fixture, 'report.json');
      writeFileSync(join(fixture, 'fixture.test.js'),
        "test('synthetic assertion diagnostic', () => { expect(1, 'synthetic mismatch').toBe(2); });");
      writeFileSync(join(fixture, 'second.test.js'),
        "test('second assertion diagnostic', () => { expect(3, 'second mismatch').toBe(4); });");
      writeFileSync(join(fixture, 'vitest.config.mjs'),
        FIXTURE_CONFIG);
      const runnerUrl = new URL('./run-ci-tests.js', import.meta.url).href;
      const args = ['--config', join(fixture, 'vitest.config.mjs'), '--root', fixture, './fixture.test.js', './second.test.js'];
      const durable = join(fixture, 'durable');
      const env = { ...process.env, NODE_ENV: 'test', TMPDIR: host, TMP: host, TEMP: host, NODE_DISABLE_COMPILE_CACHE: '1',
        PORTOS_CI_DIAGNOSTICS_DIR: durable };
      delete env.PORTOS_TEST_TEMP_ROOT;
      const result = spawnSync(process.execPath, ['--input-type=module', '-e',
        `import { runNpm } from ${JSON.stringify(runnerUrl)};
         const result = await runNpm('server', 'test:ci', ${JSON.stringify(args)});
         process.exitCode = result.status;`,
      ], { encoding: 'utf8', timeout: 30_000, env });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(1);
      // Host/tool caches are not launcher-owned report roots.
      expect(readdirSync(host).filter(name => /^(?:portos-vitest-|pvt-)/.test(name))).toEqual([]);
      expect(readFileSync(join(host, 'host-cache'), 'utf8')).toBe('preserve');
      const attempts = readdirSync(durable);
      expect(attempts).toHaveLength(1);
      const invocation = JSON.parse(readFileSync(join(durable, attempts[0], 'invocation.json'), 'utf8'));
      expect(invocation).toMatchObject({ completed: true, status: 1 });
      const progress = JSON.parse(readFileSync(join(durable, attempts[0], 'run.json'), 'utf8'));
      // No bail: the run finishes both files rather than stopping at the first failure.
      expect(progress).toMatchObject({ reason: 'failed', completedCount: 2, activeModules: [] });
      expect(progress.completedModules.sort()).toEqual(['<outside-repository>/fixture.test.js', '<outside-repository>/second.test.js']);
      expect(result.stdout).toContain('Test Files');
      expect(result.stdout).toContain('Tests');
      expect(result.stderr).toContain('Failed Tests');
      // Inspect only the structured fallback, independent of terminal summaries.
      const diagnostic = result.stderr.slice(result.stderr.indexOf('Structured Vitest'));
      expect(diagnostic).toContain('fixture.test.js > synthetic assertion diagnostic');
      expect(diagnostic).toContain('synthetic mismatch');
      expect(diagnostic).toContain('second.test.js > second assertion diagnostic');
      expect(diagnostic).toContain('second mismatch');
      expect(diagnostic).toContain('Structured Vitest failure diagnostics');
      writeFileSync(report, '{');
      expect(structuredFailureDiagnostics(report)).toContain('Inconclusive');
      writeFileSync(report, JSON.stringify({ testResults: [] }));
      expect(structuredFailureDiagnostics(report)).toContain('Inconclusive');
      expect(structuredFailureDiagnostics(join(fixture, 'missing.json'))).toContain('Inconclusive');
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  }, 35_000);
});

// A containment report written after the ordinary reporter snapshot must survive
// the launcher's nondurable-attempt cleanup, including otherwise green runs.
it('retains process settlement evidence from a completed launcher attempt', async () => {
  const fixture = mkdtempSync(join(tmpdir(), 'process-report-launcher-'));
  let diagnosticsPath;
  try {
    installFakeNpm(fixture, `require('node:fs').writeFileSync(process.env.PORTOS_TEST_PROCESS_DIAGNOSTICS_PATH,
      JSON.stringify({ version: 1, total: 1, terminated: 1, unsettled: 0, processes: [] }));`);
    const { runNpm } = await import('./run-ci-tests.js');
    const result = await runNpm('server', 'test:ci', [], {
      env: { ...process.env, PORTOS_CI_DIAGNOSTICS_DIR: '', PATH: `${fixture}${delimiter}${process.env.PATH}` },
    });
    diagnosticsPath = result.diagnosticsPath;
    expect(result.status).toBe(0);
    expect(diagnosticsPath).toBeTruthy();
    expect(JSON.parse(readFileSync(join(diagnosticsPath, 'processes.json'), 'utf8'))).toMatchObject({ total: 1, terminated: 1 });
  } finally {
    if (diagnosticsPath) rmSync(diagnosticsPath, { recursive: true, force: true });
    rmSync(fixture, { recursive: true, force: true });
  }
});

describe('report launcher subprocess lifecycle (#9804)', () => {
  const runnerUrl = new URL('./run-ci-tests.js', import.meta.url).href;

  it('retains temporary diagnostics when cancellation cannot verify child cleanup', async () => {
    const host = mkdtempSync(join(tmpdir(), 'launcher-unverified-'));
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(), stderr: new PassThrough(), unref: vi.fn(),
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.useFakeTimers();
    vi.doMock('node:child_process', async importOriginal => ({ ...await importOriginal(), spawn: () => child }));
    vi.doMock('node:os', async importOriginal => ({ ...await importOriginal(), tmpdir: () => host }));
    vi.doMock('../server/lib/bufferedSpawn.js', async importOriginal => ({
      ...await importOriginal(), killProcessTree: vi.fn(),
    }));
    vi.resetModules();
    try {
      const { runNpm } = await import('./run-ci-tests.js');
      const controller = new AbortController();
      const pending = runNpm('server', 'test:ci', [], {
        env: { ...process.env, PORTOS_CI_DIAGNOSTICS_DIR: '' },
        signal: controller.signal, cancellationTimeoutMs: 100,
      });
      controller.abort();
      await vi.advanceTimersByTimeAsync(100);
      const result = await pending;
      expect(result).toMatchObject({ status: 143, interrupted: 'SIGTERM', cleanupUnverified: true });
      expect(result.error.message).toContain('cleanup unverified');
      expect(result.diagnosticsPath).toBe(join(host, readdirSync(host)[0]));
      expect(JSON.parse(readFileSync(join(result.diagnosticsPath, 'invocation.json'), 'utf8')))
        .toMatchObject({ completed: false, status: 143, signal: 'SIGTERM', childExit: null, childClose: null });
      expect(errors).toHaveBeenCalledWith(expect.stringContaining(result.diagnosticsPath));
    } finally {
      vi.useRealTimers();
      vi.doUnmock('child_process');
      vi.doUnmock('node:os');
      vi.doUnmock('../server/lib/bufferedSpawn.js');
      vi.resetModules();
      errors.mockRestore();
      child.stdout.destroy();
      child.stderr.destroy();
      rmSync(host, { recursive: true, force: true });
    }
  });

  function launch(host, name, { blocking = false, abortOnSignal = false, startupDelayMs = 0 } = {}) {
    const started = performance.now();
    const timing = phase => {
      if (process.env.PORTOS_FIXTURE_TIMINGS === '1') console.log(`⏱️ Launcher ${name} ${phase}: ${Math.round(performance.now() - started)}ms since launch`);
    };
    const fixture = join(host, name);
    mkdirSync(fixture);
    const ready = join(fixture, 'ready.json');
    writeFileSync(join(fixture, 'vitest.config.mjs'),
      FIXTURE_CONFIG);
    writeFileSync(join(fixture, 'fixture.test.js'), blocking ? `
      import { spawn, execFileSync } from 'node:child_process';
      import { renameSync, writeFileSync } from 'node:fs';
      test('blocking fixture', async () => {
        // Readiness covers real worker startup before the launcher can be signaled.
        if (${startupDelayMs}) await new Promise(resolve => setTimeout(resolve, ${startupDelayMs}));
        // A descendant that ignores graceful signals must be escalated too.
        const descendant = spawn(process.execPath, ['-e',
          "process.on('SIGTERM', () => {}); process.on('SIGINT', () => {}); setInterval(() => {}, 1000); process.send('ready');"],
          { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
        await new Promise(resolve => descendant.once('message', resolve));
        writeFileSync(${JSON.stringify(ready + '.tmp')}, JSON.stringify({ worker: process.pid, descendant: descendant.pid,
          group: process.platform === 'win32' ? null : Number(execFileSync('ps', ['-o', 'pgid=', '-p', String(process.pid)], { encoding: 'utf8' }).trim()) }));
        renameSync(${JSON.stringify(ready + '.tmp')}, ${JSON.stringify(ready)});
        await new Promise(() => {});
      });` : "test('success fixture', () => { expect(true).toBe(true); });");
    const args = ['--config', join(fixture, 'vitest.config.mjs'), '--root', fixture, './fixture.test.js'];
    const env = { ...process.env, TMPDIR: host, TMP: host, TEMP: host, NODE_ENV: 'test', NODE_DISABLE_COMPILE_CACHE: '1' };
    delete env.PORTOS_TEST_TEMP_ROOT;
    const child = spawn(process.execPath, ['--input-type=module', '-e', `
      import { runNpm } from ${JSON.stringify(runnerUrl)};
      const controller = new AbortController();
      if (${abortOnSignal}) process.once('SIGUSR2', () => controller.abort());
      const result = await runNpm('server', 'test:ci', ${JSON.stringify(args)},
        ${abortOnSignal} ? { signal: controller.signal } : {});
      process.exitCode = result.status;`], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    child.once('spawn', () => timing('spawned'));
    child.once('exit', () => timing('exited'));
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    const closed = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        if (existsSync(ready)) {
          const pids = JSON.parse(readFileSync(ready, 'utf8'));
          if (pids.group) killProcessTree({ pid: pids.group }, 'SIGKILL', { processGroup: true });
        }
        killProcessTree(child, 'SIGKILL');
        reject(Error('report launcher exceeded its subprocess budget'));
      }, 40000);
      child.once('error', error => { clearTimeout(timeout); reject(error); });
      child.once('close', (code, signal) => {
        clearTimeout(timeout);
        timing('closed');
        resolve({ code, signal, output });
      });
    });
    // Shared teardown: reads ready.json whenever present (even if the caller's
    // waitFor threw first), kills the detached process group plus worker and
    // descendant, and awaits the launcher's close before the caller removes host.
    async function cleanup() {
      killProcessTree(child, 'SIGKILL');
      if (existsSync(ready)) {
        const pids = JSON.parse(readFileSync(ready, 'utf8'));
        if (pids.group) killProcessTree({ pid: pids.group }, 'SIGKILL', { processGroup: true });
        for (const pid of [pids.worker, pids.descendant]) if (pid) killProcessTree({ pid }, 'SIGKILL');
      }
      await Promise.allSettled([closed]);
    }
    return { child, closed, ready, cleanup, timing };
  }

  async function waitFor(check, message) {
    const deadline = Date.now() + 15000;
    while (!check()) {
      if (Date.now() > deadline) throw Error(message);
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  }

  function ownedRoot(host, pid) {
    return readdirSync(host).filter(name => name.startsWith('portos-vitest-'))
      .map(name => join(host, name))
      .filter(root => existsSync(join(root, OWNER_FILE)))
      .find(root => readFileSync(join(root, OWNER_FILE), 'utf8').startsWith(`${pid} `));
  }

  function alive(pid) {
    try { process.kill(pid, 0); return true; }
    catch (error) { if (error.code === 'ESRCH') return false; throw error; }
  }

  // Windows cannot deliver POSIX SIGINT/SIGTERM to a Node process; ordinary
  // outcomes and recovery below still exercise its real npm.cmd boundary.
  describe.skipIf(process.platform === 'win32')('graceful signals', () => {
    // SIGTERM shares cancel('SIGTERM') and its 143 status with the SIGUSR2
    // abort case (and the runNpm abort contract above), so it is not repeated.
    for (const signal of ['SIGINT', 'SIGUSR2']) {
      it.concurrent(`${signal} fails the stage, stops descendants, and removes the report root`, async () => {
        const host = mkdtempSync(join(tmpdir(), 'rcl-'));
        let run;
        let pids;
        try {
          run = launch(host, 'cancel', { blocking: true, abortOnSignal: signal === 'SIGUSR2', startupDelayMs: 40 });
          await waitFor(() => existsSync(run.ready), 'test worker did not start');
          run.timing('worker ready');
          pids = JSON.parse(readFileSync(run.ready, 'utf8'));
          expect(ownedRoot(host, run.child.pid)).toBeTruthy();
          run.timing('signaled');
          run.child.kill(signal);
          const result = await run.closed;
          expect(result.code, result.output).toBe(signal === 'SIGINT' ? 130 : 143);
          expect(ownedRoot(host, run.child.pid)).toBeUndefined();
          await waitFor(() => !alive(pids.worker) && !alive(pids.descendant), 'owned test processes survived cancellation');
        } finally {
          await run?.cleanup();
          rmSync(host, { recursive: true, force: true });
        }
      }, 35000);
    }
  });

  it('recovers a killed owner on the next successful launch while preserving a concurrent old live root and host entries', async () => {
    const host = mkdtempSync(join(tmpdir(), 'rcl-'));
    const runs = [];
    const descendants = [];
    try {
      const old = new Date(Date.now() - STALE_ROOT_AGE_MS * 2);
      for (const name of ['unrelated-old', 'portos-vitest-legacy-old', 'portos-vitest-legacy-fresh']) {
        mkdirSync(join(host, name));
        if (name.endsWith('-old')) utimesSync(join(host, name), old, old);
      }
      const live = launch(host, 'live', { blocking: true });
      const doomed = launch(host, 'doomed', { blocking: true });
      runs.push(live, doomed);
      await Promise.all([
        waitFor(() => existsSync(live.ready), 'live worker did not start'),
        waitFor(() => existsSync(doomed.ready), 'doomed worker did not start'),
      ]);
      live.timing('worker ready');
      doomed.timing('worker ready');
      const livePids = JSON.parse(readFileSync(live.ready, 'utf8'));
      const doomedPids = JSON.parse(readFileSync(doomed.ready, 'utf8'));
      descendants.push(livePids.worker, livePids.descendant, doomedPids.worker, doomedPids.descendant);
      const liveRoot = ownedRoot(host, live.child.pid);
      const deadRoot = ownedRoot(host, doomed.child.pid);
      expect(liveRoot).toBeTruthy();
      expect(deadRoot).toBeTruthy();
      utimesSync(liveRoot, old, old);
      // Abruptly kill only this fixture's launcher/tree. Its finally cannot run.
      if (process.platform === 'win32') killProcessTree(doomed.child, 'SIGKILL');
      else {
        doomed.child.kill('SIGKILL');
        killProcessTree({ pid: doomedPids.group }, 'SIGKILL', { processGroup: true });
      }
      await doomed.closed;
      await waitFor(() => !alive(doomed.child.pid), 'doomed launcher survived SIGKILL');
      expect(existsSync(deadRoot)).toBe(true);
      const next = launch(host, 'success');
      runs.push(next);
      const result = await next.closed;
      expect(result.code, result.output).toBe(0);
      expect(ownedRoot(host, next.child.pid)).toBeUndefined();
      // Unreadable unrelated host processes now make automatic reclamation
      // conservative. Prove retirement against the complete fixture inventory.
      sweepStaleRunRoots(host, { prefix: 'portos-vitest-',
        read: ids => readTestProcesses(ids ?? [process.pid, process.ppid, ...descendants, ...runs.map(run => run.child.pid)]) });
      expect(existsSync(deadRoot)).toBe(false);
      expect(existsSync(liveRoot)).toBe(true);
      expect(alive(live.child.pid)).toBe(true);
      expect(existsSync(join(host, 'unrelated-old'))).toBe(true);
      // Windows has no process snapshot reader: dead-owner evidence permits
      // cleanup above, but age alone cannot prove a pid-less root is unused.
      expect(existsSync(join(host, 'portos-vitest-legacy-old'))).toBe(process.platform === 'win32');
      expect(existsSync(join(host, 'portos-vitest-legacy-fresh'))).toBe(true);
    } finally {
      await Promise.allSettled(runs.map(run => run.cleanup()));
      rmSync(host, { recursive: true, force: true });
    }
    // Nothing may outlive teardown to recreate host (or its pvt-* roots) later.
    await waitFor(() => descendants.every(pid => !alive(pid)), 'fixture processes survived teardown');
    expect(existsSync(host)).toBe(false);
  }, 65000);
});

describe('launcher wall-clock deadline (#18636)', () => {
  it('ends a child that never exits, names the deadline, keeps the output tail and hides the variable from nested launchers', () => {
    const fixture = mkdtempSync(join(tmpdir(), 'portos-deadline-'));
    try {
      installFakeNpm(fixture, [
        'process.on("SIGTERM", () => {});',
        'process.stdout.write("DEADLINE_SEEN=" + String(process.env.PORTOS_CI_TEST_DEADLINE_MINUTES) + "\\n");',
        'process.stdout.write("LAST_OUTPUT_BEFORE_HANG\\n");',
        'setInterval(() => {}, 1000);',
      ].join('\n'));
      const started = Date.now();
      const result = spawnSync(process.execPath, [join(import.meta.dirname, 'run-ci-tests.js'), 'server'], {
        encoding: 'utf8', timeout: 60000,
        env: { ...process.env, PATH: `${fixture}${delimiter}${process.env.PATH}`, PORTOS_CI_TEST_DEADLINE_MINUTES: '0.02',
          CI_TEST_MODE: 'full', CI_TEST_FILES: '[]', CI_TEST_SOURCES: '[]', PORTOS_TEST_MEMO: 'off', PORTOS_TEST_MEMO_DIR: '',
          CI_SHARD: '', GITHUB_ENV: '', GITHUB_STEP_SUMMARY: '' },
      });
      if (process.env.PORTOS_FIXTURE_TIMINGS === '1') console.log(`⏱️ Never-exiting launcher returned: ${Date.now() - started}ms`);
      expect(result.status).not.toBe(0);
      expect(result.status).not.toBeNull();
      expect(result.stderr).toContain('Test launcher deadline of 0.02 minute(s) (PORTOS_CI_TEST_DEADLINE_MINUTES) expired');
      expect(result.stderr).toContain('Vitest output tail');
      expect(result.stderr).toContain('LAST_OUTPUT_BEFORE_HANG');
      expect(result.stdout).toContain('DEADLINE_SEEN=undefined');
      expect(Date.now() - started).toBeLessThan(30000);
    } finally { rmSync(fixture, { recursive: true, force: true }); }
  });
});
