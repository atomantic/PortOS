/**
 * One operator-started runtime install: one status shape, single-flight start, cancel that kills the
 * running step, the host-shutdown stop, and the scrubbed environment its child steps run in.
 *
 * Each installer keeps only its own steps and maps the shared status to the payload its client reads.
 * Host shutdown cancels every running install through `cancelAllRuntimeInstalls`.
 */
import { lstat, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { registerShutdownHook } from './lifecycle/shutdownHooks.js';
import { spawn } from './childProcess.js';
import { ServerError } from './errorHandler.js';
import { isHostShuttingDown } from './hostShutdown.js';
import { artifactDownloadEnv } from './processEnv.js';
import { withSpawnCwdEnv } from './spawnCwd.js';
import { runStreamingCommand } from './streamingSpawn.js';

const SYSTEM_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
const STEP_TIMEOUT_MS = 30 * 60_000;
// Lets Git and uv remove their lock files on SIGTERM before the group is force-stopped.
const STEP_ABORT_GRACE_MS = 1000;

const running = new Set();

/**
 * `status().state` is `idle` until the first start, then `running`, then `succeeded`, `failed` or
 * `cancelled`, which it keeps until the next start.
 *
 * @param {object} options
 * @param {string} options.name - human label for logs
 * @param {(job: {signal: AbortSignal, report: Function, context: *}) => Promise<void>} [options.steps]
 * @param {(status: object) => void} [options.onProgress] - called on every status change
 * @param {string} [options.errorCode] - code on the shutdown refusal
 */
export function createRuntimeInstallJob({ name, steps, onProgress = () => {}, errorCode = 'RUNTIME_INSTALL' }) {
  let active = null;
  let snapshot = { state: 'idle', detail: '', percent: null, error: null, context: null };

  const status = () => ({ ...snapshot, busy: Boolean(active) });
  // A failing hook (a sync throw or a rejected promise) is logged once per run, without its private details.
  const publish = (job, patch) => {
    snapshot = { ...snapshot, ...patch };
    const hookFailure = () => {
      if (job.hookFailed) return;
      job.hookFailed = true;
      console.error(`❌ runtime install: ${name} setup status notification failed.`);
    };
    try {
      Promise.resolve(onProgress(status())).catch(hookFailure);
    } catch {
      hookFailure();
    }
  };

  /** Throws the shutdown refusal; installers call it before any other start check. */
  function assertCanStart() {
    if (isHostShuttingDown()) throw new ServerError('PortOS is shutting down.', { status: 503, code: errorCode });
  }

  /** Returns false, and runs nothing, while an install is already running. */
  function start({ context = null, detail = '', steps: run = steps } = {}) {
    assertCanStart();
    if (active) return false;
    const controller = new AbortController();
    const { signal } = controller;
    const job = { controller, done: null, detached: false, hookFailed: false };
    const report = (next, percent = null) => {
      if (isHostShuttingDown()) controller.abort();
      if (active === job && !signal.aborted) publish(job, { detail: next, percent });
    };
    // Bound before the first status publish, so a hook that cancels receives the real completion.
    job.done = Promise.resolve()
      .then(() => {
        signal.throwIfAborted();
        return run({ signal, report, context });
      })
      .then(() => ({ failed: false }), error => ({ failed: true, error }))
      .then(({ failed, error }) => {
        running.delete(job);
        if (job.detached) return;
        active = null;
        // Decided here, where the job stops being busy: a cancel accepted while busy always settles cancelled.
        const outcome = signal.aborted ? { state: 'cancelled', error: null } : failed ? { state: 'failed', error } : { state: 'succeeded', error: null };
        publish(job, { ...outcome, percent: null });
      });
    active = job;
    running.add(job);
    publish(job, { state: 'running', detail, percent: null, error: null, context });
    return true;
  }

  /** Abort the running install; resolves once its current step has stopped and the status settled. */
  function cancel() {
    const job = active;
    job?.controller.abort();
    return job?.done ?? Promise.resolve();
  }

  const settled = () => active?.done ?? Promise.resolve();

  function resetForTests() {
    if (active) {
      active.detached = true;
      active.controller.abort();
    }
    active = null;
    snapshot = { state: 'idle', detail: '', percent: null, error: null, context: null };
  }

  return { assertCanStart, start, cancel, status, settled, resetForTests };
}

/** Cancel every running runtime install; host shutdown awaits this. */
export function cancelAllRuntimeInstalls() {
  return Promise.all([...running].map((job) => {
    job.controller.abort();
    return job.done;
  }));
}

/**
 * The environment an install step runs in: no server secrets or user PATH, only the system tools, the
 * download proxy and CA settings (`network`), and the step's own cache directories.
 */
export function scrubbedInstallEnv(extra = {}, { network = true } = {}) {
  return { HOME: homedir(), PATH: SYSTEM_PATH, PYTHONNOUSERSITE: '1', ...(network ? artifactDownloadEnv() : {}), ...extra };
}

/** Wait on an install that is not a plain child step (`{ promise, kill }`), killing it on cancel or after `timeoutMs`. */
export async function awaitKillableStep({ promise, kill }, signal, timeoutMs = STEP_TIMEOUT_MS) {
  signal.addEventListener('abort', kill, { once: true });
  if (signal.aborted) kill();
  const timer = setTimeout(kill, timeoutMs);
  try {
    return await promise;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', kill);
  }
}

/** `lstat` that reads a missing path as null. */
export const lstatOptional = path => lstat(path).catch((error) => {
  if (error.code === 'ENOENT') return null;
  throw error;
});

/** Create a private install directory; a symlink or file in its place throws `refuse()`. */
export async function ensureInstallDirectory(path, refuse) {
  await mkdir(path, { recursive: true, mode: 0o700 }).catch((error) => {
    // A file in the path makes mkdir fail before the check below can name the problem.
    throw ['EEXIST', 'ENOTDIR'].includes(error.code) ? refuse() : error;
  });
  if (!(await lstat(path)).isDirectory()) throw refuse();
}

const stepFailure = (message) => new ServerError(message, { status: 502, code: 'RUNTIME_INSTALL_STEP_FAILED' });

/**
 * Run one child step of an install in its own process group. Refuses to start once the job is cancelled;
 * cancel stops the whole group (SIGTERM, then SIGKILL after a short grace). A failed step throws
 * `fail(message, result)`, where `result` carries the exit `code`, `signal` or spawn `errno`.
 */
export async function runInstallStep(command, args, {
  signal, cwd, env = scrubbedInstallEnv(), onLine, timeoutMs = STEP_TIMEOUT_MS, message = 'An install step failed.', fail = stepFailure,
}) {
  signal.throwIfAborted();
  const result = await runStreamingCommand(command, args, onLine, {
    cwd, signal, timeoutMs, processGroup: true, waitForCloseOnTimeout: true, abortGraceMs: STEP_ABORT_GRACE_MS,
    spawnImpl: (file, argv, options) => spawn(file, argv, { ...options, env: withSpawnCwdEnv(env, cwd) }),
  });
  signal.throwIfAborted();
  if (!result.success) throw fail(message, result);
}

registerShutdownHook('runtimeInstall:cancel', cancelAllRuntimeInstalls);
