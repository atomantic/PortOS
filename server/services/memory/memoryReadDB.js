/**
 * PostgreSQL memory read/query operations (single/batch reads, history,
 * pagination, access recording, and missing-embedding lookups).
 */

import { query, withTransaction } from '../../lib/db.js';
import { UUID_RE } from '../../lib/fileCore.js';
import {
  MEMORY_READ_COLUMNS,
  buildMemoryFilterWhere,
  memoryIdList,
  rowToMemory,
  rowToMeta,
} from './memoryDBShared.js';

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

export async function getMemory(id, { recordAccess = true } = {}) {
  if (!UUID_RE.test(id)) return null;
  const result = await query(`SELECT ${MEMORY_READ_COLUMNS}, embedding FROM memories WHERE id = $1`, [id]);
  if (result.rows.length === 0) return null;

  const memory = rowToMemory(result.rows[0]);
  if (recordAccess) {
    // Update access stats
    await query(
      'UPDATE memories SET access_count = access_count + 1, last_accessed = NOW() WHERE id = $1',
      [id]
    );
    memory.accessCount += 1;
    memory.lastAccessed = new Date().toISOString();
  }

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
    `SELECT id, type, category, tags, summary, confidence, importance, created_at, status, source_app_id, source_agent_id
     FROM memories ${where}
     ORDER BY ${sortBy} ${sortOrder}, id ASC
     LIMIT $${paramIdx++} OFFSET $${paramIdx++}`,
    [...params, limit, offset]
  );

  const memories = dataResult.rows.map(rowToMeta);
  return { total, memories };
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
