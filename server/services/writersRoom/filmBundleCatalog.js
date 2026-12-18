/** Resolve a Film bundle's Catalog links by stable identity, never by name alone. */
import { isDeepStrictEqual } from 'node:util';
import { ServerError } from '../../lib/errorHandler.js';

const nameKey = item => `${item.type}\u0000${item.name.trim().toLowerCase()}`;
const content = item => ({ name: item.name, payload: item.payload, tags: [...item.tags].sort() });
const conflict = item => new ServerError(`Catalog identity conflict for ${item.name} (${item.id})`, { status: 409, code: 'FILM_BUNDLE_CATALOG_CONFLICT' });

/**
 * `resolvedById` maps packaged IDs through the Catalog's canonical resolver.
 * `nameCandidates` maps unresolved IDs to exact name/alias candidates. Run the
 * same plan under Catalog's identity locks before writing. A name alone is not
 * proof of identity. Reused records are never changed; differing metadata and
 * reference media are returned for the import report.
 */
export function planFilmBundleCatalog(incoming, { resolvedById, nameCandidates, mediaById = new Map() }) {
  const seenIds = new Set();
  const newNames = new Set();
  const plan = [];
  for (const item of incoming) {
    if (!item || typeof item.id !== 'string' || !item.id || typeof item.type !== 'string' || !item.type
      || typeof item.name !== 'string' || !item.name.trim() || !item.payload || typeof item.payload !== 'object'
      || Array.isArray(item.payload) || !Array.isArray(item.tags) || item.tags.some(tag => typeof tag !== 'string') || seenIds.has(item.id)) {
      throw new ServerError('Invalid Catalog bundle item', { status: 400, code: 'FILM_BUNDLE_CATALOG_INVALID' });
    }
    seenIds.add(item.id);
    const canonical = resolvedById.get(item.id);
    if (canonical) {
      if (canonical.deleted || canonical.type !== item.type) throw conflict(item);
      const originalImages = (item.media ?? []).filter(media => ['portrait', 'reference'].includes(media.kind));
      const currentImages = mediaById.get(canonical.id) ?? [];
      const referenceMismatch = originalImages.some(media => !/^[a-f0-9]{64}$/.test(media.sha256 ?? '')
        || !currentImages.some(current => current.sha256 === media.sha256 && current.kind === media.kind));
      plan.push({ action: 'reuse', sourceId: item.id, targetId: canonical.id, item,
        metadataMismatch: !isDeepStrictEqual(content(canonical), content(item)), referenceMismatch });
      continue;
    }
    // Neither an unrelated same-name record nor an alias is enough to establish identity.
    if ((nameCandidates.get(item.id) ?? []).length || newNames.has(nameKey(item))) throw conflict(item);
    newNames.add(nameKey(item));
    plan.push({ action: 'create', sourceId: item.id, targetId: item.id, item, metadataMismatch: false, referenceMismatch: false });
  }
  return plan;
}
