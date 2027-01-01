/** Runs a snapshot-only restore rehearsal and publishes the last redacted report beside the backup. */
import { constants } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, realpath, rm, statfs } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { newScratchDbName, SCRATCH_DB_PATTERN } from '../../../scripts/rehearsal-scratch-db.js';
import { POOL_CONFIG } from '../../lib/db.js';
import { PATHS } from '../../lib/paths.js';
import { ServerError } from '../../lib/errorHandler.js';
import { isPathAtOrInsideDir } from '../../lib/pathContainment.js';
import { inspectDatabaseDump, prepareDatabaseReplay } from '../backupDatabaseDump.js';
import {
  DEFAULT_EXCLUDES, OS_METADATA_RSYNC_EXCLUDES, RESTORE_CREDENTIAL_RSYNC_EXCLUDES, RESTORE_PRESERVED_RSYNC_EXCLUDES,
} from './excludes.js';
import { REHEARSAL_DB_MAJOR, prepareRehearsalDb, rehearseDatabase, sweepRehearsalDbs } from './rehearsalDb.js';
import { presentRehearsalReport, REHEARSAL_ERRORS, saveRehearsalReport, snapshotExclusionsSchema } from './rehearsalReport.js';
import { runRsync } from './rsync.js';
import { DUMP_KEY, hashSnapshotLink, manifestDataEntries } from './manifest.js';
import {
  assertExplicitSnapshotSourceSafe, assertSnapshotRestorable, resolveSnapshotPath, withSnapshotRead,
} from './snapshots.js';

const CHECKS = ['manifest', 'assetSample', 'rsyncDryRun', 'dbReplay', 'schemaSmoke'];
const FILE_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
let active;

function refuseTarget() {
  throw new ServerError('Restore rehearsal refused a target overlapping the live installation or backup.', {
    status: 409, code: 'REHEARSAL_UNSAFE_TARGET',
  });
}

const overlap = (a, b) => isPathAtOrInsideDir(a, b) || isPathAtOrInsideDir(b, a);

async function openRegularFile(path, root, { allowLinks = true } = {}) {
  const canonical = await realpath(path);
  if ((!allowLinks && canonical !== path) || !isPathAtOrInsideDir(root, canonical)) throw new Error('File is outside the snapshot');
  const file = await open(canonical, FILE_FLAGS);
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new Error('File is not regular');
    return { file, size: info.size };
  } catch (error) {
    await file.close();
    throw error;
  }
}

function failure(code) {
  throw Object.assign(new Error(REHEARSAL_ERRORS[code]), { code });
}

async function verifyAssets(selected, report, dataDir, signal) {
  for (const { filePath, expectedHash, kind } of selected) {
    signal.throwIfAborted();
    report.sampledCount += 1;
    if (kind === 'link') {
      const parent = dirname(filePath);
      if (await realpath(parent) !== parent) failure('asset_unreadable');
      if (await hashSnapshotLink(filePath) !== expectedHash) failure('asset_checksum_mismatch');
      continue;
    }
    const { file } = await openRegularFile(filePath, dataDir, { allowLinks: kind === 'legacy-file' }).catch(error => {
      if (error.code === 'ENOENT') failure('asset_missing');
      throw error;
    });
    try {
      const hash = createHash('sha256');
      for await (const chunk of file.createReadStream({ signal })) hash.update(chunk);
      if (hash.digest('hex') !== expectedHash) {
        failure('asset_checksum_mismatch');
      }
    } finally {
      await file.close();
    }
  }
}

async function readManifest(snapshotDir, dataDir, report, signal) {
  const { file } = await openRegularFile(join(snapshotDir, 'manifest.json'), snapshotDir);
  try {
    const manifest = JSON.parse(await file.readFile({ encoding: 'utf8', signal }));
    const entries = await manifestDataEntries(manifest, dataDir, null, () => false);
    if (!entries) failure('manifest_invalid');
    if (entries.skippedLinkDescendants) {
      console.log(`ℹ️ Backup rehearsal skipped ${entries.skippedLinkDescendants} historical manifest entries under symbolic links`);
    }
    report.totalManifestFiles = entries.dataPaths.size;
    const exclusions = snapshotExclusionsSchema.safeParse(manifest.exclusions);
    if (exclusions.success) Object.assign(report, exclusions.data);
    return { ...entries, expectedHash: manifest.files[DUMP_KEY] };
  } finally {
    await file.close();
  }
}

async function stageDump(snapshotDir, stagingDir, expectedHash, signal) {
  if (!expectedHash) failure('dump_checksum_missing');
  const { file, size } = await openRegularFile(join(snapshotDir, 'portos-db.sql'), snapshotDir);
  const spoolPath = join(stagingDir, 'dump.sql');
  try {
    const { bsize, bavail } = await statfs(stagingDir);
    if (bsize * bavail < size * 2) failure('staging_space');
    const dump = await inspectDatabaseDump(null, {
      inputStream: file.createReadStream({ signal }), spoolTo: spoolPath,
      omitVersionDirectives: true, rejectPsqlCommands: true, rejectTransactionControl: true, targetServerMajor: REHEARSAL_DB_MAJOR,
    });
    if (!dump.replayScanSafe) failure('dump_unsupported');
    if (!dump.complete || dump.missingTables.length) failure('dump_incomplete');
    if (dump.sha256 !== expectedHash) failure('dump_checksum_mismatch');
    return dump;
  } finally {
    await file.close();
  }
}

async function runChecks({ snapshotId, snapshotDir, stagingPath, database, signal, onProgress }) {
  const report = {
    snapshotId, startedAt: new Date().toISOString(), status: 'passed', cleanupStatus: 'cleaned',
    checks: Object.fromEntries(CHECKS.map(key => [key, 'skipped'])),
    sampledCount: 0, totalManifestFiles: 0, excludedDirs: DEFAULT_EXCLUDES.map(({ path }) => path),
    customExcludeCount: null, rowCounts: null, errors: [], warnings: [],
  };
  let stagingDir;
  const check = async (key, fallback, operation, { markPassed = true } = {}) => {
    signal.throwIfAborted();
    onProgress(key);
    try {
      const result = await operation();
      signal.throwIfAborted();
      if (markPassed) report.checks[key] = 'passed';
      return result;
    } catch (error) {
      signal.throwIfAborted();
      report.checks[key] = 'failed';
      report.errors.push(Object.hasOwn(REHEARSAL_ERRORS, error?.code) ? error.code : fallback);
      return null;
    }
  };

  try {
    signal.throwIfAborted();
    const dataDir = join(snapshotDir, 'data');
    if (!(await lstat(dataDir)).isDirectory()) failure('preflight_failed');
    const manifest = await check('manifest', 'manifest_invalid', () => readManifest(snapshotDir, dataDir, report, signal), { markPassed: false });
    if (manifest) {
      if (report.customExcludeCount === null) report.warnings.push('legacy_exclusions');
      await mkdir(stagingPath, { mode: 0o700 });
      stagingDir = stagingPath;
      const dump = await check('manifest', 'dump_unreadable', () => stageDump(snapshotDir, stagingDir, manifest.expectedHash, signal));
      await check('assetSample', 'asset_unreadable', () => verifyAssets(manifest.selected, report, dataDir, signal));
      await check('rsyncDryRun', 'rsync_failed', async () => {
        const target = join(stagingDir, 'files');
        await mkdir(target);
        await runRsync(dataDir, target, ['--dry-run', ...OS_METADATA_RSYNC_EXCLUDES, ...RESTORE_PRESERVED_RSYNC_EXCLUDES,
          ...RESTORE_CREDENTIAL_RSYNC_EXCLUDES], { signal, collectChanges: false });
      });
      if (dump) {
        const replay = await check('dbReplay', 'replay_failed', async () => {
          let pulled = false;
          const engine = await prepareRehearsalDb(dirname(PATHS.data), {
            signal,
            onPull: () => { pulled = true; onProgress('databaseImage'); },
          });
          if (pulled) onProgress('dbReplay');
          if (engine.error) failure(engine.error);
          if (!await sweepRehearsalDbs(engine)) report.warnings.push('orphan_cleanup_failed');
          const replayPath = await prepareDatabaseReplay(join(stagingDir, 'dump.sql'), dump.extensionMetadata, { signal });
          const outcome = await rehearseDatabase(engine, {
            database, replayPath, sizeBytes: dump.sizeBytes, signal,
            onReplay: () => { report.checks.dbReplay = 'passed'; onProgress('schemaSmoke'); },
            onCleanup: cleaned => { if (!cleaned) report.cleanupStatus = 'failed'; },
          });
          if (outcome.error && outcome.error !== 'smoke_failed') failure(outcome.error);
          return outcome;
        });
        if (replay?.error) {
          report.checks.schemaSmoke = 'failed';
          report.errors.push(replay.error);
        } else if (replay) {
          report.checks.schemaSmoke = 'passed';
          report.rowCounts = replay.rowCounts;
        }
      }
    }
  } catch (error) {
    if (!signal.aborted) report.errors.push(Object.hasOwn(REHEARSAL_ERRORS, error?.code) ? error.code : 'preflight_failed');
  } finally {
    onProgress('cleanup');
    if (stagingDir) {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => { report.cleanupStatus = 'failed'; });
    }
  }
  if (report.cleanupStatus === 'failed') report.errors.push('cleanup_failed');
  report.status = signal.aborted ? 'canceled' : report.errors.length ? 'failed' : 'passed';
  report.completedAt = new Date().toISOString();
  await saveRehearsalReport(snapshotDir, report).catch(() => report.warnings.push('report_not_saved'));
  return presentRehearsalReport(report);
}

export function startRestoreRehearsal(destPath, snapshotId, { source, onProgress }) {
  if (active) throw new ServerError('A restore rehearsal is already running.', { status: 409, code: 'REHEARSAL_BUSY' });
  const resolved = resolveSnapshotPath(destPath, snapshotId, source);
  const run = { id: randomUUID(), snapshotId, controller: new AbortController() };
  active = run;
  const { signal } = run.controller;
  const progress = stage => onProgress({ type: 'progress', runId: run.id, stage });
  const completion = (async () => {
    progress('preflight');
    await assertExplicitSnapshotSourceSafe({ ...resolved, explicitSource: true }, snapshotId);
    return withSnapshotRead(resolved.snapshotDir, snapshotId, async () => {
      await assertSnapshotRestorable(resolved.snapshotDir, snapshotId, resolved.currentSource);
      const snapshotDir = await realpath(resolved.snapshotDir).catch(() => null);
      if (!snapshotDir) throw new ServerError('Snapshot directory is unavailable.', { status: 404, code: 'SNAPSHOT_NOT_FOUND' });
      const [liveData, tempRoot] = await Promise.all([
        realpath(PATHS.data).catch(error => error.code === 'ENOENT' ? PATHS.data : Promise.reject(error)),
        realpath(tmpdir()),
      ]);
      const database = newScratchDbName();
      const stagingPath = join(tempRoot, `portos-restore-rehearsal-${run.id}`);
      if (!SCRATCH_DB_PATTERN.test(database) || database === POOL_CONFIG.database
          || overlap(liveData, snapshotDir) || overlap(liveData, stagingPath) || overlap(snapshotDir, stagingPath)
          || isPathAtOrInsideDir(liveData, tempRoot)) refuseTarget();
      return runChecks({ snapshotId, snapshotDir, stagingPath, database, signal, onProgress: progress });
    });
  })().finally(() => { active = null; });
  return { completion, cancel: () => run.controller.abort() };
}

export function cancelRestoreRehearsal(snapshotId, runId) {
  if (active?.id !== runId || active.snapshotId !== snapshotId) return false;
  active.controller.abort();
  return true;
}
