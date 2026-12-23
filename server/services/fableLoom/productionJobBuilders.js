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
import { maxInputImages, resolveRenderTargetConfig } from '../imageGen/cloudProviderConfig.js';
import { hostedVideoConditioningModel } from '../../lib/generationModes.js';
import { localClipFps, shotClipLength } from '../../lib/video/shotClipLength.js';
import { RENDER_TARGET } from '../../lib/renderTargets.js';
import { getSettings } from '../settings.js';
import { DEFAULT_NUM_FRAMES, resolveVideoModel } from '../videoGen/local.js';
import { videoBackendJobParams } from '../videoGen/backendPin.js';
import { REACTOR_MODEL_ID, validateReactorRequest } from '../videoGen/reactor.js';
import { VIDEO_GEN_MODE } from '../videoGen/modes.js';
import { fableLoomImageCapabilities, fableLoomVideoCapabilities } from './visualConditioning.js';
import { findEpisode } from './records.js';
import {
  RENDER_NEEDS_INPUT_IMAGES,
  renderGeometry,
  exactRenderParameters,
  loadRecordedConditioning,
  assertExactConditioning,
  atFullStrength,
  productionTag,
  loadRunLoom,
  requestedImageModel,
  requestedLocalVideoModelId,
  resolveImageBackend,
  resolveVideoBackend,
  conditionRequest,
  isAuthoredExactReplay,
  replayAuthoredImageInputs,
} from './productionConditioning.js';

function imageInputForNode(run, asset) {
  const imageAsset = run.assets.find((candidate) => candidate.type === 'image' && candidate.nodeId === asset.nodeId);
  return resolveImageInputPath(imageAsset?.result?.filename || null);
}

function jobProvenanceFields(run, asset, conditioned) {
  return {
    visualConditioning: conditioned?.visualConditioning || null,
    fableLoom: productionTag(run, asset),
  };
}

async function prepareImageJob(run, asset) {
  const settings = await getSettings();
  const recordedConditioning = await loadRecordedConditioning(run, asset);
  const mode = resolveImageBackend(settings, run.render, recordedConditioning);
  const requestedModel = requestedImageModel(run.render, recordedConditioning);
  const target = await resolveQueueableImage(settings, {
    mode,
    model: recordedConditioning?.capability?.modelId
      || (run.render.imageMode === mode ? run.render.imageModel : null),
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
  const { replayInputs, conditioned } = isAuthoredExactReplay(run, recordedConditioning)
    ? await replayAuthoredImageInputs(run, asset, recordedConditioning, { mode, settings, requestedModel })
    : { replayInputs: null, conditioned: await conditionRequest(run, asset, 'image', capability) };
  if (run.mode === 'exact_inputs') {
    assertExactConditioning(capability.appliesReferenceStrength === false ? atFullStrength(recordedConditioning) : recordedConditioning,
      conditioned?.visualConditioning);
  }
  const shared = buildSharedImageParams(run, asset, conditioned, recordedConditioning, replayInputs);
  const common = mode === IMAGE_GEN_MODE.LOCAL
    ? localImageFields({ settings, localModel, conditioned, replayInputs, shared })
    : {
      ...(mode === IMAGE_GEN_MODE.CODEX && run.render.effort ? { effort: run.render.effort } : {}),
      ...shared,
      // External renders from text alone: only a replay can carry an init image there, and it is refused.
      initImagePath: replayInputs ? replayInputs.init : (cloud && conditioned?.sourceImagePath) || null,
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

function buildSharedImageParams(run, asset, conditioned, recordedConditioning, replayInputs) {
  const geometry = renderGeometry(run, recordedConditioning);
  return {
    prompt: conditioned?.prompt ?? asset.prompt,
    ...(conditioned?.promptAdditions?.length ? { promptAdditions: conditioned.promptAdditions } : {}),
    negativePrompt: conditioned?.negativePrompt || '',
    width: geometry.width,
    height: geometry.height,
    aspectRatio: geometry.aspectRatio,
    ...exactRenderParameters(run, recordedConditioning),
    ...(replayInputs?.initStrength != null ? { initImageStrength: replayInputs.initStrength } : {}),
    referenceImagePaths: conditioned?.referenceImagePaths || [],
    referenceImageStrengths: conditioned?.referenceImageStrengths || [],
    loraFilenames: conditioned?.loraFilenames || [],
    loraPaths: conditioned?.loraPaths || [],
    loraScales: conditioned?.loraScales || [],
    ...jobProvenanceFields(run, asset, conditioned),
  };
}

/** The local lane adds the model's sampler defaults and picks which image it edits from. */
function localImageFields({ settings, localModel, conditioned, replayInputs, shared }) {
  const { referenceImagePaths } = shared;
  const localInitImagePath = replayInputs ? replayInputs.init : conditioned?.sourceImagePath || referenceImagePaths[0] || null;
  const selectedIsEditOnly = isEditOnly(localModel);
  // An edit-only model takes the lead reference as its init image, so a fresh
  // (non-replay) render must not send that frame twice.
  const dropLeadReference = !replayInputs && selectedIsEditOnly;
  return {
    steps: settings.imageGen?.local?.steps ?? localModel?.steps,
    guidance: settings.imageGen?.local?.guidance ?? localModel?.guidance,
    quantize: settings.imageGen?.local?.quantize ?? '8',
    seed: randomInt(0, 2_147_483_647),
    ...shared,
    ...((replayInputs || selectedIsEditOnly) && localInitImagePath ? { initImagePath: localInitImagePath } : {}),
    referenceImagePaths: dropLeadReference ? referenceImagePaths.slice(1) : referenceImagePaths,
    referenceImageStrengths: shared.referenceImageStrengths.slice(dropLeadReference ? 1 : 0),
  };
}

function videoPromptFields(conditioned, asset) {
  return {
    prompt: conditioned?.prompt || asset.prompt,
    ...(conditioned?.promptAdditions?.length ? { promptAdditions: conditioned.promptAdditions } : {}),
    negativePrompt: conditioned?.negativePrompt || '',
  };
}

function geometryFields(geometry) {
  return { width: geometry.width, height: geometry.height, aspectRatio: geometry.aspectRatio };
}

function localVideoJob({ run, asset, settings, model, conditioned, sourceImagePath, geometry, clip, replayParameters }) {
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
      ...geometryFields(geometry),
      numFrames: clip?.numFrames || model.defaultFrames || DEFAULT_NUM_FRAMES,
      fps: localClipFps(model),
      steps: model.steps,
      guidanceScale: model.guidance,
      seed: randomInt(0, 2_147_483_647),
      tiling: 'auto',
      disableAudio: false,
      sourceImagePath,
      mode: videoMode,
      ...replayParameters,
      ...jobProvenanceFields(run, asset, conditioned),
    },
  };
}

// Hosted lanes with one fixed model; the others render on their catalog default, recorded by their worker.
const HOSTED_VIDEO_MODEL_IDS = Object.freeze({
  [VIDEO_GEN_MODE.GROK]: 'grok-imagegen',
  [VIDEO_GEN_MODE.REACTOR]: `reactor:${REACTOR_MODEL_ID}`,
});

function hostedVideoJob({
  run, asset, backend, settings, conditioned, sourceImagePath, geometry, clip, replayParameters,
}) {
  const params = {
    ...videoBackendJobParams(settings, { mode: backend }, {
      ...videoPromptFields(conditioned, asset),
      ...geometryFields(geometry),
      sourceImagePath,
      ...jobProvenanceFields(run, asset, conditioned),
    }, { durationSeconds: clip?.seconds }),
    // Grok's configured aspect ratio must not replace the loom's format.
    ...geometryFields(geometry),
    ...replayParameters,
  };
  // The compiler owns prompt compaction; never truncate dialogue at this boundary.
  if (backend === VIDEO_GEN_MODE.REACTOR) Object.assign(params, validateReactorRequest(params));
  return {
    kind: 'video', provider: backend, modelId: HOSTED_VIDEO_MODEL_IDS[backend] || null, modelRevision: null, params,
  };
}

function localVideoModel(settings, render, recordedConditioning) {
  const modelId = recordedConditioning?.capability?.modelId || requestedLocalVideoModelId(settings, render);
  const model = resolveVideoModel(modelId);
  if (!model) {
    throw new ServerError(`Unknown video model: ${modelId}`, { status: 400, code: 'VIDEO_GEN_UNKNOWN_MODEL' });
  }
  return model;
}

async function shotSeconds(run, asset) {
  const loom = await loadRunLoom(run);
  return findEpisode(loom, run.episodeId)?.nodes.find((node) => node.id === asset.nodeId)?.shot?.durationSeconds;
}

async function prepareVideoJob(run, asset) {
  const settings = await getSettings();
  const recordedConditioning = await loadRecordedConditioning(run, asset);
  const backend = resolveVideoBackend(settings, run.render, recordedConditioning);
  const model = backend === VIDEO_GEN_MODE.LOCAL
    ? localVideoModel(settings, run.render, recordedConditioning)
    : hostedVideoConditioningModel(backend);
  const capability = fableLoomVideoCapabilities({ backend, model });
  const requestedSourceImagePath = imageInputForNode(run, asset);
  const conditioned = await conditionRequest(run, asset, 'video', capability, requestedSourceImagePath);
  if (run.mode === 'exact_inputs') assertExactConditioning(recordedConditioning, conditioned?.visualConditioning);
  const job = {
    run,
    asset,
    settings,
    conditioned,
    sourceImagePath: conditioned ? conditioned.sourceImagePath : requestedSourceImagePath,
    geometry: renderGeometry(run, recordedConditioning),
    clip: shotClipLength(backend, await shotSeconds(run, asset), { model }),
    replayParameters: exactRenderParameters(run, recordedConditioning),
  };
  if (backend === VIDEO_GEN_MODE.LOCAL) return localVideoJob({ ...job, model });
  return hostedVideoJob({ ...job, backend });
}

export async function prepareJob(run, asset) {
  if (asset.type === 'image') return prepareImageJob(run, asset);
  if (asset.type === 'dialogue') return null;
  return prepareVideoJob(run, asset);
}
