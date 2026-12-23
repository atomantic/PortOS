/**
 * Music Video sequence takes (#16128): render a director-picked run of 2-6 consecutive shots as one hosted reference-to-video take.
 *
 * Music Video sequence takes (#16128): render a director-picked run of 2-6
 * consecutive shots as ONE hosted reference-to-video take. `dryRun` returns the
 * exact prompt, references, length and price without sending anything; the
 * submit queues the same request. On completion musicVideoSequenceTakeHook.js
 * finds the cuts and files the whole clip on each shot with its own in-point.
 *
 * The preview and the submit build the request with the same code, so what the
 * board shows is what is sent.
 */
import { shotImageTreatment } from '../../lib/musicVideo/musicVideoImageTreatments.js';

import { basename } from 'path';
import { ServerError } from '../../lib/errorHandler.js';
import { buildFalVideoRequest, coerceFalVideoSeconds } from '../../lib/falVideoModels.js';
import { nearestGrokDuration } from '../../lib/grokVideoClip.js';
import {
  composeSequenceTakePrompt, defaultSequenceTakeModelId, getSequenceTakeModel, sequenceTakeModelProblem, sequenceTakeRun, sequenceTakeTooLongMessage,
  unionSequenceTakeReferences,
} from '../../lib/musicVideo/musicVideoSequenceTake.js';
import { SEQUENCE_PROMPT_EXPANSION } from '../../lib/musicVideo/musicVideoSequenceCoverage.js';
import { MUSIC_VIDEO_MAX_REFERENCE_CHOICES } from '../../lib/musicVideo/musicVideoConditioning.js';
import { assertShotActionContract } from '../../lib/musicVideo/musicVideoActionContract.js';
import { sceneRenderShot } from '../../lib/musicVideo/musicVideoShotTiming.js';
import { withMusicVideoHouseRules } from '../productionRules/houseRules.js';

const refuse = (status, code, message, context) => { throw new ServerError(message, { status, code, ...(context ? { context } : {}) }); };

/** Each shot's frame, then its clip references, as resolved files. Refuses a shot with no frame. */
async function gatherReferences(project, members, model) {
  const [{ resolveGalleryImage }, { musicVideoClipReferences }] = await Promise.all([
    import('../../lib/pathSafety.js'), import('./clipCastReferences.js'),
  ]);
  const frames = members.map((scene) => {
    const path = scene.referenceImageId ? resolveGalleryImage(scene.referenceImageId) : null;
    if (!path) refuse(409, 'PRODUCTION_FRAME_MISSING', `"${scene.label || scene.sceneId}" has no start frame yet. Render or pick one first.`, { sceneId: scene.sceneId });
    const treatment = shotImageTreatment(scene, scene.referenceImageId);
    return { key: path, sceneId: scene.sceneId, label: scene.label || '', imageId: scene.referenceImageId,
      ...(treatment ? { treatmentKey: JSON.stringify([path, treatment]) } : {}) };
  });
  const extras = [];
  for (const [i, scene] of members.entries()) {
    const refs = await musicVideoClipReferences({ projectId: project.id, sceneId: scene.sceneId }, MUSIC_VIDEO_MAX_REFERENCE_CHOICES, { project, excludePath: frames[i].key });
    extras.push(refs.map((ref) => ({ key: ref.path, label: ref.label, role: ref.role || 'character', imageId: basename(ref.path), ...(ref.comparison ? { comparison: ref.comparison } : {}) })));
  }
  return unionSequenceTakeReferences({ frames, extras, max: model.referenceImages.max });
}

/** Grok's settings for a take; refuses a disabled Grok. */
async function grokReady() {
  const { getSettings } = await import('../settings.js');
  const grok = (await getSettings()).imageGen?.grok || {};
  if (!grok.enabled) refuse(409, 'GROK_IMAGEGEN_DISABLED', 'Grok Imagegen is disabled — enable it in Media Gen Settings first');
  return { grokPath: typeof grok.grokPath === 'string' && grok.grokPath.trim() ? grok.grokPath : null };
}

/**
 * Plan (and with `dryRun: false`, queue) one sequence take.
 * Body: `{ sceneIds, modelId?, resolution?, prompt?, houseRules?, dryRun? }`. A `prompt` is
 * sent exactly as written, with no additions; `houseRules: false` leaves the house rules out.
 */
export async function sequenceTake(projectId, { sceneIds, modelId: requestedModelId, resolution: requestedResolution, prompt: override, houseRules = true, dryRun = false } = {}) {
  const [{ requireProject }, { musicVideoGenerationAllowance, musicVideoNoVideoMessage }] = await Promise.all([
    import('./requireProject.js'), import('../../lib/musicVideo/musicVideoMediumPlan.js'),
  ]);
  const project = await requireProject(projectId);
  const allowance = musicVideoGenerationAllowance(project);
  if (!allowance.video) refuse(409, 'MUSIC_VIDEO_NO_VIDEO_TOOL', musicVideoNoVideoMessage(allowance));
  const modelId = requestedModelId || defaultSequenceTakeModelId(project);
  const modelProblem = sequenceTakeModelProblem(modelId);
  if (modelProblem) refuse(400, 'SEQUENCE_TAKE_MODEL', modelProblem);
  const model = getSequenceTakeModel(modelId);
  const grok = model.backend === 'grok';
  const run = sequenceTakeRun(project, sceneIds);
  if (!run.ok) refuse(run.code === 'SEQUENCE_TAKE_SCENE_MISSING' ? 404 : 400, run.code, run.reason);
  if (run.durationSec > model.duration.max + 1e-6) {
    refuse(400, 'SEQUENCE_TAKE_TOO_LONG', sequenceTakeTooLongMessage(model, run.durationSec));
  }
  const { members } = run;
  const { references, omitted, overCap } = await gatherReferences(project, members, model);
  if (overCap) refuse(400, 'SEQUENCE_TAKE_TOO_MANY_FRAMES', `${model.label} takes at most ${model.referenceImages.max} reference images, fewer than these shots' frames.`);
  // Grok's clips come in fixed lengths: the shortest that covers the run.
  const seconds = grok ? nearestGrokDuration(run.durationSec) : coerceFalVideoSeconds(model, run.durationSec);
  const authored = composeSequenceTakePrompt({ project, members, modelId, references, seconds });
  const composed = await withMusicVideoHouseRules(authored, { kind: 'clip', projectId, off: !houseRules, scene: members.find((scene) => sceneRenderShot(scene) === 'lipsync') });
  const typed = typeof override === 'string' && override.trim() ? override : null;
  const prompt = typed ?? composed.prompt;
  const promptAdditions = typed ? [] : composed.promptAdditions;
  const resolution = requestedResolution || project?.videoSettings?.falResolution || undefined;
  const build = (referenceImageUrls) => {
    try {
      return buildFalVideoRequest({ modelId, prompt, seconds: run.durationSec, resolution, referenceImageUrls, promptExpansion: SEQUENCE_PROMPT_EXPANSION });
    } catch (err) {
      if (err?.code !== 'FAL_MODEL_INPUT') throw err;
      return refuse(400, 'VALIDATION_ERROR', err.message);
    }
  };
  // Placeholders: the preview shows the body's shape, never local file paths.
  const preview = grok ? { seconds, resolution: null, estimatedCostUsd: null, body: null } : build(references.map((_, i) => `pending:reference-${i + 1}`));
  const plan = {
    modelId,
    modelLabel: model.label,
    sceneIds: members.map((scene) => scene.sceneId),
    runSec: run.durationSec,
    ...(model.allowedSeconds ? { allowedSeconds: model.allowedSeconds } : {}),
    seconds: preview.seconds,
    resolution: preview.resolution,
    estimatedCostUsd: preview.estimatedCostUsd,
    prompt,
    composedPrompt: composed.prompt,
    promptAdditions,
    promptOverride: Boolean(typed),
    references: references.map(({ kind, sceneId, label, role, imageId }) => ({ kind, ...(sceneId ? { sceneId } : {}), label, ...(role ? { role } : {}), imageId })),
    omittedReferences: omitted,
    maxReferences: model.referenceImages.max,
    windows: composed.windows,
    body: preview.body,
  };
  if (dryRun) return { dryRun: true, ...plan };

  const [{ captureTakeDependencies }, { musicVideoAspect }, { enqueueJob }] = await Promise.all([
    import('../../lib/musicVideo/musicVideoDependencies.js'),
    import('../../lib/musicVideo/musicVideoAspect.js'), import('../mediaJobQueue/index.js'),
  ]);
  members.forEach((scene) => assertShotActionContract(scene));
  const grokSettings = grok ? await grokReady(members.length) : null;
  const referencePaths = await Promise.all(references.map(async (ref) => {
    const scene = members.find(item => item.sceneId === ref.sceneId);
    if (!scene?.imageTreatments?.length) return ref.key;
    const { resolveTreatedShotImage } = await import('./imageTreatments.js');
    return resolveTreatedShotImage(scene, ref.imageId, ref.key, musicVideoAspect(project));
  }));
  const aspect = musicVideoAspect(project);
  const dependencies = Object.fromEntries(members.map((scene) => [scene.sceneId, captureTakeDependencies(scene, basename(scene.referenceImageId))]));
  const common = {
    prompt,
    ...(aspect ? { aspectRatio: aspect } : {}),
    ...(promptAdditions.length ? { promptAdditions } : {}),
    // No sceneId: the per-scene hooks ignore this job; the sequence-take hook files it on every shot.
    musicVideo: { projectId, sequenceTake: { sceneIds: plan.sceneIds, windows: composed.windows } },
    musicVideoSequenceDependencies: dependencies,
  };
  let params;
  if (grok) {
    // Grok pins shot 1's frame as the start image and sends every other reference in order (#25028).
    params = {
      ...common,
      mode: 'grok',
      duration: seconds,
      sourceImagePath: referencePaths[0],
      castReferences: references.slice(1).map((ref, i) => ({ path: referencePaths[i + 1], label: ref.label, role: ref.kind === 'frame' ? 'frame' : ref.role || 'character' })),
      ...(grokSettings.grokPath ? { grokPath: grokSettings.grokPath } : {}),
    };
  } else {
    const built = build(referencePaths);
    params = {
      ...common,
      mode: 'fal',
      videoMode: 'text',
      modelId,
      negativePrompt: '',
      duration: built.seconds,
      ...(built.resolution ? { resolution: built.resolution } : {}),
      ...(aspect ? { frameAspect: aspect } : {}),
      referenceImagePaths: referencePaths,
      ...(Number.isFinite(built.estimatedCostUsd) ? { musicVideoCostUsd: built.estimatedCostUsd, musicVideoCostModelId: modelId } : {}),
    };
  }
  const { jobId } = await enqueueJob({ kind: 'video', owner: `music-video-sequence-take:${projectId}`, params });
  console.log(`🎞️ music-video sequence take ${projectId.slice(0, 8)} [${plan.sceneIds.join(', ')}] → one ${params.duration}s ${grok ? 'grok' : 'fal'} request ${jobId.slice(0, 8)}`);
  return { dryRun: false, jobId, ...plan };
}
