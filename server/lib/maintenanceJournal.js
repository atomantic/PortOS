/**
 *  Dependency-free transaction shared with the updater while npm replaces dependencies.
 *
 * Dependency-free shared journal transactions for server admission and offline update bootstrap.
 *
 * Storage: `file-primary` — machine-local, never federated or restored. `data/workflow-maintenance/state.json`
 * must fence the API and CoS runner before PostgreSQL is usable; snapshots copy the subtree as evidence only.
 * Operator recovery: docs/STORAGE.md#workflow-maintenance-journal.
 */
import * as fs from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { PATHS } from './paths.js';
import { assertNotRealDataWrite } from './testDataIsolation.js';

export const maintenanceError = (code = 'MAINTENANCE_HELD', message = 'Maintenance is holding new work. Existing work can finish.') =>
  Object.assign(new Error(message), { status: code === 'MAINTENANCE_STALE' ? 409 : 503, code });
const error = maintenanceError;
const empty = () => ({ version: 1, revision: 0, hold: null, operations: [] });
const record = value => value && typeof value === 'object' && !Array.isArray(value);
const integer = value => Number.isSafeInteger(value) && value > 0;
const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
const date = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
const text = (value, min, max) => typeof value === 'string' && value.length >= min && value.length <= max;
const keys = (value, allowed) => record(value) && Object.keys(value).every(key => allowed.includes(key));

// Bootstrap owns only rows and the ordinary hold. Foreign exclusive records
// remain opaque and preserved; their presence prevents local acquisition.
// Server callers additionally supply the full peer/exclusive Zod validator.
const parseJournal = state => {
  const valid = keys(state, ['version', 'revision', 'hold', 'operations', 'exclusive', 'exclusiveReceipt'])
    && state.version === 1 && Number.isSafeInteger(state.revision) && state.revision >= 0
    && (state.hold === null || (keys(state.hold, ['id', 'revision', 'reason', 'owner', 'requestedAt'])
      && uuid(state.hold.id) && integer(state.hold.revision) && text(state.hold.reason, 1, 500)
      && text(state.hold.owner, 1, 128) && date(state.hold.requestedAt)))
    && Array.isArray(state.operations) && state.operations.every(op =>
      keys(op, ['id', 'kind', 'resource', 'pid', 'startedAt', 'unsettled', 'uncertaintyStamp'])
      && uuid(op.id) && text(op.kind, 1, Infinity) && text(op.resource, 0, 256)
      && integer(op.pid) && date(op.startedAt) && (op.unsettled === undefined || typeof op.unsettled === 'boolean')
      && (op.uncertaintyStamp === undefined || uuid(op.uncertaintyStamp)))
    && (state.exclusive == null || (record(state.exclusive) && state.hold
      && state.exclusive.holdId === state.hold.id && state.exclusive.holdRevision === state.hold.revision))
    && (state.exclusiveReceipt === undefined || record(state.exclusiveReceipt));
  if (!valid) throw new Error('Invalid maintenance journal');
  return state;
};

export function syncMaintenanceDirectory(path, io = fs) {
  if (process.platform === 'win32') return;
  const fd = io.openSync(path, 'r');
  try { io.fsyncSync(fd); } finally { io.closeSync(fd); }
}

async function syncMaintenanceDirectoryAsync(path, ioPromises = fsPromises) {
  if (process.platform === 'win32') return;
  const handle = await ioPromises.open(path, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}

export function createMaintenanceJournal(dataDir = PATHS.data, { io = fs, ioPromises = io.promises ?? fsPromises, assertWrite = assertNotRealDataWrite,
  makeId = randomUUID, validate = parseJournal, changed = () => {}, lockRetryAttempts = 100, lockRetryDelayMs = 5 } = {}) {
  const directory = join(dataDir, 'workflow-maintenance');
  const file = join(directory, 'state.json');
  const lock = join(directory, 'transaction');
  // A failed publication must not reopen admission in this process, even if
  // an operator removes an interrupted transaction before restarting it.
  let uncertain = false;
  let failureReported = false;
  const reportFailure = err => {
    if (failureReported) return;
    failureReported = true;
    while (err.cause instanceof Error) err = err.cause;
    console.error(`❌ Maintenance transaction failed (${err.code ?? 'UNKNOWN'}): ${String(err.message).replace(/\s+/g, ' ')}`);
  };
  const unavailable = cause => Object.assign(error('MAINTENANCE_UNAVAILABLE', 'Maintenance state needs recovery; new work remains held.'), cause ? { cause } : {});
  const exists = path => {
    try { io.lstatSync(path); return true; } catch (err) { if (err.code === 'ENOENT') return false; throw err; }
  };
  const existsAsync = async path => {
    try { await ioPromises.lstat(path); return true; } catch (err) { if (err.code === 'ENOENT') return false; throw err; }
  };
  const read = () => {
    if (uncertain) throw unavailable();
    try {
      if (!exists(file)) return empty();
      if (!io.lstatSync(file).isFile()) throw unavailable();
      return validate(JSON.parse(io.readFileSync(file, 'utf8')));
    } catch (err) { throw unavailable(err); }
  };
  const readAsync = async () => {
    if (uncertain) throw unavailable();
    try {
      let stats;
      try { stats = await ioPromises.lstat(file); }
      catch (err) { if (err.code === 'ENOENT') return empty(); throw err; }
      if (!stats.isFile()) throw unavailable();
      return validate(JSON.parse(await ioPromises.readFile(file, 'utf8')));
    } catch (err) { throw unavailable(err); }
  };
  // Repeated status()/held() checks (e.g. spawn gates) used to re-parse a
  // journal that carries every settled operation, allocating
  // ~400 KB per call. Writers publish by renaming a new file into place, so any
  // change gives it a new identity; the stat is taken before the read, so a
  // racing publish can only cost a re-parse. Read-only: transactions mutate the
  // state they read and must keep calling read() for a private copy.
  let statusCache = null;
  const readForStatus = () => {
    if (uncertain) throw unavailable();
    let stats;
    try { stats = io.lstatSync(file); }
    catch (err) { if (err.code === 'ENOENT') return empty(); throw unavailable(err); }
    if (!stats.isFile()) throw unavailable();
    const key = `${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`;
    if (statusCache?.key !== key) statusCache = { key, state: read() };
    return statusCache.state;
  };
  const readForStatusAsync = async () => {
    if (uncertain) throw unavailable();
    let stats;
    try { stats = await ioPromises.lstat(file); }
    catch (err) { if (err.code === 'ENOENT') return empty(); throw unavailable(err); }
    if (!stats.isFile()) throw unavailable();
    const key = `${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`;
    if (statusCache?.key !== key) statusCache = { key, state: await readAsync() };
    return statusCache.state;
  };
  // Tracks an in-flight same-process transactionAsync() that currently owns the
  // on-disk `transaction` lock. If a synchronous transaction() is invoked in this
  // process while an async transaction is suspended at an await, Atomics.wait
  // would freeze the event loop and self-deadlock; instead, sync transaction()
  // piggybacks on the already-owned lock and coordinates state publication.
  let activeAsyncTx = null;
  const publishSyncState = state => {
    const pending = join(directory, `pending-${makeId()}.json`);
    const fd = io.openSync(pending, 'wx', 0o600);
    try { io.writeFileSync(fd, JSON.stringify(state) + '\n'); io.fsyncSync(fd); } finally { io.closeSync(fd); }
    io.renameSync(pending, file);
    syncMaintenanceDirectory(directory, io);
  };
  // Synchronous mkdir + read/replace is the shared linearization point. Never
  // steal this lock by age/PID: a crash or failed fsync stays fail-closed.
  const transaction = change => {
    assertWrite(directory, 'workflow maintenance transaction');
    if (uncertain) throw unavailable();
    const piggyback = activeAsyncTx;
    if (!piggyback) {
      try {
        io.mkdirSync(directory, { recursive: true, mode: 0o700 });
        // Writers do no async work while holding this lock. Same-process calls
        // cannot contend; briefly yield the CPU to a competing server/runner.
        // A crashed writer remains closed, rather than stealing its lock.
        const waitBuffer = lockRetryDelayMs > 0 ? new Int32Array(new SharedArrayBuffer(4)) : null;
        for (let attempt = 0; ; attempt++) {
          try { io.mkdirSync(lock, { mode: 0o700 }); break; }
          catch (err) {
            if (err.code !== 'EEXIST' || attempt >= lockRetryAttempts - 1) throw err;
            if (waitBuffer) Atomics.wait(waitBuffer, 0, 0, lockRetryDelayMs);
          }
        }
      } catch (err) { reportFailure(err); throw unavailable(); }
    }
    let published = false;
    let result;
    try {
      const state = piggyback?.state ? structuredClone(piggyback.state) : read();
      result = change(state);
      state.revision++;
      validate(state);
      publishSyncState(state);
      if (piggyback) {
        if (piggyback.stage === 'reading') piggyback.reread = true;
        else if (piggyback.stage === 'writing') { piggyback.state = state; piggyback.superseded = true; }
      }
      published = true;
    } catch (err) {
      // Refused admission/stale requests didn't attempt a publication.
      if (['MAINTENANCE_HELD', 'MAINTENANCE_STALE'].includes(err.code)) published = true;
      else { uncertain = true; reportFailure(err); }
      throw err.code?.startsWith('MAINTENANCE_') ? err : unavailable();
    } finally {
      if (published && !piggyback) {
        try { io.rmdirSync(lock); syncMaintenanceDirectory(directory, io); }
        catch (err) { uncertain = true; reportFailure(err); }
      }
    }
    if (uncertain) throw unavailable();
    changed();
    return result;
  };
  const publishAsyncState = async state => {
    const pending = join(directory, `pending-${makeId()}.json`);
    const handle = await ioPromises.open(pending, 'wx', 0o600);
    try {
      await handle.writeFile(JSON.stringify(state) + '\n');
      await handle.sync();
    } finally { await handle.close(); }
    return pending;
  };
  // In-process FIFO queue prevents local callers from contending on the shared
  // directory lock; cross-process contention yields via async setTimeout backoff.
  let txQueue = Promise.resolve();
  const runTransactionAsync = async change => {
    assertWrite(directory, 'workflow maintenance transaction');
    if (uncertain) throw unavailable();
    try {
      await ioPromises.mkdir(directory, { recursive: true, mode: 0o700 });
      for (let attempt = 0; ; attempt++) {
        if (uncertain) throw unavailable();
        // Acquire the lock directory synchronously so activeAsyncTx is set in the
        // same turn with zero window for a same-process sync transaction() to
        // observe our lock and self-deadlock in Atomics.wait. Contention still
        // yields the event loop via async setTimeout backoff.
        try { io.mkdirSync(lock, { mode: 0o700 }); break; }
        catch (err) {
          if (err.code !== 'EEXIST' || attempt >= lockRetryAttempts - 1) throw err;
          if (lockRetryDelayMs > 0) await delay(lockRetryDelayMs);
        }
      }
    } catch (err) { reportFailure(err); throw unavailable(); }
    const tx = { stage: 'reading', state: null, reread: false, superseded: false };
    activeAsyncTx = tx;
    let published = false;
    let result;
    try {
      let state = await readAsync();
      while (tx.reread) {
        tx.reread = false;
        state = await readAsync();
      }
      if (uncertain) throw unavailable();
      result = change(state);
      state.revision++;
      validate(state);
      tx.state = state;
      tx.stage = 'writing';
      const pending = await publishAsyncState(state);
      if (uncertain) {
        await ioPromises.unlink(pending).catch(() => {});
        throw unavailable();
      }
      if (tx.superseded) {
        // A same-process sync transaction already durably published our state + its own
        // via publishSyncState. Never rename `pending` over state.json; remove `pending`
        // and verify on-disk state.json durably reflects at least the superseded revision
        // before releasing the lock.
        const expectedRevision = tx.state.revision;
        tx.stage = 'post-rename';
        tx.state = null;
        await ioPromises.unlink(pending).catch(() => {});
        const onDisk = await readAsync();
        if (onDisk.revision < expectedRevision) {
          throw unavailable(new Error(`Superseded maintenance journal revision ${expectedRevision} missing on disk (found ${onDisk.revision})`));
        }
      } else {
        // Execute the same-directory metadata rename synchronously in the same JS turn
        // as the tx.superseded check so no same-process sync transaction() can ever
        // interleave with an in-flight rename and have its acknowledged state replaced.
        io.renameSync(pending, file);
        tx.stage = 'post-rename';
        tx.state = null;
        await syncMaintenanceDirectoryAsync(directory, ioPromises);
      }
      published = true;
    } catch (err) {
      if (['MAINTENANCE_HELD', 'MAINTENANCE_STALE'].includes(err.code)) published = true;
      else { uncertain = true; reportFailure(err); }
      throw err.code?.startsWith('MAINTENANCE_') ? err : unavailable();
    } finally {
      if (published && !uncertain) {
        try {
          io.rmdirSync(lock);
          activeAsyncTx = null;
          await syncMaintenanceDirectoryAsync(directory, ioPromises);
        } catch (err) {
          activeAsyncTx = null;
          uncertain = true;
          reportFailure(err);
        }
      } else {
        activeAsyncTx = null;
      }
    }
    if (uncertain) throw unavailable();
    changed();
    return result;
  };
  const transactionAsync = change => {
    const next = txQueue.then(() => runTransactionAsync(change));
    txQueue = next.catch(() => {});
    return next;
  };
  return {
    directory, lock, read, readAsync, readForStatus, readForStatusAsync,
    transaction, transactionAsync, exists, existsAsync, unavailable,
    isUncertain: () => uncertain, markUncertain: () => { uncertain = true; },
  };
}
