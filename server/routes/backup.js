import { Router } from '../lib/http/index.js';
import { asyncHandler, ServerError } from '../lib/errorHandler.js';
import { onClientDisconnect, openSseStream } from '../lib/sseDownload.js';
import { streamAttachment } from '../lib/streamAttachment.js';
import { validateRequest } from '../lib/validateRequest.js';
import * as backup from '../services/backup.js';
import { restoreSnapshot } from '../services/backup/restore.js';
import { dismissFileRestore, getFileRestoreStatus, stageFileRestore } from '../services/backup/restoreStaging.js';
import { restorePostgres } from '../services/backup/dbRestore.js';
import { getDatabaseRestoreRecoveryStatus, resumeDatabaseRestore } from '../services/backupRestoreRecovery.js';
import { requestHasHostControl } from '../services/authGate.js';
import { getSettings } from '../services/settings.js';
import { emptyQuerySchema } from '../lib/queryValidation.js';
import { resolveBackupConfig } from '../lib/backupConfig.js';
import { fileRestoreParamsSchema, restoreRequestSchema, restoreDbRequestSchema, restoreDbRecoverRequestSchema, snapshotDownloadQuerySchema, snapshotRehearsalCancelParamsSchema } from '../lib/backupValidation.js';

const router = Router();

// GET /api/backup/status
router.get('/status', asyncHandler(async (req, res) => {
  const state = await backup.getState();
  const isOperator = requestHasHostControl(req);
  const { destPath } = isOperator ? (await getSettings()).backup ?? {} : {};
  const { error, pgBackup, ...publicState } = state;
  const nextRun = backup.getNextRunTime();
  res.json({
    ...publicState,
    ...(isOperator
      ? { error, pgBackup, destPath: destPath ?? null }
      // Filesystem errors and PostgreSQL stderr can include host-local paths.
      : {
        ...(error && { error: 'Backup reported an error. See operator details.' }),
        ...(pgBackup && { pgBackup: { status: pgBackup.status, reason: pgBackup.reason } }),
      }),
    nextRun,
    defaultExcludes: backup.DEFAULT_EXCLUDES,
    // A committed database restore awaiting repair keeps the database fenced.
    restoreRecovery: getDatabaseRestoreRecoveryStatus(),
    fileRestore: await getFileRestoreStatus({ detailed: isOperator }),
  });
}));

// POST /api/backup/run
router.post('/run', asyncHandler(async (req, res) => {
  const settings = await getSettings();
  const destPath = settings.backup?.destPath;
  if (!destPath) {
    throw new ServerError('No backup destination configured in settings', { status: 400, code: 'BACKUP_NOT_CONFIGURED' });
  }
  const excludePaths = settings.backup?.excludePaths || [];
  const disabledDefaultExcludes = settings.backup?.disabledDefaultExcludes || [];
  const { retentionCount } = resolveBackupConfig(settings.backup);
  const io = req.app.get('io');
  const result = await backup.runBackup(destPath, io, { excludePaths, disabledDefaultExcludes, retentionCount });
  res.json(result);
}));

// GET /api/backup/snapshots
router.get('/snapshots', asyncHandler(async (req, res) => {
  const settings = await getSettings();
  const isOperator = requestHasHostControl(req);
  const snapshots = await backup.listSnapshots(settings.backup?.destPath, { includeAccessRemediation: isOperator });
  if (!isOperator) {
    for (const snapshot of snapshots) delete snapshot.rehearsal;
  }
  res.json(snapshots);
}));

// GET /api/backup/snapshots/:snapshotId/download
router.get('/snapshots/:snapshotId/download', asyncHandler(async (req, res) => {
  const settings = await getSettings();
  const destPath = settings.backup?.destPath;
  if (!destPath) {
    throw new ServerError('No backup destination configured in settings', { status: 400, code: 'BACKUP_NOT_CONFIGURED' });
  }
  const { snapshotId } = req.params;
  const { source } = validateRequest(snapshotDownloadQuerySchema, req.query);
  const stream = source
    ? await backup.openSnapshotStream(destPath, snapshotId, { source })
    : await backup.openSnapshotStream(destPath, snapshotId);
  streamAttachment(res, stream, {
    filename: `portos-snapshot-${source ? `${source}-` : ''}${snapshotId}.tar.gz`,
    contentType: 'application/gzip',
    failure: new ServerError('Snapshot download failed', { status: 500, code: 'BACKUP_DOWNLOAD_FAILED' }),
    label: `Backup snapshot ${snapshotId}`,
  });
}));

// DELETE /api/backup/snapshots/:snapshotId
router.delete('/snapshots/:snapshotId', asyncHandler(async (req, res) => {
  const settings = await getSettings();
  const destPath = settings.backup?.destPath;
  if (!destPath) {
    throw new ServerError('No backup destination configured in settings', { status: 400, code: 'BACKUP_NOT_CONFIGURED' });
  }
  const { snapshotId } = req.params;
  const { source } = validateRequest(snapshotDownloadQuerySchema, req.query);
  const result = await backup.deleteSnapshot(destPath, snapshotId, { source });
  res.json(result);
}));

// POST /api/backup/snapshots/:snapshotId/rehearse
router.post('/snapshots/:snapshotId/rehearse', asyncHandler(async (req, res) => {
  const { source } = validateRequest(snapshotDownloadQuerySchema, req.query);
  const settings = await getSettings();
  const destPath = settings.backup?.destPath;
  if (!destPath) {
    throw new ServerError('No backup destination configured in settings', { status: 400, code: 'BACKUP_NOT_CONFIGURED' });
  }
  if (res.destroyed) return;
  const { startRestoreRehearsal } = await import('../services/backup/rehearsal.js');
  if (res.destroyed) return;
  let stream;
  const run = startRestoreRehearsal(destPath, req.params.snapshotId, {
    source,
    onProgress: frame => {
      if (!res.destroyed && !res.writableEnded) (stream ??= openSseStream(res)).send(frame);
    },
  });
  onClientDisconnect(req, res, run.cancel);
  const heartbeat = setInterval(() => {
    stream?.writeFrame(': heartbeat\n\n');
  }, 15_000).unref();
  try {
    const report = await run.completion;
    stream?.send({ type: 'complete', report });
  } catch (error) {
    stream?.send({
      type: 'error',
      message: error instanceof ServerError ? error.message : 'Restore rehearsal could not read the snapshot.',
    });
  } finally {
    clearInterval(heartbeat);
    stream?.safeEnd();
  }
}));

router.delete('/snapshots/:snapshotId/rehearse/:runId', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { snapshotId, runId } = validateRequest(snapshotRehearsalCancelParamsSchema, req.params);
  const { cancelRestoreRehearsal } = await import('../services/backup/rehearsal.js');
  if (!cancelRestoreRehearsal(snapshotId, runId)) {
    throw new ServerError('Restore rehearsal has already ended.', { status: 404, code: 'REHEARSAL_NOT_RUNNING' });
  }
  res.json({ cancelRequested: true });
}));

// POST /api/backup/restore. A preview answers with its report. Without `dryRun` the restore
// is staged: PortOS restarts and copies the files while it starts.
router.post('/restore', asyncHandler(async (req, res) => {
  const { snapshotId, dryRun, ...options } = validateRequest(restoreRequestSchema, req.body);
  const settings = await getSettings();
  const destPath = settings.backup?.destPath;
  if (!destPath) {
    throw new ServerError('No backup destination configured in settings', { status: 400, code: 'BACKUP_NOT_CONFIGURED' });
  }
  res.json(dryRun
    ? await restoreSnapshot(destPath, snapshotId, { dryRun, ...options })
    : await stageFileRestore(destPath, snapshotId, options));
}));

// DELETE /api/backup/restore/:id. Cancels the waiting restore, or dismisses its result.
router.delete('/restore/:id', asyncHandler(async (req, res) => {
  const { id } = validateRequest(fileRestoreParamsSchema, req.params);
  res.json(await dismissFileRestore(id));
}));

// POST /api/backup/restore-db
router.post('/restore-db', asyncHandler(async (req, res) => {
  const { snapshotId, source, dryRun } = validateRequest(restoreDbRequestSchema, req.body);
  const settings = await getSettings();
  const destPath = settings.backup?.destPath;
  if (!destPath) {
    throw new ServerError('No backup destination configured in settings', { status: 400, code: 'BACKUP_NOT_CONFIGURED' });
  }
  const result = await restorePostgres(destPath, snapshotId, {
    dryRun,
    ...(source ? { source } : {}),
  });
  res.json(result);
}));

// POST /api/backup/restore-db/recover
// Resume the pending committed restore: resolve an unknown replay outcome from
// its receipt, then finish schema/migration/federation repair. Never replays.
router.post('/restore-db/recover', asyncHandler(async (req, res) => {
  const { id } = validateRequest(restoreDbRecoverRequestSchema, req.body);
  res.json(await resumeDatabaseRestore(id));
}));

export default router;
