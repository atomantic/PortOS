/**
 * PostgreSQL memory maintenance, decay/review selection, stats, and timeline/aggregation operations.
 */

import { PERSISTENT_MIND_PRIVATE_TAGS } from '../../lib/persistent/persistentMindMemory.js';
import { query, withTransaction } from '../../lib/db.js';
import { cosEvents } from '../cos/cosEvents.js';
import {
  MEMORY_READ_COLUMNS,
  excludePersistentMindWhere,
  rowToMemory,
  rowToMeta,
} from './memoryDBShared.js';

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
// Maintenance & Decay Operations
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
// Stats & Decay Review Selection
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
