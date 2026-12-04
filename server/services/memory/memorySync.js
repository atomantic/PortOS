/**
 * Memory Federation Sync Service
 *
 * Enables memory synchronization between PortOS instances via the
 * commit-ordered federation change feed (`sync_feed`, #8315). Peers pull
 * changes since their last known feed position.
 *
 * Sync Protocol:
 *   1. Every committed memory change gets a feed position, drawn AT COMMIT
 *      (server/lib/db/schema/syncFeed.js) — never the write-time
 *      sync_sequence, which a late-committing transaction could land below a
 *      cursor a peer already advanced past
 *   2. Peers request GET /api/memory/sync?since={lastPosition}&limit=100
 *   3. Response includes memories changed since that position + the max position
 *   4. Peer stores the max position and uses it for the next poll. A legacy
 *      sync_sequence cursor is below every position, so it replays the stream
 *   5. Conflict resolution: last-writer-wins by updated_at timestamp
 *
 * Peers advertising tombstoneVersion=1 also receive purge markers on that cursor.
 * Relationship data and revision history are instance-local.
 */

import { PLATFORM_SCHEMA_VERSIONS } from '../../lib/schemaVersions/platform.js';
import { ServerError } from '../../lib/errorHandler.js';
import { query, withTransaction, arrayToPgvector, pgvectorToArray } from '../../lib/db.js';
import { canFederate, federatedRow, exclusionParams, lockPurgeMarkers, applyDeletions } from './federatedPurge.js';
import { memorySyncDeletedIdsSchema, syncMemoryItemSchema } from '../../lib/memoryValidation.js';
import { dedupeByKey } from '../../lib/arrayUtils.js';

/**
 * Get memories changed since a given feed position.
 * Used by peers to pull incremental updates.
 *
 * @param {string} sinceSequence - Return changes after this feed position (string to avoid BigInt precision loss)
 * @param {number} limit - Max records to return per batch
 * @param {number} schemaVersion - Receiver's memory-history version
 * @param {boolean} includeDeleted - Receiver can consume pages containing only purge markers
 * @returns {Promise<{memories: Array, deletedIds?: Array, maxSequence: string, hasMore: boolean}>}
 */
export async function getChangesSince(sinceSequence = '0', limit = 100, schemaVersion = 0, includeDeleted = false) {
  if (schemaVersion > PLATFORM_SCHEMA_VERSIONS.memoryHistory) {
    throw new ServerError('Unsupported memory schema version', { status: 409 });
  }
  // Fetch limit+1 rows to detect whether more records exist beyond this batch
  const result = await query(
    `SELECT COALESCE(m.id, t.id) AS id, t.deleted_at, m.version, m.type, m.content, m.summary, m.category, m.tags,
            m.embedding, m.embedding_model, m.confidence, m.importance,
            m.status, m.source_task_id, m.source_agent_id, m.source_app_id,
            m.expires_at, m.created_at, m.updated_at, m.origin_instance_id,
            f.position::text AS feed_position
     FROM sync_feed f
     LEFT JOIN memories m ON f.stream = 'memories' AND m.sync_sequence = f.row_sequence
     LEFT JOIN memory_tombstones t ON f.stream = 'memory_tombstones' AND t.sync_sequence = f.row_sequence
     WHERE f.stream IN ('memories', 'memory_tombstones') AND f.position > $1
       AND ((m.id IS NOT NULL AND ${federatedRow('m', 3)}) OR ($5 AND t.id IS NOT NULL))
     ORDER BY f.position ASC
     LIMIT $2`,
    [sinceSequence, limit + 1, ...exclusionParams, includeDeleted]
  );

  const hasMore = result.rows.length > limit;
  const rows = hasMore ? result.rows.slice(0, limit) : result.rows;

  // access_count and last_accessed are instance-local read stats,
  // not replicated — omitted from sync payload intentionally.
  const memories = rows.filter(row => !row.deleted_at).map(row => ({
    id: row.id,
    ...(schemaVersion === PLATFORM_SCHEMA_VERSIONS.memoryHistory ? { version: row.version } : {}),
    type: row.type,
    content: row.content,
    summary: row.summary,
    category: row.category,
    tags: row.tags || [],
    embedding: pgvectorToArray(row.embedding),
    embeddingModel: row.embedding_model,
    confidence: row.confidence,
    importance: row.importance,
    status: row.status,
    sourceTaskId: row.source_task_id,
    sourceAgentId: row.source_agent_id,
    sourceAppId: row.source_app_id,
    expiresAt: row.expires_at?.toISOString() ?? null,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    syncSequence: row.feed_position,
    originInstanceId: row.origin_instance_id
  }));

  const maxSequence = rows.at(-1)?.feed_position ?? sinceSequence;
  const page = { memories, maxSequence, hasMore, ...(schemaVersion ? { schemaVersion } : {}) };
  if (includeDeleted) page.deletedIds = rows.filter(row => row.deleted_at).map(row => ({ id: row.id, deletedAt: row.deleted_at.toISOString() }));
  return page;
}

/**
 * Apply incoming changes from a remote peer.
 * Uses last-writer-wins conflict resolution based on updated_at.
 * Batches inserts (100 per query) to reduce round-trips and lock time.
 *
 * @param {Array} incomingMemories - Array of memory objects from remote peer
 * @param {number} schemaVersion - Sender's memory-history version
 * @param {Array} deletedIds - Optional deletion markers from a capable sender
 * @returns {Promise<{inserted: number, updated: number, skipped: number, invalid?: number, deleted?: number}>}
 *   inserted - new rows created
 *   updated  - existing rows replaced (remote was newer)
 *   skipped  - rows not written: lost last-writer-wins, shadowed by a purge,
 *              local-only, or invalid
 *   invalid  - the part of `skipped` that failed `syncMemoryItemSchema`
 *              (present only when non-zero)
 */
export async function applyRemoteChanges(incomingMemories, schemaVersion = 0, deletedIds = []) {
  if (!Number.isInteger(schemaVersion) || schemaVersion < 0 || schemaVersion > PLATFORM_SCHEMA_VERSIONS.memoryHistory) {
    throw new ServerError('Unsupported memory schema version', { status: 409 });
  }
  // Never import a peer's revision counter into the local history PK. The
  // trigger snapshots the local text and increments our counter on replacement.

  const markers = memorySyncDeletedIdsSchema.parse(deletedIds);
  if (!markers.length && incomingMemories.length === 0) return { inserted: 0, updated: 0, skipped: 0 };

  // The peer may be a compromised machine and these rows become prompt-eligible,
  // so each one is bounded by the sync row schema before anything reads it. A
  // bad row is dropped on its own, never thrown: failing the page would leave
  // the caller's cursor below it, re-pulling the same bad row forever.
  const valid = [];
  for (const row of incomingMemories) {
    const parsed = syncMemoryItemSchema.safeParse(row);
    if (parsed.success) valid.push(parsed.data);
  }
  const invalid = incomingMemories.length - valid.length;

  const COLS = 18;
  const BATCH_SIZE = 100;

  // Collapse duplicate ids BEFORE batching (see `dedupeByKey` for why a
  // multi-row upsert cannot carry a repeated conflict key). This runs inside a
  // transaction, so one repeated id anywhere in a peer's payload would roll back
  // the ENTIRE apply, not just its batch — and the rows arrive from a remote
  // peer, so uniqueness is not ours to assume.
  //
  // The survivor is the newest copy by `updated_at`, not simply the last one:
  // that is the winner the ON CONFLICT clause's last-writer-wins rule picks when
  // the same duplicates arrive in separate batches, so how a peer happened to
  // order its payload can't change the outcome. Ties keep the first copy, matching
  // the SQL's strict `>` (an equal clock is not a newer write). `updatedAt` is a
  // schema-checked instant here, so it always parses.
  const lwwClock = (mem) => Date.parse(mem.updatedAt);
  const deduped = dedupeByKey(
    valid.filter(mem => canFederate(mem.sourceAgentId, mem.tags)),
    (mem) => mem.id.toLowerCase(),
    (held, next) => (lwwClock(held) >= lwwClock(next) ? held : next),
  );
  // A collapsed duplicate lost last-writer-wins and an invalid or local-only row
  // was never eligible; all count as `skipped`, so the three tallies still sum
  // to what the peer sent.
  const collapsed = incomingMemories.length - deduped.length;

  const { inserted, updated, skipped, purges } = await withTransaction(async (client) => {
    await lockPurgeMarkers(client);
    const purges = markers.length ? await applyDeletions(client, markers) : [];
    const { rows: shadowed } = await client.query(
      `SELECT incoming.id FROM unnest($1::text[], $2::timestamptz[]) AS incoming(id, updated_at)
       JOIN memory_tombstones t ON t.id = incoming.id::uuid AND t.deleted_at >= incoming.updated_at`,
      [deduped.map(mem => mem.id), deduped.map(mem => mem.updatedAt)]
    );
    const purgedIds = new Set(shadowed.map(row => row.id));
    const live = deduped.filter(mem => !purgedIds.has(mem.id));
    let inserted = 0;
    let updated = 0;
    let skipped = collapsed + deduped.length - live.length;

    for (let i = 0; i < live.length; i += BATCH_SIZE) {
      const batch = live.slice(i, i + BATCH_SIZE);
      const values = [];
      const params = [];

      batch.forEach((mem, idx) => {
        const base = idx * COLS;
        values.push(`(${Array.from({length: COLS}, (_, j) => `$${base + j + 1}`).join(', ')})`);
        params.push(
          mem.id, mem.type, mem.content, mem.summary, mem.category, mem.tags || [],
          arrayToPgvector(mem.embedding), mem.embeddingModel, mem.confidence, mem.importance,
          mem.status, mem.sourceTaskId, mem.sourceAgentId, mem.sourceAppId,
          mem.expiresAt, mem.createdAt, mem.updatedAt, mem.originInstanceId
        );
      });

      const exclusionParam = params.length + 1;
      params.push(...exclusionParams);
      // access_count and last_accessed are instance-local, not synced
      const result = await client.query(
        `INSERT INTO memories (
            id, type, content, summary, category, tags,
            embedding, embedding_model, confidence, importance,
            status, source_task_id, source_agent_id, source_app_id,
            expires_at, created_at, updated_at, origin_instance_id
          ) VALUES ${values.join(', ')}
          ON CONFLICT (id) DO UPDATE SET
            type = EXCLUDED.type, content = EXCLUDED.content,
            summary = EXCLUDED.summary, category = EXCLUDED.category, tags = EXCLUDED.tags,
            embedding = EXCLUDED.embedding, embedding_model = EXCLUDED.embedding_model,
            confidence = EXCLUDED.confidence, importance = EXCLUDED.importance,
            status = EXCLUDED.status, expires_at = EXCLUDED.expires_at,
            updated_at = EXCLUDED.updated_at,
            source_task_id = EXCLUDED.source_task_id, source_agent_id = EXCLUDED.source_agent_id,
            source_app_id = EXCLUDED.source_app_id,
            origin_instance_id = EXCLUDED.origin_instance_id
          WHERE EXCLUDED.updated_at > memories.updated_at
            AND ${federatedRow('memories', exclusionParam)}
          RETURNING (xmax = 0) AS is_insert`,
        params
      );

      inserted += result.rows.filter(r => r.is_insert).length;
      updated += result.rows.filter(r => !r.is_insert).length;
      skipped += batch.length - result.rows.length;
    }

    return { inserted, updated, skipped, purges };
  });
  if (purges.length) {
    const { finishMemoryPurge } = await import('./purgeEffects.js');
    for (const row of purges) await finishMemoryPurge(row.id, row);
  }
  return {
    inserted, updated, skipped,
    ...(invalid ? { invalid } : {}),
    ...(markers.length ? { deleted: purges.filter(row => row.deleted).length } : {}),
  };
}

/**
 * Get the current maximum feed position.
 * Used by peers to determine if they're up-to-date, and to detect a reset
 * (a saved cursor above this maximum rewinds to 0).
 *
 * @returns {Promise<string>} Position as string to avoid BigInt precision loss
 */
export async function getMaxSequence() {
  const result = await query("SELECT COALESCE(MAX(position), 0)::text AS max_seq FROM sync_feed WHERE stream IN ('memories', 'memory_tombstones')");
  return result.rows?.[0]?.max_seq ?? '0';
}
