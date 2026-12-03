/** Reconcile interrupted read-only backup runs before reopening maintenance admission. */
import { maintenance } from '../maintenanceAdmission.js';
import { isPidConfirmedDead } from '../processLiveness.js';
import { SNAPSHOT_ID } from './snapshotIdentity.js';

// Before identification the run cannot have spawned a writer. Afterwards only
// the timestamp IDs minted by runBackup are recoverable; restore and opaque
// legacy reservations retain their existing operator recovery.
const backupRecovery = new WeakMap();

export function recoverDeadBackupReservations(admission = maintenance) {
  if (backupRecovery.has(admission)) return backupRecovery.get(admission);
  const dead = admission.operations().filter(op => op.kind === 'backup' && !op.unsettled
    && (op.resource === 'snapshot' || SNAPSHOT_ID.test(op.resource)) && isPidConfirmedDead(op.pid));
  if (!dead.length) return null;
  const pending = settleDeadBackups(admission, dead).finally(() => backupRecovery.delete(admission));
  backupRecovery.set(admission, pending);
  return pending;
}

async function settleDeadBackups(admission, dead) {
  const { settleBackupProcesses } = await import('./writerSettlement.js');
  const { recordInterruptedBackup } = await import('./state.js');
  let released = 0;
  for (const op of dead) {
    const claimed = admission.transferObservedOperation(op, process.pid);
    if (!claimed) continue;
    try {
      if (op.resource !== 'snapshot') await settleBackupProcesses(op);
      await recordInterruptedBackup(op);
      released += admission.releaseOperations([claimed]);
    } catch (err) {
      admission.transferObservedOperation(claimed, op.pid);
      throw err;
    }
  }
  return released;
}
