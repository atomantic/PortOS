/** Serialize backup status writes and preserve the most recent completed run. */
import { join } from 'node:path';
import { PATHS, ensureDir, readJSONFile, atomicWrite } from '../fileUtils.js';
import { createFileWriteQueue } from '../fileWriteQueue.js';
import { dashboardEvents } from '../dashboardEvents.js';

const INTERRUPTED_BACKUP_ERROR = 'Backup was interrupted (the server stopped while it ran)';
let failedStateProjection = null;
export function projectFailedBackup(state) {
  failedStateProjection = state;
}
export const STATE_PATH = join(PATHS.data, 'backup', 'state.json');

// Serialize state read-merge-write so two saveState() calls (e.g. a run
// completing while the scheduler stamps a status) can't each read the same
// pre-image and clobber the other's fields. Single tail per shared state file.
const queueStateWrite = createFileWriteQueue();

export const DEFAULT_STATE = {
  lastRun: null,
  lastSuccessfulRun: null,
  status: 'never',
  lastSnapshotId: null,
  filesChanged: 0,
  cutMs: null,
  deltaFiles: null, preCutRecopied: null,
  pgBackup: null,
  restoreWarning: null,
  error: null
};

/**
 * Merge patch into current backup state and persist.
 * @param {object} patch - Fields to merge into state
 * @param {Function} [onFailure] - Handle a rejected write inside the serialized queue
 */
export async function saveState(patch, onFailure, shouldWrite) {
  return queueStateWrite(() => (async () => {
    await ensureDir(join(PATHS.data, 'backup'));
    // Status projections are read-only and must never become durable state.
    const current = await readJSONFile(STATE_PATH, DEFAULT_STATE, { strict: true });
    if (shouldWrite && !shouldWrite(current)) return null;
    // Preserve legacy success before a failed/degraded attempt replaces its status.
    const legacySuccess = Object.hasOwn(current, 'lastSuccessfulRun') ? {} : {
      lastSuccessfulRun: current.status === 'ok' ? current.lastRun ?? null : null,
    };
    const updated = { ...current, ...legacySuccess, ...patch };
    await atomicWrite(STATE_PATH, updated);
    failedStateProjection = null;
    return updated;
  })().catch((error) => {
    // Handle the failed transition inside the queue: a later successful write
    // must clear it, never race with an out-of-queue failure handler.
    if (onFailure) return onFailure(error);
    throw error;
  }));
}

export async function recordInterruptedBackup(op) {
  const updated = await saveState({
    status: 'error', lastRun: op.startedAt, error: INTERRUPTED_BACKUP_ERROR,
    pgBackup: null, restoreWarning: null, cutMs: null, deltaFiles: null, preCutRecopied: null, filesChanged: null, filesCopied: null,
    filesLinked: null, hashesReused: null, incremental: null, incrementalReason: null,
  }, undefined, current => !(Date.parse(current.lastRun) >= Date.parse(op.startedAt)));
  if (updated) dashboardEvents.emit('backup:changed');
}

export async function readBackupState(running) {
  const state = await readJSONFile(STATE_PATH, DEFAULT_STATE, { strict: true });
  const projected = failedStateProjection ? { ...state, ...failedStateProjection } : state;
  return running() && projected.error !== INTERRUPTED_BACKUP_ERROR ? { ...projected, status: 'running' } : projected;
}
