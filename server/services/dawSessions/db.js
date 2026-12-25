/** Persist machine-local DAW sessions in PostgreSQL, locking each row during mutation. */
import { createLwwRecordDbBackend } from '../../lib/lwwRecordStore.js';
import { query } from '../../lib/db.js';
import { ServerError } from '../../lib/errorHandler.js';
import { toPgJson } from '../../lib/pgJson.js';
import { applySessionPatch, buildSession, normalizeSessionRecord } from './logic.js';

export const { list, get, create, createIfAbsent, update, remove } = createLwwRecordDbBackend({
  kind: 'DAW session', table: 'daw_sessions', idPrefix: 'daw-', labelColumn: 'title',
  orderBy: 'created_at', emoji: '🎛️', build: buildSession, applyPatch: applySessionPatch,
  sanitize: normalizeSessionRecord, sanitizeOnRead: true,
  acceptsTransactionClient: true,
});

const LANE_KINDS_SQL = `COALESCE(
  (
    SELECT array_agg(kind ORDER BY first_ord)
    FROM (
      SELECT elem->>'kind' AS kind, MIN(ord) AS first_ord
      FROM jsonb_array_elements(
        CASE WHEN jsonb_typeof(data->'lanes') = 'array' THEN data->'lanes' ELSE '[]'::jsonb END
      ) WITH ORDINALITY AS t(elem, ord)
      GROUP BY elem->>'kind'
    ) AS lane_kinds
  ),
  ARRAY[]::text[]
)`;

/**
 * Summary projection read in SQL: pulls only the 10 sessionSummary() metadata fields
 * so large lane, clip, code, and bounce payloads never leave PostgreSQL.
 * When includeDeleted is true, reads live summaries and tombstone flags in one snapshot
 * and skips JSONB extraction for deleted rows.
 */
export async function listSummaries({ includeDeleted = false } = {}) {
  const { rows } = await query(
    includeDeleted
      ? `SELECT id,
                deleted,
                CASE WHEN deleted THEN NULL ELSE title END AS title,
                CASE WHEN deleted THEN FALSE ELSE (data ? 'trackId') END AS "hasTrackId",
                CASE WHEN deleted THEN NULL ELSE (data->>'trackId') END AS "trackId",
                CASE WHEN deleted THEN NULL ELSE (data->'bpm') END AS bpm,
                CASE WHEN deleted THEN NULL ELSE (data->'bars') END AS bars,
                CASE WHEN deleted THEN NULL ELSE (data->'timeSignature') END AS "timeSignature",
                CASE WHEN deleted THEN 0
                     WHEN jsonb_typeof(data->'lanes') = 'array' THEN jsonb_array_length(data->'lanes')
                     ELSE 0 END AS "laneCount",
                CASE WHEN deleted THEN ARRAY[]::text[] ELSE ${LANE_KINDS_SQL} END AS kinds,
                CASE WHEN deleted THEN NULL ELSE COALESCE(data->>'createdAt', to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) END AS "createdAt",
                CASE WHEN deleted THEN NULL ELSE COALESCE(data->>'updatedAt', to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) END AS "updatedAt"
           FROM daw_sessions ORDER BY created_at ASC`
      : `SELECT id,
                title,
                data ? 'trackId' AS "hasTrackId",
                data->>'trackId' AS "trackId",
                data->'bpm' AS bpm,
                data->'bars' AS bars,
                data->'timeSignature' AS "timeSignature",
                CASE WHEN jsonb_typeof(data->'lanes') = 'array' THEN jsonb_array_length(data->'lanes') ELSE 0 END AS "laneCount",
                ${LANE_KINDS_SQL} AS kinds,
                COALESCE(data->>'createdAt', to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) AS "createdAt",
                COALESCE(data->>'updatedAt', to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) AS "updatedAt"
           FROM daw_sessions WHERE deleted = FALSE ORDER BY created_at ASC`,
  );
  return rows.map(({ hasTrackId, trackId, deleted, ...row }) => {
    if (includeDeleted && deleted) return { id: row.id, deleted: true };
    const summary = {
      id: row.id,
      title: row.title,
      trackId: hasTrackId ? trackId : undefined,
      bpm: row.bpm,
      bars: row.bars,
      timeSignature: row.timeSignature,
      laneCount: row.laneCount,
      kinds: row.kinds,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
    return includeDeleted ? { ...summary, deleted: false } : summary;
  });
}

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
