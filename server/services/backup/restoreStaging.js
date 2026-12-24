/**
 * Stage a file restore for the next start of PortOS, restart PortOS, and report how it went (#25782).
 *
 * A running PortOS never copies the files: its stores hold old records in memory and would write them
 * back. `bootRestore.js` copies them while PortOS starts.
 */
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import {
  readRestoreRequest, readRestoreResult, removeRestoreRequest, removeRestoreResult, writeRestoreRequest,
} from '../../lib/backup/fileRestoreRequest.js';
import { recoverDeadBackupReservations } from '../../lib/backup/interruptedRun.js';
import { assertBackupSnapshotCutAvailable, isBackupSnapshotOperation } from '../../lib/backupSnapshotBoundary.js';
import { ServerError } from '../../lib/errorHandler.js';
import { maintenance } from '../../lib/maintenanceAdmission.js';
import { dashboardEvents } from '../dashboardEvents.js';
import { assertNoDraftIsSending } from '../messageDrafts.js';
import { canRestartItself, restartPortosSoon } from '../selfRestart.js';
import { checkRestore } from './restore.js';

const DRAFTS_FILE = 'messages/drafts.json';
const coversDrafts = scope => !scope || scope === 'messages' || scope === DRAFTS_FILE;

let staging = false;
let restarting = false;

const alreadyWaits = () => new ServerError(
  'Another file restore is being prepared or waits for PortOS to restart.', { status: 409, code: 'BACKUP_RESTORE_PENDING' },
);

// An unreadable request cannot run. The next start reports it, or the next restore replaces it.
const readWaiting = () => readRestoreRequest().catch(() => null);

// The restart would cut a backup or a database restore off half way.
async function assertNoBackupRuns() {
  await recoverDeadBackupReservations();
  if (maintenance.operations().some(op => isBackupSnapshotOperation(op) || (op.kind === 'backup' && op.pid === process.pid))) {
    throw new ServerError('A backup or a database restore is running. Start the file restore after it ends.', { status: 409, code: 'BACKUP_RESTORE_BACKUP_RUNNING' });
  }
  await assertBackupSnapshotCutAvailable();
}

/**
 * Check a restore, save it for the next start and restart the server process.
 * Resolves `restarting: false` when the user must restart PortOS by hand.
 */
export async function stageFileRestore(destPath, snapshotId, { source, subdirFilter, adoptIdentity }) {
  if (staging) throw alreadyWaits();
  staging = true;
  try {
    if (await readWaiting()) throw alreadyWaits();
    await assertNoBackupRuns();
    const checked = await checkRestore(destPath, snapshotId, { source, subdirFilter, adoptIdentity });
    // The checks read the whole snapshot, which can take long enough for either to start.
    await assertNoBackupRuns();
    if (coversDrafts(checked.subdirFilter?.toLowerCase())) assertNoDraftIsSending();
    const request = {
      version: 1, id: randomUUID(), requestedAt: new Date().toISOString(), destPath: resolve(destPath), snapshotId,
      source: source ?? null, adoptIdentity, attempts: 0, ...checked,
    };
    await writeRestoreRequest(request);
    restarting = canRestartItself();
    console.log(`💾 Restore staged: snapshot ${snapshotId}${checked.subdirFilter ? ` (filter ${checked.subdirFilter})` : ''} runs when PortOS starts`);
    dashboardEvents.emit('backup:changed');
    if (restarting) {
      restartPortosSoon(['portos-server'], { onFailure: () => {
        restarting = false;
        dashboardEvents.emit('backup:changed');
      } });
    }
    return { staged: true, id: request.id, restarting };
  } finally {
    staging = false;
  }
}

/** Remove the waiting restore, or the shown result, that has this id. */
export async function dismissFileRestore(id) {
  const waiting = (await readWaiting())?.id === id;
  if (!waiting && (await readRestoreResult())?.id !== id) {
    throw new ServerError('This restore does not exist any more.', { status: 404, code: 'BACKUP_RESTORE_NOT_FOUND' });
  }
  await (waiting ? removeRestoreRequest() : removeRestoreResult());
  dashboardEvents.emit('backup:changed');
  return waiting ? { cancelled: true } : { dismissed: true };
}

/** The waiting restore and the last result. Only an operator gets `detailed`: errors and notes can name local paths. */
export async function getFileRestoreStatus({ detailed }) {
  const [request, result] = await Promise.all([readWaiting(), readRestoreResult()]);
  const pick = ({ id, snapshotId, subdirFilter }) => ({ id, snapshotId, subdirFilter });
  return {
    waiting: request && { ...pick(request), requestedAt: request.requestedAt, restarting },
    result: result && (detailed ? result : { ...pick(result), outcome: result.outcome, partial: result.partial, finishedAt: result.finishedAt }),
  };
}
