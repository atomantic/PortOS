/**
 * One-time importer: data/universes/{id}/index.json (collectionStore) →
 * PostgreSQL (`universes` + `universe_runs`), for Phase 3 Create / issue #1014.
 *
 * Universes used to live one-record-per-dir with a type-level index.json holding
 * the cross-record `config.runs[]` log. As of #1014 they live one-row-per-
 * universe in Postgres. On the first PG-backed access (from
 * services/universeBuilder/store.js, BEFORE the boot warm reads any universe),
 * this importer copies each legacy record into `universes` and each run into
 * `universe_runs`.
 *
 * Idempotency / safety (mirrors migrateCreativeDirectorToDB):
 *   - Marker-gated in data/universes.migrated.json so the walk runs once.
 *   - INSERT … ON CONFLICT (id) DO NOTHING — a row already in the table (a
 *     partial prior run, or a record created after the import began) is never
 *     clobbered. The DB row is authoritative once it exists.
 *   - LOSSLESS: each record is copied verbatim into `data` (the live store's
 *     sanitizer runs on read; trimming the runs cap is the live store's job).
 *   - The legacy directory is RENAMED to data/universes.imported (not deleted)
 *     so it remains a recovery source for at least one release, and a re-run
 *     can't re-import stale rows over fresher DB state. Renamed ONLY after all
 *     rows land AND the marker is written — a crash mid-import leaves the dir in
 *     place → next boot retries (ON CONFLICT DO NOTHING makes the retry safe).
 *
 * NOT marker-gated via data/migrations.applied.json: that list is the
 * prompt-replace runner under scripts/migrations/ and runs before the DB gate.
 * This import must run only when Postgres is the confirmed-healthy backend, so
 * it's gated on its own marker and invoked from the backend selector.
 */

import { join } from 'node:path';
import { query } from '../lib/db.js';
import { readLegacyJSON, migrateLegacyCollectionDir } from './legacyImport.js';
import { mirrorTimestamp } from '../lib/pgTimestamp.js';
import { toPgJson } from '../lib/pgJson.js';

const LEGACY_DIRNAME = 'universes';
const IMPORTED_DIRNAME = 'universes.imported';
const MARKER_FILENAME = 'universes.migrated.json';
const RECORD_RE = /^[A-Za-z0-9_-]{1,128}$/;

// One legacy universe record → `universes` row. Verbatim into `data`; the typed
// mirror columns are bind-sanitized so a hand-edited/legacy timestamp or missing
// field can't make the INSERT throw and abort the whole import.
export async function importRecord(record, execute = query) {
  if (!record || typeof record !== 'object' || typeof record.id !== 'string' || !record.id) return null;
  const now = new Date().toISOString();
  const createdAt = mirrorTimestamp(record.createdAt, now);
  const schemaVersion = Number.isInteger(record.schemaVersion) ? record.schemaVersion : 4;
  const result = await execute(
    `INSERT INTO universes (id, name, data, schema_version, ephemeral, created_at, updated_at, deleted, deleted_at)
     VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (id) DO NOTHING`,
    [
      record.id,
      typeof record.name === 'string' ? record.name : '',
      toPgJson(record),
      schemaVersion,
      record.ephemeral === true,
      createdAt,
      mirrorTimestamp(record.updatedAt, createdAt),
      record.deleted === true,
      mirrorTimestamp(record.deletedAt, null),
    ],
  );
  return result.rowCount > 0;
}

export async function importRun(run, execute = query) {
  if (!run || typeof run !== 'object' || typeof run.id !== 'string' || typeof run.universeId !== 'string' || !run.id || !run.universeId) return null;
  const result = await execute(
    `INSERT INTO universe_runs (id, universe_id, collection_id, data, created_at)
     VALUES ($1, $2, $3, $4::jsonb, $5)
     ON CONFLICT (id) DO NOTHING`,
    [
      run.id,
      run.universeId,
      typeof run.collectionId === 'string' ? run.collectionId : null,
      toPgJson(run),
      mirrorTimestamp(run.createdAt, new Date().toISOString()),
    ],
  );
  return result.rowCount > 0;
}

export async function migrateUniversesToDB() {
  return migrateLegacyCollectionDir({
    domain: 'Universes',
    legacyDirname: LEGACY_DIRNAME,
    importedDirname: IMPORTED_DIRNAME,
    markerFilename: MARKER_FILENAME,
    table: 'universes',
    recordPattern: RECORD_RE,
    importRecord,
    freshCounts: { runs: 0 },
    afterRecords: async ({ legacyDir, incomplete }) => {
      // Runs from the type-level index.json `config.runs[]`.
      let runs = 0;
      const typeIndexPath = join(legacyDir, 'index.json');
      const typeIndex = await readLegacyJSON(typeIndexPath);
      if (typeIndex.status === 'invalid' || Array.isArray(typeIndex.value)) incomplete.push(typeIndexPath);
      if (typeIndex.status === 'valid') {
        const legacyRuns = typeIndex.value?.config?.runs;
        if (legacyRuns !== undefined && !Array.isArray(legacyRuns)) incomplete.push(typeIndexPath);
        for (const run of Array.isArray(legacyRuns) ? legacyRuns : []) {
          const inserted = await importRun(run);
          if (inserted === null) incomplete.push(typeIndexPath);
          else if (inserted) runs += 1;
        }
      }
      return { runs };
    },
    formatRenameFailedLog: ({ imported, runs }, err) =>
      `⚠️ universes→DB import: imported ${imported} record(s)/${runs} run(s) but renaming ${LEGACY_DIRNAME} aside failed (${err.message}) — leaving dir, will retry marker next boot`,
    formatImportedLog: ({ imported, runs, skipped }) =>
      `🌍 universes→DB import: imported ${imported} universe(s) + ${runs} run(s) (${skipped} skipped); data/${LEGACY_DIRNAME} renamed to ${IMPORTED_DIRNAME}`,
  });
}
