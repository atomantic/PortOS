/** Track catalog records in the PostgreSQL backend. */
import { createLwwRecordDbBackend } from '../../lib/lwwRecordStore.js';
import { query } from '../../lib/db.js';
import { toPgJson } from '../../lib/pgJson.js';
import { applyTrackPatch, buildTrackRecord, mergeTrackRecord, sanitizeTrack, summarizeTrack, TRACK_SEARCH_LYRICS_MAX } from './logic.js';

/**
 * Insert an imported project's track under its installation-scoped id, without replacing an existing
 * one. False when the id already holds anything but the same live audio.
 */
export async function insertBundleTrack(client, { id, title, audioFilename }, timestamp) {
  const record = buildTrackRecord({ title, audioFilename }, { id, now: timestamp });
  const inserted = await client.query(`INSERT INTO tracks (id, title, data, created_at, updated_at, deleted, deleted_at)
    VALUES ($1, $2, $3::jsonb, $4, $4, FALSE, NULL) ON CONFLICT (id) DO NOTHING RETURNING id`, [id, record.title, toPgJson(record), timestamp]);
  if (inserted.rowCount === 1) return { created: true, ok: true };
  const existing = (await client.query('SELECT data, deleted FROM tracks WHERE id = $1', [id])).rows[0];
  return { created: false, ok: !!existing && !existing.deleted && existing.data?.audioFilename === audioFilename };
}

export const {
  list: listTracks,
  listIds: listTrackIds,
  get: getTrack,
  create: createTrack,
  update: updateTrack,
  remove: deleteTrack,
  mergeFromSync: mergeTracksFromSync,
  pruneTombstoned: pruneTombstonedTracks,
} = createLwwRecordDbBackend({
  kind: 'track',
  clearOnLocalWrite: ['bundledByPeerId'],
  table: 'tracks',
  idPrefix: 'track-',
  labelColumn: 'title',
  orderBy: 'created_at',
  emoji: '🎵',
  build: buildTrackRecord,
  applyPatch: applyTrackPatch,
  merge: mergeTrackRecord,
  sanitize: sanitizeTrack,
  acceptsTransactionClient: true,
  // Backfill additive fields such as renders when reading legacy rows.
  sanitizeOnRead: true,
  // Lock tracks during membership reconciliation. Album lists remain unlocked.
  lockListInTransaction: true,
});

/**
 * Picker projection read in SQL: pulls six JSONB keys instead of the whole
 * record, so the take history and lyrics never leave the database. `engine`
 * rides along only because the duration cap depends on it.
 */
export async function listTrackSummaries() {
  const { rows } = await query(
    `SELECT id, title,
            data->>'artist' AS artist,
            data->>'engine' AS engine,
            data->'durationSec' AS "durationSec",
            data->>'audioFilename' AS "audioFilename",
            COALESCE(data->>'createdAt', to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) AS "createdAt"
       FROM tracks WHERE deleted = FALSE ORDER BY created_at ASC`,
  );
  return rows.map(summarizeTrack).filter(Boolean);
}

/** ⌘K projection: the summary fields plus the first lyric characters, never the take history. */
export async function listTrackSearchRows() {
  const { rows } = await query(
    `SELECT id, title,
            data->>'artist' AS artist,
            LEFT(data->>'lyrics', $1) AS lyrics,
            COALESCE(data->>'createdAt', to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) AS "createdAt"
       FROM tracks WHERE deleted = FALSE ORDER BY created_at ASC`,
    [TRACK_SEARCH_LYRICS_MAX],
  );
  return rows.map(row => ({ ...row, artist: row.artist ?? '', lyrics: row.lyrics ?? '' }));
}
