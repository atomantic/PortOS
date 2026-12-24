/**
 * Backup Service
 *
 * Rsync-based backup from ./data/ to an external drive.
 * Generates SHA-256 manifests for integrity verification.
 * Integrates with eventScheduler for daily cron scheduling.
 *
 * This module owns the backup run, the database dump, manifest generation and
 * the persisted backup state, and re-exports the exclude policy
 * (`./backup/excludes.js`), rsync binary resolution (`./backup/rsync.js`) and
 * snapshot inventory (`./backup/snapshots.js`). The restore orchestrators are
 * NOT re-exported: import `restoreSnapshot` from `./backup/restore.js` and
 * `restorePostgres` from `./backup/dbRestore.js` directly, because they pull
 * the whole migration graph into every module that reaches this barrel (and
 * therefore into CI's test-impact fan-out). Submodules never import this module.
 */

import { walkTree } from '../lib/walkTree.js';
import { emitToOperatorsOn } from './socketIo.js';
import { dashboardEvents } from './dashboardEvents.js';
import { spawn } from '../lib/childProcess.js';
import { access, lstat, mkdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, join, relative } from 'node:path';
import { PATHS, ensureDir, readJSONFile, atomicWrite, sha256File } from '../lib/fileUtils.js';
import { stripAnsi } from '../lib/ansiStrip.js';
import { chmodWithPolicy } from '../lib/fileCore.js';
import { STATE_PATH, DEFAULT_STATE, saveState, readBackupState, projectFailedBackup } from '../lib/backup/state.js';
import { recoverDeadBackupReservations } from '../lib/backup/interruptedRun.js';
import { acquireBackupSnapshotCut, assertBackupSnapshotCutAvailable, isBackupSnapshotOperation } from '../lib/backupSnapshotBoundary.js';
import { backupAssetConsistency } from '../lib/backupAssetOwners.js';
import { assertDatabaseAdmission } from '../lib/databaseMaintenanceJournal.js';
import { getEvent } from './eventScheduler.js';
import { POOL_CONFIG, checkHealth, getServerMajorVersion, openBackupDatabaseSnapshot } from '../lib/db.js';
import { withPgToolEnv, resolvePgDumpBinary, scrubPgToolOutput } from '../lib/pgTools.js';
import { inspectDatabaseDump, SNAPSHOT_PG_DUMP_FLAGS } from './backupDatabaseDump.js';
import { emitErrorEvent, ServerError } from '../lib/errorHandler.js';
import { noteSystemActivity } from './systemActivityNotify.js';
import { maintenance } from '../lib/maintenanceAdmission.js';
import { settleAdmissionEventually } from '../lib/maintenanceSettlementRetry.js';
import { computeEffectiveExcludes, DEFAULT_EXCLUDES, isOsMetadataFile, RESTORE_CREDENTIAL_RSYNC_EXCLUDES } from './backup/excludes.js';
import {
  acquireBackupReference, BACKUP_PROCESS_START_ID, MACHINE_HOST, failedMarkerPath, legacyDbMetadataDomains, legacyDbMetadataMessage,
  markInterruptedSnapshotsFailed, markerPath, missingDumpParts, parentMarkerPath, probeSnapshotLinks, pruneFailedSnapshots, pruneOldSnapshots,
  setActiveSnapshotId, snapshotDeletionPath, usesFileEscapeHatch,
} from './backup/snapshots.js';
import { recordSnapshotSummary } from './backup/snapshotIndex.js';
import { writeDirectoryIdentities } from './backup/directoryIdentity.js';
import { DUMP_KEY, hashSnapshotLink, isNativeManifestPath, NATIVE_MANIFEST_PATH_STYLE } from './backup/manifest.js';
import {
  backupFilesystemFailure, copyBackupCredentials, copyReferenceSuspects, inspectBackupReference, linkBackupFiles,
  readBackupInventory, readReferenceInventory, reconcileBackupFiles, referenceExclusions, removeBackupStagingTree, runRsync, watchBackupProcess,
} from './backup/rsync.js';

export { DEFAULT_EXCLUDES, computeEffectiveExcludes } from './backup/excludes.js';
export { resolveRsyncBinary } from './backup/rsync.js';
export { listSnapshots, deleteSnapshot, openSnapshotStream } from './backup/snapshots.js';

// Module-level state
let isRunning = false;

// The in-process lock is the activity signal the updater reads. Note the edge
// in the same assignment so a client cannot keep a stale "backup running"
// verdict after the lock drops, or miss one that just started. There is no
// cancel path: a failed run releases the lock as `failure`.
function setBackupRunning(running, phase) {
  isRunning = running;
  noteSystemActivity('backup', phase);
}

/**
 * Map a dumpPostgres result to the overall backup status. Only a *failed*
 * dump (PG configured but the dump errored) degrades the backup; a *skipped*
 * dump (no PG — file mode) is benign and stays 'ok'.
 * @param {{status: string}} pgResult
 * @returns {'ok'|'degraded'}
 */
export function backupStatusForPg(pgResult) {
  return pgResult?.status === 'failed' ? 'degraded' : 'ok';
}

/**
 * Run a full backup snapshot from PATHS.data to destPath.
 * @param {string} destPath - Path to external drive backup root
 * @param {object|null} io - Socket.IO instance for real-time events (optional)
 */
export async function runBackup(destPath, io = null, { excludePaths = [], disabledDefaultExcludes = [], retentionCount = null } = {}) {
  if (isRunning) {
    console.log('💾 Backup already running — skipping');
    return { skipped: true };
  }

  if (!destPath) {
    throw new Error('Backup destination not configured');
  }

  const recovery = recoverDeadBackupReservations();
  if (recovery) await recovery;
  const permit = maintenance.admit('backup', 'snapshot', {
    refuseIf: operations => operations.some(isBackupSnapshotOperation) ? 'A backup is already running.' : null,
  });
  try {
    return await permit.run(() => runAdmittedBackup(destPath, io, { excludePaths, disabledDefaultExcludes, retentionCount }, permit));
  } finally { await settleAdmissionEventually(permit, 'Backup'); }
}

async function runAdmittedBackup(destPath, io, { excludePaths, disabledDefaultExcludes, retentionCount }, permit) {

  setBackupRunning(true, 'start');
  let snapshotId = null;
  let snapshotDir;
  let parentMarker;
  let snapshotIdentity;
  const reservationToken = `${BACKUP_PROCESS_START_ID}:${permit.id}`;
  let reference;
  const startedAt = new Date().toISOString();

  const effectiveExcludes = computeEffectiveExcludes({ excludePaths, disabledDefaultExcludes });

  let cutMs = null;
  let previousState;

  const removeMarker = (path, marker) => unlink(path).catch(cause => {
    if (cause.code === 'ENOENT') return;
    // Raw filesystem errors can contain the private backup destination.
    const code = ['EACCES', 'EPERM', 'EIO', 'ENOSPC', 'EROFS', 'ENOTDIR', 'EMFILE', 'ENFILE', 'EBUSY'].includes(cause.code) ? cause.code : 'UNKNOWN';
    console.error(`❌ Backup snapshot finalization failed: snapshot=${snapshotId} marker=${marker} code=${code}`);
    throw new ServerError(`Backup snapshot finalization failed (${marker} marker, ${code})`, {
      code: 'BACKUP_SNAPSHOT_FINALIZATION_FAILED',
    });
  });

  const snapshotDirectoryMatches = async () => {
    const current = await lstat(snapshotDir, { bigint: true }).catch(() => null);
    return current?.isDirectory() && current.dev === snapshotIdentity.dev && current.ino === snapshotIdentity.ino;
  };

  const destinationChanged = () => new ServerError('Backup destination changed during capture. Reconnect it and run the backup again.', {
    code: 'BACKUP_DESTINATION_CHANGED',
  });

  const assertSnapshotDestination = async (marker, expectedToken) => {
    const token = await readFile(marker, 'utf8').catch(() => null);
    if (token !== expectedToken || !await snapshotDirectoryMatches()) throw destinationChanged();
  };

  const clearInProgressMarkers = async () => {
    if (snapshotDir) await removeMarker(markerPath(snapshotDir), 'snapshot');
    if (parentMarker) await removeMarker(parentMarker, 'reservation');
  };

  const releaseActiveSnapshot = () => {
    setActiveSnapshotId(null);
  };

  const complete = (result) => {
    releaseActiveSnapshot();
    setBackupRunning(false, 'completion');
    return result;
  };

  const fail = async (err) => {
    // Persist failure BEFORE removing the incomplete guards. If the marker
    // cannot be written, retain those guards so a partial tree never becomes a
    // restore source. The process lock is independent and is always released.
    // A path left behind after unmount may now be on the system disk. Leave
    // the reservation on the original volume for recovery when it returns.
    const failureRecorded = snapshotIdentity && err.code !== 'BACKUP_DESTINATION_CHANGED'
      ? await writeFile(failedMarkerPath(snapshotDir), '').then(() => true, () => false)
      : false;
    // Cleanup errors are already logged by removeMarker. The durable failure
    // marker blocks restore even if cleanup fails; always release the run lock.
    if (failureRecorded) {
      await clearInProgressMarkers().then(
        () => pruneFailedSnapshots(destPath, snapshotId, reference?.id).catch(cause => {
          console.error(`❌ Backup failed-snapshot prune failed: ${cause.message}`);
        }),
        () => {},
      );
    }
    releaseActiveSnapshot();
    setBackupRunning(false, 'failure');
    const failureState = {
      lastRun: new Date().toISOString(), status: 'error', error: err.message, pgBackup: null, restoreWarning: null, cutMs,
      deltaFiles: null, preCutRecopied: null, filesChanged: null, filesCopied: null, filesLinked: null, hashesReused: null, incremental: null, incrementalReason: null,
      ...(previousState ?? {}),
    };
    await saveState(failureState, (cause) => {
      const code = ['EACCES', 'EPERM', 'EIO', 'ENOSPC', 'EROFS', 'ENOENT', 'EMFILE', 'ENFILE'].includes(cause.code) ? cause.code : 'UNKNOWN';
      projectFailedBackup({ ...failureState, error: `Backup failed; status persistence failed (${code}). See server logs.` });
      console.error(`❌ Backup status persistence failed: transition=error snapshot=${snapshotId ?? 'none'} code=${code}`);
    });
    dashboardEvents.emit('backup:changed');
    emitToOperatorsOn(io, 'backup:failed', { snapshotId, error: err.message });
    throw err;
  };

  try {
    // Refuse before reserving a snapshot while database maintenance is fenced;
    // the cut below repeats this check after it drains.
    assertDatabaseAdmission();
    await assertBackupSnapshotCutAvailable();
    await access(destPath).catch((cause) => {
      // Never expose the filesystem message: it can include private paths.
      const code = ['ENOENT', 'EACCES', 'EPERM', 'EIO'].includes(cause.code) ? cause.code : 'UNKNOWN';
      const message = code === 'ENOENT' ? 'Backup destination not found' : 'Backup destination inaccessible';
      const error = new ServerError(`${message} (${code})`, { code: `BACKUP_DESTINATION_${code}` });
      error.cause = cause;
      throw error;
    });
    const timestamp = new Date().toISOString().replace(/:/g, '-').replace(/\..+/, '');
    const snapshotsRoot = join(destPath, 'snapshots', MACHINE_HOST);
    await ensureDir(snapshotsRoot, { mode: 0o700, bestEffortMode: true });
    // Inside the single-run guard, so no run of this process can own a marker
    // the sweep is converging.
    await markInterruptedSnapshotsFailed(snapshotsRoot).catch(err => {
      console.error(`❌ Backup interrupted-snapshot sweep failed: code=${err?.code ?? 'UNKNOWN'}`);
    });
    const exists = path => lstat(path).then(() => true, err => {
      if (err.code === 'ENOENT') return false;
      throw err;
    });
    // Own the durable guard before exposing a directory. Never adopt an
    // existing tree, even when its timestamp matches this run's clock.
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const candidateId = attempt === 0 ? timestamp : `${timestamp}-${randomUUID()}`;
      const candidateDir = join(snapshotsRoot, candidateId);
      const candidateMarker = parentMarkerPath(candidateDir, candidateId);
      // A pending deletion owns this ID until its directory is gone.
      if (await exists(candidateDir) || await exists(snapshotDeletionPath(candidateDir))) continue;
      const reserved = await writeFile(candidateMarker, reservationToken, { flag: 'wx' }).then(() => true, err => {
        if (err.code === 'EEXIST') return false;
        throw err;
      });
      if (!reserved) continue;
      const created = await mkdir(candidateDir, { mode: 0o700 }).then(() => true, async err => {
        // Only our exclusive reservation can be released here. The directory
        // may belong to a competing writer and must remain untouched.
        await unlink(candidateMarker);
        if (err.code === 'EEXIST') return false;
        throw err;
      });
      if (!created) continue;
      snapshotId = candidateId;
      snapshotDir = candidateDir;
      parentMarker = candidateMarker;
      break;
    }
    if (!snapshotDir) throw new Error('Unable to reserve a fresh backup snapshot');
    snapshotIdentity = await lstat(snapshotDir, { bigint: true });
    if (!snapshotIdentity.isDirectory()) throw destinationChanged();
    await ensureDir(snapshotDir, { mode: 0o700, bestEffortMode: true });
    // Both rsync and pg_dump carry this snapshot ID in their argv. Record it
    // before either process can start, including for external destinations.
    permit.identify(snapshotId);
    const dataDestDir = join(snapshotDir, 'data');

    console.log(`💾 Backup starting: snapshot ${snapshotId} (excluding ${effectiveExcludes.length} paths)`);
    emitToOperatorsOn(io, 'backup:started', { snapshotId });
    await ensureDir(dataDestDir, { mode: 0o700, bestEffortMode: true });
    setActiveSnapshotId(snapshotId);
    await writeFile(markerPath(snapshotDir), BACKUP_PROCESS_START_ID);
    dashboardEvents.emit('backup:changed');

    const { flushPendingUsageWrites } = await import('./usage/usage.js');
    const excludeFlags = effectiveExcludes.flatMap(p => ['--exclude', p]);
    let incrementalReason = await probeSnapshotLinks(snapshotDir);
    if (!incrementalReason) {
      try {
        const lastState = await readJSONFile(STATE_PATH, null, { strict: true, logError: false });
        reference = await acquireBackupReference(snapshotsRoot, lastState);
        if (!reference) incrementalReason = 'no_eligible_reference';
        else {
          reference.inventory = await readReferenceInventory(reference.dataDir);
          await inspectBackupReference(PATHS.data, reference);
        }
      } catch {
        reference?.release();
        reference = null;
        incrementalReason = 'reference_unavailable';
      }
    }
    const sourceRoot = await lstat(PATHS.data, { bigint: true })
      .catch(err => { throw backupFilesystemFailure('source directory identity', err); });
    const bulkStartedAt = Date.now();
    const bulkOptions = { allowVanishedSources: true };
    let bulkChanges;
    let preCutRecopied = 0;
    if (reference) {
      const bulkFlags = [...excludeFlags, ...RESTORE_CREDENTIAL_RSYNC_EXCLUDES, '-ii', `--compare-dest=${reference.dataDir}`];
      const copyAndLink = async () => {
        const count = reference.typeConflicts.size;
        const changes = await runRsync(PATHS.data, dataDestDir, bulkFlags, {
          ...bulkOptions, excludeFrom: referenceExclusions(reference), referencePass: true,
        });
        await inspectBackupReference(PATHS.data, reference, { captureIdentities: false });
        if (count !== reference.typeConflicts.size) return null;
        return changes.concat(await linkBackupFiles(PATHS.data, dataDestDir, excludeFlags, reference));
      };
      const count = reference.typeConflicts.size;
      try {
        bulkChanges = await copyAndLink();
      } catch (error) {
        if (![11, 23].includes(error.exitCode)) throw error;
        await inspectBackupReference(PATHS.data, reference, { captureIdentities: false });
        if (count === reference.typeConflicts.size) throw error;
      }
      if (!bulkChanges) {
        // Type drift can interrupt openrsync after it creates some links.
        // Retry once with the newly excluded paths and a private destination.
        try {
          await removeBackupStagingTree(dataDestDir);
          await mkdir(dataDestDir, { mode: 0o700 });
        } catch (error) {
          throw backupFilesystemFailure('reset partial link pass', error);
        }
        bulkChanges = await copyAndLink();
        if (!bulkChanges) throw new Error('Backup source changed type again during the reference passes');
      }
      const preCut = await copyReferenceSuspects(PATHS.data, dataDestDir, excludeFlags, reference);
      preCutRecopied = preCut.preCutRecopied;
      bulkChanges = bulkChanges.concat(preCut.changed, await copyBackupCredentials(PATHS.data, dataDestDir, excludeFlags));
    } else {
      bulkChanges = await runRsync(PATHS.data, dataDestDir, excludeFlags, bulkOptions);
    }
    const referenceTypeConflicts = reference?.typeConflicts.size ?? 0;
    const inventory = await readBackupInventory(PATHS.data, dataDestDir, reference, sourceRoot, bulkStartedAt).catch(err => {
      throw backupFilesystemFailure('snapshot inventory', err);
    });

    const pgDumpPath = join(snapshotDir, 'portos-db.sql');
    const fileOnly = usesFileEscapeHatch();
    let exportedSnapshot;
    let assetConsistency;
    let delta;
    try {
      // Drain admitted publications, then align the destination tree and the
      // exported database view while no new file-plus-row writes can start.
      const releaseSnapshotCut = await acquireBackupSnapshotCut({ purpose: 'backup' });
      const cutStartedAt = performance.now();
      try {
        await assertSnapshotDestination(markerPath(snapshotDir), BACKUP_PROCESS_START_ID);
        assetConsistency = { ...backupAssetConsistency(), reclaimedLeases: releaseSnapshotCut.reclaimedLeases ?? 0 };
        await flushPendingUsageWrites().catch(() => {
          throw new ServerError('Usage ledger could not be saved for this backup', { code: 'BACKUP_USAGE_FLUSH_FAILED' });
        });
        if (!fileOnly) {
          exportedSnapshot = await openBackupDatabaseSnapshot().catch(() => {
            throw new ServerError('Could not export a PostgreSQL snapshot for backup', { code: 'BACKUP_DB_SNAPSHOT_FAILED' });
          });
        }
        delta = await reconcileBackupFiles(PATHS.data, dataDestDir, excludeFlags, bulkStartedAt, inventory);
      } finally {
        try { releaseSnapshotCut(); }
        finally { cutMs = Math.round(performance.now() - cutStartedAt); }
      }
      // Archive mode copies the source root's mode onto the destination.
      await ensureDir(dataDestDir, { mode: 0o700, bestEffortMode: true });
    } catch (error) {
      // Also close on capture failure, when pg_dump was never started.
      await exportedSnapshot?.close();
      throw error;
    }
    const pgResult = fileOnly ? { status: 'skipped', reason: 'not_configured' } : await dumpPostgres(pgDumpPath, exportedSnapshot);

    // Itemization prefixes differ for new and updated files. Count each path
    // copied into this snapshot once, including files first seen by the delta.
    const { changed, deltaFiles } = delta;
    const filesChanged = new Set([...bulkChanges, ...changed].map(line => line.slice(line.indexOf(' ') + 1))).size;
    console.log(`💾 Backup rsync complete: ${filesChanged} files changed`);
    const excludedDirs = DEFAULT_EXCLUDES.map(({ path }) => path).filter(path => effectiveExcludes.includes(path));
    await assertSnapshotDestination(markerPath(snapshotDir), BACKUP_PROCESS_START_ID);
    const manifest = await generateManifest(dataDestDir, join(snapshotDir, 'manifest.json'), pgDumpPath, {
      allowMissingDump: pgResult.status === 'skipped' || pgResult.status === 'failed',
      assetConsistency, cutMs, deltaFiles, preCutRecopied, referenceTypeConflicts, startedAt, reference, incrementalReason, pgResult, fileOnly,
      directoryCapture: delta.directoryCapture,
      snapshotIndex: { destPath, key: `${MACHINE_HOST}/${snapshotId}` },
      exclusions: { excludedDirs, customExcludeCount: effectiveExcludes.length - excludedDirs.length },
    });
    reference?.release();
    const { status, restoreWarning, filesCopied, filesLinked, hashesReused, incremental } = manifest;
    const copyStats = { filesCopied, filesLinked, hashesReused, incremental, incrementalReason, preCutRecopied };

    // A backup is not complete while its durable guards still block restore.
    // Keep the reservation guard until success is persisted: if both the
    // status write and failure-marker write fail, it must survive a restart.
    await assertSnapshotDestination(markerPath(snapshotDir), BACKUP_PROCESS_START_ID);
    await removeMarker(failedMarkerPath(snapshotDir), 'failed');
    await removeMarker(markerPath(snapshotDir), 'snapshot');

    const error = [pgResult.status === 'failed' ? `DB dump ${pgResult.reason}` : null, restoreWarning?.message]
      .filter(Boolean).join(' ') || null;
    const lastRun = new Date().toISOString();
    // Read durable status: getState() projects this attempt as running.
    const state = await readJSONFile(STATE_PATH, DEFAULT_STATE, { strict: true });
    previousState = {
      lastSnapshotId: state.lastSnapshotId,
      lastSuccessfulRun: Object.hasOwn(state, 'lastSuccessfulRun')
        ? state.lastSuccessfulRun : (state.status === 'ok' ? state.lastRun : null),
    };
    await saveState({
      lastRun,
      lastSnapshotId: snapshotId,
      status,
      filesChanged,
      ...copyStats,
      cutMs,
      deltaFiles,
      pgBackup: pgResult,
      assetConsistency,
      restoreWarning,
      error
    });

    await assertSnapshotDestination(parentMarker, reservationToken);
    await removeMarker(parentMarker, 'reservation');
    // A crash before the reservation clears must still leave the slot due.
    if (status === 'ok') await saveState({ lastSuccessfulRun: lastRun });

    emitToOperatorsOn(io, 'backup:completed', { snapshotId, filesChanged, cutMs, deltaFiles, status, pgBackup: pgResult, restoreWarning, error });

    // Loud-on-failure: surface a degraded DB dump as a warning toast, even on
    // unattended scheduled runs (which pass io=null) via the module-level io.
    if (pgResult.status === 'failed') {
      // Keep socket/auth initialization out of backup metadata reads and tests.
      const errIo = io || (await import('./socketIo.js')).getIo();
      if (errIo) {
        emitErrorEvent(errIo, new ServerError(
          `Backup DB dump failed: ${pgResult.reason}`,
          { status: 500, code: 'BACKUP_DB_DUMP_FAILED', severity: 'warning' }
        ));
      }
    }

    const result = complete({ snapshotId, filesChanged, ...copyStats, cutMs, deltaFiles, status, lastRun, manifest, pgBackup: pgResult, assetConsistency, restoreWarning, error });

    // Prune only after the snapshot markers are cleared and `complete()` has
    // released `activeSnapshotId` — pruning any
    // earlier would make the run's OWN fresh snapshot read as incomplete
    // (via `snapshotState`) and drop out of the retention count entirely,
    // silently keeping one snapshot MORE than configured. A run that throws
    // before this point takes the `fail()` path below and never reaches
    // here, so this run's own snapshot is never pruned as failed or in-progress.
    // Retention failures must not fail an otherwise-successful backup.
    let pruned = { pruned: 0 };
    if (status === 'degraded') {
      console.log('💾 Backup retention skipped: degraded snapshot — keeping older snapshots');
    } else {
      pruned = await pruneOldSnapshots(destPath, retentionCount).catch(err => {
        console.error(`❌ Backup retention prune failed: ${err.message}`);
        return { pruned: 0 };
      });
    }

    dashboardEvents.emit('backup:changed');
    return { ...result, prunedSnapshots: pruned.pruned };
  } catch (err) {
    if (snapshotIdentity && err.code !== 'BACKUP_DESTINATION_CHANGED' && !await snapshotDirectoryMatches()) {
      return fail(destinationChanged());
    }
    // Native filesystem failures include the absolute source or destination.
    return fail(err?.path || err?.dest ? backupFilesystemFailure('filesystem operation', err) : err);
  } finally {
    reference?.release();
  }
}

/**
 * Run pg_dump to create a PostgreSQL backup alongside the rsync snapshot.
 * Returns an explicit status so the caller can distinguish the benign file
 * escape hatch from "PG required but dump failed" (data at risk):
 *   { status: 'ok', sizeBytes, tableCount }
 *   { status: 'skipped', reason: 'not_configured' }   (explicit file escape hatch only)
 *   { status: 'failed', reason: 'pg_unreachable'|'pg_dump_missing'|'version_mismatch'|'dump_error'|'empty_dump'|'inspect_error'|'dump_incomplete'|'timeout', error }
 *     (pg_unreachable fires whenever Postgres is required — i.e. not the file
 *      escape hatch — but the DB is down at backup time; version_mismatch means
 *      no installed pg_dump is new enough for the running server)
 * @param {string} outputPath - Path to write the SQL dump file
 * @param {{id: string, close: () => Promise<void>}} [snapshot] - Open exported snapshot owned by this dump
 */
export async function dumpPostgres(outputPath, snapshot) {
  const result = await runPostgresDump(outputPath, snapshot?.id).finally(() => snapshot?.close());
  if (result?.status === 'failed' && result.reason !== 'pg_unreachable') {
    return discardPostgresDump(outputPath, result.reason, result.error);
  }
  if (result) return result;
  // Check the dump envelope only after the exporting transaction has closed.
  const info = await stat(outputPath).catch(() => null);
  if (!info || info.size === 0) {
    console.warn('⚠️ pg_dump produced an empty dump file');
    return discardPostgresDump(outputPath, 'empty_dump', 'dump file missing or 0 bytes');
  }
  const inspected = await inspectDatabaseDump(outputPath).catch(err => {
    console.warn(`⚠️ pg_dump inspection failed: ${err.code || err.message}`);
    return null;
  });
  if (!inspected) return discardPostgresDump(outputPath, 'inspect_error', 'dump could not be read for verification');

  const missing = missingDumpParts(inspected);
  if (missing) {
    const error = `The database dump is incomplete (missing ${missing})`;
    console.warn(`⚠️ pg_dump rejected: ${error}`);
    return discardPostgresDump(outputPath, 'dump_incomplete', error);
  }
  // The enclosing private snapshot protects the file while pg_dump writes.
  await chmodWithPolicy(outputPath, 0o600, true).catch(err => {
    throw backupFilesystemFailure('dump permissions', err);
  });
  const { tableCount } = inspected;
  console.log(`💾 pg_dump complete: ${Math.round(info.size / 1024)}KB, ${tableCount} tables`);
  return { status: 'ok', sizeBytes: info.size, tableCount };
}

// A failed dump must be absent before a degraded snapshot can be published.
async function discardPostgresDump(outputPath, reason, error) {
  await unlink(outputPath).catch(err => {
    if (err.code !== 'ENOENT') throw backupFilesystemFailure('dump cleanup', err);
  });
  return { status: 'failed', reason, error };
}

async function runPostgresDump(outputPath, snapshotId) {
  const health = await checkHealth();
  if (!health.connected || !health.hasSchema) {
    // PG unreachable or uninitialized. Since PostgreSQL is now a mandatory
    // dependency, the ONLY benign "no PG to back up" case is the explicit file
    // escape hatch (MEMORY_BACKEND=file, or the backend resolved to 'file' in
    // test/dev mode). Every other state — including a default install whose
    // memory backend simply hasn't initialized yet (getBackendName() === null)
    // — means Postgres is required, so an unreachable DB is a real backup
    // failure (data that lives only in PG won't be captured). Degrade and alert
    // rather than silently skip; gating on getBackendName() === 'postgres'
    // alone would let an outage-before-first-memory-access read as a green
    // "not configured" run.
    if (!usesFileEscapeHatch()) {
      return { status: 'failed', reason: 'pg_unreachable', error: health.error || 'PostgreSQL is required but is unreachable or uninitialized' };
    }
    return { status: 'skipped', reason: 'not_configured' };
  }

  const { host: pgHost, port, database: pgDb, user: pgUser } = POOL_CONFIG;
  const pgPort = String(port);

  // pg_dump must be >= the server's major version or it aborts on a "server
  // version mismatch". On machines with multiple Postgres installs (the common
  // Homebrew case: an old postgresql@NN keg shadowing a newer running server in
  // PATH) the bare `pg_dump` is often the wrong one, so select a matching binary
  // instead of trusting PATH order.
  const serverMajor = await getServerMajorVersion();
  // Shared resolver (server/lib/pgTools.js): PORTOS_PGDUMP override wins, else
  // auto-select a binary whose major is >= the server when we know the version,
  // else fall back to bare `pg_dump` off PATH.
  const { binary: pgDumpBin, satisfies } = await resolvePgDumpBinary(serverMajor);
  if (!satisfies) {
    console.warn(`⚠️ No installed pg_dump satisfies server major ${serverMajor} (using ${pgDumpBin})`);
  }

  return withPgToolEnv(POOL_CONFIG, pgEnv => new Promise(resolvePromise => {
    const proc = spawn(pgDumpBin, [
      '-h', pgHost,
      '-p', pgPort,
      '-U', pgUser,
      '-d', pgDb,
      ...SNAPSHOT_PG_DUMP_FLAGS,
      ...(snapshotId ? [`--snapshot=${snapshotId}`] : []),
      '-f', outputPath
    ], {
      shell: false,
      env: pgEnv
    });

    const diagnostic = (text) => scrubPgToolOutput(stripAnsi(text), pgEnv.PGPASSWORD)
      .replace(/\s+/g, ' ').trim().slice(0, 2000);
    let stderr = '';
    const watchdog = watchBackupProcess(proc, { label: 'PostgreSQL dump', progressPath: outputPath });
    proc.stderr.on('data', (chunk) => {
      watchdog.markActivity();
      stderr += chunk.toString();
    });

    proc.on('close', (code) => {
      if (!watchdog.finish()) return;
      const timeoutError = watchdog.getTimeoutError();
      if (timeoutError) {
        return resolvePromise({ status: 'failed', reason: 'timeout', error: timeoutError.message });
      }
      if (code !== 0) {
        const detail = diagnostic(stderr);
        console.warn(`⚠️ pg_dump failed (code ${code}): ${detail}`);
        // A version mismatch is a distinct, actionable failure (install a newer
        // pg_dump) — classify it so the UI can point at the fix instead of the
        // generic "is pg_dump installed / is PG reachable" hint.
        const isMismatch = !satisfies || /server version mismatch|aborting because of server version/i.test(stderr);
        return resolvePromise({ status: 'failed', reason: isMismatch ? 'version_mismatch' : 'dump_error', error: detail });
      }
      resolvePromise(null);
    });

    proc.on('error', (err) => {
      if (watchdog.getTimeoutError() || !watchdog.finish()) return;
      // pg_dump not installed — a configured-but-unbacked-up DB is at risk,
      // so this is a failure, not a silent skip.
      const detail = diagnostic(err.message);
      console.warn(`⚠️ pg_dump not available: ${detail}`);
      resolvePromise({ status: 'failed', reason: 'pg_dump_missing', error: detail });
    });
  }));
}

/**
 * Generate a SHA-256 manifest for all files in snapshotDataDir, plus the
 * sibling pg dump (which lives outside the data/ tree). Hashing the dump means
 * a truncated/corrupt portos-db.sql is detectable, not silently trusted.
 * @param {string} snapshotDataDir - Directory to hash
 * @param {string} manifestPath - Path to write manifest.json
 * @param {string|null} [pgDumpPath=null] - Sibling SQL dump to also hash
 * @param {object} [options] - Dump inventory expectations
 * @param {boolean} [options.allowMissingDump=false] - Only for skipped/failed dumps
 * @param {object} [options.assetConsistency] - The file-and-row consistency this snapshot claims
 * @param {number} [options.cutMs] - Duration of the publication pause after draining
 * @param {number} [options.deltaFiles] - Paths touched during the publication pause
 * @param {number} [options.preCutRecopied] - Suspect files recopied before the publication pause
 * @param {number} [options.referenceTypeConflicts] - Basis paths skipped because of a type conflict
 * @param {{ destPath: string, key: string }} [options.snapshotIndex] - Inventory identity for a managed snapshot
 */
export async function generateManifest(snapshotDataDir, manifestPath, pgDumpPath = null, { allowMissingDump = false, assetConsistency, cutMs, deltaFiles, preCutRecopied, referenceTypeConflicts, exclusions, startedAt, reference, incrementalReason, pgResult, fileOnly, snapshotIndex, directoryCapture } = {}) {
  const entries = await walkTree(snapshotDataDir)
    .catch(err => { throw backupFilesystemFailure('manifest data readdir', err); });
  const files = Object.create(null);
  const links = Object.create(null);
  let hashesReused = 0;
  let filesLinked = 0;
  let filesCopied = 0;

  for (const item of entries) {
    if (item.isDirectory() || isOsMetadataFile(item.name)) continue;
    const filePath = join(item.parentPath, item.name);
    const entry = relative(snapshotDataDir, filePath);
    const info = await lstat(filePath, { bigint: true })
      .catch(err => { throw backupFilesystemFailure('manifest data lstat', err); });
    if (!info.isFile() && !info.isSymbolicLink()) continue;
    if (!isNativeManifestPath(entry)) {
      throw new ServerError('Backup manifest contains an unsupported entry path.', { code: 'BACKUP_MANIFEST_INVALID' });
    }
    if (info.isSymbolicLink()) {
      links[entry] = await hashSnapshotLink(filePath)
        .catch(err => { throw backupFilesystemFailure('manifest link read', err); });
      continue;
    }
    const prior = reference && info.nlink > 1n && info.ino !== 0n
      ? await lstat(join(reference.dataDir, entry), { bigint: true }).catch(() => null) : null;
    if (prior?.isFile() && prior.dev === info.dev && prior.ino === info.ino) {
      filesLinked++;
      const hash = reference.manifest.files[entry];
      if (typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash)) {
        files[entry] = hash;
        hashesReused++;
        continue;
      }
    } else {
      filesCopied++;
    }
    files[entry] = await sha256File(filePath)
      .catch(err => { throw backupFilesystemFailure('manifest data hash', err); });
  }

  if (pgDumpPath) {
    const dumpInfo = await stat(pgDumpPath).catch(err => {
      if (allowMissingDump && err.code === 'ENOENT') return null;
      throw backupFilesystemFailure('manifest dump stat', err);
    });
    if (dumpInfo && !dumpInfo.isFile()) {
      throw new Error('Backup manifest dump stat failed (not a regular file)');
    }
    if (dumpInfo?.isFile()) {
      // Parent-relative key: the dump lives one level ABOVE snapshotDataDir
      // (alongside it, not inside it). A future manifest-verify must not assume
      // every key resolves under snapshotDataDir.
      files[DUMP_KEY] = await sha256File(pgDumpPath)
        .catch(err => { throw backupFilesystemFailure('manifest dump hash', err); });
    }
  }

  const domains = pgResult && !fileOnly ? await legacyDbMetadataDomains(snapshotDataDir, Object.keys(files)) : [];
  const restoreWarning = domains.length
    ? { code: 'BACKUP_LEGACY_DB_METADATA', domains, message: legacyDbMetadataMessage(domains) } : null;
  const identity = directoryCapture && await writeDirectoryIdentities(dirname(manifestPath), snapshotDataDir, entries, directoryCapture)
    .catch(err => { throw backupFilesystemFailure('directory identity sidecar', err); });
  const finishedAt = new Date().toISOString();
  const manifest = {
    ...(identity ? { identity } : {}),
    generatedAt: finishedAt,
    ...(startedAt ? { startedAt, finishedAt } : {}),
    ...(pgResult ? { status: restoreWarning ? 'degraded' : backupStatusForPg(pgResult), restoreWarning } : {}),
    incremental: Boolean(reference), incrementalReason: incrementalReason ?? null,
    filesCopied, filesLinked, hashesReused,
    pathStyle: NATIVE_MANIFEST_PATH_STYLE,
    fileCount: Object.keys(files).length,
    files,
    links,
    ...(assetConsistency ? { assetConsistency } : {}),
    ...(cutMs != null ? { cutMs } : {}),
    ...(deltaFiles != null ? { deltaFiles } : {}),
    ...(preCutRecopied != null ? { preCutRecopied } : {}),
    ...(referenceTypeConflicts != null ? { referenceTypeConflicts } : {}),
    ...(exclusions ? { exclusions } : {}),
  };

  await atomicWrite(manifestPath, manifest, { mode: 0o600, bestEffortMode: true });
  if (snapshotIndex) await recordSnapshotSummary(snapshotIndex.destPath, snapshotIndex.key, manifestPath, manifest);
  console.log(`💾 Backup manifest: ${manifest.fileCount} files`);
  return manifest;
}

/**
 * Get backup state with process-local failure and running projections.
 */
export async function getState() {
  return readBackupState(() => isRunning);
}

export { saveState };

/**
 * Get the next scheduled backup run time from eventScheduler.
 * @returns {string|null} ISO timestamp of next run, or null
 */
export function getNextRunTime() {
  const event = getEvent('backup-daily');
  return event?.nextRunAt ? new Date(event.nextRunAt).toISOString() : null;
}

/**
 * Whether THIS process has a backup snapshot in flight right now, for the
 * system-idle gate. Deliberately reads the in-process `isRunning` flag rather
 * than scanning for an on-disk `.in-progress` marker: that marker is designed
 * to OUTLIVE a crash/PM2 restart so a restore never mistakes a partial
 * snapshot for a complete one, and only the next run converges an orphaned
 * one — gating the updater on its mere existence would block it until then
 * after a single interrupted backup on a drive that might not even be
 * mounted. The gate only needs to know whether restarting would kill a live
 * rsync/pg_dump in this server instance, and `isRunning` answers exactly
 * that, with no I/O and nothing that can fail to read.
 */
export function isBackupInProgress() {
  return isRunning;
}
