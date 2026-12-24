/** Test-owned control directories, process cleanup, and stream helpers for detached launch contracts. */

import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { execFile } from '../lib/childProcess.js';
import { isProcessAlive } from './processAlive.js';

const execFileAsync = promisify(execFile);

export const IS_POSIX = process.platform !== 'win32';

// Collect a stream's 'data' chunks into a single string.
export const collect = (emitter) => {
  let out = '';
  emitter.on('data', (chunk) => { out += chunk.toString(); });
  return () => out;
};

// Resolve when the handle emits 'close' (code, signal) or 'error'.
export const onClose = (handle) => new Promise((resolve, reject) => {
  handle.on('close', (code, signal) => resolve({ code, signal }));
  handle.on('error', reject);
});

// Wait for the OS-level state a test is actually about (the job is running, the
// cleanup rm landed, the log holds a line) instead of sleeping a fixed budget
// and hoping. These are real processes and real files, so there is no clock to
// fake — but a condition wait returns the moment the state arrives, which is
// typically ~1 tick rather than the 50–200ms the fixed sleeps it replaced cost
// unconditionally. Bounded so a genuine regression fails the assertion below
// rather than hanging the suite to the vitest timeout.
const WAIT_POLL_MS = 5;
export const waitUntil = async (predicate, { timeoutMs = 5000 } = {}) => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, WAIT_POLL_MS));
  }
};

// Best-effort: kill whatever detached child a test left running under this
// control dir, and WAIT for it to actually exit, before the control dir gets
// removed. Skipping this races the rm against a still-open stderr.log handle:
// the OS refuses the unlink with EBUSY (Windows) or ENOTEMPTY, and that
// secondary cleanup failure was masking whatever assertion the test actually
// failed on (#8138). Read the pid straight off disk and kill it directly with
// `taskkill`/SIGKILL rather than going through `killProcessTree` — several
// tests mock that import, and a leftover process must still die
// for real in cleanup regardless of what a given test stubbed.
const killLeftoverChild = async (controlDir) => {
  const pidRaw = await readFile(join(controlDir, 'pid'), 'utf8').catch(() => '');
  const pid = Number.parseInt(pidRaw, 10);
  if (!Number.isFinite(pid) || pid <= 0) return;
  // A handful of fixtures write `process.pid` (this very worker) into a
  // synthetic control dir to stand in for "some live process" — killing it
  // would take the test runner down with it, not the job under test.
  if (pid === process.pid) return;
  // The supervisor's `exit` sentinel means the job already finished and this
  // control dir's pid is stale — the OS is free to have handed that number to
  // an unrelated process by the time cleanup runs (this suite spawns/reaps
  // dozens of short-lived children per file). Only signal a pid whose own job
  // is still marked running, exactly like reapDetached's own guard, so a
  // best-effort cleanup can never SIGKILL a process this test never spawned.
  const exitWritten = (await readFile(join(controlDir, 'exit'), 'utf8').catch(() => '')).length > 0;
  if (exitWritten) return;
  if (IS_POSIX) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
  } else {
    // `/T` takes the job's own descendants with it too, so a leftover
    // ffmpeg/python fixture doesn't linger past the test that spawned it.
    await execFileAsync('taskkill', ['/pid', String(pid), '/T', '/F']).catch(() => {});
  }
  await waitUntil(() => !isProcessAlive(pid), { timeoutMs: 5000 });
};

export function createDetachedControlDirs() {
  const dirs = [];
  const tmpControlDir = async ({ cleanup = true } = {}) => {
    const d = await mkdtemp(join(tmpdir(), 'detached-spawn-'));
    if (cleanup) dirs.push(d);
    return d;
  };

  const cleanupControlDirs = async () => {
    const pending = dirs.splice(0);
    await Promise.all(pending.map(async (d) => {
      await killLeftoverChild(d).catch(() => {});
      // Retry on EBUSY/ENOTEMPTY (Windows can hold stderr.log open a beat after
      // the process exits, and the wait above is best-effort) rather than
      // letting cleanup itself throw and mask the real test failure alongside
      // it.
      await rm(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }));
  };
  return { cleanupControlDirs, tmpControlDir };
}
