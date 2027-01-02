/**
 * Creative Ingredients Catalog — ingredient CRUD, revisions & search.
 *
 * catalog_ingredients + catalog_ingredient_revisions: the typed catalog rows
 * (characters/places/objects/ideas/scenes/concepts) and their per-edit history.
 * Also the FTS / vector / hybrid (RRF) search paths over the ingredient corpus.
 *
 * Storage: `db-primary` — federated through the catalog peer sync (`sync_feed` streams).
 * `catalog_ingredients` are typed relational records (JSONB payload, tags, embeddings,
 * generated `search_tsv`, soft-delete tombstones, sync sequence) queried by search and refs.
 */

import { isDeepStrictEqual } from 'node:util';
import { query, withTransaction, afterTransactionCommit, arrayToPgvector } from '../../lib/db.js';
import { invalidateProjectCards } from '../musicVideo/projects/projectCardCache.js';
import { reciprocalRankFusion } from '../../lib/rrfRanking.js';
import {
  getActiveCatalogType,
  getActiveCatalogTypes,
  currentPayloadSchemaVersion,
  defaultTagsForType,
} from '../../lib/catalog/catalogTypes.js';
import { getInstanceId } from '../instanceIdentity.js';
import {
  newIngredientId,
  newRevisionId,
  sanitizeBiblePayload,
  BIBLE_SANITIZERS,
  CATALOG_REVISION_RETENTION,
  REVISION_SOURCES,
  rowToIngredient,
  rowToRevision,
  CANONICAL_REFS_CTE,
  inSet,
  HAS_LIVE_HOMING_REF,
  HAS_ANY_HOMING_REF,
  HOMING_REF_KINDS_SQL,
  liveHomingTargetSql,
  STORYBOARD_PANEL_MEMBERS_SQL,
} from './shared.js';
import { listStoredIdUsages } from './storedIdUsages.js';
import { normalizeTagLists, normalizeTags } from './tags.js';
import { assertCatalogIdentityWritable, assertCatalogIdentitiesWritable, getCatalogIdentityAccessForIds } from './identityAccess.js';
import { survivingIngredientPredicate } from './identitySql.js';
import { toPgJson } from '../../lib/pgJson.js';
import { ServerError } from '../../lib/errorHandler.js';
import { escapeLikePattern } from '../../lib/textUtils.js';

// Write ONE payload key under the row lock: a card or a side panel must never
// write a stale whole payload, sanitize legacy fields away, or spend an
// embedding call. `guard(current)` may throw to refuse by type; `null` clears
// the key. Returns null for a missing row.
export async function setIngredientPayloadKey(id, key, value, { source = 'user', guard } = {}) {
  return withTransaction(async client => {
    await assertCatalogIdentityWritable(id, { client });
    const { rows: [current] } = await client.query(`SELECT * FROM catalog_ingredients
      WHERE id = catalog_canonical_ingredient_id($1) AND deleted = false FOR UPDATE`, [id]);
    if (!current) return null;
    guard?.(current);
    if (isDeepStrictEqual(current.payload?.[key], value ?? undefined)) return rowToIngredient(current);
    const { rows: [row] } = value === null
      ? await client.query('UPDATE catalog_ingredients SET payload = payload - $2::text WHERE id = $1 RETURNING *', [current.id, key])
      : await client.query(`UPDATE catalog_ingredients
          SET payload = jsonb_set(COALESCE(payload, '{}'::jsonb), ARRAY[$2::text], $3::jsonb, true)
          WHERE id = $1 RETURNING *`, [current.id, key, toPgJson(value)]);
    const updated = rowToIngredient(row);
    await recordIngredientRevision(updated, { source, client });
    return updated;
  });
}

// Like setIngredientPayloadKey for several keys in one locked write:
// `update(lockedPayload)` returns `{ key: value }` changes (`null` removes a
// key), so a multi-key edit either lands whole or not at all. Returns
// `{ ingredient, priorUpdatedAt }`, the latter being the locked row's clock
// just before this write, or null for a missing row.
export async function updateIngredientPayloadKeys(id, update, { source = 'user', guard, client, invalidateEmbedding = false } = {}) {
  if (!client) return withTransaction((tx) => updateIngredientPayloadKeys(id, update, { source, guard, client: tx, invalidateEmbedding }));
  await assertCatalogIdentityWritable(id, { client });
  const { rows: [current] } = await client.query(`SELECT * FROM catalog_ingredients
    WHERE id = catalog_canonical_ingredient_id($1) AND deleted = false FOR UPDATE`, [id]);
  if (!current) return null;
  guard?.(current);
  const priorUpdatedAt = rowToIngredient(current).updatedAt;
  const payload = current.payload && typeof current.payload === 'object' ? current.payload : {};
  const next = { ...payload };
  for (const [key, value] of Object.entries(update(payload) || {})) {
    if (value === null) delete next[key];
    else next[key] = value;
  }
  if (isDeepStrictEqual(next, payload)) return { ingredient: rowToIngredient(current), priorUpdatedAt };
  const { rows: [row] } = await client.query(`UPDATE catalog_ingredients SET payload = $2::jsonb,
    embedding = CASE WHEN $3 THEN NULL ELSE embedding END, embedding_model = CASE WHEN $3 THEN NULL ELSE embedding_model END
    WHERE id = $1 RETURNING *`, [current.id, toPgJson(next), invalidateEmbedding]);
  const ingredient = rowToIngredient(row);
  await recordIngredientRevision(ingredient, { source, client });
  return { ingredient, priorUpdatedAt };
}

export const setIngredientLock = (id, locked) => setIngredientPayloadKey(id, 'locked', locked, {
  guard: (current) => {
    if (!BIBLE_SANITIZERS[current.type]) throw new ServerError('This ingredient type has no canon lock', { status: 400 });
  },
});

export const ingredientTagLabels = (type, tags) => [...defaultTagsForType(type), ...(tags || [])];

export async function createScrapIngredients(drafts, { client }) {
  const tagLists = await normalizeTagLists(drafts.map(({ type, tags }) => ingredientTagLabels(type, tags)), { client });
  const created = [];
  for (const [index, draft] of drafts.entries()) {
    created.push(await createIngredient(draft, { client, source: 'extract', normalizedTags: tagLists[index] }));
  }
  return created;
}

export async function createIngredientsBatch(items = [], { client, source = 'user', actor = null } = {}) {
  if (!items.length) return [];
  for (const item of items) {
    if (!item?.type || !getActiveCatalogType(item.type)) throw new Error(`Invalid ingredient type: ${item?.type}`);
    if (!item.name || !String(item.name).trim()) throw new Error('name is required');
  }
  if (!client) {
    return withTransaction((tx) => createIngredientsBatch(items, { client: tx, source, actor }));
  }
  const needsTagNormalization = items.some((item) => item.normalizedTags === undefined);
  const tagLists = needsTagNormalization
    ? await normalizeTagLists(items.map(({ type, tags }) => ingredientTagLabels(type, tags)), { client })
    : null;
  const originInstanceId = await getInstanceId();
  const prepared = items.map((item, index) => {
    const sanitizedPayload = sanitizeBiblePayload(item.type, item.name, item.payload || {});
    const storedPayload = { ...sanitizedPayload, schemaVersion: currentPayloadSchemaVersion(item.type) };
    return {
      id: item.id || newIngredientId(item.type),
      type: item.type,
      name: String(item.name).trim(),
      payload: toPgJson(storedPayload),
      tags: toPgJson(item.normalizedTags ?? tagLists[index] ?? []),
      embedding: item.embedding ? arrayToPgvector(item.embedding) : null,
      embeddingModel: item.embeddingModel ?? null,
    };
  });
  const result = await client.query(
    `INSERT INTO catalog_ingredients
       (id, type, name, payload, tags, embedding, embedding_model, origin_instance_id)
     SELECT t.id, t.type, t.name, t.payload,
            ARRAY(SELECT jsonb_array_elements_text(t.tags_json)),
            t.embedding::vector, t.embedding_model, $8
       FROM unnest($1::text[], $2::text[], $3::text[], $4::jsonb[], $5::jsonb[], $6::text[], $7::text[])
         WITH ORDINALITY AS t(id, type, name, payload, tags_json, embedding, embedding_model, ord)
     ORDER BY t.ord
     RETURNING *`,
    [
      prepared.map((r) => r.id),
      prepared.map((r) => r.type),
      prepared.map((r) => r.name),
      prepared.map((r) => r.payload),
      prepared.map((r) => r.tags),
      prepared.map((r) => r.embedding),
      prepared.map((r) => r.embeddingModel),
      originInstanceId,
    ],
  );
  const byId = new Map(result.rows.map((row) => [row.id, rowToIngredient(row)]));
  const created = prepared.map((r) => byId.get(r.id));
  const src = REVISION_SOURCES.has(source) ? source : 'user';
  const cleanActor = actor ? String(actor).slice(0, 120) : null;
  await client.query(
    `INSERT INTO catalog_ingredient_revisions
       (id, ingredient_id, name, payload, tags, source, actor)
     SELECT t.id, t.ingredient_id, t.name, t.payload,
            ARRAY(SELECT jsonb_array_elements_text(t.tags_json)),
            $6, $7
       FROM unnest($1::text[], $2::text[], $3::text[], $4::jsonb[], $5::jsonb[])
         AS t(id, ingredient_id, name, payload, tags_json)`,
    [
      created.map(() => newRevisionId()),
      created.map((r) => r.id),
      created.map((r) => r.name),
      created.map((r) => toPgJson(r.payload || {})),
      created.map((r) => toPgJson(r.tags || [])),
      src,
      cleanActor,
    ],
  );
  afterTransactionCommit(client, () => invalidateProjectCards());
  return created;
}

export async function updateIngredientsBatch(items = [], { client, source = 'user', actor = null, skipWritableCheck = false } = {}) {
  if (!items.length) return [];
  if (!client) {
    return withTransaction((tx) => updateIngredientsBatch(items, { client: tx, source, actor, skipWritableCheck }));
  }
  const uniqueIds = [...new Set(items.map((item) => item.id))];
  if (!skipWritableCheck) {
    await assertCatalogIdentitiesWritable(uniqueIds, { client });
  }
  const needsTagNormalization = items.some((item) => item.normalizedTags === undefined);
  const tagLists = needsTagNormalization
    ? await normalizeTagLists(items.map(({ tags }) => tags || []), { client })
    : null;
  const prepared = items.map((item, index) => {
    const rawPayload = item.payload || {};
    const sanitizedPayload = BIBLE_SANITIZERS[item.type]
      ? sanitizeBiblePayload(item.type, item.name, rawPayload)
      : rawPayload;
    return {
      id: item.id,
      name: item.name,
      payload: toPgJson(sanitizedPayload),
      tags: toPgJson(item.normalizedTags ?? tagLists[index] ?? []),
      embedding: item.embedding ? arrayToPgvector(item.embedding) : null,
      embeddingModel: item.embeddingModel ?? null,
    };
  });

  // Partition into waves with distinct IDs so repeated explicit IDs within one
  // bundle apply in exact input order and each edit records its own revision.
  const waves = [];
  for (let i = 0; i < prepared.length; i++) {
    const item = prepared[i];
    let wave = waves.find((w) => !w.ids.has(item.id));
    if (!wave) {
      wave = { ids: new Set(), entries: [] };
      waves.push(wave);
    }
    wave.ids.add(item.id);
    wave.entries.push({ index: i, item });
  }

  const src = REVISION_SOURCES.has(source) ? source : 'user';
  const cleanActor = actor ? String(actor).slice(0, 120) : null;
  const results = new Array(items.length);
  const updatedIds = new Set();

  for (const wave of waves) {
    const waveItems = wave.entries.map((entry) => entry.item);
    const result = await client.query(
      `UPDATE catalog_ingredients AS ci
          SET name = u.name,
              payload = u.payload,
              tags = ARRAY(SELECT jsonb_array_elements_text(u.tags_json)),
              embedding = u.embedding::vector,
              embedding_model = u.embedding_model
         FROM unnest($1::text[], $2::text[], $3::jsonb[], $4::jsonb[], $5::text[], $6::text[])
           AS u(id, name, payload, tags_json, embedding, embedding_model)
        WHERE ci.id = catalog_resolve_ingredient_id(u.id) AND ci.deleted = false
        RETURNING ci.*`,
      [
        waveItems.map((r) => r.id),
        waveItems.map((r) => r.name),
        waveItems.map((r) => r.payload),
        waveItems.map((r) => r.tags),
        waveItems.map((r) => r.embedding),
        waveItems.map((r) => r.embeddingModel),
      ],
    );
    const byId = new Map(result.rows.map((row) => [row.id, rowToIngredient(row)]));
    const updatedInWave = [];
    for (const { index, item } of wave.entries) {
      const updated = byId.get(item.id) || null;
      results[index] = updated;
      if (updated) {
        updatedIds.add(updated.id);
        updatedInWave.push(updated);
      }
    }
    if (updatedInWave.length) {
      await client.query(
        `INSERT INTO catalog_ingredient_revisions
           (id, ingredient_id, name, payload, tags, source, actor)
         SELECT t.id, t.ingredient_id, t.name, t.payload,
                ARRAY(SELECT jsonb_array_elements_text(t.tags_json)),
                $6, $7
           FROM unnest($1::text[], $2::text[], $3::text[], $4::jsonb[], $5::jsonb[])
             AS t(id, ingredient_id, name, payload, tags_json)`,
        [
          updatedInWave.map(() => newRevisionId()),
          updatedInWave.map((r) => r.id),
          updatedInWave.map((r) => r.name),
          updatedInWave.map((r) => toPgJson(r.payload || {})),
          updatedInWave.map((r) => toPgJson(r.tags || [])),
          src,
          cleanActor,
        ],
      );
    }
  }

  if (updatedIds.size) {
    await client.query(
      `DELETE FROM catalog_ingredient_revisions
        WHERE id IN (
          SELECT id FROM (
            SELECT id, ROW_NUMBER() OVER (PARTITION BY ingredient_id ORDER BY created_at DESC, id DESC) AS rn
              FROM catalog_ingredient_revisions
             WHERE ingredient_id = ANY($1::text[])
          ) ranked
          WHERE rn > $2
        )`,
      [[...updatedIds], CATALOG_REVISION_RETENTION],
    );
    afterTransactionCommit(client, () => invalidateProjectCards());
  }
  return results;
}

// `{ client }` is optional — when supplied, SQL runs on the caller's transaction
// client (so the write rolls back if a later step in the same `withTransaction`
// block throws). Standalone creates own a transaction including tags and history.
// See `POST /api/catalog/scraps/:id/commit` for the scrap-commit batch that
// needs every per-draft ingredient + source-link to commit-or-rollback together.
export async function createIngredient({ id: explicitId, type, name, payload = {}, tags = [], embedding = null, embeddingModel = null } = {}, { client, source = 'user', actor = null, normalizedTags } = {}) {
  if (!type || !getActiveCatalogType(type)) throw new Error(`Invalid ingredient type: ${type}`);
  if (!name || !String(name).trim()) throw new Error('name is required');

  if (!client) {
    return withTransaction((tx) => createIngredient(
      { id: explicitId, type, name, payload, tags, embedding, embeddingModel },
      { client: tx, source, actor },
    ));
  }

  // `explicitId` is used by the backfill when a universe arrives from a peer
  // already carrying an ingredientId — preserves cross-peer identity so the
  // same logical character has the same catalog id on every install. New
  // user-initiated creates omit it and we mint a fresh prefix:uuid.
  const id = explicitId || newIngredientId(type);
  // Bible-type hardening: run character/place/object payloads through their
  // storyBible sanitizer before persist so the structured array editors (color
  // palette / stats / aliases) can't land malformed rows and the catalog↔canon
  // projection stays shape-stable. Non-bible / user types pass through.
  const sanitizedPayload = sanitizeBiblePayload(type, name, payload);
  // Stamp the per-record payload-shape version from the registry so a later
  // `migrateCatalogPayload` run knows which shape this row was written in.
  // An incoming payload may already carry `schemaVersion` (peer backfill) — we
  // overwrite with the LOCAL registry-current value so the stored marker
  // reflects the shape this install's code actually wrote, not a stale sender
  // claim. (The wire `PORTOS_SCHEMA_VERSIONS.catalog` gate covers cross-install
  // skew; this is the per-record payload-shape marker, distinct from that.)
  const storedPayload = { ...sanitizedPayload, schemaVersion: currentPayloadSchemaVersion(type) };
  const originInstanceId = await getInstanceId();
  const exec = client.query.bind(client);
  // Route freeform tags through the canonical catalog_tags table (creating
  // rows on first use) and seed the type's registry default tags. The freeform
  // TEXT[] column stores the canonical labels so existing tag-search/GIN paths
  // keep working unchanged.
  const storedTags = normalizedTags ?? await normalizeTags(ingredientTagLabels(type, tags), { client });
  const result = await exec(
    `INSERT INTO catalog_ingredients
       (id, type, name, payload, tags, embedding, embedding_model, origin_instance_id)
     VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8)
     RETURNING *`,
    [
      id,
      type,
      String(name).trim(),
      toPgJson(storedPayload),
      storedTags,
      embedding ? arrayToPgvector(embedding) : null,
      embeddingModel,
      originInstanceId,
    ],
  );
  const created = rowToIngredient(result.rows[0]);
  // Seed an initial revision so the history list shows the original state and a
  // restore can always return to "as created". A just-inserted ingredient has
  // nothing to prune, and its seed revision rolls back with the ingredient.
  await recordIngredientRevision(created, { source, actor, client, skipPrune: true });
  return created;
}

export async function getIngredient(id, { client } = {}) {
  const exec = client ? client.query.bind(client) : query;
  const result = await exec(
    `SELECT * FROM catalog_ingredients WHERE id = catalog_canonical_ingredient_id($1) AND deleted = false`,
    [id],
  );
  return rowToIngredient(result.rows[0]);
}

// Resolve a batch of requested IDs through canonical identity in one query,
// keyed by requested ID. Omits embedding vectors because callers only inspect
// identity and content fields.
export async function getIngredientsByRequestedIds(ids, { client } = {}) {
  const wanted = [...new Set((ids || []).filter(Boolean))];
  if (!wanted.length) return new Map();
  const ingredientCols = INGREDIENT_LIGHT_COLS.split(', ').map((column) => `i.${column}`).join(', ');
  const exec = client ? client.query.bind(client) : query;
  const { rows } = await exec(
    `SELECT requested.id AS requested_key, ${ingredientCols}
       FROM unnest($1::text[]) AS requested(id)
       JOIN catalog_ingredients i
         ON i.id = catalog_canonical_ingredient_id(requested.id) AND i.deleted = false`,
    [wanted],
  );
  return new Map(rows.map((row) => [row.requested_key, rowToIngredient(row)]));
}

// Keep each requested identity as the key even when several resolve to one row.
export async function getIngredientDescriptionsByRequestedIds(ids, { client } = {}) {
  const wanted = [...new Set((ids || []).filter(Boolean))];
  if (!wanted.length) return new Map();
  const exec = client ? client.query.bind(client) : query;
  const { rows } = await exec(`SELECT requested.id AS requested_key, i.id, i.type, i.payload FROM unnest($1::text[]) AS requested(id)
    JOIN catalog_ingredients i ON i.id = catalog_canonical_ingredient_id(requested.id) AND i.deleted = false`, [wanted]);
  return new Map(rows.map(({ requested_key, ...record }) => [requested_key, record]));
}

// All stable IDs belonging to a local consolidated identity. The source row
// stays live for peers; callers can match embedded IDs without rewriting canon.
export async function getIngredientIdentityIds(id, { client } = {}) {
  const exec = client ? client.query.bind(client) : query;
  const { rows } = await exec('SELECT unnest(catalog_identity_member_ids($1)) AS id', [id]);
  return rows.map(row => row.id);
}

/**
 * Batched freshness lookup for LWW comparisons (#3941) — ONE query for N ids
 * instead of N `getIngredient` round-trips. Returns
 * `Map<id, updatedAt ISO string>` holding an entry ONLY for live (non-deleted)
 * rows, so a MISSING key means "no such row" — distinct from a row that exists
 * and happens to be stale. Selects two columns, not `*`: the canon→catalog
 * projection needs existence + freshness, never the jsonb payload.
 */
export async function getIngredientTimestamps(ingredientIds, { excludeAliases = false } = {}) {
  const ids = [...new Set((ingredientIds || []).filter(Boolean))];
  if (ids.length === 0) return new Map();
  const result = await query(
    `SELECT requested.id, i.updated_at FROM unnest($1::text[]) AS requested(id)
     JOIN catalog_ingredients i ON i.id = catalog_canonical_ingredient_id(requested.id) AND i.deleted = false${excludeAliases ? ` AND requested.id = i.id AND NOT EXISTS (SELECT 1 FROM catalog_identity_operations o
       WHERE (o.source_id = i.id OR o.survivor_id = i.id) AND
       (o.state IN ('prepared', 'recovery_prepared') OR (o.state = 'committed' AND o.local_owner <> o.survivor_owner)))` : ''}`,
    [ids],
  );
  return new Map(result.rows.map((row) => [row.id, row.updated_at.toISOString()]));
}

// `{ source, actor }` drive the revision-history row written on a content
// change. `source` is one of user|extract|refine|sync (default 'user'); `actor`
// is an optional free label (agent run id, provider). Embedding-only patches
// (the backfill path) carry no name/payload/tags and so record NO revision.
export async function updateIngredient(id, patch = {}, { client, source = 'user', actor = null } = {}) {
  const touchedContent =
    patch.name !== undefined || patch.payload !== undefined || patch.tags !== undefined;
  // Share one commit boundary for tags, content, snapshot and retention. A
  // caller-owned transaction must never nest or escape through the pool.
  if (touchedContent && !client) {
    return withTransaction((tx) => updateIngredient(id, patch, { client: tx, source, actor }));
  }
  id = await assertCatalogIdentityWritable(id, { client });
  const exec = client ? client.query.bind(client) : query;
  const fields = [];
  const params = [];
  let idx = 1;
  // Normalize freeform tags through the canonical table on edit too — a user
  // adding `Noir` reuses the existing `noir` row instead of accumulating a
  // casing variant. `tags: []` (intentional clear) round-trips as an empty
  // array; absent `tags` skips normalization entirely (the loop below skips it).
  let normalizedPatch = patch.tags !== undefined
    ? { ...patch, tags: await normalizeTags(patch.tags, { client }) }
    : patch;
  // Bible-type hardening: when a character/place/object payload is being
  // written, run it through the storyBible sanitizer (the same one the canon
  // surface uses) so the array editors can't land malformed rows and the
  // catalog↔canon projection round-trip stays shape-stable. Look up the current
  // row for its `type` (and `name`, when the patch doesn't carry one). Scoped
  // to `extractionShape: 'bible'` types via BIBLE_SANITIZERS — idea/scene/
  // concept and user-defined types skip this entirely. Embedding-only patches
  // (no payload) never trigger the lookup.
  if (normalizedPatch.payload !== undefined) {
    const current = await getIngredient(id, { client });
    if (current && BIBLE_SANITIZERS[current.type]) {
      const name = normalizedPatch.name !== undefined ? normalizedPatch.name : current.name;
      normalizedPatch = {
        ...normalizedPatch,
        payload: sanitizeBiblePayload(current.type, name, normalizedPatch.payload),
      };
    }
  }
  const fieldMap = {
    name: 'name',
    payload: 'payload',
    tags: 'tags',
    embedding: 'embedding',
    embeddingModel: 'embedding_model',
  };
  for (const [jsField, dbField] of Object.entries(fieldMap)) {
    if (normalizedPatch[jsField] === undefined) continue;
    if (jsField === 'payload') {
      fields.push(`${dbField} = $${idx++}::jsonb`);
      params.push(toPgJson(normalizedPatch.payload || {}));
    } else if (jsField === 'embedding') {
      fields.push(`${dbField} = $${idx++}`);
      params.push(normalizedPatch.embedding ? arrayToPgvector(normalizedPatch.embedding) : null);
    } else {
      fields.push(`${dbField} = $${idx++}`);
      params.push(normalizedPatch[jsField]);
    }
  }
  if (fields.length === 0) return getIngredient(id, { client });
  params.push(id);
  // PATCH on a soft-deleted row returns zero rows so the
  // route 404s. Revival of soft-deleted rows is intentionally separate via
  // `reviveDeletedIngredient`, so this filter doesn't conflict with that path.
  const result = await exec(
    `UPDATE catalog_ingredients SET ${fields.join(', ')} WHERE id = catalog_resolve_ingredient_id($${idx}) AND deleted = false RETURNING *`,
    params,
  );
  const updated = rowToIngredient(result.rows[0]);

  // Record a revision only when a USER-facing field (name/payload/tags) was
  // part of this patch AND the row actually exists/updated. Embedding/model-
  // only patches skip history entirely. Snapshot the stored payload verbatim
  // so a restore round-trips the exact shape, including its schemaVersion.
  if (updated && touchedContent) {
    await recordIngredientRevision(updated, { source, actor, client });
  }
  return updated;
}

/**
 * Conditional content write for a source that carries its own clock (the
 * canon→catalog projection and the boot reconciler, #12503). A batched
 * freshness snapshot read earlier is only an optimization: this re-reads the
 * target row's clock under `FOR UPDATE` inside the write transaction, so the
 * sanitize read, the UPDATE and the revision all see the locked row and a
 * catalog edit committed after the snapshot can no longer be overwritten.
 *
 * Writes only when `sourceUpdatedAt` is at least as fresh as the live row
 * (millisecond precision, matching the ISO clocks callers compare). `priorWrite`
 * — `{ syncSequence, sourceUpdatedAt }` from this caller's own earlier result —
 * lets a multi-step pass supersede the row it wrote itself: the trigger stamps
 * NOW() on that write, so the live clock alone would reject a newer sibling.
 * The trigger also bumps `sync_sequence` on every content change, so a match
 * proves nobody else wrote since.
 *
 * Canon only mirrors a Place's spatial data. The locked row owns these keys
 * so a stale mirror cannot erase saved data or restore a cleared value.
 *
 * Returns `{ status: 'written' | 'stale' | 'missing', ingredient }`.
 */
export async function updateIngredientIfFresh(id, patch, { sourceUpdatedAt, priorWrite = null, source = 'user', actor = null } = {}) {
  return withTransaction(async (client) => {
    const { rows } = await client.query(
      `SELECT updated_at, sync_sequence,
              payload->'greybox' AS greybox, payload->'photoreal' AS photoreal, payload->'world' AS world
         FROM catalog_ingredients
        WHERE id = catalog_resolve_ingredient_id($1) AND deleted = false FOR UPDATE`,
      [id],
    );
    if (rows.length === 0) return { status: 'missing', ingredient: null };
    const ownRow = priorWrite?.syncSequence != null && String(rows[0].sync_sequence) === String(priorWrite.syncSequence);
    const rowAt = ownRow ? Date.parse(priorWrite.sourceUpdatedAt || '') || 0 : Date.parse(rows[0].updated_at.toISOString());
    if ((Date.parse(sourceUpdatedAt || '') || 0) < rowAt) return { status: 'stale', ingredient: null };
    const { greybox: _greybox, photoreal: _photoreal, world: _world, ...payload } = patch.payload || {};
    for (const key of ['greybox', 'photoreal', 'world']) {
      if (rows[0][key] != null) payload[key] = rows[0][key];
    }
    const catalogPatch = patch.payload === undefined ? patch : { ...patch, payload };
    const ingredient = await updateIngredient(id, catalogPatch, { client, source, actor });
    return ingredient ? { status: 'written', ingredient } : { status: 'missing', ingredient: null };
  });
}

/**
 * Insert one revision row capturing the committed state of an ingredient, then
 * prune the ingredient's history to the most-recent CATALOG_REVISION_RETENTION
 * rows. Called from updateIngredient (content changes) and createIngredient's
 * seed path. `{ client }` runs the insert on a caller transaction when present.
 */
export async function recordIngredientRevision(ingredient, { source = 'user', actor = null, client, skipPrune = false } = {}) {
  if (!ingredient?.id) return null;
  const src = REVISION_SOURCES.has(source) ? source : 'user';
  const exec = client ? client.query.bind(client) : query;
  const result = await exec(
    `INSERT INTO catalog_ingredient_revisions
       (id, ingredient_id, name, payload, tags, source, actor)
     VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7)
     RETURNING *`,
    [
      newRevisionId(),
      ingredient.id,
      ingredient.name,
      toPgJson(ingredient.payload || {}),
      ingredient.tags || [],
      src,
      actor ? String(actor).slice(0, 120) : null,
    ],
  );
  // Prune to the retention cap. Keep the newest N by created_at (tie-break on
  // id so a same-millisecond burst prunes deterministically). DELETE the rest.
  if (!skipPrune) await exec(
    `DELETE FROM catalog_ingredient_revisions
      WHERE ingredient_id = $1
        AND id NOT IN (
          SELECT id FROM catalog_ingredient_revisions
           WHERE ingredient_id = $1
           ORDER BY created_at DESC, id DESC
           LIMIT $2
        )`,
    [ingredient.id, CATALOG_REVISION_RETENTION],
  );
  if (client) afterTransactionCommit(client, () => invalidateProjectCards());
  else invalidateProjectCards();
  return rowToRevision(result.rows[0]);
}

export async function listIngredientRevisions(ingredientId, { limit = 50, offset = 0 } = {}) {
  const result = await query(
    `SELECT * FROM catalog_identity_read_revisions
      WHERE ingredient_id = ANY(catalog_identity_member_ids($1))
      ORDER BY created_at DESC, id DESC
      LIMIT $2 OFFSET $3`,
    [ingredientId, Math.min(Math.max(limit, 1), 200), Math.max(offset, 0)],
  );
  return { items: result.rows.map(rowToRevision), nextOffset: offset + result.rows.length };
}

export async function getIngredientRevision(revisionId) {
  const result = await query(
    `SELECT * FROM catalog_identity_read_revisions WHERE id = $1`,
    [revisionId],
  );
  return rowToRevision(result.rows[0]);
}

export async function deleteIngredient(id, { hard = false } = {}) {
  id = await assertCatalogIdentityWritable(id);
  // Explain the refusal up front; trg_catalog_merged_ingredient still enforces it.
  const merge = await query(
    `SELECT 1 FROM catalog_ingredient_merges
      WHERE restored_at IS NULL AND (source_id = $1 OR survivor_id = $1) LIMIT 1`,
    [id],
  );
  if (merge.rows.length) {
    throw new ServerError('This record was consolidated with another one. Undo that under Local consolidation on its page, then delete it.',
      { status: 409, code: 'CATALOG_INGREDIENT_MERGED' });
  }
  if (hard) {
    await query(`DELETE FROM catalog_ingredients WHERE id = $1`, [id]);
  } else {
    await query(
      `UPDATE catalog_ingredients SET deleted = true, deleted_at = NOW() WHERE id = $1`,
      [id],
    );
  }
  invalidateProjectCards();
  return { success: true, id };
}

/**
 * Undo a soft delete. Only the tombstone fields change, so name, payload, tags,
 * media, links and history stay as they were; the row's change clock moves
 * forward by trigger, so peers that applied the delete accept the live row.
 * Returns `null` when no deleted row has this id.
 */
export async function restoreIngredient(id) {
  id = await assertCatalogIdentityWritable(id);
  const result = await query(
    `UPDATE catalog_ingredients SET deleted = false, deleted_at = NULL
      WHERE id = $1 AND deleted = true
      RETURNING *`,
    [id],
  );
  if (!result.rows.length) return null;
  invalidateProjectCards();
  return rowToIngredient(result.rows[0]);
}

/** One page of soft-deleted ingredients, most recently deleted first. */
export async function listDeletedIngredients({ limit = 50, offset = 0 } = {}) {
  const where = `WHERE deleted = true AND ${survivingIngredientPredicate('catalog_ingredients')}`;
  const [page, count] = await Promise.all([
    query(
      `SELECT id, type, name, deleted_at FROM catalog_ingredients ${where}
        ORDER BY deleted_at DESC NULLS LAST, id LIMIT $1 OFFSET $2`,
      [limit, offset],
    ),
    query(`SELECT COUNT(*)::int AS total FROM catalog_ingredients ${where}`),
  ]);
  return {
    items: page.rows.map((row) => ({ id: row.id, type: row.type, name: row.name, deletedAt: row.deleted_at?.toISOString() ?? null })),
    total: count.rows[0].total,
    nextOffset: offset + page.rows.length,
  };
}

/**
 * Un-delete a soft-deleted ingredient row at a deterministic id and replace
 * its `name`/`payload`/`tags`/`type` with the current values. Used only by
 * the bible→catalog backfill — `getIngredient(id)` filters `deleted = false`,
 * so without this an INSERT at the deterministic id collides on the PK and
 * the migration silently re-fails on every boot. Returns the revived row, or
 * `null` if no row exists at that id (caller falls through to plain INSERT).
 */
export async function reviveDeletedIngredient(id, { type, name, payload = {}, tags = [] } = {}) {
  if (!type || !getActiveCatalogType(type)) throw new Error(`reviveDeletedIngredient: invalid type ${type}`);
  if (!name || !String(name).trim()) throw new Error('reviveDeletedIngredient: name required');
  id = await assertCatalogIdentityWritable(id);
  // Re-stamp the payload schemaVersion on revive — the revived row is being
  // rewritten with a fresh payload, so it gets this install's current marker
  // (mirrors createIngredient).
  const storedPayload = { ...(payload && typeof payload === 'object' ? payload : {}), schemaVersion: currentPayloadSchemaVersion(type) };
  const result = await query(
    `UPDATE catalog_ingredients
        SET deleted = false, deleted_at = NULL,
            type = $2, name = $3, payload = $4::jsonb, tags = $5
      WHERE id = $1 AND deleted = true
      RETURNING *`,
    [id, type, String(name).trim(), toPgJson(storedPayload), tags || []],
  );
  if (result.rows.length) invalidateProjectCards();
  return result.rows.length > 0 ? rowToIngredient(result.rows[0]) : null;
}

// `includeEmbedding: false` (the default for list paths) strips the 768-float
// vector column from the SELECT — each row's embedding is ~6KB stringified, so
// a 200-row page would otherwise ship >1MB the UI never displays. The detail
// endpoint sets includeEmbedding: true.
// `embeddingMissing: true` is for the backfill admin path so SQL filters
// directly instead of fetching-then-JS-filtering.
export const INGREDIENT_LIGHT_COLS = 'id, type, name, payload, tags, embedding_model, origin_instance_id, created_at, updated_at, deleted, deleted_at, sync_sequence';

// Compact list/card payload projection (#24921). Keeps `locked`, cover image
// refs and bounded snippet text for every built-in and active user-type
// snippet key, so `payloadSnippet()` renders the same text as on the full
// payload while greybox/world/identityPack/long prose stay out of list pages.
// Keys are interpolated as SQL literals, so only identifier-shaped keys pass.
const SUMMARY_LONG_KEYS = new Set(['physicalDescription', 'description']);
const SUMMARY_KEY_RE = /^[A-Za-z0-9_]{1,64}$/;
const CARD_SNIPPET_KEYS = ['role', 'physicalDescription', 'description'];
function activeSnippetKeys() {
  const keys = new Set(['role']);
  for (const t of getActiveCatalogTypes()) for (const k of t.snippetFallbackKeys) keys.add(k);
  return keys;
}
// `keys` defaults to every active type's snippet chain (list pages); cards pass
// the narrower CARD_SNIPPET_KEYS set.
function summaryPayloadSql(alias, keys = activeSnippetKeys(), wholeKeys = []) {
  const snippets = [...keys].filter((k) => SUMMARY_KEY_RE.test(k)).map((k) =>
    `'${k}', CASE WHEN jsonb_typeof(${alias}.payload->'${k}') = 'string' THEN NULLIF(left(${alias}.payload->>'${k}', ${SUMMARY_LONG_KEYS.has(k) ? 1000 : 300}), '') END`);
  const whole = wholeKeys.map((k) => `'${k}', ${alias}.payload->'${k}'`);
  return `jsonb_strip_nulls(jsonb_build_object(${[...snippets, ...whole].join(', ')}, 'locked', ${alias}.payload->'locked',
    'primaryImageRef', ${alias}.payload->'primaryImageRef', 'imageRefs', CASE WHEN ${alias}.payload->'imageRefs'->0 IS NOT NULL THEN jsonb_build_array(${alias}.payload->'imageRefs'->0) END)) AS payload`;
}
const lightColumns = (alias, payloadSql) => INGREDIENT_LIGHT_COLS.split(', ').map((c) => (c === 'payload' ? payloadSql : alias ? `${alias}.${c}` : c)).join(', ');

// The list columns for a picker that reads one record's links. `aliases` stay
// because the picker filters these rows by name, alias and tag itself.
export const pickerSummaryColumns = (alias) => lightColumns(alias, summaryPayloadSql(alias, activeSnippetKeys(), ['aliases']));

const cardFields = (decoration, sharedIdentity) => ({
  thumbnailKey: decoration?.thumbnail_key ?? null, usage: decoration?.ref_usage ?? {},
  owningUniverse: decoration?.owning_universe ?? null, ownershipStatus: decoration?.ownership_status ?? 'needs-review',
  sharedIdentity: sharedIdentity || null,
});

// Adds the card fields (picture key, usage, owner) to already-read ingredients.
export async function decorateIngredientCards(ingredients) {
  const ids = [...new Set(ingredients.map((item) => item.id))];
  const [decorations, access] = await Promise.all([decorateIngredientPage(ids), getCatalogIdentityAccessForIds(ids)]);
  return ingredients.map((item) => ({ ...item, ...cardFields(decorations.get(item.id), access.get(item.id)) }));
}

// Card decorations for one already-limited page, in one grouped pass over each
// identity read view (#12989 — a per-row correlated subquery re-evaluated the
// whole view for every row). Light list path only (see listIngredients).
//  - thumbnail_key: the live portrait when set, otherwise the most recent live
//    reference image. Mirrors listMediaForIngredient's `(kind='portrait') DESC,
//    created_at DESC` ordering so the card shows the detail page's avatar.
//    Non-image kinds are excluded so a card never points an <img> at an
//    unrenderable key, looks, archives and plates are excluded. Reference sheets are a fallback
//    when no portrait or ordinary reference exists.
//  - ref_usage: per-kind count of the distinct records the row is linked to
//    ({ universe: 1, series: 2 }) for the "used in" line; a homing kind and a
//    storyboard count only live targets. Records that hold the bare id
//    (listStoredIdUsages) are counted with them.
async function decorateIngredientPage(ids) {
  if (ids.length === 0) return new Map();
  const [result, stored] = await Promise.all([query(
    `WITH page AS (SELECT DISTINCT unnest($1::text[]) AS id),
     page_members AS (
       SELECT p.id AS cid, member_id FROM page p
         CROSS JOIN LATERAL unnest(catalog_identity_member_ids(p.id)) AS member_id
     ),
     page_refs AS (
       SELECT pm.cid, r.ingredient_id, r.ref_kind, r.ref_id, r.role
         FROM page_members pm
         JOIN catalog_identity_read_refs r ON r.ingredient_id = pm.member_id
        WHERE r.deleted = false AND r.ingredient_id = ANY(ARRAY(SELECT DISTINCT member_id FROM page_members))
          AND (r.ref_kind <> 'storyboard' OR EXISTS (SELECT 1 FROM storyboards s WHERE s.id = r.ref_id AND s.deleted = false))
     ),
     -- Ids, not only a count: a board that links a row and shows it in a panel counts once.
     boards AS (
       SELECT cid, array_agg(DISTINCT ref_id) AS board_ids FROM page_refs WHERE ref_kind = 'storyboard' GROUP BY cid
     ),
     usage AS (
       SELECT cid, jsonb_object_agg(ref_kind, n) AS ref_usage FROM (
         SELECT r.cid, r.ref_kind, COUNT(DISTINCT r.ref_id) AS n
           FROM page_refs r
          WHERE NOT (r.ref_kind = 'universe' AND r.role = 'owner')
            AND (r.ref_kind NOT IN (${HOMING_REF_KINDS_SQL}) OR ${liveHomingTargetSql('r')})
          GROUP BY r.cid, r.ref_kind
       ) u GROUP BY cid
     ),
     owners AS (
       SELECT cid AS id, COUNT(DISTINCT ref_id) AS n, MIN(ref_id) AS universe_id
         FROM page_refs
        WHERE ref_kind = 'universe' AND role = 'owner' AND ingredient_id = cid
        GROUP BY cid
     ),
     thumbs AS (
       SELECT DISTINCT ON (pm.cid) pm.cid, m.media_key
         FROM page_members pm
         JOIN catalog_identity_read_media m ON m.ingredient_id = pm.member_id
        WHERE m.ingredient_id = ANY(ARRAY(SELECT DISTINCT member_id FROM page_members))
          AND m.deleted = false AND m.kind IN ('portrait', 'reference')
          AND (m.role IS NULL OR NOT (m.role LIKE 'look:%' OR m.role LIKE 'archive:%' OR m.role LIKE 'map:%' OR m.role = 'plate'
            OR (m.role LIKE 'design:%' AND COALESCE(m.library->>'guide', '') <> 'true')))
        ORDER BY pm.cid, (m.kind = 'portrait') DESC, COALESCE(m.role LIKE 'sheet:%', false), m.created_at DESC
     )
     SELECT page.id, thumbs.media_key AS thumbnail_key, usage.ref_usage, boards.board_ids,
       CASE WHEN owners.n = 1 AND u.id IS NOT NULL THEN jsonb_build_object('id', u.id, 'name', u.name) ELSE NULL END AS owning_universe,
       CASE WHEN owners.n > 1 THEN 'conflict' WHEN owners.n = 1 AND u.id IS NOT NULL THEN 'owned' ELSE 'needs-review' END AS ownership_status
       FROM page LEFT JOIN thumbs ON thumbs.cid = page.id LEFT JOIN usage ON usage.cid = page.id
       LEFT JOIN owners ON owners.id = page.id LEFT JOIN universes u ON u.id = owners.universe_id AND u.deleted = false
       LEFT JOIN boards ON boards.cid = page.id`,
    [ids],
  ), listStoredIdUsages(ids)]);
  return new Map(result.rows.map((row) => [row.id, { ...row, ref_usage: withStoredUsage(row, stored.get(row.id)) }]));
}

// Adds the bare-id holders to the link counts, per kind.
function withStoredUsage({ ref_usage: linked, board_ids: boardIds }, held = []) {
  if (!held.length) return linked;
  const idsByKind = new Map([['storyboard', new Set(boardIds || [])]]);
  for (const { refKind, refId } of held) {
    if (!idsByKind.has(refKind)) idsByKind.set(refKind, new Set());
    idsByKind.get(refKind).add(refId);
  }
  const usage = { ...linked };
  for (const [kind, refIds] of idsByKind) if (refIds.size) usage[kind] = refIds.size;
  return usage;
}

// Text search: full-text over `search_tsv` for prose, plus a literal substring
// of the name, an alias or a tag, which full-text misses (partial words, stop
// words such as "Will"). `textParam` binds the typed text, `likeParam` the same
// text through `escapeLikePattern`.
function ingredientTextSearchSql(textParam, likeParam) {
  const tsquery = `websearch_to_tsquery('english', ${textParam})`;
  const pattern = `'%' || ${likeParam} || '%'`;
  const labelMatch = `(name ILIKE ${pattern}
    OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(
      CASE WHEN jsonb_typeof(payload->'aliases') = 'array' THEN payload->'aliases' ELSE '[]'::jsonb END
    ) alias WHERE alias ILIKE ${pattern})
    OR EXISTS (SELECT 1 FROM unnest(tags) label WHERE label ILIKE ${pattern}))`;
  return {
    condition: `(search_tsv @@ ${tsquery} OR ${labelMatch})`,
    orderBy: `CASE WHEN lower(btrim(name)) = lower(${textParam}) THEN 0
        WHEN name ILIKE ${likeParam} || '%' THEN 1
        WHEN ${labelMatch} THEN 2
        ELSE 3 END,
      ts_rank_cd(search_tsv, ${tsquery}) DESC, created_at DESC, id`,
  };
}

// Each order ends in `id`, so offset pages neither repeat nor skip a row.
const LIST_ORDER_SQL = { created: 'created_at DESC, id', updated: 'updated_at DESC, id', name: 'lower(name), id' };

export async function listIngredients({ sort = 'created', ids, type, types, tag, query: q, refKind = null, refId = null, unlinked = false, orphaned = false, scrapId = null, limit = 50, offset = 0, includeEmbedding = false, embeddingMissing = false, staleEmbeddingModel = null, skipDecorations = false, summary = false } = {}) {
  const conditions = ['deleted = false', survivingIngredientPredicate('catalog_ingredients')];
  const params = [];
  let idx = 1;
  // Batch-fetch by id (Story Builder catalog→series linking, #1761). When
  // present, `ids` takes precedence over type/tag/q — they're skipped so the
  // caller gets exactly the requested (still non-deleted) rows.
  const byIds = Array.isArray(ids) && ids.length > 0;
  let textSearch = null;
  // Set by any filter that reads canonical_refs (CANONICAL_REFS_CTE).
  let needsRefs = false;
  if (byIds) {
    conditions.push(`id IN (SELECT catalog_canonical_ingredient_id(requested) FROM unnest($${idx++}::text[]) requested)`);
    params.push(ids);
  } else {
    if (type) {
      conditions.push(`type = $${idx++}`);
      params.push(type);
    }
    if (types?.length) {
      conditions.push(`type = ANY($${idx++}::text[])`);
      params.push(types);
    }
    if (tag) {
      conditions.push(`$${idx++} = ANY(tags)`);
      params.push(tag);
    }
    if (q) {
      textSearch = ingredientTextSearchSql(`$${idx++}`, `$${idx++}`);
      conditions.push(textSearch.condition);
      params.push(q, escapeLikePattern(q));
    }
    // Album/facet filters (#1762). A set-membership test (not a JOIN) so a row
    // linked under multiple roles isn't duplicated — no DISTINCT needed — over
    // the statement-level canonical_refs CTE, so the read view is evaluated once
    // per statement, not once per row (#12989). Composes with type/tag/q above.
    // `unlinked` and `orphaned` are mutually exclusive views of the un-homed
    // set; the route schema rejects combining them with ref.
    if (refKind === 'universe' && refId) {
      // A universe album/filter is the universe's WHOLE membership: ingredients
      // linked directly to the universe OR to any live series under it (decision
      // #1 — the series dropdown narrows *within* the universe, so a series-only
      // ingredient must still land in its parent universe). $refId is referenced
      // twice via one placeholder.
      const refIdx = idx++;
      needsRefs = true;
      conditions.push(inSet('id', `SELECT r.cid FROM canonical_refs r
        WHERE (r.ref_kind = 'universe' AND r.ref_id = $${refIdx})
            OR (r.ref_kind = 'series' AND r.ref_id IN (
                  SELECT id FROM pipeline_series WHERE universe_id = $${refIdx} AND deleted = false))`));
      params.push(refId);
    } else if (refKind === 'storyboard' && refId) {
      // A storyboard story is its `storyboard` refs plus the records its panels use.
      const refIdx = idx++;
      needsRefs = true;
      conditions.push(inSet('id', `SELECT r.cid FROM canonical_refs r WHERE r.ref_kind = 'storyboard' AND r.ref_id = $${refIdx}
        UNION SELECT pm.cid FROM (${STORYBOARD_PANEL_MEMBERS_SQL}) pm WHERE pm.board_id = $${refIdx}`));
      params.push(refId);
    } else if (refKind && refId) {
      needsRefs = true;
      conditions.push(inSet('id', `SELECT r.cid FROM canonical_refs r WHERE r.ref_kind = $${idx++} AND r.ref_id = $${idx++}`));
      params.push(refKind, refId);
    } else if (unlinked) {
      // "Unsorted / Raw": no universe/series ref at all.
      needsRefs = true;
      conditions.push(`NOT (${HAS_ANY_HOMING_REF})`);
    } else if (orphaned) {
      // "Orphaned": has a universe/series ref, but none resolve to a live target.
      needsRefs = true;
      conditions.push(HAS_ANY_HOMING_REF);
      conditions.push(`NOT (${HAS_LIVE_HOMING_REF})`);
    }
  }
  // Source-scrap filter (#7617): "everything extracted from this piece" — a
  // provenance dimension independent of the ids/type/tag/q/ref branches above,
  // so it composes with any of them (unlike unlinked/orphaned/refKind, which
  // are mutually exclusive album views enforced at the schema level).
  // One hashed pass over the sources read view (#12989).
  if (scrapId) {
    conditions.push(inSet('id', `SELECT catalog_canonical_ingredient_id(cis.ingredient_id)
      FROM catalog_identity_read_sources cis WHERE cis.scrap_id = $${idx++}`));
    params.push(scrapId);
  }
  if (embeddingMissing) {
    conditions.push('embedding IS NULL');
  }
  // Re-embed admin path: catch rows that have an embedding but were created
  // under a different provider/model. Without this, a settings change leaves
  // every prior row in the wrong vector space, silently degrading search.
  if (staleEmbeddingModel) {
    conditions.push(`(embedding IS NULL OR embedding_model IS DISTINCT FROM $${idx++})`);
    params.push(staleEmbeddingModel);
  }
  const where = `WHERE ${conditions.join(' AND ')}`;
  const orderBy = `ORDER BY ${textSearch?.orderBy ?? LIST_ORDER_SQL[sort]}`;
  params.push(limit, offset);
  // Card decorations (thumbnailKey, usage) are computed for the returned page
  // only, and only on the light-column path — the includeEmbedding admin paths
  // (re-embed/backfill) don't render cards. They ride ALONGSIDE
  // rowToIngredient's shape, so the sync/revision payloads that share
  // rowToIngredient stay untouched.
  const cols = includeEmbedding ? '*' : summary ? lightColumns('', summaryPayloadSql('catalog_ingredients')) : INGREDIENT_LIGHT_COLS;
  const withClause = needsRefs ? `WITH ${CANONICAL_REFS_CTE} ` : '';
  const result = await query(
    `${withClause}SELECT ${cols} FROM catalog_ingredients ${where} ${orderBy} LIMIT $${idx++} OFFSET $${idx}`,
    params,
  );
  const rowIds = result.rows.map((row) => row.id);
  const [decorations, access] = includeEmbedding || skipDecorations ? [new Map(), new Map()]
    : await Promise.all([decorateIngredientPage(rowIds), getCatalogIdentityAccessForIds(rowIds)]);
  return {
    items: result.rows.map((row) => ({ ...rowToIngredient(row), ...cardFields(decorations.get(row.id), access.get(row.id)) })),
    nextOffset: offset + result.rows.length,
  };
}

// Preserve requested IDs (including retained originals) while hydrating an
// entire visible card collection in bounded queries, without media/history.
export async function getIngredientCards(ids) {
  if (!ids.length) return [];
  const columns = lightColumns('i', summaryPayloadSql('i', CARD_SNIPPET_KEYS));
  const { rows } = await query(`SELECT requested.id AS requested_key, ${columns}
    FROM unnest($1::text[]) WITH ORDINALITY requested(id, position)
    JOIN catalog_ingredients i ON i.id = catalog_canonical_ingredient_id(requested.id) AND i.deleted = false
    ORDER BY requested.position`, [ids]);
  const [decorations, access] = await Promise.all([
    decorateIngredientPage([...new Set(rows.map(row => row.id))]), getCatalogIdentityAccessForIds(ids)]);
  return rows.map(row => ({ ...rowToIngredient(row), id: row.requested_key, canonicalId: row.id,
    ...cardFields(decorations.get(row.id), access.get(row.requested_key)) }));
}

const ingredientNameKeySql = (column, firstWord) => (
  firstWord ? `split_part(lower(btrim(${column})), ' ', 1)` : `lower(btrim(${column}))`
);

const ingredientNameMatchSql = (targetSql, firstWord) => (
  `(${ingredientNameKeySql('i.name', firstWord)} = ${targetSql}
    OR (jsonb_typeof(i.payload->'aliases') = 'array'
      AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(i.payload->'aliases') a WHERE ${ingredientNameKeySql('a', firstWord)} = ${targetSql})))`
);

/**
 * Live records of `type` whose name or one of whose aliases equals one of
 * `names` (trimmed, case-insensitive), oldest first. Used to link to an
 * existing record instead of creating a same-named duplicate. With
 * `firstWord`, the name's or alias's first word is compared instead, so
 * "Ada" finds "Ada Example".
 */
export async function findIngredientsByName(type, names, { firstWord = false, client } = {}) {
  const keys = [...new Set((names || []).map((n) => String(n || '').trim().toLowerCase()).filter(Boolean))];
  if (!type || !keys.length) return [];
  const ingredientCols = INGREDIENT_LIGHT_COLS.split(', ').map((column) => `i.${column}`).join(', ');
  const exec = client ? client.query.bind(client) : query;
  const result = await exec(
    `SELECT ${ingredientCols} FROM catalog_ingredients i
       WHERE i.deleted = false AND ${survivingIngredientPredicate('i')} AND i.type = $1
         AND ${ingredientNameMatchSql('ANY($2)', firstWord)}
       ORDER BY i.created_at, i.id`,
    [type, keys],
  );
  return result.rows.map(rowToIngredient);
}

/**
 * Batched variant of `findIngredientsByName` that joins requested `{ id, type, name }`
 * entries directly in PostgreSQL and returns `Map<id, Ingredient[]>` using the same
 * SQL `lower(btrim(...))` predicate and `ORDER BY i.created_at, i.id` ordering.
 * Matching stays in SQL so PostgreSQL collation semantics are never reimplemented in JS.
 */
export async function findIngredientsByRequestedNames(requests, { firstWord = false, client } = {}) {
  const byId = new Map();
  for (const req of requests || []) {
    if (!req?.id || !req?.type || !String(req.name || '').trim()) continue;
    if (!byId.has(req.id)) byId.set(req.id, { id: req.id, type: req.type, name: String(req.name) });
  }
  const valid = [...byId.values()];
  if (!valid.length) return new Map();
  const ingredientCols = INGREDIENT_LIGHT_COLS.split(', ').map((column) => `i.${column}`).join(', ');
  const exec = client ? client.query.bind(client) : query;
  const result = await exec(
    `WITH requested AS (
       SELECT r.id, r.type, ${ingredientNameKeySql('r.name', firstWord)} AS lookup_key
         FROM unnest($1::text[], $2::text[], $3::text[]) AS r(id, type, name)
     )
     SELECT requested.id AS requested_key, ${ingredientCols}
       FROM requested
       JOIN catalog_ingredients i
         ON i.deleted = false AND ${survivingIngredientPredicate('i')} AND i.type = requested.type
        AND ${ingredientNameMatchSql('requested.lookup_key', firstWord)}
      ORDER BY requested.id, i.created_at, i.id`,
    [
      valid.map((r) => r.id),
      valid.map((r) => r.type),
      valid.map((r) => r.name),
    ],
  );
  const matches = new Map(valid.map((req) => [req.id, []]));
  for (const row of result.rows) {
    matches.get(row.requested_key)?.push(rowToIngredient(row));
  }
  return matches;
}

/**
 * Batched exact-name lookup preserving `listIngredients({ type, query, limit })`
 * ranking (`ts_rank_cd DESC, created_at DESC, id`) and per-request `limit` in
 * one SQL query. Matches live surviving rows by exact trimmed case-insensitive
 * `name` only (excluding alias-only hits) and returns `Map<id, Ingredient[]>`.
 */
export async function findExactIngredientsByRequestedNames(requests, { limit = 20, client } = {}) {
  const byId = new Map();
  for (const req of requests || []) {
    const trimmed = String(req?.name || '').trim();
    if (!req?.id || !req?.type || !trimmed) continue;
    if (!byId.has(req.id)) byId.set(req.id, { id: req.id, type: req.type, name: trimmed });
  }
  const valid = [...byId.values()];
  if (!valid.length) return new Map();
  const cappedLimit = Math.max(1, Number(limit) || 20);
  const ingredientCols = INGREDIENT_LIGHT_COLS.split(', ').map((column) => `i.${column}`).join(', ');
  const exec = client ? client.query.bind(client) : query;
  const result = await exec(
    `WITH requested AS (
       SELECT r.id, r.type, r.name,
              lower(btrim(r.name)) AS lookup_key,
              websearch_to_tsquery('english', r.name) AS tsquery
         FROM unnest($1::text[], $2::text[], $3::text[]) AS r(id, type, name)
     ),
     ranked AS (
       SELECT requested.id AS requested_key, ${ingredientCols},
              ROW_NUMBER() OVER (
                PARTITION BY requested.id
                ORDER BY ts_rank_cd(i.search_tsv, requested.tsquery) DESC, i.created_at DESC, i.id
              ) AS rn
         FROM requested
         JOIN catalog_ingredients i
           ON i.deleted = false AND ${survivingIngredientPredicate('i')}
          AND i.type = requested.type
          AND lower(btrim(i.name)) = requested.lookup_key
     )
     SELECT requested_key, ${INGREDIENT_LIGHT_COLS}
       FROM ranked
      WHERE rn <= $4
      ORDER BY requested_key, rn`,
    [
      valid.map((r) => r.id),
      valid.map((r) => r.type),
      valid.map((r) => r.name),
      cappedLimit,
    ],
  );
  const matches = new Map(valid.map((req) => [req.id, []]));
  for (const row of result.rows) {
    matches.get(row.requested_key)?.push(rowToIngredient(row));
  }
  return matches;
}

// Hybrid search: Reciprocal Rank Fusion over text (`ingredientTextSearchSql`) + vector
// (`embedding`) results, mirroring memoryDB.hybridSearchMemories so the catalog
// shares the SAME scoring model when it feeds Ask retrieval. Returns
// `[{ ingredient, rrfScore, ftsRank, vectorRank, searchMethod }]` sorted by
// rrfScore. Either signal can be absent (no query text, or no embeddings
// backfilled yet) — the present one still ranks.
export async function hybridSearchIngredients(queryText, queryEmbedding, options = {}) {
  const { type, limit = 20, minRelevance = 0.5, ftsWeight = 0.4, vectorWeight = 0.6 } = options;
  const RRF_K = 60;
  const fetchLimit = limit * 2;

  const searchFts = async () => {
    const text = queryText?.trim();
    if (!text) return [];
    const textSearch = ingredientTextSearchSql('$1', '$2');
    const conds = ['deleted = false', survivingIngredientPredicate('catalog_ingredients'), textSearch.condition];
    const params = [text, escapeLikePattern(text), fetchLimit];
    let idx = 4;
    if (type) { conds.push(`type = $${idx++}`); params.push(type); }
    const r = await query(
      `SELECT ${INGREDIENT_LIGHT_COLS}
         FROM catalog_ingredients WHERE ${conds.join(' AND ')}
         ORDER BY ${textSearch.orderBy} LIMIT $3`,
      params,
    );
    return r.rows;
  };

  const searchVector = async () => {
    if (!queryEmbedding) return [];
    const conds = ['deleted = false', survivingIngredientPredicate('catalog_ingredients'), 'embedding IS NOT NULL', '1 - (embedding <=> $1) >= $2'];
    const params = [arrayToPgvector(queryEmbedding), minRelevance * 0.5, fetchLimit];
    let idx = 4;
    if (type) { conds.push(`type = $${idx++}`); params.push(type); }
    const r = await query(
      `SELECT ${INGREDIENT_LIGHT_COLS}, 1 - (embedding <=> $1) AS similarity
         FROM catalog_ingredients WHERE ${conds.join(' AND ')}
         ORDER BY embedding <=> $1 LIMIT $3`,
      params,
    );
    return r.rows;
  };

  // Independent queries — run concurrently.
  const [ftsRows, vecRows] = await Promise.all([searchFts(), searchVector()]);

  const rrf = reciprocalRankFusion(ftsRows, vecRows, { k: RRF_K, ftsWeight, vectorWeight });

  return Array.from(rrf.values())
    .map((d) => ({
      ingredient: rowToIngredient(d.row),
      rrfScore: d.rrfScore,
      ftsRank: d.ftsRank,
      vectorRank: d.vectorRank,
      searchMethod: d.ftsRank && d.vectorRank ? 'hybrid' : d.ftsRank ? 'fts' : 'vector',
    }))
    .sort((a, b) => b.rrfScore - a.rrfScore)
    .slice(0, limit);
}

// Resolve a list of ingredient ids to live ingredient records in a single batch
// query (listIngredients already excludes soft-deleted rows), de-duped and
// re-ordered to the caller's pick order so a composed seed/cast reads in the
// order the user selected. Missing/deleted ids are simply absent and skipped.
// Shared by every remix target (#1761 Story Builder seed, #1808 Creative
// Director cast) so the resolve logic lives in one place next to the data layer.
export async function resolveIngredientsByIds(ids) {
  const list = [...new Set((Array.isArray(ids) ? ids : [])
    .filter((id) => typeof id === 'string' && id.trim())
    .map((id) => id.trim()))];
  if (list.length === 0) return [];
  const { rows } = await query(`SELECT i.*, requested.ordinality FROM unnest($1::text[]) WITH ORDINALITY requested(id, ordinality)
    JOIN catalog_ingredients i ON i.id = catalog_canonical_ingredient_id(requested.id) AND i.deleted = false
    ORDER BY requested.ordinality`, [list]);
  return [...new Map(rows.map(row => [row.id, rowToIngredient(row)])).values()];
}
