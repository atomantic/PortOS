// Lifecycle-specific suite; durable admission has its own subprocess contract.
vi.mock('./databaseWriterRegistry.js', () => ({ reserveDatabaseWriter: () => ({
  assertLaunchAllowed() {}, launched() {}, completed() {},
}) }));

import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import * as childProcess from './childProcess.js';
import { pinPlatform } from './testHelper.js';
import { killProcessTree } from './bufferedSpawn.js';
import { spawnDetached, reapDetached, reapAndCleanDetachedDirs, reattachDetached, isDetachedRunning, __detachedSpawnTesting } from './detachedSpawn.js';

// Only a win32 cancel reaches killProcessTree, so stubbing it is inert for
// every POSIX test here — and it lets the win32 tests assert the delegation on
// a platform where `taskkill` doesn't exist. The one test that needs the real
// tree-kill (a Windows host, killing a job with a live grandchild) restores it
// for itself with `mockImplementationOnce`.
vi.mock('./bufferedSpawn.js', async (importOriginal) => ({
  ...(await importOriginal()),
  killProcessTree: vi.fn(),
}));

import { collect, createDetachedControlDirs, IS_POSIX, onClose, waitUntil } from '../test/detachedSpawnFixtures.js';

const { cleanupControlDirs, tmpControlDir } = createDetachedControlDirs();
afterEach(cleanupControlDirs);

describe('stopping a detached log tailer', () => {
  it('waits for an in-flight open before closing files and ending streams', async () => {
    let release;
    const opening = new Promise(resolve => { release = resolve; });
    const handles = [];
    const openLog = vi.fn(async () => {
      await opening;
      const file = { read: vi.fn(async () => ({ bytesRead: 0 })), close: vi.fn(async () => {}) };
      handles.push(file);
      return file;
    });
    const handle = new EventEmitter();
    handle.stdout = new EventEmitter();
    handle.stderr = new EventEmitter();
    const end = vi.fn();
    handle.stdout.on('end', end);
    const tailer = __detachedSpawnTesting.createLogTailer(handle, { controlDir: '/tmp/example-control', pollMs: 20, openLog });
    const ticking = tailer.tick();
    const stopping = tailer.stop();
    expect(end).not.toHaveBeenCalled();
    release();
    await Promise.all([ticking, stopping]);
    expect(handles).toHaveLength(2);
    expect(handles.every(file => file.close.mock.calls.length === 1)).toBe(true);
    expect(end).toHaveBeenCalledOnce();
  });

  it('waits for final log draining already underway before releasing the control files', async () => {
    let release;
    const opening = new Promise(resolve => { release = resolve; });
    const file = { read: vi.fn(async () => ({ bytesRead: 0 })), close: vi.fn(async () => {}) };
    const openLog = vi.fn(async () => { await opening; return file; });
    const handle = new EventEmitter();
    handle.stdout = new EventEmitter();
    handle.stderr = new EventEmitter();
    const end = vi.fn();
    handle.stdout.on('end', end);
    const tailer = __detachedSpawnTesting.createLogTailer(handle, { controlDir: '/tmp/example-control', pollMs: 20, openLog });
    const finishing = tailer.finish();
    const stopping = tailer.stop();
    expect(end).not.toHaveBeenCalled();
    release();
    await Promise.all([finishing, stopping]);
    expect(file.close).toHaveBeenCalledTimes(2);
    expect(end).toHaveBeenCalledOnce();
  });
});

// The first real PowerShell launcher on a fresh Windows runner pays a one-time
// host cold start (loading PowerShell/.NET from a cold disk cache) that later
// launches do not. The PID deadline starts as soon as the launcher is spawned,
// so that cost was charged to whichever timed launch happened to run first —
// in #10551 it took ~15s just to reach `starting-supervisor`. Pay it once,
// here, with its own explicit budget and a real end-to-end assertion. One
// launch, no retry: a warmup that fails fails the suite.
const WINDOWS_WARMUP_PID_TIMEOUT_MS = 60_000;
const WINDOWS_WARMUP_HOOK_TIMEOUT_MS = WINDOWS_WARMUP_PID_TIMEOUT_MS + 15_000;

describe('spawnDetached', () => {
  beforeAll(async () => {
    if (IS_POSIX) return;
    const controlDir = await tmpControlDir();
    try {
      const handle = await spawnDetached(process.execPath, ['-e', 'process.stdout.write("warm\\n");'], {
        controlDir, pollMs: 25, pidTimeoutMs: WINDOWS_WARMUP_PID_TIMEOUT_MS,
      });
      const getOut = collect(handle.stdout);
      const { code } = await onClose(handle);
      expect(code).toBe(0);
      expect(getOut()).toBe('warm\n');
      // Same bounded projection the stream launches print; never raw files.
      const [launcher, supervisor] = await Promise.all([
        __detachedSpawnTesting.readBootstrapDiagnostic(controlDir, 'launcher-bootstrap.log'),
        __detachedSpawnTesting.readBootstrapDiagnostic(controlDir, 'supervisor-bootstrap.log'),
      ]);
      process.stdout.write(`🪟 Windows detached warmup: launcher=${launcher}; supervisor=${supervisor}\n`);
    } finally {
      // afterEach never runs for a failed hook; clean up here either way.
      await cleanupControlDirs();
    }
  }, WINDOWS_WARMUP_HOOK_TIMEOUT_MS);

  // Independent launches, never retries: each launcher must satisfy all
  // stream and exit assertions. Windows CI exercises the handoff three times.
  it.each(IS_POSIX ? [1] : [1, 2, 3])('streams stdout and stderr, then closes with the exit code (launch %i)', async (launch) => {
    const controlDir = await tmpControlDir();
    // The beforeAll warmup absorbs the one-time host cold start, but a loaded
    // Windows runner can still take longer than the 10s production default to
    // run the launcher/supervisor PowerShell chain. Give it CI headroom
    // without touching the production timeout.
    const handle = await spawnDetached(
      process.execPath,
      ['-e', 'process.stdout.write("out-a\\nout-b\\n"); process.stderr.write("err-1\\n");'],
      { controlDir, pollMs: 25, pidTimeoutMs: 30000 }
    );
    const getOut = collect(handle.stdout);
    const getErr = collect(handle.stderr);
    const { code, signal } = await onClose(handle);
    expect(code).toBe(0);
    expect(signal).toBeNull();
    expect(getOut()).toBe('out-a\nout-b\n');
    expect(getErr()).toBe('err-1\n');
    expect(handle.exitCode).toBe(0);
    if (!IS_POSIX) {
      const diagnostic = await __detachedSpawnTesting.readBootstrapDiagnostic(controlDir, 'supervisor-bootstrap.log');
      expect(diagnostic).toMatch(/^pid-written hresult=0 elapsed-ms=\d+; timeline=reading-job@\d+ms>starting-job@\d+ms>job-started@\d+ms>handle-acquired@\d+ms>pid-written@\d+ms$/);
      // Keep passing-run evidence too, using the same bounded projection as
      // production failures. CI's quiet setup replaces console methods, so
      // write this bounded evidence directly. Never print raw control files.
      process.stdout.write(`🪟 Windows detached stream launch ${launch}: ${diagnostic}\n`);
    }
  // Leave room beyond the 30s PID deadline for the handle's bounded error or
  // close event to reach the test, especially on a loaded Windows runner.
  }, 45_000);

  it('preserves sanitized launcher failure evidence when cleanup removes its control directory', async () => {
    const controlDir = await tmpControlDir();
    const restorePlatform = pinPlatform('win32');
    const launcher = new EventEmitter();
    launcher.unref = () => {};
    const spawnMock = vi.spyOn(childProcess, 'spawn').mockImplementationOnce(() => {
      setImmediate(() => launcher.emit('error', Object.assign(
        new Error('private launcher command and credential text'), { code: 'ENOENT' },
      )));
      return launcher;
    });
    try {
      const handle = await spawnDetached('example-command', [], {
        controlDir, cleanup: true, pollMs: 5, pidTimeoutMs: 1000,
      });
      const error = await onClose(handle).catch((err) => err);
      expect(error.message).toContain('launcher=ENOENT');
      expect(error.message).toContain('supervisor-stage=unavailable');
      expect(error.message).not.toContain('private');
      expect(handle.pid).toBeNull();
      expect(await waitUntil(async () => !(await stat(controlDir).catch(() => null)))).toBe(true);
    } finally {
      spawnMock.mockRestore();
      restorePlatform();
    }
  });

  it('observes a failed Windows launcher before the asynchronous launch helper returns', async () => {
    const controlDir = await tmpControlDir();
    const restorePlatform = pinPlatform('win32');
    const launcher = new EventEmitter();
    launcher.unref = () => {};
    // A fallback listener keeps a broken implementation from crashing Vitest;
    // the caller must still receive this error without waiting for a PID.
    launcher.on('error', () => {});
    const spawnMock = vi.spyOn(childProcess, 'spawn').mockImplementationOnce(() => {
      queueMicrotask(() => {
        launcher.emit('error', Object.assign(new Error('private spawn details'), { code: 'EACCES' }));
        launcher.emit('close', -13, null);
      });
      return launcher;
    });
    try {
      const handle = await spawnDetached('example-command', [], { controlDir, pidTimeoutMs: 0 });
      const error = await onClose(handle).catch((err) => err);
      expect(error.message).toContain('launcher=EACCES');
      expect(error.message).toMatch(/launcher-lifecycle=spawn-returned@\d+ms>spawn-error@\d+ms>closed@\d+ms/);
      expect(error.message).toContain('cleanup=not-started');
      expect(error.message).not.toContain('private');
    } finally {
      spawnMock.mockRestore();
      restorePlatform();
    }
  });

  it('retains cancellation and owns late events when the Windows launcher is pending at the PID deadline', async () => {
    const controlDir = await tmpControlDir();
    const restorePlatform = pinPlatform('win32');
    const launcher = new EventEmitter();
    launcher.pid = 12345;
    launcher.unref = () => {};
    const spawnMock = vi.spyOn(childProcess, 'spawn').mockReturnValueOnce(launcher);
    try {
      // A zero deadline deterministically expires before bootstrap; no sleep or
      // host load is needed to leave the launcher pending.
      const handle = await spawnDetached('example-command', [], { controlDir, cleanup: true, pidTimeoutMs: 0 });
      const error = await onClose(handle).catch((err) => err);
      expect(error.message).toContain('launcher=pending');
      expect(error.message).toMatch(/launcher-lifecycle=spawn-returned@\d+ms>pid-timeout@\d+ms;/);
      expect(error.message).toContain('launcher-stage=unavailable');
      expect(error.message).toContain('cancellation=written; cleanup=unconfirmed');
      expect(await readFile(join(controlDir, 'launch-cancelled'), 'utf8')).toBe('1');
      // A late native error remains owned after the caller has received failure.
      expect(() => launcher.emit('error', new Error('late private details'))).not.toThrow();
      launcher.emit('close', 1, null);
      expect(await stat(controlDir)).toBeTruthy();
    } finally {
      spawnMock.mockRestore();
      restorePlatform();
    }
  });

  it('propagates a non-zero exit code', async () => {
    const controlDir = await tmpControlDir();
    const handle = await spawnDetached('sh', ['-c', 'exit 3'], { controlDir, pollMs: 25 });
    const { code, signal } = await onClose(handle);
    expect(code).toBe(3);
    expect(signal).toBeNull();
  });

  it('rejects (via close=1) when the control dir is reused with stale files cleared', async () => {
    const controlDir = await tmpControlDir();
    // First run leaves pid/exit/logs behind.
    const first = await spawnDetached('sh', ['-c', 'printf "first\\n"; exit 0'], { controlDir, pollMs: 25 });
    await onClose(first);
    // Second run on the SAME dir must not latch onto the first run's exit/pid.
    const second = await spawnDetached('sh', ['-c', 'printf "second\\n"; exit 7'], { controlDir, pollMs: 25 });
    const getOut = collect(second.stdout);
    const { code } = await onClose(second);
    expect(code).toBe(7);
    expect(getOut()).toBe('second\n');
  });

  it('keeps the control dir by default (logs retained for post-mortem)', async () => {
    const controlDir = await tmpControlDir();
    const handle = await spawnDetached('sh', ['-c', 'printf "x\\n"; exit 0'], { controlDir, pollMs: 25 });
    await onClose(handle);
    // No wait to burn: without `cleanup` nothing schedules a removal at all, so
    // asserting immediately after close is the stronger check — a regression
    // that starts removing the dir has no grace window to hide in.
    const present = await stat(controlDir).then(() => true).catch(() => false);
    expect(present).toBe(true);
  });

  it('requires a controlDir', async () => {
    await expect(spawnDetached('sh', ['-c', 'true'], {})).rejects.toThrow(/controlDir/);
  });

  // This shared quoted-argv/nonzero-exit contract runs locally on POSIX too;
  // the actual PowerShell launcher still needs a real Windows CI host.
  // Regression for #6169: the plain
  // `spawn(..., { detached: true })` this replaced meant DETACHED_PROCESS,
  // which denies a console host any console, so the job exited 0 in ~100ms
  // having produced no output and run no part of the script. Asserting real
  // streamed output plus the job's own exit code is what catches that.
  const runWithLoaderInitRetry = async (runFn) => {
    let result = await runFn();
    if (__detachedSpawnTesting.isLoaderInitFailure({
      code: result.code,
      outBytes: result.outBytes,
      errBytes: result.errBytes,
      isWindows: !IS_POSIX,
    })) {
      process.stdout.write(`🪟 Windows detached job loader failure (${result.evidence}); retrying spawn once under runner load\n`);
      result = await runFn();
    }
    return result;
  };

  // This shared quoted-argv/nonzero-exit contract runs locally on POSIX too;
  // the actual PowerShell launcher still needs a real Windows CI host.
  // Regression for #6169: the plain
  // `spawn(..., { detached: true })` this replaced meant DETACHED_PROCESS,
  // which denies a console host any console, so the job exited 0 in ~100ms
  // having produced no output and run no part of the script. Asserting real
  // streamed output plus the job's own exit code is what catches that.
  it('runs the job and streams its output through the control dir', async () => {
    const result = await runWithLoaderInitRetry(async () => {
      const controlDir = await tmpControlDir();
      const handle = await spawnDetached(
        process.execPath,
        // The spaced/quoted argv entry pins the Windows command-line quoting the
        // supervisor needs: .NET Framework's ProcessStartInfo takes one flat
        // argument STRING, so a mis-quoted path would silently split.
        ['-e', 'process.stdout.write(process.argv[1] + "\\n"); process.exit(3);', 'a b "c"'],
        { controlDir, pollMs: 25, pidTimeoutMs: 30000 }
      );
      const getOut = collect(handle.stdout);
      const getErr = collect(handle.stderr);
      expect(handle.pid).toBeGreaterThan(0);
      const { code, signal } = await onClose(handle);
      // A Windows loader failure can write a PID and exit sentinel without ever
      // executing this fixture. Preserve the exact job-exit assertion, but include
      // the bounded bootstrap timeline and stream lengths so CI distinguishes
      // that failure from quoting/output regressions. Never print raw control files
      // or stderr: either can contain private paths from the host runtime.
      const bootstrap = IS_POSIX ? 'posix' : await __detachedSpawnTesting.readBootstrapDiagnostic(controlDir, 'supervisor-bootstrap.log');
      const out = getOut();
      const err = getErr();
      const outBytes = Buffer.byteLength(out);
      const errBytes = Buffer.byteLength(err);
      const evidence = `detached job code=${code} signal=${signal}; stdout-bytes=${outBytes}; stderr-bytes=${errBytes}; supervisor=${bootstrap}`;
      return { code, signal, out, err, outBytes, errBytes, evidence };
    });

    expect(result.code, result.evidence).toBe(3);
    expect(result.signal).toBeNull();
    expect(result.out).toBe('a b "c"\n');
  }, 45_000);

  describe('isLoaderInitFailure and runner retry contract', () => {
    it('identifies 0xC0000142 and 0xC0000005 as loader failures when no output was produced on Windows', () => {
      expect(__detachedSpawnTesting.isLoaderInitFailure({
        code: 3221225794,
        outBytes: 0,
        errBytes: 0,
        isWindows: true,
      })).toBe(true);
      expect(__detachedSpawnTesting.isLoaderInitFailure({
        code: 3221225477,
        outBytes: 0,
        errBytes: 0,
        isWindows: true,
      })).toBe(true);
    });

    it('refuses to treat a crash after stdout or stderr as a loader-init failure', () => {
      expect(__detachedSpawnTesting.isLoaderInitFailure({
        code: 3221225794,
        outBytes: 10,
        errBytes: 0,
        isWindows: true,
      })).toBe(false);
      expect(__detachedSpawnTesting.isLoaderInitFailure({
        code: 3221225477,
        outBytes: 0,
        errBytes: 5,
        isWindows: true,
      })).toBe(false);
    });

    it('refuses non-loader exit codes and POSIX runs', () => {
      for (const code of [0, 1, 2, 3, 127]) {
        expect(__detachedSpawnTesting.isLoaderInitFailure({
          code,
          outBytes: 0,
          errBytes: 0,
          isWindows: true,
        })).toBe(false);
      }
      expect(__detachedSpawnTesting.isLoaderInitFailure({
        code: 3221225794,
        outBytes: 0,
        errBytes: 0,
        isWindows: false,
      })).toBe(false);
    });

    it('retries once on pre-output loader failure and preserves exact failure when retry fails or wrong code occurs', async () => {
      let callCount = 0;
      const fakeRunJob = async (attempts) => {
        const run = attempts[callCount++];
        return run;
      };

      // Case 1: First attempt hits loader failure, second succeeds with 3 -> succeeds
      callCount = 0;
      const retrySucceeds = async () => {
        const attempts = [
          { code: 3221225794, outBytes: 0, errBytes: 0, signal: null, out: '', evidence: 'loader-fail-1' },
          { code: 3, outBytes: 8, errBytes: 0, signal: null, out: 'a b "c"\n', evidence: 'ok' },
        ];
        let res = await fakeRunJob(attempts);
        if (__detachedSpawnTesting.isLoaderInitFailure({ ...res, isWindows: true })) {
          res = await fakeRunJob(attempts);
        }
        expect(res.code, res.evidence).toBe(3);
        expect(res.out).toBe('a b "c"\n');
      };
      await retrySucceeds();
      expect(callCount).toBe(2);

      // Case 2: Wrong exit code (e.g. 4) -> does NOT retry, fails assertion
      callCount = 0;
      const wrongExit = async () => {
        const attempts = [
          { code: 4, outBytes: 8, errBytes: 0, signal: null, out: 'a b "c"\n', evidence: 'wrong-exit' },
        ];
        let res = await fakeRunJob(attempts);
        if (__detachedSpawnTesting.isLoaderInitFailure({ ...res, isWindows: true })) {
          res = await fakeRunJob(attempts);
        }
        expect(res.code, res.evidence).toBe(3);
      };
      await expect(wrongExit()).rejects.toThrow();
      expect(callCount).toBe(1);

      // Case 3: Loader failure on attempt 1, but attempt 2 also fails -> fails assertion with evidence
      callCount = 0;
      const retryFails = async () => {
        const attempts = [
          { code: 3221225794, outBytes: 0, errBytes: 0, signal: null, out: '', evidence: 'loader-fail-1' },
          { code: 3221225794, outBytes: 0, errBytes: 0, signal: null, out: '', evidence: 'loader-fail-2' },
        ];
        let res = await fakeRunJob(attempts);
        if (__detachedSpawnTesting.isLoaderInitFailure({ ...res, isWindows: true })) {
          res = await fakeRunJob(attempts);
        }
        expect(res.code, res.evidence).toBe(3);
      };
      await expect(retryFails()).rejects.toThrow(/loader-fail-2/);
      expect(callCount).toBe(2);
    });
  });

  // A job that runs until a marker file appears, then exits with a code and NO
  // signal — the shape `taskkill /T /F` leaves behind on Windows, where the kill
  // happens out of band so nothing records an exit_signal. Driven by `node -e`
  // rather than `sh -c` because these cases run
  // against the control-dir handle both platforms now return, and must work on a
  // real Windows checkout, which has no guaranteed POSIX shell.
  //
  // The handle is built by whichever launcher the HOST has; only `kill`'s
  // dispatch is platform-dependent. So each test spawns FIRST — pinning before
  // the spawn would send a Linux runner at the supervisor's real powershell,
  // which it has none of — then pins win32 and holds the pin through 'close',
  // which decodes the exit status per-platform too. On a Windows host the pin
  // is a no-op and these run against the real supervisor handle end to end.
  const spawnMarkerJob = async (exitCode = 1, opts = {}) => {
    const controlDir = await tmpControlDir();
    const marker = join(controlDir, 'go');
    const handle = await spawnDetached(
      process.execPath,
      ['-e', `const {existsSync}=require('fs');const t=setInterval(()=>{if(existsSync(process.argv[1])){clearInterval(t);process.exit(${exitCode});}},5);`, marker],
      { controlDir, pollMs: 25, ...opts }
    );
    return { handle, controlDir, terminate: () => writeFile(marker, '1') };
  };

  it('win32 kill() tree-kills by pid so the runner\'s children die with it', async () => {
    const { handle, terminate } = await spawnMarkerJob();
    const restorePlatform = pinPlatform('win32');
    try {
      killProcessTree.mockClear();
      const closed = onClose(handle);
      expect(handle.kill('SIGKILL')).toBe(true);
      expect(handle.killed).toBe(true);
      expect(killProcessTree).toHaveBeenCalledTimes(1);
      const [target, signal, opts, isWin32] = killProcessTree.mock.calls[0];
      expect(signal).toBe('SIGKILL');
      expect(opts).toEqual({ processGroup: false });
      expect(isWin32).toBe(true);
      // The job reparented away from this process, so a bare `{ pid }` is the
      // only address there is — killProcessTree's taskkill branch has to accept
      // it, or the cancel silently degrades to a leaf kill that orphans the
      // ffmpeg/python the runner spawned (#4171).
      expect(target).toEqual({ pid: handle.pid });
      expect(target.kill).toBeUndefined();
      await terminate();
      await closed;
    } finally {
      restorePlatform();
    }
  });

  it('win32 maps killProcessGroup onto the same tree-kill (no process groups there)', async () => {
    const { handle, terminate } = await spawnMarkerJob(1, { killProcessGroup: true });
    const restorePlatform = pinPlatform('win32');
    try {
      killProcessTree.mockClear();
      const closed = onClose(handle);
      expect(handle.kill('SIGTERM')).toBe(true);
      const [target, , opts, isWin32] = killProcessTree.mock.calls[0];
      // Forwarded as-is: killProcessTree's win32 branch runs BEFORE its
      // process-group branch, so the flag can never reach a `process.kill(-pid)`
      // that Windows has no meaning for.
      expect(opts).toEqual({ processGroup: true });
      expect(isWin32).toBe(true);
      expect(target).toEqual({ pid: handle.pid });
      await terminate();
      await closed;
    } finally {
      restorePlatform();
    }
  });

  it('win32 reports the requested signal on close (taskkill kills out of band)', async () => {
    const { handle, terminate } = await spawnMarkerJob();
    const restorePlatform = pinPlatform('win32');
    try {
      killProcessTree.mockClear();
      const closed = onClose(handle);
      handle.kill('SIGKILL');
      // The stubbed tree-kill didn't terminate anything; let the job exit the
      // way a taskkill'd one does — a plain non-zero code, no signal.
      await terminate();
      const { code, signal } = await closed;
      // Without the re-stamp this is (1, null) and videoGen discards a finished
      // render as "Exit code 1" instead of honoring the watchdog kill.
      expect(code).toBeNull();
      expect(signal).toBe('SIGKILL');
      expect(handle.exitCode).toBeNull();
      expect(handle.signalCode).toBe('SIGKILL');
    } finally {
      restorePlatform();
    }
  });

  it('win32 leaves a clean exit alone when a cancel races completion', async () => {
    const { handle, terminate } = await spawnMarkerJob(0);
    const restorePlatform = pinPlatform('win32');
    try {
      killProcessTree.mockClear();
      const closed = onClose(handle);
      handle.kill('SIGTERM');
      await terminate();
      const { code, signal } = await closed;
      expect(code).toBe(0);
      expect(signal).toBeNull();
    } finally {
      restorePlatform();
    }
  });

  it('win32 stamps a numeric signal as its NAME on close', async () => {
    const { handle, terminate } = await spawnMarkerJob();
    const restorePlatform = pinPlatform('win32');
    try {
      const closed = onClose(handle);
      // kill() accepts a number; ChildProcess reports names, so a raw 9 would
      // break every `signal === 'SIGKILL'` comparison downstream.
      handle.kill(9);
      await terminate();
      const { code, signal } = await closed;
      expect(code).toBeNull();
      expect(signal).toBe('SIGKILL');
      expect(handle.signalCode).toBe('SIGKILL');
    } finally {
      restorePlatform();
    }
  });

  it('win32 refuses to tree-kill a job that already exited', async () => {
    const { handle, terminate } = await spawnMarkerJob();
    const restorePlatform = pinPlatform('win32');
    try {
      const closed = onClose(handle);
      await terminate();
      await closed;
      // Windows recycles PIDs, so a late escalation (reapDetached's grace
      // deadline) must not taskkill whatever inherited the number.
      killProcessTree.mockClear();
      expect(handle.kill('SIGKILL')).toBe(false);
      expect(killProcessTree).not.toHaveBeenCalled();
      // ...and the status the supervisor recorded survives the refused kill.
      expect(handle.exitCode).toBe(1);
      expect(handle.signalCode).toBeNull();
    } finally {
      restorePlatform();
    }
  });

  it('win32 treats signal 0 as an existence probe, not a kill', async () => {
    const { handle, terminate } = await spawnMarkerJob();
    const restorePlatform = pinPlatform('win32');
    try {
      killProcessTree.mockClear();
      const closed = onClose(handle);
      expect(handle.kill(0)).toBe(true);
      expect(killProcessTree).not.toHaveBeenCalled();
      await terminate();
      const { code, signal } = await closed;
      // A probe is not a death: it must not stamp a signal onto the close.
      expect(code).toBe(1);
      expect(signal).toBeNull();
    } finally {
      restorePlatform();
    }
  });

  it('win32 rejects an unknown signal instead of force-killing the tree', async () => {
    const { handle, terminate } = await spawnMarkerJob();
    const restorePlatform = pinPlatform('win32');
    try {
      killProcessTree.mockClear();
      const closed = onClose(handle);
      // ChildProcess.kill() throws ERR_UNKNOWN_SIGNAL on a typo'd name; the
      // handle must not turn that into a silent whole-tree force-kill.
      expect(() => handle.kill('SIGKLL')).toThrow(/Unknown signal/);
      expect(killProcessTree).not.toHaveBeenCalled();
      await terminate();
      await closed;
    } finally {
      restorePlatform();
    }
  });

  describe('reapDetached', () => {
    it('is a no-op when the job already recorded an exit', async () => {
      const controlDir = await tmpControlDir();
      const handle = await spawnDetached('sh', ['-c', 'exit 0'], { controlDir, pollMs: 25 });
      await onClose(handle);
      const res = await reapDetached(controlDir, { graceMs: 200, pollMs: 25 });
      expect(res.reaped).toBe(false);
    });

    it('is a no-op when no pid was ever recorded', async () => {
      const controlDir = await tmpControlDir();
      const res = await reapDetached(controlDir, { graceMs: 200, pollMs: 25 });
      expect(res.reaped).toBe(false);
    });

    // NOTE on why this is a source guard and not a behavioral one. The property
    // is "elapsed wall-clock bounds the loop", and it only diverges from the old
    // tick count when a pass costs MORE than pollMs in real time — i.e. on a
    // loaded machine. Fake timers cannot express that: advancing N ms of fake
    // time yields both N ms elapsed AND N/pollMs iterations, so the two
    // implementations agree by construction (a first draft of this test passed
    // against the tick-counting loop, which is how that was found). A real-time
    // test cannot be cheap either — the hard cap's floor is graceMs + 5000, so
    // any run to the cap costs 5s of wall-clock. So this pins the shape, in the
    // spirit of lib/importScoping.test.js, rather than adding a 5s sleep.
    it('bounds both poll loops on WALL-CLOCK deadlines, not accumulated poll ticks', async () => {
      const implementations = await Promise.all(['detachedSpawn.js', 'detachedLauncher.js'].map(
        (name) => readFile(new URL(name, import.meta.url), 'utf8'),
      ));
      // Scan CODE only. The comments above both loops name the shape they
      // replaced — `waited += pollMs` — so a scan of the raw file matches the
      // very prose explaining the fix and fails on a correct tree.
      const source = implementations.join('\n')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
      // Positive control: the loops this guards still exist to be guarded.
      expect(source).toContain('export async function reapDetached');
      expect(source).toContain('const awaitPid = async () =>');
      expect(source.match(/await sleep\(pollMs\)/g).length).toBeGreaterThanOrEqual(2);

      // The regression shape: a counter advanced by the NOMINAL cadence, then
      // compared against a duration. Under load each pass costs more than
      // pollMs, so the real cap stretches by the oversubscription factor.
      expect(
        /waited\s*\+=\s*pollMs/.test(source),
        'A detached process loop is accumulating poll ticks again (`waited += pollMs`). That '
          + 'measures the loop\'s own cadence, not elapsed time, so REAP_GRACE_MS and '
          + 'pidTimeoutMs both stretch on a loaded machine — and the hard cap stops '
          + 'bounding boot, which is the only reason it exists (#7951). Compare '
          + 'Date.now() against a deadline instead.',
      ).toBe(false);

      // And the shape that replaced it, so deleting the loops does not pass.
      expect(source).toContain('Date.now() < hardDeadline');
      expect(source).toContain('Date.now() < pidDeadline');
    });

  });

  describe('reapAndCleanDetachedDirs', () => {
    it('returns zero for a missing or empty parent', async () => {
      const parent = await tmpControlDir();
      const res = await reapAndCleanDetachedDirs(join(parent, 'does-not-exist'));
      expect(res).toEqual({ reaped: 0, scanned: 0 });
    });
  });
});

describe('reattachDetached eligibility', () => {
  it('returns null when no pid was ever recorded', async () => {
    const controlDir = await tmpControlDir();
    expect(await reattachDetached(controlDir)).toBeNull();
  });

  it('returns null for a dead pid with no exit sentinel (killed mid-run)', async () => {
    const controlDir = await tmpControlDir();
    // A reparented-then-tree-killed orphan: pid recorded, never alive again,
    // and the supervisor never got to write `exit`. PID 2^31-1 is never live.
    await writeFile(join(controlDir, 'pid'), '2147483647');
    expect(await reattachDetached(controlDir)).toBeNull();
  });
});

describe('isDetachedRunning', () => {
  it.each(['<defunct>', 'bash <defunct>', '[bash] <defunct>', 'bash <exiting>'])(
    'keeps a zombie PID blocked until its supervisor writes the exit sentinel: %s',
    (command) => {
      expect(__detachedSpawnTesting.processCommandMatches(command, {
        executable: 'bash',
        args: ['/example/update.sh']
      })).toBe(true);
    }
  );

  it('is false once the job recorded its exit', async () => {
    const controlDir = await tmpControlDir();
    const handle = await spawnDetached('sh', ['-c', 'exit 0'], { controlDir, pollMs: 25 });
    await onClose(handle);
    expect(await isDetachedRunning(controlDir)).toBe(false);
  });

  it('is false when no pid was ever recorded', async () => {
    const controlDir = await tmpControlDir();
    expect(await isDetachedRunning(controlDir)).toBe(false);
  });

  it('is false for a dead pid with no exit sentinel', async () => {
    const controlDir = await tmpControlDir();
    await writeFile(join(controlDir, 'pid'), '2147483647');
    expect(await isDetachedRunning(controlDir)).toBe(false);
  });

  // Callers treat `false` as permission to act (spawn a second update, purge the
  // job's directory), so an unreadable control file must surface rather than
  // masquerade as "never launched" (#3342).
  it('rejects when a control file exists but cannot be read', async () => {
    const controlDir = await tmpControlDir();
    // A directory where the file belongs reads back EISDIR, not ENOENT — and
    // unlike chmod it behaves the same when the suite runs as root.
    await mkdir(join(controlDir, 'pid'), { recursive: true });
    await expect(isDetachedRunning(controlDir)).rejects.toThrow();
  });
});
