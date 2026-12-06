/**
 * PostgreSQL memory stats, cache invalidation, and decay/review selection operations.
 */

import { PERSISTENT_MIND_PRIVATE_TAGS } from '../../lib/persistent/persistentMindMemory.js';
import { query } from '../../lib/db.js';
import {
  MEMORY_READ_COLUMNS,
  rowToMemory,
} from './memoryDBShared.js';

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
