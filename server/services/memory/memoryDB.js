/**
 * Memory Service — PostgreSQL + pgvector Backend
 *
 * Drop-in replacement for memory.js (file-based) using PostgreSQL with pgvector
 * for vector similarity search and tsvector for full-text search.
 *
 * Same exported interface as memory.js so routes/consumers don't change.
 *
 * Storage: `db-primary` — `memories` federate through memory sync (`sync_feed`);
 * `memory_links` and `memories.last_review` stay machine-local. Review outcomes are bounded,
 * never bump content versions or importance/access counts, and commit atomically with any
 * learned lesson, whose immutable `review_origin` provenance general inputs cannot set.
 * `memory_versions` history (cascading FK; a row trigger snapshots semantic-field changes
 * only) stays machine-local too: memory sync keeps current-row last-writer-wins, a sender
 * includes its version only for a receiver requesting `PORTOS_SCHEMA_VERSIONS.memoryHistory`,
 * and received counters never replace local ones. The versions of a Daily Log mirror hold no
 * Activity Digest, so an erased Timeline event does not stay in them (#26184).
 */

import { ServerError } from '../../lib/errorHandler.js';
import {
  assertMemoryWritable,
  existingPersistentMindReview,
  createPersistentMindReview,
  mergePersistentMindReview,
  createPersistentMindReviewOrigin,
} from '../../lib/persistent/persistentMindMemory.js';
import { v4 as uuidv4 } from '../../lib/uuid.js';
import { query, withTransaction } from '../../lib/db.js';
import { UUID_RE } from '../../lib/fileCore.js';
import { cosEvents } from '../cos/cosEvents.js';
import * as notifications from '../notifications.js';
import { generateSummary } from './memoryConfig.js';
import { getInstanceId } from '../instanceIdentity.js';
import { finishMemoryPurge } from './purgeEffects.js';
import { canFederate, lockPurgeMarkers, recordDeletions } from './federatedPurge.js';
import { toPgJson } from '../../lib/pgJson.js';
import {
  embeddingColumns,
  excludePersistentMindWhere,
  insertSymmetricRelatedLinks,
  rowToMemory,
} from './memoryDBShared.js';
import { peekMemory } from './memoryReadDB.js';
import { removeDigestFromHistory } from './dailyLogMemoriesDB.js';

export {
  countMemories,
  getMemories,
  getMemory,
  getMemoryIdsMissingEmbedding,
  getMemoryVersion,
  getMemoryVersions,
  peekMemories,
  peekMemory,
  recordMemoryAccess,
} from './memoryReadDB.js';
export {
  hybridSearchMemories,
  searchMemories,
} from './memorySearchDB.js';
export {
  getGraphData,
} from './memoryLinksDB.js';
export {
  getStats,
  invalidateCaches,
  selectMindMemoryForReview,
} from './memoryMaintenanceDB.js';
export { listDailyLogDigestMemories, removeDigestFromHistory } from './dailyLogMemoriesDB.js';

// =============================================================================
// Write & Lifecycle CRUD Operations
// =============================================================================

/**
 * Create a new memory
 */
async function insertMemory(client, data, embedding, reviewOrigin = null) {
  const id = uuidv4();
  const summary = data.summary || generateSummary(data.content);
  const now = new Date().toISOString();

  const originInstanceId = await getInstanceId();
  const embeddingCol = await embeddingColumns(embedding);

  const result = await client.query(
    `INSERT INTO memories (
      id, type, content, summary, category, tags,
      embedding, embedding_model, confidence, importance,
      source_task_id, source_agent_id, source_app_id,
      expires_at, status, created_at, updated_at, origin_instance_id, review_origin
    ) VALUES (
      $1, $2, $3, $4, $5, $6,
      $7, $8, $9, $10,
      $11, $12, $13,
      $14, $15, $16, $17, $18, $19
    ) RETURNING *`,
    [
      id, data.type, data.content, summary, data.category || 'other', data.tags || [],
      embeddingCol.value,
      embeddingCol.model,
      data.confidence ?? 0.8, data.importance ?? 0.5,
      data.sourceTaskId || null, data.sourceAgentId || null, data.sourceAppId || null,
      data.expiresAt || null, data.status || 'active', now, now, originInstanceId, reviewOrigin ? toPgJson(reviewOrigin) : null
    ]
  );

  const mem = rowToMemory(result.rows[0]);
  // Attach the original embedding array (pgvector may return string
  // representation) — but ONLY when it was actually stored. A
  // wrong-dimension embedding is dropped to NULL by embeddingColumns(), and
  // echoing the rejected array back would tell the caller the record is
  // embedded when it isn't (embedding_model is already NULL), hiding it from
  // re-embed logic that gates on the returned value. Mirrors
  // updateMemoryEmbedding().
  mem.embedding = embeddingCol.value ? embedding : null;
  // Store related memories as links
  if (data.relatedMemories?.length > 0) {
    mem.relatedMemories = await insertSymmetricRelatedLinks(client, id, data.relatedMemories);
  }

  return mem;
}

export async function createMemory(data, embedding = null) {
  const memory = await withTransaction(client => insertMemory(client, data, embedding));
  console.log(`🧠 Memory created: ${memory.id} (${memory.type})`);
  cosEvents.emit('memory:created', { id: memory.id, type: memory.type, summary: memory.summary });
  return memory;
}

/** Source, lesson, provenance link and review outcome commit together. */
export async function reviewMindMemory(input, provenance) {
  const result = await withTransaction(async client => {
    const locked = await client.query('SELECT * FROM memories WHERE id = $1 FOR UPDATE', [input.memoryId]);
    const source = locked.rows[0] ? rowToMemory(locked.rows[0]) : null;
    const previous = existingPersistentMindReview(source, input, provenance.mindId);
    if (previous) return { ok: true, duplicate: true, memoryId: source.id, review: previous };
    let lesson = null;
    if (input.verdict === 'learn') {
      lesson = await insertMemory(client, {
        type: 'learning', content: input.lesson, category: source.category,
        sourceAgentId: provenance.mindId, sourceTaskId: provenance.turnId,
        confidence: source.confidence, importance: source.importance,
      }, null, createPersistentMindReviewOrigin(input, provenance));
      await client.query(
        "INSERT INTO memory_links (source_id, target_id, link_type, note, created_by) VALUES ($1, $2, 'derived-from', $3, $4)",
        [lesson.id, source.id, input.rationale ?? null, provenance.mindId]
      );
    }
    const review = createPersistentMindReview(input, provenance, lesson?.id ?? null);
    await client.query(
      `UPDATE memories SET last_review = $2::jsonb,
       status = CASE WHEN $3 THEN 'archived' ELSE status END,
       archive_reason = CASE WHEN $3 THEN $4 ELSE archive_reason END WHERE id = $1`,
      [source.id, toPgJson(mergePersistentMindReview(source, review)), input.verdict === 'archive', input.rationale ?? null]
    );
    return { ok: true, duplicate: false, memoryId: source.id, review, lastReview: mergePersistentMindReview(source, review) };
  });
  if (!result.duplicate) {
    if (result.review.lessonId) cosEvents.emit('memory:created', { id: result.review.lessonId, type: 'learning' });
    cosEvents.emit('memory:updated', { id: result.memoryId, updates: { lastReview: result.lastReview, ...(input.verdict === 'archive' ? { status: 'archived' } : {}) } });
  }
  return result;
}

/**
 * Import legacy links without replacing an authoritative DB link, then return
 * only live links. A purged row must not make bulk sync skip its brain record.
 * The table is machine-local; memory ids differ across installs.
 */
export async function getBrainMemoryLinks(legacyMap = {}, { readOnly = false, recover = false } = {}) {
  return withTransaction(async client => {
    if (recover) {
      const unmigrated = await client.query(`
        SELECT 1 WHERE EXISTS (SELECT 1 FROM memories WHERE source_app_id = 'brain')
        AND NOT EXISTS (SELECT 1 FROM brain_memory_links)`);
      if (unmigrated.rows.length) {
        throw new Error('Brain bridge cache is corrupt and no durable links exist yet; restore the legacy map from backup before syncing');
      }
    }
    if (!readOnly && Object.keys(legacyMap).length) {
      await client.query(`
        INSERT INTO brain_memory_links (bridge_key, memory_id)
        SELECT legacy.key, m.id FROM jsonb_each_text($1::jsonb) legacy
        JOIN memories m ON m.id::text = legacy.value AND m.source_app_id = 'brain'
        ORDER BY legacy.key
        ON CONFLICT (bridge_key) DO NOTHING`, [toPgJson(legacyMap)]);
    }
    const result = await client.query(`
      SELECT l.bridge_key, l.memory_id FROM brain_memory_links l
      JOIN memories m ON m.id = l.memory_id
      UNION ALL
      SELECT legacy.key, m.id FROM jsonb_each_text($1::jsonb) legacy
      JOIN memories m ON m.id::text = legacy.value AND m.source_app_id = 'brain'
      WHERE NOT EXISTS (SELECT 1 FROM brain_memory_links l WHERE l.bridge_key = legacy.key)`,
    [toPgJson(legacyMap)]);
    return Object.fromEntries(result.rows.map(row => [row.bridge_key, row.memory_id]));
  });
}

/**
 * The record behind `fromKey` became the one behind `toKey`. Without a memory of its own, the survivor takes over the
 * old memory (`keepId`), with its vector and all links to it. With one, the old memory's tribe and memory links move
 * to it, and the caller purges the old one (`dropId`). Resolves null when `fromKey` has no memory. Safe to repeat.
 */
export async function adoptBrainMemoryLink(fromKey, toKey) {
  return withTransaction(async client => {
    const { rows } = await client.query(`
      SELECT l.bridge_key, l.memory_id FROM brain_memory_links l JOIN memories m ON m.id = l.memory_id
      WHERE l.bridge_key = ANY($1) FOR UPDATE OF l`, [[fromKey, toKey]]);
    const idOf = key => rows.find(row => row.bridge_key === key)?.memory_id;
    const from = idOf(fromKey);
    const to = idOf(toKey);
    if (!from) return null;
    if (!to || to === from) {
      await client.query('DELETE FROM brain_memory_links WHERE bridge_key = $1', [toKey]);
      await client.query('UPDATE brain_memory_links SET bridge_key = $2 WHERE bridge_key = $1', [fromKey, toKey]);
      return { keepId: from, dropId: null };
    }
    await client.query(`
      INSERT INTO tribe_memory_links (person_id, memory_id, note, created_at)
      SELECT person_id, $2, note, created_at FROM tribe_memory_links WHERE memory_id = $1
      ON CONFLICT (person_id, memory_id) DO UPDATE SET note = CASE
        WHEN COALESCE(EXCLUDED.note, '') = '' OR POSITION(EXCLUDED.note IN tribe_memory_links.note) > 0 THEN tribe_memory_links.note
        WHEN COALESCE(tribe_memory_links.note, '') = '' THEN EXCLUDED.note
        ELSE tribe_memory_links.note || E'\n' || EXCLUDED.note END`, [from, to]);
    await client.query(`
      INSERT INTO memory_links (source_id, target_id, link_type, note, created_by, created_at)
      SELECT CASE WHEN source_id = $1 THEN $2 ELSE source_id END, CASE WHEN target_id = $1 THEN $2 ELSE target_id END,
             link_type, note, created_by, created_at
      FROM memory_links
      WHERE (source_id = $1 AND target_id <> $2) OR (target_id = $1 AND source_id <> $2)
      ON CONFLICT DO NOTHING`, [from, to]);
    return { keepId: to, dropId: from };
  });
}

/**
 * The link row is also the per-key transaction lock, including the first insert.
 * No FK: retaining a dangling link lets the next upsert heal a purged memory.
 * All memory/history/feed writes and the link replacement commit together.
 */
export async function upsertBrainMemory(key, data, embedding = null, legacyId = null) {
  const result = await withTransaction(async client => {
    await client.query(
      'INSERT INTO brain_memory_links (bridge_key, memory_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [key, UUID_RE.test(legacyId ?? '') ? legacyId : uuidv4()]
    );
    const link = await client.query(
      'SELECT memory_id FROM brain_memory_links WHERE bridge_key = $1 FOR UPDATE', [key]
    );
    const id = link.rows[0].memory_id;
    let memory = await updateMemoryWithClient(client, id, { status: 'active', ...data });
    const created = !memory;
    if (created) {
      memory = await insertMemory(client, data, embedding);
      await client.query('UPDATE brain_memory_links SET memory_id = $2 WHERE bridge_key = $1', [key, memory.id]);
    } else if (embedding) {
      const columns = await embeddingColumns(embedding);
      await client.query('UPDATE memories SET embedding = $1, embedding_model = $2 WHERE id = $3',
        [columns.value, columns.model, id]);
      memory.embedding = columns.value ? embedding : null;
      memory.embeddingModel = columns.model;
    }
    // The update has just saved the replaced text as a version.
    if (key.startsWith('journals:')) await removeDigestFromHistory(memory.id, client);
    return { memory, created };
  });
  const { memory, created } = result;
  cosEvents.emit(created ? 'memory:created' : 'memory:updated', created
    ? { id: memory.id, type: memory.type, summary: memory.summary }
    : { id: memory.id, updates: data });
  return memory;
}

/**
 * Update a memory
 */
async function updateMemoryWithClient(client, id, updates, authority) {
  const existing = await client.query('SELECT * FROM memories WHERE id = $1 FOR UPDATE', [id]);
  if (!existing.rows.length) return null;
  const row = existing.rows[0];
  assertMemoryWritable({ sourceAgentId: row.source_agent_id, tags: row.tags }, authority, updates);
  if (updates.expectedVersion !== undefined && updates.expectedVersion !== row.version) {
    throw new ServerError('Memory changed since it was loaded. Reload before saving.', {
      status: 409, code: 'MEMORY_VERSION_CONFLICT'
    });
  }
  await client.query(
    "SELECT set_config('portos.memory_changed_by', $1, true), set_config('portos.memory_change_reason', $2, true)",
    [updates.changedBy ?? '', updates.changeReason ?? '']
  );
  const values = { ...updates };
  if (values.status === 'archived' && values.changeReason !== undefined) values.archiveReason = values.changeReason;
  if (typeof values.content === 'string' && values.summary === undefined) {
    values.summary = generateSummary(values.content);
  }
  const fieldMap = {
    content: 'content', summary: 'summary', type: 'type', category: 'category',
    tags: 'tags', confidence: 'confidence', importance: 'importance', status: 'status',
    expiresAt: 'expires_at', sourceAppId: 'source_app_id', archiveReason: 'archive_reason'
  };
  const params = [];
  const fields = Object.entries(fieldMap).filter(([key]) => values[key] !== undefined)
    .map(([key, column]) => { params.push(values[key]); return `${column} = $${params.length}`; });
  // The row trigger saves OLD and increments version in this same transaction,
  // including writes from sync. Operational-only writes do not create history.
  let updated = fields.length ? (await client.query(
    `UPDATE memories SET ${fields.join(', ')} WHERE id = $${params.length + 1} RETURNING *`,
    [...params, id]
  )).rows[0] : row;
  if (updates.relatedMemories) {
    // Legacy edits replace only the symmetric relation; preserve typed provenance.
    // Symmetric pairs are stored as two rows, so clear both directions.
    await client.query("DELETE FROM memory_links WHERE (source_id = $1 OR target_id = $1) AND link_type = 'related'", [id]);
    await insertSymmetricRelatedLinks(client, id, updates.relatedMemories);
    // Ask the trigger for a local clock; explicit clocks belong to peer replay.
    updated = (await client.query('UPDATE memories SET updated_at = NULL WHERE id = $1 RETURNING *', [id])).rows[0];
  }
  const links = await client.query('SELECT target_id FROM memory_links WHERE source_id = $1', [id]);
  return { ...rowToMemory(updated), relatedMemories: links.rows.map(link => link.target_id) };
}

export async function updateMemory(id, updates, authority) {
  if (!UUID_RE.test(id)) return null;
  const memory = await withTransaction(client => updateMemoryWithClient(client, id, updates, authority));
  if (!memory) return null;

  console.log(`🧠 Memory updated: ${id}`);
  cosEvents.emit('memory:updated', { id, updates });

  return memory;
}

/**
 * Update a memory's embedding
 */
export async function updateMemoryEmbedding(id, embedding) {
  if (!UUID_RE.test(id)) return null;
  const embeddingCol = await embeddingColumns(embedding);
  const result = await query(
    `UPDATE memories SET embedding = $1, embedding_model = $2 WHERE id = $3 RETURNING *`,
    [embeddingCol.value, embeddingCol.model, id]
  );

  if (result.rows.length === 0) return null;

  const memory = rowToMemory(result.rows[0]);
  memory.embedding = embeddingCol.value ? embedding : null;

  console.log(`🧠 Memory embedding updated: ${id}`);
  return memory;
}

/**
 * Archive a memory: mark it archived; the row and embedding stay, so it is restorable.
 */
async function retireMemory(id, { reason, supersededBy, authority }, expectedStatus) {
  if (!UUID_RE.test(id)) return { success: false, error: 'Memory not found' };
  if (supersededBy && !UUID_RE.test(supersededBy)) throw new ServerError('Replacement memory not found', { status: 404 });
  if (supersededBy === id) throw new ServerError('A memory cannot replace itself', { status: 400 });
  return withTransaction(async client => {
    const ids = supersededBy ? [id, supersededBy].sort() : [id];
    const locked = await client.query('SELECT id, status, source_agent_id, tags FROM memories WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE', [ids]);
    const row = locked.rows.find(item => item.id === id);
    if (!row) return { success: false, error: 'Memory not found' };
    assertMemoryWritable({ sourceAgentId: row.source_agent_id, tags: row.tags }, authority, { status: 'archived' });
    if (expectedStatus && row.status !== expectedStatus) return { success: false, error: 'Memory is not pending approval' };
    if (locked.rows.length !== ids.length) throw new ServerError('Replacement memory not found', { status: 404 });
    await client.query("UPDATE memories SET status = 'archived', archive_reason = $2 WHERE id = $1", [id, reason ?? null]);
    if (supersededBy) {
      await client.query(
        "INSERT INTO memory_links (source_id, target_id, link_type, note) VALUES ($1, $2, 'supersedes', $3) ON CONFLICT DO NOTHING",
        [supersededBy, id, reason ?? null]
      );
    }
    return { success: true };
  });
}

export async function archiveMemory(id, options = {}) {
  const result = await retireMemory(id, options);
  if (!result.success) throw new ServerError(result.error, { status: 404 });
  console.log(`🧠 Memory archived: ${id}`);
  cosEvents.emit('memory:deleted', { id, hard: false });
  return { success: true, id };
}

/**
 * Purge a memory: DELETE the row (cascades to memory_links) and its embedding. Not restorable.
 */
export async function purgeMemory(id) {
  if (!UUID_RE.test(id)) throw new ServerError('Memory not found', { status: 404 });
  const removed = await withTransaction(async client => {
    await lockPurgeMarkers(client);
    const { rows: [existing] } = await client.query('SELECT source_agent_id, tags FROM memories WHERE id = $1 FOR UPDATE', [id]);
    if (!existing) return null;
    assertMemoryWritable({ sourceAgentId: existing.source_agent_id, tags: existing.tags });
    const { rows: [row] } = await client.query(
      `DELETE FROM memories WHERE id = $1 RETURNING status, source_agent_id, tags,
       GREATEST(updated_at, clock_timestamp()) AS deleted_at`, [id]);
    if (canFederate(row.source_agent_id, row.tags)) {
      await recordDeletions(client, [{ id, deletedAt: row.deleted_at.toISOString() }]);
    }
    return row;
  });
  await finishMemoryPurge(id, removed);
  return { success: true, id };
}

/**
 * Approve a pending memory
 */
export async function approveMemory(id) {
  if (!UUID_RE.test(id)) return { success: false, error: 'Memory not found' };
  const params = [id];
  const result = await query(
    `UPDATE memories SET status = 'active' WHERE id = $1 AND status = 'pending_approval' AND ${excludePersistentMindWhere(params)} RETURNING *`, params
  );
  if (!result.rows.length) {
    const existing = await peekMemory(id);
    if (existing?.status === 'pending_approval') assertMemoryWritable(existing);
    return { success: false, error: existing ? 'Memory is not pending approval' : 'Memory not found' };
  }
  const row = result.rows[0];

  console.log(`🧠 Memory approved: ${id}`);
  const memory = rowToMemory({ ...row, status: 'active' });
  cosEvents.emit('memory:approved', { id, memory });

  await notifications.removeByMetadata('memoryId', id);

  return { success: true, memory };
}

/**
 * Reject a pending memory, retaining its text and rejection reason
 */
export async function rejectMemory(id, options = {}) {
  const result = await retireMemory(id, { ...options, reason: options.reason ?? 'Rejected' }, 'pending_approval');
  if (!result.success) return result;

  console.log(`🧠 Memory rejected: ${id}`);
  cosEvents.emit('memory:rejected', { id });

  await notifications.removeByMetadata('memoryId', id);

  return { success: true, id };
}
