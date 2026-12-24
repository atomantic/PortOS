/**
 * Creative Ingredients Catalog — scrap CRUD.
 *
 * catalog_scraps: raw source text (paste/import). A long paste chunks into a
 * parent row (full text, chunk_index 0) + N child rows the extractor reads in
 * document order. Thin SQL wrappers over `catalog_scraps`; no business logic.
 *
 * Storage: `db-primary` — federated through the catalog peer sync (`sync_feed` streams).
 * A scrap is the provenance grouping seam alongside refs: `catalog_ingredient_sources`
 * links each extracted ingredient back to the scrap it came from.
 */

import { query, withTransaction, arrayToPgvector } from '../../lib/db.js';
import { chunkRawText } from '../../lib/catalog/catalogChunking.js';
import { getInstanceId } from '../instanceIdentity.js';
import { newScrapId, rowToScrap } from './shared.js';
import { toPgJson } from '../../lib/pgJson.js';

// `{ client }` is optional — when supplied, the INSERT runs on the caller's
// transaction client so a bulk-import batch can commit-or-rollback its scraps
// alongside the ingredients + source links (see POST /api/catalog/bulk-import).
// Absent, falls through to the pool-level `query` as before. Mirrors the same
// option on `createIngredient` / `linkIngredientToSource`.
export async function createScrap({ id: explicitId, title, rawText, sourceKind = 'paste', metadata = {}, embedding = null, embeddingModel = null, chunkIndex = 0, parentScrapId = null } = {}, { client } = {}) {
  if (!rawText) throw new Error('rawText is required');
  const id = explicitId || newScrapId();
  const originInstanceId = await getInstanceId();
  const exec = client ? client.query.bind(client) : query;
  const result = await exec(
    `INSERT INTO catalog_scraps
       (id, title, raw_text, source_kind, metadata, embedding, embedding_model, origin_instance_id, chunk_index, parent_scrap_id)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, $10)
     RETURNING *`,
    [
      id,
      title || null,
      rawText,
      sourceKind,
      toPgJson(metadata || {}),
      embedding ? arrayToPgvector(embedding) : null,
      embeddingModel,
      originInstanceId,
      chunkIndex,
      parentScrapId,
    ],
  );
  return rowToScrap(result.rows[0]);
}

export async function createScrapsBatch(scraps = [], { client } = {}) {
  if (!scraps.length) return [];
  for (const s of scraps) {
    if (!s?.rawText) throw new Error('rawText is required');
  }
  if (!client) {
    return withTransaction((tx) => createScrapsBatch(scraps, { client: tx }));
  }
  const originInstanceId = await getInstanceId();
  const prepared = scraps.map((s) => ({
    id: s.id || newScrapId(),
    title: s.title || null,
    rawText: s.rawText,
    sourceKind: s.sourceKind || 'paste',
    metadata: toPgJson(s.metadata || {}),
    embedding: s.embedding ? arrayToPgvector(s.embedding) : null,
    embeddingModel: s.embeddingModel ?? null,
    chunkIndex: s.chunkIndex ?? 0,
    parentScrapId: s.parentScrapId ?? null,
  }));
  const result = await client.query(
    `INSERT INTO catalog_scraps
       (id, title, raw_text, source_kind, metadata, embedding, embedding_model, origin_instance_id, chunk_index, parent_scrap_id)
     SELECT t.id, t.title, t.raw_text, t.source_kind, t.metadata, t.embedding::vector, t.embedding_model, $10, t.chunk_index, t.parent_scrap_id
       FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::jsonb[], $6::text[], $7::text[], $8::int[], $9::text[])
         WITH ORDINALITY AS t(id, title, raw_text, source_kind, metadata, embedding, embedding_model, chunk_index, parent_scrap_id, ord)
     ORDER BY t.ord
     RETURNING *`,
    [
      prepared.map((s) => s.id),
      prepared.map((s) => s.title),
      prepared.map((s) => s.rawText),
      prepared.map((s) => s.sourceKind),
      prepared.map((s) => s.metadata),
      prepared.map((s) => s.embedding),
      prepared.map((s) => s.embeddingModel),
      prepared.map((s) => s.chunkIndex),
      prepared.map((s) => s.parentScrapId),
      originInstanceId,
    ],
  );
  const byId = new Map(result.rows.map((row) => [row.id, rowToScrap(row)]));
  return prepared.map((s) => byId.get(s.id));
}

/**
 * Create a scrap, chunking a long `rawText` into a parent row + N child rows.
 *
 * The parent (chunk_index 0, parent_scrap_id NULL) stores the FULL original
 * text so the existing scrap FTS index + "view source" UI keep working. When
 * `chunkRawText` returns more than one chunk, each chunk slice is written as a
 * child row (parent_scrap_id = parent.id, chunk_index 1..N, raw_text = the
 * slice). The catalog extractor then runs per-child and unions the drafts.
 *
 * Short inputs (≤ one chunk) insert a single parent row identical to the
 * pre-chunking behavior — no children. Returns the PARENT scrap.
 *
 * Wrapped in `withTransaction` so the parent + every child commit-or-rollback
 * together — a half-written chunk set would leave the extractor unioning a
 * partial corpus.
 */
export async function createChunkedScrap({ title, rawText, sourceKind = 'paste', metadata = {} } = {}) {
  if (!rawText) throw new Error('rawText is required');
  const chunks = chunkRawText(rawText);
  if (chunks.length <= 1) {
    return createScrap({ title, rawText, sourceKind, metadata });
  }
  return withTransaction(async (client) => {
    // Parent carries the FULL text (chunk_index 0, no parent).
    const parent = await createScrap(
      { title, rawText, sourceKind, metadata, chunkIndex: 0, parentScrapId: null },
      { client },
    );
    for (let i = 0; i < chunks.length; i++) {
      await createScrap(
        {
          title,
          rawText: chunks[i],
          sourceKind,
          metadata,
          chunkIndex: i + 1,
          parentScrapId: parent.id,
        },
        { client },
      );
    }
    return parent;
  });
}

/**
 * Live child scraps for a chunked parent, ordered by chunk_index so the
 * extractor processes the corpus in document order. Returns [] for a
 * non-chunked scrap (no children).
 */
export async function listChildScraps(parentId) {
  const result = await query(
    `SELECT * FROM catalog_scraps
      WHERE parent_scrap_id = $1 AND deleted = false
      ORDER BY chunk_index ASC`,
    [parentId],
  );
  return result.rows.map(rowToScrap);
}

export async function getScrap(id) {
  const result = await query(
    `SELECT * FROM catalog_scraps WHERE id = $1 AND deleted = false`,
    [id],
  );
  return rowToScrap(result.rows[0]);
}

export async function deleteScrap(id, { hard = false } = {}) {
  if (hard) {
    // ON DELETE CASCADE (parent_scrap_id FK) removes the child chunk rows.
    await query(`DELETE FROM catalog_scraps WHERE id = $1`, [id]);
  } else {
    // Soft-delete the parent AND its child chunks together. Children are hidden
    // from the list but still sync as live scraps, so leaving them deleted=false
    // would leak orphaned chunk rows to peers (the FK CASCADE only fires on a
    // hard delete). `parent_scrap_id = id` matches the children, `id = $1` the
    // parent; `deleted = false` avoids re-stamping deleted_at on already-gone rows.
    await query(
      `UPDATE catalog_scraps SET deleted = true, deleted_at = NOW()
        WHERE (id = $1 OR parent_scrap_id = $1) AND deleted = false`,
      [id],
    );
  }
  return { success: true, id };
}

/** Brain memory records became one: scraps ingested from an old id (`[oldId, survivorId]`) name the survivor. */
export async function repointBrainMemoryScraps(aliases) {
  await query(
    `UPDATE catalog_scraps
     SET metadata = jsonb_set(metadata, '{brainId}', ($1::jsonb) -> (metadata->>'brainId')), updated_at = NOW()
     WHERE metadata->>'brainType' = 'memories' AND ($1::jsonb) ? (metadata->>'brainId')`,
    [toPgJson(Object.fromEntries(aliases))],
  );
}
