/**
 * Music Video production run (#9066) — server-side scene generation.
 *
 * The board's two scene lanes (`generateFrame` / `generateSceneVideo` in
 * client/src/hooks/useMusicVideoSceneMedia.js) rebuilt without a browser: the
 * same composed prompts (handoff.js), the same conditioning references, the
 * same `musicVideo` job tag the completion hooks file takes from, so a
 * production take is indistinguishable from a hand-generated one. The tag
 * additionally names the production run and step (`productionRunId`,
 * `productionStepKey`) so completion and failure events correlate to exactly
 * one step.
 *
 * Every dispatch names its route explicitly — the backend (and model) the
 * run's pool allowed — and is refused rather than resolved to anything else:
 * the image mode is checked against what the render-target resolver actually
 * picked, and the video body always carries an explicit `backend`, so the
 * install's pin ladder can never substitute a different provider.
 *
 * A step carrying a `revisionId` (the review's revision of a failed section)
 * passes the revision's enqueue-time guard first, exactly as the routes do.
 *
 * A STANDALONE auto-review run's revised sections (#10014) ride the same
 * lanes with a tag that names no production run: only the production-step
 * reservation is skipped, the revision guard still charges the spend limit.
 */
import { basename } from 'node:path';
import { currentPlateEvidence } from '../../../lib/musicVideo/musicVideoPlateEvidence.js';

import { withMusicVideoStyle } from '../styleReferences.js';
import { ServerError } from '../../../lib/errorHandler.js';
import { resolveGalleryImage, resolveImageInputPath } from '../../../lib/pathSafety.js';
import { RENDER_TARGET } from '../../../lib/renderTargets.js';
import { IMAGE_GEN_MODE } from '../../../lib/generationModes.js';
import { falSceneTake, falTakeRequestFields, grokCoverage, runwaySceneTake, runwayTakeRequestFields, shotRequestSpanSec } from '../../../lib/musicVideo/musicVideoShotTiming.js';
import { sourceClipNeedSec } from '../../../lib/musicVideo/musicVideoSourceTake.js';
import { authoredShotPrompt, musicVideoFrameModelInput } from '../../../lib/musicVideo/musicVideoShotPrompt.js';
import { slotTakeNote } from '../../../lib/musicVideo/musicVideoTakeNote.js';
import { sceneActiveEndImageId, sceneEndFrameRequestFields } from '../../../lib/musicVideo/musicVideoEndFrame.js';
import { shotWantsClipSound } from '../../../lib/musicVideo/musicVideoClipSound.js';
import { withMusicVideoHouseRules } from '../../productionRules/houseRules.js';
import { conditioningReferences, falRouteVideoSettings, runwayRouteVideoSettings } from './productionPool.js';
import { loadSceneCastMedia } from '../cast/castGuideMedia.js';
import { castInputsFromReferences } from '../../../lib/musicVideo/musicVideoCastLook.js';
import { captureImageFrameDependencies, musicVideoTakeChanges } from '../../../lib/musicVideo/musicVideoDependencies.js';
import { musicVideoClipConditioningReferences, musicVideoLimitReferenceFiles, musicVideoMissingFrameLinkedPicks, musicVideoReferenceCapacity } from '../../../lib/musicVideo/musicVideoConditioning.js';
import { isPerformanceScene, ltxReferenceFrames } from '../../../lib/musicVideo/musicVideoShotTiming.js';
import { renderTierVideoSettings, sceneRenderTierPlan } from '../../../lib/musicVideo/musicVideoRenderTier.js';
import { musicVideoFrameGenSize } from '../../../lib/musicVideo/musicVideoAspect.js';
import { hostedClipField } from '../../../lib/hostedVideoClipFields.js';
import { higgsfieldShotRequestFields } from '../../../lib/higgsfieldVideoModels.js';
import { googleShotRequestFields } from '../../../lib/googleVideoModels.js';
import { vivixShotRequestFields } from '../../../lib/video/vivixVideoModels.js';

const unprompted = (scene, what) => new ServerError(
  `"${scene.label || scene.sceneId}" has no ${what} prompt to generate from`,
  { status: 422, code: 'PRODUCTION_SCENE_UNPROMPTED', context: { sceneId: scene.sceneId } },
);

async function guardRevision(tag, kind) {
  if (!tag.revisionId) return;
  const { assertRevisionOpen } = await import('../revisionService.js');
  await assertRevisionOpen(tag.projectId, tag.revisionId, { sceneId: tag.sceneId, kind });
}

/** Enqueue a scene's reference frame on exactly `route`. Returns `{ jobId }`. */
async function dispatchFrame({ project, scene, route, tag, settings }) {
  const repairing = project.productionRuns?.find((run) => run.id === tag.productionRunId)?.steps?.find((step) => step.key === tag.productionStepKey)?.plateRepairBasis;
  const unmet = repairing ? (scene.takes || []).flatMap((take) => currentPlateEvidence(scene, take, project)?.checks.filter((check) => check.status === 'fail').map((check) => `${check.requirement}: ${check.note}`) || []) : [];
  // The autonomous run's stills review names what the last still got wrong (autonomousService.js).
  const fixes = typeof scene.stillFixes?.text === 'string' ? scene.stillFixes.text : '';
  const { loadMusicVideoGreybox } = await import('../greyboxReferences.js');
  const greybox = await loadMusicVideoGreybox(project, scene);
  const [{ resolveRenderTargetConfig }, { resolveImageCleaners }, { enqueueJob }] = await Promise.all([
    import('../../imageGen/cloudProviderConfig.js'),
    import('../../../lib/image/imageCleanDefaults.js'),
    import('../../mediaJobQueue/index.js'),
  ]);
  // A scene frame is conditioned on its cast media, greybox set and style references, which are
  // gathered below; the route is pinned and any substitution refused, so declare them up front.
  const resolved = resolveRenderTargetConfig(settings, RENDER_TARGET.MUSIC_VIDEO, {
    mode: route.mode, model: route.model, needsInputImages: true,
  });
  if (resolved.mode !== route.mode) {
    throw new ServerError(`The ${route.mode} image backend is not available; the run will not substitute ${resolved.mode}`, { status: 409, code: 'PRODUCTION_ROUTE_INELIGIBLE' });
  }
  if (resolved.cloud && !resolved.cloud.enabled) throw resolved.cloud.disabledError;
  let localModel = null;
  if (route.mode === 'local') {
    const [{ getImageModels }, { selectLocalImageModelFromSettings }] = await Promise.all([
      import('../../../lib/mediaModels.js'), import('../../imageGen/prepareParams.js'),
    ]);
    const models = getImageModels();
    localModel = route.model ? models.find((model) => model.id === route.model) : selectLocalImageModelFromSettings(settings, null, models);
  }
  // A Casting guide may live in any image-input root (catalog.js validates it with resolveImageInputPath).
  const castMedia = await loadSceneCastMedia(scene, { project });
  // A director's explicit pick must never silently fall out of a paid render.
  const missingPicks = musicVideoMissingFrameLinkedPicks(project, scene, castMedia);
  if (missingPicks.length) {
    throw new ServerError(`A reference picked for "${scene.label || scene.sceneId}" is unavailable. Restore it or reset the shot's references.`, { status: 409, code: 'PRODUCTION_FRAME_REFERENCE_MISSING' });
  }
  const [{ loadLinkedStoryboardPanel }, { loadMusicVideoSubjectSizes }] = await Promise.all([import('../linkedPanel.js'), import('../subjectScale.js')]);
  const [panel, sizes] = await Promise.all([loadLinkedStoryboardPanel(project, scene), loadMusicVideoSubjectSizes(project)]);
  const allReferences = conditioningReferences(project, scene, castMedia, greybox, { panel });
  // As many references, in priority order, as this route's image renderer takes.
  const capacity = musicVideoReferenceCapacity(route.mode, { modelId: resolved.cloud?.modelId || route.model, localModel });
  if (allReferences.length && !capacity) {
    throw new ServerError('The selected image renderer cannot use the shot’s reference images', { status: 409, code: 'PRODUCTION_ROUTE_INELIGIBLE' });
  }
  const available = [];
  for (const ref of allReferences) {
    const path = ref.blocking ? greybox.blockingPath : ref.greybox ? greybox.path : ref.castGuide || ref.linkedCast ? resolveImageInputPath(ref.imageId) : resolveGalleryImage(ref.imageId, { mustExist: false });
    if (!path && (ref.linkedCast || scene.frameReferenceIds?.includes(ref.id))) {
      throw new ServerError(`The picked reference ${ref.label} is missing. Restore it or reset the shot's references.`, { status: 409, code: 'PRODUCTION_FRAME_REFERENCE_MISSING' });
    }
    if (!path) continue;
    available.push({ ref, path });
  }
  const files = musicVideoLimitReferenceFiles(available.map(({ ref }) => ref.imageId), capacity, {
    panelImageId: !Array.isArray(scene.frameReferenceIds) ? scene.panelArt : null,
    protectedCount: available.filter(({ ref }) => ref.greybox).length,
  });
  const remaining = [...available];
  const selected = files.map((file) => remaining.splice(remaining.findIndex(({ ref }) => ref.imageId === file), 1)[0]);
  const sent = selected.map(({ ref }) => ref);
  const referenceImagePaths = selected.map(({ path }) => path);
  const panelReference = scene.panelArt ? sent.findIndex((ref) => ref.imageId === scene.panelArt) + 1 : 0;
  const { prompt, promptAdditions } = musicVideoFrameModelInput(project, scene, { repairs: unmet, fixes, takeNote: slotTakeNote(scene, tag.slot === 'end' ? 'end' : 'start'), greybox, panel, panelReference, references: sent, sizes });
  if (!prompt) throw unprompted(scene, 'frame');
  const { cleanC2PA, denoise } = resolveImageCleaners(undefined, settings, route.mode);
  const common = {
    prompt,
    ...(promptAdditions.length ? { promptAdditions } : {}),
    // The project's aspect, never the backend's per-prompt choice (a portrait
    // close-up pillarboxes in a 16:9 render).
    ...musicVideoFrameGenSize(project, localModel),
    cleanC2PA,
    denoise,
    ...(referenceImagePaths.length ? { referenceImagePaths, referenceImageStrengths: referenceImagePaths.map(() => 1) } : {}),
    // Stamp the references this enqueue sends. The hook must not re-read Casting when the job finishes.
    musicVideo: { ...tag, castInputs: castInputsFromReferences(scene, sent), frameDependencies: captureImageFrameDependencies(project, scene, { slot: tag.slot === 'end' ? 'end' : 'start' }) },
  };
  const localParams = route.mode === IMAGE_GEN_MODE.LOCAL
    ? { pythonPath: settings.imageGen?.local?.pythonPath || null, modelId: localModel?.id || route.model }
    : {};
  const baseParams = { ...(resolved.cloud?.jobParams || localParams), ...common };
  const styled = await withMusicVideoStyle(project, baseParams, route.mode, localModel?.id || resolved.cloud?.modelId || route.model, settings);
  const { applyContinuityText, continuityForRender, selectContinuityReferences } = await import('../../continuityAudit/renderInputs.js');
  const continuity = await continuityForRender({ kind: 'music-video', id: project.id, shotId: scene.sceneId });
  const styledReferences = styled.referenceImagePaths ?? [];
  const names = styledReferences.map(path => basename(path));
  const continuityFiles = selectContinuityReferences(continuity?.chips ?? [], capacity - names.length, names);
  const additionalPaths = continuityFiles.filter(filename => !names.includes(filename)).map(filename => resolveGalleryImage(filename));
  if (additionalPaths.some(path => !path)) {
    throw new ServerError('A continuity reference still is missing from the image gallery', { status: 409, code: 'PRODUCTION_FRAME_REFERENCE_MISSING' });
  }
  const ruled = await withMusicVideoHouseRules(styled, { kind: 'still', projectId: project.id, scene });
  let params = applyContinuityText(ruled, continuity?.chips, continuityFiles);
  if (additionalPaths.length) {
    params.referenceImagePaths = [...styledReferences, ...additionalPaths];
    params.referenceImageStrengths = [...(styled.referenceImageStrengths ?? names.map(() => 1)), ...additionalPaths.map(() => 1)];
  }
  if (route.mode === IMAGE_GEN_MODE.EXTERNAL) {
    const { externalImageJobParams } = await import('../../imageGen/external.js');
    params = externalImageJobParams(settings, params);
  }
  await guardRevision(tag, 'image');
  if (tag.productionRunId) {
    const { assertProductionSubmission } = await import('./productionService.js');
    await assertProductionSubmission(tag.projectId, tag.productionRunId, tag.productionStepKey, { sceneId: tag.sceneId, kind: 'image' });
  }
  const owner = tag.productionRunId ? `music-video-production:${tag.productionRunId}` : `music-video-auto-review:${tag.revisionId}`;
  const { jobId } = await enqueueJob({ kind: 'image', params, owner });
  return { jobId };
}

/**
 * The fal request fields for a scene clip — built from the same `falSceneTake`
 * that productionPool.stepPriceUsd charged the step, so the run pays for exactly
 * what it submits.
 */
const falClipParams = (project, scene, videoSettings) => falTakeRequestFields(falSceneTake({
  scene,
  scenes: project.scenes,
  videoSettings,
  songDurationSec: project.audioAnalysis?.durationSec ?? null,
}));

/** Lanes whose cutaway request names model, length and size, built as the shot card builds it. */
const HOSTED_SHOT_FIELDS = Object.freeze({
  higgsfield: higgsfieldShotRequestFields,
  google: googleShotRequestFields,
  vivix: vivixShotRequestFields,
});

/** The project's pins on such a lane, with a route that names its own model winning. */
const hostedRouteVideoSettings = (project, route) => ({
  ...(project?.videoSettings || {}),
  ...(route.model ? { [hostedClipField(route.mode, 'modelId')]: route.model } : {}),
});

/**
 * A run renders a tiered lane's clips at the draft tier until the director approves a shot for
 * final (#16136, #16178): the route's settings with the draft resolution laid in, and the tag's
 * `tier`. A lane without tiers (local, Grok, an untiered model) stays on the saved settings, untagged.
 */
function draftTierSettings(project, scene, route) {
  const base = route.mode === 'runway' ? runwayRouteVideoSettings(project, route)
    : HOSTED_SHOT_FIELDS[route.mode] ? hostedRouteVideoSettings(project, route)
      : falRouteVideoSettings(project, route);
  const tiered = sceneRenderTierPlan(route.mode, { scene, scenes: project.scenes, videoSettings: base }) != null;
  return tiered
    ? { videoSettings: renderTierVideoSettings(route.mode, { scene, scenes: project.scenes, videoSettings: base, tier: 'draft' }), tier: 'draft' }
    : { videoSettings: base, tier: null };
}

/** The request fields of a References clip, or null when this shot cannot use them. */
async function ltxReferenceFields({ project, scene, route }) {
  if (isPerformanceScene(scene) || scene.setReference?.greyboxShotId) return null;
  const { model } = await (await import('../../videoGen/modelSelection.js')).resolveVideoModelSelection(route.model || undefined);
  if (model?.runtime !== 'ltx25') return null;
  const castMedia = await loadSceneCastMedia(scene, { project });
  const files = musicVideoClipConditioningReferences(project, scene, castMedia, { limit: 8 }).map((ref) => ref.imageId);
  if (!files.length) {
    throw new ServerError(`"${scene.label || scene.sceneId}" has no clip reference for LTX 2.5 References`, { status: 409, code: 'PRODUCTION_CLIP_REFERENCES_MISSING', context: { sceneId: scene.sceneId } });
  }
  const coverSec = sourceClipNeedSec(scene, project?.scenes);
  const ownSpan = typeof scene?.endSec === 'number' && typeof scene?.startSec === 'number' ? scene.endSec - scene.startSec : null;
  const numFrames = ltxReferenceFrames(coverSec != null && ownSpan != null && coverSec > ownSpan + 1e-6
    ? { startSec: 0, endSec: coverSec } : scene);
  if (numFrames == null) {
    throw new ServerError(`"${scene.label || scene.sceneId}" is too long for one LTX reference clip; split the shot`, { status: 409, code: 'PRODUCTION_CLIP_TOO_LONG', context: { sceneId: scene.sceneId } });
  }
  return { files, body: { mode: 'ic-ingredients-25', numFrames, icReferenceImageFiles: files } };
}

/** Enqueue a scene's i2v clip on exactly `route` through the video submit service. Returns `{ jobId }`. */
async function dispatchClip({ project, scene, route, tag }) {
  if (!scene.referenceImageId) {
    throw new ServerError(`"${scene.label || scene.sceneId}" has no reference frame yet`, { status: 409, code: 'PRODUCTION_FRAME_MISSING' });
  }
  // The director's text; the submit service composes the rest as labeled additions (#11317).
  const prompt = authoredShotPrompt(scene);
  if (!prompt) throw unprompted(scene, 'shot');
  const spanSec = shotRequestSpanSec(scene, project.scenes);
  // The autonomous run's pilot repair names what the last clip got wrong (autonomousService.js).
  const fixes = typeof scene.clipFixes?.text === 'string' ? scene.clipFixes.text : '';
  const { videoSettings: routeSettings, tier } = draftTierSettings(project, scene, route);
  // Built for this route's lane alone: each builder refuses a shot longer than its model renders.
  const hostedFields = !isPerformanceScene(scene) && Object.hasOwn(HOSTED_SHOT_FIELDS, route.mode)
    ? { [route.mode]: HOSTED_SHOT_FIELDS[route.mode](routeSettings, spanSec) } : {};
  const byBackend = {
    ...hostedFields,
    // A supplied-audio route animates the frame from its shot's own song window.
    local: route.audio === 'supplied' ? { modelId: route.model, mode: 'a2v', _suppliedAudio: true } : { modelId: route.model, disableAudio: !shotWantsClipSound(scene) },
    grok: { grokDuration: spanSec != null ? grokCoverage(spanSec).requestSec : (project.videoSettings?.grokDuration || 10), disableAudio: !shotWantsClipSound(scene) },
    fal: falClipParams(project, scene, routeSettings),
    reactor: { disableAudio: true },
    runway: runwayTakeRequestFields(runwaySceneTake({ scene, scenes: project.scenes, videoSettings: routeSettings })),
  };
  // A route bound to LTX 2.5 References sends what the shot card's checkbox sends: the shot's clip
  // references as IC references. A performance or greybox shot, or a model that is not LTX 2.5, renders as usual.
  const ltxReferences = route.mode === 'local' && route.references === 'ltx' ? await ltxReferenceFields({ project, scene, route }) : null;
  // A local model ends on the end frame only when its runtime anchors the last
  // frame (#11258), so the plan needs the model this route actually renders on.
  const localRuntime = route.mode === 'local' && sceneActiveEndImageId(scene)
    ? (await (await import('../../videoGen/modelSelection.js')).resolveVideoModelSelection(route.model || undefined)).model?.runtime ?? null
    : null;
  // A style-break end frame (#11173), when this fal or local model takes one.
  const endFrame = tag.songAudio === true || ltxReferences ? {} : sceneEndFrameRequestFields(scene, {
    backend: route.mode, falModelId: byBackend.fal?.falModelId, runwayModelId: byBackend.runway?.runwayModelId,
    googleModelId: byBackend.google?.googleModelId, higgsfieldModelId: byBackend.higgsfield?.higgsfieldModelId, vivixModelId: byBackend.vivix?.vivixModelId, mode: byBackend[route.mode]?.mode || 'image', localRuntime,
  });
  // A production clip ending on an out-of-date frame would land unselected (#20700).
  const endTake = tag.productionRunId && endFrame.lastImageFile
    && scene.takes?.find((take) => take.kind === 'endImage' && take.assetId === endFrame.lastImageFile);
  if (endTake && musicVideoTakeChanges(project, scene, endTake).length) {
    throw new ServerError('This shot\'s end frame changed since it was made; make a new end frame, revert its prompt or turn the end frame off.',
      { status: 409, code: 'PRODUCTION_PLATE_STALE', context: { sceneId: scene.sceneId } });
  }
  const { submitVideoGenJob } = await import('../../videoGen/submitJob.js');
  // The submit service runs the revision guard itself as its last step before
  // the queue write (submitJob.js), like every board-submitted clip.
  const { jobId } = await submitVideoGenJob({
    prompt,
    backend: route.mode,
    mode: 'image',
    sourceImageFile: scene.referenceImageId,
    ...(byBackend[route.mode] || {}),
    ...(ltxReferences?.body || {}),
    ...endFrame,
    musicVideo: { ...tag, compose: true, ...(tier ? { tier } : {}), ...(ltxReferences ? { expectedClipReferenceFiles: ltxReferences.files } : {}) },
    ...(fixes ? { _clipFixes: fixes } : {}),
  }, {});
  return { jobId };
}

/**
 * Clip from storyboard's second half: animate the still the shot's storyboard
 * render just made on `backend` (the project's lane when absent). The tag names
 * that still so the review guard can admit the clip on the art approval; a
 * client cannot send that key (the video route's tag schema strips it).
 */
export function dispatchStoryboardStillClip({ project, scene, backend = null, model = null, songAudio }) {
  return dispatchClip({
    project, scene,
    route: { kind: 'video', mode: backend || project.videoSettings?.backend || undefined, model },
    tag: { projectId: project.id, sceneId: scene.sceneId, storyboardStill: scene.referenceImageId, expectedShot: 'cutaway',
      ...(typeof songAudio === 'boolean' ? { songAudio } : {}) },
  });
}

/**
 * Dispatch one production step. `tag` is the full `musicVideo` job tag
 * (`projectId`, `sceneId`, `productionRunId`, `productionStepKey`, optional
 * `revisionId`; a standalone auto-review section carries only `projectId`,
 * `sceneId` and `revisionId`). Returns `{ jobId }`; throws when the submission is refused.
 */
export async function dispatchProductionStep({ stepKind, project, scene, route, tag, settings }) {
  return stepKind === 'frame'
    ? dispatchFrame({ project, scene, route, tag, settings })
    : dispatchClip({ project, scene, route, tag, settings });
}
