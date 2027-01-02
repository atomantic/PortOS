/**
 * Surface maps for a catalog record's view images (#25639).
 *
 * `generateCatalogSurfaceMap` makes one candidate depth map, normal map or
 * cutout mask from a view image. An image model draws it as an edit of the
 * image (any queueable image backend the person picks), filed by the catalog
 * attach hook, which then runs `checkCatalogSurfaceMap`. `local-depth` instead
 * estimates depth on this machine with Depth Anything V2 Small, `local-mask`
 * cuts a mask from the image's own reliable outline, and `local-normals` derives
 * advisory normals from a usable depth map of the same image. Every candidate
 * is kept with its source and check result; the modeling stage chooses among
 * them.
 */

import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  LOCAL_DERIVED_MAPS, LOCAL_NORMALS_MODE, LOCAL_SURFACE_MAP_MODE, SURFACE_MAP_INSTRUCTIONS, SURFACE_MAP_LABELS, frontViewSource,
  hasSurfaceMapOverride, isGeometryMapCandidate, isMapRole, mapCandidates, mapRole, mapTypeOfRole, surfaceMapRegistrationStatus, viewImages, viewInstruction,
} from '../../lib/catalog/catalogSurfaceMaps.js';
import { referenceReviewStatus } from '../../lib/catalog/catalogMediaLibrary.js';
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

// A map made and checked here is filed with its verdicts: a failing one is kept but rated bad.
const checkedMapLibrary = (source, type, sourceInfo, check) => ({
  ...mapLibrary(source, type, sourceInfo, check),
  ...(check.ok ? {} : { review: { status: 'bad', feedback: check.reasons.join(' ') } }),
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
  return { item, source, media };
}

// The depth map local normals come from: the one asked for, or the best usable one. Never a rejected or mismatched map unless the person chose it.
function usableDepthMap(media, source, depthKey) {
  const candidates = mapCandidates(media, source.mediaKey, 'depth');
  const depth = depthKey ? candidates.find((m) => m.mediaKey === depthKey) : candidates.find(isGeometryMapCandidate);
  if (!depth) {
    throw new ServerError(depthKey ? 'That is not a depth map of this image' : 'Make or choose a usable depth map of this image first: local normals are derived from it',
      { status: 409, code: 'SURFACE_MAP_DEPTH_REQUIRED' });
  }
  if (!isGeometryMapCandidate(depth)) {
    throw new ServerError('That depth map failed its check, was rated bad or does not line up with the image. Use another one, or choose to use it for modeling first.', { status: 409, code: 'SURFACE_MAP_DEPTH_UNUSABLE' });
  }
  return depth;
}

// One at a time: each holds a whole frame in memory, and a repeated request finds the first one's map.
const queueDerivedMap = createFileWriteQueue();

/** Compute one map from pixels the record already has, file it checked and answer with its verdicts and whether modeling may use it. */
async function makeDerivedMap(id, { mediaKey, kind, type, mode, depthKey }) {
  const { item, source, media } = await viewSource(id, { mediaKey, kind });
  const depth = mode === LOCAL_NORMALS_MODE ? usableDepthMap(media, source, depthKey) : null;
  // The same pixels always give the same map, so an existing one is the answer.
  const existing = mapCandidates(media, source.mediaKey, type).find((m) => m.library.map?.source?.mode === mode
    && m.library.map.source.depth?.mediaKey === depth?.mediaKey && resolveImageInputPath(m.mediaKey));
  if (existing) return { local: true, existing: true, filename: existing.mediaKey, usable: isGeometryMapCandidate(existing), check: existing.library.map.check, registration: existing.library.map.registration };
  const imagePath = resolveImageInputPath(source.mediaKey);
  const depthPath = depth && resolveImageInputPath(depth.mediaKey);
  if (!imagePath || (depth && !depthPath)) throw new ServerError('The image is not available on this machine', { status: 422 });
  const [{ checkSurfaceMap }, { writeDepthNormals, writeSourceOutlineMask }, { saveUploadedGalleryImage }] = await Promise.all([
    import('../imageGen/depthMap.js'), import('../imageGen/derivedSurfaceMaps.js'), import('../imageGen/localGallery.js'),
  ]);
  const workDir = await mkdtemp(join(tmpdir(), 'portos-catalog-map-'));
  try {
    const outPath = join(workDir, `${randomUUID()}.png`);
    if (depth) await writeDepthNormals({ depthPath, outPath });
    else {
      const made = await writeSourceOutlineMask({ imagePath, outPath });
      if (!made.ok) throw new ServerError(made.reason, { status: 422, code: 'SURFACE_MAP_OUTLINE_UNRELIABLE' });
    }
    const check = await checkSurfaceMap({ type, imagePath, mapPath: outPath });
    // A mask of the source's own outline that does not pass against it was not a reliable outline.
    if (!depth && !(check.ok && check.registration.status === 'aligned')) {
      throw new ServerError(`The outline is not reliable enough for a local mask. ${[...check.reasons, ...check.registration.reasons].join(' ')}`, { status: 422, code: 'SURFACE_MAP_OUTLINE_UNRELIABLE' });
    }
    const { name } = LOCAL_DERIVED_MAPS[mode];
    const saved = await saveUploadedGalleryImage(null, outPath, null, { model: name, hidden: true });
    const sourceInfo = { mode, model: name,
      ...(depth && { depth: { mediaKey: depth.mediaKey, registration: surfaceMapRegistrationStatus(depth), ...(hasSurfaceMapOverride(depth) && { overridden: true }) } }) };
    const library = checkedMapLibrary(source, type, sourceInfo, check);
    await attachGeneratedMedia(item.id, saved.filename, { kind: 'reference', role: mapRole(type), library });
    catalogEvents.emit('primitive-changed', { ingredientId: item.id });
    return { local: true, filename: saved.filename, usable: isGeometryMapCandidate({ library }), ...mapChecks(source.mediaKey, check) };
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

/** Queue (or, with `preview`, compose) one candidate surface map for a view image. A locally derived one is made before it answers. */
export async function generateCatalogSurfaceMap(id, { mediaKey, kind, type, mode, depthKey }, { preview = false, waitLocal = false, signal } = {}) {
  const { item, source } = await viewSource(id, { mediaKey, kind });
  const derived = Object.hasOwn(LOCAL_DERIVED_MAPS, mode) ? LOCAL_DERIVED_MAPS[mode] : null;
  if (derived) {
    if (type !== derived.type) throw new ServerError(`That local option makes a ${SURFACE_MAP_LABELS[derived.type].toLowerCase()} only`, { status: 400 });
    if (preview) return { local: true, model: derived.name, prompt: null, promptAdditions: [] };
    return queueDerivedMap(() => makeDerivedMap(id, { mediaKey, kind, type, mode, depthKey }));
  }
  if (mode === LOCAL_SURFACE_MAP_MODE) {
    if (type !== 'depth') throw new ServerError('The local model makes depth maps only', { status: 400 });
    if (preview) return { local: true, model: DEPTH_MAP_MODEL.name, prompt: null, promptAdditions: [] };
    signal?.throwIfAborted();
    const { promise: done, meta } = startLocalDepth(item, source);
    // The catalog may be sharing this estimate with another caller. Only stop our wait.
    if (waitLocal && signal) {
      return new Promise((resolve, reject) => {
        const stop = () => reject(signal.reason);
        signal.addEventListener('abort', stop, { once: true });
        void done.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
      });
    }
    if (waitLocal) return done;
    return { started: true, local: true, serverEpoch: meta.serverEpoch, runId: meta.runId, revision: meta.revision, startedAt: meta.startedAt };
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
  // The override is the store's to keep or drop: this copy may be older than the person's last choice.
  const { override: _override, ...map } = row.library.map;
  const updated = await updateMediaLibrary(ingredientId, filename, row.kind, {
    map: { ...map, ...mapChecks(row.library.derivedFrom.mediaKey, check) },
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

/**
 * Record (`use: true`) or withdraw a person's choice to model from a map whose
 * outline is mismatched or uncertain. Bound to the source and verdict they saw:
 * the store drops it when either has changed. It never lifts a failed format
 * check or a bad rating.
 */
export async function setCatalogSurfaceMapOverride(ingredientId, { mapKey, use, sourceKey, status }) {
  await assertCatalogIdentityWritable(ingredientId);
  const row = (await listMediaForIngredient(ingredientId)).find((m) => !m.deleted && m.mediaKey === mapKey && mapTypeOfRole(m.role));
  if (!row?.library?.map || !row.library.derivedFrom) throw new ServerError('Map not found on this record', { status: 404 });
  const { map, derivedFrom } = row.library;
  const changed = () => new ServerError('The map, its source or its alignment verdict changed. Review it again before choosing it.', { status: 409, code: 'SURFACE_MAP_VERDICT_CHANGED' });
  if (use) {
    if (map.check?.ok === false || referenceReviewStatus(row) === 'bad') {
      throw new ServerError('This map failed its format check or is rated bad, so it stays out of modeling.', { status: 409, code: 'SURFACE_MAP_REJECTED' });
    }
    if (derivedFrom.mediaKey !== sourceKey || surfaceMapRegistrationStatus(row) !== status) throw changed();
  }
  const override = use ? { status, sourceKey, method: map.registration.method, at: new Date().toISOString() } : null;
  const updated = await updateMediaLibrary(ingredientId, mapKey, row.kind, { map: { type: map.type, override } },
    { onlyIfMapOf: { mediaKey: derivedFrom.mediaKey, kind: derivedFrom.kind, role: row.role } });
  if (!updated || (use && !hasSurfaceMapOverride(updated))) throw changed();
  catalogEvents.emit('primitive-changed', { ingredientId });
  return { override: updated.library.map.override || null };
}

// One local estimate per source image, and one estimate at a time: each runs a depth model process.
const LOCAL_DEPTH_RECENT_MAX = 20;
const LOCAL_DEPTH_RECENT_TTL_MS = 10 * 60 * 1000;
const localRuns = new Map();
const localRunMeta = new Map();
let recentLocalRuns = [];
let localDepthEpoch = randomUUID();
let localDepthRevision = 0;
const queueLocalDepth = createFileWriteQueue();

function pruneRecentLocalRuns(now = Date.now()) {
  recentLocalRuns = recentLocalRuns.filter((entry) => now - entry.endedAt < LOCAL_DEPTH_RECENT_TTL_MS);
}

function recordRecentLocalRun(entry, now = Date.now()) {
  pruneRecentLocalRuns(now);
  recentLocalRuns = [
    { ...entry, endedAt: now },
    ...recentLocalRuns.filter((prev) => !(prev.ingredientId === entry.ingredientId && prev.mediaKey === entry.mediaKey)),
  ].slice(0, LOCAL_DEPTH_RECENT_MAX);
}

/** Active and recently settled local depth runs for one catalog ingredient. */
export function listLocalDepthRuns(ingredientId, now = Date.now()) {
  pruneRecentLocalRuns(now);
  const active = [];
  for (const key of localRuns.keys()) {
    const meta = localRunMeta.get(key);
    if (meta && meta.ingredientId === ingredientId) active.push({ ...meta });
  }
  const recent = recentLocalRuns
    .filter((entry) => entry.ingredientId === ingredientId)
    .map((entry) => ({ ...entry }));
  return { serverEpoch: localDepthEpoch, revision: localDepthRevision, runs: [...active, ...recent] };
}

function startLocalDepth(item, source) {
  const key = `${item.id}:${source.mediaKey}`;
  if (localRuns.has(key)) {
    return { promise: localRuns.get(key), meta: { ...localRunMeta.get(key) } };
  }
  const serverEpoch = localDepthEpoch;
  const runId = randomUUID();
  const startedAt = Date.now();
  const startRevision = ++localDepthRevision;
  // Drop any stale terminal outcome for this image once a new attempt begins.
  recentLocalRuns = recentLocalRuns.filter((entry) => !(entry.ingredientId === item.id && entry.mediaKey === source.mediaKey));
  const meta = {
    serverEpoch,
    runId,
    revision: startRevision,
    ingredientId: item.id,
    mediaKey: source.mediaKey,
    status: 'running',
    startedAt,
  };
  localRunMeta.set(key, meta);
  const run = queueLocalDepth(() => runLocalDepth(item, source))
    .then(({ filename, check }) => {
      if (localRuns.get(key) === run) {
        localRuns.delete(key);
        localRunMeta.delete(key);
      }
      const revision = ++localDepthRevision;
      const checkSummary = check ? { ok: check.ok, reasons: check.reasons } : null;
      recordRecentLocalRun({
        serverEpoch,
        runId,
        revision,
        ingredientId: item.id,
        mediaKey: source.mediaKey,
        status: 'completed',
        startedAt,
        filename,
        check: checkSummary,
      });
      catalogEvents.emit('primitive-changed', { ingredientId: item.id });
      catalogEvents.emit('local-depth', {
        serverEpoch,
        runId,
        revision,
        ingredientId: item.id,
        mediaKey: source.mediaKey,
        status: 'completed',
        startedAt,
        filename,
        check: checkSummary,
      });
      return { filename };
    })
    .catch((error) => {
      if (localRuns.get(key) === run) {
        localRuns.delete(key);
        localRunMeta.delete(key);
      }
      const revision = ++localDepthRevision;
      recordRecentLocalRun({
        serverEpoch,
        runId,
        revision,
        ingredientId: item.id,
        mediaKey: source.mediaKey,
        status: 'failed',
        startedAt,
        error: error.message,
      });
      // Outside the request: report the failure to the person instead of crashing or dropping it.
      console.log(`⚠️ local depth map for ${item.id.slice(0, 12)} failed: ${error.message}`);
      emitErrorEvent(null, new ServerError(`Local depth map for ${item.name} failed: ${error.message}`, { status: 500, code: 'DEPTH_MAP_FAILED' }));
      catalogEvents.emit('local-depth', {
        serverEpoch,
        runId,
        revision,
        ingredientId: item.id,
        mediaKey: source.mediaKey,
        status: 'failed',
        startedAt,
        error: error.message,
      });
      return { error: error.message };
    })
    .finally(() => {
      if (localRuns.get(key) === run) {
        localRuns.delete(key);
        localRunMeta.delete(key);
      }
    });
  localRuns.set(key, run);
  catalogEvents.emit('local-depth', { ...meta });
  return { promise: run, meta: { ...meta } };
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
      kind: 'reference', role: mapRole('depth'), library: checkedMapLibrary(source, 'depth', sourceInfo, check),
    });
    return { filename: saved.filename, check };
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

export const __testing = {
  localRuns,
  localRunMeta,
  getServerEpoch: () => localDepthEpoch,
  resetLocalDepthRuns: () => {
    localRuns.clear();
    localRunMeta.clear();
    recentLocalRuns = [];
    localDepthEpoch = randomUUID();
    localDepthRevision = 0;
  },
};
