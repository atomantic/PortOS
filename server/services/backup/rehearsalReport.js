/**
 * Redacted restore rehearsal reports stored beside their snapshot, outside the live data tree.
 *
 * Storage: snapshot-local JSON. Reports travel with the backup and are removed with it.
 * Only fixed diagnostics, timestamps, and aggregate counts are persisted.
 */
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from '../../lib/schema/index.js';
import { atomicWrite } from '../../lib/fileCore.js';
import { SNAPSHOT_EXCLUDED_TABLE_DATA } from '../backupDatabaseDump.js';
import { DEFAULT_EXCLUDES } from './excludes.js';

const REPORT_FILE = 'restore-rehearsal.json';
const MAX_REPORT_BYTES = 32 * 1024;
const counts = z.number().int().nonnegative();
const result = z.enum(['passed', 'failed', 'skipped']);
const defaultPaths = DEFAULT_EXCLUDES.map(({ path }) => path);

export const REHEARSAL_ERRORS = Object.freeze({
  manifest_invalid: 'The snapshot is missing a readable, valid checksum manifest.',
  dump_checksum_missing: 'The manifest has no SHA-256 checksum for the PostgreSQL dump.',
  dump_unreadable: 'The PostgreSQL dump could not be read or staged.',
  dump_checksum_mismatch: 'The PostgreSQL dump SHA-256 differs from its manifest.',
  dump_incomplete: 'The PostgreSQL dump is truncated or missing required tables.',
  dump_unsupported: 'The dump contains unsupported SQL syntax or psql commands.',
  staging_space: 'Free more disk space in the system temporary directory for two copies of the SQL dump.',
  docker_unavailable: 'Start a local Docker engine in Linux container mode and try again.',
  docker_image_missing: 'The pinned PortOS PostgreSQL image was not available. Run the rehearsal again to download it.',
  docker_image_download_failed: 'The PostgreSQL image could not be downloaded. Check the internet connection and try again.',
  docker_image_wrong_os: 'The PostgreSQL image on this machine is not a Linux image, so the rehearsal cannot run it.',
  scratch_space: 'The SQL dump exceeds the capacity of the 2 GiB scratch database filesystem.',
  scratch_unavailable: 'The isolated PostgreSQL server could not start.',
  scratch_template: 'The isolated PostgreSQL template could not load the vector and pgcrypto extensions.',
  scratch_createdb: 'The isolated PostgreSQL role could not create its scratch database.',
  replay_failed: 'PostgreSQL did not complete the single-transaction replay in the scratch database.',
  smoke_failed: 'The scratch database failed its required table, vector, or aggregate count checks.',
  asset_missing: 'A file listed in the manifest is missing from the snapshot.',
  asset_unreadable: 'A file could not be read safely within the snapshot.',
  asset_checksum_mismatch: 'A file SHA-256 differs from its manifest.',
  rsync_failed: 'The file transfer dry run failed. Check that rsync is installed and the snapshot is readable.',
  cleanup_failed: 'Scratch cleanup could not be verified.',
  preflight_failed: 'The snapshot or temporary directory could not be opened.',
});

export const REHEARSAL_WARNINGS = Object.freeze({
  legacy_exclusions: 'This snapshot did not record its file exclusions. The list shows current defaults for reference.',
  orphan_cleanup_failed: 'Some earlier scratch containers could not be removed.',
  report_not_saved: 'The rehearsal finished, but the report could not be saved on the backup destination.',
});

export const snapshotExclusionsSchema = z.object({
  excludedDirs: z.array(z.enum(defaultPaths)).max(defaultPaths.length),
  customExcludeCount: counts,
});

const reportSchema = z.object({
  snapshotId: z.string(),
  startedAt: z.string().datetime(),
  completedAt: z.string().datetime(),
  status: z.enum(['passed', 'failed', 'canceled']),
  checks: z.object({ manifest: result, dbReplay: result, schemaSmoke: result, assetSample: result, rsyncDryRun: result }),
  sampledCount: counts,
  totalManifestFiles: counts,
  excludedDirs: snapshotExclusionsSchema.shape.excludedDirs,
  customExcludeCount: counts.nullable(),
  cleanupStatus: z.enum(['cleaned', 'failed']),
  rowCounts: z.object({ memories: counts, memory_links: counts }).nullable(),
  errors: z.array(z.enum(Object.keys(REHEARSAL_ERRORS))).max(Object.keys(REHEARSAL_ERRORS).length),
  warnings: z.array(z.enum(Object.keys(REHEARSAL_WARNINGS))).max(Object.keys(REHEARSAL_WARNINGS).length),
});

export const presentRehearsalReport = report => ({
  ...report,
  excludedTableData: SNAPSHOT_EXCLUDED_TABLE_DATA,
  errors: report.errors.map(code => ({ code, message: REHEARSAL_ERRORS[code] })),
  warnings: report.warnings.map(code => ({ code, message: REHEARSAL_WARNINGS[code] })),
});

export const saveRehearsalReport = (snapshotDir, report) =>
  atomicWrite(join(snapshotDir, REPORT_FILE), reportSchema.parse(report), { mode: 0o600, bestEffortMode: true });

export async function readRehearsalReport(snapshotDir, snapshotId) {
  const path = join(snapshotDir, REPORT_FILE);
  let file;
  try {
    if (!(await lstat(path)).isFile()) return null;
    file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    if (!(await file.stat()).isFile()) return null;
    const buffer = Buffer.alloc(MAX_REPORT_BYTES + 1);
    const { bytesRead } = await file.read(buffer);
    if (bytesRead > MAX_REPORT_BYTES) return null;
    const result = reportSchema.safeParse(JSON.parse(buffer.toString('utf8', 0, bytesRead)));
    return result.success && result.data.snapshotId === snapshotId ? presentRehearsalReport(result.data) : null;
  } catch {
    return null;
  } finally {
    await file?.close().catch(() => {});
  }
}
