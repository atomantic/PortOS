/** Validate a Music Video bundle and every referenced identity before publication. */
import { isDeepStrictEqual } from 'node:util';
import { z } from '../../lib/schema/index.js';
import { ServerError } from '../../lib/errorHandler.js';
import { validateRequest } from '../../lib/validateRequest.js';
import { filmBundleCatalogSchema } from '../../lib/projectBundles/filmBundleCatalogValidation.js';
import { isValidVideoHistoryId } from '../../lib/video/videoHistoryReadValidation.js';
import { sanitizeCollection } from '../mediaCollections/collectionStore.js';
import { musicVideoCollectionId } from '../mediaCollections/ownerAdapters.js';
import { isFilmBundleAssetName } from '../writersRoom/filmBundleArchive.js';
import { filmBundleMediaAreas } from '../writersRoom/filmBundleReferences.js';
import { collectMusicVideoReferences, remapMusicVideoReferences } from './bundleReferences.js';
import { documentBundleSchema, validateDocuments } from './bundles/documents.js';
import { DEV_FILE_PATH, validateCarried } from './bundleCarried.js';
import { isShotCodePath } from '../../lib/musicVideo/musicVideoShotCode.js';

const asset = z.strictObject({ area: z.enum(['images', 'imageRefs', 'videos', 'videoThumbnails', 'music', 'audio', 'models']), filename: z.string(),
  size: z.number().int().min(0).max(50 * 1024 ** 3), sha256: z.string().regex(/^[a-f0-9]{64}$/), provenance: z.unknown().optional() });
const soundTrack = z.strictObject({ trackId: z.string().min(1).max(128), title: z.string().max(200), filename: z.string() });
const devFile = z.strictObject({ path: z.string().regex(DEV_FILE_PATH), size: z.number().int().min(0).max(50 * 1024 ** 3), sha256: z.string().regex(/^[a-f0-9]{64}$/) });
const codeFile = z.strictObject({ path: z.string().refine(isShotCodePath), size: z.number().int().min(0).max(50 * 1024 ** 3), sha256: z.string().regex(/^[a-f0-9]{64}$/), executable: z.literal(true).optional() });
// Version 3 adds `omitted` and the carried files, version 4 the code behind the shots. The exporter writes the lowest version that holds the project, so older installs can import those.
const schema = z.strictObject({ format: z.literal('portos.music-video.bundle'), version: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]), documents: z.array(documentBundleSchema).max(256).optional(), project: z.unknown(), collection: z.unknown().nullable(),
  omitted: z.array(z.string().min(1).max(120)).max(32).optional(), soundTracks: z.array(soundTrack).max(64).optional(), devFiles: z.array(devFile).max(4095).optional(), codeFiles: z.array(codeFile).max(4095).optional(),
  catalog: z.unknown(), history: z.array(z.unknown()).max(1000), audio: z.unknown().nullable(), assets: z.array(asset).max(4095) });
const bad = message => new ServerError(message, { status: 400, code: 'MUSIC_VIDEO_BUNDLE_INVALID' });
const keyOf = (area, filename) => `${area}\u0000${filename}`;
const record = value => value && typeof value === 'object' && !Array.isArray(value);

/** `structureOnly` is the export check: document versions are not snapshotted, so they are not validated. */
export function validateMusicVideoBundle(raw, { structureOnly = false } = {}) {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw bad('Invalid Music Video bundle manifest');
  const manifest = parsed.data, { project, collection, catalog, history, audio } = manifest;
  const pending = [{ value: manifest, depth: 0 }];
  let nodes = 0;
  while (pending.length) {
    const { value, depth } = pending.pop();
    if (++nodes > 100000 || depth > 64) throw bad('Music Video manifest exceeds nesting limits');
    if (!value || typeof value !== 'object') continue;
    for (const key of Object.keys(value)) {
      if (['__proto__', 'constructor', 'prototype'].includes(key)) throw bad('Unsafe Music Video manifest key');
      pending.push({ value: value[key], depth: depth + 1 });
      if (nodes + pending.length > 100000) throw bad('Music Video manifest exceeds nesting limits');
    }
  }
  if (collection) {
    const sanitized = sanitizeCollection(collection);
    if (!sanitized || !isDeepStrictEqual(sanitized, collection) || collection.deleted || collection.id !== musicVideoCollectionId(project?.id)) throw bad('Invalid Music Video collection');
  }
  const hasDocument = project?.composition?.mode === 'document' || project?.composition?.document || project?.composition?.documentDraft;
  const needsDocuments = manifest.version === 2 || (manifest.version >= 3 && !!hasDocument);
  if (!structureOnly) {
    if ((!needsDocuments && (hasDocument || manifest.documents !== undefined)) || (needsDocuments && !Array.isArray(manifest.documents))) throw bad('Music Video document bundle version is invalid');
    if (needsDocuments) validateDocuments(project, manifest.documents);
  }
  const refs = collectMusicVideoReferences(project, collection, history);
  const assets = new Map();
  for (const item of manifest.assets) {
    const key = keyOf(item.area, item.filename);
    if (!isFilmBundleAssetName(item.area, item.filename) || assets.has(key)) throw bad('Unsafe or duplicate Music Video media reference');
    assets.set(key, item);
  }
  const used = new Set();
  const need = (area, filename) => { const key = keyOf(area, filename), found = assets.get(key); if (!found) throw bad('A Music Video media file is missing'); used.add(key); return found; };
  if (audio) {
    if (!record(audio) || typeof audio.filename !== 'string' || (project.trackId && audio.track?.id !== project.trackId)
      || (project.trackId && audio.track?.audioFilename !== audio.filename)
      || (!project.trackId && (audio.track !== null || audio.filename !== project.uploadedAudioFilename))) throw bad('Invalid Music Video source audio');
    need('music', audio.filename);
  } else if (project.trackId || project.uploadedAudioFilename) throw bad('Music Video source audio is missing');
  if (project.bundleImport !== undefined) {
    if (!record(project.bundleImport) || !Array.isArray(project.bundleImport.media) || project.bundleImport.media.length > 4095) throw bad('Invalid retained Music Video media');
    for (const retained of project.bundleImport.media) {
      if (!record(retained)) throw bad('Invalid retained Music Video media');
      const found = need(retained.area, retained.localFilename);
      if (found.sha256 !== retained.sha256 || found.size !== retained.size) throw bad('Retained Music Video media changed');
    }
  }
  const historyById = new Map();
  for (const row of history) {
    if (!record(row) || !isValidVideoHistoryId(row.id) || historyById.has(row.id) || !refs.videos.has(row.id)
      || !isFilmBundleAssetName('videos', row.filename) || (row.thumbnail && !isFilmBundleAssetName('videoThumbnails', row.thumbnail))
      || (row.createdAt != null && (typeof row.createdAt !== 'string' || row.createdAt.length > 100))) throw bad('Invalid Music Video history');
    historyById.set(row.id, row);
    need('videos', row.filename);
    if (row.thumbnail) need('videoThumbnails', row.thumbnail);
    if (row.musicVideo?.sourceImageId) refs.images.add(row.musicVideo.sourceImageId);
  }
  if (historyById.size !== refs.videos.size) throw bad('A Music Video history record is missing');
  for (const image of refs.images) need('images', image);
  if (!record(catalog) || catalog.version !== 1 || catalog.ref?.kind !== 'music-video' || catalog.ref?.id !== project.id
    || !Array.isArray(catalog.ingredients) || catalog.ingredients.length > 500) throw bad('Invalid Music Video Catalog slice');
  const grouped = new Map();
  for (const entry of catalog.ingredients) {
    if (!record(entry) || !Array.isArray(entry.media) || !Array.isArray(entry.tags) || typeof entry.roleForExportedRef !== 'string') throw bad('Invalid Music Video Catalog item');
    const base = { id: entry.id, type: entry.type, name: entry.name, payload: entry.payload, tags: entry.tags }, previous = grouped.get(entry.id);
    if (previous && !isDeepStrictEqual(previous.base, base)) throw bad('Conflicting Music Video Catalog records');
    const item = previous || { base, roles: [], media: [] };
    if (!previous) grouped.set(entry.id, item);
    item.roles.push(entry.roleForExportedRef);
    for (const media of entry.media) {
      const area = filmBundleMediaAreas[media?.kind];
      if (!area || typeof media.mediaKey !== 'string') throw bad('Unsupported Music Video Catalog media');
      const found = need(area, media.mediaKey);
      if (!item.media.some(value => value.kind === media.kind && value.sha256 === found.sha256)) item.media.push({ kind: media.kind, sha256: found.sha256 });
    }
  }
  const carried = validateCarried(manifest);
  for (const ref of carried.media) need(ref.area, ref.filename);
  if (used.size !== assets.size) throw bad('Music Video bundle contains unreferenced media');
  const items = [...grouped.values()].map(({ base, roles, media }) => ({ ...base, roles: [...new Set(roles)], media }));
  validateRequest(filmBundleCatalogSchema, { workId: project.id, items });
  // The identity maps prove every field to be rewritten is present before writes.
  remapMusicVideoReferences(project, { images: new Map([...refs.images].map(id => [id, id])), videos: new Map([...refs.videos].map(id => [id, id])),
    catalog: new Map(items.map(item => [item.id, item.id])) });
  const digests = new Map(); let total = 0;
  for (const item of [...manifest.assets, ...(manifest.documents || []).flatMap(document => document.files), ...carried.devFiles, ...carried.codeFiles]) {
    const previous = digests.get(item.sha256);
    if (previous !== undefined && previous !== item.size) throw bad('Conflicting Music Video media sizes');
    if (previous === undefined) { digests.set(item.sha256, item.size); total += item.size; }
  }
  if (digests.size > 4095 || !Number.isSafeInteger(total) || total > 100 * 1024 ** 3) throw bad('Music Video assets exceed bundle limits');
  return { manifest, project, collection, catalog, history, audio, refs, assets, items, digests, carried };
}
