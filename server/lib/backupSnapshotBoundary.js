/**
 * `withBackupAssetPublication(work)` admits a complete durable file-plus-row mutation.
 *
 * `acquireBackupSnapshotCut()` drains admitted work and pauses new publication during capture or
 * restore replay. Nested mutation calls reuse their lease;
 * `runOutsideBackupAssetPublication(work)` lets a synchronous event fan-out give each listener its own
 * lease; `holdsBackupAssetPublication()` tells a writer whether it runs inside an active lease;
 * `backupSnapshotCutPending()` lets optional housekeeping defer instead of waiting out a cut.
 */

import { maintenance } from './maintenanceAdmission.js';
import { backupSharedAdmission } from './backupSharedAdmission.js';
/**
 * Cross-process admission for durable file-plus-row publications during backup.
 * Callers hold one mutation lease across BOTH stores, not around individual
 * filesystem or SQL operations. The backup closes admission for the delta
 * copy and PostgreSQL snapshot export.
 *
 * Database maintenance shares the boundary. A cut is refused while a maintenance
 * fence is up, and maintenance that must not observe or replace a half-published
 * pair takes the same cut around its own destructive step. Publication itself
 * waits for a snapshot; unreadable ownership fails closed. Under a database
 * fence the database already rejects the row write.
 * Every retryable refusal carries BACKUP_SNAPSHOT_BUSY.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { assertDatabaseAdmission } from './databaseMaintenanceJournal.js';

// An agent/runner row already fences maintenance for its recording writes (#17649).
const AGENT_OWNER_KINDS = ['agent', 'runner'];
const publicationScope = new AsyncLocalStorage();
const DEFAULT_DRAIN_TIMEOUT_MS = 120_000;
let admitted = 0;
let cutRequested = false;
let cutActive = false;
let localDrainingCutId = null;
let localCutOwner = null;
let drainWaiters = [];
let publicationWaiters = [];

function releaseAdmitted() {
  admitted -= 1;
  if (admitted === 0 && drainWaiters.length) {
    const waiters = drainWaiters.splice(0);
    for (const resolve of waiters) resolve();
  }
}

const busyError = message => Object.assign(new Error(message), { status: 503, code: 'BACKUP_SNAPSHOT_BUSY' });

export const isBackupSnapshotOperation = op => op.kind === 'backup' && !/^restore(?:-db|-recovery)?:/.test(op.resource);

export async function recoverDeadBackupCut() {
  const owner = await backupSharedAdmission.deadCutAsync('backup');
  if (!owner) return false;
  const { recoverDeadBackupReservations } = await import('./backup/interruptedRun.js');
  await recoverDeadBackupReservations();
  return backupSharedAdmission.retireDeadCut(owner);
}

/**
 * Retire the cut that a killed file restore left. Only for the start that runs
 * that restore again from its request: until then the live files are half replaced.
 */
export function retireDeadRestoreCut() {
  const owner = backupSharedAdmission.deadCut('restore');
  return Boolean(owner) && backupSharedAdmission.retireDeadCut(owner);
}

export async function assertBackupSnapshotCutAvailable() {
  if (cutRequested || cutActive) throw busyError('Backup snapshot cut already owned');
  if (await backupSharedAdmission.cutPendingAsync()) await recoverDeadBackupCut();
  backupSharedAdmission.assertCutAvailable();
}

function resumeWaitingPublications() {
  const waiters = publicationWaiters;
  publicationWaiters = [];
  for (const resolve of waiters) resolve();
}

const DEFAULT_WAIT_NOTICE_MS = 60_000;

/**
 * Hold one admission across an entire file-plus-row workflow. Nested calls reuse it.
 *
 * A caller publishing output that already exists (a finished render) passes
 * `onWait` with a `timeoutMs` long enough to outlast a whole backup cut, which
 * spans rsync and the database dump. `onWait` runs every `waitNoticeMs` while
 * admission is still closed, so the caller can keep its job watchdog alive and
 * say why it is waiting; only a wait that started no writes is retried.
 */
export async function withBackupAssetPublication(work, { timeoutMs = DEFAULT_DRAIN_TIMEOUT_MS, onWait = null, waitNoticeMs = DEFAULT_WAIT_NOTICE_MS } = {}) {
  // Track pending synchronous fan-out registrations BEFORE the first await so a
  // parent lease cannot drain before a listener from runOutsideBackupAssetPublication() registers.
  const scope = publicationScope.getStore();
  const pendingParent = !scope?.active && scope?.spawnedBy?.acceptingChildren === true ? scope.spawnedBy : null;
  let pendingReleased = false;
  if (pendingParent) pendingParent.pendingChildren += 1;
  const releasePendingChild = () => {
    if (!pendingParent || pendingReleased) return;
    pendingReleased = true;
    pendingParent.pendingChildren -= 1;
    if (pendingParent.pendingChildren === 0 && pendingParent.childWaiters.length) {
      const waiters = pendingParent.childWaiters.splice(0);
      for (const resolve of waiters) resolve();
    }
  };
  const deadline = Date.now() + timeoutMs;
  try {
    let started = false;
    return await maintenance.continueSettlement(async () => {
      for (;;) {
        const attemptMs = onWait ? Math.max(0, Math.min(waitNoticeMs, deadline - Date.now())) : timeoutMs;
        try {
          return await withAdmittedBackupAssetPublication(() => {
            started = true;
            return work();
          }, attemptMs, pendingParent, releasePendingChild);
        } catch (error) {
          if (!onWait || started || error?.code !== 'BACKUP_SNAPSHOT_BUSY' || Date.now() >= deadline) throw error;
          onWait(error);
        }
      }
    }, { hasStarted: () => started, lazyWhenOwnedBy: AGENT_OWNER_KINDS });
  } finally {
    releasePendingChild();
  }
}

function buildPublicationTimeoutError(owner) {
  return Object.assign(busyError(`Timed out waiting for backup publication admission${owner?.path ? ` at ${owner.path}` : ''}. No publication writes started. Reconcile the interrupted backup or restore before retiring its exact ownership record; do not remove it by age or PID.`), {
    owner, ...(owner?.path ? { recoveryPath: owner.path } : {}),
  });
}

async function publicationTimeoutError() {
  if (localCutOwner) return buildPublicationTimeoutError(localCutOwner);
  let owner;
  try { owner = (await backupSharedAdmission.statusAsync()).cut; }
  catch (error) { owner = { unreadable: true, error: error.message }; }
  return buildPublicationTimeoutError(owner);
}

async function waitForLocalCut(deadline) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw localCutOwner ? buildPublicationTimeoutError(localCutOwner) : await publicationTimeoutError();
  await new Promise((resolve, reject) => {
    const clear = () => {
      clearTimeout(timer);
      publicationWaiters = publicationWaiters.filter(waiter => waiter !== resumed);
    };
    const resumed = () => { clear(); resolve(); };
    const timer = setTimeout(() => {
      clear();
      if (localCutOwner) reject(buildPublicationTimeoutError(localCutOwner));
      else publicationTimeoutError().then(reject, reject);
    }, remaining);
    publicationWaiters.push(resumed);
  });
}

function retainUncertainPublication(scope, error) {
  if (error?.backupPublicationUncertain !== true) return;
  scope.uncertain = true;
  // Diagnostic decoration is best effort; a frozen error cannot release authority.
  try {
    error.backupPublicationOwner = { ...scope.sharedLease.owner, path: scope.sharedLease.path };
    error.recoveryPath ??= scope.sharedLease.path;
  } catch { /* The shared lease remains the recovery authority. */ }
}

async function withAdmittedBackupAssetPublication(work, timeoutMs, joiningParent = null, onRegistered = null) {
  const scope = publicationScope.getStore();
  if (scope?.active) {
    onRegistered?.();
    try { return await work(); }
    catch (error) {
      retainUncertainPublication(scope, error);
      throw error;
    }
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw new TypeError('Publication timeoutMs must be a non-negative finite number');
  const deadline = Date.now() + timeoutMs;
  // Work spawned by a still-admitted lease joins it: the cut already waits for that lease.
  const joinsAdmitted = joiningParent !== null;
  let sharedLease;
  for (;;) {
    while (!joinsAdmitted && (cutRequested || cutActive)) {
      await waitForLocalCut(deadline);
    }
    // Claim a local admission slot synchronously before the async filesystem
    // registration so a same-process acquireBackupSnapshotCut() drains this
    // publication instead of racing ahead of it.
    admitted += 1;
    try {
      sharedLease = await backupSharedAdmission.tryPublicationAsync({
        parent: joinsAdmitted ? joiningParent.sharedLease : null,
        allowCutId: () => (cutRequested ? localDrainingCutId : null),
      });
    } catch (error) {
      releaseAdmitted();
      throw error;
    }
    if (sharedLease) break;
    releaseAdmitted();
    if (await recoverDeadBackupCut()) continue;
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw await publicationTimeoutError();
    await new Promise(resolve => setTimeout(resolve, Math.min(25, remaining)));
  }
  onRegistered?.();
  const lease = { active: true, acceptingChildren: true, sharedLease, pendingChildren: 0, childWaiters: [] };
  try {
    return await publicationScope.run(lease, work);
  } catch (error) {
    retainUncertainPublication(lease, error);
    throw error;
  } finally {
    lease.acceptingChildren = false;
    // Wait for any synchronous fan-out children to finish registering their own
    // leases before relinquishing the parent lease.
    while (lease.pendingChildren > 0) {
      await new Promise(resolve => lease.childWaiters.push(resolve));
    }
    lease.active = false;
    try {
      if (lease.uncertain) {
        // Keep the shared lease if persisting the recovery marker fails.
        try { await sharedLease.markUncertainAsync(); }
        catch (error) { console.error(`❌ Backup publication recovery marker failed at ${sharedLease.path}: ${error.message}`); }
      } else await sharedLease.releaseAsync();
    } finally {
      // Settled local callbacks no longer count as running. The retained
      // shared owner supplies concrete diagnostics to the next refused cut.
      releaseAdmitted();
    }
  }
}

/**
 * Whether the caller runs inside an active admission lease, so no cut can be
 * active until its work settles. A listener scope created by
 * runOutsideBackupAssetPublication is not a lease of its own.
 */
export function holdsBackupAssetPublication() {
  return publicationScope.getStore()?.active === true;
}

/** Read-only ownership evidence for interrupted-publication recovery. */
export function backupPublicationAdmissionStatus() {
  return backupSharedAdmission.status();
}

/**
 * Whether a backup cut is requested or active. Optional housekeeping that would
 * otherwise wait out the whole snapshot can defer to its next pass instead.
 */
export function backupSnapshotCutPending() {
  return cutRequested || cutActive || backupSharedAdmission.cutPending();
}

const RECOVERY_DOC = 'docs/BACKUP.md#interrupted-ownership-recovery';

function blockedCutMessage(blockers) {
  const named = blockers.map(blocker => {
    const state = blocker.uncertain ? 'uncertain, rollback failed' : blocker.unreadable ? 'unreadable record' : `pid ${blocker.pid} still running`;
    return `${blocker.path} (${state})`;
  }).join('; ');
  return `Timed out draining asset publications for backup. Blocking publication ownership: ${named}. Plain leases dating from before boot or whose process has exited are retired automatically (see ${RECOVERY_DOC}).`;
}

/** Start waiting for already admitted workflows to settle, returning a cancellable handle. */
function startDrainWait(timeoutMs) {
  let timer;
  let onDrained;
  const { promise: cancelled, resolve: cancelWait } = Promise.withResolvers();
  const promise = Promise.race([
    new Promise(resolve => {
      onDrained = resolve;
      drainWaiters.push(resolve);
    }),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(busyError('Timed out draining asset publications for backup')), timeoutMs);
      timer.unref?.();
    }),
    cancelled,
  ]);
  const cleanup = () => {
    clearTimeout(timer);
    drainWaiters = drainWaiters.filter(resolve => resolve !== onDrained);
    cancelWait();
  };
  // Prevent unhandled rejection if the timeout fires before the caller awaits `promise`.
  promise.catch(() => {});
  return { promise, cleanup };
}

/** Wait for already admitted workflows to settle, or reject when they do not. */
async function awaitDrain(timeoutMs) {
  const drain = startDrainWait(timeoutMs);
  try { await drain.promise; }
  finally { drain.cleanup(); }
}

/**
 * Run a synchronous fan-out (an event emit) so each listener acquires its OWN
 * lease while the caller's lease is still held, even if a cut is already
 * waiting to drain. A listener reusing the caller's lease would continue
 * unadmitted once the caller finished and could land mid-cut; one queued behind
 * the cut would leave the caller's publication half drained. Listeners must
 * call withBackupAssetPublication before their first await, and the caller must
 * not await them.
 */
export function runOutsideBackupAssetPublication(work) {
  return publicationScope.run({ active: false, spawnedBy: publicationScope.getStore() }, work);
}

/**
 * Close admission and drain already admitted workflows before the caller reads
 * or replaces both stores. The returned release function owns only this cut. A
 * failed drain (timeout, or a maintenance fence that closed meanwhile) reopens
 * admission and rejects: runBackup then marks its incomplete snapshot failed,
 * and maintenance acceptance refuses before publishing its fence.
 */
export async function acquireBackupSnapshotCut({ timeoutMs = DEFAULT_DRAIN_TIMEOUT_MS, purpose } = {}) {
  // A cut requested from inside an admitted workflow would wait on itself for the whole timeout.
  if (publicationScope.getStore()?.active) throw new Error('Backup snapshot cut cannot be acquired inside an asset publication');
  if (cutRequested || cutActive) throw busyError('Backup snapshot cut already owned');
  assertDatabaseAdmission();
  // Claim cutRequested and register any in-process drain waiter synchronously
  // before yielding on async filesystem checks so competing cuts or new
  // publications cannot slip ahead of this cut.
  cutRequested = true;
  const deadline = Date.now() + timeoutMs;
  const drain = admitted > 0 ? startDrainWait(timeoutMs) : null;
  let sharedCut = null;
  let reclaimed = [];
  try {
    if (await backupSharedAdmission.cutPendingAsync()) await recoverDeadBackupCut();
    sharedCut = backupSharedAdmission.reserveCut(purpose);
    localDrainingCutId = sharedCut.owner.id;
    localCutOwner = { ...sharedCut.owner, path: sharedCut.path };
    // Backup publishes its run reservation before checking the cut. Check in
    // reverse order here so a restore or maintenance cannot race that check,
    // including while the backup is copying or dumping with writers admitted.
    const currentId = maintenance.currentId();
    const otherBackup = op => op.id !== currentId && isBackupSnapshotOperation(op);
    if (maintenance.operations().some(otherBackup)) {
      const { recoverDeadBackupReservations } = await import('./backup/interruptedRun.js');
      await recoverDeadBackupReservations();
      if (maintenance.operations().some(otherBackup)) throw busyError('A backup is running. Wait for it to finish before retrying.');
    }
    if (drain) {
      if (admitted > 0) await drain.promise;
      drain.cleanup();
    } else if (admitted > 0) {
      await awaitDrain(Math.max(1, deadline - Date.now()));
    }
    // Reclaim plain leases left by an exited process or a previous boot before draining.
    reclaimed = await backupSharedAdmission.reclaimDeadPublicationsAsync();
    if (reclaimed.length) {
      const pids = reclaimed.map(lease => lease.pid ?? 'unknown').join(', ');
      console.log(`⏭️ Backup cut reclaimed ${reclaimed.length} publication lease(s) left by exited processes or a previous boot (pids ${pids})`);
    }
    let blockers;
    while ((blockers = await backupSharedAdmission.publicationsAsync()).length > 0) {
      if (Date.now() >= deadline) throw Object.assign(busyError(blockedCutMessage(blockers)), { blockers });
      await new Promise(resolve => setTimeout(resolve, Math.min(25, Math.max(1, deadline - Date.now()))));
    }
    assertDatabaseAdmission();
  } catch (error) {
    drain?.cleanup();
    sharedCut?.release();
    cutRequested = false;
    localDrainingCutId = null;
    localCutOwner = null;
    resumeWaitingPublications();
    throw error;
  }
  cutActive = true;
  cutRequested = false;
  localDrainingCutId = null;
  let released = false;
  const release = () => {
    if (released) return;
    sharedCut.release();
    released = true;
    cutActive = false;
    localCutOwner = null;
    resumeWaitingPublications();
  };
  // Leases retired at this cut, for the backup manifest.
  release.reclaimedLeases = reclaimed.length;
  return release;
}

/**
 * Test settle signal: how many publications are parked on a closed cut and how
 * many cuts are parked draining admitted work, so a suite can prove a waiter
 * reached its wait instead of sleeping.
 */
export function _backupSnapshotWaitersForTests() {
  return { publications: publicationWaiters.length, drains: drainWaiters.length };
}
