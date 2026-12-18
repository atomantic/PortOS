/** Album catalog records in the PostgreSQL backend. */
import { createLwwRecordDbBackend } from '../../lib/lwwRecordStore.js';
import { applyAlbumPatch, buildAlbumRecord, mergeAlbumRecord } from './logic.js';
import { mirrorTimestamp } from '../../lib/pgTimestamp.js';
import { toPgJson } from '../../lib/pgJson.js';

/** Insert a validated imported album without replacing an existing identity. */
export async function insertBundleAlbum(client, album) {
  const createdAt = mirrorTimestamp(album.createdAt, '2000-01-01T00:00:00.000Z');
  const updatedAt = mirrorTimestamp(album.updatedAt, createdAt);
  const result = await client.query(`INSERT INTO albums (id, title, data, created_at, updated_at, deleted, deleted_at)
    VALUES ($1, $2, $3::jsonb, $4, $5, false, NULL) ON CONFLICT (id) DO NOTHING RETURNING id`,
  [album.id, album.title, toPgJson(album), createdAt, updatedAt]);
  return result.rowCount === 1;
}

export const {
  list: listAlbums,
  listIds: listAlbumIds,
  get: getAlbum,
  create: createAlbum,
  update: updateAlbum,
  remove: deleteAlbum,
  mergeFromSync: mergeAlbumsFromSync,
  pruneTombstoned: pruneTombstonedAlbums,
} = createLwwRecordDbBackend({
  kind: 'album',
  table: 'albums',
  idPrefix: 'album-',
  labelColumn: 'title',
  emoji: '💿',
  build: buildAlbumRecord,
  applyPatch: applyAlbumPatch,
  merge: mergeAlbumRecord,
  acceptsTransactionClient: true,
});
