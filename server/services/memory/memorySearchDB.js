/**
 * PostgreSQL memory search operations: pgvector semantic search, hybrid
 * tsvector + vector Reciprocal Rank Fusion (RRF), and BM25 compatibility shims.
 */

import { query, arrayToPgvector } from '../../lib/db.js';
import { excludePersistentMindWhere, rowToMeta } from './memoryDBShared.js';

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

/**
 * Flush BM25 index — no-op for PostgreSQL (tsvector is always consistent)
 */
export async function flushBM25Index() {
  // No-op: tsvector indexes are maintained transactionally
}
