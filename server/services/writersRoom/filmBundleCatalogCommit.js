/** Atomically resolve and link a Film bundle's Catalog identities without overwriting them. */
import { isDeepStrictEqual } from 'node:util';
import { withTransaction } from '../../lib/db.js';
import { ServerError } from '../../lib/errorHandler.js';
import { validateRequest } from '../../lib/validateRequest.js';
import { filmBundleCatalogSchema } from '../../lib/projectBundles/filmBundleCatalogValidation.js';
import { createIngredientsBatch, findIngredientsByName, getIngredientsByRequestedIds } from '../catalogDB/ingredients.js';
import { linkIngredientsToRefsBatch } from '../catalogDB/refs.js';
import { attachMediaBatch } from '../catalogDB/media.js';
import { lockCatalog } from '../catalogIdentity/snapshots.js';
import { planFilmBundleCatalog } from './filmBundleCatalog.js';
import { assertValidWorkId } from './_shared.js';

const normalizeLookupName = value => String(value).trim().toLowerCase();

function indexNameCandidates(candidates) {
  const byName = new Map();
  const add = (rawKey, candidate) => {
    const key = normalizeLookupName(rawKey);
    if (!key) return;
    let list = byName.get(key);
    if (!list) {
      list = [];
      byName.set(key, list);
    }
    if (list[list.length - 1] !== candidate) list.push(candidate);
  };
  for (const candidate of candidates) {
    add(candidate.name, candidate);
    if (Array.isArray(candidate.payload?.aliases)) {
      for (const alias of candidate.payload.aliases) {
        if (alias != null && typeof alias !== 'object') add(alias, candidate);
      }
    }
  }
  return byName;
}

/** Source reference bytes stay with the Film bundle; no existing Catalog media is changed. */
export async function linkFilmBundleCatalog(workId, rawItems, { mediaById = new Map(), mediaBySource = new Map(), dryRun = false, client: transactionClient, refKind = 'work' } = {}) {
  const { items } = validateRequest(filmBundleCatalogSchema, { workId, items: rawItems });
  if (refKind === 'work') assertValidWorkId(workId);
  else if (!['production-film', 'music-video'].includes(refKind) || !/^[A-Za-z0-9_-]{1,100}$/.test(workId)
    || (refKind === 'music-video' && !workId.startsWith('mv-'))) {
    throw new ServerError('Invalid Film Catalog target', { status: 400, code: 'FILM_BUNDLE_CATALOG_INVALID' });
  }
  const apply = async client => {
    // Only lock the Catalog on the commit pass so pre-flight conflict checks run
    // before disk publishing without holding SHARE ROW EXCLUSIVE locks.
    if (!dryRun) await lockCatalog(client);
    if (!items.length) return [];

    const resolvedById = await getIngredientsByRequestedIds(items.map(item => item.id), { client });
    const nameCandidates = new Map();
    const unresolved = items.filter(item => !resolvedById.has(item.id));
    if (unresolved.length) {
      const unresolvedIds = [...new Set(unresolved.map(item => item.id))];
      const raw = await client.query('SELECT id FROM catalog_ingredients WHERE id = ANY($1::text[])', [unresolvedIds]);
      if (raw.rowCount) {
        const unavailableIds = new Set(raw.rows.map(row => row.id));
        const firstUnavailable = unresolved.find(item => unavailableIds.has(item.id));
        throw new ServerError(`Catalog identity is unavailable: ${firstUnavailable.id}`, { status: 409, code: 'FILM_BUNDLE_CATALOG_CONFLICT' });
      }
      const unresolvedByType = new Map();
      for (const item of unresolved) {
        let group = unresolvedByType.get(item.type);
        if (!group) {
          group = [];
          unresolvedByType.set(item.type, group);
        }
        group.push(item);
      }
      for (const [type, group] of unresolvedByType) {
        const candidates = await findIngredientsByName(type, group.map(item => item.name), { client });
        const byName = indexNameCandidates(candidates);
        for (const item of group) {
          nameCandidates.set(item.id, byName.get(normalizeLookupName(item.name)) ?? []);
        }
      }
    }

    const plan = planFilmBundleCatalog(items, { resolvedById, nameCandidates, mediaById });
    if (dryRun) return plan.map(({ sourceId, targetId, action, metadataMismatch, referenceMismatch }) => ({ sourceId, targetId, action, metadataMismatch, referenceMismatch }));

    const toCreate = plan.filter(entry => entry.action === 'create');
    if (toCreate.length) {
      const createdList = await createIngredientsBatch(
        toCreate.map(({ item: { id, type, name, payload, tags } }) => ({ id, type, name, payload, tags })),
        { client },
      );
      const mediaToAttach = [];
      for (const [index, entry] of toCreate.entries()) {
        const { id, name, payload, tags } = entry.item;
        const created = createdList[index];
        // The Catalog sanitizer must not silently discard a packaged field.
        if (!isDeepStrictEqual(created.payload, payload) || !isDeepStrictEqual([...created.tags].sort(), [...tags].sort())) {
          throw new ServerError(`Catalog item cannot be restored losslessly: ${name}`, { status: 409, code: 'FILM_BUNDLE_CATALOG_CONFLICT' });
        }
        const media = mediaBySource.get(id) ?? [];
        if (entry.item.media.some(item => !media.some(value => value.kind === item.kind && value.sha256 === item.sha256))) {
          throw new ServerError(`Catalog media is missing for ${name}`, { status: 409, code: 'FILM_BUNDLE_CATALOG_CONFLICT' });
        }
        for (const value of media) {
          mediaToAttach.push({
            ingredientId: id,
            mediaKey: value.mediaKey,
            kind: value.kind,
            role: value.role,
            caption: value.caption,
            metadata: value.metadata,
            library: value.library,
            preserveExistingOnConflict: true,
          });
        }
      }
      if (mediaToAttach.length) await attachMediaBatch(mediaToAttach, { client });
    }

    const refsToLink = [];
    for (const entry of plan) {
      for (const role of new Set(entry.item.roles)) {
        refsToLink.push({ ingredientId: entry.targetId, refKind, refId: workId, role });
      }
    }
    if (refsToLink.length) await linkIngredientsToRefsBatch(refsToLink, { client });

    return plan.map(({ sourceId, targetId, action, metadataMismatch, referenceMismatch }) => ({
      sourceId, targetId, action, metadataMismatch, referenceMismatch,
    }));
  };
  return transactionClient ? apply(transactionClient) : withTransaction(apply);
}
