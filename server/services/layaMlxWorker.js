/**
 * The warm Laya-MLX worker: one long-lived Python process that keeps the model
 * loaded and answers one JSON request line with one JSON reply line.
 *
 * It talks over stdin and stdout only. There is no port, and a premise never
 * reaches argv, a file, a log line or an error: stderr is drained unread and
 * every failure is a code.
 *
 * Nothing here runs at boot. The process starts for the first request, serves
 * one request at a time from a FIFO queue, and is stopped by the idle timer, an
 * explicit unload, a request timeout or server shutdown. A request that needs a
 * worker after any of those starts a fresh one.
 */

import { spawn } from '../lib/childProcess.js';
import { createChildStopTracker } from '../lib/childStopTracker.js';
import { isHostShuttingDown } from '../lib/hostShutdown.js';
import {
  LAYA_IDLE_UNLOAD_MS, LAYA_MAX_QUEUED_REQUESTS, LAYA_MAX_REPLY_CHARS, LAYA_REQUEST_TIMEOUT_MS, LAYA_START_TIMEOUT_MS,
} from '../lib/layaMlx.js';
import { ISOLATED_SIDECARS_REASON, usesInstallSidecars } from '../lib/runtimeEnv.js';
import { notifyLayaStatus } from './layaMlxEvents.js';

const WORKER_LABEL = 'Laya-MLX worker';
const failure = (code, extra = {}) => ({ ok: false, code, ...extra });

// The one live process, from spawn until it exits or is discarded.
let worker = null;
// The request whose turn it is, from the moment it leaves the queue until its
// reply arrives. Exactly one at a time: the worker answers lines in order.
let active = null;
const queue = [];
// A stop invalidates a start that has not spawned yet.
let startGeneration = 0;
let idleTimer = null;
let sequence = 0;
const workerStops = createChildStopTracker();

function clearIdleTimer() {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = null;
}

function armIdleReaper() {
  clearIdleTimer();
  // Outside the request lifecycle: the callback owns its failures.
  idleTimer = setTimeout(() => {
    try {
      if (stopLayaWorker()) console.log('💤 Laya-MLX worker unloaded after idle timeout');
    } catch (error) {
      console.error(`❌ Laya-MLX idle unload failed: ${error.message}`);
    }
  }, LAYA_IDLE_UNLOAD_MS);
  idleTimer.unref?.();
}

/** Forget this process, reporting the residency change once. */
function release(state) {
  if (worker !== state) return;
  worker = null;
  if (state.ready) notifyLayaStatus();
}

/** Stop this process and forget it. Whoever is waiting on it sees it exit. Never throws: child callbacks call it. */
function discard(state) {
  release(state);
  try {
    workerStops.stop(state.proc, WORKER_LABEL);
  } catch (error) {
    console.error(`❌ ${WORKER_LABEL} stop failed: ${error.message}`);
  }
}

function parseLine(line) {
  try {
    const value = JSON.parse(line);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/** The worker's next output line, its exit, or a timeout: whichever comes first. */
function nextLine(state, timeoutMs) {
  return new Promise((resolve) => {
    if (state.exited) { resolve({ exited: true }); return; }
    const timer = setTimeout(() => { state.waiter = null; resolve({ timedOut: true }); }, timeoutMs);
    timer.unref?.();
    state.waiter = (outcome) => {
      clearTimeout(timer);
      state.waiter = null;
      resolve(outcome);
    };
  });
}

// Child-process callbacks run outside the request lifecycle and must not throw.
function onOutput(state, chunk) {
  state.buffer += chunk;
  let newline = state.buffer.indexOf('\n');
  while (newline !== -1) {
    const line = state.buffer.slice(0, newline);
    state.buffer = state.buffer.slice(newline + 1);
    // A line nobody asked for means requests and replies are out of step.
    if (!state.waiter) { discard(state); return; }
    state.waiter({ line });
    newline = state.buffer.indexOf('\n');
  }
  if (state.buffer.length > LAYA_MAX_REPLY_CHARS) discard(state);
}

function onExit(state, code) {
  if (state.exited) return;
  state.exited = true;
  release(state);
  if (!worker) clearIdleTimer();
  state.waiter?.({ exited: true });
  if (code) console.error(`❌ ${WORKER_LABEL} exited with code ${code}`);
}

async function startWorker(resolveTarget) {
  const generation = startGeneration;
  const target = await resolveTarget();
  if (!target?.ok) return failure(target?.code || 'laya-start-failed');
  if (generation !== startGeneration || isHostShuttingDown()) return failure('laya-start-failed');
  let proc;
  try {
    proc = spawn(target.command, target.args, { ...target.options, stdio: ['pipe', 'pipe', 'pipe'] });
  } catch {
    return failure('laya-start-failed');
  }
  const state = { proc, ready: false, exited: false, buffer: '', waiter: null };
  worker = state;
  proc.on('error', () => onExit(state, null));
  proc.on('close', (code) => onExit(state, code));
  // A write to a worker that just died reports here; its exit settles the request.
  proc.stdin?.on('error', () => {});
  // Drained, never retained: a dependency exception can quote the premise.
  proc.stderr?.resume();
  proc.stdout?.setEncoding('utf8');
  proc.stdout?.on('data', (chunk) => onOutput(state, chunk));
  const first = await nextLine(state, LAYA_START_TIMEOUT_MS);
  if (worker !== state || parseLine(first.line ?? '')?.ready !== true) {
    discard(state);
    return failure('laya-start-failed');
  }
  state.ready = true;
  notifyLayaStatus();
  console.log('🧮 Laya-MLX worker ready');
  return { ok: true, state };
}

async function exchange(entry) {
  const started = worker?.ready ? { ok: true, state: worker } : await startWorker(entry.resolveTarget);
  if (!started.ok) return started;
  // Cancelled while the model loaded: the caller is gone, so send nothing.
  if (entry.settled) return null;
  const { state } = started;
  sequence += 1;
  const id = String(sequence);
  state.proc.stdin?.write(`${JSON.stringify({ id, ...entry.payload })}\n`);
  const outcome = await nextLine(state, entry.timeoutMs);
  if (outcome.timedOut) {
    discard(state);
    return failure('laya-timeout');
  }
  if (outcome.exited) return failure('laya-scoring-failed');
  const reply = parseLine(outcome.line);
  if (reply?.id !== id) {
    discard(state);
    return failure('laya-response-invalid');
  }
  return { ok: true, reply };
}

function settle(entry, result) {
  if (entry.settled) return;
  entry.settled = true;
  entry.signal?.removeEventListener('abort', entry.onAbort);
  entry.resolve(result);
}

function pump() {
  if (active || !queue.length) return;
  clearIdleTimer();
  const entry = queue.shift();
  active = entry;
  exchange(entry)
    .catch(() => failure('laya-scoring-failed'))
    .then((result) => {
      settle(entry, result ?? failure('laya-cancelled'));
      active = null;
      if (queue.length) pump();
      else if (worker) armIdleReaper();
    });
}

/**
 * Send one request to the worker and resolve with `{ ok: true, reply }` or a failure code.
 *
 * `resolveTarget` is consulted only when a process has to be started. It returns
 * `{ ok: true, command, args, options }` or the failure code that says why the
 * runtime cannot run, so readiness is never re-probed for a resident worker.
 *
 * A caller's abort resolves that caller with `laya-cancelled` at once. A request
 * already written to the worker still runs to its reply, which is discarded:
 * killing the process would cost every queued caller a model reload.
 */
export function requestLayaWorker(resolveTarget, payload, { signal, timeoutMs = LAYA_REQUEST_TIMEOUT_MS } = {}) {
  if (!usesInstallSidecars()) return Promise.resolve(failure('laya-unavailable', { reason: ISOLATED_SIDECARS_REASON }));
  if (isHostShuttingDown()) return Promise.resolve(failure('laya-start-failed'));
  if (signal?.aborted) return Promise.resolve(failure('laya-cancelled'));
  if (queue.length >= LAYA_MAX_QUEUED_REQUESTS) return Promise.resolve(failure('laya-queue-full'));
  return new Promise((resolve) => {
    const entry = { resolveTarget, payload, timeoutMs, signal, resolve, settled: false, onAbort: null };
    entry.onAbort = () => {
      const index = queue.indexOf(entry);
      if (index !== -1) queue.splice(index, 1);
      settle(entry, failure('laya-cancelled'));
    };
    signal?.addEventListener('abort', entry.onAbort, { once: true });
    queue.push(entry);
    pump();
  });
}

/**
 * Stop the worker and free the model. Safe to call when nothing is running.
 *
 * The request in flight fails with a code. Requests still queued are not
 * dropped: the next one starts a fresh worker, unless the host is shutting down.
 */
export function stopLayaWorker() {
  if (!usesInstallSidecars()) return false;
  startGeneration += 1;
  clearIdleTimer();
  const running = worker;
  if (!running) return false;
  discard(running);
  return true;
}

export const isLayaWorkerResident = () => worker?.ready === true;
export const isLayaWorkerBusy = () => active !== null || queue.length > 0;
export const drainLayaWorkerStops = workerStops.drain;
