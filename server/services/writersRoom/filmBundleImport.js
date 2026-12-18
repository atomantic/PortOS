/** Import a validated Film bundle without replacing existing records or running source code. */
import { randomUUID } from 'node:crypto';
import { extname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { ServerError } from '../../lib/errorHandler.js';
import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { withTransaction } from '../../lib/db.js';
import { isFileBackend } from '../../lib/pgFileFacade.js';
import { validateRequest } from '../../lib/validateRequest.js';
import { writersRoomWorkUpdateSchema } from '../../lib/writersRoomValidation.js';
import { catalogMediaAttachSchema } from '../../lib/catalog/catalogValidation.js';
import { z } from '../../lib/schema/index.js';
import { sanitizeBibleList } from '../../lib/storyBible.js';
import { planFilmBundleImport } from './filmBundleImportPlan.js';
import { publishFilmBundleAssets } from './filmBundleAssets.js';
import { linkFilmBundleCatalog } from './filmBundleCatalogCommit.js';
import { filmBundleMediaAreas, remapFilmTakeReferences } from './filmBundleReferences.js';
import { createImportedFilmWork } from './local.js';

const fail = message => new ServerError(message, { status: 422, code: 'FILM_BUNDLE_UNSUPPORTED' });
const bibleKinds = [['characters', 'character', 'wr-char-'], ['places', 'place', 'wr-place-'], ['objects', 'object', 'wr-object-']];
const sourceKey = (area, filename) => `${area}\u0000${filename}`;
const metadataSchema = z.record(z.string(), z.unknown());
const hasContent = value => Array.isArray(value) ? value.length > 0 : value && typeof value === 'object' ? Object.keys(value).length > 0 : value !== null && value !== undefined && value !== '';

function validateBibleFiles(value, key = '') {
  // Writers Room bible image/voice attachments have separate stores not yet packaged.
  if (/(?:imageRefs?|videoRefs?|audioRefs?|mediaKey|sheet(?:Id|Filename|Ref)|voiceId)$/i.test(key) && hasContent(value)) {
    throw fail('Film bible media or voice references are not yet supported');
  }
  if (Array.isArray(value)) value.forEach(item => validateBibleFiles(item));
  else if (value && typeof value === 'object') Object.entries(value).forEach(([name, item]) => validateBibleFiles(item, name));
}

function mapBibleIds(value, ids, key = '') {
  if (key === 'ingredientId' && typeof value === 'string' && value) {
    if (!ids.has(value)) throw fail('Film bible refers to an absent Catalog identity');
    return ids.get(value);
  }
  if (Array.isArray(value)) return value.map(item => mapBibleIds(item, ids));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, mapBibleIds(item, ids, name)]));
  return value;
}

function validateBibles(bibles, catalogIds) {
  for (const [key, kind, idPrefix] of bibleKinds) {
    validateBibleFiles(bibles[key]);
    const sanitized = sanitizeBibleList(bibles[key], kind, { idPrefix, preserveTimestamps: true });
    if (!isDeepStrictEqual(sanitized, bibles[key])) throw fail(`Film ${key} data cannot be restored without loss`);
    // Prove all Catalog pointers are resolvable before publishing anything.
    mapBibleIds(bibles[key], catalogIds);
  }
}

function workStyle(work) {
  const patch = Object.fromEntries(['imageStyle', 'voiceExemplars', 'voiceAntiExemplars']
    .filter(key => work[key] !== undefined).map(key => [key, work[key]]));
  return validateRequest(writersRoomWorkUpdateSchema, patch);
}

function catalogMediaPlan(catalog, assets) {
  const bySource = new Map();
  for (const item of catalog.ingredients) {
    if (!bySource.has(item.id)) bySource.set(item.id, new Map());
    const media = bySource.get(item.id);
    for (const entry of item.media) {
      const asset = assets.get(sourceKey(filmBundleMediaAreas[entry.kind], entry.mediaKey));
      if (!asset) throw fail('A Catalog media asset is missing');
      const mediaKey = `film-${asset.sha256}${extname(entry.mediaKey).toLowerCase()}`;
      const fields = validateRequest(catalogMediaAttachSchema, { mediaKey, kind: entry.kind, role: entry.role ?? null, caption: entry.caption ?? null });
      const metadata = validateRequest(metadataSchema, entry.metadata ?? {});
      const library = validateRequest(metadataSchema, entry.library ?? {});
      const value = { ...fields, sha256: asset.sha256, metadata, library };
      const key = `${entry.kind}\u0000${mediaKey}`;
      if (media.has(key) && !isDeepStrictEqual(media.get(key), value)) throw fail('Conflicting Catalog media metadata');
      media.set(key, value);
    }
  }
  for (const media of bySource.values()) {
    if ([...media.values()].filter(item => item.kind === 'portrait').length > 1) throw fail('Multiple Catalog portraits cannot be restored safely');
  }
  return new Map([...bySource].map(([id, media]) => [id, [...media.values()]]));
}

export function validateFilmBundleForRestore(plan) {
  const { project, catalog, items, assets } = plan;
  const sourceWork = project.work;
  const style = workStyle(sourceWork);
  const mediaBySource = catalogMediaPlan(catalog, assets);
  const sourceIds = new Map(items.map(item => [item.id, item.id]));
  validateBibles(project.bibles, sourceIds);
  return { style, mediaBySource };
}

/** All archive and record checks happen before the first file or Catalog write. */
export async function importFilmBundle(zip) {
  const plan = planFilmBundleImport(zip);
  const { project, catalog, items, assets, bytesByHash } = plan;
  const sourceWork = project.work;
  const { style, mediaBySource } = validateFilmBundleForRestore(plan);
  const workId = `wr-work-${randomUUID()}`;
  const draftIds = new Map(sourceWork.drafts.map(draft => [draft.id, `wr-draft-${randomUUID()}`]));
  const bodies = new Map(project.drafts.map(draft => [draft.id, draft.body]));
  const initial = await linkFilmBundleCatalog(workId, items, { dryRun: true });
  return withBackupAssetPublication(async () => {
    const published = await publishFilmBundleAssets([...assets.values()], bytesByHash);
    const commit = async client => {
      const linked = await linkFilmBundleCatalog(workId, items, { mediaBySource, client });
      const identityMap = new Map(linked.map(item => [item.sourceId, item.targetId]));
      const bibles = Object.fromEntries(bibleKinds.map(([key]) => [key, mapBibleIds(project.bibles[key], identityMap)]));
      const drafts = sourceWork.drafts.map(source => {
        const id = draftIds.get(source.id);
        const body = remapFilmTakeReferences(bodies.get(source.id), published);
        const soundtrack = source.soundtrack ? { revision: randomUUID(), tracks: source.soundtrack.tracks.map(track => ({
          ...track, filename: published.get(sourceKey('music', track.filename)).filename,
        })) } : undefined;
        return { id, label: source.label, contentFile: `drafts/${id}.md`, createdAt: new Date().toISOString(),
          createdFromVersionId: source.createdFromVersionId ? draftIds.get(source.createdFromVersionId) : null,
          ...(source.referencedIngredientIds ? { referencedIngredientIds: source.referencedIngredientIds.map(item => identityMap.get(item)) } : {}),
          ...(soundtrack ? { soundtrack } : {}), body };
      });
      const media = [...assets.values()].map(asset => ({ ...asset, localFilename: published.get(sourceKey(asset.area, asset.filename)).filename }));
      const provenance = { version: 1, sourceWork, sourceDrafts: project.drafts, sourceBibles: project.bibles, sourceCatalog: catalog, media, catalogReport: linked,
        notes: ['External project links and live-mode settings are retained as source metadata and are not activated.'] };
      const work = await createImportedFilmWork({ id: workId, title: sourceWork.title, kind: sourceWork.kind, status: sourceWork.status, style,
        drafts, activeDraftVersionId: draftIds.get(sourceWork.activeDraftVersionId), bibles, provenance, client });
      return { work, report: { catalog: linked, metadataRetained: provenance.notes, preflightChanged: !isDeepStrictEqual(initial, linked) } };
    };
    return isFileBackend() ? commit() : withTransaction(commit);
  });
}
