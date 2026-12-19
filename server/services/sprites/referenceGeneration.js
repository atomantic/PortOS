/** Sprites — plan and queue turnaround, main and directional reference renders. */

import { join } from 'path';
import { pathExists, resolveGalleryImage, rmGuarded } from '../../lib/fileUtils.js';
import { importFileToDir } from '../../lib/uploads.js';
import { ServerError } from '../../lib/errorHandler.js';
import { resolveImageCleaners } from '../../lib/image/imageCleanDefaults.js';
import { imageModeCandidates, pickUsableMode } from '../../lib/renderModeLadder.js';
import { RENDER_TARGET, recordRenderPin } from '../../lib/renderTargets.js';
import { enqueueJob } from '../mediaJobQueue/index.js';
import { IMAGE_GEN_MODE, resolveQueueImageMode } from '../imageGen/modes.js';
import { resolveRenderTargetConfig } from '../imageGen/cloudProviderConfig.js';
import { selectLocalImageModelFromSettings } from '../imageGen/prepareParams.js';
import { getSettings } from '../settings.js';
import { createCharacter, removeUnreferencedRecord } from './records.js';
import { spriteDir, resolveSpriteAssetPath } from './paths.js';
import {
  ANCHOR_DIRECTIONS, anchorIdForDirection, TURNAROUND_ID, SPRITE_REFERENCE_CANVAS_SIZE,
  buildMainReferencePrompt, buildAmbientReferencePrompt, buildAnchorPrompt, buildTurnaroundPrompt,
} from './prompts.js';
import { DEFAULT_CHROMA_KEY } from './chromaKey.js';
import { WALK_TRACK, kindSupportsTrack } from './animationTracks.js';
import { getEffectiveAnimationTracks } from './animationTrackStore.js';
import {
  findAnchor, loadManifest, lockedSeedArtifact, manifestWriteTail, requireTrack,
  requireTurnaroundCandidatePath, saveManifest, seedManifest,
} from './referenceManifest.js';

// Default i2i strengths: a render that redraws a NEW figure from the frozen
// sheet (every anchor, and the main in the turnaround-first flow) mostly
// follows the prompt and borrows identity; an uploaded visual reference guides
// the turnaround it seeds more tightly. Local mflux honors the number;
// codex/grok attach the image and pick their own fidelity.
const ANCHOR_DEFAULT_STRENGTH = 0.8;
const UPLOAD_DEFAULT_STRENGTH = 0.65;

/**
 * Queue one main-reference or directional-anchor candidate render.
 * User-triggered only (route-invoked); never called at boot.
 *
 * `upload` is an optional `{ tempPath, originalname }` from the route's
 * multipart parse — a design image seeding the identity root (the turnaround
 * sheet, or a legacy record's main), never an anchor. Copied into the record's
 * reference/uploads/ so provenance survives the temp-file sweep.
 */
export function startReferenceGeneration(recordId, body, upload = null) {
  return manifestWriteTail(recordId, () => startReferenceGenerationImpl(recordId, body, upload));
}

function normalizeCorrectionPrompt(body) {
  return typeof body.correctionPrompt === 'string' ? body.correctionPrompt.trim() : '';
}

function hasSeedInput(body, upload, { allowCandidate = false, allowDesignPrompt = true } = {}) {
  return Boolean(
    (allowDesignPrompt && typeof body.designPrompt === 'string' && body.designPrompt.trim())
    || upload || body.initImageGalleryFile || body.initImageSpriteId
    || (allowCandidate && body.initImageCandidate)
  );
}

async function planTurnaroundRender({ recordId, record, manifest, body, upload, designPrompt, genKey }) {
  const turnaroundLocked = manifest.turnaround?.locked === true;
  const correctionPrompt = normalizeCorrectionPrompt(body);
  let initImagePath;
  let initImageStrength = Number.isFinite(body.initImageStrength) ? body.initImageStrength : undefined;
  let designReferencePath;
  if (turnaroundLocked) {
    throw new ServerError('Turnaround sheet is locked — unlock the turnaround before regenerating it', { status: 409, code: 'REFERENCE_LOCKED' });
  }
  // The sheet establishes the character's look, so it needs SOME input: a
  // prompt, an uploaded image, a gallery pick, another sprite's reference —
  // or, on a legacy record, the locked main this backfill expands.
  if (!hasSeedInput(body, upload, { allowCandidate: true })
      && !manifest.mainReference.locked) {
    throw new ServerError('Provide a design prompt and/or a reference image', { status: 400, code: 'DESIGN_INPUT_REQUIRED' });
  }
  const anchorId = TURNAROUND_ID;
  const prompt = buildTurnaroundPrompt({
    name: record.name,
    designPrompt: designPrompt || manifest.designPrompt,
    chromaKey: genKey,
    correctionPrompt: body.correctionPrompt,
  });
  if (body.initImageCandidate) {
    initImagePath = await requireTurnaroundCandidatePath(recordId, body.initImageCandidate);
    designReferencePath = body.initImageCandidate;
  } else {
    ({ initImagePath, designReferencePath } = await resolveSeedSource(recordId, body, upload));
  }
  // Legacy backfill: no explicit seed, but a frozen main exists — expand the
  // one view we already have into the full sheet rather than inventing a new
  // character from text.
  if (!initImagePath && manifest.mainReference.locked) {
    initImagePath = await requireLockedArtifactPath(recordId, manifest.mainReference.path, {
      message: 'Locked main reference file is missing on disk', code: 'MAIN_REFERENCE_MISSING',
    });
    designReferencePath = manifest.mainReference.path;
  }
  if (initImagePath) initImageStrength ??= UPLOAD_DEFAULT_STRENGTH;
  if (designPrompt) manifest.designPrompt = designPrompt;
  // The sheet is the first render, so this save may be persisting a manifest
  // that was only just seeded — it runs unconditionally. The later branches
  // require locked predecessors, so their manifest is already on disk and
  // only needs writing back when the design prompt actually changed.
  await saveManifest(recordId, manifest);
  return { anchorId, direction: undefined, prompt, initImagePath, initImageStrength, designReferencePath, correctionPrompt };
}

async function planMainRender({ recordId, record, manifest, body, upload, designPrompt, genKey, directional }) {
  const turnaroundLocked = manifest.turnaround?.locked === true;
  const correctionPrompt = normalizeCorrectionPrompt(body);
  let prompt;
  let initImagePath;
  let initImageStrength = Number.isFinite(body.initImageStrength) ? body.initImageStrength : undefined;
  let anchorId;
  let direction;
  let designReferencePath;
  if (manifest.mainReference.locked) {
    throw new ServerError('Main reference is locked — unlock the turnaround to rebuild its dependent reference chain', { status: 409, code: 'REFERENCE_LOCKED' });
  }
  // A place/object ambient loop has one identity root, not a turnaround or
  // directional anchors. Its main is generated directly and later becomes
  // both its idle cell and image-to-video source.
  if (!directional) {
    if (!hasSeedInput(body, upload)) {
      throw new ServerError('Provide a design prompt and/or a reference image', { status: 400, code: 'DESIGN_INPUT_REQUIRED' });
    }
    anchorId = 'main';
    direction = 'south';
    // A place/object main takes BOTH inputs (#3134): `designPrompt` replaces
    // the design outright, `correctionPrompt` keeps it and fixes one thing
    // about the last render. They compose — the user can do either or both.
    prompt = buildAmbientReferencePrompt({
      name: record.name, kind: record.kind, designPrompt, chromaKey: genKey, correctionPrompt,
    });
    ({ initImagePath, designReferencePath } = await resolveSeedSource(recordId, body, upload));
    if (initImagePath) initImageStrength ??= UPLOAD_DEFAULT_STRENGTH;
    if (designPrompt) manifest.designPrompt = designPrompt;
    await saveManifest(recordId, manifest);
  } else {
    // The main is always the sheet's front view: a manifest that reaches here
    // with no locked sheet was either seeded turnaround-first or upgraded to it
    // on read (upgradeManifestShape), and the only manifests that skip that
    // upgrade have a locked main — which threw REFERENCE_LOCKED just above.
    if (!turnaroundLocked) {
      throw new ServerError('Lock the turnaround sheet before deriving the main reference', { status: 409, code: 'TURNAROUND_NOT_LOCKED' });
    }
    anchorId = anchorIdForDirection('south');
    direction = 'south';
    // Same optional re-roll note the anchors take (#3134) — the main derives
    // from the sheet, so a bad front view can be described instead of only
    // re-rolled blind.
    prompt = buildMainReferencePrompt({
      name: record.name,
      designPrompt: designPrompt || manifest.designPrompt,
      chromaKey: genKey,
      correctionPrompt,
      fromTurnaround: true,
    });
    // The sheet IS the seed here, so a caller-supplied one has nowhere to go.
    // Reject rather than silently dropping it.
    if (hasSeedInput(body, upload, { allowDesignPrompt: false })) {
      throw new ServerError('The main reference derives from the locked turnaround sheet — seed a new design through the sheet, not the main', { status: 400, code: 'SEED_NOT_APPLICABLE' });
    }
    initImagePath = await requireLockedTurnaroundPath(recordId, manifest);
    initImageStrength ??= ANCHOR_DEFAULT_STRENGTH;
    // Nothing else in this branch mutates the manifest, so skip the write —
    // and its per-record serialization — on the common no-prompt re-roll.
    if (designPrompt) {
      manifest.designPrompt = designPrompt;
      await saveManifest(recordId, manifest);
    }
  }
  return { anchorId, direction, prompt, initImagePath, initImageStrength, designReferencePath, correctionPrompt };
}

async function planAnchorRender({ recordId, record, manifest, body, genKey }) {
  const target = body.target;
  const turnaroundLocked = manifest.turnaround?.locked === true;
  const correctionPrompt = normalizeCorrectionPrompt(body);
  let initImageStrength = Number.isFinite(body.initImageStrength) ? body.initImageStrength : undefined;
  if (!ANCHOR_DIRECTIONS.includes(target)) {
    throw new ServerError(`Unknown reference target: ${target}`, { status: 400, code: 'INVALID_TARGET' });
  }
  // The whole point of the sheet: an anchor drawn from a single front view
  // has to invent the side it is facing, which is how a hip bag ends up on
  // the character's back. Required on every record — a legacy one backfills.
  if (!turnaroundLocked) {
    throw new ServerError('Lock the turnaround sheet before deriving directional anchors', { status: 409, code: 'TURNAROUND_NOT_LOCKED' });
  }
  if (!manifest.mainReference.locked) {
    throw new ServerError('Lock the main reference before deriving directional anchors', { status: 409, code: 'MAIN_NOT_LOCKED' });
  }
  const direction = target;
  const anchorId = anchorIdForDirection(direction);
  const anchor = findAnchor(manifest, anchorId);
  if (anchor?.status === 'locked') {
    throw new ServerError(`Anchor ${anchorId} is locked — unlock the anchor before regenerating it`, { status: 409, code: 'REFERENCE_LOCKED' });
  }
  // Optional user correction re-appended on every re-roll — diverges the
  // render from the previous candidate rather than reproducing its mistakes.
  const prompt = buildAnchorPrompt({
    name: record.name, direction, chromaKey: genKey, correctionPrompt, fromTurnaround: true,
  });
  const initImagePath = await requireLockedTurnaroundPath(recordId, manifest);
  initImageStrength ??= ANCHOR_DEFAULT_STRENGTH;
  // Known limitation shared with every i2i surface (proof-as-base, refine):
  // the WINDOWS local runner (imagine_win.py) has no i2i and drops the
  // init image — anchors there degrade to text-to-image, like all other
  // pipeline i2i renders on that platform. Cloud modes are unaffected.
  return { anchorId, direction, prompt, initImagePath, initImageStrength, designReferencePath: undefined, correctionPrompt };
}

function resolveReferenceRenderRoute(settings, body, mode, spritePin, needsInputImages) {
  // External conditioning is checked after the planner supplies its inputs.
  const { cleanC2PA, denoise } = resolveImageCleaners(undefined, settings, mode);
  // The model the provider will ACTUALLY run, for candidate provenance —
  // grok picks its model internally, so its sidecars record null. body.model
  // (a per-render override) wins over the record's imageModelId pin (Phase 3),
  // which wins over the sprite-reference renderDefaults pin, which wins over
  // the provider's saved default (#3231). Each pin rides only while the
  // resolved mode is still its pinned backend (the resolver's leak guard).
  const { cloud } = resolveRenderTargetConfig(settings, RENDER_TARGET.SPRITE_REFERENCE, {
    mode,
    model: body.model,
    recordMode: spritePin.mode,
    recordModel: spritePin.modelId,
    needsInputImages,
  });
  const cloudJobParams = mode === IMAGE_GEN_MODE.CODEX
    ? { ...cloud?.jobParams, effort: body.effort || settings.imageGen?.codex?.effort }
    : cloud?.jobParams;
  // Local mode mirrors the cloud leak guard by hand: the record's model pin
  // applies only when the record pinned local (or nothing) — a gemini id
  // pinned for a cloud backend must not become an mflux modelId.
  const localPinModel = (!spritePin.mode || spritePin.mode === IMAGE_GEN_MODE.LOCAL)
    ? spritePin.modelId
    : null;
  const selectedLocalModel = mode === IMAGE_GEN_MODE.LOCAL
    ? selectLocalImageModelFromSettings(settings, body.model || undefined, undefined, localPinModel)
    : null;
  if (mode === IMAGE_GEN_MODE.LOCAL && !selectedLocalModel) {
    throw new ServerError('No local image-gen models are registered.', {
      status: 400, code: 'IMAGE_GEN_UNKNOWN_MODEL',
    });
  }
  const effectiveModel = cloud?.supportsModelOverride
    ? cloud.modelId
    : mode === IMAGE_GEN_MODE.LOCAL
      ? selectedLocalModel.id
      : null;
  return { cleanC2PA, denoise, cloud, cloudJobParams, effectiveModel };
}

const REFERENCE_PLANNERS = {
  __proto__: null,
  [TURNAROUND_ID]: planTurnaroundRender,
  main: planMainRender,
};

async function startReferenceGenerationImpl(recordId, body, upload = null) {
  const record = await requireTrack(recordId);
  const directional = kindSupportsTrack(record.kind, WALK_TRACK, getEffectiveAnimationTracks());
  const manifest = (await loadManifest(recordId)) || seedManifest(recordId, { directional });
  const target = body.target;
  if (!directional && target !== 'main') {
    throw new ServerError('Ambient references use one main identity root; they have no turnaround or directional anchors', { status: 400, code: 'INVALID_TARGET' });
  }
  // Once either identity artifact is locked — the sheet on a turnaround-first
  // record, the main on a legacy one — the manifest's key is canonical (set at
  // that lock, possibly auto-selected); a later record-level repin must not
  // fork subsequent renders onto a different background than the frozen set.
  const genKey = manifest.chromaKey || record.chromaKey || DEFAULT_CHROMA_KEY;
  const settings = await getSettings();
  // Render-target ladder (#3231): the page's explicit body.mode wins, then
  // the sprite record's persisted pin (Phase 3), then the sprite-reference
  // pin in settings.renderDefaults, then the install default — the shared
  // `imageModeCandidates` order (lib/renderModeLadder.js, #6815). The pins go
  // through pickUsableMode so each disabled rung falls to the NEXT rung
  // (matching resolveRenderTargetConfig's per-rung gating) instead of a
  // disabled record pin swallowing the target pin; resolveQueueImageMode
  // keeps the historical gate for an explicit body.mode.
  // The plan comes first so a derive from an init image never defaults to a
  // backend that takes no input image (#23018).
  const designPrompt = typeof body.designPrompt === 'string' ? body.designPrompt.trim() : '';
  const planner = REFERENCE_PLANNERS[target] ?? planAnchorRender;
  const {
    anchorId, direction, prompt, initImagePath, initImageStrength, designReferencePath, correctionPrompt,
  } = await planner({ recordId, record, manifest, body, upload, designPrompt, genKey, directional });
  const spritePin = recordRenderPin(record);
  const needsInputImages = Boolean(initImagePath);
  const mode = resolveQueueImageMode(
    body.mode || pickUsableMode(settings, imageModeCandidates(settings, RENDER_TARGET.SPRITE_REFERENCE, record, { needsInputImages })),
    settings,
    { needsInputImages },
  );
  const { cleanC2PA, denoise, cloud, cloudJobParams, effectiveModel } = resolveReferenceRenderRoute(settings, body, mode, spritePin, needsInputImages);
  const baseParams = {
    prompt,
    // Codex ImageGen otherwise selects an arbitrary native aspect ratio. The
    // review candidates must already match the square frame locked anchors use.
    width: SPRITE_REFERENCE_CANVAS_SIZE,
    height: SPRITE_REFERENCE_CANVAS_SIZE,
    ...(initImagePath ? { initImagePath, initImageStrength } : {}),
    cleanC2PA,
    denoise,
    // Destination tag the completion hook files the render by.
    spriteRef: {
      recordId, target, direction, anchorId, chromaKey: genKey, mode, model: effectiveModel,
      ...((target === TURNAROUND_ID || target === 'main') && body.designPrompt ? { designPrompt: body.designPrompt } : {}),
      ...(correctionPrompt ? { correctionPrompt } : {}),
      ...(designReferencePath ? { designReferencePath } : {}),
    },
  };
  const external = mode === IMAGE_GEN_MODE.EXTERNAL
    ? (await import('../imageGen/external.js')).externalImageJobParams(settings, baseParams)
    : null;
  const params = cloud
    ? { ...cloudJobParams, ...baseParams }
      // Thread the resolved model (request override → saved local model) —
      // the queue dispatches straight to local.generateImage, which does NOT
      // read settings and would otherwise fall back to its own default.
      : external || { mode, pythonPath: settings.imageGen?.local?.pythonPath || null, ...(effectiveModel ? { modelId: effectiveModel } : {}), ...baseParams };

  const { jobId } = await enqueueJob({ kind: 'image', params, owner: 'sprites' });
  console.log(`🧍 sprite reference render queued ${recordId}/${anchorId} mode=${mode} jobId=${jobId.slice(0, 8)}`);
  return { jobId, mode, target, anchorId };
}

/**
 * A locked artifact's record-relative path resolved to an on-disk init image.
 * Every render that descends from a locked reference routes through here so a
 * manifest claiming a lock whose file vanished fails loudly instead of silently
 * degrading to text-to-image (which would reintroduce the invented-sides bug).
 */
async function requireLockedArtifactPath(recordId, relPath, { message, code }) {
  const abs = resolveSpriteAssetPath(recordId, relPath);
  if (!await pathExists(abs)) throw new ServerError(message, { status: 500, code });
  return abs;
}

const requireLockedTurnaroundPath = (recordId, manifest) => requireLockedArtifactPath(
  recordId, manifest.turnaround.path,
  { message: 'Locked turnaround sheet file is missing on disk', code: 'TURNAROUND_MISSING' },
);

/**
 * Resolve the optional i2i seed image from exactly one source — an upload wins,
 * then a render-history gallery pick, then another sprite's locked reference.
 * Returns `{ initImagePath, designReferencePath }` (both undefined when the
 * caller supplied no seed); `designReferencePath` is the provenance marker that
 * rides the tag into the candidate sidecar.
 */
async function resolveSeedSource(recordId, body, upload) {
  if (upload) {
    // Shared temp-import (uuid-prefixed name, EXDEV-safe copy+unlink) — the
    // persisted extension derives from the accepted multipart MIME, never the
    // client filename, because this directory is served as a static asset.
    const uploadsDir = join(spriteDir(recordId), 'reference', 'uploads');
    const { filename } = await importFileToDir(
      upload.tempPath,
      `design-reference${upload.ext || '.png'}`,
      uploadsDir,
      { extensions: ['.png', '.jpg', '.jpeg', '.webp'] },
    );
    return { initImagePath: join(uploadsDir, filename), designReferencePath: `reference/uploads/${filename}` };
  }
  if (body.initImageGalleryFile) {
    const resolved = resolveGalleryImage(body.initImageGalleryFile);
    if (!resolved) {
      throw new ServerError('Reference image not found in the render-history gallery', { status: 400, code: 'INIT_IMAGE_NOT_FOUND' });
    }
    return { initImagePath: resolved, designReferencePath: `gallery:${body.initImageGalleryFile}` };
  }
  if (body.initImageSpriteId) {
    const source = await resolveSourceReference(body.initImageSpriteId);
    return {
      initImagePath: source.absPath,
      designReferencePath: `sprite:${body.initImageSpriteId}/${source.relPath}`,
    };
  }
  return {};
}

/**
 * Resolve a source sprite's best locked reference to an on-disk init image —
 * its turnaround sheet when it has one (all sides, so a fork inherits accessory
 * placement), else its locked main. Throws (400/500) rather than silently
 * degrading to text-to-image so the caller learns the fork/derive source is
 * unusable up front.
 */
async function resolveSourceReference(sourceId) {
  // loadManifest, not getReferenceSet — we only need the locked artifacts, and
  // the latter also enumerates + reads every candidate sidecar (wasted here).
  const best = lockedSeedArtifact(await loadManifest(sourceId));
  if (!best) {
    throw new ServerError('The source sprite has no locked reference to seed from', { status: 400, code: 'SOURCE_REFERENCE_MISSING' });
  }
  const absPath = await requireLockedArtifactPath(sourceId, best.path, {
    message: 'The source sprite reference file is missing on disk', code: 'SOURCE_REFERENCE_FILE_MISSING',
  });
  return { absPath, relPath: best.path };
}

/**
 * Fork a new character from an existing sprite's locked reference: create the
 * record, then image+text→image its TURNAROUND from the source reference via
 * the shared generate path (`initImageSpriteId`) — the fork enters the same
 * turnaround-first workflow every new character does. Validates the source
 * BEFORE creating the record so a bad fork never leaves an orphan character
 * behind. User-triggered only.
 */
export async function forkSprite(sourceId, body) {
  await resolveSourceReference(sourceId); // fail fast before creating a record
  // The fork's chosen backend/model seeds the NEW record's render pin
  // (#3231 Phase 3) in the create itself, so re-rolls keep rendering where
  // the fork was made.
  const record = await createCharacter({
    name: body.name, id: body.id, kind: 'character',
    imageMode: body.mode || null, imageModelId: body.model || null,
  });
  let gen;
  try {
    gen = await startReferenceGeneration(record.id, {
      target: TURNAROUND_ID,
      designPrompt: body.designPrompt,
      initImageSpriteId: sourceId,
      ...(body.mode ? { mode: body.mode } : {}),
      ...(body.model ? { model: body.model } : {}),
      ...(body.effort ? { effort: body.effort } : {}),
      ...(Number.isFinite(body.initImageStrength) ? { initImageStrength: body.initImageStrength } : {}),
    });
  } catch (err) {
    // Roll back the freshly created record and any seeded directory so a
    // failed queue call leaves no orphan character and an immediate retry
    // with the same name/id succeeds instead of 409ing.
    try {
      await rmGuarded(spriteDir(record.id), { recursive: true, force: true });
    } catch (rollbackErr) {
      console.error(`❌ sprite fork asset rollback failed for ${record.id}: ${rollbackErr?.message || rollbackErr}`);
    }
    try {
      await removeUnreferencedRecord(record.id);
    } catch (rollbackErr) {
      console.error(`❌ sprite fork record rollback failed for ${record.id}: ${rollbackErr?.message || rollbackErr}`);
    }
    throw err;
  }
  console.log(`🧬 sprite fork ${sourceId} → ${record.id} jobId=${gen.jobId.slice(0, 8)}`);
  return { record, ...gen };
}
