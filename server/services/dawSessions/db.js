/** Persist machine-local DAW sessions in PostgreSQL, locking each row during mutation. */
import { createLwwRecordDbBackend } from '../../lib/lwwRecordStore.js';
import { ServerError } from '../../lib/errorHandler.js';
import { toPgJson } from '../../lib/pgJson.js';
import { applySessionPatch, buildSession } from './logic.js';

export const { list, get, create, createIfAbsent, update, remove } = createLwwRecordDbBackend({
  kind: 'DAW session', table: 'daw_sessions', idPrefix: 'daw-', labelColumn: 'title',
  orderBy: 'created_at', emoji: '🎛️', build: buildSession, applyPatch: applySessionPatch,
  acceptsTransactionClient: true,
});

/** Insert a stable import identity only inside the caller's music transaction. */
export async function createImported(input, { client, id, archiveSha256, instanceId, artworkProvenance = [], portability = null }) {
  if (!client || !/^daw-[0-9a-f-]+$/.test(id) || !/^[a-f0-9]{64}$/.test(archiveSha256) || !instanceId) {
    throw new ServerError('Invalid DAW import identity', { status: 409, code: 'DAW_BUNDLE_CONFLICT' });
  }
  const now = new Date().toISOString();
  const record = { ...buildSession(input, { id, now }), bundleImport: { archiveSha256, instanceId, ...(artworkProvenance.length ? { artworkProvenance } : {}), ...(portability ? { sourcePortability: portability } : {}) } };
  const result = await client.query(
    `INSERT INTO daw_sessions (id, title, data, created_at, updated_at, deleted, deleted_at)
     VALUES ($1, $2, $3::jsonb, $4, $4, FALSE, NULL) ON CONFLICT (id) DO NOTHING`,
    [id, record.title, toPgJson(record), now],
  );
  if (result.rowCount !== 1) throw new ServerError('DAW import identity already exists', { status: 409, code: 'DAW_BUNDLE_CONFLICT' });
  return record;
}
