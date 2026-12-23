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
  LOCAL_SURFACE_MAP_MODE, SURFACE_MAP_INSTRUCTIONS, SURFACE_MAP_LABELS, mapRole, mapTypeOfRole,
} from '../../lib/catalog/catalogSurfaceMaps.js';
import { DEPTH_MAP_MODEL } from '../../lib/image/depthMap.js';
import { RENDER_TARGET } from '../../lib/renderTargets.js';
import { ServerError, emitErrorEvent } from '../../lib/errorHandler.js';
import { resolveImageInputPath } from '../../lib/pathSafety.js';
import { promptAddition } from '../../lib/modelInput.js';
import { getIngredient } from '../catalogDB/ingredients.js';
import { attachGeneratedMedia, listMediaForIngredient, updateMediaLibrary } from '../catalogDB/media.js';
import { assertCatalogIdentityWritable } from '../catalogDB/identityAccess.js';
import { getSettings } from '../settings.js';
import { previewImagePrompt } from '../imageGen/promptPreview.js';
import { catalogImageBackend, enqueueCatalogImage, readEditSourceDimensions, resolveImageTargetLimits } from './catalogMediaRefinement.js';
import { catalogEvents } from './catalogEvents.js';

const mapLibrary = (source, type, sourceInfo, check) => ({
  derivedFrom: { mediaKey: source.mediaKey, kind: source.kind },
  // A map is never a likeness guide or a cover; it only feeds 3D work.
  likeness: false,
  guide: false,
  map: { type, source: sourceInfo, ...(check ? { check: { ok: check.ok, reasons: check.reasons } } : {}) },
});

async function viewSource(id, { mediaKey, kind }) {
  await assertCatalogIdentityWritable(id);
  const item = await getIngredient(id);
  if (!item) throw new ServerError('Ingredient not found', { status: 404 });
  const media = await listMediaForIngredient(id);
  const source = media.find((m) => !m.deleted && m.mediaKey === mediaKey && m.kind === kind && !mapTypeOfRole(m.role));
  if (!source) throw new ServerError('Image not found on this record', { status: 404 });
  return { item, source };
}

/** Queue (or, with `preview`, compose) one candidate surface map for a view image. */
export async function generateCatalogSurfaceMap(id, { mediaKey, kind, type, mode }, { preview = false } = {}) {
  const { item, source } = await viewSource(id, { mediaKey, kind });
  if (mode === LOCAL_SURFACE_MAP_MODE) {
    if (type !== 'depth') throw new ServerError('The local model makes depth maps only', { status: 400 });
    if (preview) return { local: true, model: DEPTH_MAP_MODEL.name, prompt: null, promptAdditions: [] };
    startLocalDepth(item, source);
    return { started: true, local: true };
  }
  const dimensions = await readEditSourceDimensions(source.mediaKey);
  const target = resolveImageTargetLimits(await getSettings(), RENDER_TARGET.UNIVERSE_CHARACTER_SHEET, { mode },
    'Choose a queueable image backend that accepts an input image');
  const additions = [promptAddition(`surface-map-${type}`, SURFACE_MAP_LABELS[type], SURFACE_MAP_INSTRUCTIONS[type])];
  const body = {
    ...catalogImageBackend(target),
    prompt: additions[0].text, promptAdditions: additions,
    initImageFile: source.mediaKey, referenceImageFiles: [],
    ...dimensions,
  };
  if (preview) return previewImagePrompt(body);
  const sourceInfo = { mode: target.mode, model: target.cloud?.modelId || target.local?.id };
  return enqueueCatalogImage(body, {
    settings: target.settings, local: target.local, cloud: target.cloud,
    catalogAttach: { ingredientId: item.id, kind: 'reference', role: mapRole(type), library: mapLibrary(source, type, sourceInfo), surfaceMap: type },
  });
}

/**
 * Check a freshly filed map against its source image and record the result.
 * A failing map is rated bad, with the reasons as its feedback, but kept: the
 * person can still look at it and the modeling stage can still see it.
 */
export async function checkCatalogSurfaceMap(ingredientId, filename) {
  const media = await listMediaForIngredient(ingredientId);
  const row = media.find((m) => !m.deleted && m.mediaKey === filename && mapTypeOfRole(m.role));
  if (!row) return null;
  const type = mapTypeOfRole(row.role);
  const imagePath = resolveImageInputPath(row.library?.derivedFrom?.mediaKey);
  const mapPath = resolveImageInputPath(filename);
  if (!imagePath || !mapPath) return null;
  const { checkSurfaceMap } = await import('../imageGen/depthMap.js');
  const check = await checkSurfaceMap({ type, imagePath, mapPath });
  await updateMediaLibrary(ingredientId, filename, row.kind, {
    map: { ...row.library.map, check: { ok: check.ok, reasons: check.reasons } },
    ...(check.ok ? {} : { review: { status: 'bad', feedback: check.reasons.join(' ') } }),
  });
  return check;
}

// One local estimate per source image at a time.
const localRuns = new Map();

function startLocalDepth(item, source) {
  const key = `${item.id}:${source.mediaKey}`;
  if (localRuns.has(key)) return;
  const run = runLocalDepth(item, source)
    .then(() => catalogEvents.emit('primitive-changed', { ingredientId: item.id }))
    .catch((error) => {
      // Outside the request: report the failure to the person instead of crashing or dropping it.
      console.log(`⚠️ local depth map for ${item.id.slice(0, 12)} failed: ${error.message}`);
      emitErrorEvent(null, new ServerError(`Local depth map for ${item.name} failed: ${error.message}`, { status: 500, code: 'DEPTH_MAP_FAILED' }));
    })
    .finally(() => localRuns.delete(key));
  localRuns.set(key, run);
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
    const saved = await saveUploadedGalleryImage(null, outPath, null, { model: DEPTH_MAP_MODEL.repository, revision: DEPTH_MAP_MODEL.revision });
    const sourceInfo = { mode: LOCAL_SURFACE_MAP_MODE, model: DEPTH_MAP_MODEL.name };
    await attachGeneratedMedia(item.id, saved.filename, {
      kind: 'reference', role: mapRole('depth'), library: { ...mapLibrary(source, 'depth', sourceInfo, check),
        ...(check.ok ? {} : { review: { status: 'bad', feedback: check.reasons.join(' ') } }) },
    });
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

export const __testing = { localRuns };
