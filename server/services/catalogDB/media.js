/**
 * Creative Ingredients Catalog — ingredient media attachments.
 *
 * catalog_ingredient_media: typed references (portrait/reference/audio/video/
 * document) into the install's media library. `media_key` is a key into the
 * library (data/images + the history.jsonl sidecar) — never duplicated bytes.
 * Image generation provenance lives in the bounded JSONB `metadata` projection;
 * detach is a soft-delete so peers receive the tombstone.
 */

import { query, withTransaction } from '../../lib/db.js';
import { resolveImageInputPath } from '../../lib/fileUtils.js';
import { announceAssetsChanged, rowToMedia, MEMBERS_CTE } from './shared.js';
import { MAX_CAST_GUIDES, normalizeLibrary } from '../../lib/catalog/catalogMediaLibrary.js';
import { hasSurfaceMapOverride, isGeometryMapCandidate, surfaceMapRegistrationStatus, viewEditRole } from '../../lib/catalog/catalogSurfaceMaps.js';
import { assertCatalogIdentityWritable, assertCatalogIdentitiesWritable, assertCatalogAssociationRemovable } from './identityAccess.js';
import { toPgJson } from '../../lib/pgJson.js';
import { canonicalIngredientMapping, survivingIngredientPredicate } from './identitySql.js';

const hasOwn = (value, key) => Object.hasOwn(value || {}, key);
const hasMeaningfulMetadata = (value) => value && typeof value === 'object'
  && !Array.isArray(value) && Object.keys(value).length > 0;

// Every local image write takes the owning ingredient's row lock, so the
// generated-image decision in attachGeneratedMedia sees each one either fully
// before or fully after it. The media table's write lock comes first: merge
// takes a SHARE ROW EXCLUSIVE table lock and then the ingredient rows, so a
// writer holding the row while waiting for the table would deadlock with it.
const IMAGE_KINDS = new Set(['portrait', 'reference']);
export const lockMediaTable = (client) => client.query('LOCK TABLE catalog_ingredient_media IN ROW EXCLUSIVE MODE');
const lockIngredient = async (client, ingredientId) => {
  await lockMediaTable(client);
  await client.query('SELECT id FROM catalog_ingredients WHERE id = catalog_resolve_ingredient_id($1) FOR UPDATE', [ingredientId]);
};
const inTransaction = (options, fn) => (options.client ? fn(options.client) : withTransaction(fn));

export async function attachMedia(ingredientId, mediaKey, kind, options = {}) {
  // Every local portrait entry point shares the replacement transaction,
  // including the generic media API and file uploads.
  if (kind === 'portrait') return setPortraitMedia(ingredientId, mediaKey, options);
  ingredientId = await assertCatalogIdentityWritable(ingredientId, options);
  if (!IMAGE_KINDS.has(kind)) {
    return insertMedia(options.client ? options.client.query.bind(options.client) : query, ingredientId, mediaKey, kind, options);
  }
  const media = await inTransaction(options, async (client) => {
    await lockIngredient(client, ingredientId);
    return insertMedia(client.query.bind(client), ingredientId, mediaKey, kind, options);
  });
  announceAssetsChanged(ingredientId, options.client);
  return media;
}

// File a generated render exactly once. The live image kinds are re-read under
// the ingredient lock, so the completion hook and the mounted client's
// optimistic attach cannot both decide before either writes and leave the same
// filename as portrait AND reference. A render already attached under any kind
// is returned untouched (`attached: false`); explicit attaches through
// attachMedia/setPortraitMedia stay free to add a second kind on purpose.
// `kind` is 'portrait', 'reference', or 'auto' (first image → portrait). With a
// job `queuedAt`, an explicit portrait yields to a different live portrait
// changed after the job was queued (filed as a reference instead), so an older
// render never replaces a newer choice from any writer.
export async function attachGeneratedMedia(ingredientId, mediaKey, { kind = 'auto', queuedAt = null, ...options } = {}) {
  ingredientId = await assertCatalogIdentityWritable(ingredientId, options);
  const result = await inTransaction(options, async (client) => {
    await lockIngredient(client, ingredientId);
    const { rows } = await client.query(
      `SELECT * FROM catalog_identity_read_media
        WHERE ingredient_id = ANY(catalog_identity_member_ids($1)) AND deleted = false
        ORDER BY (kind = 'portrait') DESC, created_at DESC`,
      [ingredientId],
    );
    // A key deliberately held as both kinds reports its portrait, so the
    // hook's newest-render guard still sees it.
    const existing = rows.find((row) => row.media_key === mediaKey);
    if (existing) return { media: rowToMedia(existing), kind: existing.kind, attached: false };
    const queuedTime = queuedAt ? Date.parse(queuedAt) : NaN;
    const newerPortrait = Number.isFinite(queuedTime) && rows.some((row) => row.kind === 'portrait'
      && row.media_key !== mediaKey && row.updated_at && new Date(row.updated_at).getTime() > queuedTime);
    const target = kind === 'auto' ? (rows.some((row) => row.kind === 'portrait') ? 'reference' : 'portrait')
      : kind === 'portrait' && newerPortrait ? 'reference' : kind;
    const media = target === 'portrait'
      ? await replacePortrait(client, ingredientId, mediaKey, options)
      : await insertMedia(client.query.bind(client), ingredientId, mediaKey, target, options);
    return { media, kind: target, attached: true };
  });
  if (result.attached) announceAssetsChanged(ingredientId, options.client);
  return result;
}

// File an existing image as a surface map (role `map:<type>`) of one source
// image, decided under the ingredient lock so a concurrent plain attach or
// another filing cannot be overwritten by the role-replacing upsert. Filing the
// same map of the same source again is a no-op (`attached: false`); the image
// already held as a plain image, or as a map of something else, is refused
// (`conflict: 'held' | 'linked'`) and nothing is written.
export async function attachSurfaceMapMedia(ingredientId, mediaKey, { role, library }, options = {}) {
  ingredientId = await assertCatalogIdentityWritable(ingredientId, options);
  const result = await inTransaction(options, async (client) => {
    await lockIngredient(client, ingredientId);
    const { rows } = await client.query(
      `SELECT * FROM catalog_identity_read_media
        WHERE ingredient_id = ANY(catalog_identity_member_ids($1)) AND deleted = false AND media_key = $2`,
      [ingredientId, mediaKey],
    );
    const held = rows.map(rowToMedia);
    if (held.some((m) => !String(m.role || '').startsWith('map:'))) return { conflict: 'held', attached: false };
    const same = held.find((m) => m.role === role && m.library?.derivedFrom?.mediaKey === library.derivedFrom?.mediaKey);
    if (same) return { media: same, attached: false };
    if (held.length > 0) return { conflict: 'linked', attached: false };
    const media = await insertMedia(client.query.bind(client), ingredientId, mediaKey, 'reference', { role, library });
    return { media, attached: true };
  });
  if (result.attached) announceAssetsChanged(ingredientId, options.client);
  return result;
}

async function insertMedia(runQuery, ingredientId, mediaKey, kind, options) {
  const { role = null, caption = null } = options;
  // Metadata is additive on the wire and optional at the call boundary. When
  // absent, leave an existing prompt untouched; a legacy attach/re-attach must
  // not erase provenance just because its caller predates this field.
  const hasMetadata = hasOwn(options, 'metadata') && hasMeaningfulMetadata(options.metadata);
  const metadataColumn = hasMetadata ? ', metadata' : '';
  const metadataPlaceholder = hasMetadata ? ', $6' : '';
  const preserveOnConflict = options.preserveExistingOnConflict === true;
  const metadataUpdate = hasMetadata && !preserveOnConflict ? ', metadata = EXCLUDED.metadata' : '';
  const hasLibrary = hasOwn(options, 'library');
  const libraryColumn = hasLibrary ? ', library' : '';
  const libraryPlaceholder = hasLibrary ? `, $${hasMetadata ? 7 : 6}` : '';
  const libraryUpdate = hasLibrary && !preserveOnConflict ? ', library = EXCLUDED.library' : '';
  const fieldsUpdate = preserveOnConflict ? '' : ', role = EXCLUDED.role, caption = EXCLUDED.caption';
  const result = await runQuery(
    `INSERT INTO catalog_ingredient_media (ingredient_id, media_key, kind, role, caption${metadataColumn}${libraryColumn})
     VALUES (catalog_resolve_ingredient_id($1), $2, $3, $4, $5${metadataPlaceholder}${libraryPlaceholder})
     ON CONFLICT (ingredient_id, media_key, kind) DO UPDATE
       SET deleted = false, deleted_at = NULL${fieldsUpdate}${metadataUpdate}${libraryUpdate}
     RETURNING *`,
    [
      ingredientId, mediaKey, kind, role, caption,
      ...(hasMetadata ? [toPgJson(options.metadata || {})] : []),
      ...(hasLibrary ? [toPgJson(normalizeLibrary(options.library))] : []),
    ],
  );
  return rowToMedia(result.rows[0]);
}

export async function detachMedia(ingredientId, mediaKey, kind) {
  ingredientId = await assertCatalogIdentityWritable(ingredientId);
  await assertCatalogAssociationRemovable(ingredientId, 'media', [mediaKey, kind]);
  // Soft-delete (mirrors unlinkIngredientRelation): keep the row as a tombstone
  // so the sync_sequence bump propagates the detach to peers. `AND deleted =
  // false` keeps a re-detach from re-bumping the sequence needlessly.
  const result = await query(
    `UPDATE catalog_ingredient_media
        SET deleted = true, deleted_at = NOW()
      WHERE ingredient_id = catalog_resolve_ingredient_id($1) AND media_key = $2 AND kind = $3
        AND deleted = false`,
    [ingredientId, mediaKey, kind],
  );
  if (result.rowCount && IMAGE_KINDS.has(kind)) announceAssetsChanged(ingredientId);
}

async function replacePortrait(client, ingredientId, mediaKey, options) {
  await client.query(
    `UPDATE catalog_ingredient_media
        SET deleted = true, deleted_at = NOW()
      WHERE ingredient_id = catalog_resolve_ingredient_id($1) AND kind = 'portrait'
        AND media_key <> $2 AND deleted = false`,
    [ingredientId, mediaKey],
  );
  return insertMedia(client.query.bind(client), ingredientId, mediaKey, 'portrait', options);
}

// Lock the owning row even when there is no media yet. Both demotion and
// attachment commit together, so overlapping HTTP/generation writes serialize
// and a failed replacement leaves the previous portrait intact.
export async function setPortraitMedia(ingredientId, mediaKey, options = {}) {
  ingredientId = await assertCatalogIdentityWritable(ingredientId, options);
  const media = await inTransaction(options, async (client) => {
    await lockIngredient(client, ingredientId);
    return replacePortrait(client, ingredientId, mediaKey, options);
  });
  announceAssetsChanged(ingredientId, options.client);
  return media;
}

function parseLibraryPatch(rawLibrary) {
  const library = normalizeLibrary(rawLibrary);
  const clearKeys = new Set();
  if (rawLibrary && typeof rawLibrary === 'object' && !Array.isArray(rawLibrary)) {
    for (const key of Object.keys(rawLibrary)) {
      if (!hasOwn(library, key)) clearKeys.add(key);
    }
  }
  return { library, clearKeys };
}

export async function attachMediaBatch(items = [], { client, skipWritableCheck = false } = {}) {
  if (!items.length) return [];
  if (!client) {
    return withTransaction((tx) => attachMediaBatch(items, { client: tx, skipWritableCheck }));
  }
  if (!skipWritableCheck) {
    await assertCatalogIdentitiesWritable([...new Set(items.map((item) => item.ingredientId))], { client });
  }
  const imageIngredientIds = [...new Set(
    items.filter((item) => IMAGE_KINDS.has(item.kind)).map((item) => item.ingredientId),
  )].sort();
  if (imageIngredientIds.length) {
    await client.query('LOCK TABLE catalog_ingredient_media IN ROW EXCLUSIVE MODE');
    await client.query(
      `SELECT id FROM catalog_ingredients
        WHERE id IN (SELECT catalog_resolve_ingredient_id(req_id) FROM unnest($1::text[]) AS req_id)
        ORDER BY id FOR UPDATE`,
      [imageIngredientIds],
    );
  }
  const lastPortraitByIngredient = new Map();
  for (const item of items) {
    if (item.kind === 'portrait') lastPortraitByIngredient.set(item.ingredientId, item.mediaKey);
  }
  if (lastPortraitByIngredient.size) {
    const portraitIngredientIds = [];
    const keepMediaKeys = [];
    for (const [ingredientId, mediaKey] of lastPortraitByIngredient) {
      portraitIngredientIds.push(ingredientId);
      keepMediaKeys.push(mediaKey);
    }
    await client.query(
      `UPDATE catalog_ingredient_media AS m
          SET deleted = true, deleted_at = NOW()
         FROM unnest($1::text[], $2::text[]) AS p(ingredient_id, keep_media_key)
        WHERE m.ingredient_id = catalog_resolve_ingredient_id(p.ingredient_id)
          AND m.kind = 'portrait'
          AND m.media_key <> p.keep_media_key
          AND m.deleted = false`,
      [portraitIngredientIds, keepMediaKeys],
    );
  }

  // Coalesce duplicate (ingredientId, mediaKey, kind) entries in input order
  // so PostgreSQL ON CONFLICT DO UPDATE never targets the same key twice.
  const coalesced = new Map();
  for (const item of items) {
    const key = `${item.ingredientId}\0${item.mediaKey}\0${item.kind}`;
    const hasMetadata = hasOwn(item, 'metadata') && hasMeaningfulMetadata(item.metadata);
    const hasLibrary = hasOwn(item, 'library');
    const mergeLibrary = item.mergeLibrary === true;
    const preserveOnConflict = item.preserveExistingOnConflict === true;
    const prev = coalesced.get(key);
    if (!prev) {
      const parsed = hasLibrary ? parseLibraryPatch(item.library) : { library: {}, clearKeys: new Set() };
      coalesced.set(key, {
        ingredientId: item.ingredientId,
        mediaKey: item.mediaKey,
        kind: item.kind,
        role: item.role ?? null,
        caption: item.caption ?? null,
        hasMetadata,
        metadata: hasMetadata ? item.metadata : {},
        hasLibrary,
        mergeLibrary: hasLibrary && mergeLibrary,
        library: parsed.library,
        clearKeys: hasLibrary && mergeLibrary ? parsed.clearKeys : new Set(),
        preserveOnConflict,
      });
    } else if (!preserveOnConflict) {
      prev.role = item.role ?? null;
      prev.caption = item.caption ?? null;
      if (hasMetadata) {
        prev.hasMetadata = true;
        prev.metadata = item.metadata;
      }
      if (hasLibrary) {
        const { library: nextLibrary, clearKeys: nextClearKeys } = parseLibraryPatch(item.library);
        if (mergeLibrary) {
          if (prev.hasLibrary) {
            const merged = { ...prev.library };
            for (const clearKey of nextClearKeys) {
              delete merged[clearKey];
              if (prev.mergeLibrary) prev.clearKeys.add(clearKey);
            }
            for (const [patchKey, patchValue] of Object.entries(nextLibrary)) {
              merged[patchKey] = patchValue;
              prev.clearKeys.delete(patchKey);
            }
            prev.library = merged;
          } else {
            prev.library = nextLibrary;
            prev.clearKeys = nextClearKeys;
            prev.mergeLibrary = true;
          }
        } else {
          prev.library = nextLibrary;
          prev.clearKeys = new Set();
          prev.mergeLibrary = false;
        }
        prev.hasLibrary = true;
      }
      prev.preserveOnConflict = false;
    }
  }

  // Group by (preserveOnConflict, hasLibrary, mergeLibrary) so bulk-import
  // executes in a single unnest upsert while preserving exact conflict semantics.
  const groups = new Map();
  for (const entry of coalesced.values()) {
    const deleted = entry.kind === 'portrait' && lastPortraitByIngredient.get(entry.ingredientId) !== entry.mediaKey;
    const mergeLibrary = entry.hasLibrary && entry.mergeLibrary;
    const groupKey = `${entry.preserveOnConflict ? 1 : 0}:${entry.hasLibrary ? 1 : 0}:${mergeLibrary ? 1 : 0}`;
    if (!groups.has(groupKey)) groups.set(groupKey, { preserveOnConflict: entry.preserveOnConflict, hasLibrary: entry.hasLibrary, mergeLibrary, rows: [] });
    groups.get(groupKey).rows.push({ ...entry, deleted });
  }

  const out = [];
  for (const { preserveOnConflict, hasLibrary, mergeLibrary, rows } of groups.values()) {
    const mergeWithClears = hasLibrary && mergeLibrary && !preserveOnConflict;
    const fieldsUpdate = preserveOnConflict ? '' : ', role = EXCLUDED.role, caption = EXCLUDED.caption';
    const metadataUpdate = preserveOnConflict
      ? ''
      : ", metadata = CASE WHEN EXCLUDED.metadata <> '{}'::jsonb THEN EXCLUDED.metadata ELSE catalog_ingredient_media.metadata END";
    const params = [
      rows.map((r) => r.ingredientId),
      rows.map((r) => r.mediaKey),
      rows.map((r) => r.kind),
      rows.map((r) => r.role),
      rows.map((r) => r.caption),
      rows.map((r) => toPgJson(r.hasMetadata ? r.metadata : {})),
      rows.map((r) => r.deleted),
      ...(hasLibrary ? [rows.map((r) => toPgJson(r.library))] : []),
      ...(mergeWithClears ? [rows.map((r) => toPgJson([...r.clearKeys]))] : []),
    ];
    let sql;
    if (mergeWithClears) {
      sql = `WITH incoming AS (
               SELECT catalog_resolve_ingredient_id(t.ingredient_id) AS ingredient_id,
                      t.media_key, t.kind, t.role, t.caption, t.metadata,
                      t.deleted, CASE WHEN t.deleted THEN NOW() ELSE NULL END AS deleted_at,
                      t.library, t.clear_keys
                 FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::jsonb[], $7::boolean[], $8::jsonb[], $9::jsonb[])
                   AS t(ingredient_id, media_key, kind, role, caption, metadata, deleted, library, clear_keys)
             )
             INSERT INTO catalog_ingredient_media (ingredient_id, media_key, kind, role, caption, metadata, deleted, deleted_at, library)
             SELECT ingredient_id, media_key, kind, role, caption, metadata, deleted, deleted_at, library
               FROM incoming
             ON CONFLICT (ingredient_id, media_key, kind) DO UPDATE
               SET deleted = EXCLUDED.deleted, deleted_at = EXCLUDED.deleted_at${fieldsUpdate}${metadataUpdate},
                   library = (
                     COALESCE(catalog_ingredient_media.library, '{}'::jsonb)
                     - COALESCE(
                       (SELECT array_agg(k)
                          FROM incoming i, jsonb_array_elements_text(i.clear_keys) AS k
                         WHERE i.ingredient_id = catalog_ingredient_media.ingredient_id
                           AND i.media_key = catalog_ingredient_media.media_key
                           AND i.kind = catalog_ingredient_media.kind),
                       ARRAY[]::text[]
                     )
                   ) || EXCLUDED.library
             RETURNING *`;
    } else {
      const libraryColumn = hasLibrary ? ', library' : '';
      const librarySelect = hasLibrary ? ', t.library' : '';
      const libraryUpdate = hasLibrary && !preserveOnConflict ? ', library = EXCLUDED.library' : '';
      const unnestTypes = hasLibrary
        ? '$1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::jsonb[], $7::boolean[], $8::jsonb[]'
        : '$1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::jsonb[], $7::boolean[]';
      const unnestCols = hasLibrary
        ? 'ingredient_id, media_key, kind, role, caption, metadata, deleted, library'
        : 'ingredient_id, media_key, kind, role, caption, metadata, deleted';
      sql = `INSERT INTO catalog_ingredient_media (ingredient_id, media_key, kind, role, caption, metadata, deleted, deleted_at${libraryColumn})
             SELECT catalog_resolve_ingredient_id(t.ingredient_id), t.media_key, t.kind, t.role, t.caption, t.metadata,
                    t.deleted, CASE WHEN t.deleted THEN NOW() ELSE NULL END${librarySelect}
               FROM unnest(${unnestTypes}) AS t(${unnestCols})
             ON CONFLICT (ingredient_id, media_key, kind) DO UPDATE
               SET deleted = EXCLUDED.deleted, deleted_at = EXCLUDED.deleted_at${fieldsUpdate}${metadataUpdate}${libraryUpdate}
             RETURNING *`;
    }
    const result = await client.query(sql, params);
    for (const row of result.rows) out.push(rowToMedia(row));
  }

  for (const ingredientId of imageIngredientIds) announceAssetsChanged(ingredientId, client);
  return out;
}

// Live (non-tombstoned) media rows for an ingredient's detail "Media" panel,
// newest first. Portrait(s) first so the avatar is easy to pluck off the head.
export async function listMediaForIngredient(ingredientId) {
  const byIngredient = await listMediaForIngredients([ingredientId]);
  return byIngredient.get(ingredientId);
}

/** Local and shared live model attachments; never offer archived identity media as a new film source. */
export async function listCatalogModelAttachments({ ingredientId = null, mediaKey = null } = {}) {
  const { rows } = await query(
    `SELECT m.*, i.name AS ingredient_name, i.type AS ingredient_type
      FROM catalog_identity_read_media m
      JOIN catalog_ingredients i ON i.id = m.ingredient_id
      WHERE m.kind = 'model' AND m.deleted = false AND NOT m.identity_retained
        AND i.deleted = false AND ${survivingIngredientPredicate('i')}
        AND ($1::text IS NULL OR i.id = $1) AND ($2::text IS NULL OR m.media_key = $2)
      ORDER BY lower(i.name), m.created_at DESC, m.media_key`,
    [ingredientId, mediaKey],
  );
  return rows.map(row => ({ ...rowToMedia(row), ingredientName: row.ingredient_name, ingredientType: row.ingredient_type }));
}

// Preserve the detail page's portrait/reference precedence without fetching
// image metadata or checking every library file before the profile can render.
export async function getIngredientMediaCover(ingredientId) {
  const { rows } = await query(`SELECT DISTINCT ON (kind) kind, media_key
    FROM catalog_identity_read_media
    WHERE ingredient_id = ANY(catalog_identity_member_ids($1)) AND deleted = false
      AND (kind = 'portrait' OR (kind = 'reference' AND (role IS NULL OR NOT (role LIKE 'archive:%' OR role LIKE 'map:%'
        OR (role LIKE 'design:%' AND COALESCE(library->>'guide', '') <> 'true')))))
    ORDER BY kind, ingredient_id, created_at DESC`, [ingredientId]);
  return { portraitKey: rows.find((row) => row.kind === 'portrait')?.media_key || null,
    referenceKey: rows.find((row) => row.kind === 'reference')?.media_key || null };
}

// Batched `listMediaForIngredient` for bulk hydration paths (#3940) — ONE query
// for N ingredients instead of N. Same live filter and same per-ingredient
// ordering (portraits first, then newest-first); the outer `ingredient_id` sort
// key only groups the rows, it doesn't reorder within a group. Returns
// `Map<ingredientId, media[]>` with an entry (possibly `[]`) for every id.
export async function listMediaForIngredients(ingredientIds, { preserveIdentity = false, includeRetained = false } = {}) {
  const ids = [...new Set(ingredientIds)];
  if (ids.length === 0) return new Map();
  const result = await query(
    preserveIdentity ? `SELECT * FROM ${includeRetained ? `(SELECT * FROM catalog_identity_read_media UNION ALL
      SELECT m.*, false AS identity_retained FROM catalog_ingredient_media m
       WHERE m.ingredient_id <> catalog_resolve_ingredient_id(m.ingredient_id)) exported_media` : 'catalog_ingredient_media'}
      WHERE ingredient_id = ANY($1) AND deleted = false
      ORDER BY ingredient_id, (kind = 'portrait') DESC, created_at DESC` : `${MEMBERS_CTE}
      SELECT m.*, members.requested_id FROM members
      JOIN catalog_identity_read_media m ON m.ingredient_id = members.member_id
      WHERE m.deleted = false AND m.ingredient_id = ANY(ARRAY(SELECT DISTINCT member_id FROM members))
      ORDER BY m.ingredient_id, (m.kind = 'portrait') DESC, m.created_at DESC`,
    [ids],
  );
  const grouped = new Map(ids.map(id => [id, []]));
  for (const row of result.rows) grouped.get(row.requested_id ?? row.ingredient_id)?.push(rowToMedia(row));
  return grouped;
}

// The media kinds whose `media_key` resolves against the image library today.
// Non-image kinds (audio/video/document) have no library resolver yet, so the
// integrity check skips them rather than reporting a false "missing" — when an
// audio/video library lands, add its resolver and widen this set.
const RESOLVABLE_MEDIA_KINDS = new Set(['portrait', 'reference']);

// Integrity surface: which of an ingredient's live IMAGE media_keys DON'T
// resolve against this install's media library. Federation ships keys, not
// bytes, so a received attachment whose asset never arrived (or was pruned)
// shows up here — the detail page surfaces it as `metadata-missing` rather than
// rendering a broken <img>. `resolveImageInputPath` returns null when the key
// isn't under any approved image root. Non-image kinds are excluded (no
// resolver yet). Returns the list of missing `{ mediaKey, kind }`.
export async function getMissingMediaForIngredient(ingredientId, { media } = {}) {
  const rows = media ?? await listMediaForIngredient(ingredientId);
  return rows
    .filter((m) => RESOLVABLE_MEDIA_KINDS.has(m.kind) && !resolveImageInputPath(m.mediaKey))
    .map((m) => ({ mediaKey: m.mediaKey, kind: m.kind }));
}

// Every distinct live media file the catalog names, for the receiver-side byte
// heal. Federation ships these keys without the files, so this is the list a
// peer's missing bytes are found from. Merged and soft-deleted rows are skipped.
export async function listLiveMediaFileKeys() {
  const { rows } = await query(
    `SELECT DISTINCT media_key, kind FROM catalog_ingredient_media
      WHERE deleted = false AND kind IN ('portrait', 'reference', 'audio', 'video', 'model')`,
  );
  return rows.map((row) => ({ mediaKey: row.media_key, kind: row.kind }));
}

// Casting reference library: merge a variant/tags/guide patch into one live
// media row. Turning a guide ON is serialized on the owning ingredient row and
// refused (409) past MAX_CAST_GUIDES so the render picker's cap holds.
export async function updateMediaLibrary(ingredientId, mediaKey, kind, patch = {}, { preserveExisting = false, onlyIntoEmptyViewSlot = false, onlyIfMapOf, replaceViewKey, onlyIfViewEditOf, client: transaction } = {}) {
  ingredientId = await assertCatalogIdentityWritable(ingredientId, { client: transaction });
  const media = await inTransaction({ client: transaction }, async (client) => {
    await lockIngredient(client, ingredientId);
    // A made view (#25619) takes its slot only while no image holds it, decided under
    // the lock so a person's choice or another render's claim is never displaced.
    if ((onlyIntoEmptyViewSlot || replaceViewKey) && patch.view?.slot) {
      const held = await client.query(`SELECT media_key FROM catalog_ingredient_media
        WHERE ingredient_id = catalog_resolve_ingredient_id($1) AND deleted = false AND library->'view'->>'slot' = $2 LIMIT 1`,
      [ingredientId, patch.view.slot]);
      if (replaceViewKey ? held.rows[0]?.media_key !== replaceViewKey : held.rowCount > 0) return null;
    }
    if (onlyIfViewEditOf) {
      if (kind !== 'reference' || !patch.view?.slot || mediaKey === onlyIfViewEditOf.mediaKey) return null;
      const held = await client.query(`SELECT media_key, kind FROM catalog_ingredient_media
        WHERE ingredient_id = catalog_resolve_ingredient_id($1) AND deleted = false AND library->'view'->>'slot' = $2`,
      [ingredientId, patch.view.slot]);
      if (held.rows.length !== 1 || held.rows[0].media_key !== onlyIfViewEditOf.mediaKey
        || held.rows[0].kind !== onlyIfViewEditOf.kind) return null;
    }
    const cur = await client.query(
      `SELECT *, (updated_at IS DISTINCT FROM created_at OR updated_at IS NULL OR created_at IS NULL) AS changed_since_creation
         FROM catalog_ingredient_media
        WHERE ingredient_id = catalog_resolve_ingredient_id($1) AND media_key = $2 AND kind = $3 AND deleted = false`,
      [ingredientId, mediaKey, kind],
    );
    const row = cur.rows[0];
    if (!row) {
      if (onlyIfViewEditOf) return null;
      const err = new Error('Media not attached to this ingredient');
      err.status = 404;
      throw err;
    }
    const prev = normalizeLibrary(row.library);
    if (onlyIfViewEditOf && (row.role !== viewEditRole(patch.view.slot) || prev.view || prev.map
      || prev.derivedFrom?.mediaKey !== onlyIfViewEditOf.mediaKey || prev.derivedFrom?.kind !== onlyIfViewEditOf.kind)) return null;
    // A result computed for one map of one source (a map's check) must not land on a
    // row that has since been filed against another source, source kind or map role.
    if (onlyIfMapOf && (prev.derivedFrom?.mediaKey !== onlyIfMapOf.mediaKey || prev.derivedFrom?.kind !== onlyIfMapOf.kind
      || row.role !== onlyIfMapOf.role)) return null;
    // A completion hook may race a user's edits after an optimistic attach.
    // Edited rows keep their whole library, including fields cleared to an
    // absent key by normalization; only the missing lineage can be filled.
    // Compare timestamps in Postgres, which keeps their sub-millisecond
    // precision. The media update trigger advances this clock monotonically.
    const generated = preserveExisting && row.changed_since_creation !== false
      ? (hasOwn(patch, 'derivedFrom') ? { derivedFrom: patch.derivedFrom } : {}) : patch;
    const effective = preserveExisting ? { ...generated, ...prev } : generated;
    const next = normalizeLibrary({
      ...prev,
      ...(hasOwn(effective, 'variant') ? { variant: effective.variant } : {}),
      ...(hasOwn(effective, 'tags') ? { tags: effective.tags } : {}),
      ...(hasOwn(effective, 'guide') ? { guide: effective.guide } : {}),
      ...(hasOwn(effective, 'likeness') ? { likeness: effective.likeness } : {}),
      ...(hasOwn(effective, 'review') ? { review: { ...prev.review, ...effective.review } } : {}),
      ...(hasOwn(effective, 'derivedFrom') ? { derivedFrom: effective.derivedFrom } : {}),
      ...(hasOwn(effective, 'view') ? { view: effective.view ?? undefined } : {}),
      // Merged under the lock: a check must not undo an override saved while it ran, or the reverse.
      ...(hasOwn(effective, 'map') ? { map: { ...prev.map, ...effective.map } } : {}),
    });
    // One image per view slot (#25639): taking a slot frees it on every other image of the record.
    if (next.view && next.view.slot !== prev.view?.slot) {
      await client.query(`UPDATE catalog_ingredient_media SET library = library - 'view'
        WHERE ingredient_id = catalog_resolve_ingredient_id($1) AND deleted = false
          AND NOT (media_key = $2 AND kind = $3) AND library->'view'->>'slot' = $4`,
      [ingredientId, mediaKey, kind, next.view.slot]);
    }
    if (['bad', 'rejected'].includes(next.review?.status)) {
      await client.query(`UPDATE catalog_ingredient_media SET library = jsonb_set(COALESCE(library, '{}'::jsonb), '{guide}', 'false'::jsonb, true)
        WHERE ingredient_id = catalog_resolve_ingredient_id($1) AND media_key = $2 AND kind <> $3 AND deleted = false
          AND library->>'guide' = 'true'`, [ingredientId, mediaKey, kind]);
    }
    // Likeness is per image, not per attachment: the portrait and reference
    // rows of one file always agree, like a bad rating.
    if (hasOwn(effective, 'likeness')) {
      await client.query(`UPDATE catalog_ingredient_media SET library = CASE WHEN $4::boolean
          THEN COALESCE(library, '{}'::jsonb) - 'likeness'
          ELSE COALESCE(library, '{}'::jsonb) || '{"likeness": false, "guide": false}'::jsonb END
        WHERE ingredient_id = catalog_resolve_ingredient_id($1) AND media_key = $2 AND kind <> $3 AND deleted = false`,
      [ingredientId, mediaKey, kind, next.likeness !== false]);
    }
    if (next.guide === true) {
      const rejected = await client.query(`SELECT EXISTS (SELECT 1 FROM catalog_ingredient_media
        WHERE ingredient_id = catalog_resolve_ingredient_id($1) AND media_key = $2 AND kind <> $3 AND deleted = false
          AND (library->'review'->>'status' IN ('bad', 'rejected') OR library->>'likeness' = 'false')) AS blocked`, [ingredientId, mediaKey, kind]);
      if (rejected.rows[0].blocked) next.guide = false;
    }
    if (next.guide === true && prev.guide !== true) {
      const count = await client.query(
        `SELECT COUNT(*)::int AS n FROM catalog_ingredient_media
          WHERE ingredient_id = catalog_resolve_ingredient_id($1) AND deleted = false AND library->>'guide' = 'true'`,
        [ingredientId],
      );
      if (count.rows[0].n >= MAX_CAST_GUIDES) {
        const err = new Error(`At most ${MAX_CAST_GUIDES} references can be render guides`);
        err.status = 409;
        throw err;
      }
    }
    const result = await client.query(
      `UPDATE catalog_ingredient_media SET library = $4::jsonb
        WHERE ingredient_id = catalog_resolve_ingredient_id($1) AND media_key = $2 AND kind = $3 AND deleted = false
        RETURNING *`,
      [ingredientId, mediaKey, kind, toPgJson(next)],
    );
    return rowToMedia(result.rows[0]);
  });
  if (media && IMAGE_KINDS.has(kind)) announceAssetsChanged(ingredientId, transaction);
  return media;
}

// The live records holding one image under one role, with each row's library,
// so a record can find the other side of a shared image (a comparison sheet
// filed on both of its characters). Merged records answer as their canonical id.
export async function listMediaHoldersByKey(mediaKey, role) {
  const { rows } = await query(
    `SELECT DISTINCT ON (i.id) i.id, m.library
       FROM catalog_ingredient_media m
       JOIN catalog_ingredients i ON i.id = catalog_canonical_ingredient_id(m.ingredient_id) AND i.deleted = false
      WHERE m.media_key = $1 AND m.role = $2 AND m.deleted = false
      ORDER BY i.id, m.created_at DESC`,
    [mediaKey, role],
  );
  return rows.map((row) => ({ ingredientId: row.id, library: normalizeLibrary(row.library) }));
}

// Which catalog record owns each image, for naming a reference picked from the
// gallery. One live row per key: a record in `preferIds` (the caller's linked
// cast) wins, then a portrait, then the newest attach. Merged records answer
// with their canonical record; `preferredId` is the `preferIds` entry it matched.
export async function findMediaOwnersByKeys(mediaKeys, { preferIds = [] } = {}) {
  const keys = [...new Set((mediaKeys || []).filter((key) => typeof key === 'string' && key))];
  if (!keys.length) return new Map();
  const identity = canonicalIngredientMapping('m.ingredient_id');
  const { rows } = await query(
    `SELECT DISTINCT ON (m.media_key) m.media_key, i.id, i.name, i.type, preferred.id AS preferred_id
       FROM catalog_ingredient_media m
       ${identity.joins}
       JOIN catalog_ingredients i ON i.id = ${identity.id} AND i.deleted = false
       LEFT JOIN LATERAL (SELECT p AS id FROM unnest($2::text[]) p
         WHERE catalog_canonical_ingredient_id(p) = i.id LIMIT 1) preferred ON true
      WHERE m.media_key = ANY($1) AND m.deleted = false
      ORDER BY m.media_key, (preferred.id IS NOT NULL) DESC, (m.kind = 'portrait') DESC, m.created_at DESC`,
    [keys, [...new Set(preferIds.filter((id) => typeof id === 'string' && id))]],
  );
  return new Map(rows.map((row) => [row.media_key, { ingredientId: row.id, name: row.name, type: row.type, preferredId: row.preferred_id ?? null }]));
}

// One library image's place in the catalog, for the media menu: `records` are
// the live records holding it as itself (not as a map made from another), each
// with the surface maps made from it there (#25639), `[{ ingredientId, name,
// type, kind, maps: [{ mediaKey, type, source, check }] }]`; `mapOf` are the
// records where it is itself a map, `[{ ingredientId, name, type, mapType,
// sourceKey }]`. Newest first; merged records answer as their canonical record.
export async function listRecordsHoldingImage(mediaKey) {
  const identity = canonicalIngredientMapping('m.ingredient_id');
  const { rows } = await query(
    `SELECT i.id, i.name, i.type, m.kind, m.role, m.media_key, m.library
       FROM catalog_ingredient_media m
       ${identity.joins}
       JOIN catalog_ingredients i ON i.id = ${identity.id} AND i.deleted = false
      WHERE m.deleted = false AND m.kind IN ('portrait', 'reference')
        AND (m.media_key = $1 OR (m.role LIKE 'map:%' AND m.library->'derivedFrom'->>'mediaKey' = $1))
      ORDER BY m.created_at DESC, m.media_key`,
    [mediaKey],
  );
  const isMap = (row) => typeof row.role === 'string' && row.role.startsWith('map:');
  const records = new Map();
  const mapOf = [];
  for (const row of rows) {
    if (row.media_key !== mediaKey) continue;
    if (isMap(row)) {
      const library = normalizeLibrary(row.library);
      if (library.map) mapOf.push({ ingredientId: row.id, name: row.name, type: row.type, mapType: library.map.type, sourceKey: library.derivedFrom?.mediaKey ?? null });
      continue;
    }
    const held = records.get(row.id);
    // A record holding the image twice answers with its portrait row, the one its pages lead with.
    if (!held) records.set(row.id, { ingredientId: row.id, name: row.name, type: row.type, kind: row.kind, maps: [] });
    else if (row.kind === 'portrait') held.kind = 'portrait';
  }
  for (const row of rows) {
    const record = records.get(row.id);
    if (!record || row.media_key === mediaKey || !isMap(row)) continue;
    const library = normalizeLibrary(row.library);
    if (!library.map) continue;
    record.maps.push({ mediaKey: row.media_key, type: library.map.type, source: library.map.source ?? null, check: library.map.check ?? null,
      registration: surfaceMapRegistrationStatus({ library }), overridden: hasSurfaceMapOverride({ library }), usable: isGeometryMapCandidate({ library }) });
  }
  return { records: [...records.values()], mapOf };
}
