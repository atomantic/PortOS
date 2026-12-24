/**
 *  Machine-local graceful drain. The same journal fences the server and runner.
 *
 * Durable machine-local workflow drain, cross-process admission permits, continuation ownership and
 * stale-resume fencing.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { sameReservation, releaseObservedOperations, markObservedOperationsUncertain, reconcileReservations } from './maintenance/reservationTransitions.js';
import * as fs from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import { z } from './schema/index.js';
import { dirname } from 'node:path';
import { PATHS } from './paths.js';
import { assertNotRealDataWrite } from './testDataIsolation.js';
import { createMaintenanceJournal, maintenanceError as error, syncMaintenanceDirectory } from './maintenanceJournal.js';
import { createDeferredUpdateAdmission } from './maintenanceDeferredUpdate.js';
import { createHarnessActionAdmission } from './maintenanceHarnessAction.js';
import { createMaintenanceExclusive, maintenanceExclusiveSchema, maintenanceExclusiveReceiptSchema } from './maintenanceExclusive.js';

export { isOperatorDisposableReservation } from './maintenance/reservationTransitions.js';
export { syncMaintenanceDirectory } from './maintenanceJournal.js';

const operationSchema = z.object({
  id: z.string().uuid(), kind: z.string().min(1), resource: z.string().max(256),
  pid: z.number().int().positive(), startedAt: z.string().datetime(), unsettled: z.boolean().optional(),
  uncertaintyStamp: z.string().uuid().optional(),
}).strict();
export const maintenanceJournalSchema = z.object({
  version: z.literal(1), revision: z.number().int().nonnegative(),
  hold: z.object({ id: z.string().uuid(), revision: z.number().int().positive(),
    reason: z.string().min(1).max(500), owner: z.string().min(1).max(128), requestedAt: z.string().datetime(),
  }).strict().nullable(),
  operations: z.array(operationSchema),
  exclusive: maintenanceExclusiveSchema.nullable().optional(),
  exclusiveReceipt: maintenanceExclusiveReceiptSchema.optional(),
}).strict().refine(state => !state.exclusive || (state.hold?.id === state.exclusive.holdId
  && state.hold?.revision === state.exclusive.holdRevision));
export const maintenanceBeginSchema = z.object({ reason: z.string().trim().min(1).max(500) }).strict();
export const maintenanceResumeSchema = z.object({ id: z.string().uuid(), revision: z.number().int().positive() }).strict();
export const isMaintenanceHold = err => ['MAINTENANCE_HELD', 'MAINTENANCE_UNAVAILABLE'].includes(err?.code);
// The same error codes also refuse for other reasons (low disk); only a hold is worth waiting out.
export const refusedByHold = (admission, err) => isMaintenanceHold(err) && admission.held();
const AGENT_DISK_HEADROOM_BYTES = 1024 ** 3;
// Well past a writer's own lock patience (~500 ms of retries), so an older lock
// is a crashed or wedged writer rather than one mid-publication.
const LIVE_TRANSACTION_GRACE_MS = 2000;

const ownerFor = op => ({ pid: op.pid, startedAt: op.startedAt, generation: op.uncertaintyStamp });
const sameOwner = (op, owner) => Boolean(op && owner) && op.pid === owner.pid && op.startedAt === owner.startedAt;
const adopt = op => {
  op.pid = process.pid;
  op.startedAt = new Date(Math.max(Date.now(), Date.parse(op.startedAt) + 1)).toISOString();
  if (op.unsettled && op.uncertaintyStamp) op.uncertaintyStamp = randomUUID();
  return ownerFor(op);
};

// A capability binds one previously observed operation, including every
// uncertainty mark made before reconciliation. A legacy unsettled record
// has no stamp to compare and cannot be completed through this capability.
const recoverySnapshot = op => Object.freeze({ id: op.id, kind: op.kind, resource: op.resource, pid: op.pid, startedAt: op.startedAt,
  unsettled: op.unsettled === true, uncertaintyStamp: op.uncertaintyStamp });

/**
 * Resolves true once `admission` holds no new work, false when `signal` aborts
 * first. The listener is removed either way, so nothing stays behind.
 */
export const maintenanceEnded = (admission, signal) => new Promise((resolve) => {
  if (signal?.aborted) { resolve(false); return; }
  const settle = (ended) => {
    admission.events.off('changed', check);
    signal?.removeEventListener('abort', abort);
    resolve(ended);
  };
  const check = () => { if (!admission.held()) settle(true); };
  const abort = () => settle(false);
  admission.events.on('changed', check);
  signal?.addEventListener('abort', abort, { once: true });
  check();
});

export function createMaintenanceAdmission(dataDir = PATHS.data, { io = fs, ioPromises = io.promises ?? fsPromises, assertWrite = assertNotRealDataWrite,
  makeId = randomUUID, now = Date.now, verifyExclusiveReceipt = () => false, harnessAbsent, harnessOwnerPresent, harnessParentPid,
  lockRetryAttempts, lockRetryDelayMs } = {}) {
  const context = new AsyncLocalStorage();
  const events = new EventEmitter();
  const localOwners = new Map();
  const locallyFinished = new Map();
  const { directory, lock, read, readForStatus, readForStatusAsync, transaction, transactionAsync, exists, existsAsync, unavailable, isUncertain, markUncertain } = createMaintenanceJournal(dataDir, {
    io, ioPromises, assertWrite, makeId, validate: value => maintenanceJournalSchema.parse(value), lockRetryAttempts, lockRetryDelayMs,
    // Listener errors must not turn a committed reservation into failed admission.
    changed: () => queueMicrotask(() => {
      const listeners = events.listeners('changed');
      if (!listeners.length) return;
      void statusAsync().then(current => {
        for (const listener of listeners) {
          try { listener(current); } catch (err) { console.error(`❌ Maintenance notification failed: ${err.message}`); }
        }
      });
    }),
  });
  const project = state => ({
    state: state.hold ? (state.operations.length || state.exclusive ? 'draining' : 'ready') : 'normal',
    revision: state.revision, hold: state.hold && { ...state.hold },
    blockers: [...state.operations.map(({ kind, resource, startedAt, pid, unsettled }) => ({ kind, resource, startedAt, pid, unsettled })),
      ...(state.exclusive ? [{ kind: 'exclusive-maintenance', resource: state.exclusive.operation.operationId,
        startedAt: state.exclusive.claimedAt, unsettled: state.exclusive.phase === 'uncertain' }] : [])],
    deferredUpdate: deferredUpdate.inspect(state),
    scope: 'PortOS agents, mind turns, provider runs, media renders and scheduled shell/script work, through cleanup and saving. Unrelated host applications are outside this scope.',
  });
  const status = () => {
    let cause = 'unreadable-journal';
    let since;
    try {
      if (exists(lock)) {
        cause = 'interrupted-transaction';
        const lockedAt = io.lstatSync(lock).mtime;
        since = lockedAt.toISOString();
        // A young lock is usually the other process (server vs runner) mid-write;
        // calling it interrupted made held() flicker true and silently skipped
        // CoS dequeues. Writers publish by atomic rename, so the committed file
        // is authoritative for a hold-free journal, and admit() still re-reads
        // under the lock. A hold, a failed local write, or an aged lock stays
        // fail-closed.
        if (!isUncertain() && Math.abs(now() - lockedAt.getTime()) < LIVE_TRANSACTION_GRACE_MS) {
          const committed = readForStatus();
          if (!committed.hold) return project(committed);
        }
        throw unavailable();
      }
      if (isUncertain()) { cause = 'process-uncertain'; throw unavailable(); }
      return project(readForStatus());
    } catch {
      return { state: 'unavailable', revision: null, hold: null, blockers: [],
        cause, ...(since ? { since } : {}),
        error: 'Maintenance state needs recovery. New work is held; readiness is unknown.' };
    }
  };
  const statusAsync = async () => {
    let cause = 'unreadable-journal';
    let since;
    try {
      if (await existsAsync(lock)) {
        cause = 'interrupted-transaction';
        const lockedAt = (await ioPromises.lstat(lock)).mtime;
        since = lockedAt.toISOString();
        if (!isUncertain() && Math.abs(now() - lockedAt.getTime()) < LIVE_TRANSACTION_GRACE_MS) {
          const committed = await readForStatusAsync();
          if (!committed.hold) return project(committed);
        }
        throw unavailable();
      }
      if (isUncertain()) { cause = 'process-uncertain'; throw unavailable(); }
      return project(await readForStatusAsync());
    } catch {
      return { state: 'unavailable', revision: null, hold: null, blockers: [],
        cause, ...(since ? { since } : {}),
        error: 'Maintenance state needs recovery. New work is held; readiness is unknown.' };
    }
  };
  const exclusive = createMaintenanceExclusive({ transaction, read, lockExists: () => exists(lock), makeId, error, now,
    verifyReceipt: verifyExclusiveReceipt });
  const deferredUpdate = createDeferredUpdateAdmission({ transaction, read: readForStatus, makeId, error, now, directory, io,
    syncDirectory: syncMaintenanceDirectory, lockExists: () => exists(lock) });
  const harnessActions = createHarnessActionAdmission({ transaction, read: readForStatus, makeId, error, now,
    absent: harnessAbsent, ownerPresent: harnessOwnerPresent, parentPid: harnessParentPid });
  const held = () => status().state !== 'normal';
  const agentDiskPressure = () => {
    // The journal directory may live on a separate mount. Before first use,
    // measure the nearest existing parent where the journal will be created.
    let path = directory;
    for (;;) {
      try {
        const { bavail, bsize } = io.statfsSync(path);
        const free = Number(bavail) * Number(bsize);
        if (!Number.isFinite(free) || free < 0 || Number(bsize) <= 0) return 'unavailable';
        return free < AGENT_DISK_HEADROOM_BYTES ? 'low' : null;
      } catch (err) {
        const parent = dirname(path);
        if (err.code !== 'ENOENT' || parent === path) return 'unavailable';
        path = parent;
      }
    }
  };
  const agentDiskPressureAsync = async () => {
    // The journal directory may live on a separate mount. Before first use,
    // measure the nearest existing parent where the journal will be created.
    let path = directory;
    for (;;) {
      try {
        const { bavail, bsize } = await ioPromises.statfs(path);
        const free = Number(bavail) * Number(bsize);
        if (!Number.isFinite(free) || free < 0 || Number(bsize) <= 0) return 'unavailable';
        return free < AGENT_DISK_HEADROOM_BYTES ? 'low' : null;
      } catch (err) {
        const parent = dirname(path);
        if (err.code !== 'ENOENT' || parent === path) return 'unavailable';
        path = parent;
      }
    }
  };
  const assertOpen = () => {
    const { state } = status();
    if (state !== 'normal') throw error(state === 'unavailable' ? 'MAINTENANCE_UNAVAILABLE' : 'MAINTENANCE_HELD');
  };
  const currentId = () => context.getStore()?.id ?? null;
  const assertDiskHeadroom = pressure => {
    if (pressure) throw error('MAINTENANCE_HELD', pressure === 'low'
      ? 'New agents are paused until the maintenance journal volume has at least 1 GiB free.'
      : 'New agents are paused because maintenance journal free space could not be checked.');
  };
  const prepareAdmit = (kind, resource, { continuation = false, parentId = null, parentKinds = null, reconnect = false, reconnectFinished = false, refuseIf } = {}) => {
    const inheritedId = parentId ?? (continuation ? currentId() : null);
    const inheritedOwner = !parentId && continuation ? context.getStore()?.owner : null;
    const result = { id: makeId(), recovery: undefined, owner: undefined };
    const mutate = state => {
      // An implicit continuation whose ambient parent already settled (a completion
      // hook still running in the finished job's async context) is detached work,
      // like work with no ambient operation: it is admitted fresh and must pass the
      // hold fence below on its own, never by inheriting the dead parent.
      const inherited = inheritedId && state.operations.some(op => op.id === inheritedId && (!op.unsettled || kind === 'settlement')
        && (!parentKinds || parentKinds.includes(op.kind)) && (!inheritedOwner || sameOwner(op, inheritedOwner)));
      if (state.hold && !inherited) throw error();
      // An explicitly supplied expired parent must never become new work.
      if (parentId && !inherited) throw error('MAINTENANCE_HELD', 'The admitted parent operation has already settled.');
      // Reconciliation may submit an idempotent replay, so it still obeys the
      // admission fence above; reuse ownership only after that fence passes.
      const refusal = refuseIf?.(state.operations);
      if (refusal) throw error('MAINTENANCE_HELD', refusal);
      const existing = (reconnect || reconnectFinished) && state.operations.find(op => op.kind === kind && op.resource === resource
        && (!reconnectFinished || isLocallyFinished(op)));
      if (existing) {
        result.id = existing.id; result.owner = adopt(existing); result.recovery = recoverySnapshot(existing); return;
      }
      const operation = { id: result.id, kind, resource, pid: process.pid, startedAt: new Date().toISOString() };
      state.operations.push(operation); result.owner = ownerFor(operation);
    };
    const commit = () => {
      localOwners.set(result.id, result.owner);
      locallyFinished.delete(result.id);
      return permitFor(result.id, result.recovery, result.owner);
    };
    return { mutate, commit };
  };
  const admit = (kind, resource = '', options = {}) => {
    if (kind === 'agent' || kind === 'runner') assertDiskHeadroom(agentDiskPressure());
    const { mutate, commit } = prepareAdmit(kind, resource, options);
    transaction(mutate);
    return commit();
  };
  const admitAsync = async (kind, resource = '', options = {}) => {
    if (kind === 'agent' || kind === 'runner') assertDiskHeadroom(await agentDiskPressureAsync());
    const { mutate, commit } = prepareAdmit(kind, resource, options);
    await transactionAsync(mutate);
    return commit();
  };
  const completeRecovery = expected => {
    if (expected.unsettled && !expected.uncertaintyStamp) return false;
    return transaction(state => {
      const index = state.operations.findIndex(op => op.id === expected.id && op.kind === expected.kind
        && op.resource === expected.resource && op.pid === expected.pid && op.startedAt === expected.startedAt
        && (op.unsettled === true) === expected.unsettled
        && op.uncertaintyStamp === expected.uncertaintyStamp);
      if (index < 0) return false;
      state.operations.splice(index, 1);
      return true;
    });
  };
  const permitFor = (id, recovery, owner) => ({
    id,
    run: fn => context.run({ id, owner }, fn),
    finish: () => finish(id, owner),
    isCurrent: () => localOwners.get(id) === owner && read().operations.some(op => op.id === id && sameOwner(op, owner)),
    markUnsettled: () => {
      if (localOwners.get(id) === owner) markUnsettled(op => op.id === id && sameOwner(op, owner));
    },
    markUnsettledAsync: async () => {
      if (localOwners.get(id) === owner) await markUnsettledAsync(op => op.id === id && sameOwner(op, owner));
    },
    identify: resource => transaction(state => {
      const op = state.operations.find(op => op.id === id);
      if (op && localOwners.get(id) === owner && sameOwner(op, owner)) op.resource = resource;
    }),
    ...(recovery ? { completeRecovery: () => localOwners.get(id) === owner && completeRecovery(recovery) } : {}),
  });
  // Trusted recovery only: this records observed existing work, never starts it.
  const recoverOwned = (kind, resource, { observeIfOwned = false } = {}) => {
    let recovery;
    let owner;
    const id = transaction(state => {
      const existing = state.operations.find(op => op.kind === kind && op.resource === resource);
      if (existing) {
        const current = localOwners.get(existing.id);
        owner = observeIfOwned && current && !locallyFinished.has(existing.id) && sameOwner(existing, current) ? current : adopt(existing);
        recovery = recoverySnapshot(existing); return existing.id;
      }
      const id = makeId();
      exclusive.observeExistingWork(state);
      harnessActions.observeExistingWork(state);
      const operation = { id, kind, resource, pid: process.pid, startedAt: new Date().toISOString() };
      state.operations.push(operation); owner = ownerFor(operation);
      return id;
    });
    localOwners.set(id, owner);
    locallyFinished.delete(id);
    return permitFor(id, recovery, owner);
  };
  const tryAdmit = (...args) => { try { return admit(...args); } catch (err) { if (isMaintenanceHold(err)) return null; throw err; } };
  const finishing = new Map();
  const finish = (id, owner = localOwners.get(id), { observed = false } = {}) => {
    const existing = finishing.get(id);
    if (existing?.owner === owner) return existing.pending;
    // A runner and server can finish in the same millisecond. Contention is
    // retried; never lose a completion solely because another writer owns mkdir.
    const settle = async () => {
      await waitForPendingAmbient(id, owner);
      await materializeInflightAsync(id, owner);
      for (let attempt = 0; attempt < 10; attempt++) {
        try {
          if (owner && !observed && localOwners.get(id) !== owner) return false;
          const result = await transactionAsync(state => {
            const operation = state.operations.find(op => op.id === id);
            if (owner && operation && !sameOwner(operation, owner)) return { stale: true };
            state.operations = state.operations.filter(op => op.id !== id || op.unsettled);
            return { retained: operation?.pid === process.pid && operation.unsettled === true, generation: operation?.uncertaintyStamp };
          });
          if (result.stale) return false;
          if (owner && localOwners.get(id) === owner) {
            if (result.retained) locallyFinished.set(id, { owner, generation: result.generation });
            else { locallyFinished.delete(id); localOwners.delete(id); }
          }
          return true;
        } catch {
          if (isUncertain() || !(await existsAsync(lock))) break;
          await new Promise(resolve => { const timer = setTimeout(resolve, 50); timer.unref?.(); });
        }
      }
      console.error('❌ Maintenance settlement needs recovery; preserving its blocker.');
      if (owner && localOwners.get(id) === owner) locallyFinished.set(id, { owner, generation: owner.generation });
      return false;
    };
    const pending = settle().finally(() => { if (finishing.get(id)?.pending === pending) finishing.delete(id); });
    finishing.set(id, { owner, pending });
    return pending;
  };
  // Settles the finishes already started. Test teardown waits here before closing a journal.
  const startedSettlements = () => Promise.allSettled([...finishing.values()].map(entry => entry.pending));
  // Only trusted lifecycle code calls this after terminal persistence/cleanup.
  // A server restarted during a runner job can finish the old owner's record.
  const resourceOperations = (kind, resource) => read().operations.filter(op => op.kind === kind && op.resource === resource);
  const finishResource = (kind, resource) => {
    const active = context.getStore();
    return Promise.all(resourceOperations(kind, resource).map(op => {
      const local = localOwners.get(op.id);
      const owner = active?.id === op.id ? active.owner : local && sameOwner(op, local) ? local : ownerFor(op);
      return finish(op.id, owner, { observed: true });
    }));
  };
  const withResource = (kind, resource, fn) => {
    const operation = resourceOperations(kind, resource).find(op => !op.unsettled);
    const local = operation && localOwners.get(operation.id);
    const owner = operation && local && sameOwner(operation, local) ? local : operation && ownerFor(operation);
    return operation ? context.run({ id: operation.id, owner }, fn) : fn();
  };
  const applyUnsettledUpdates = updates => {
    for (const update of updates) {
      const owner = localOwners.get(update.id);
      if (owner && owner.pid === update.pid && owner.startedAt === update.startedAt)
        owner.generation = update.generation;
      const active = context.getStore();
      if (active?.id === update.id && active.owner?.pid === update.pid && active.owner.startedAt === update.startedAt)
        active.owner.generation = update.generation;
      locallyFinished.delete(update.id);
    }
  };
  const markUnsettledMutate = matches => state => {
    const changed = [];
    for (const op of state.operations) if (matches(op)) {
      op.unsettled = true;
      op.uncertaintyStamp = randomUUID();
      changed.push({ id: op.id, pid: op.pid, startedAt: op.startedAt, generation: op.uncertaintyStamp });
    }
    return changed;
  };
  const markUnsettled = matches => {
    try { applyUnsettledUpdates(transaction(markUnsettledMutate(matches))); }
    catch { markUncertain(); console.error('❌ Maintenance recovery record could not be saved; readiness remains unknown.'); }
  };
  const markUnsettledAsync = async matches => {
    try { applyUnsettledUpdates(await transactionAsync(markUnsettledMutate(matches))); }
    catch { markUncertain(); console.error('❌ Maintenance recovery record could not be saved; readiness remains unknown.'); }
  };
  const markResourceUnsettled = (kind, resource) => markUnsettled(op => op.kind === kind && op.resource === resource);
  const markCurrentUnsettled = () => {
    const { id, owner } = context.getStore() ?? {};
    if (id && owner) markUnsettled(op => op.id === id && sameOwner(op, owner));
  };
  const markCurrentUnsettledAsync = async () => {
    const { id, owner } = context.getStore() ?? {};
    if (id && owner) await markUnsettledAsync(op => op.id === id && sameOwner(op, owner));
  };
  // A publication boundary may prove its callback never started. Keep the
  // reservation while it waits, but do not mistake refused admission for an
  // uncertain write. Callers without that proof retain the conservative default.
  // Background work (an event listener, a fire-and-forget hash) can outlive the
  // operation whose async context it inherited. Once that reservation is gone the
  // work is detached, exactly like work with no ambient operation: running it
  // through a dead parent would only throw "parent already settled".
  // `lazyWhenOwnedBy` lists long-lived ambient kinds (agent, runner) whose own live row
  // already fences maintenance for everything they run. High-frequency publications under
  // them would otherwise pay two fsynced journal transactions each (#17649), so no row is
  // written up front. The reservation is materialized only when it is needed: if the owner
  // finishes while a publication is still in flight (the row then outlives it), or when a
  // started write fails (the unsettled marker needs a row of its own).
  const inflightLazy = new Map();
  const pendingAmbient = new Map();
  const lazyKey = (id, owner) => `${id}:${owner?.pid}:${owner?.startedAt}`;
  const waitForPendingAmbient = async (id, owner) => {
    const key = lazyKey(id, owner);
    while (pendingAmbient.has(key)) {
      await new Promise(resolve => pendingAmbient.get(key).waiters.push(resolve));
    }
  };
  const ambientOperationKindAsync = async () => {
    const { id, owner } = context.getStore() ?? {};
    if (!id) return undefined;
    return (await readForStatusAsync()).operations.find(op => op.id === id && sameOwner(op, owner))?.kind;
  };
  const materializeInflightAsync = async (id, owner) => {
    const entry = inflightLazy.get(lazyKey(id, owner));
    if (!entry || entry.permit || entry.count === 0) return;
    try { entry.permit = await admitAsync('settlement', 'Output publication', { parentId: id }); }
    catch (err) { console.log(`⚠️ Deferred output publication could not reserve a settlement row: ${err.message}`); await markCurrentUnsettledAsync(); }
  };
  const runLazy = async (fn, hasStarted, onRegistered) => {
    const { id, owner } = context.getStore();
    const key = lazyKey(id, owner);
    const entry = inflightLazy.get(key) ?? { count: 0, permit: null };
    inflightLazy.set(key, entry);
    entry.count += 1;
    onRegistered?.();
    try { return await fn(); }
    catch (err) {
      let started = true;
      try { started = hasStarted?.() !== false; } catch { /* Missing proof remains uncertain. */ }
      if (started) {
        try {
          const permit = await admitAsync('settlement', 'Output publication', { continuation: true });
          await permit.markUnsettledAsync();
          await permit.finish();
        } catch { await markCurrentUnsettledAsync(); }
      }
      throw err;
    } finally {
      entry.count -= 1;
      if (entry.count === 0) {
        if (inflightLazy.get(key) === entry) inflightLazy.delete(key);
        if (entry.permit) await entry.permit.finish();
      }
    }
  };
  const continueSettlement = (fn, { hasStarted, lazyWhenOwnedBy } = {}) => {
    const ambient = context.getStore();
    if (!ambient?.id) return fn();
    const key = lazyKey(ambient.id, ambient.owner);
    const pending = pendingAmbient.get(key) ?? { count: 0, waiters: [] };
    pending.count += 1;
    pendingAmbient.set(key, pending);
    let released = false;
    const releasePending = () => {
      if (released) return;
      released = true;
      pending.count -= 1;
      if (pending.count === 0) {
        if (pendingAmbient.get(key) === pending) pendingAmbient.delete(key);
        for (const resolve of pending.waiters.splice(0)) resolve();
      }
    };
    return (async () => {
      let kind;
      try { kind = await ambientOperationKindAsync(); }
      catch (err) { releasePending(); throw err; }
      if (!kind) { releasePending(); return fn(); }
      if (lazyWhenOwnedBy?.includes(kind)) return runLazy(fn, hasStarted, releasePending);
      return run('settlement', 'Output publication', fn, { continuation: true, hasStarted, onAdmitted: releasePending });
    })();
  };
  const run = async (kind, resource, fn, options) => {
    let permit;
    try { permit = await admitAsync(kind, resource, options); }
    finally { options?.onAdmitted?.(); }
    try { return await permit.run(fn); }
    catch (err) {
      if (kind === 'settlement') {
        let started = true;
        try { started = options?.hasStarted?.() !== false; } catch { /* Missing proof remains uncertain. */ }
        if (started) await permit.markUnsettledAsync();
      }
      throw err;
    }
    finally { await permit.finish(); }
  };
  const begin = ({ reason, owner }) => {
    const input = maintenanceBeginSchema.parse({ reason });
    transaction(state => {
      if (state.hold) throw error('MAINTENANCE_STALE', 'A maintenance hold already exists. Refresh its status.');
      state.hold = { id: makeId(), revision: state.revision + 1, ...input, owner,
        requestedAt: new Date().toISOString() };
    });
    return status();
  };
  const resume = input => {
    const expected = maintenanceResumeSchema.parse(input);
    transaction(state => {
      if (state.hold?.id !== expected.id || state.hold?.revision !== expected.revision)
        throw error('MAINTENANCE_STALE', 'This maintenance hold changed. Refresh before resuming.');
      if (deferredUpdate.inspect(state)?.holdId === expected.id)
        throw error('MAINTENANCE_STALE', 'The update owns this hold until its processes settle.');
      if (harnessActions.inspect(state)?.holdId === expected.id)
        throw error('MAINTENANCE_STALE', 'The harness action owns this hold until its processes settle.');
      if (state.exclusive)
        throw error('MAINTENANCE_STALE', 'An exclusive maintenance operation owns this hold until verified reconciliation.');
      state.hold = null;
    });
    return status();
  };
  // Cached read-only snapshot for trusted reconcilers (runs on every orphan sweep); releaseOperations re-verifies under the lock.
  const operations = () => readForStatus().operations.map(op => ({ ...op }));
  // A recovery worker takes responsibility before doing asynchronous work.
  // Preserve the run timestamp so another crash still identifies the original
  // backup. Only a worker holding the observed revision may transfer it back.
  const transferObservedOperation = (expected, pid) => transaction(state => {
    const op = state.operations.find(row => !row.unsettled && sameReservation(expected, row));
    if (!op) return null;
    op.pid = pid;
    return { ...op };
  });
  const releaseOperations = expected => transaction(state => releaseObservedOperations(state, expected));
  const markOperationsUncertain = expected => transaction(state => markObservedOperationsUncertain(state, expected));
  const reconcileInactiveReservations = request => {
    const result = transaction(state => reconcileReservations(state, request, deferredUpdate.inspect));
    for (const op of request.expected) { locallyFinished.delete(op.id); localOwners.delete(op.id); }
    return result;
  };
  const isLocallyFinished = op => {
    const finished = locallyFinished.get(op?.id);
    return Boolean(finished) && op?.pid === process.pid && finished.owner === localOwners.get(op.id)
      && sameOwner(op, finished.owner) && finished?.generation === op.uncertaintyStamp;
  };
  const assertCurrent = () => {
    const { id, owner } = context.getStore() ?? {};
    if (!id || !owner || localOwners.get(id) !== owner || !read().operations.some(op => op.id === id && sameOwner(op, owner)
      && !isLocallyFinished(op)))
      throw error('MAINTENANCE_HELD', 'Existing work ownership is no longer current.');
  };
  const { observeIdle, claimReady, getExclusive, transitionExclusive, settleExclusive, issueExecutionCapability } = exclusive;
  return { deferredUpdate, harnessActions, directory, status, statusAsync, held, agentDiskPressure, agentDiskPressureAsync, assertOpen, admit, admitAsync, tryAdmit, recoverOwned, operations, transferObservedOperation, releaseOperations, markOperationsUncertain, run, currentId, finish, finishResource, withResource, markResourceUnsettled, markCurrentUnsettled, continueSettlement, begin, resume, events,
    observeIdle, claimReady, getExclusive, transitionExclusive, settleExclusive, issueExecutionCapability, reconcileInactiveReservations, isLocallyFinished, assertCurrent, startedSettlements };
}

// Resolve the configured data root on first use, after host/test setup.
let defaultAdmission;
export const maintenance = new Proxy({}, {
  get(_target, property) {
    defaultAdmission ??= createMaintenanceAdmission();
    return defaultAdmission[property];
  },
});
