/**
 * Apply the file restore the user confirmed, while PortOS starts (#25782).
 *
 * `start.js` runs this before it imports the application, so no store holds an old record in memory
 * and a new store needs no code for restores. The request stays until the restore has ended, so a
 * start that is killed runs the whole copy again. A failure never stops the start: it becomes a result
 * for the Backup page. Only a PortOS that still runs does, because it would write its old records over
 * the copied files.
 */
import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import {
  readRestoreRequest, readRestoreResult, removeRestoreRequest, requestOwnerRuns, writeRestoreRequest, writeRestoreResult,
} from '../../lib/backup/fileRestoreRequest.js';
import { awaitWithAbort } from '../../lib/abortTimeout.js';
import { retireDeadRestoreCut } from '../../lib/backupSnapshotBoundary.js';
import { restoreSnapshot } from './restore.js';
import { clearRestoredSendTimes, restoresDrafts } from './restoredDrafts.js';
import { resolveSnapshotPath } from './snapshots.js';

// PM2 starts a process that dies again and again. Without a limit, a restore that kills it would never end.
const MAX_ATTEMPTS = 5;
// Without PM2 the user restarts PortOS by hand. A start days later must not replace the work done since.
const MAX_WAIT_MS = 24 * 60 * 60 * 1000;

// A network drive that is gone can leave a read without an answer, which would hold the start for ever.
const DRIVE_ANSWER_MS = 60_000;

const refusal = (message, code) => Object.assign(new Error(message), { code });

async function runRequest(request) {
  if (request.attempts > 0) retireDeadRestoreCut();
  if (request.attempts >= MAX_ATTEMPTS) {
    throw refusal(`PortOS stopped ${request.attempts} times before the restore ended, so it was not started again.`, 'BACKUP_RESTORE_ATTEMPTS');
  }
  if (request.attempts === 0 && Date.now() - Date.parse(request.requestedAt) > MAX_WAIT_MS) {
    throw refusal('PortOS did not start within a day after the restore was confirmed.', 'BACKUP_RESTORE_EXPIRED');
  }
  // Counted before the first file changes, so a start that dies in the copy is on record.
  await writeRestoreRequest({ ...request, attempts: request.attempts + 1 });
  const source = request.source ?? undefined;
  const { snapshotDir } = resolveSnapshotPath(request.destPath, request.snapshotId, source);
  await awaitWithAbort(stat(snapshotDir), AbortSignal.timeout(DRIVE_ANSWER_MS)).catch(error => {
    if (error.code !== 'ENOENT' && error.name !== 'TimeoutError') throw error;
    throw refusal('The snapshot is not available at the backup destination. If that is a removable or network drive, connect it.', 'BACKUP_RESTORE_SNAPSHOT_MISSING');
  });
  return restoreSnapshot(request.destPath, request.snapshotId, {
    dryRun: false, source, subdirFilter: request.subdirFilter, adoptIdentity: request.adoptIdentity, expectedManifest: request.manifestSha256,
  });
}

// The page says itself that a copy stopped half way.
const describeFailure = error => error.code === 'ENOSPC'
  ? 'The disk is full. Free some space first.'
  : (error.partial ? error.cause : error).message;

const removeRequest = () => removeRestoreRequest().catch(error => console.error(`❌ File restore request could not be removed: ${error.message}`));

/**
 * Run the waiting restore, if there is one. Resolves its result, or null. Rejects only with
 * `BACKUP_RESTORE_PORTOS_RUNS`, and then it has touched neither the files nor the request.
 */
export async function applyWaitingFileRestore() {
  let request = null;
  let result;
  try {
    request = await readRestoreRequest().catch(() => {
      throw refusal('The saved restore request could not be read.', 'BACKUP_RESTORE_REQUEST_UNREADABLE');
    });
    if (!request) return null;
    if (requestOwnerRuns(request)) {
      throw refusal(`Another PortOS (process ${request.pid}) still runs. Stop it before you start PortOS, so it cannot write over the restored files.`, 'BACKUP_RESTORE_PORTOS_RUNS');
    }
    // It has ended, but its request could not be removed. A second copy would undo the work done since.
    if ((await readRestoreResult())?.id === request.id) {
      await removeRequest();
      return null;
    }
    const { changedFiles, verification, typeConflicts, ledgerGap, dryRun, ...notes } = await runRequest(request);
    // A repeated copy skips the files an earlier start already wrote, so its count is not the total.
    result = { outcome: 'completed', ...notes, changedFiles: request.attempts > 0 ? null : changedFiles.length, verification: verification.status };
  } catch (error) {
    if (error.code === 'BACKUP_RESTORE_PORTOS_RUNS') throw error;
    result = {
      outcome: 'failed', snapshotId: request?.snapshotId ?? null, subdirFilter: request?.subdirFilter ?? null,
      error: describeFailure(error), code: error.code ?? null, partial: !request || Boolean(error.partial) || request.attempts > 0,
    };
    console.error(`❌ File restore failed: ${result.error}`);
  }
  // Before the result is saved, so a start that is killed here copies again and then clears them.
  if ((result.outcome === 'completed' || result.partial) && restoresDrafts(result.subdirFilter)) {
    await clearRestoredSendTimes().catch(error => {
      console.error(`❌ File restore could not clear the send times of message drafts: ${error.message}`);
      result = {
        outcome: 'failed', snapshotId: result.snapshotId, subdirFilter: result.subdirFilter, partial: true, code: 'BACKUP_RESTORE_SEND_TIMES',
        error: 'The send times of the restored message drafts could not be cleared. Open Comms → Drafts and cancel each one, or the message can be sent again.',
      };
    });
  }
  result = { version: 1, id: request?.id ?? randomUUID(), finishedAt: new Date().toISOString(), ...result };
  await writeRestoreResult(result).catch(error => console.error(`❌ File restore result could not be saved: ${error.message}`));
  await removeRequest();
  return result;
}
