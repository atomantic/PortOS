import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it as vitestIt } from 'vitest';
import { setTimeout as delay } from 'node:timers/promises';
import { ownTestBodies } from '../server/lib/mockPathsDataRoot.js';

// Where PID 1 does not reap orphans (some containers), a killed orphan stays a
// zombie that still answers signal 0; on Linux its /proc state says it exited.
const exited = (pid) => {
  try { process.kill(pid, 0); } catch (error) { return error.code === 'ESRCH'; }
  if (process.platform !== 'linux') return false;
  try { return /^[ZX]$/.test(readFileSync(`/proc/${pid}/stat`, 'utf8').replace(/^.*\) /s, '')[0]); } catch { return true; }
};

const { it, drain } = ownTestBodies(vitestIt);
afterAll(drain);

const supervisor = new URL('./watch-ci-tests.js', import.meta.url).href;
const reporter = new URL('./vitestRunDiagnostics.js', import.meta.url).href;

describe.skipIf(process.platform === 'win32')('independent browser test watchdog', () => {
  for (const [stalled, status, denied, orphan] of [[false, 0, false, false], [false, 17, false, false], [true, 17, false, false], [true, 17, true, false], [false, 0, false, true]]) {
  it(`preserves status or interrupts a stopped launcher with prior progress (stalled=${stalled}, status=${status}, denied=${denied}, orphan=${orphan})`, async () => {
    const root = mkdtempSync(join(tmpdir(), 'ci-watchdog-'));
    const reports = join(root, 'reports');
    mkdirSync(reports);
    try {
      const npm = join(root, 'npm.mjs');
      writeFileSync(npm, `
        import reporter from ${JSON.stringify(reporter)};
        import { writeFileSync } from 'node:fs';
        import { spawn } from 'node:child_process';
        const hooks = reporter();
        hooks.onInit({ onClose() {} });
        hooks.onTestModuleQueued({ moduleId: 'server/lib/synthetic.test.js' });
        const orphan = ${orphan} ? spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); process.send('ready');"], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] }) : null;
        writeFileSync(${JSON.stringify(join(root, 'owned.json'))}, JSON.stringify({ worker: process.pid, launcher: process.ppid, orphan: orphan?.pid }));
        if (orphan) { await new Promise(resolve => orphan.once('message', resolve)); orphan.disconnect(); orphan.unref(); }
        // Fixture handshake complete: the scenario deadline starts here.
        writeFileSync(${JSON.stringify(join(root, 'ready'))}, '');
        if (${stalled}) {
          // Stop the launcher's event loop: its own signal handler cannot help.
          // The independent supervisor must retire the inherited known group.
          process.on('SIGTERM', () => {});
          process.kill(process.ppid, 'SIGSTOP');
          setInterval(() => {}, 1000);
        } else process.exitCode = ${status};
      `);
      writeFileSync(join(root, 'npm'), `#!${process.execPath}\nimport(${JSON.stringify(pathToFileURL(npm).href)});`, { mode: 0o755 });
      const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
        import { existsSync } from 'node:fs';
        import { watchTests } from ${JSON.stringify(supervisor)};
        const kill = process.kill;
        if (${denied}) process.kill = (pid, signal) => {
          if (pid < 0 && signal === 'SIGKILL') throw Object.assign(Error('synthetic denied signal'), { code: 'EPERM' });
          return kill(pid, signal);
        };
        // Launcher startup under load is not the behavior under test: the deadline
        // clock starts at the fixture's ready marker. Only the stalled scenarios
        // depend on the deadline firing (124); the others get headroom so teardown
        // after the worker exits cannot race it. A gate that never opens is bounded.
        const deadlineGate = async () => {
          const until = Date.now() + 8000;
          while (!existsSync(${JSON.stringify(join(root, 'ready'))}) && Date.now() < until) await new Promise(r => setTimeout(r, 20));
        };
        try { process.exitCode = await watchTests('server', { deadlineMs: ${stalled ? 1500 : 5000}, progressMs: 300, graceMs: 200, deadlineGate }); }
        catch (error) { console.error('Synthetic supervisor failed closed: ' + error.message); process.exitCode = 1; }
      `], { encoding: 'utf8', timeout: 10_000, env: { ...process.env,
        PATH: `${root}${delimiter}${process.env.PATH}`, PORTOS_CI_DIAGNOSTICS_DIR: reports,
        // The supervised launcher is the real run-ci-tests.js: pin its plan so the
        // job's own CI_TEST_MODE/CI_SHARD/memo settings cannot put planning work
        // in front of the fake npm the deadlines below are sized for.
        CI_TEST_MODE: 'full', CI_TEST_FILES: '[]', CI_TEST_SOURCES: '[]', CI_SHARD: '', PORTOS_TEST_MEMO: 'off',
        GITHUB_STEP_SUMMARY: '', GITHUB_ENV: '', NODE_DISABLE_COMPILE_CACHE: '1' } });
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(denied || orphan ? 1 : stalled ? 124 : status);
      const owned = JSON.parse(readFileSync(join(root, 'owned.json'), 'utf8'));
      if (!denied) for (const pid of [owned.worker, owned.launcher, ...(owned.orphan ? [owned.orphan] : [])]) expect(exited(pid), `pid ${pid}`).toBe(true);
      if (stalled) {
        expect(result.stdout).toContain('CI test watchdog: 0s elapsed');
        const progress = result.stderr.indexOf('server/lib/synthetic.test.js');
        expect(progress).toBeGreaterThanOrEqual(0);
        expect(progress).toBeLessThan(result.stderr.indexOf('subordinate deadline exceeded'));
        if (denied) {
          expect(result.stderr).toContain('owned-runner settlement unverified');
          expect(result.stderr).not.toContain('owned launcher group stopped');
        } else {
          expect(result.stderr).toContain('owned launcher group stopped');
          expect(result.stderr).toContain('independently detached browser groups remain unverified');
        }
        expect(result.stderr).not.toContain(root);
      } else {
        expect(result.stderr).not.toContain('subordinate deadline exceeded');
        if (orphan) {
          expect(result.stderr).toContain('launcher closed with inherited group members remaining');
          expect(result.stderr).toContain('owned launcher group stopped');
        }
      }
    } finally {
      // Even an assertion or supervisor regression must retire this fixture's
      // positively recorded group, including a launcher stopped with SIGSTOP.
      const ownedPath = join(root, 'owned.json');
      // biome-ignore lint/correctness/noUnsafeFinally: cleanup-verification failure must surface and deliberately supersedes the body outcome
      if (!existsSync(ownedPath)) throw Error('Synthetic watchdog ownership unavailable; scratch retained.');
      {
        const { launcher } = JSON.parse(readFileSync(ownedPath, 'utf8'));
        try { process.kill(-launcher, 'SIGKILL'); }
        // biome-ignore lint/correctness/noUnsafeFinally: cleanup-verification failure must surface and deliberately supersedes the body outcome
        catch (error) { if (error.code !== 'ESRCH') throw error; }
        const until = Date.now() + 5000;
        while (true) {
          // macOS answers EPERM while a killed group leader is a not-yet-reaped
          // zombie; it settles to ESRCH, so keep polling inside the bounded wait.
          try { process.kill(-launcher, 0); }
          // biome-ignore lint/correctness/noUnsafeFinally: cleanup-verification failure must surface and deliberately supersedes the body outcome
          catch (error) { if (error.code === 'ESRCH') break; if (error.code !== 'EPERM') throw error; }
          // biome-ignore lint/correctness/noUnsafeFinally: cleanup-verification failure must surface and deliberately supersedes the body outcome
          if (Date.now() >= until) throw Error('Synthetic watchdog group settlement unverified; scratch retained.');
          await delay(25);
        }
      }
      rmSync(root, { recursive: true, force: true });
    }
  }, 15000);
  }
});

describe.skipIf(process.platform !== 'win32')('independent Windows test watchdog', () => {
  for (const denied of [false, true]) {
    it(denied ? 'reports unverified settlement when Windows tree termination is denied'
      : 'stops a blocked launcher and its worker while preserving a sibling', async () => {
      const root = mkdtempSync(join(tmpdir(), 'ci-watchdog-win-'));
      const preload = join(root, 'blocked.mjs');
      const ready = join(root, 'owned.json');
      const stop = join(root, 'stop');
      const workerScript = `const fs = require('node:fs'); const timer = setInterval(() => {
        if (fs.existsSync(${JSON.stringify(stop)})) clearInterval(timer);
      }, 50); setTimeout(() => process.exit(1), 45000).unref();`;
      const sibling = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
      const siblingClosed = new Promise(resolve => sibling.once('close', resolve));
      try {
        writeFileSync(preload, `
          import { spawn } from 'node:child_process';
          import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
          import { join } from 'node:path';
          // Block the launcher's event loop until native termination or fixture cleanup.
          delete process.env.NODE_OPTIONS;
          const worker = spawn(process.execPath, ['-e', ${JSON.stringify(workerScript)}], { stdio: 'ignore' });
          writeFileSync(1, 'discarded-prefix' + 'x'.repeat(17000) + 'last-worker-line\\n');
          const invocation = join(process.env.PORTOS_CI_DIAGNOSTICS_DIR, 'portos-vitest-fixture');
          mkdirSync(invocation);
          writeFileSync(join(invocation, 'invocation.json'), JSON.stringify({
            startedAt: Date.now(), completed: false, selectors: ['server/lib/synthetic.test.js'],
          }));
          writeFileSync(${JSON.stringify(ready)}, JSON.stringify({ launcher: process.pid, worker: worker.pid, readyAt: Date.now() }));
          const until = Date.now() + 45000;
          while (!existsSync(${JSON.stringify(stop)}) && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
          process.exit(0);
        `);
        const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
          import assert from 'node:assert/strict';
          import { existsSync, readFileSync } from 'node:fs';
          import { setTimeout as delay } from 'node:timers/promises';
          import { watchTests } from ${JSON.stringify(supervisor)};
          const deadlineGate = async () => {
            const until = Date.now() + 10000;
            while (!existsSync(${JSON.stringify(ready)}) && Date.now() < until) await delay(20);
          };
          const env = { ...process.env, PORTOS_CI_DIAGNOSTICS_DIR: ${JSON.stringify(root)},
            NODE_OPTIONS: ${JSON.stringify('--import=' + pathToFileURL(preload).href)} };
          // Inject only the OS refusal. Both cases run a real blocked process
          // tree through the deadline, and the success case uses real taskkill.
          const terminateWindowsTree = ${denied} ? child => {
            const { launcher, worker } = JSON.parse(readFileSync(${JSON.stringify(ready)}, 'utf8'));
            assert.equal(child.pid, launcher);
            // Windows can clean up the tree when the watchdog itself exits.
            // Observe ownership and liveness at the actual termination attempt.
            process.kill(launcher, 0);
            process.kill(worker, 0);
            console.log('Fixture observed both owned processes at termination refusal.');
            throw Object.assign(new Error('fixture access denied'), { code: 'EPERM' });
          } : undefined;
          try { process.exitCode = await watchTests('server', { env, deadlineMs: 750, progressMs: 250, deadlineGate, terminateWindowsTree }); }
          catch { process.exitCode = 1; }
        `], { encoding: 'utf8', timeout: 30000, env: { ...process.env, GITHUB_STEP_SUMMARY: '' } });
        expect(result.error).toBeUndefined();
        expect(result.status, result.stderr).toBe(denied ? 1 : 124);
        expect(result.stdout).toContain('elapsed; deadline=0.75s');
        const failure = result.stderr.slice(result.stderr.indexOf('subordinate deadline exceeded'));
        expect(failure).toContain('server/lib/synthetic.test.js');
        expect(failure).toContain('launcher output tail');
        expect(failure).toContain('last-worker-line');
        expect(failure).not.toContain('discarded-prefix');
        expect(failure.length).toBeLessThan(20000);
        const { worker, launcher, readyAt } = JSON.parse(readFileSync(ready, 'utf8'));
        // Includes the native taskkill budget (10s) and the output-pipe close budget (5s).
        expect(Date.now() - readyAt).toBeLessThan(17000);
        if (denied) {
          expect(result.stdout).toContain('Fixture observed both owned processes at termination refusal.');
        } else {
          expect(exited(launcher)).toBe(true);
          expect(exited(worker)).toBe(true);
        }
        expect(exited(sibling.pid)).toBe(false);
        expect(failure).toContain(denied ? 'owned-runner settlement unverified; code=EPERM' : 'launcher pipes closed');
      } finally {
        sibling.kill();
        await siblingClosed;
        writeFileSync(stop, '');
        if (existsSync(ready)) {
          const { worker, launcher } = JSON.parse(readFileSync(ready, 'utf8'));
          const until = Date.now() + 5000;
          while ((!exited(worker) || !exited(launcher)) && Date.now() < until) await delay(25);
          expect(exited(worker) && exited(launcher), 'fixture cleanup').toBe(true);
        }
        rmSync(root, { recursive: true, force: true });
      }
    }, 35000);
  }
});
