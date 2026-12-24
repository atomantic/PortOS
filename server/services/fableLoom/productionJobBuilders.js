/** Builds FableLoom image and video jobs for the shared media queue. */

import { randomInt } from 'node:crypto';
import { localImageInputLimits } from '../../lib/localImageInputRules.js';
import { applyImageVisualProfile } from '../imageGen/visualProfile.js';
import { ServerError } from '../../lib/errorHandler.js';
import { resolveImageInputPath } from '../../lib/fileUtils.js';
import { getImageModels, isEditOnly } from '../../lib/mediaModels.js';
import { selectLocalImageModelFromSettings } from '../imageGen/prepareParams.js';
import { imageJob, resolveQueueableImage } from '../imageGen/queueableParams.js';
import { IMAGE_GEN_MODE } from '../imageGen/modes.js';
import { maxInputImages } from '../imageGen/cloudProviderConfig.js';
import { hostedVideoConditioningModel } from '../../lib/generationModes.js';
import { localClipFps, shotClipLength } from '../../lib/video/shotClipLength.js';
import { RENDER_TARGET } from '../../lib/renderTargets.js';
import { getSettings } from '../settings.js';
import { DEFAULT_NUM_FRAMES, resolveVideoModel } from '../videoGen/local.js';
import { videoBackendJobParams } from '../videoGen/backendPin.js';
import { REACTOR_MODEL_ID, validateReactorRequest } from '../videoGen/reactor.js';
import { VIDEO_GEN_MODE } from '../videoGen/modes.js';
import { fableLoomImageCapabilities, fableLoomVideoCapabilities } from './visualConditioning.js';
import { sceneRender, sceneRenderChanged } from '../../lib/fableLoom/fableLoomClips.js';
import { LOCKED_STORYBOARD_APPROVAL_BLOCKER, needsStoryboardApproval, plannedAssetPrompt } from '../../lib/fableLoom/fableLoomProduction.js';
import { HOLD_LOOP_ADDITION } from '../../lib/fableLoom/fableLoomVisualPrompts.js';
import { findEpisode } from './records.js';
import {
  RENDER_NEEDS_INPUT_IMAGES,
  productionTag,
  loadRunLoom,
  requestedLocalVideoModelId,
  resolveImageBackend,
  resolveVideoBackend,
  conditionRequest,
} from './productionConditioning.js';

function jobProvenanceFields(run, asset, conditioned) {
  return {
    visualConditioning: conditioned?.visualConditioning || null,
    fableLoom: productionTag(run, asset),
  };
}

async function prepareImageJob(run, asset) {
  const settings = await getSettings();
  const mode = resolveImageBackend(settings, run.render);
  const requestedModel = run.render.imageModel || undefined;
  const target = await resolveQueueableImage(settings, {
    mode,
    model: run.render.imageMode === mode ? run.render.imageModel : null,
    target: RENDER_TARGET.FABLELOOM_PRODUCTION,
    needsInputImages: RENDER_NEEDS_INPUT_IMAGES,
    // Conditioning and sampler defaults belong to the same model the job validates.
    pickLocalModel: () => selectLocalImageModelFromSettings(settings, requestedModel, getImageModels()),
    localModelId: requestedModel,
    noLocalModel: { message: 'No compatible local image model is available.', status: 409, code: 'IMAGE_GEN_UNKNOWN_MODEL' },
    // A production frame is sent without cleaner flags.
    savedCleaners: false,
  }, { what: 'FableLoom frames', status: 400, code: 'IMAGE_PROVIDER_DISABLED' });
  const { cloud, localModel } = target;
  const capability = fableLoomImageCapabilities({
    mode,
    model: mode === IMAGE_GEN_MODE.LOCAL ? localModel : { id: cloud?.modelId || null },
    // A local model's declared cap can be below the default canon budget.
    inputBudget: mode === IMAGE_GEN_MODE.LOCAL
      ? Math.min(4, localImageInputLimits(localModel).maxReferences) : maxInputImages(mode, cloud?.modelId) || 4,
  });
  const conditioned = await conditionRequest(run, asset, 'image', capability);
  const shared = buildSharedImageParams(run, asset, conditioned);
  const common = mode === IMAGE_GEN_MODE.LOCAL
    ? localImageFields({ settings, localModel, shared })
    : {
      ...(mode === IMAGE_GEN_MODE.CODEX && run.render.effort ? { effort: run.render.effort } : {}),
      ...shared,
    };
  const job = await imageJob(target, applyImageVisualProfile(common, conditioned?.visualProfile));
  return {
    kind: 'image',
    provider: mode,
    modelId: job.model,
    modelRevision: (cloud ? capability.modelRevision : job.localModel?.revision) || null,
    params: job.params,
  };
}

/** What the plan added to the scene's text, then what the compiler added, as a scene button lists them. */
function additionFields(conditioned, asset) {
  const promptAdditions = [...(asset.promptAdditions || []), ...(conditioned?.promptAdditions || [])];
  return promptAdditions.length ? { promptAdditions } : {};
}

function buildSharedImageParams(run, asset, conditioned) {
  return {
    prompt: conditioned?.prompt ?? asset.prompt,
    ...additionFields(conditioned, asset),
    negativePrompt: conditioned?.negativePrompt || '',
    ...geometryFields(run.render),
    referenceImagePaths: conditioned?.referenceImagePaths || [],
    referenceImageStrengths: conditioned?.referenceImageStrengths || [],
    loraFilenames: conditioned?.loraFilenames || [],
    loraPaths: conditioned?.loraPaths || [],
    loraScales: conditioned?.loraScales || [],
    ...jobProvenanceFields(run, asset, conditioned),
  };
}

/** The local lane adds the model's sampler defaults and picks which image it edits from. */
function localImageFields({ settings, localModel, shared }) {
  const { referenceImagePaths } = shared;
  const leadReferencePath = referenceImagePaths[0] || null;
  // An edit-only model takes the lead reference as its init image, which must not be sent twice.
  const selectedIsEditOnly = isEditOnly(localModel);
  return {
    steps: settings.imageGen?.local?.steps ?? localModel?.steps,
    guidance: settings.imageGen?.local?.guidance ?? localModel?.guidance,
    quantize: settings.imageGen?.local?.quantize ?? '8',
    seed: randomInt(0, 2_147_483_647),
    ...shared,
    ...(selectedIsEditOnly && leadReferencePath ? { initImagePath: leadReferencePath } : {}),
    referenceImagePaths: selectedIsEditOnly ? referenceImagePaths.slice(1) : referenceImagePaths,
    referenceImageStrengths: shared.referenceImageStrengths.slice(selectedIsEditOnly ? 1 : 0),
  };
}

// The compiler adds this itself, but it does not run for a story without a universe.
const withHoldLoop = (asset) => ({
  ...asset,
  prompt: [asset.prompt, HOLD_LOOP_ADDITION.text].filter(Boolean).join('\n\n'),
  promptAdditions: [...(asset.promptAdditions || []), HOLD_LOOP_ADDITION],
});

function videoPromptFields(conditioned, asset) {
  return {
    prompt: conditioned?.prompt || asset.prompt,
    ...additionFields(conditioned, asset),
    negativePrompt: conditioned?.negativePrompt || '',
  };
}

function geometryFields({ width, height, aspectRatio }) {
  return { width, height, aspectRatio };
}

function localVideoJob({ run, asset, settings, model, conditioned, sourceImagePath, clip }) {
  const supportedModes = Array.isArray(model.supportedModes) ? model.supportedModes : [];
  const videoMode = sourceImagePath ? 'image' : 'text';
  if (!supportedModes.includes(videoMode)) {
    throw new ServerError(`Video model "${model.id}" does not support ${videoMode}-to-video renders.`, {
      status: 409,
      code: 'VIDEO_MODEL_UNSUPPORTED_MODE',
    });
  }
  return {
    kind: 'video',
    provider: VIDEO_GEN_MODE.LOCAL,
    modelId: model.id,
    modelRevision: model.revision || null,
    params: {
      pythonPath: settings.imageGen?.local?.pythonPath || null,
      ...videoPromptFields(conditioned, asset),
      modelId: model.id,
      ...geometryFields(run.render),
      numFrames: clip?.numFrames || model.defaultFrames || DEFAULT_NUM_FRAMES,
      fps: localClipFps(model),
      steps: model.steps,
      guidanceScale: model.guidance,
      seed: randomInt(0, 2_147_483_647),
      tiling: 'auto',
      disableAudio: false,
      sourceImagePath,
      mode: videoMode,
      ...jobProvenanceFields(run, asset, conditioned),
    },
  };
}

// Hosted lanes with one fixed model; the others render on their catalog default, recorded by their worker.
const HOSTED_VIDEO_MODEL_IDS = Object.freeze({
  [VIDEO_GEN_MODE.GROK]: 'grok-imagegen',
  [VIDEO_GEN_MODE.REACTOR]: `reactor:${REACTOR_MODEL_ID}`,
});

function hostedVideoJob({ run, asset, backend, settings, conditioned, sourceImagePath, clip }) {
  const params = {
    ...videoBackendJobParams(settings, { mode: backend }, {
      ...videoPromptFields(conditioned, asset),
      ...geometryFields(run.render),
      sourceImagePath,
      ...jobProvenanceFields(run, asset, conditioned),
    }, { durationSeconds: clip?.seconds }),
    // Grok's configured aspect ratio must not replace the loom's format.
    ...geometryFields(run.render),
  };
  // The compiler owns prompt compaction; never truncate dialogue at this boundary.
  if (backend === VIDEO_GEN_MODE.REACTOR) Object.assign(params, validateReactorRequest(params));
  return {
    kind: 'video', provider: backend, modelId: HOSTED_VIDEO_MODEL_IDS[backend] || null, modelRevision: null, params,
  };
}

function localVideoModel(settings, render) {
  const modelId = requestedLocalVideoModelId(settings, render);
  const model = resolveVideoModel(modelId);
  if (!model) {
    throw new ServerError(`Unknown video model: ${modelId}`, { status: 400, code: 'VIDEO_GEN_UNKNOWN_MODEL' });
  }
  return model;
}

/** Puts the text the scene has now on the asset, or fails the asset when that text was removed. */
function refreshPrompt(loom, node, asset) {
  const transition = asset.transitionId ? node.transitions.find(({ id }) => id === asset.transitionId) : null;
  const { prompt, promptAdditions, missing } = plannedAssetPrompt(loom, node, { role: asset.role, transition });
  if (missing) {
    asset.status = 'failed';
    asset.error = missing;
    throw new ServerError(missing, { status: 409, code: 'PRODUCTION_NOT_READY' });
  }
  Object.assign(asset, { prompt, promptAdditions });
}

/** Why the scene, as it is now, needs nothing for this asset any more, or null. */
function skipReasonNow(node, asset) {
  if (sceneRender(node, asset) === undefined) return 'The scene no longer needs this. It or its path was changed or deleted.';
  if (sceneRenderChanged(node, { ...asset, replaces: asset.existingAssetId })) {
    return 'The scene got this while the batch was running.';
  }
  return asset.type !== 'image' && needsStoryboardApproval(node) ? LOCKED_STORYBOARD_APPROVAL_BLOCKER : null;
}

async function prepareVideoJob(run, asset, node) {
  const settings = await getSettings();
  const backend = resolveVideoBackend(settings, run.render);
  const model = backend === VIDEO_GEN_MODE.LOCAL
    ? localVideoModel(settings, run.render)
    : hostedVideoConditioningModel(backend);
  const capability = fableLoomVideoCapabilities({ backend, model });
  const requestedSourceImagePath = resolveImageInputPath(node.image);
  const clip = shotClipLength(backend, node.shot?.durationSeconds, { model });
  const conditioned = await conditionRequest(run, asset, 'video', capability, {
    sourceImagePath: requestedSourceImagePath, clipSeconds: clip?.seconds,
  });
  const job = {
    run,
    asset: !conditioned && asset.role === 'hold' && !node.videoPrompt ? withHoldLoop(asset) : asset,
    settings,
    conditioned,
    sourceImagePath: conditioned ? conditioned.sourceImagePath : requestedSourceImagePath,
    clip,
  };
  if (backend === VIDEO_GEN_MODE.LOCAL) return localVideoJob({ ...job, model });
  return hostedVideoJob({ ...job, backend });
}

/** The queue job for one asset, or null when there is nothing to render for it. */
export async function prepareJob(run, asset) {
  if (asset.type === 'dialogue') return null;
  const loom = await loadRunLoom(run);
  const node = findEpisode(loom, run.episodeId)?.nodes.find(({ id }) => id === asset.nodeId);
  asset.skipReason = skipReasonNow(node, asset);
  if (asset.skipReason) return null;
  refreshPrompt(loom, node, asset);
  return asset.type === 'image' ? prepareImageJob(run, asset) : prepareVideoJob(run, asset, node);
}
