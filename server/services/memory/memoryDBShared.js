/**
 * Shared PostgreSQL row mappers, filter builders, and write helpers for the
 * memoryDB sibling modules.
 */

import { PERSISTENT_MIND_ID, PERSISTENT_MIND_PRIVATE_TAGS } from '../../lib/persistent/persistentMindMemory.js';
import { pgvectorToArray, arrayToPgvector } from '../../lib/db.js';
import { UUID_RE } from '../../lib/fileCore.js';
import { DEFAULT_MEMORY_CONFIG } from './memoryConfig.js';

// Every column rowToMemory reads except `embedding`. Include the pgvector
// value only when needed to avoid transferring and parsing 768 floats per row.
export const MEMORY_READ_COLUMNS = `id, version, archive_reason, last_review, review_origin, type, content, summary, category, tags,
  source_task_id, source_agent_id, source_app_id, embedding_model, confidence, importance, access_count, last_accessed,
  created_at, updated_at, expires_at, status, origin_instance_id`;

const MEMORY_META_FIELDS = ['id', 'type', 'category', 'tags', 'summary', 'confidence', 'importance', 'created_at', 'status', 'source_app_id', 'source_task_id', 'source_agent_id'];

/**
 * Columns rowToMeta reads, for list/search selects. `prefix` ('m.') qualifies them in
 * joined queries; `includeSourceAgent: false` omits the agent id from a response that must not expose it.
 */
export function memoryMetaColumns({ prefix = '', includeSourceAgent = true } = {}) {
  return MEMORY_META_FIELDS
    .filter(col => includeSourceAgent || col !== 'source_agent_id')
    .map(col => prefix + col)
    .join(', ');
}
export const MEMORY_META_COLUMNS = memoryMetaColumns();

export function memoryIdList(ids) {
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
export function rowToMemory(row) {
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
export function rowToMeta(row) {
  return {
    id: row.id,
    type: row.type,
    category: row.category,
    tags: row.tags || [],
    summary: row.summary,
    confidence: row.confidence ?? null,
    importance: row.importance,
    createdAt: row.created_at.toISOString(),
    status: row.status,
    sourceAppId: row.source_app_id,
    sourceAgentId: row.source_agent_id,
    sourceTaskId: row.source_task_id ?? null,
  };
}

// `startParamIdx` is the $N number of params[0], so callers whose array already
// holds earlier binds (e.g. a search vector) get placeholders that line up.
export function excludePersistentMindWhere(params, prefix = '', startParamIdx = 1) {
  const sourceParam = startParamIdx + params.length;
  params.push(PERSISTENT_MIND_ID);
  const tagsParam = startParamIdx + params.length;
  params.push(PERSISTENT_MIND_PRIVATE_TAGS);
  return `${prefix}source_agent_id IS DISTINCT FROM $${sourceParam} AND NOT COALESCE(${prefix}tags && $${tagsParam}, false)`;
}

// The `embedding` column is a fixed-dimension pgvector (768). Now that the
// embedding provider/model is user-configurable, a mismatched model can yield a
// vector of a different length — Postgres would then throw "expected 768
// dimensions" on EVERY insert, aborting the whole bridge resync. Store NULL with
// one clear warning instead; the record stays un-searchable until it's
// re-embedded with a matching-dimension model. Returns `{ value, model }` for
// the embedding + embedding_model columns so both stay consistent; `model` is
// the ACTIVE embedding model that produced the vector (#18296), not the default.
export async function embeddingColumns(embedding) {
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
 * Insert 'related' links as symmetric (id, relId) + (relId, id) pairs, matching
 * the getGraphData `source_id < target_id` dedupe. Returns the unique non-self
 * target ids.
 */
export async function insertSymmetricRelatedLinks(client, id, relatedIds) {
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

/**
 * Build shared memory filters as SQL conditions plus bound params.
 * `startParamIdx` is the $N number of the first filter param, so search queries
 * that bind earlier values (e.g. a query vector) keep their placeholders aligned.
 * `nextParamIdx` is the number the next bind would take. `where` is the
 * `WHERE ...` clause ('' when unfiltered); `conditions` lets callers join
 * the filters into a larger WHERE.
 */
export function buildMemoryFilterWhere(options = {}, { startParamIdx = 1, defaultStatus = 'active' } = {}) {
  const conditions = [];
  const params = [];
  const nextIdx = () => startParamIdx + params.length;
  const bind = value => {
    const placeholder = `$${nextIdx()}`;
    params.push(value);
    return placeholder;
  };

  conditions.push(`status = ${bind(options.status || defaultStatus)}`);

  if (options.types?.length > 0) conditions.push(`type = ANY(${bind(options.types)})`);
  if (options.categories?.length > 0) conditions.push(`category = ANY(${bind(options.categories)})`);
  if (options.tags?.length > 0) conditions.push(`tags && ${bind(options.tags)}`);

  if (options.appId === '__not_brain') {
    conditions.push(`(source_app_id IS NULL OR source_app_id != 'brain')`);
  } else if (options.appId) {
    conditions.push(`source_app_id = ${bind(options.appId)}`);
  }

  if (options.sourceAgentId) conditions.push(`source_agent_id = ${bind(options.sourceAgentId)}`);

  if (options.sourceTaskId !== undefined) {
    if (options.sourceTaskId === null) conditions.push('source_task_id IS NULL');
    else conditions.push(`source_task_id = ${bind(options.sourceTaskId)}`);
  }

  if (options.excludePersistentMind) conditions.push(excludePersistentMindWhere(params, '', startParamIdx));

  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  return { conditions, where, params, nextParamIdx: nextIdx() };
}
