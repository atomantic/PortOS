/**
 * The warm Laya-MLX worker: one long-lived Python process that keeps the model
 * loaded and answers one JSON request line with one JSON reply line.
 *
 * The lifecycle is `lib/jsonLineWorker.js`: stdin and stdout only, no port, and
 * a premise never reaches argv, a file, a log line or an error.
 *
 * Nothing here runs at boot. The process starts for the first request, serves
 * one request at a time from a FIFO queue, and is stopped by the idle timer, an
 * explicit unload, a request timeout or server shutdown. A request that needs a
 * worker after any of those starts a fresh one.
 */

import { createJsonLineWorker } from '../lib/jsonLineWorker.js';
import { registerShutdownHook } from '../lib/lifecycle/shutdownHooks.js';
import {
  LAYA_IDLE_UNLOAD_MS, LAYA_MAX_QUEUED_REQUESTS, LAYA_MAX_REPLY_CHARS, LAYA_REQUEST_TIMEOUT_MS, LAYA_START_TIMEOUT_MS,
} from '../lib/layaMlx.js';
import { notifyLayaStatus } from './layaMlxEvents.js';

const worker = createJsonLineWorker({
  label: 'Laya-MLX worker',
  codePrefix: 'laya',
  idleUnloadMs: LAYA_IDLE_UNLOAD_MS,
  startTimeoutMs: LAYA_START_TIMEOUT_MS,
  requestTimeoutMs: LAYA_REQUEST_TIMEOUT_MS,
  maxReplyChars: LAYA_MAX_REPLY_CHARS,
  maxQueuedRequests: LAYA_MAX_QUEUED_REQUESTS,
  onResidencyChange: notifyLayaStatus,
});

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
export const requestLayaWorker = worker.request;

/**
 * Stop the worker and free the model. Safe to call when nothing is running.
 *
 * The request in flight fails with a code. Requests still queued are not
 * dropped: the next one starts a fresh worker, unless the host is shutting down.
 */
export const stopLayaWorker = worker.stop;

export const isLayaWorkerResident = worker.isResident;
export const isLayaWorkerBusy = worker.isBusy;
export const drainLayaWorkerStops = worker.drainStops;

registerShutdownHook('layaWorker:stop', stopLayaWorker);
registerShutdownHook('layaWorker:drain', drainLayaWorkerStops);
