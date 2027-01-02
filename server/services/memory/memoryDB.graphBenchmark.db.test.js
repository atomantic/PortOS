// test-memo: never — opt-in EXPLAIN benchmark depends on live Postgres planner state.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { close, ensureSchema, withTransaction } from '../../lib/db.js';
import { DEFAULT_MEMORY_CONFIG } from './memoryConfig.js';
import { legacyGraphSimilarity, observeGraph, resetMemories, seedGraphVectors, sortedDirected } from './memoryDB.graph.testFixtures.js';
import { getGraphData } from './memoryLinksDB.js';

const DIM = DEFAULT_MEMORY_CONFIG.embeddingDimension;

describe.skipIf(!process.env.MEMORY_GRAPH_BENCHMARK)('memoryDB graph benchmark', () => {
  beforeAll(async () => {
    await ensureSchema();
    await resetMemories();
  });

  afterAll(async () => {
    try {
      await resetMemories();
    } finally {
      await close();
    }
  });

  // Explicit opt-in experiment: no machine-dependent timing assertions.
  it('compares stored-vector EXPLAIN plans at 512 and 1024 rows', async () => {
    await seedGraphVectors(12);
    const probe = observeGraph();
    let optimized;
    try {
      await getGraphData();
      optimized = probe.observation.statements.find(sql => sql.includes('CROSS JOIN LATERAL'));
    } finally {
      probe.restore();
    }
    expect(optimized).toBeDefined();
    for (const count of [512, 1024]) {
      await withTransaction(async client => {
        // Match the issue's controlled exact-scan fixture. The production table
        // has an HNSW index whose approximate plan can mask the storage cost.
        await client.query(`CREATE TEMP TABLE memories (
          id uuid, type text, content text, summary text,
          embedding vector(${DIM}), status text DEFAULT 'active'
        ) ON COMMIT DROP`);
        await seedGraphVectors(count, client.query.bind(client));
        await client.query('ANALYZE memories');
        await client.query("SET LOCAL work_mem = '64MB'");
        const cutoffs = await client.query(`
          WITH active_embeddings AS MATERIALIZED (
            SELECT id, embedding::real[]::vector AS embedding FROM memories
          )
          SELECT count(*)::int AS ties FROM active_embeddings a
          CROSS JOIN LATERAL (
            SELECT array_agg(distance ORDER BY distance) AS distances FROM (
              SELECT embedding <=> a.embedding AS distance FROM active_embeddings
              WHERE id != a.id ORDER BY distance LIMIT 4
            ) nearest
          ) b WHERE b.distances[3] = b.distances[4]
        `);
        expect(cutoffs.rows[0].ties).toBe(0);
        const oldRows = (await client.query(legacyGraphSimilarity)).rows;
        const newRows = (await client.query(optimized)).rows;
        expect(sortedDirected(newRows)).toEqual(sortedDirected(oldRows));
        for (const [strategy, sql] of [['legacy', legacyGraphSimilarity], ['unpacked', optimized]]) {
          const result = await client.query('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ' + sql);
          const plan = result.rows[0]['QUERY PLAN'][0];
          const root = plan.Plan;
          if (strategy === 'unpacked') {
            expect(root['Temp Read Blocks']).toBe(0);
            expect(root['Temp Written Blocks']).toBe(0);
          }
          console.log(`Graph fixture rows=${count} strategy=${strategy} ms=${plan['Execution Time']} sharedHits=${root['Shared Hit Blocks']} localHits=${root['Local Hit Blocks']} tempRead=${root['Temp Read Blocks']} tempWritten=${root['Temp Written Blocks']} directed=${newRows.length}`);
        }
      });
    }
  }, 60000);
});
