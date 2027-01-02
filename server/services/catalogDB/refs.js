/**
 * Creative Ingredients Catalog — source links, external refs & relations.
 *
 * Three edge tables around ingredients:
 *   - catalog_ingredient_sources: ingredient ↔ scrap provenance links.
 *   - catalog_ingredient_refs:    ingredient ↔ external record (universe /
 *     series / creative-director / issue / work), each with a role.
 *   - catalog_ingredient_relations: directed ingredient ↔ ingredient edges.
 *
 * Unlink is a soft-delete so the tombstone propagates to peers.
 *
 * Storage: `db-primary` — all three tables federate through the catalog peer sync
 * (`sync_feed` streams). Explicit primitive ownership is the `universe`/`owner` ref role;
 * no legacy owner is inferred, and missing/conflicting owners stay visible for review.
 * Relations written by scrap commits are only the reviewed edges, atomic with the batch.
 */

import { query, withTransaction } from '../../lib/db.js';
import { ServerError } from '../../lib/errorHandler.js';
import { resolveRefs } from '../catalog/catalogRefResolver.js';
import { assertCatalogIdentityWritable, assertCatalogIdentitiesWritable, assertCatalogAssociationRemovable, assertCatalogRelationRemovable } from './identityAccess.js';
import { survivingIngredientPredicate } from './identitySql.js';
import { announceAssetsChanged, announceRefsChanged, rowToRef, rowToSource, rowToIngredient, MEMBERS_CTE } from './shared.js';
import { INGREDIENT_LIGHT_COLS, decorateIngredientCards, pickerSummaryColumns } from './ingredients.js';
import { catalogReferenceRole } from '../../lib/catalog/catalogTypes.js';
import { toPgJson } from '../../lib/pgJson.js';

// Canonical detail views omit local-merge originals; original-ID user exports
// retain those raw rows alongside the bilateral receipt-backed evidence.
const exportRefRows = `(SELECT * FROM catalog_identity_read_refs UNION ALL
  SELECT r.*, false AS identity_retained FROM catalog_ingredient_refs r
   WHERE r.ingredient_id <> catalog_resolve_ingredient_id(r.ingredient_id))`;


// `{ client }` is optional — see the createIngredient comment. Passing the same
// client used to insert the ingredient row keeps the source-link row in the
// same transaction so a mid-batch failure rolls back both halves.
export async function linkIngredientToSource(ingredientId, scrapId, span = null, { client, preserveExisting = false } = {}) {
  ingredientId = await assertCatalogIdentityWritable(ingredientId, { client });
  const exec = client ? client.query.bind(client) : query;
  await exec(
    `INSERT INTO catalog_ingredient_sources (ingredient_id, scrap_id, span)
     VALUES (catalog_resolve_ingredient_id($1), $2, $3::jsonb)
     ON CONFLICT (ingredient_id, scrap_id) ${preserveExisting ? 'DO NOTHING' : 'DO UPDATE SET span = EXCLUDED.span'}`,
    [ingredientId, scrapId, span ? toPgJson(span) : null],
  );
}

export async function linkIngredientsToSourcesBatch(links = [], { client, preserveExisting = false, skipWritableCheck = false } = {}) {
  if (!links.length) return;
  if (!skipWritableCheck) {
    await assertCatalogIdentitiesWritable([...new Set(links.map((link) => link.ingredientId))], { client });
  }
  const exec = client ? client.query.bind(client) : query;
  await exec(
    `INSERT INTO catalog_ingredient_sources (ingredient_id, scrap_id, span)
     SELECT DISTINCT ON (catalog_resolve_ingredient_id(t.ingredient_id), t.scrap_id)
            catalog_resolve_ingredient_id(t.ingredient_id), t.scrap_id, t.span
       FROM unnest($1::text[], $2::text[], $3::jsonb[]) WITH ORDINALITY AS t(ingredient_id, scrap_id, span, ord)
      ORDER BY catalog_resolve_ingredient_id(t.ingredient_id), t.scrap_id, t.ord DESC
     ON CONFLICT (ingredient_id, scrap_id) ${preserveExisting ? 'DO NOTHING' : 'DO UPDATE SET span = EXCLUDED.span'}`,
    [
      links.map((link) => link.ingredientId),
      links.map((link) => link.scrapId),
      links.map((link) => (link.span ? toPgJson(link.span) : null)),
    ],
  );
}

// Joins the scrap's `title` onto each source link (#7617) so the detail page
// can render "extracted from <title>" instead of the bare `cat-scrap-<uuid>`.
// `LEFT JOIN` (not `JOIN`) so a source row survives a hard-deleted scrap —
// `scrapTitle` just comes back null, same posture as an orphaned ref.
export async function listSourcesForIngredient(ingredientId) {
  const result = await query(
    `SELECT s.*, sc.title AS scrap_title
       FROM catalog_identity_read_sources s
       LEFT JOIN catalog_scraps sc ON sc.id = s.scrap_id
      WHERE s.ingredient_id = ANY(catalog_identity_member_ids($1))`,
    [ingredientId],
  );
  return result.rows.map((row) => ({ ...rowToSource(row), scrapTitle: row.scrap_title ?? null }));
}

export async function listSourcesForScrap(scrapId) {
  const result = await query(
    `SELECT * FROM catalog_ingredient_sources WHERE scrap_id = $1`,
    [scrapId],
  );
  return result.rows.map(rowToSource);
}

// Sibling ingredients extracted from the same source scrap(s) as `ingredientId`
// (#7617) — "what else came out of this piece?" in the ONE `/details` round-trip
// the detail page already makes, rather than a second fetch per scrap. Batches
// across every scrap the ingredient sources from in one query (mirrors the
// `listRefsForIngredients` batching shape). Returns `Map<scrapId, Array<{ id,
// name, type }>>`; excludes the caller's own row and soft-deleted siblings.
export async function listSiblingIngredientsBySource(ingredientId, scrapIds) {
  const ids = [...new Set(scrapIds)].filter(Boolean);
  if (ids.length === 0) return new Map();
  const result = await query(
    `SELECT DISTINCT s.scrap_id, i.id, i.name, i.type
       FROM catalog_identity_read_sources s
       JOIN catalog_ingredients i ON i.id = catalog_canonical_ingredient_id(s.ingredient_id)
      WHERE s.scrap_id = ANY($1) AND i.id != catalog_canonical_ingredient_id($2) AND i.deleted = false
      ORDER BY i.name ASC`,
    [ids, ingredientId],
  );
  const grouped = new Map(ids.map((id) => [id, []]));
  for (const row of result.rows) {
    grouped.get(row.scrap_id)?.push({ id: row.id, name: row.name, type: row.type });
  }
  return grouped;
}

// `{ client }` is optional — see linkIngredientToSource. Passing the same
// client used to insert the ingredient row keeps the ref link in the same
// transaction so a mid-batch failure rolls back both halves (#7615).
export async function linkIngredientToRef(ingredientId, refKind, refId, role, { client } = {}) {
  ingredientId = await assertCatalogIdentityWritable(ingredientId, { client });
  // ON CONFLICT DO UPDATE revives a soft-deleted row instead of leaving it
  // tombstoned. The trigger only bumps sync_sequence when `deleted` or
  // `deleted_at` actually change, so a link-on-active-row stays a no-op for
  // peers (no spurious sync event).
  const exec = client ? client.query.bind(client) : query;
  await exec(
    `INSERT INTO catalog_ingredient_refs (ingredient_id, ref_kind, ref_id, role)
     VALUES (catalog_resolve_ingredient_id($1), $2, $3, $4)
     ON CONFLICT (ingredient_id, ref_kind, ref_id, role) DO UPDATE
       SET deleted = false, deleted_at = NULL`,
    [ingredientId, refKind, refId, role],
  );
  // Joining a universe or a story in one can place the record's images in a
  // universe collection (catalogUniverseFiling.js).
  announceAssetsChanged(ingredientId, client);
  announceRefsChanged(refKind, refId, client);
}

export async function linkIngredientsToRefsBatch(links = [], { client, skipWritableCheck = false } = {}) {
  if (!links.length) return;
  if (!skipWritableCheck) {
    await assertCatalogIdentitiesWritable([...new Set(links.map((link) => link.ingredientId))], { client });
  }
  const exec = client ? client.query.bind(client) : query;
  await exec(
    `INSERT INTO catalog_ingredient_refs (ingredient_id, ref_kind, ref_id, role)
     SELECT DISTINCT catalog_resolve_ingredient_id(ingredient_id), ref_kind, ref_id, role
       FROM unnest($1::text[], $2::text[], $3::text[], $4::text[]) AS links(ingredient_id, ref_kind, ref_id, role)
     ON CONFLICT (ingredient_id, ref_kind, ref_id, role) DO UPDATE
       SET deleted = false, deleted_at = NULL`,
    [
      links.map((link) => link.ingredientId),
      links.map((link) => link.refKind),
      links.map((link) => link.refId),
      links.map((link) => link.role),
    ],
  );
  const seenIngredients = new Set();
  const seenTargets = new Set();
  for (const { ingredientId, refKind, refId } of links) {
    if (!seenIngredients.has(ingredientId)) {
      seenIngredients.add(ingredientId);
      announceAssetsChanged(ingredientId, client);
    }
    const targetKey = `${refKind}\0${refId}`;
    if (!seenTargets.has(targetKey)) {
      seenTargets.add(targetKey);
      announceRefsChanged(refKind, refId, client);
    }
  }
}

// Catalog ingredient `type` → series ref role (#1761). Anything outside this
// map (idea/scene/user-defined types) links as a generic 'mentioned' ref.
// Lives here, next to the link primitive, so every remix target that attaches
// ingredients to a series shares one role vocabulary instead of inlining its own.
export const seriesRefRoleForType = (type) => catalogReferenceRole(type, 'series');

// Link the resolved ingredients atomically, keeping their input order in the result.
async function linkIngredientsToRef(refKind, refId, ingredients, roleForType) {
  const list = Array.isArray(ingredients) ? ingredients.filter((ing) => ing && ing.id) : [];
  if (list.length === 0) return [];
  await withTransaction(async (client) => {
    for (const ing of list) {
      await linkIngredientToRef(ing.id, refKind, refId, roleForType(ing.type), { client });
    }
  });
  return list;
}

export function linkIngredientsToSeries(seriesId, ingredients = []) {
  return linkIngredientsToRef('series', seriesId, ingredients, seriesRefRoleForType);
}

// Catalog ingredient `type` → Creative Director ref role (#1808). CD projects
// reuse the same convergence data model (catalog_ingredient_refs) as series; the
// role vocabulary is CD-flavored (location/prop) so the Catalog "Appears in"
// panel and any future casting UI can label a CD link meaningfully. Anything
// outside this map (idea/concept/user-defined types) links as a generic
// 'reference'. Lives next to seriesRefRoleForType so every remix target shares
// one role-vocabulary home.
export const cdRefRoleForType = (type) => catalogReferenceRole(type, 'creative-director');

// Catalog ingredient `type` → universe ref role (#7615). The `canon-<kind>`
// convention is what catalogCanonProjection.js and catalogUniverseTags.js
// already expect for character/place/object; everything else (idea/scene/
// concept and user-defined types) links as a generic 'reference'. Lives next
// to seriesRefRoleForType/cdRefRoleForType so every remix target shares one
// role-vocabulary home.
export const universeRefRoleForType = (type) => catalogReferenceRole(type, 'universe');

// Music video subject kind → ref role. A music video casts characters and
// films in sets with props; the subject kind is the catalog type.
export const musicVideoRefRoleForType = (type) => catalogReferenceRole(type, 'music-video');


export function linkIngredientsToCreativeDirector(projectId, ingredients = []) {
  return linkIngredientsToRef('creative-director', projectId, ingredients, cdRefRoleForType);
}

export async function unlinkIngredientFromRef(ingredientId, refKind, refId, role, { client } = {}) {
  ingredientId = await assertCatalogIdentityWritable(ingredientId, { client });
  await assertCatalogAssociationRemovable(ingredientId, 'refs', [refKind, refId, role], { client });
  const exec = client ? client.query.bind(client) : query;
  // Soft-delete via UPDATE so the row stays around as a tombstone and the
  // trg_catalog_ref_sync_seq trigger bumps sync_sequence — peers pick the
  // unlink up on their next pull. The `AND deleted = false` filter keeps
  // re-unlinks from re-bumping sync_sequence unnecessarily.
  await exec(
    `UPDATE catalog_ingredient_refs
        SET deleted = true, deleted_at = NOW()
      WHERE ingredient_id = catalog_resolve_ingredient_id($1) AND ref_kind = $2 AND ref_id = $3 AND role = $4
        AND deleted = false`,
    [ingredientId, refKind, refId, role],
  );
  announceRefsChanged(refKind, refId, client);
}

export async function listRefsForIngredient(ingredientId) {
  // Filter `deleted = false` so the "Appears in" panel doesn't surface
  // tombstoned unlinks. Tombstones are read-only state for sync purposes;
  // user-facing list paths only show live links.
  const byIngredient = await listRefsForIngredients([ingredientId]);
  return byIngredient.get(ingredientId);
}

// Batched `listRefsForIngredient` for bulk hydration paths (#3940) — ONE query
// for N ingredients instead of N, with the same `deleted = false` live filter.
// Returns `Map<ingredientId, refs[]>` with an entry (possibly `[]`) for every id.
export async function listRefsForIngredients(ingredientIds, { preserveIdentity = false, includeRetained = false } = {}) {
  const ids = [...new Set(ingredientIds)];
  if (ids.length === 0) return new Map();
  const result = await query(
    preserveIdentity ? `SELECT * FROM ${includeRetained ? `${exportRefRows} exported_refs` : 'catalog_ingredient_refs'}
      WHERE ingredient_id = ANY($1) AND deleted = false ORDER BY ingredient_id` : `${MEMBERS_CTE}
      SELECT r.*, members.requested_id FROM members
      JOIN catalog_identity_read_refs r ON r.ingredient_id = members.member_id
      WHERE r.deleted = false AND r.ingredient_id = ANY(ARRAY(SELECT DISTINCT member_id FROM members))
      ORDER BY r.ingredient_id`,
    [ids],
  );
  const grouped = new Map(ids.map(id => [id, []]));
  for (const row of result.rows) grouped.get(row.requested_id ?? row.ingredient_id)?.push(rowToRef(row));
  return grouped;
}

// Like listRefsForIngredient, but drops refs whose TARGET no longer resolves to
// a live record (#1812). A ref row stays live (`deleted = false`) when its
// universe/series/creative-director/issue/work target is soft-deleted — that's
// intentional (the orphan is recoverable via the Orphaned album) — but the
// detail page's "Appears in" panel must not render a chip that deep-links to a
// 404'd target. Resolution goes through the shared resolver (REF_TARGET_TABLES),
// so every ref kind is filtered uniformly. resolveRefs preserves input order and
// de-dupes its target probes, so the filter is a positional zip.
export async function listLiveRefsForIngredient(ingredientId) {
  const refs = await listRefsForIngredient(ingredientId);
  if (refs.length === 0) return refs;
  const resolved = await resolveRefs(refs);
  return refs.filter((_, i) => resolved[i]?.resolved === true);
}

// Only human-requested exports use original owner snapshots. Federation feeds
// and bundles retain their existing raw-table contract. No permanent view is
// needed for the ingredient row type (which must remain freely migratable).
const exportIngredientCte = `WITH active AS (
  SELECT * FROM catalog_identity_operations WHERE state IN ('committed', 'recovery_prepared')
), candidates AS (
  SELECT jsonb_populate_record(NULL::catalog_ingredients, item) AS r, 0 AS priority
    FROM active o CROSS JOIN LATERAL jsonb_array_elements(COALESCE(o.plan->'source'->'ingredients', '[]'::jsonb)) item
  UNION ALL
  SELECT live AS r, 1 AS priority FROM catalog_ingredients live
    WHERE NOT EXISTS (SELECT 1 FROM active o WHERE live.id = o.source_id
      OR (o.local_owner <> o.survivor_owner AND live.id = o.survivor_id))
  UNION ALL
  SELECT jsonb_populate_record(NULL::catalog_ingredients, item) AS r, 2 AS priority
    FROM active o CROSS JOIN LATERAL jsonb_array_elements(COALESCE(o.current_snapshot->'ingredients', o.plan->'survivor'->'ingredients', '[]'::jsonb)) item
    WHERE o.local_owner <> o.survivor_owner
), export_ingredients AS (
  SELECT DISTINCT ON ((r).id) (r).* FROM candidates ORDER BY (r).id, priority
) `;

// `summary` returns short rows with the card fields (picture key, owner, usage).
export async function listIngredientsForRef(refKind, refId, { preserveIdentity = false, includeRetained = false, summary = false } = {}) {
  const ingredientCols = summary ? pickerSummaryColumns('i') : INGREDIENT_LIGHT_COLS.split(', ').map((column) => `i.${column}`).join(', ');
  const result = await query(
    `${includeRetained ? exportIngredientCte : ''}SELECT DISTINCT ON (i.id, r.role) ${ingredientCols}, r.role
       FROM ${includeRetained ? 'export_ingredients' : 'catalog_ingredients'} i
       JOIN ${includeRetained ? exportRefRows : preserveIdentity ? 'catalog_ingredient_refs' : 'catalog_identity_read_refs'} r ON ${preserveIdentity ? 'r.ingredient_id' : 'catalog_canonical_ingredient_id(r.ingredient_id)'} = i.id
       WHERE r.ref_kind = $1 AND r.ref_id = $2
         AND r.deleted = false AND i.deleted = false${preserveIdentity ? '' : ` AND ${survivingIngredientPredicate('i')}`}
       ORDER BY i.id, r.role`,
    [refKind, refId],
  );
  const ingredients = result.rows.map(rowToIngredient);
  const rows = summary ? await decorateIngredientCards(ingredients) : ingredients;
  return rows.map((ingredient, index) => ({ ingredient, role: result.rows[index].role }));
}


// --- Ingredient↔ingredient relations -----------------------------------
// Directed edges (from_id → to_id, kind). Soft-deleted on unlink so peers
// receive the tombstone. ON CONFLICT DO UPDATE revives a soft-deleted edge
// (the trg_catalog_relation_sync_seq trigger bumps sync_sequence only when
// deleted/deleted_at actually change, so a link-on-active-row stays a no-op).

// `{ client }` is optional — see linkIngredientToSource. Passing the same
// client used to insert the ingredient rows keeps the relation edge in the
// same transaction so a mid-batch failure rolls back both halves (#7615).
export async function linkIngredientRelation(fromId, toId, kind, { client } = {}) {
  fromId = await assertCatalogIdentityWritable(fromId, { client });
  toId = await assertCatalogIdentityWritable(toId, { client });
  if (fromId === toId) throw new ServerError('Cannot relate an ingredient to itself', { status: 400 });
  const exec = client ? client.query.bind(client) : query;
  const result = await exec(
    `INSERT INTO catalog_ingredient_relations (from_id, to_id, kind)
     SELECT catalog_resolve_ingredient_id($1), catalog_resolve_ingredient_id($2), $3
      WHERE catalog_resolve_ingredient_id($1) <> catalog_resolve_ingredient_id($2)
     ON CONFLICT (from_id, to_id, kind) DO UPDATE
       SET deleted = false, deleted_at = NULL RETURNING from_id`,
    [fromId, toId, kind],
  );
  if (result.rowCount === 0) throw new ServerError('Cannot relate an ingredient to itself', { status: 400 });
}

export async function unlinkIngredientRelation(fromId, toId, kind) {
  fromId = await assertCatalogIdentityWritable(fromId);
  toId = await assertCatalogIdentityWritable(toId);
  await assertCatalogRelationRemovable(fromId, toId, kind);
  // Soft-delete (mirrors unlinkIngredientFromRef): keep the row as a tombstone
  // so the sync_sequence bump propagates the unlink to peers. `AND deleted =
  // false` keeps a re-unlink from re-bumping the sequence needlessly.
  await query(
    `UPDATE catalog_ingredient_relations
        SET deleted = true, deleted_at = NOW()
      WHERE from_id = catalog_resolve_ingredient_id($1) AND to_id = catalog_resolve_ingredient_id($2) AND kind = $3
        AND deleted = false`,
    [fromId, toId, kind],
  );
}

// Both directions for one ingredient's detail "Relations" panel. Outbound
// (from_id = id) and inbound (to_id = id) are returned separately so the UI
// can render each with the correct directional label. Joins the OTHER end's
// ingredient name/type so the chip reads without a second fetch. Live edges
// only (deleted = false on both the edge and the joined ingredient).
export async function listRelationsForIngredient(id) {
  const [outbound, inbound] = await Promise.all([
    query(
      `SELECT r.from_id, r.to_id, r.kind, r.created_at,
              i.name AS other_name, i.type AS other_type
         FROM catalog_identity_read_relations r
         JOIN catalog_ingredients i ON i.id = catalog_canonical_ingredient_id(r.to_id)
        WHERE r.from_id = ANY(catalog_identity_member_ids($1)) AND r.deleted = false AND i.deleted = false AND ${survivingIngredientPredicate('i')}
        ORDER BY r.created_at ASC`,
      [id],
    ),
    query(
      `SELECT r.from_id, r.to_id, r.kind, r.created_at,
              i.name AS other_name, i.type AS other_type
         FROM catalog_identity_read_relations r
         JOIN catalog_ingredients i ON i.id = catalog_canonical_ingredient_id(r.from_id)
        WHERE r.to_id = ANY(catalog_identity_member_ids($1)) AND r.deleted = false AND i.deleted = false AND ${survivingIngredientPredicate('i')}
        ORDER BY r.created_at ASC`,
      [id],
    ),
  ]);
  const mapRow = (row, otherId) => ({
    fromId: row.from_id,
    toId: row.to_id,
    kind: row.kind,
    createdAt: row.created_at.toISOString(),
    other: { id: otherId, name: row.other_name, type: row.other_type },
  });
  return {
    outbound: outbound.rows.map((row) => mapRow(row, row.to_id)),
    inbound: inbound.rows.map((row) => mapRow(row, row.from_id)),
  };
}
