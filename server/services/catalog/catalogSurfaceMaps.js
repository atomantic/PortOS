/**
 * Surface maps for a catalog record's view images (#25639).
 *
 * `generateCatalogSurfaceMap` makes one candidate depth map, normal map or
 * cutout mask from a view image. An image model draws it as an edit of the
 * image (any queueable image backend the person picks), filed by the catalog
 * attach hook, which then runs `checkCatalogSurfaceMap`. `local-depth` instead
 * estimates depth on this machine with Depth Anything V2 Small. Every candidate
 * is kept with its source and check result; the modeling stage chooses among
 * them.
 */

import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  LOCAL_SURFACE_MAP_MODE, SURFACE_MAP_INSTRUCTIONS, SURFACE_MAP_LABELS, frontViewSource, isMapRole, mapRole, mapTypeOfRole, viewImages, viewInstruction,
} from '../../lib/catalog/catalogSurfaceMaps.js';
import { universeAestheticLine } from '../../lib/universe/universeVisualStyle.js';
import { DEPTH_MAP_MODEL } from '../../lib/image/depthMap.js';
import { RENDER_TARGET } from '../../lib/renderTargets.js';
import { ServerError, emitErrorEvent } from '../../lib/errorHandler.js';
import { createFileWriteQueue } from '../../lib/fileWriteQueue.js';
import { resolveImageInputPath } from '../../lib/pathSafety.js';
import { promptAddition } from '../../lib/modelInput.js';
import { getIngredient } from '../catalogDB/ingredients.js';
import { attachGeneratedMedia, attachSurfaceMapMedia, listMediaForIngredient, updateMediaLibrary } from '../catalogDB/media.js';
import { assertCatalogIdentityWritable } from '../catalogDB/identityAccess.js';
import { getSettings } from '../settings.js';
import { previewImagePrompt } from '../imageGen/promptPreview.js';
import {
  catalogImageBackend, editSourceFields, enqueueCatalogImage, readEditSourceDimensions, resolveCatalogUniverse, resolveImageTargetLimits,
} from './catalogMediaRefinement.js';
import { catalogEvents } from './catalogEvents.js';

const mapChecks = (sourceKey, check) => ({
  check: { ok: check.ok, reasons: check.reasons },
  ...(check.registration ? { registration: { ...check.registration, sourceKey } } : {}),
});

const mapLibrary = (source, type, sourceInfo, check) => ({
  derivedFrom: { mediaKey: source.mediaKey, kind: source.kind },
  // A map is never a likeness guide or a cover; it only feeds 3D work.
  likeness: false,
  guide: false,
  map: { type, source: sourceInfo, ...(check ? mapChecks(source.mediaKey, check) : {}) },
});

// The record and its image a map is made from. Without `kind`, the record's portrait row of that image wins.
async function viewSource(id, { mediaKey, kind }) {
  await assertCatalogIdentityWritable(id);
  const item = await getIngredient(id);
  if (!item) throw new ServerError('Ingredient not found', { status: 404 });
  const media = await listMediaForIngredient(id);
  const rows = media.filter((m) => !m.deleted && m.mediaKey === mediaKey && (m.kind === 'portrait' || m.kind === 'reference') && !mapTypeOfRole(m.role));
  const source = kind ? rows.find((m) => m.kind === kind) : rows.find((m) => m.kind === 'portrait') || rows[0];
  if (!source) throw new ServerError('Image not found on this record', { status: 404 });
  return { item, source };
}

/** Queue (or, with `preview`, compose) one candidate surface map for a view image. */
export async function generateCatalogSurfaceMap(id, { mediaKey, kind, type, mode }, { preview = false, waitLocal = false, signal } = {}) {
  const { item, source } = await viewSource(id, { mediaKey, kind });
  if (mode === LOCAL_SURFACE_MAP_MODE) {
    if (type !== 'depth') throw new ServerError('The local model makes depth maps only', { status: 400 });
    if (preview) return { local: true, model: DEPTH_MAP_MODEL.name, prompt: null, promptAdditions: [] };
    signal?.throwIfAborted();
    const done = startLocalDepth(item, source);
    // The catalog may be sharing this estimate with another caller. Only stop our wait.
    if (waitLocal && signal) {
      return new Promise((resolve, reject) => {
        const stop = () => reject(signal.reason);
        signal.addEventListener('abort', stop, { once: true });
        void done.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
      });
    }
    if (waitLocal) return done;
    return { started: true, local: true };
  }
  const dimensions = await readEditSourceDimensions(source.mediaKey, { oriented: true });
  const target = await resolveImageTargetLimits(await getSettings(), RENDER_TARGET.UNIVERSE_CHARACTER_SHEET, { mode },
    'Choose a queueable image backend that accepts an input image');
  const additions = [promptAddition(`surface-map-${type}`, SURFACE_MAP_LABELS[type], SURFACE_MAP_INSTRUCTIONS[type] + ` The source canvas is ${dimensions.width} × ${dimensions.height} pixels; if a different resolution is necessary, retain its aspect ratio and normalized coordinates exactly.`)];
  const body = {
    ...catalogImageBackend(target),
    prompt: additions[0].text, promptAdditions: additions,
    ...editSourceFields(target, source.mediaKey, dimensions),
  };
  if (preview) return previewImagePrompt(body);
  const sourceInfo = { mode: target.mode, model: target.cloud?.modelId || target.local?.id };
  return enqueueCatalogImage(body, {
    settings: target.settings, local: target.local, cloud: target.cloud,
    catalogAttach: { ingredientId: item.id, kind: 'reference', role: mapRole(type), library: mapLibrary(source, type, sourceInfo), surfaceMap: type },
  });
}

// An existing image filed as a candidate map; its own generation metadata names the model when it has one.
const EXISTING_SURFACE_MAP_MODE = 'existing';

/**
 * File an image already in the library (`mapKey`, made elsewhere: another
 * model, an edit, an upload) as a candidate surface map of a record's image,
 * then run the same check a made map gets. Returns the check.
 */
export async function attachExistingSurfaceMap(id, { mediaKey, kind, type, mapKey }) {
  const { item, source } = await viewSource(id, { mediaKey, kind });
  if (mapKey === source.mediaKey) throw new ServerError('An image cannot be its own map', { status: 400, code: 'SURFACE_MAP_SELF' });
  if (!resolveImageInputPath(mapKey)) throw new ServerError('That map image is not in the media library', { status: 422 });
  const { readImageGenerationMetadata } = await import('./catalogMedia.js');
  const metadata = await readImageGenerationMetadata(mapKey).catch(() => ({}));
  const sourceInfo = { mode: EXISTING_SURFACE_MAP_MODE, ...(typeof metadata?.model === 'string' && metadata.model ? { model: metadata.model } : {}) };
  // Decided under the record's lock: an image the record already holds keeps its role and lineage.
  const result = await attachSurfaceMapMedia(item.id, mapKey, { role: mapRole(type), library: mapLibrary(source, type, sourceInfo) });
  if (result.conflict === 'held') {
    throw new ServerError('That image is already one of this record\'s images; remove it from the record first to use it as a map', { status: 409, code: 'SURFACE_MAP_HELD' });
  }
  if (result.conflict === 'linked') {
    throw new ServerError('That image is already filed as another map on this record; remove that map first to file it again', { status: 409, code: 'SURFACE_MAP_LINKED' });
  }
  const check = result.attached ? await checkCatalogSurfaceMap(item.id, mapKey) : result.media.library?.map?.check || null;
  if (result.attached) catalogEvents.emit('primitive-changed', { ingredientId: item.id });
  return { attached: result.attached, check: check ? { ok: check.ok, reasons: check.reasons } : null };
}

const VIEW_SLOT_LABELS = Object.freeze({ front: 'Front view', side: 'Side view', back: 'Back view' });
const isPlainImage = (m) => !m.deleted && (m.kind === 'portrait' || m.kind === 'reference') && !isMapRole(m.role);

/**
 * The image a view is edited from: the front view for side and back (they
 * must match it), and for the front view the cover, sheet or existing picture.
 */
function viewEditSource(media, slot) {
  if (slot !== 'front') return viewImages(media).front || null;
  return frontViewSource(media);
}

/**
 * Queue (or, with `preview`, compose) one view image for a record, edited from
 * its front view (or, for the front view, its cover image) with any image
 * backend that takes an input image (`mode`; omitted means the catalog's
 * default). The attach hook files it and gives it the slot when the slot is
 * empty; otherwise it waits as a candidate the person can choose.
 */
export async function generateCatalogView(id, { slot, mode }, { preview = false, description = null } = {}) {
  await assertCatalogIdentityWritable(id);
  const item = await getIngredient(id);
  if (!item) throw new ServerError('Ingredient not found', { status: 404 });
  const source = viewEditSource(await listMediaForIngredient(id), slot);
  if (!source && !(slot === 'front' && description)) {
    throw slot === 'front'
      ? new ServerError('Add an image of this record first', { status: 400, code: 'VIEW_SOURCE_MISSING' })
      : new ServerError('Choose or make the front view first: the side and back views are made to match it', { status: 400, code: 'VIEW_FRONT_REQUIRED' });
  }
  const dimensions = source ? await readEditSourceDimensions(source.mediaKey) : null;
  const target = await resolveImageTargetLimits(await getSettings(), RENDER_TARGET.UNIVERSE_CHARACTER_SHEET, { mode: mode || undefined },
    'Choose a queueable image backend that accepts an input image');
  const universe = await resolveCatalogUniverse(id);
  const additions = [
    slot === 'front' && description && promptAddition('catalog-appearance', 'What it looks like', description),
    promptAddition(`catalog-view-${slot}`, VIEW_SLOT_LABELS[slot], viewInstruction(item.type, slot, !source)),
    promptAddition('catalog-view-style', 'Universe visual style', universe ? universeAestheticLine(universe) : ''),
  ].filter(Boolean);
  const body = {
    ...catalogImageBackend(target),
    prompt: additions.map((a) => a.text).join('\n\n'), promptAdditions: additions,
    ...(source ? editSourceFields(target, source.mediaKey, dimensions) : {}),
  };
  if (preview) return previewImagePrompt(body);
  return enqueueCatalogImage(body, {
    settings: target.settings, local: target.local, cloud: target.cloud,
    catalogAttach: { ingredientId: item.id, kind: 'reference', viewSlot: slot,
      library: { ...(source ? { derivedFrom: { mediaKey: source.mediaKey, kind: source.kind } } : {}), guide: false } },
  });
}

/**
 * Give a freshly filed view image its slot when no image holds that slot yet.
 * The emptiness check and the write happen under the record's lock, so a slot
 * the person filled (or another render claimed) first is kept and this image
 * stays a candidate.
 */
export async function claimEmptyViewSlot(ingredientId, filename, slot) {
  const media = await listMediaForIngredient(ingredientId);
  const row = media.find((m) => !m.deleted && m.mediaKey === filename && isPlainImage(m));
  if (!row) return false;
  return Boolean(await updateMediaLibrary(ingredientId, filename, row.kind, { view: { slot } }, { onlyIntoEmptyViewSlot: true }));
}

/**
 * Check a freshly filed map against its source image and record the result.
 * A failing map is rated bad, with the reasons as its feedback, but kept: the
 * person can still look at it and the modeling stage can still see it.
 */
export async function checkCatalogSurfaceMap(ingredientId, filename, { rateFailure = true } = {}) {
  const media = await listMediaForIngredient(ingredientId);
  const row = media.find((m) => !m.deleted && m.mediaKey === filename && mapTypeOfRole(m.role));
  if (!row) return null;
  const type = mapTypeOfRole(row.role);
  const imagePath = resolveImageInputPath(row.library?.derivedFrom?.mediaKey);
  const mapPath = resolveImageInputPath(filename);
  if (!imagePath || !mapPath) return null;
  const { checkSurfaceMap } = await import('../imageGen/depthMap.js');
  const check = await checkSurfaceMap({ type, imagePath, mapPath });
  const updated = await updateMediaLibrary(ingredientId, filename, row.kind, {
    map: { ...row.library.map, ...mapChecks(row.library.derivedFrom.mediaKey, check) },
    ...(!rateFailure || check.ok || row.library?.review ? {} : { review: { status: 'bad', feedback: check.reasons.join(' ') } }),
  }, { onlyIfMapOf: { mediaKey: row.library.derivedFrom.mediaKey, kind: row.library.derivedFrom.kind, role: row.role } });
  return updated === null ? null : check;
}

/** Recheck a retained map without spending a generation or replacing a human review. */
export async function recheckCatalogSurfaceMap(ingredientId, filename) {
  await assertCatalogIdentityWritable(ingredientId);
  const check = await checkCatalogSurfaceMap(ingredientId, filename, { rateFailure: false });
  if (!check) throw new ServerError('The map or its original source is unavailable or changed during the check.', { status: 409, code: 'SURFACE_MAP_CHECK_UNAVAILABLE' });
  catalogEvents.emit('primitive-changed', { ingredientId });
  return { ok: check.ok, reasons: check.reasons, registration: check.registration };
}

// One local estimate per source image, and one estimate at a time: each runs a depth model process.
const localRuns = new Map();
const queueLocalDepth = createFileWriteQueue();

function startLocalDepth(item, source) {
  const key = `${item.id}:${source.mediaKey}`;
  if (localRuns.has(key)) return localRuns.get(key);
  const run = queueLocalDepth(() => runLocalDepth(item, source))
    .then(({ filename, check }) => {
      catalogEvents.emit('primitive-changed', { ingredientId: item.id });
      catalogEvents.emit('local-depth', {
        ingredientId: item.id,
        mediaKey: source.mediaKey,
        status: 'completed',
        filename,
        check: check ? { ok: check.ok, reasons: check.reasons } : null,
      });
      return { filename };
    })
    .catch((error) => {
      // Outside the request: report the failure to the person instead of crashing or dropping it.
      console.log(`⚠️ local depth map for ${item.id.slice(0, 12)} failed: ${error.message}`);
      emitErrorEvent(null, new ServerError(`Local depth map for ${item.name} failed: ${error.message}`, { status: 500, code: 'DEPTH_MAP_FAILED' }));
      catalogEvents.emit('local-depth', {
        ingredientId: item.id,
        mediaKey: source.mediaKey,
        status: 'failed',
        error: error.message,
      });
      return { error: error.message };
    })
    .finally(() => localRuns.delete(key));
  localRuns.set(key, run);
  return run;
}

async function runLocalDepth(item, source) {
  const imagePath = resolveImageInputPath(source.mediaKey);
  if (!imagePath) throw new Error('the image is not available on this machine');
  const { checkSurfaceMap, estimateDepthLocal } = await import('../imageGen/depthMap.js');
  const { saveUploadedGalleryImage } = await import('../imageGen/localGallery.js');
  const workDir = await mkdtemp(join(tmpdir(), 'portos-catalog-depth-'));
  try {
    const outPath = join(workDir, `${randomUUID()}.png`);
    const result = await estimateDepthLocal({ imagePath, outPath });
    if (!result.ok) throw new Error(result.reason || result.code || 'the local depth model failed');
    // The same check as an image model's map: a flat or clipped estimate is kept but marked.
    const check = await checkSurfaceMap({ type: 'depth', imagePath, mapPath: outPath });
    const saved = await saveUploadedGalleryImage(null, outPath, null, {
      model: DEPTH_MAP_MODEL.repository, revision: DEPTH_MAP_MODEL.revision, hidden: true,
    });
    const sourceInfo = { mode: LOCAL_SURFACE_MAP_MODE, model: DEPTH_MAP_MODEL.name };
    await attachGeneratedMedia(item.id, saved.filename, {
      kind: 'reference', role: mapRole('depth'), library: { ...mapLibrary(source, 'depth', sourceInfo, check),
        ...(check.ok ? {} : { review: { status: 'bad', feedback: check.reasons.join(' ') } }) },
    });
    return { filename: saved.filename, check };
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

export const __testing = { localRuns };
