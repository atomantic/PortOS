/**
 * One-time importer: data/pipeline-series/{id}/index.json (collectionStore) →
 * PostgreSQL (`pipeline_series`), for Phase 3 Create / issue #1015.
 *
 * Series used to live one-record-per-dir. As of #1015 the series RECORD lives
 * one-row-per-series in Postgres. On the first PG-backed access (from
 * services/pipeline/seriesStore/store.js, BEFORE the boot warm reads any
 * series), this importer copies each legacy `index.json` into `pipeline_series`.
 *
 * The series dir ALSO holds a `manuscript-review.json` sibling doc that is
 * `file-primary` (manuscriptReview.js reads/writes it at
 * data/pipeline-series/{id}/manuscript-review.json). So — UNLIKE the universe
 * importer, which renames the whole legacy dir aside — this importer must NOT
 * move the dirs: it would orphan the review siblings the live code still reads
 * from that path. Instead it renames each migrated record's `index.json` to
 * `index.json.imported` IN PLACE, leaving the dir + its review sibling intact,
 * and stamps a type-level marker.
 *
 * Idempotency / safety (mirrors migrateUniversesToDB):
 *   - Marker-gated in data/pipeline-series.migrated.json so the walk runs once.
 *   - INSERT … ON CONFLICT (id) DO NOTHING — a row already in the table is never
 *     clobbered. The DB row is authoritative once it exists.
 *   - LOSSLESS: each record copied verbatim into `data` (the live store's
 *     sanitizer runs on read).
 *   - Each `index.json` is RENAMED to `index.json.imported` (not deleted) so it
 *     remains a recovery source for ≥1 release and a re-run can't re-import
 *     stale rows over fresher DB state. Renamed ONLY after the row lands.
 *   - Marker stamped only after the full walk; a crash mid-import leaves some
 *     index.json in place → next boot retries (ON CONFLICT DO NOTHING makes the
 *     retry safe; an already-renamed record is simply skipped on re-read).
 */

import { query } from '../lib/db.js';
import { migrateLegacyCollectionDir } from './legacyImport.js';
import { mirrorTimestamp } from '../lib/pgTimestamp.js';
import { toPgJson } from '../lib/pgJson.js';

const LEGACY_DIRNAME = 'pipeline-series';
const MARKER_FILENAME = 'pipeline-series.migrated.json';
const RECORD_RE = /^ser-[A-Za-z0-9-]+$/;

// One legacy series record → `pipeline_series` row. Verbatim into `data`; the
// typed mirror columns are bind-sanitized so a hand-edited/legacy value can't
// make the INSERT throw and abort the whole import.
export async function importRecord(record, execute = query) {
  if (!record || typeof record !== 'object' || typeof record.id !== 'string' || !record.id) return null;
  const now = new Date().toISOString();
  const createdAt = mirrorTimestamp(record.createdAt, now);
  const result = await execute(
    `INSERT INTO pipeline_series (id, name, universe_id, writers_room_work_id, data, ephemeral, created_at, updated_at, deleted, deleted_at)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, $10)
     ON CONFLICT (id) DO NOTHING`,
    [
      record.id,
      typeof record.name === 'string' ? record.name : '',
      typeof record.universeId === 'string' && record.universeId ? record.universeId : null,
      typeof record.writersRoomWorkId === 'string' && record.writersRoomWorkId ? record.writersRoomWorkId : null,
      toPgJson(record),
      record.ephemeral === true,
      createdAt,
      mirrorTimestamp(record.updatedAt, createdAt),
      record.deleted === true,
      mirrorTimestamp(record.deletedAt, null),
    ],
  );
  return result.rowCount > 0;
}

export async function migrateSeriesToDB() {
  return migrateLegacyCollectionDir({
    domain: 'Series',
    legacyDirname: LEGACY_DIRNAME,
    markerFilename: MARKER_FILENAME,
    table: 'pipeline_series',
    recordPattern: RECORD_RE,
    importRecord,
    parkEachRecord: true,
    followSymlinks: true,
    formatImportedLog: ({ imported, skipped }) =>
      `🎬 pipeline-series→DB import: imported ${imported} series (${skipped} skipped); index.json renamed aside in place (review siblings kept)`,
  });
}
