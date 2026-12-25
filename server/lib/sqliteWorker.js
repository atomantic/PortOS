/**
 * Shared lazy-started worker thread for synchronous `node:sqlite` reads.
 *
 * Mirrors the `ref()` / `unref()` request-response lifecycle in
 * `server/services/brain/conversationText.js` so SQLite scans and binary blob
 * decoding (iMessage, macOS Contacts, Antigravity usage) stay off the main
 * Node.js event loop while never keeping the process alive when idle.
 */
import { Worker } from 'node:worker_threads';
import { registerShutdownHook } from './lifecycle/shutdownHooks.js';

let active = null;

function restoreError(error) {
  const err = new Error(error?.message || 'SQLite worker operation failed');
  if (error?.code !== undefined) err.code = error.code;
  if (error?.errcode !== undefined) err.errcode = error.errcode;
  if (error?.errstr !== undefined) err.errstr = error.errstr;
  return err;
}

function getSqliteWorker() {
  if (active) return active;
  const worker = new Worker(new URL('./sqliteWorkerThread.js', import.meta.url));
  const waiting = new Map();
  let lastId = 0;

  const stop = (err) => {
    if (active?.worker === worker) active = null;
    if (!waiting.size) return;
    const pending = [...waiting.values()];
    waiting.clear();
    for (const { reject } of pending) reject(err);
  };

  worker.on('message', ({ id, error, result, chunk, chunkKey }) => {
    const call = waiting.get(id);
    if (!call) return;
    if (chunk !== undefined) {
      if (!call.chunks) call.chunks = [];
      for (let i = 0; i < chunk.length; i += 1) call.chunks.push(chunk[i]);
      return;
    }
    waiting.delete(id);
    if (!waiting.size) worker.unref();
    if (error) {
      call.reject(restoreError(error));
      return;
    }
    if (call.chunks) {
      if (chunkKey) call.resolve({ ...result, [chunkKey]: call.chunks });
      else call.resolve(call.chunks);
    } else {
      call.resolve(result);
    }
  });
  worker.on('error', stop);
  worker.on('exit', (code) => stop(new Error(`SQLite scan worker stopped (exit code ${code})`)));

  const run = (op, payload = {}) => new Promise((resolve, reject) => {
    const id = ++lastId;
    waiting.set(id, { resolve, reject });
    worker.ref();
    try {
      worker.postMessage({ id, op, payload });
    } catch (err) {
      waiting.delete(id);
      if (!waiting.size) worker.unref();
      reject(err);
    }
  });

  active = { worker, run, stop };
  return active;
}

/** Run a named read operation on the shared SQLite worker thread. */
export function runSqliteWorker(op, payload = {}) {
  return getSqliteWorker().run(op, payload);
}

/** Terminate the shared SQLite worker cleanly (called on server shutdown and in tests). */
export async function stopSqliteWorker() {
  const current = active;
  if (!current) return;
  active = null;
  current.stop(new Error('SQLite scan worker stopped for shutdown'));
  await current.worker.terminate();
}

/** Test-only inspector returning the active Worker instance, or `null` when stopped. */
export function getActiveSqliteWorkerForTests() {
  return active?.worker ?? null;
}

registerShutdownHook('sqliteWorker:stop', stopSqliteWorker);
