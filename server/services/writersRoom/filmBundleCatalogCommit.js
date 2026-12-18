/** Atomically resolve and link a Film bundle's Catalog identities without overwriting them. */
import { isDeepStrictEqual } from 'node:util';
import { withTransaction } from '../../lib/db.js';
import { ServerError } from '../../lib/errorHandler.js';
import { validateRequest } from '../../lib/validateRequest.js';
import { filmBundleCatalogSchema } from '../../lib/projectBundles/filmBundleCatalogValidation.js';
import { createIngredient, findIngredientsByName, getIngredient } from '../catalogDB/ingredients.js';
import { linkIngredientToRef } from '../catalogDB/refs.js';
import { attachMedia } from '../catalogDB/media.js';
import { lockCatalog } from '../catalogIdentity/snapshots.js';
import { planFilmBundleCatalog } from './filmBundleCatalog.js';
import { assertValidWorkId } from './_shared.js';

/** Source reference bytes stay with the Film bundle; no existing Catalog media is changed. */
export async function linkFilmBundleCatalog(workId, rawItems, { mediaById = new Map(), mediaBySource = new Map(), dryRun = false, client: transactionClient, refKind = 'work' } = {}) {
  const { items } = validateRequest(filmBundleCatalogSchema, { workId, items: rawItems });
  if (refKind === 'work') assertValidWorkId(workId);
  else if (!['production-film', 'music-video'].includes(refKind) || !/^[A-Za-z0-9_-]{1,100}$/.test(workId)
    || (refKind === 'music-video' && !workId.startsWith('mv-'))) {
    throw new ServerError('Invalid Film Catalog target', { status: 400, code: 'FILM_BUNDLE_CATALOG_INVALID' });
  }
  const apply = async client => {
    // Match the lock order of Catalog identity merge before resolving IDs or adding refs.
    await lockCatalog(client);
    const resolvedById = new Map();
    const nameCandidates = new Map();
    for (const item of items) {
      const canonical = await getIngredient(item.id, { client });
      if (canonical) resolvedById.set(item.id, canonical);
      else {
        const raw = await client.query('SELECT id FROM catalog_ingredients WHERE id = $1', [item.id]);
        if (raw.rowCount) throw new ServerError(`Catalog identity is unavailable: ${item.id}`, { status: 409, code: 'FILM_BUNDLE_CATALOG_CONFLICT' });
        nameCandidates.set(item.id, await findIngredientsByName(item.type, [item.name], { client }));
      }
    }
    const plan = planFilmBundleCatalog(items, { resolvedById, nameCandidates, mediaById });
    if (dryRun) return plan.map(({ sourceId, targetId, action, metadataMismatch, referenceMismatch }) => ({ sourceId, targetId, action, metadataMismatch, referenceMismatch }));
    for (const entry of plan) {
      if (entry.action === 'create') {
        const { id, type, name, payload, tags } = entry.item;
        const created = await createIngredient({ id, type, name, payload, tags }, { client });
        // The Catalog sanitizer must not silently discard a packaged field.
        if (!isDeepStrictEqual(created.payload, payload) || !isDeepStrictEqual([...created.tags].sort(), [...tags].sort())) {
          throw new ServerError(`Catalog item cannot be restored losslessly: ${name}`, { status: 409, code: 'FILM_BUNDLE_CATALOG_CONFLICT' });
        }
        const media = mediaBySource.get(id) ?? [];
        if (entry.item.media.some(item => !media.some(value => value.kind === item.kind && value.sha256 === item.sha256))) {
          throw new ServerError(`Catalog media is missing for ${name}`, { status: 409, code: 'FILM_BUNDLE_CATALOG_CONFLICT' });
        }
        for (const value of media) await attachMedia(id, value.mediaKey, value.kind, { client, role: value.role, caption: value.caption,
          metadata: value.metadata, library: value.library, preserveExistingOnConflict: true });
      }
      for (const role of new Set(entry.item.roles)) await linkIngredientToRef(entry.targetId, refKind, workId, role, { client });
    }
    return plan.map(({ sourceId, targetId, action, metadataMismatch, referenceMismatch }) => ({
      sourceId, targetId, action, metadataMismatch, referenceMismatch,
    }));
  };
  return transactionClient ? apply(transactionClient) : withTransaction(apply);
}
