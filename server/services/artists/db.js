/** Artist catalog records in the PostgreSQL backend. */
import { createLwwRecordDbBackend } from '../../lib/lwwRecordStore.js';
import { applyArtistPatch, buildArtistRecord, mergeArtistRecord } from './logic.js';
import { mirrorTimestamp } from '../../lib/pgTimestamp.js';
import { toPgJson } from '../../lib/pgJson.js';

/** Insert a validated bundle record only if its identity is unused. */
export async function insertBundleArtist(client, artist) {
  const createdAt = mirrorTimestamp(artist.createdAt, '2000-01-01T00:00:00.000Z');
  const updatedAt = mirrorTimestamp(artist.updatedAt, createdAt);
  const result = await client.query(`INSERT INTO artists (id, name, data, created_at, updated_at, deleted, deleted_at)
    VALUES ($1, $2, $3::jsonb, $4, $5, false, NULL) ON CONFLICT (id) DO NOTHING RETURNING id`,
  [artist.id, artist.name, toPgJson(artist), createdAt, updatedAt]);
  return result.rowCount === 1;
}

export const {
  list: listArtists,
  listIds: listArtistIds,
  get: getArtist,
  create: createArtist,
  update: updateArtist,
  remove: deleteArtist,
  mergeFromSync: mergeArtistsFromSync,
  pruneTombstoned: pruneTombstonedArtists,
} = createLwwRecordDbBackend({
  kind: 'artist',
  table: 'artists',
  idPrefix: 'artist-',
  labelColumn: 'name',
  logLabel: 'music artist',
  emoji: '🎤',
  build: buildArtistRecord,
  applyPatch: applyArtistPatch,
  merge: mergeArtistRecord,
  acceptsTransactionClient: true,
});
