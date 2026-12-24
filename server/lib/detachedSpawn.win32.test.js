import { describe, it, expect, afterEach, vi } from 'vitest';
import { readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { execFile, spawn } from './childProcess.js';
import { promisify } from 'node:util';
import * as childProcess from './childProcess.js';
import { pathToFileURL } from 'node:url';
import { quoteForShell } from './shellCd.js';
import { killProcessTree } from './bufferedSpawn.js';
import { spawnDetached, isDetachedRunning, __detachedSpawnTesting } from './detachedSpawn.js';
import { isProcessAlive } from '../test/processAlive.js';
import { createDetachedControlDirs, onClose, waitUntil } from '../test/detachedSpawnFixtures.js';

// Lifecycle-specific suite; durable admission has its own subprocess contract.
vi.mock('./databaseWriterRegistry.js', () => ({ reserveDatabaseWriter: () => ({
  assertLaunchAllowed() {}, launched() {}, completed() {},
}) }));

vi.mock('./bufferedSpawn.js', async (importOriginal) => ({
  ...(await importOriginal()),
  killProcessTree: vi.fn(),
}));

const { cleanupControlDirs, tmpControlDir } = createDetachedControlDirs();
afterEach(cleanupControlDirs);

const execFileAsync = promisify(execFile);
const readStdoutLog = controlDir => readFile(join(controlDir, 'stdout.log'), 'utf8').catch(() => '');
const WINDOWS_CANCELLED_LAUNCHER_CLOSE_TIMEOUT_MS = 60_000;
const WINDOWS_CANCELLED_LAUNCHER_TEST_TIMEOUT_MS = WINDOWS_CANCELLED_LAUNCHER_CLOSE_TIMEOUT_MS + 15_000;

describe('spawnDetached', () => {
  it('refuses a real Windows launcher released after the PID deadline', async () => {
    // This fixture owns removal: an unconfirmed native close must retain its
    // cancellation evidence instead of falling through the generic afterEach.
    const controlDir = await tmpControlDir({ cleanup: false });
    const nativeSpawn = childProcess.spawn;
    const releaseFile = join(controlDir, 'release-launcher');
    let launcher;
    let launcherClosed;
    let closed = false;
    const spawnMock = vi.spyOn(childProcess, 'spawn').mockImplementationOnce((bin, args, options) => {
      const delayedArgs = [...args];
      delayedArgs[delayedArgs.length - 1] = `while (!(Test-Path -LiteralPath ${quoteForShell(releaseFile, 'powershell')})) { Start-Sleep -Milliseconds 20 }; ${args.at(-1)}`;
      launcher = nativeSpawn(bin, delayedArgs, options);
      launcherClosed = new Promise((resolve) => launcher.once('close', (code, signal) => {
        closed = true;
        resolve({ code, signal });
      }));
      return launcher;
    });
    const waitForClose = async (timeoutMs) => {
      let watchdog;
      try {
        return await Promise.race([
          launcherClosed,
          new Promise((_, reject) => {
            watchdog = setTimeout(() => reject(new Error('Cancelled Windows launcher close is unconfirmed')), timeoutMs);
          }),
        ]);
      } finally {
        clearTimeout(watchdog);
      }
    };
    let firstFailure;
    try {
      // Hold PowerShell before its first production bootstrap statement until
      // the failed handoff has durably published cancellation.
      const handle = await spawnDetached(process.execPath, ['-e', 'process.stdout.write("unexpected-job");'], {
        controlDir, cleanup: true, pidTimeoutMs: 0,
      });
      const error = await onClose(handle).catch((err) => err);
      expect(handle.pid).toBeNull();
      expect(error.message).toContain('failed to acquire PID');
      expect(error.message).toContain('cleanup=unconfirmed');
      expect(await readFile(join(controlDir, 'launch-cancelled'), 'utf8')).toBe('1');
      await writeFile(releaseFile, '1');
      const result = await waitForClose(WINDOWS_CANCELLED_LAUNCHER_CLOSE_TIMEOUT_MS);
      expect(result.code).toBe(1);
      expect(await __detachedSpawnTesting.readBootstrapDiagnostic(controlDir, 'launcher-bootstrap.log')).toMatch(/^cancelled /);
      // Cancellation before supervisor creation has no supervisor exit sentinel.
      // Native launcher close plus the cancelled stage proves terminal refusal;
      // absent job files alone would not prove that a pending launcher stopped.
      expect(await stat(join(controlDir, 'supervisor-bootstrap.log')).catch(() => null)).toBeNull();
      expect(await stat(join(controlDir, 'exit')).catch(() => null)).toBeNull();
      expect(await stat(join(controlDir, 'pid')).catch(() => null)).toBeNull();
      expect(await readStdoutLog(controlDir)).toBe('');
    } catch (error) {
      firstFailure = error;
    }
    let cleanupFailure;
    try {
      if (launcher && !closed) {
        // ChildProcess.kill holds a native handle, never a recycled PID. Confirm
        // its close before removing the control files, even after a failed test.
        launcher.kill();
        await waitForClose(5000);
      }
      // A failed assertion may mean a supervisor escaped the expected refusal;
      // preserve cancellation and diagnostics even when the launcher is closed.
      if (!firstFailure) await rm(controlDir, { recursive: true, force: true });
    } catch (error) {
      cleanupFailure = error;
    } finally {
      spawnMock.mockRestore();
    }
    if (firstFailure && cleanupFailure) throw new AggregateError([firstFailure, cleanupFailure], 'Windows launcher assertion and cleanup failed');
    if (firstFailure || cleanupFailure) throw firstFailure || cleanupFailure;
  }, WINDOWS_CANCELLED_LAUNCHER_TEST_TIMEOUT_MS);

  it.each([1, 2, 3])('reports a real supervisor bootstrap failure without private paths (launch %i)', async (launch) => {
    const controlDir = await tmpControlDir();
    // A rooted, known-missing executable reaches the native launch refusal
    // without searching the runner's PATH/PATHEXT for a bare command name.
    // Each supervisor still pays cold startup and must report the actual
    // failure within the existing budget; a PID timeout is not accepted.
    const missingExecutable = join(controlDir, 'portos-missing-bootstrap.exe');
    const handle = await spawnDetached(missingExecutable, [], {
      controlDir, pidTimeoutMs: 30000,
    });
    const closed = onClose(handle);
    await expect(closed).rejects.toThrow(/supervisor-stage=failed hresult=-?\d+/);
    await expect(closed).rejects.not.toThrow(controlDir);
    const diagnostic = await __detachedSpawnTesting.readBootstrapDiagnostic(controlDir, 'supervisor-bootstrap.log');
    expect(diagnostic).toMatch(/^failed hresult=-?\d+ elapsed-ms=\d+; timeline=reading-job@\d+ms>starting-job@\d+ms>failed@\d+ms$/);
    process.stdout.write(`🪟 Windows detached expected refusal ${launch}: ${diagnostic}\n`);
  }, 45_000);

  // The whole POINT of the Windows launcher: pm2 kills on Windows with
  // `taskkill /pid <app> /T /F`, which walks the parent tree, so a job spawned
  // as a plain child of portos-server dies at update.sh's own `pm2-stop` step
  // and leaves the install headless (#5976, and #6169 on Windows). Nothing in
  // the streaming tests above would fail if someone "simplified" the launcher
  // by dropping the launcher hop and starting the supervisor directly, so this
  // asserts the survival itself: tree-kill the spawning process, and the job
  // must still be running and still writing.
  it('survives a tree-kill of the process that spawned it', async () => {
    const controlDir = await tmpControlDir();
    const marker = join(controlDir, 'go');
    const heartbeat = join(controlDir, 'heartbeat');
    // A stand-in for portos-server: it spawns the job and then just stays alive.
    const spawnerPath = join(controlDir, 'spawner.mjs');
    await writeFile(join(controlDir, '.portos-disposable-root'), '');
    await writeFile(spawnerPath, [
      `import { spawnDetached } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, 'detachedSpawn.js')).href)};`,
      'await spawnDetached(process.execPath, [',
      "  '-e',",
      "  'const {existsSync,appendFileSync}=require(\"fs\");const t=setInterval(()=>{appendFileSync(process.argv[2],\"x\");if(existsSync(process.argv[1])){clearInterval(t);process.exit(0);}},20);',",
      `  ${JSON.stringify(marker)},`,
      `  ${JSON.stringify(heartbeat)},`,
      `], { controlDir: ${JSON.stringify(controlDir)} });`,
      'setInterval(() => {}, 1000);',
    ].join('\n'));

    // This is a standalone server surrogate, not a Vitest worker. Its real
    // registry writes into the disposable install root above; inheriting
    // VITEST would correctly trigger the test runner's real-data write guard.
    const spawnerEnv = { ...process.env, PORTOS_DATA_ROOT: controlDir };
    delete spawnerEnv.VITEST;
    const spawner = spawn(process.execPath, [spawnerPath], {
      stdio: 'ignore', env: spawnerEnv,
    });
    const pidFile = join(controlDir, 'pid');
    const readPid = async () => Number.parseInt(await readFile(pidFile, 'utf8').catch(() => ''), 10);
    expect(await waitUntil(async () => Number.isFinite(await readPid()))).toBe(true);
    const jobPid = await readPid();

    // Tree-kill the spawner exactly as pm2 would. `taskkill /T` walks the
    // parent tree, so this is the real test: the job is only spared because the
    // launcher that started its supervisor has already exited.
    await execFileAsync('taskkill', ['/pid', String(spawner.pid), '/T', '/F']).catch(() => {});
    expect(await waitUntil(() => spawner.exitCode !== null || spawner.killed)).toBe(true);

    // Still alive, and still doing work — a job that survived the kill but was
    // wedged would satisfy a liveness check alone.
    const beats = async () => (await readFile(heartbeat, 'utf8').catch(() => '')).length;
    const before = await beats();
    expect(isProcessAlive(jobPid)).toBe(true);
    expect(await waitUntil(async () => (await beats()) > before)).toBe(true);

    await writeFile(marker, '1');
    expect(await waitUntil(async () => (await readFile(join(controlDir, 'exit'), 'utf8').catch(() => '')).length > 0)).toBe(true);
  });

  // PowerShell's ExitCode is a SIGNED int, so an NTSTATUS crash status reads
  // back negative — while Node's own ChildProcess, and the POSIX arm's raw wait
  // status, report it unsigned. Without the mask the two platforms disagree
  // about the same crash, and a caller classifying one by its code silently
  // stops recognizing it on Windows.
  it('reports a crash status unsigned, as Node does', async () => {
    const controlDir = await tmpControlDir();
    const handle = await spawnDetached(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-Command', '[Environment]::Exit(-1073741819)'],
      { controlDir }
    );
    const { code, signal } = await onClose(handle);
    expect(code).toBe(3221225477); // 0xC0000005, not -1073741819
    expect(signal).toBeNull();
  });

  it('identifies a live job by its executable', async () => {
    const controlDir = await tmpControlDir();
    const marker = join(controlDir, 'go');
    const handle = await spawnDetached(
      process.execPath,
      ['-e', 'const {existsSync}=require("fs");const t=setInterval(()=>{if(existsSync(process.argv[1])){clearInterval(t);process.exit(0);}},5);', marker],
      { controlDir }
    );
    const closed = onClose(handle);
    expect(await isDetachedRunning(controlDir, { executable: process.execPath })).toBe(true);
    // A PID some unrelated process inherited must not keep the control dir
    // blocked — that would wedge every later update at "already running".
    expect(await isDetachedRunning(controlDir, { executable: 'notepad' })).toBe(false);
    await writeFile(marker, '1');
    await closed;
  });

  // The convergence itself (#6170): on a real Windows host, a cancel must take
  // the job's OWN descendants with it — the ffmpeg mux a video runtime shells
  // out to, the pip a trainer launches. `process.kill(pid)` there terminates the
  // job leaf and orphans them still holding the output file and GPU memory,
  // which is exactly why the supervisor path used to be opt-in. Needs the REAL
  // killProcessTree, so restore it for this one call.
  //
  // The runner is POWERSHELL, not node: libuv assigns a Node-spawned child to a
  // job object that closes (and kills the child) when its Node parent dies, so a
  // node-parent fixture passes even against a leaf-only kill and asserts
  // nothing. A real trainer/render runner — python, a shell — has no such tie,
  // and its ffmpeg keeps running. That is the orphan under test.
  it('cancels a Windows job together with the grandchild it spawned', async () => {
    const { killProcessTree: realKillProcessTree } = await vi.importActual('./bufferedSpawn.js');
    killProcessTree.mockImplementationOnce(realKillProcessTree);

    const controlDir = await tmpControlDir();
    const grandchildPidFile = join(controlDir, 'grandchild-pid');
    const heartbeat = join(controlDir, 'heartbeat');
    const grandchildPath = join(controlDir, 'grandchild.cjs');
    const runnerPath = join(controlDir, 'runner.ps1');
    // A heartbeat file rather than a pid probe: on Windows a terminated process
    // stays openable while any handle to it is alive, so `kill(pid, 0)` can
    // still answer for a process that is gone. Output that STOPS is unambiguous.
    await writeFile(grandchildPath, [
      "const { appendFileSync } = require('fs');",
      "setInterval(() => appendFileSync(process.env.PORTOS_TEST_HEARTBEAT, 'x'), 20);",
    ].join('\n'));
    // The paths reach the grandchild through the environment, not argv: Windows
    // PowerShell 5.1's `Start-Process -ArgumentList` joins its array on spaces
    // without quoting, so a temp path under a user name containing a space
    // would silently split.
    await writeFile(runnerPath, [
      'param([string]$NodeExe, [string]$ScriptPath, [string]$PidFile, [string]$Heartbeat)',
      '$env:PORTOS_TEST_HEARTBEAT = $Heartbeat',
      '$g = Start-Process -FilePath $NodeExe -ArgumentList @((\'"\' + $ScriptPath + \'"\')) -PassThru -NoNewWindow',
      'Set-Content -LiteralPath $PidFile -Value $g.Id',
      'while ($true) { Start-Sleep -Milliseconds 200 }',
    ].join('\n'));

    const handle = await spawnDetached(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', runnerPath,
        process.execPath, grandchildPath, grandchildPidFile, heartbeat],
      { controlDir, pollMs: 25 }
    );
    const closed = onClose(handle);

    const beats = async () => (await readFile(heartbeat, 'utf8').catch(() => '')).length;
    // Two powershell hops plus a Start-Process, so this is slower than the
    // node-only fixtures above. Heartbeat can land before Set-Content finishes
    // writing grandchild-pid — wait for a parseable pid first (CI flake).
    expect(await waitUntil(async () => {
      const raw = await readFile(grandchildPidFile, 'utf8').catch(() => '');
      return Number.parseInt(raw, 10) > 0;
    }, { timeoutMs: 30000 })).toBe(true);
    expect(await waitUntil(async () => (await beats()) > 0, { timeoutMs: 30000 })).toBe(true);
    const grandchildPid = Number.parseInt(await readFile(grandchildPidFile, 'utf8'), 10);
    expect(grandchildPid).toBeGreaterThan(0);

    try {
      expect(handle.kill('SIGKILL')).toBe(true);
      await closed;
      // Stopped writing — a leaf-only kill leaves it beating forever.
      const settled = await waitUntil(async () => {
        const before = await beats();
        await new Promise((r) => setTimeout(r, 150));
        return (await beats()) === before;
      }, { timeoutMs: 10000 });
      expect(settled).toBe(true);
    } finally {
      // Never leave a real orphan behind when the assertion above is what failed.
      try { process.kill(grandchildPid, 'SIGKILL'); } catch { /* already gone */ }
    }
  });
});
