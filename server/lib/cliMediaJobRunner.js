/**
 * `createCliMediaJobRunner()` owns a CLI media adapter's job registry, child spawn, output tails, timeout, exit classification, cancel and tree kill.
 *
 * Shared by the CLI image adapters (through `services/imageGen/cliJobRunner.js`)
 * and the Grok video lane (`services/videoGen/grok.js`), so a cancellation or
 * settlement fix lands once instead of in parallel copies (#21622). Adapters
 * keep what is their own: job registration, output discovery and publication.
 *
 * Cancel contract: a job still preparing answers `'pending'` and is refused at
 * `preparations.take()`; a launched job is flagged `canceled` and its child
 * terminated (SIGTERM, SIGKILL after 5 s on POSIX; a tree kill on Windows,
 * where a `.cmd` wrapper can own the real provider process). An adapter that
 * calls `release(jobId, proc)` (or launches with `releaseOnExit`) stops further
 * cancels from reaching that job: from then on the exited child's output is committed.
 */

import { withoutServerSecretsEnv } from './serverSecretEnv.js';
import { open, stat } from 'node:fs/promises';
import { isAbsolute, resolve, sep } from 'node:path';
import { killProcessTree, prepareCliSpawn } from './bufferedSpawn.js';
import { spawn } from './childProcess.js';
import { rmGuarded, sleep } from './fileUtils.js';
import { killWithEscalation } from './killWithEscalation.js';
import { maintenance } from './maintenanceAdmission.js';
import { createCancelRegistry, createMediaJobPreparation } from './mediaJobPreparation.js';
import { withSpawnCwdEnv } from './spawnCwd.js';
import { attachSseClient, createJobFailureFinalizer } from './sseUtils.js';

const STDOUT_TAIL_BYTES = 8 * 1024;
const STDERR_TAIL_BYTES = 32 * 1024;

export const cliProcessExited = (proc) => typeof proc.exitCode === 'number' || typeof proc.signalCode === 'string';

/**
 * Poll a directed output path until a nonempty file's leading bytes satisfy
 * `identify`, or `timeoutMs` elapses. A file can appear before its signature is
 * fully written, so a mismatch keeps polling. `invalid` reports that a nonempty
 * file appeared but never matched; `detected` is what `identify` returned.
 */
export async function harvestStagedFile(stagingPath, timeoutMs, identify) {
  const deadline = Date.now() + timeoutMs;
  let sawInvalid = false;
  while (Date.now() < deadline) {
    const fileStat = await stat(stagingPath).catch(() => null);
    if (fileStat?.size > 0) {
      const head = Buffer.alloc(16);
      const handle = await open(stagingPath, 'r').catch(() => null);
      if (handle) {
        const { bytesRead } = await handle.read(head, 0, 16, 0).catch(() => ({ bytesRead: 0 }));
        await handle.close().catch(() => {});
        const detected = identify(head.subarray(0, bytesRead));
        if (detected) return { found: true, invalid: false, detected };
        sawInvalid = true;
      }
    }
    const remainingMs = Math.max(1, deadline - Date.now());
    await sleep(Math.min(250, remainingMs));
  }
  return { found: false, invalid: sawInvalid };
}

/** The failure reason for a settled launch (`launch().exited`), or null when the child exited 0. */
export function cliExitFailure({ code, signal, setupError, processError, spawnError, stderrTail }, { bin, provider }) {
  if (spawnError) return `Failed to spawn ${bin}: ${spawnError.message}`;
  if (setupError) return `${provider} launch setup failed: ${setupError?.message || setupError}`;
  if (code === 0 && !processError) return null;
  const reason = processError?.message || (signal ? `Killed by signal ${signal}` : `Exit code ${code}`);
  const tail = stderrTail.trim().split('\n').slice(-6).join('\n');
  return `${provider} generation failed: ${reason}\n${tail}`;
}

export function createCliMediaJobRunner({
  name, label, events, timeoutMs, failedPayload, processLabel = name, logName = name,
}) {
  const jobs = new Map();
  const activeProcs = new Map();
  const activeJobs = new Map();
  const preparations = createMediaJobPreparation();

  const terminate = (jobId, proc) => {
    if (cliProcessExited(proc)) return;
    if (process.platform === 'win32') return killProcessTree(proc);
    killWithEscalation(proc, {
      label: `${processLabel} child`, delayMs: 5000,
      stillRunning: () => activeProcs.get(jobId) === proc,
    });
  };

  const { cancel, cancelAll } = createCancelRegistry({
    name, preparations, activeRequests: activeProcs,
    stop: (proc, jobId) => {
      const job = jobs.get(jobId);
      if (job) job.canceled = true;
      terminate(jobId, proc);
    },
  });

  const finalizeJobFailure = createJobFailureFinalizer({
    emitCanceledFrame: true, jobs, activeJobs, activeSlots: activeProcs, label, events,
    ...(failedPayload ? { failedPayload: (jobId, reason, proc) => failedPayload(jobId, reason, proc, jobs.get(jobId)) } : {}),
  });

  const release = (jobId, proc) => {
    if (activeProcs.get(jobId) === proc) activeProcs.delete(jobId);
  };

  // Scratch settlement stays owned by the current maintenance operation so the
  // queue cannot release admission while the directory is still being removed.
  const removeScratchDirectory = async (scratchDir, extraCleanup) => {
    try {
      await maintenance.continueSettlement(async () => {
        try {
          await extraCleanup?.();
        } finally {
          await rmGuarded(scratchDir, { recursive: true, force: true });
        }
      });
    } catch (err) {
      maintenance.markCurrentUnsettled();
      console.error(`❌ CLI media job: ${logName} scratch cleanup failed: ${err.message}`);
    }
  };

  /**
   * Spawn `bin args` in `cwd` for `job`. `exited` resolves once with
   * `{ spawnError }` for a child that never started, or with
   * `{ code, signal, setupError, processError, stdoutTail, stderrTail }` on close.
   * `releaseOnExit` releases the cancel handle synchronously in the close
   * handler, so no cancel can land between exit and the adapter's settlement.
   */
  function launch(job, { bin, args, cwd, env, stdin, onStdout, onStderr, releaseOnExit = false }) {
    const jobId = job.id;
    // Resolve path-shaped overrides against the server cwd before switching
    // to `cwd`. Bare executable names still use PATH.
    const resolvedBin = !isAbsolute(bin) && (bin.includes('/') || bin.includes(sep)) ? resolve(bin) : bin;
    const prepared = prepareCliSpawn(resolvedBin, args);
    const proc = spawn(prepared.command, prepared.args, {
      cwd, env: withSpawnCwdEnv(env ?? withoutServerSecretsEnv(), cwd), shell: false,
      stdio: [stdin == null ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
    activeProcs.set(jobId, proc);

    const exited = new Promise((resolveExit) => {
      let stdoutTail = '';
      let stderrTail = '';
      let timer;
      let setupError;
      let processError;
      let spawnFailed = false;
      proc.on('error', (err) => {
        processError = err;
        // An error on a live child can be a failed signal, so keep its cancel
        // handle (and SIGKILL escalation) until close. A failed spawn has no
        // live process to wait for.
        if (!proc.pid) {
          clearTimeout(timer);
          spawnFailed = true;
          resolveExit({ spawnError: err });
        }
      });
      proc.once('close', (code, signal) => {
        clearTimeout(timer);
        // A failed spawn keeps its cancel handle until its failure settles.
        if (releaseOnExit && !spawnFailed) release(jobId, proc);
        resolveExit({ code, signal, setupError, processError, stdoutTail, stderrTail });
      });

      // Error and close already own settlement if any part of setup throws.
      try {
        timer = setTimeout(() => {
          if (activeProcs.get(jobId) !== proc) return;
          console.log(`⏱️ ${processLabel} timed out after ${timeoutMs}ms [${jobId.slice(0, 8)}]`);
          terminate(jobId, proc);
        }, timeoutMs);
        proc.stdout.on('data', (chunk) => {
          stdoutTail = `${stdoutTail}${chunk}`.slice(-STDOUT_TAIL_BYTES);
          onStdout?.(chunk);
        });
        proc.stderr.on('data', (chunk) => {
          const text = chunk.toString();
          onStderr?.(text);
          stderrTail = `${stderrTail}${text}`.slice(-STDERR_TAIL_BYTES);
        });
        if (stdin != null) {
          // The prompt can arrive on stdin. Close owns the real failure if the
          // child exits before reading it.
          proc.stdin.on('error', () => {});
          proc.stdin.write(stdin);
          proc.stdin.end();
        }
      } catch (err) {
        setupError = err;
        clearTimeout(timer);
        terminate(jobId, proc);
      }
    });
    return { proc, exited };
  }

  return {
    jobs, activeJobs, preparations,
    getActiveJob: () => [...activeJobs.values()].at(-1) ?? null,
    getActiveJobs: () => [...activeJobs.values()],
    attachSseClient: (jobId, res) => attachSseClient(jobs, jobId, res),
    cancel, cancelAll, finalizeJobFailure, removeScratchDirectory, launch,
    /** Stop cancels from reaching `jobId` once its exited child's output is being committed. */
    release,
    /** Terminate `jobId`'s running child without marking the job canceled: its exit settles as a failure. */
    stop: terminate,
  };
}
