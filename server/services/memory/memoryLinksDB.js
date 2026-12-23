/**
 * PostgreSQL memory graph links and similarity edge operations.
 */

import { withTransaction } from '../../lib/db.js';
import { UUID_RE } from '../../lib/fileCore.js';
import { DEFAULT_MEMORY_CONFIG } from './memoryConfig.js';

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
 *
 * Optional `limit`, `types`, and `categories` filter and bound the returned
 * active memories ordered by importance descending, then recency descending.
 */
export async function getGraphData({ sourceIds, limit, types, categories } = {}) {
  const scope = graphScope(sourceIds);
  if (scope?.size === 0) return { nodes: [], edges: [], totalActive: 0 };

  const conditions = [`status = 'active'`];
  const nodeParams = [];
  if (scope) {
    nodeParams.push([...scope]);
    conditions.push(`id = ANY($${nodeParams.length}::uuid[])`);
  }
  const hasTypes = Array.isArray(types) && types.length > 0;
  if (hasTypes) {
    nodeParams.push(types);
    conditions.push(`type = ANY($${nodeParams.length}::text[])`);
  }
  const hasCategories = Array.isArray(categories) && categories.length > 0;
  if (hasCategories) {
    nodeParams.push(categories);
    conditions.push(`category = ANY($${nodeParams.length}::text[])`);
  }
  const hasLimit = limit !== undefined && limit !== null;
  let limitClause = '';
  if (hasLimit) {
    nodeParams.push(limit);
    limitClause = ` ORDER BY importance DESC NULLS LAST, COALESCE(updated_at, created_at) DESC NULLS LAST LIMIT $${nodeParams.length}`;
  }
  const hasNarrowingFilter = hasLimit || hasTypes || hasCategories;

  return withTransaction(async (client) => {
    // Read the token, nodes, live links and any newly scored edges from one
    // snapshot, so neither concurrent writes nor a cache hit can mix versions.
    await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    // Build nodes
    const nodesResult = await client.query(`
      SELECT id, type, category, summary, importance, COUNT(*) OVER()::int AS total_active
      FROM memories WHERE ${conditions.join(' AND ')}${limitClause}
    `, nodeParams);

    const totalActive = nodesResult.rows.length > 0 ? Number(nodesResult.rows[0].total_active) : 0;
    const nodes = nodesResult.rows.map(r => ({
      id: r.id,
      type: r.type,
      category: r.category,
      summary: r.summary,
      importance: r.importance
    }));

    if (nodes.length === 0) return { nodes: [], edges: [], totalActive: 0 };

    const edgeScope = hasNarrowingFilter ? new Set(nodes.map(n => n.id)) : scope;
    const edgeScopeParams = edgeScope ? [[...edgeScope]] : [];

    // Build edges from explicit links
    // A symmetric 'related' pair is stored twice; keep one row per pair. Directed
    // types are one row each and keep their source -> target orientation.
    const linksResult = await client.query(`
      SELECT ml.source_id AS source, ml.target_id AS target, ml.link_type
      FROM memory_links ml
      JOIN memories ms ON ms.id = ml.source_id AND ms.status = 'active'
      JOIN memories mt ON mt.id = ml.target_id AND mt.status = 'active'
      WHERE (ml.link_type <> 'related' OR ml.source_id < ml.target_id)
        ${edgeScope ? 'AND ml.source_id = ANY($1::uuid[]) AND ml.target_id = ANY($1::uuid[])' : ''}
    `, edgeScopeParams);

    const edges = linksResult.rows.map(r => ({
      source: r.source,
      target: r.target,
      type: 'linked',
      linkType: r.link_type,
      weight: 1.0
    }));

    const linkedPairs = new Set(edges.map(e => graphEdgeKey(e.source, e.target)));
    const similarityEdges = await getGraphSimilarity(client, edgeScope);
    for (const [key, edge] of similarityEdges) {
      if (edgeScope && (!edgeScope.has(edge.source) || !edgeScope.has(edge.target))) continue;
      if (!linkedPairs.has(key)) edges.push({ ...edge });
    }

    return { nodes, edges, totalActive };
  });
}
