/** Validate Film records and asset references before any import writes. */
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from '../../lib/schema/index.js';
import { ServerError } from '../../lib/errorHandler.js';
import { httpUrlSchema } from '../../lib/sharedSchemas.js';
import { validateRequest } from '../../lib/validateRequest.js';
import { WORK_KINDS, WORK_STATUSES } from '../../lib/writersRoomPresets.js';
import { filmIngredientRatingsSchema, isFilmPosterFile, writersRoomFinishingSchema, writersRoomSoundtrackSchema } from '../../lib/writersRoomValidation.js';
import { filmBundleCatalogSchema } from '../../lib/projectBundles/filmBundleCatalogValidation.js';
import { filmPrevizStoredSchema } from '../../lib/film/filmPrevizValidation.js';
import { filmCreditsImages } from '../../lib/film/filmScript.js';
import { trackFilenames } from '../../lib/film/soundtrack/takes.js';
import { DRAFT_ID_RE, WORK_ID_RE } from './_shared.js';
import { isFilmBundleAssetName, readFilmBundleArchive } from './filmBundleArchive.js';
import { FILM_PICTURE_AREAS, filmBibleMedia, filmBundleMediaAreas, filmFinishingPictures, filmTakeReferences } from './filmBundleReferences.js';
import { sanitizeCollection } from '../mediaCollections/collectionStore.js';
import { isValidVideoHistoryId } from '../../lib/video/videoHistoryReadValidation.js';

const draft = z.object({ id: z.string().regex(DRAFT_ID_RE), label: z.string().min(1).max(100),
  contentHash: z.string().regex(/^[a-f0-9]{64}$/).optional(), createdFromVersionId: z.string().regex(DRAFT_ID_RE).nullable().optional(),
  referencedIngredientIds: z.array(z.string().min(1).max(120)).max(500).optional(),
  soundtrack: z.object({ revision: z.string().max(128), tracks: writersRoomSoundtrackSchema.shape.tracks, voices: writersRoomSoundtrackSchema.shape.voices }).passthrough().optional(),
  finishing: writersRoomFinishingSchema.omit({ baseRevision: true }).extend({ revision: z.string().min(1).max(128) }).optional(),
  previz: filmPrevizStoredSchema.optional(),
}).passthrough();
const retainedMedia = z.object({ area: z.enum(['images', 'imageRefs', 'videos', 'videoThumbnails', 'music', 'audio', 'models']), filename: z.string().min(1).max(255),
  localFilename: z.string().min(1).max(255), sha256: z.string().regex(/^[a-f0-9]{64}$/), size: z.number().int().min(0) }).passthrough();
const work = z.object({ id: z.string().regex(WORK_ID_RE), title: z.string().trim().min(1).max(300),
  kind: z.enum(WORK_KINDS), status: z.enum(WORK_STATUSES), releaseUrl: httpUrlSchema.max(500).optional().catch(undefined),
  moodBoardId: z.string().min(1).max(100).optional().catch(undefined), universeId: z.string().min(1).max(100).optional().catch(undefined),
  posterFile: z.string().refine(isFilmPosterFile).optional().catch(undefined), activeDraftVersionId: z.string().regex(DRAFT_ID_RE),
  filmIngredientRatings: filmIngredientRatingsSchema.optional(),
  drafts: z.array(draft).min(1).max(200), filmBundle: z.object({ media: z.array(retainedMedia).max(4096) }).passthrough().optional(),
}).passthrough();
const projectSchema = z.strictObject({ work, drafts: z.array(z.strictObject({ id: z.string().regex(DRAFT_ID_RE), body: z.string().max(5_000_000) })).min(1).max(200),
  bibles: z.strictObject({ characters: z.array(z.unknown()).max(1000), places: z.array(z.unknown()).max(1000), objects: z.array(z.unknown()).max(1000) }),
  collection: z.unknown().optional(), videoHistory: z.array(z.unknown()).max(1000).optional() });
const catalogMedia = z.object({ kind: z.string().min(1).max(32), mediaKey: z.string().min(1).max(255) }).passthrough();
const catalogItem = z.object({ id: z.string().min(1).max(120), type: z.string().min(1).max(32), name: z.string().min(1).max(300),
  payload: z.record(z.string(), z.unknown()), tags: z.array(z.string()).max(100), roleForExportedRef: z.string().min(1).max(64),
  media: z.array(catalogMedia).max(200) }).passthrough();
const catalogSchema = z.object({ version: z.literal(1), ref: z.object({ kind: z.literal('work'), id: z.string().regex(WORK_ID_RE) }).passthrough(),
  ingredients: z.array(catalogItem).max(500) }).passthrough();
const fail = message => new ServerError(message, { status: 400, code: 'FILM_BUNDLE_INVALID' });
const assetKey = (area, filename) => `${area}\u0000${filename}`;
const hash = body => createHash('sha256').update(body).digest('hex');

function assertBoundedJson(root) {
  const pending = [{ value: root, depth: 0 }];
  let count = 0;
  while (pending.length) {
    const { value, depth } = pending.pop();
    if (++count > 100_000 || depth > 64) throw fail('Film manifest nesting exceeds its limits');
    if (!value || typeof value !== 'object') continue;
    const keys = Object.keys(value);
    if (count + pending.length + keys.length > 100_000) throw fail('Film manifest nesting exceeds its limits');
    for (const key of keys) {
      if (key === '__proto__') throw fail('Film manifest contains an unsafe key');
      pending.push({ value: value[key], depth: depth + 1 });
    }
  }
}

/** Does not publish files or records. Bibles and remaining work fields still need import-specific validation. */
export function planFilmBundleImport(zip) {
  const { manifest, bytesByHash } = readFilmBundleArchive(zip);
  return planFilmBundleManifest(manifest, bytesByHash);
}

/** The caller must first validate the envelope and verify every supplied asset. */
export function planFilmBundleManifest(manifest, bytesByHash) {
  assertBoundedJson(manifest);
  const project = validateRequest(projectSchema, manifest.project);
  if (project.work.mediaCollectionId && !project.collection) throw fail('Film collection data is missing from this bundle');
  if (project.collection) {
    const normalized = sanitizeCollection(project.collection);
    if (!normalized || !isDeepStrictEqual(normalized, project.collection) || normalized.deleted || normalized.id !== project.work.mediaCollectionId) throw fail('Unsupported or invalid Film collection');
  }
  const videoIds = new Set((project.collection?.items ?? []).filter(item => item.kind === 'video').map(item => item.ref));
  const videoHistory = project.videoHistory ?? [];
  if (videoHistory.length !== videoIds.size || (videoIds.size && manifest.version < 4)) throw fail('Film collection video history is missing');
  const seenVideos = new Set();
  for (const row of videoHistory) {
    if (!row || typeof row !== 'object' || Array.isArray(row) || !isValidVideoHistoryId(row.id) || !videoIds.has(row.id) || seenVideos.has(row.id)
      || !isFilmBundleAssetName('videos', row.filename) || (row.thumbnail != null && row.thumbnail !== '' && !isFilmBundleAssetName('videoThumbnails', row.thumbnail))) throw fail('Invalid Film collection video history');
    seenVideos.add(row.id);
  }
  const catalog = validateRequest(catalogSchema, manifest.catalog);
  if (catalog.ref.id !== project.work.id) throw fail('Catalog slice does not belong to this work');
  const draftById = new Map(project.drafts.map(value => [value.id, value.body]));
  const workDraftIds = new Set(project.work.drafts.map(value => value.id));
  if (draftById.size !== project.drafts.length || workDraftIds.size !== project.work.drafts.length
      || draftById.size !== workDraftIds.size || !workDraftIds.has(project.work.activeDraftVersionId)) throw fail('Invalid Film draft set');
  for (const value of project.work.drafts) {
    const body = draftById.get(value.id);
    if (body === undefined || !body.isWellFormed() || (value.contentHash && hash(body) !== value.contentHash)
      || (value.createdFromVersionId && !workDraftIds.has(value.createdFromVersionId))) throw fail('Invalid Film draft body or ancestry');
  }
  const metadataById = new Map(project.work.drafts.map(value => [value.id, value]));
  for (const value of project.work.drafts) {
    const seen = new Set();
    for (let id = value.id; id; id = metadataById.get(id)?.createdFromVersionId) {
      if (seen.has(id)) throw fail('Film draft ancestry is cyclic');
      seen.add(id);
    }
  }
  const assets = new Map(manifest.assets.map(value => [assetKey(value.area, value.filename), value]));
  const used = new Set();
  const need = (area, filename) => {
    const key = assetKey(area, filename);
    const asset = assets.get(key);
    if (!asset) throw fail('A referenced Film asset is missing');
    used.add(key);
    return asset;
  };
  for (const body of draftById.values()) for (const ref of filmTakeReferences(body)) need(ref.area, ref.filename);
  // Optional: earlier bundles, and cards whose picture was already gone, carry none.
  for (const body of draftById.values()) for (const { file } of filmCreditsImages(body)) if (assets.has(assetKey('images', file))) need('images', file);
  // Optional, like credits pictures: earlier bundles, and picks whose file was already gone, carry none.
  for (const value of project.work.drafts) for (const { filename } of filmFinishingPictures(value.finishing)) {
    const area = FILM_PICTURE_AREAS.find(name => assets.has(assetKey(name, filename)));
    if (area) need(area, filename);
  }
  if (project.work.posterFile) need('images', project.work.posterFile);
  for (const item of project.collection?.items ?? []) if (item.kind === 'image') need('images', item.ref);
  for (const row of videoHistory) { need('videos', row.filename); if (row.thumbnail) need('videoThumbnails', row.thumbnail); }
  filmBibleMedia(project.bibles, filename => { need('imageRefs', filename); return filename; });
  for (const value of project.work.drafts) for (const filename of (value.soundtrack?.tracks ?? []).flatMap(trackFilenames)) need('music', filename);
  for (const retained of project.work.filmBundle?.media ?? []) {
    const current = need(retained.area, retained.localFilename);
    if (current.sha256 !== retained.sha256 || current.size !== retained.size) throw fail('Retained Film media changed');
  }
  const grouped = new Map();
  for (const value of catalog.ingredients) {
    const base = { id: value.id, type: value.type, name: value.name, payload: value.payload, tags: value.tags };
    let entry = grouped.get(value.id);
    if (entry && !isDeepStrictEqual(entry.base, base)) throw fail('Conflicting packaged Catalog records');
    if (!entry) { entry = { base, roles: [], media: [] }; grouped.set(value.id, entry); }
    entry.roles.push(value.roleForExportedRef);
    for (const media of value.media) {
      const area = filmBundleMediaAreas[media.kind];
      if (!area) throw fail('Unsupported packaged Catalog media');
      const file = need(area, media.mediaKey);
      if (!entry.media.some(item => item.kind === media.kind && item.sha256 === file.sha256)) entry.media.push({ kind: media.kind, sha256: file.sha256 });
    }
  }
  if (used.size !== assets.size) throw fail('Film archive contains unreferenced media');
  const items = [...grouped.values()].map(({ base, roles, media }) => ({ ...base, roles: [...new Set(roles)], media }));
  validateRequest(filmBundleCatalogSchema, { workId: project.work.id, items });
  const catalogIds = new Set(items.map(item => item.id));
  if (project.work.drafts.some(value => value.referencedIngredientIds?.some(id => !catalogIds.has(id)))) throw fail('A draft references an absent Catalog identity');
  return { project, catalog, items, assets, bytesByHash, portability: manifest.portability ?? null };
}
