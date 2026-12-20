/** Track catalog records in the PostgreSQL backend. */
import { createLwwRecordDbBackend } from '../../lib/lwwRecordStore.js';
import { query } from '../../lib/db.js';
import { applyTrackPatch, buildTrackRecord, mergeTrackRecord, sanitizeTrack, summarizeTrack, TRACK_SEARCH_LYRICS_MAX } from './logic.js';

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
