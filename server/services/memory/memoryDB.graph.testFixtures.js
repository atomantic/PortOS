import pg from 'pg';
import { vi } from 'vitest';
import { query } from '../../lib/db.js';
import { DEFAULT_MEMORY_CONFIG } from './memoryConfig.js';

const DIM = DEFAULT_MEMORY_CONFIG.embeddingDimension;

export const resetMemories = async () => {
  await query('DELETE FROM memories');
  await query('DELETE FROM memory_tombstones');
};

// Observe graph statements on their pool connection and check settings after
// COMMIT/ROLLBACK, before releasing that connection.
export function observeGraph({
  afterNodes, afterSnapshot, beforeSimilarity, embeddedCount, countOffset = 0,
  failSimilarity = false, explain = false,
} = {}) {
  const original = pg.Client.prototype.query;
  const observation = { statements: [], settings: null, restored: null, directed: [], plan: null, snapshot: null };
  const graphClients = new Set();
  const spy = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (...args) {
    const sql = args[0];
    if (typeof sql === 'string' && sql.startsWith('SET TRANSACTION ISOLATION LEVEL')) graphClients.add(this);
    if (!graphClients.has(this) || typeof sql !== 'string') return original.apply(this, args);
    observation.statements.push(sql);
    return (async () => {
      if (sql.includes('CROSS JOIN LATERAL')) {
        await beforeSimilarity?.();
        observation.settings = (await original.call(this, `SELECT
          current_setting('work_mem') AS work_mem,
          current_setting('transaction_isolation') AS isolation,
          current_setting('transaction_read_only') AS read_only`)).rows[0];
        if (failSimilarity) await original.call(this, 'SELECT 1 / 0');
        // The real statement and parameters, planned inside the same snapshot.
        if (explain) observation.plan = (await original.call(this, 'EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ' + sql, args[1])).rows[0]['QUERY PLAN'][0].Plan;
      }
      const result = await original.apply(this, args);
      if (sql.includes('SELECT id, type, category, summary, importance')) await afterNodes?.();
      if (sql.includes('count(embedding)')) {
        const snapshot = result.rows[0];
        observation.snapshot = { ...snapshot };
        await afterSnapshot?.();
        // Shift both counts equally to reach the byte boundary with a small
        // fixture while preserving which real rows each SQL aggregate counts.
        if (countOffset) {
          snapshot.active_count = String(Number(snapshot.active_count) + countOffset);
          snapshot.embedded_count = String(Number(snapshot.embedded_count) + countOffset);
        }
        if (embeddedCount !== undefined) snapshot.embedded_count = String(embeddedCount);
      }
      if (sql.includes('CROSS JOIN LATERAL')) observation.directed = result.rows;
      if (sql === 'COMMIT' || sql === 'ROLLBACK') {
        graphClients.delete(this);
        observation.restored = (await original.call(this, `SELECT
          current_setting('work_mem') AS work_mem,
          current_setting('transaction_isolation') AS isolation,
          current_setting('transaction_read_only') AS read_only`)).rows[0];
      }
      return result;
    })();
  });
  return { observation, restore: () => spy.mockRestore() };
}

// The pre-optimization query is the compatibility oracle, including its
// intentionally unspecified choice among equal-distance cutoff candidates.
export const legacyGraphSimilarity = `
  SELECT a.id AS source_id, b.id AS target_id,
         1 - (a.embedding <=> b.embedding) AS similarity
  FROM memories a
  CROSS JOIN LATERAL (
    SELECT id, embedding FROM memories
    WHERE id != a.id AND embedding IS NOT NULL AND status = 'active'
    ORDER BY embedding <=> a.embedding LIMIT 3
  ) b
  WHERE a.embedding IS NOT NULL AND a.status = 'active'
    AND 1 - (a.embedding <=> b.embedding) >= 0.8
`;

export const sortedDirected = rows => [...rows].sort((a, b) =>
  a.source_id.localeCompare(b.source_id) || a.target_id.localeCompare(b.target_id));

export async function seedGraphVectors(count, runQuery = query) {
  // Synthetic full-dimensional float32 vectors; no live records. The row
  // offset breaks the modulo formula's 997-row repetition (and cutoff ties).
  await runQuery(`
    INSERT INTO memories (id, type, content, summary, embedding)
    SELECT md5(i::text)::uuid, 'fact', 'Synthetic graph fixture', 'Synthetic graph fixture',
      ARRAY(SELECT ((i * 17 + j * 31) % 997)::real / 997 + i::real / 10000
            FROM generate_series(1, $2::int) j)::vector
    FROM generate_series(1, $1::int) i
  `, [count, DIM]);
}
