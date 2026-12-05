/**
 * Automatic/manual update ownership, stop-first shutdown and process settlement in the shared journal.
 *
 * Storage: `file-primary` (`deferred-update` operation in `data/workflow-maintenance/state.json`, plus
 * `update-result.json`) — machine-local, never federated, protected by the journal's backup/restore rule.
 * Unknown liveness stays held, never aged out; absent operations mean no deferred update (no seed/migration).
 */

import { join } from 'node:path';

const maintenanceRefusalMessages = new Map([
  ['updater', 'No update was started: another PortOS update or one of its install steps is still running. Wait for it to finish, then update again.'],
  ['database-restore', 'No update was started: database restore or cutover work is active or needs recovery. Let it finish or complete recovery, then update again.'],
  ['admission', 'No update was started: another maintenance operation is holding update admission. Wait for maintenance to finish, then update again.'],
]);

export const maintenanceRefusalMessage = blocker => maintenanceRefusalMessages.get(blocker);

const record = value => value && typeof value === 'object' && !Array.isArray(value);
const isUpdateId = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
const isProcessId = value => Number.isSafeInteger(value) && value > 0;
const isTimestamp = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
const parseOperation = value => {
  if (!record(value) || Object.keys(value).some(key => !['id', 'ownerPid', 'phase', 'childPid', 'holdId', 'requestedAt', 'terminal'].includes(key))
    || !isUpdateId(value.id) || !isProcessId(value.ownerPid) || !['waiting', 'starting', 'running'].includes(value.phase)
    || (value.childPid !== null && !isProcessId(value.childPid)) || (value.holdId !== null && !isUpdateId(value.holdId)) || !isTimestamp(value.requestedAt)
    || (value.terminal !== undefined && (!record(value.terminal) || Object.keys(value.terminal).length !== 1 || typeof value.terminal.success !== 'boolean'))) {
    throw new Error('Invalid deferred update owner');
  }
  return value;
};
const parseResult = value => {
  if (!record(value) || Object.keys(value).length !== 4 || !isUpdateId(value.id)
    || typeof value.success !== 'boolean' || typeof value.interrupted !== 'boolean' || !isTimestamp(value.completedAt)) {
    throw new Error('Invalid deferred update result');
  }
  return value;
};

function inspectDeferredOperation(state, error) {
  const rows = state.operations.filter(op => op.kind === 'deferred-update');
  if (rows.length > 1) throw error('MAINTENANCE_UNAVAILABLE', 'Multiple deferred update owners need recovery.');
  const row = rows[0];
  return row ? parseOperation({ ...JSON.parse(row.resource), id: row.id, ownerPid: row.pid, requestedAt: row.startedAt }) : null;
}

function saveDeferredOperation(state, operation) {
  const { id, ownerPid, requestedAt, ...details } = operation;
  const row = { id, kind: 'deferred-update', pid: ownerPid, startedAt: requestedAt, resource: JSON.stringify(details) };
  const index = state.operations.findIndex(op => op.id === id);
  if (index < 0) state.operations.push(row);
  else state.operations[index] = row;
}

function createUpdateReceipts({ directory, io, syncDirectory, makeId }) {
  const resultPath = join(directory, 'update-result.json');
  const writeExclusive = (path, value) => {
    const fd = io.openSync(path, 'wx', 0o600);
    try { io.writeFileSync(fd, JSON.stringify(value) + '\n'); io.fsyncSync(fd); }
    finally { io.closeSync(fd); }
  };
  const publishReceipt = (name, value) => {
    writeExclusive(join(directory, name), value);
    syncDirectory(directory, io);
  };
  const readResult = () => {
    try { return parseResult(JSON.parse(io.readFileSync(resultPath, 'utf8'))); }
    catch (err) { if (err.code === 'ENOENT') return null; throw err; }
  };
  const writeResult = result => {
    const pending = join(directory, `update-result-${makeId()}.json`);
    writeExclusive(pending, result);
    io.renameSync(pending, resultPath);
    syncDirectory(directory, io);
  };
  return { readResult, writeResult, publishReceipt };
}

// Only ESRCH proves absence. Permission failures, reused PIDs and unavailable
// process-group probes must never reopen work while an update may still run.
export function processAbsent(pid, kill = process.kill) {
  try { kill(pid, 0); return false; } catch (err) { return err.code === 'ESRCH'; }
}

// A pre-claim ticket cannot authorize mutation after it is removed. Compare the
// exact ticket under the journal lock so a supervisor that claimed it wins the
// race even if the original launcher's PID was subsequently reused.
export async function reconcileReusedLaunch(admission, snapshot) {
  const pending = admission.deferredUpdate.launch();
  if (!pending) return;
  let processes;
  try { processes = await snapshot(); } catch { return; }
  if (!Array.isArray(processes)) return;
  const process = processes.find(row => row.pid === pending.pid);
  if (Number.isFinite(process?.startedAt) && process.startedAt > Date.parse(pending.startedAt) + 2000)
    admission.deferredUpdate.reconcile({ obsoleteLaunch: pending });
}

/** Local updates share the exact transaction that admits agents and renders. */
export function createDeferredUpdateAdmission({ transaction, read, makeId, error, now, directory, io, syncDirectory, lockExists = () => false }) {
  const inspect = state => inspectDeferredOperation(state, error);
  const { readResult, writeResult, publishReceipt } = createUpdateReceipts({ directory, io, syncDirectory, makeId });
  const stale = () => { throw error('MAINTENANCE_STALE', 'The deferred update ownership changed.'); };
  const current = (state, id) => { const operation = inspect(state); return operation?.id === id ? operation : stale(); };
  const settle = (state, operation, success, interrupted) => {
    if (operation.holdId && state.hold?.id !== operation.holdId) stale();
    const result = { id: operation.id, success, interrupted, completedAt: new Date(now()).toISOString() };
    writeResult(result);
    if (operation.holdId) state.hold = null;
    state.operations = state.operations.filter(op => op.id !== operation.id);
    return result;
  };
  // Retrying an update may have newer recovery code than the live supervisor.
  // Its waiting fence is transferable; acquire() changes phase under this same
  // lock before a child can start. A starting/running owner is never replaced.
  const replaceWaiting = (state, nextId) => {
    const previous = inspect(state);
    if (!previous) return null;
    if (previous.phase !== 'waiting' || previous.childPid || previous.holdId || state.hold || state.exclusive) stale();
    publishReceipt(`update-handoff-${nextId}.json`, { version: 1, previous, successorId: nextId,
      disposition: 'waiting-update-replaced', at: new Date(now()).toISOString() });
    settle(state, previous, false, true);
    return previous.requestedAt;
  };
  const operation = () => inspect(read());
  const launch = () => read().operations.find(op => op.kind === 'deferred-update-launch') ?? null;
  const get = () => ({ operation: operation(), result: readResult() });
  const reconcile = ({ absent = processAbsent, platform = process.platform, obsoleteLaunch = null } = {}) => {
    const pending = launch();
    const pendingChild = pending?.resource ? JSON.parse(pending.resource).childPid ?? null : null;
    if (pendingChild !== null && !isProcessId(pendingChild)) throw error('MAINTENANCE_UNAVAILABLE', 'Invalid deferred update launch identity.');
    if (pending && (absent(pending.pid) || (pendingChild && absent(pendingChild))
      || (obsoleteLaunch && JSON.stringify(pending) === JSON.stringify(obsoleteLaunch)))) transaction(state => {
      const index = state.operations.findIndex(op => op.id === pending.id && op.kind === 'deferred-update-launch');
      if (index >= 0 && JSON.stringify(state.operations[index]) === JSON.stringify(pending)) state.operations.splice(index, 1);
    });
    const { operation } = get();
    if (!operation || !absent(operation.ownerPid)) return get();
    // Before enter(), a child is forbidden from mutating the installation.
    // After enter(), the whole group must be gone, including orphaned npm/git.
    if (operation.childPid && (platform === 'win32'
      ? !operation.terminal || !absent(operation.childPid) : !absent(-operation.childPid))) return get();
    transaction(state => {
      const live = current(state, operation.id);
      if (JSON.stringify(live) !== JSON.stringify(operation)) stale();
      settle(state, live, live.terminal?.success === true, !live.terminal);
    });
    return get();
  };
  const request = ({ recoverWaiting = false } = {}) => transaction(state => {
    if ((!recoverWaiting && inspect(state)) || state.operations.some(op => op.kind === 'deferred-update-launch')) stale();
    if (state.operations.some(op => ['harness-action', 'harness-action-wake'].includes(op.kind)))
      throw error('MAINTENANCE_HELD', 'A harness action is still running or finishing.');
    const id = makeId();
    const requestedAt = recoverWaiting ? replaceWaiting(state, id) : null;
    const operation = { id, ownerPid: process.pid, phase: 'waiting', childPid: null, holdId: null, requestedAt: requestedAt ?? new Date(now()).toISOString() };
    saveDeferredOperation(state, operation);
    return { ...operation };
  });
  // A launch ticket allows a timed-out parent to cancel a late supervisor
  // before it mutates the install. Claim and cancellation share the journal.
  const reserveLaunch = ({ recoverWaiting = false, expectedRefusalId } = {}) => {
    if (expectedRefusalId === undefined) reconcile();
    return transaction(state => {
      if (expectedRefusalId !== undefined) {
        const result = readResult();
        if (!isUpdateId(expectedRefusalId) || result?.id !== expectedRefusalId || result.success || result.interrupted || inspect(state)) stale();
      }
      if (state.hold || state.exclusive || (!recoverWaiting && inspect(state))
        || state.operations.some(op => ['deferred-update-launch', 'harness-action', 'harness-action-wake'].includes(op.kind))) stale();
      const id = makeId();
      const requestedAt = recoverWaiting ? replaceWaiting(state, id) : null;
      const ticket = { id, kind: 'deferred-update-launch', resource: requestedAt ? JSON.stringify({ requestedAt }) : '', pid: process.pid,
        startedAt: new Date(now()).toISOString() };
      state.operations.push(ticket);
      return ticket.id;
    });
  };
  const claimLaunch = id => transaction(state => {
    const index = state.operations.findIndex(op => op.id === id && op.kind === 'deferred-update-launch');
    if (index < 0 || inspect(state)) stale();
    const [ticket] = state.operations.splice(index, 1);
    const requestedAt = ticket.resource ? JSON.parse(ticket.resource).requestedAt : null;
    if (requestedAt != null && !isTimestamp(requestedAt)) stale();
    const claimed = { id, ownerPid: process.pid, phase: 'waiting', childPid: null, holdId: null, requestedAt: requestedAt ?? ticket.startedAt };
    saveDeferredOperation(state, claimed);
    return { ...claimed };
  });
  const bindLaunch = (id, childPid) => transaction(state => {
    if (!isProcessId(childPid)) throw error('MAINTENANCE_STALE', 'Invalid update supervisor identity.');
    const pending = state.operations.find(op => op.id === id && op.kind === 'deferred-update-launch' && op.pid === process.pid);
    if (!pending) return false;
    pending.resource = JSON.stringify({ ...(pending.resource ? JSON.parse(pending.resource) : {}), childPid });
    return true;
  });
  const cancelLaunch = id => transaction(state => {
    const index = state.operations.findIndex(op => op.id === id && op.kind === 'deferred-update-launch' && op.pid === process.pid);
    if (index >= 0) { state.operations.splice(index, 1); return { state: 'canceled' }; }
    const claimed = inspect(state);
    if (claimed?.id === id) return { state: 'claimed', ownerPid: claimed.ownerPid };
    const result = readResult();
    if (result?.id === id) return { state: 'finished', result };
    return { state: 'unknown' };
  });
  // The initial observation avoids a write for a blocked poll. The locked
  // snapshot must satisfy the same ownership and restore checks before launch.
  const waitingState = (state, id, drainsAfterShutdown, externalWorkPending) => {
    const operation = current(state, id);
    if (operation.phase !== 'waiting' || operation.ownerPid !== process.pid) stale();
    if (state.hold) throw Object.assign(error('MAINTENANCE_HELD', 'Another maintenance request superseded the waiting update.'), { blocker: 'admission' });
    if (drainsAfterShutdown && state.operations.some(op => op.kind === 'backup' && /^restore(?:-db|-recovery)?:/.test(op.resource)))
      throw Object.assign(error('MAINTENANCE_HELD', 'A database restore is active; finish or recover it before updating.'), { blocker: 'database-restore' });
    return { operation, blocked: externalWorkPending || (!drainsAfterShutdown && state.operations.some(op => op.id !== id)) || state.exclusive };
  };
  const acquire = (id, { externalWorkPending = false, checkExternal = () => false, interrupt = false, stopFirst = false } = {}) => {
    const drainsAfterShutdown = interrupt || stopFirst;
    const observed = read();
    const { blocked } = waitingState(observed, id, drainsAfterShutdown, externalWorkPending);
    if (blocked && !lockExists()) return false;
    return transaction(state => {
      const { operation, blocked } = waitingState(state, id, drainsAfterShutdown, externalWorkPending);
      if (blocked || checkExternal()) return false;
      operation.phase = 'starting';
      operation.holdId = makeId();
      state.hold = { id: operation.holdId, revision: state.revision + 1,
        reason: interrupt ? 'Manual update: interrupting work and restarting PortOS' : stopFirst ? 'Manual update: restarting PortOS' : 'Applying a deferred PortOS update',
        owner: drainsAfterShutdown ? 'manual-update' : 'deferred-update', requestedAt: new Date(now()).toISOString() };
      saveDeferredOperation(state, operation);
      return true;
    });
  };
  const enter = (id, childPid) => transaction(state => {
    const operation = current(state, id);
    if (operation.phase !== 'starting' || processAbsent(operation.ownerPid)
      || state.hold?.id !== operation.holdId || (state.hold.owner !== 'manual-update' && state.operations.some(op => op.id !== id))) stale();
    operation.phase = 'running';
    operation.childPid = childPid;
    saveDeferredOperation(state, operation);
  });
  // Called after shutdown. Ordinary abandoned rows are bookkeeping, not an
  // update veto; their domain outputs are never marked successful here.
  const settleInterrupted = (id, { preserveIds = [] } = {}) => transaction(state => {
    const operation = current(state, id);
    if (operation.phase !== 'running' || state.hold?.id !== operation.holdId || state.hold.owner !== 'manual-update' || state.exclusive) stale();
    const retained = new Set([id, ...preserveIds]);
    const operations = state.operations.filter(op => !retained.has(op.id));
    if (!operations.length) return;
    state.operations = state.operations.filter(op => retained.has(op.id));
    return operations.length;
  });
  const terminal = (id, childPid, success) => transaction(state => {
    const operation = current(state, id);
    if (operation.phase !== 'running' || operation.childPid !== childPid || operation.terminal) stale();
    operation.terminal = { success };
    saveDeferredOperation(state, operation);
  });
  // Only the owning supervisor calls this after its child closes and its
  // process group drains. A crashed supervisor uses reconcile(), never age.
  const finish = (id, success, { errorCode, blocker } = {}) => transaction(state => {
    const operation = current(state, id);
    if (operation.ownerPid !== process.pid) stale();
    if (errorCode === 'UPDATE_INTERRUPTION_REQUIRED') {
      // Per-attempt metadata keeps the four-field result readable by older
      // running servers during a bootstrap update.
      publishReceipt(`update-refusal-${id}.json`, { id, code: errorCode });
    } else if (errorCode === 'MAINTENANCE_HELD' && maintenanceRefusalMessage(blocker)) {
      publishReceipt(`update-refusal-${id}.json`, { id, code: errorCode, blocker });
    }
    return settle(state, operation, success, false);
  });
  return { inspect, operation, launch, get, reconcile, request, reserveLaunch, claimLaunch, bindLaunch, cancelLaunch, acquire, enter, settleInterrupted, terminal, finish };
}
