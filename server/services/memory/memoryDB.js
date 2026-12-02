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
 * and received counters never replace local ones.
 */

import { ServerError } from '../../lib/errorHandler.js';
import { assertMemoryWritable, PERSISTENT_MIND_ID, PERSISTENT_MIND_PRIVATE_TAGS, existingPersistentMindReview, createPersistentMindReview, mergePersistentMindReview, createPersistentMindReviewOrigin } from '../../lib/persistent/persistentMindMemory.js';
import { v4 as uuidv4 } from '../../lib/uuid.js';
import { query, withTransaction, pgvectorToArray, arrayToPgvector } from '../../lib/db.js';
import { UUID_RE } from '../../lib/fileCore.js';
import { cosEvents } from '../cos/cosEvents.js';
import * as notifications from '../notifications.js';
import { DEFAULT_MEMORY_CONFIG, generateSummary, decrementAgentPendingApproval } from './memoryConfig.js';
import { getInstanceId } from '../instanceIdentity.js';
import { DEFAULT_MEMORY_LINK_TYPE, isSymmetricMemoryLinkType } from '../../lib/memoryLinkTypes.js';
import { finishMemoryPurge } from './purgeEffects.js';
import { canFederate, lockPurgeMarkers, recordDeletions } from './federatedPurge.js';
import { toPgJson } from '../../lib/pgJson.js';

// Every column rowToMemory reads except `embedding`. Include the pgvector
// value only when needed to avoid transferring and parsing 768 floats per row.
const MEMORY_READ_COLUMNS = `id, version, archive_reason, last_review, review_origin, type, content, summary, category, tags,
  source_task_id, source_agent_id, source_app_id, embedding_model, confidence, importance, access_count, last_accessed,
  created_at, updated_at, expires_at, status, origin_instance_id`;

function memoryIdList(ids) {
  const unique = [];
  const seen = new Set();
  for (const id of Array.isArray(ids) ? ids : []) {
    if (typeof id !== 'string' || !UUID_RE.test(id) || seen.has(id)) continue;
    seen.add(id);
    unique.push(id);
  }
  return unique;
}

/**
 * Convert a database row to the memory object format matching the file-based API
 */
function rowToMemory(row) {
  return {
    id: row.id,
    version: row.version,
    archiveReason: row.archive_reason,
    lastReview: row.last_review ?? null,
    reviewOrigin: row.review_origin ?? null,
    type: row.type,
    content: row.content,
    summary: row.summary,
    category: row.category,
    tags: row.tags || [],
    sourceTaskId: row.source_task_id,
    sourceAgentId: row.source_agent_id,
    sourceAppId: row.source_app_id,
    embedding: row.embedding ? pgvectorToArray(row.embedding) : null,
    embeddingModel: row.embedding_model,
    confidence: row.confidence,
    importance: row.importance,
    accessCount: row.access_count,
    lastAccessed: row.last_accessed?.toISOString() ?? null,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    expiresAt: row.expires_at?.toISOString() ?? null,
    status: row.status,
    originInstanceId: row.origin_instance_id
  };
}

/**
 * Convert a database row to index-style metadata (lightweight)
 */
function rowToMeta(row) {
  return {
    id: row.id,
    type: row.type,
    category: row.category,
    tags: row.tags || [],
    summary: row.summary,
    importance: row.importance,
    createdAt: row.created_at.toISOString(),
    status: row.status,
    sourceAppId: row.source_app_id,
    sourceAgentId: row.source_agent_id,
  };
}

// =============================================================================
// CRUD Operations
// =============================================================================

// The `embedding` column is a fixed-dimension pgvector (768). Now that the
// embedding provider/model is user-configurable, a mismatched model can yield a
// vector of a different length — Postgres would then throw "expected 768
// dimensions" on EVERY insert, aborting the whole bridge resync. Store NULL with
// one clear warning instead; the record stays un-searchable until it's
// re-embedded with a matching-dimension model. Returns `{ value, model }` for
// the embedding + embedding_model columns so both stay consistent; `model` is
// the ACTIVE embedding model that produced the vector (#18296), not the default.
async function embeddingColumns(embedding) {
  if (!embedding) return { value: null, model: null };
  const expected = DEFAULT_MEMORY_CONFIG.embeddingDimension;
  if (embedding.length !== expected) {
    console.warn(`⚠️ Skipping memory embedding: got ${embedding.length} dims, column expects ${expected} — check the shared embeddings setting (/models/embeddings)`);
    return { value: null, model: null };
  }
  // Lazy: the embedder (provider/settings/CoS config) loads only when a vector
  // is written. `embedding_model` is VARCHAR(100); the legacy CoS model field
  // is unbounded.
  const { getActiveEmbeddingModel } = await import('./memoryEmbeddings.js');
  const model = await getActiveEmbeddingModel();
  return { value: arrayToPgvector(embedding), model: model ? model.slice(0, 100) : null };
}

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

/**
 * Insert 'related' links as symmetric (id, relId) + (relId, id) pairs, matching
 * linkMemories and the getGraphData `source_id < target_id` dedupe. Returns the
 * unique non-self target ids.
 */
async function insertSymmetricRelatedLinks(client, id, relatedIds) {
  const targets = [...new Set(relatedIds)].filter(relId => relId !== id);
  if (targets.length) {
    await client.query(
      `INSERT INTO memory_links (source_id, target_id)
       SELECT $1, t FROM unnest($2::uuid[]) AS t
       UNION ALL SELECT t, $1 FROM unnest($2::uuid[]) AS t
       ON CONFLICT DO NOTHING`,
      [id, targets]
    );
  }
  return targets;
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
    let memory = await updateMemoryWithClient(client, id, { ...data, status: 'active' });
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
    return { memory, created };
  });
  const { memory, created } = result;
  cosEvents.emit(created ? 'memory:created' : 'memory:updated', created
    ? { id: memory.id, type: memory.type, summary: memory.summary }
    : { id: memory.id, updates: data });
  return memory;
}

/**
 * Read a memory without loading its embedding or recording access.
 */
export async function peekMemory(id) {
  if (!UUID_RE.test(id)) return null;
  const result = await query(`SELECT ${MEMORY_READ_COLUMNS} FROM memories WHERE id = $1`, [id]);
  if (result.rows.length === 0) return null;
  return rowToMemory(result.rows[0]);
}

// DELETE and status updates must wait until the file-backed approval writes settle.
export function withPendingMemories(ids, publish) {
  return withTransaction(async client => {
    const unique = memoryIdList(ids);
    const { rows } = await client.query(
      `SELECT ${MEMORY_READ_COLUMNS} FROM memories WHERE id = ANY($1::uuid[]) AND status = 'pending_approval' ORDER BY id FOR UPDATE`,
      [unique]
    );
    const byId = new Map(rows.map(row => [row.id, rowToMemory(row)]));
    return publish(unique.flatMap(id => byId.has(id) ? [byId.get(id)] : []));
  });
}

/** One SELECT for many ids. Embedding stays out unless includeEmbedding is set. */
export async function peekMemories(ids, { includeEmbedding = false } = {}) {
  const unique = memoryIdList(ids);
  if (unique.length === 0) return [];
  const columns = includeEmbedding ? `${MEMORY_READ_COLUMNS}, embedding` : MEMORY_READ_COLUMNS;
  const result = await query(`SELECT ${columns} FROM memories WHERE id = ANY($1::uuid[])`, [unique]);
  const byId = new Map(result.rows.map((row) => [row.id, rowToMemory(row)]));
  return unique.flatMap((id) => byId.has(id) ? [byId.get(id)] : []);
}

/** One UPDATE that increments access stats. Missing ids are skipped. */
export async function recordMemoryAccess(ids) {
  const unique = memoryIdList(ids);
  if (unique.length === 0) return 0;
  const result = await query(
    'UPDATE memories SET access_count = access_count + 1, last_accessed = NOW() WHERE id = ANY($1::uuid[])',
    [unique]
  );
  return result.rowCount ?? 0;
}

export async function getMemory(id) {
  if (!UUID_RE.test(id)) return null;
  const result = await query(`SELECT ${MEMORY_READ_COLUMNS}, embedding FROM memories WHERE id = $1`, [id]);
  if (result.rows.length === 0) return null;

  // Update access stats
  await query(
    'UPDATE memories SET access_count = access_count + 1, last_accessed = NOW() WHERE id = $1',
    [id]
  );

  const memory = rowToMemory(result.rows[0]);
  memory.accessCount += 1;
  memory.lastAccessed = new Date().toISOString();

  // Load related memory IDs from links table
  const links = await query(
    'SELECT target_id FROM memory_links WHERE source_id = $1',
    [id]
  );
  memory.relatedMemories = links.rows.map(r => r.target_id);
  const replacements = await query(
    "SELECT source_id AS id FROM memory_links WHERE target_id = $1 AND link_type = 'supersedes' ORDER BY created_at",
    [id]
  );
  memory.supersededBy = replacements.rows.map(row => row.id);

  return memory;
}

// Historical rows describe the text replaced at createdAt; current lives in memories.
export async function getMemoryVersions(id, { limit = 20, offset = 0 } = {}) {
  if (!UUID_RE.test(id)) return [];
  const result = await query(
    'SELECT version, changed_by AS "changedBy", change_reason AS "changeReason", created_at AS "createdAt" FROM memory_versions WHERE memory_id = $1 ORDER BY version DESC LIMIT $2 OFFSET $3',
    [id, limit, offset]
  );
  return result.rows;
}

export async function getMemoryVersion(id, version) {
  if (!UUID_RE.test(id)) return null;
  const { rows: [current] } = await query(
    `SELECT ${MEMORY_READ_COLUMNS}, embedding FROM memories WHERE id = $1 AND version = $2`, [id, version]
  );
  if (current) return rowToMemory(current);
  const result = await query(
    'SELECT memory_id AS id, version, content, summary, type, category, tags, changed_by AS "changedBy", change_reason AS "changeReason", created_at AS "createdAt" FROM memory_versions WHERE memory_id = $1 AND version = $2',
    [id, version]
  );
  return result.rows[0] ?? null;
}

function excludePersistentMindWhere(params, prefix = '') {
  const sourceParam = params.push(PERSISTENT_MIND_ID);
  const tagsParam = params.push(PERSISTENT_MIND_PRIVATE_TAGS);
  return `${prefix}source_agent_id IS DISTINCT FROM $${sourceParam} AND NOT COALESCE(${prefix}tags && $${tagsParam}, false)`;
}

/**
 * Build shared filters for memory list/count queries.
 */
function buildMemoryFilterWhere(options = {}) {
  const conditions = [];
  const params = [];
  let paramIdx = 1;

  // Filter by status
  const status = options.status || 'active';
  conditions.push(`status = $${paramIdx++}`);
  params.push(status);

  // Filter by types
  if (options.types?.length > 0) {
    conditions.push(`type = ANY($${paramIdx++})`);
    params.push(options.types);
  }

  // Filter by categories
  if (options.categories?.length > 0) {
    conditions.push(`category = ANY($${paramIdx++})`);
    params.push(options.categories);
  }

  // Filter by tags (any match)
  if (options.tags?.length > 0) {
    conditions.push(`tags && $${paramIdx++}`);
    params.push(options.tags);
  }

  // Filter by app
  if (options.appId === '__not_brain') {
    conditions.push(`(source_app_id IS NULL OR source_app_id != 'brain')`);
  } else if (options.appId) {
    conditions.push(`source_app_id = $${paramIdx++}`);
    params.push(options.appId);
  }


  if (options.sourceAgentId) {
    conditions.push(`source_agent_id = $${paramIdx++}`);
    params.push(options.sourceAgentId);
  }

  if (options.sourceTaskId !== undefined) {
    if (options.sourceTaskId === null) conditions.push('source_task_id IS NULL');
    else {
      conditions.push(`source_task_id = $${paramIdx++}`);
      params.push(options.sourceTaskId);
    }
  }

  if (options.excludePersistentMind) conditions.push(excludePersistentMindWhere(params));

  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  return { where, params };
}

export async function countMemories(options = {}) {
  const { where, params } = buildMemoryFilterWhere(options);
  const countResult = await query(`SELECT COUNT(*) as total FROM memories ${where}`, params);
  return parseInt(countResult.rows[0].total, 10);
}

/**
 * Get memories with filters
 */
export async function getMemories(options = {}) {
  const { where, params } = buildMemoryFilterWhere(options);
  let paramIdx = params.length + 1;

  // Callers that only need the page (mind wakes, retrieval) pass includeCount:
  // false so the list does not scan the table a second time for COUNT(*).
  // `total: null` means "not counted", not "zero rows".
  const includeCount = options.includeCount !== false;
  let total = null;
  if (includeCount) {
    const countResult = await query(`SELECT COUNT(*) as total FROM memories ${where}`, params);
    total = parseInt(countResult.rows[0].total, 10);
  }

  // Sort and paginate
  const sortBy = {
    createdAt: 'created_at',
    updatedAt: 'updated_at',
    importance: 'importance',
    accessCount: 'access_count'
  }[options.sortBy] || 'created_at';
  const sortOrder = options.sortOrder === 'asc' ? 'ASC' : 'DESC';
  const offset = options.offset || 0;
  const limit = options.limit || 50;

  const dataResult = await query(
    `SELECT id, type, category, tags, summary, importance, created_at, status, source_app_id, source_agent_id
     FROM memories ${where}
     ORDER BY ${sortBy} ${sortOrder}, id ASC
     LIMIT $${paramIdx++} OFFSET $${paramIdx++}`,
    [...params, limit, offset]
  );

  const memories = dataResult.rows.map(rowToMeta);
  return { total, memories };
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
    return { success: true, sourceAgentId: row.source_agent_id };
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
  await decrementAgentPendingApproval(row.source_agent_id);

  return { success: true, memory };
}

/**
 * Reject a pending memory, retaining its text and rejection reason
 */
export async function rejectMemory(id, options = {}) {
  const result = await retireMemory(id, { ...options, reason: options.reason ?? 'Rejected' }, 'pending_approval');
  if (!result.success) return result;
  const { sourceAgentId } = result;

  console.log(`🧠 Memory rejected: ${id}`);
  cosEvents.emit('memory:rejected', { id });

  await notifications.removeByMetadata('memoryId', id);
  await decrementAgentPendingApproval(sourceAgentId);

  return { success: true, id };
}

// =============================================================================
// Search Operations
// =============================================================================

// Tally and page the same filtered matches in one snapshot. The left join
// preserves the total when the requested page is empty.
async function querySearchPage({ score, where, params, limit, offset, includeSourceAgent }) {
  const { rows } = await query(
    `WITH hits AS (
       SELECT id, ${score} AS score FROM memories WHERE ${where}
     ), tally AS (
       SELECT COUNT(*) AS total FROM hits
     ), page AS (
       SELECT id, score FROM hits ORDER BY score DESC, id
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}
     )
     SELECT tally.total, page.score, m.id, m.type, m.category, m.tags, m.summary,
            m.importance, m.created_at, m.status, m.source_app_id${includeSourceAgent ? ', m.source_agent_id' : ''}
     FROM tally LEFT JOIN page ON TRUE LEFT JOIN memories m ON m.id = page.id
     ORDER BY page.score DESC, page.id`,
    [...params, limit, offset]
  );
  return { total: Number(rows[0].total), rows: rows.filter(row => row.id !== null) };
}

/**
 * Search memories semantically using pgvector cosine similarity
 */
export async function searchMemories(queryEmbedding, options = {}) {
  if (!queryEmbedding) return { total: 0, memories: [] };

  const minRelevance = options.minRelevance || 0.7;
  const limit = options.limit || 20;

  const conditions = ["status = 'active'"];
  const params = [arrayToPgvector(queryEmbedding), minRelevance];
  let paramIdx = 3;

  if (options.types?.length > 0) {
    conditions.push(`type = ANY($${paramIdx++})`);
    params.push(options.types);
  }
  if (options.categories?.length > 0) {
    conditions.push(`category = ANY($${paramIdx++})`);
    params.push(options.categories);
  }
  if (options.tags?.length > 0) {
    conditions.push(`tags && $${paramIdx++}`);
    params.push(options.tags);
  }
  if (options.appId === '__not_brain') {
    conditions.push(`(source_app_id IS NULL OR source_app_id != 'brain')`);
  } else if (options.appId) {
    conditions.push(`source_app_id = $${paramIdx++}`);
    params.push(options.appId);
  }

  if (options.excludePersistentMind) conditions.push(excludePersistentMindWhere(params));

  // pgvector's cosine distance is 1 minus cosine similarity.
  const score = '1 - (embedding <=> $1)';
  const { total, rows } = await querySearchPage({
    score,
    where: `embedding IS NOT NULL AND ${conditions.join(' AND ')} AND ${score} >= $2`,
    params,
    limit,
    offset: options.offset ?? 0
  });
  const memories = rows.map(row => ({ ...rowToMeta(row), similarity: parseFloat(row.score) }));

  return { total, memories };
}

/**
 * Hybrid search combining full-text (tsvector) and vector similarity
 * Uses Reciprocal Rank Fusion (RRF) to merge rankings
 */
export async function hybridSearchMemories(queryText, queryEmbedding, options = {}) {
  const { limit = 20, offset, minRelevance = 0.5, ftsWeight = options.bm25Weight ?? 0.4, vectorWeight = 0.6, lexicalMatch = 'all' } = options;
  const RRF_K = 60;

  const filterConditions = ["status = 'active'"];
  const filterParams = [];
  let paramIdx = 1;

  if (options.types?.length > 0) {
    filterConditions.push(`type = ANY($${paramIdx++})`);
    filterParams.push(options.types);
  }
  if (options.categories?.length > 0) {
    filterConditions.push(`category = ANY($${paramIdx++})`);
    filterParams.push(options.categories);
  }
  if (options.tags?.length > 0) {
    filterConditions.push(`tags && $${paramIdx++}`);
    filterParams.push(options.tags);
  }
  if (options.appId === '__not_brain') {
    filterConditions.push(`(source_app_id IS NULL OR source_app_id != 'brain')`);
  } else if (options.appId) {
    filterConditions.push(`source_app_id = $${paramIdx++}`);
    filterParams.push(options.appId);
  }
  if (options.sourceAgentId) {
    filterConditions.push(`source_agent_id = $${paramIdx++}`);
    filterParams.push(options.sourceAgentId);
  }

  if (options.excludePersistentMind) filterConditions.push(excludePersistentMindWhere(filterParams));

  const filterWhere = filterConditions.join(' AND ');
  const queryParam = filterParams.length + 1;
  const fetchLimit = limit * 2;
  const searches = [];

  // Full-text and vector rankers do not depend on each other. When both
  // inputs are present they run in one Promise.all so neither waits on the other.
  if (queryText) {
    // websearch syntax ANDs every term, so conversational text rarely matches.
    // 'any' ORs the same lexemes; ts_rank already favors covering more of them.
    const tsQuery = lexicalMatch === 'any'
      ? `replace(plainto_tsquery('english', $${queryParam})::text, ' & ', ' | ')::tsquery`
      : `websearch_to_tsquery('english', $${queryParam})`;
    // An explicit lexical page uses full-match ranks and totals. Mixed retrieval
    // callers still fuse the bounded candidate lists below.
    if (!queryEmbedding && offset !== undefined) {
      const { total, rows } = await querySearchPage({
        score: `ts_rank(search_tsv, ${tsQuery})`,
        where: `${filterWhere} AND search_tsv @@ ${tsQuery}`,
        params: [...filterParams, queryText],
        limit,
        offset,
        includeSourceAgent: true
      });
      const memories = rows.map((row, index) => {
        const ftsRank = offset + index + 1;
        return { ...rowToMeta(row), ftsRank, vectorRank: null, rrfScore: ftsWeight / (RRF_K + ftsRank), searchMethod: 'fts' };
      });
      return { total, memories };
    }
    searches.push(query(
      `SELECT id, type, category, tags, summary, importance, created_at, status, source_app_id, source_agent_id,
              ts_rank(search_tsv, ${tsQuery}) AS fts_score
       FROM memories
       WHERE ${filterWhere}
         AND search_tsv @@ ${tsQuery}
       ORDER BY fts_score DESC
       LIMIT $${queryParam + 1}`,
      [...filterParams, queryText, fetchLimit]
    ).then(result => ({ kind: 'fts', rows: result.rows })));
  }

  if (queryEmbedding) {
    searches.push(query(
      `SELECT id, type, category, tags, summary, importance, created_at, status, source_app_id, source_agent_id,
              1 - (embedding <=> $${queryParam}) AS similarity
       FROM memories
       WHERE embedding IS NOT NULL AND ${filterWhere}
         AND 1 - (embedding <=> $${queryParam}) >= $${queryParam + 1}
       ORDER BY embedding <=> $${queryParam}
       LIMIT $${queryParam + 2}`,
      [...filterParams, arrayToPgvector(queryEmbedding), minRelevance * 0.5, fetchLimit]
    ).then(result => ({ kind: 'vector', rows: result.rows })));
  }

  const settled = searches.length > 0 ? await Promise.all(searches) : [];
  const ftsResults = settled.find(part => part.kind === 'fts')?.rows ?? [];
  const vectorResults = settled.find(part => part.kind === 'vector')?.rows ?? [];

  // Apply Reciprocal Rank Fusion
  const rrfScores = new Map();

  ftsResults.forEach((row, rank) => {
    const current = rrfScores.get(row.id) || { row, ftsRank: null, vectorRank: null, rrfScore: 0 };
    current.row = row;
    current.ftsRank = rank + 1;
    current.rrfScore += ftsWeight / (RRF_K + rank + 1);
    rrfScores.set(row.id, current);
  });

  vectorResults.forEach((row, rank) => {
    const current = rrfScores.get(row.id) || { row, ftsRank: null, vectorRank: null, rrfScore: 0 };
    if (!current.row) current.row = row;
    current.vectorRank = rank + 1;
    current.rrfScore += vectorWeight / (RRF_K + rank + 1);
    rrfScores.set(row.id, current);
  });

  const results = Array.from(rrfScores.values())
    .map(data => ({
      ...rowToMeta(data.row),
      rrfScore: data.rrfScore,
      ftsRank: data.ftsRank,
      vectorRank: data.vectorRank,
      searchMethod: data.ftsRank && data.vectorRank ? 'hybrid' :
                   data.ftsRank ? 'fts' : 'vector'
    }))
    .sort((a, b) => b.rrfScore - a.rrfScore)
    .slice(0, limit);

  return { total: rrfScores.size, memories: results };
}

/**
 * Rebuild the BM25 index — no-op for PostgreSQL (tsvector is automatic)
 */
export async function rebuildBM25Index() {
  // tsvector indexes are maintained automatically by PostgreSQL
  // This function exists for API compatibility
  const result = await query("SELECT COUNT(*) as count FROM memories WHERE status = 'active'");
  return { rebuilt: true, documents: parseInt(result.rows[0].count, 10) };
}

/**
 * Get BM25/FTS stats
 */
export async function getBM25Stats() {
  const totalResult = await query("SELECT COUNT(*) as total FROM memories WHERE status = 'active'");

  return {
    documentCount: parseInt(totalResult.rows[0].total, 10),
    backend: 'postgresql-tsvector'
  };
}

// =============================================================================
// Aggregation & Timeline
// =============================================================================

/**
 * Get timeline data (memories grouped by date)
 */
export async function getTimeline(options = {}) {
  const conditions = ["status = 'active'"];
  const params = [];
  let paramIdx = 1;

  if (options.startDate) {
    conditions.push(`created_at >= $${paramIdx++}`);
    params.push(options.startDate);
  }
  if (options.endDate) {
    conditions.push(`created_at <= $${paramIdx++}`);
    params.push(options.endDate);
  }
  if (options.types?.length > 0) {
    conditions.push(`type = ANY($${paramIdx++})`);
    params.push(options.types);
  }
  if (options.appId === '__not_brain') {
    conditions.push(`(source_app_id IS NULL OR source_app_id != 'brain')`);
  } else if (options.appId) {
    conditions.push(`source_app_id = $${paramIdx++}`);
    params.push(options.appId);
  }

  const where = conditions.join(' AND ');
  const limit = options.limit || 100;

  const result = await query(
    `SELECT id, type, category, tags, summary, importance, created_at, status, source_app_id
     FROM memories WHERE ${where}
     ORDER BY created_at DESC
     LIMIT $${paramIdx}`,
    [...params, limit]
  );

  // Group by date
  const timeline = {};
  for (const row of result.rows) {
    const meta = rowToMeta(row);
    const date = meta.createdAt.split('T')[0];
    if (!timeline[date]) timeline[date] = [];
    timeline[date].push(meta);
  }

  return timeline;
}

/**
 * Get all unique categories with counts
 */
export async function getCategories() {
  const result = await query(`
    SELECT category AS name, COUNT(*) AS count
    FROM memories WHERE status = 'active'
    GROUP BY category
    ORDER BY count DESC
  `);
  return result.rows.map(r => ({ name: r.name, count: parseInt(r.count, 10) }));
}

/**
 * Get all unique tags with counts
 */
export async function getTags() {
  const result = await query(`
    SELECT tag AS name, COUNT(*) AS count
    FROM memories, LATERAL unnest(tags) AS tag
    WHERE status = 'active'
    GROUP BY tag
    ORDER BY count DESC
  `);
  return result.rows.map(r => ({ name: r.name, count: parseInt(r.count, 10) }));
}

// =============================================================================
// Relationships
// =============================================================================

const GRAPH_VECTOR_BUDGET_MB = 64;
const GRAPH_VECTOR_BUDGET_BYTES = GRAPH_VECTOR_BUDGET_MB * 1024 ** 2;
let graphSimilarityCache;
let graphSimilarityPending;

// A non-UUID cannot name a memory row. Canonicalize accepted UUIDs to match
// the lowercase IDs returned by PostgreSQL.
function graphScope(sourceIds) {
  if (sourceIds === undefined || sourceIds === null) return null;
  if (!Array.isArray(sourceIds)) throw new TypeError('getGraphData: sourceIds must be an array');
  return new Set(sourceIds.filter(id => typeof id === 'string' && UUID_RE.test(id)).map(id => id.toLowerCase()));
}

const graphEdgeKey = (source, target) => [source, target].sort().join('-');

async function computeGraphSimilarity(client, embeddedCount, scope) {
  // Exact top-three scoring still does O(n²) distance work. For bounded graphs,
  // unpack each stored vector once, avoiding repeated TOAST reads per candidate.
  // A bare materialized embedding retains its external storage pointer; the
  // real[] round trip forces an inline vector without changing its float values.
  const vectorBytes = embeddedCount * DEFAULT_MEMORY_CONFIG.embeddingDimension * Float32Array.BYTES_PER_ELEMENT;
  const materialize = vectorBytes <= GRAPH_VECTOR_BUDGET_BYTES;
  if (materialize) await client.query(`SET LOCAL work_mem = '${GRAPH_VECTOR_BUDGET_MB}MB'`);
  const relation = materialize ? 'active_embeddings' : 'memories';
  // A cold scoped read scores only its own sources. Its targets are
  // restricted after LIMIT so out-of-scope neighbours can still take a slot.
  const { rows } = await client.query(`
    ${materialize ? `WITH active_embeddings AS MATERIALIZED (
      SELECT id, embedding::real[]::vector AS embedding
      FROM memories WHERE embedding IS NOT NULL AND status = 'active'
    )` : ''}
    SELECT a.id AS source_id, b.id AS target_id,
           1 - (a.embedding <=> b.embedding) AS similarity
    FROM ${relation} a
    CROSS JOIN LATERAL (
      SELECT id, embedding
      FROM ${relation}
      WHERE id != a.id
        ${materialize ? '' : "AND embedding IS NOT NULL AND status = 'active'"}
      ORDER BY embedding <=> a.embedding
      LIMIT 3
    ) b
    WHERE 1 - (a.embedding <=> b.embedding) >= 0.8
      ${materialize ? '' : "AND a.embedding IS NOT NULL AND a.status = 'active'"}
      ${scope ? 'AND a.id = ANY($1::uuid[]) AND b.id = ANY($1::uuid[])' : ''}
  `, scope ? [[...scope]] : []);

  const edges = new Map();
  for (const { source_id: source, target_id: target, similarity } of rows) {
    const key = graphEdgeKey(source, target);
    if (!edges.has(key)) edges.set(key, { source, target, type: 'similar', weight: parseFloat(similarity) });
  }
  return edges;
}

function coversGraphScope(entry, token, scope) {
  return entry?.token === token && (!entry.scope || (scope && scope.isSubsetOf(entry.scope)));
}

async function getGraphSimilarity(client, scope) {
  // A federated write can change an embedding without moving max(updated_at),
  // and a late commit can land below the latest visible sequence. Hash the
  // embedded set’s revisions without detoasting the vectors.
  // The relation OID changes when a snapshot restore recreates the table.
  const { rows: [snapshot] } = await client.query(`
    SELECT count(*) AS active_count, count(embedding) AS embedded_count,
           max(updated_at)::text AS last_updated, 'memories'::regclass::oid AS relation_id,
           md5(string_agg(sync_sequence::text, ',' ORDER BY sync_sequence)
             FILTER (WHERE embedding IS NOT NULL)) AS revisions
    FROM memories WHERE status = 'active'
  `);
  const token = JSON.stringify(snapshot);
  while (!coversGraphScope(graphSimilarityCache, token, scope) && graphSimilarityPending) {
    if (coversGraphScope(graphSimilarityPending, token, scope)) return graphSimilarityPending.promise;
    // A miss outside the in-flight snapshot or scope waits its turn.
    // Its transaction can still compute its own edges if the prior read fails.
    await graphSimilarityPending.promise.catch(() => {});
  }
  if (coversGraphScope(graphSimilarityCache, token, scope)) return graphSimilarityCache.edges;

  const promise = computeGraphSimilarity(client, Number(snapshot.embedded_count), scope).then(edges => {
    graphSimilarityCache = { token, scope, edges };
    return edges;
  }).finally(() => {
    graphSimilarityPending = undefined;
  });
  graphSimilarityPending = { token, scope, promise };
  return promise;
}

/**
 * Get graph data for visualization. When sourceIds is supplied (#10953), both
 * endpoints of each returned edge must be in scope. Neighbours outside the
 * scope still compete for the global top-three slots.
 */
export async function getGraphData({ sourceIds } = {}) {
  const scope = graphScope(sourceIds);
  if (scope?.size === 0) return { nodes: [], edges: [] };
  const scopeParams = scope ? [[...scope]] : [];
  return withTransaction(async (client) => {
    // Read the token, nodes, live links and any newly scored edges from one
    // snapshot, so neither concurrent writes nor a cache hit can mix versions.
    await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    // Build nodes
    const nodesResult = await client.query(`
      SELECT id, type, category, summary, importance
      FROM memories WHERE status = 'active'${scope ? ' AND id = ANY($1::uuid[])' : ''}
    `, scopeParams);

    const nodes = nodesResult.rows.map(r => ({
      id: r.id,
      type: r.type,
      category: r.category,
      summary: r.summary,
      importance: r.importance
    }));

    // Build edges from explicit links
    // A symmetric 'related' pair is stored twice; keep one row per pair. Directed
    // types are one row each and keep their source -> target orientation.
    const linksResult = await client.query(`
      SELECT ml.source_id AS source, ml.target_id AS target, ml.link_type
      FROM memory_links ml
      JOIN memories ms ON ms.id = ml.source_id AND ms.status = 'active'
      JOIN memories mt ON mt.id = ml.target_id AND mt.status = 'active'
      WHERE (ml.link_type <> 'related' OR ml.source_id < ml.target_id)
        ${scope ? 'AND ml.source_id = ANY($1::uuid[]) AND ml.target_id = ANY($1::uuid[])' : ''}
    `, scopeParams);

    const edges = linksResult.rows.map(r => ({
      source: r.source,
      target: r.target,
      type: 'linked',
      linkType: r.link_type,
      weight: 1.0
    }));

    const linkedPairs = new Set(edges.map(e => graphEdgeKey(e.source, e.target)));
    const similarityEdges = await getGraphSimilarity(client, scope);
    for (const [key, edge] of similarityEdges) {
      if (scope && (!scope.has(edge.source) || !scope.has(edge.target))) continue;
      if (!linkedPairs.has(key)) edges.push({ ...edge });
    }

    return { nodes, edges };
  });
}

/**
 * Ids of active memories with a NULL embedding — the backfill target for
 * "embed missing" (a record whose embedding generation failed or never ran).
 * Returned as a Set for O(1) membership tests by the bridge.
 */
export async function getMemoryIdsMissingEmbedding() {
  const result = await query(`
    SELECT id FROM memories WHERE embedding IS NULL AND status = 'active'
  `);
  return new Set(result.rows.map(r => r.id));
}

/**
 * Link two memories
 */
export async function linkMemories(sourceId, targetId, { linkType = DEFAULT_MEMORY_LINK_TYPE, note = null, createdBy = 'user' } = {}) {
  if (!UUID_RE.test(sourceId) || !UUID_RE.test(targetId)) return { success: false, error: 'Memory not found' };
  // Verify both exist
  const check = await query(
    'SELECT id FROM memories WHERE id = ANY($1)',
    [[sourceId, targetId]]
  );
  if (check.rows.length < 2) return { success: false, error: 'Memory not found' };

  // Only the symmetric 'related' type gets a reverse row; a directed type is one row.
  const values = isSymmetricMemoryLinkType(linkType)
    ? '($1, $2, $3, $4, $5), ($2, $1, $3, $4, $5)'
    : '($1, $2, $3, $4, $5)';
  await query(
    `INSERT INTO memory_links (source_id, target_id, link_type, note, created_by) VALUES ${values}
     ON CONFLICT DO NOTHING`,
    [sourceId, targetId, linkType, note, createdBy]
  );

  const stored = await query(
    'SELECT id FROM memory_links WHERE source_id = $1 AND target_id = $2 AND link_type = $3',
    [sourceId, targetId, linkType]
  );
  return { success: true, sourceId, targetId, linkType, linkId: stored.rows[0]?.id ?? null };
}

// =============================================================================
// Maintenance Operations
// =============================================================================

/**
 * Consolidate similar memories (merge duplicates)
 */
export async function consolidateMemories(threshold = 0.9, dryRun = false, { reason = 'Consolidated duplicate' } = {}) {
  const params = [threshold];
  // Use per-row KNN via HNSW index to find near-duplicates (avoids O(n²) self-join)
  const result = await query(`
    SELECT a.id AS id_a, a.summary AS summary_a, a.importance AS importance_a,
           b.id AS id_b, b.summary AS summary_b, b.importance AS importance_b,
           1 - (a.embedding <=> b.embedding) AS similarity
    FROM memories a
    CROSS JOIN LATERAL (
      SELECT id, summary, importance, embedding
      FROM memories
      WHERE id > a.id AND embedding IS NOT NULL AND status = 'active'
        AND ${excludePersistentMindWhere(params)}
      ORDER BY embedding <=> a.embedding
      LIMIT 5
    ) b
    WHERE a.embedding IS NOT NULL AND a.status = 'active'
      AND ${excludePersistentMindWhere(params, 'a.')}
      AND 1 - (a.embedding <=> b.embedding) >= $1
    ORDER BY similarity DESC
  `, params);

  // Build clusters using union-find
  const parent = new Map();
  const find = (x) => {
    if (!parent.has(x)) parent.set(x, x);
    if (parent.get(x) !== x) parent.set(x, find(parent.get(x)));
    return parent.get(x);
  };
  const union = (a, b) => parent.set(find(a), find(b));

  for (const row of result.rows) {
    union(row.id_a, row.id_b);
  }

  // Group by cluster root
  const clusters = new Map();
  const allIds = new Set();
  for (const row of result.rows) {
    allIds.add(row.id_a);
    allIds.add(row.id_b);
  }

  const summaryMap = new Map();
  for (const row of result.rows) {
    summaryMap.set(row.id_a, row.summary_a);
    summaryMap.set(row.id_b, row.summary_b);
  }

  for (const id of allIds) {
    const root = find(id);
    if (!clusters.has(root)) clusters.set(root, []);
    clusters.get(root).push(id);
  }

  const duplicateClusters = Array.from(clusters.values()).filter(c => c.length > 1);

  if (dryRun) {
    return {
      dryRun: true,
      clustersFound: duplicateClusters.length,
      memoriesAffected: duplicateClusters.reduce((sum, c) => sum + c.length, 0),
      clusters: duplicateClusters.map(c => c.map(id => ({
        id,
        summary: summaryMap.get(id) || ''
      })))
    };
  }

  const archivedIds = await withTransaction(async client => {
    // Lock the complete candidate set in a stable order before choosing keepers.
    // Concurrent consolidation cannot retire a keeper selected from stale state.
    const lockParams = [[...allIds]];
    const locked = await client.query(
      `SELECT id, importance FROM memories WHERE id = ANY($1::uuid[]) AND status = 'active' AND ${excludePersistentMindWhere(lockParams)} ORDER BY id FOR UPDATE`,
      lockParams
    );
    const active = new Map(locked.rows.map(row => [row.id, row.importance]));
    const archived = [];
    for (const cluster of duplicateClusters) {
      const members = cluster.filter(id => active.has(id))
        .sort((a, b) => active.get(b) - active.get(a) || a.localeCompare(b));
      if (members.length < 2) continue;
      const [keeper, ...duplicates] = members;
      await client.query("UPDATE memories SET status = 'archived', archive_reason = $2 WHERE id = ANY($1::uuid[])", [duplicates, reason]);
      await client.query(
        "INSERT INTO memory_links (source_id, target_id, link_type, note) SELECT $1::uuid, unnest($2::uuid[]), 'supersedes', $3 ON CONFLICT DO NOTHING",
        [keeper, duplicates, reason]
      );
      archived.push(...duplicates);
    }
    return archived;
  });
  const merged = archivedIds.length;
  for (const id of archivedIds) cosEvents.emit('memory:deleted', { id, hard: false });

  console.log(`🧠 Consolidated ${merged} duplicate memories into ${duplicateClusters.length} clusters`);
  return { merged, clusters: duplicateClusters.length };
}

/**
 * Clear expired memories
 */
export async function clearExpired() {
  const params = [];
  const result = await query(`
    UPDATE memories SET status = 'expired'
    WHERE status = 'active' AND expires_at IS NOT NULL AND expires_at < NOW()
      AND ${excludePersistentMindWhere(params)}
  `, params);

  const cleared = result.rowCount;
  console.log(`🧠 Cleared ${cleared} expired memories`);
  return { cleared };
}

// =============================================================================
// Stats
// =============================================================================

/**
 * Get memory stats
 */
export async function getStats() {
  const result = await query(`
    SELECT
      COUNT(*) AS total,
      COUNT(*) FILTER (WHERE status = 'active') AS active,
      COUNT(*) FILTER (WHERE status = 'archived') AS archived,
      COUNT(*) FILTER (WHERE status = 'expired') AS expired,
      COUNT(*) FILTER (WHERE status = 'pending_approval') AS pending_approval,
      COUNT(*) FILTER (WHERE embedding IS NOT NULL) AS with_embeddings,
      MAX(updated_at) AS last_updated
    FROM memories
  `);

  const row = result.rows[0];

  // Type breakdown
  const typeResult = await query(`
    SELECT type, COUNT(*) AS count FROM memories GROUP BY type
  `);
  const byType = {};
  for (const r of typeResult.rows) byType[r.type] = parseInt(r.count, 10);

  // Category breakdown
  const catResult = await query(`
    SELECT category, COUNT(*) AS count FROM memories GROUP BY category
  `);
  const byCategory = {};
  for (const r of catResult.rows) byCategory[r.category] = parseInt(r.count, 10);

  return {
    total: parseInt(row.total, 10),
    active: parseInt(row.active, 10),
    archived: parseInt(row.archived, 10),
    expired: parseInt(row.expired, 10),
    pendingApproval: parseInt(row.pending_approval, 10),
    withEmbeddings: parseInt(row.with_embeddings, 10),
    byType,
    byCategory,
    lastUpdated: row.last_updated?.toISOString() ?? null
  };
}

/**
 * Invalidate caches — no-op for PostgreSQL (no in-memory caches)
 */
export function invalidateCaches() {
  // PostgreSQL handles all caching internally
}

/**
 * Flush BM25 index — no-op for PostgreSQL (tsvector is always consistent)
 */
export async function flushBM25Index() {
  // No-op: tsvector indexes are maintained transactionally
}

/** One fading, owned, unreviewed source; selection never records access. */
// Keep the read-time SQL formula aligned with fadedPersistentMindMemoryImportance.
export async function selectMindMemoryForReview(mindId) {
  const result = await query(`
    SELECT ${MEMORY_READ_COLUMNS} FROM memories
    WHERE source_agent_id = $1 AND status = 'active'
      AND NOT (COALESCE(tags, '{}'::text[]) && $2::text[])
      AND created_at < NOW() - INTERVAL '30 days'
      AND importance * POWER(0.5::double precision,
        GREATEST(0, EXTRACT(EPOCH FROM (NOW() - COALESCE(last_accessed, created_at))) / 86400.0 - 30) / 90
      ) < 0.15
      AND NOT (last_review IS NOT NULL
        AND last_review->>'expectedVersion' = version::text
        AND last_review->>'latestVerdict' IN ('keep', 'learn', 'archive', 'defer'))
    ORDER BY created_at ASC, id ASC LIMIT 1
  `, [mindId, PERSISTENT_MIND_PRIVATE_TAGS]);
  return result.rows[0] ? rowToMemory(result.rows[0]) : null;
}
