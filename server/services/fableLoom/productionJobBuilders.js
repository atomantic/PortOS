/** Builds FableLoom image and video jobs for the shared media queue. */

import { randomInt } from 'node:crypto';
import { localImageInputLimits } from '../../lib/localImageInputRules.js';
import { applyImageVisualProfile } from '../imageGen/visualProfile.js';
import { ServerError } from '../../lib/errorHandler.js';
import { resolveImageInputPath } from '../../lib/fileUtils.js';
import { getImageModels, isEditOnly } from '../../lib/mediaModels.js';
import { selectLocalImageModelFromSettings, resolveLocalImageModel } from '../imageGen/prepareParams.js';
import { IMAGE_GEN_MODE } from '../imageGen/modes.js';
import { maxInputImages, resolveRenderTargetConfig } from '../imageGen/cloudProviderConfig.js';
import { RENDER_TARGET } from '../../lib/renderTargets.js';
import { getSettings } from '../settings.js';
import { DEFAULT_NUM_FRAMES, defaultVideoModelId, resolveVideoModel } from '../videoGen/local.js';
import { validateReactorRequest } from '../videoGen/reactor.js';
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
  const allModels = getImageModels();
  const requestedModel = requestedImageModel(run.render, recordedConditioning);
  const provisionalModel = selectLocalImageModelFromSettings(settings, requestedModel, allModels);
  const cloud = mode === IMAGE_GEN_MODE.LOCAL
    ? null
    : resolveRenderTargetConfig(settings, RENDER_TARGET.FABLELOOM_PRODUCTION, {
      mode,
      needsInputImages: RENDER_NEEDS_INPUT_IMAGES,
      model: recordedConditioning?.capability?.modelId
        || (run.render.imageMode === mode ? run.render.imageModel : null),
    }).cloud;
  const capability = fableLoomImageCapabilities({
    mode,
    model: mode === IMAGE_GEN_MODE.LOCAL ? provisionalModel : { id: cloud?.modelId || null },
    // A local model's declared cap can be below the default canon budget.
    inputBudget: mode === IMAGE_GEN_MODE.LOCAL
      ? Math.min(4, localImageInputLimits(provisionalModel).maxReferences) : maxInputImages(mode, cloud?.modelId) || 4,
  });
  const { replayInputs, conditioned } = isAuthoredExactReplay(run, recordedConditioning)
    ? await replayAuthoredImageInputs(run, asset, recordedConditioning, { mode, settings, requestedModel })
    : { replayInputs: null, conditioned: await conditionRequest(run, asset, 'image', capability) };
  if (run.mode === 'exact_inputs') {
    assertExactConditioning(capability.appliesReferenceStrength === false ? atFullStrength(recordedConditioning) : recordedConditioning,
      conditioned?.visualConditioning);
  }
  const shared = buildSharedImageParams(run, asset, conditioned, recordedConditioning, replayInputs);
  if (mode === IMAGE_GEN_MODE.LOCAL) {
    return finalizeLocalImageJob({ mode, settings, provisionalModel, requestedModel, conditioned, replayInputs, shared });
  }
  if (mode === IMAGE_GEN_MODE.EXTERNAL) {
    const { externalImageJobParams } = await import('../imageGen/external.js');
    const params = applyImageVisualProfile({ ...shared, initImagePath: replayInputs?.init }, conditioned?.visualProfile);
    return { kind: 'image', provider: mode, modelId: null, modelRevision: null, params: externalImageJobParams(settings, params) };
  }
  return finalizeCloudImageJob({ mode, cloud, capability, effort: run.render.effort, conditioned, replayInputs, shared });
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

function finalizeLocalImageJob({ mode, settings, provisionalModel, requestedModel, conditioned, replayInputs, shared }) {
  const { referenceImagePaths } = shared;
  const localInitImagePath = replayInputs ? replayInputs.init : conditioned?.sourceImagePath || referenceImagePaths[0] || null;
  const selectedIsEditOnly = isEditOnly(provisionalModel);
  // An edit-only model takes the lead reference as its init image, so a fresh
  // (non-replay) render must not send that frame twice.
  const dropLeadReference = !replayInputs && selectedIsEditOnly;
  const params = applyImageVisualProfile({
    // Conditioning and sampler defaults belong to the same model the job validates.
    modelId: requestedModel || provisionalModel?.id,
    steps: settings.imageGen?.local?.steps ?? provisionalModel?.steps,
    guidance: settings.imageGen?.local?.guidance ?? provisionalModel?.guidance,
    quantize: settings.imageGen?.local?.quantize ?? '8',
    seed: randomInt(0, 2_147_483_647),
    ...shared,
    ...((replayInputs || selectedIsEditOnly) && localInitImagePath ? { initImagePath: localInitImagePath } : {}),
    referenceImagePaths: dropLeadReference ? referenceImagePaths.slice(1) : referenceImagePaths,
    referenceImageStrengths: shared.referenceImageStrengths.slice(dropLeadReference ? 1 : 0),
  }, conditioned?.visualProfile);
  const local = resolveLocalImageModel(settings, params);
  if (!local.selectedModel) {
    throw new ServerError('No compatible local image model is available.', {
      status: 409,
      code: 'IMAGE_GEN_UNKNOWN_MODEL',
    });
  }
  return {
    kind: 'image',
    provider: mode,
    modelId: local.selectedModel.id,
    modelRevision: local.selectedModel.revision || null,
    params: { ...params, modelId: local.selectedModel.id, pythonPath: local.pythonPath },
  };
}

function finalizeCloudImageJob({ mode, cloud, capability, effort, conditioned, replayInputs, shared }) {
  if (!cloud?.enabled) {
    throw cloud?.disabledError || new ServerError('Image provider is disabled.', {
      status: 400,
      code: 'IMAGE_PROVIDER_DISABLED',
    });
  }
  const providerParams = {
    ...cloud.providerParams,
    ...(mode === IMAGE_GEN_MODE.CODEX && effort ? { effort } : {}),
  };
  return {
    kind: 'image',
    provider: mode,
    modelId: cloud.modelId,
    modelRevision: capability.modelRevision || null,
    params: applyImageVisualProfile({
      mode,
      ...providerParams,
      ...shared,
      initImagePath: replayInputs ? replayInputs.init : conditioned?.sourceImagePath || null,
    }, conditioned?.visualProfile),
  };
}

// Cloud video lanes carry no model pick of their own: the capability compiler sees
// a fixed lane id. Grok renders image-to-video only.
const CLOUD_VIDEO_CAPABILITY_MODELS = Object.freeze({
  [VIDEO_GEN_MODE.FAL]: { id: 'fal-video', supportedModes: ['text', 'image'] },
  [VIDEO_GEN_MODE.REACTOR]: { id: 'reactor-video', supportedModes: ['text', 'image'] },
  [VIDEO_GEN_MODE.RUNWAY]: { id: 'runway-video', supportedModes: ['text', 'image'] },
  [VIDEO_GEN_MODE.GROK]: { id: 'grok-video', supportedModes: ['image'] },
});

function videoCapabilityModel(backend, localModel) {
  if (backend === VIDEO_GEN_MODE.LOCAL) return localModel;
  const lane = CLOUD_VIDEO_CAPABILITY_MODELS[backend] || CLOUD_VIDEO_CAPABILITY_MODELS[VIDEO_GEN_MODE.GROK];
  return { id: lane.id, supportedModes: [...lane.supportedModes] };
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

function localVideoJob({ run, asset, settings, model, conditioned, sourceImagePath, geometry, replayParameters }) {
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
      numFrames: model.defaultFrames || DEFAULT_NUM_FRAMES,
      fps: model.defaultFps || model.fpsOptions?.[0] || 24,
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

async function reactorVideoJob({ run, asset, capability, conditioned, sourceImagePath, replayParameters }) {
  const loom = await loadRunLoom(run);
  const node = findEpisode(loom, run.episodeId)?.nodes.find((candidate) => candidate.id === asset.nodeId);
  // The compiler owns prompt compaction; never truncate dialogue at this boundary.
  const request = validateReactorRequest({
    prompt: conditioned?.prompt || asset.prompt,
    ...(conditioned?.promptAdditions?.length ? { promptAdditions: conditioned.promptAdditions } : {}),
    seconds: replayParameters.seconds ?? node?.shot?.durationSeconds ?? 6,
    seed: replayParameters.seed,
  });
  return {
    kind: 'video', provider: VIDEO_GEN_MODE.REACTOR, modelId: 'reactor:fast-h3',
    modelRevision: capability.modelRevision || null,
    params: {
      mode: VIDEO_GEN_MODE.REACTOR, videoMode: sourceImagePath ? 'image' : 'text',
      ...request, sourceImagePath,
      ...jobProvenanceFields(run, asset, conditioned),
    },
  };
}

// fal, Runway and Grok share one job shape; they differ only in the model id,
// provider parameters, and whether the lane takes explicit render geometry.
function cloudVideoJob({
  backend, mode, modelId, providerParams, geometry, run, asset, capability, conditioned,
  sourceImagePath, replayParameters,
}) {
  return {
    kind: 'video',
    provider: backend,
    modelId,
    modelRevision: capability.modelRevision || null,
    params: {
      mode,
      videoMode: sourceImagePath ? 'image' : 'text',
      ...providerParams,
      ...videoPromptFields(conditioned, asset),
      ...(geometry ? geometryFields(geometry) : {}),
      ...replayParameters,
      sourceImagePath,
      ...jobProvenanceFields(run, asset, conditioned),
    },
  };
}

async function prepareVideoJob(run, asset) {
  const settings = await getSettings();
  const recordedConditioning = await loadRecordedConditioning(run, asset);
  const backend = resolveVideoBackend(settings, run.render, recordedConditioning);
  const requestedModelId = recordedConditioning?.capability?.modelId
    || run.render.videoModel
    || settings.videoGen?.defaultModelId
    || defaultVideoModelId();
  const model = resolveVideoModel(requestedModelId);
  if (backend === VIDEO_GEN_MODE.LOCAL && !model) {
    throw new ServerError(`Unknown video model: ${requestedModelId}`, {
      status: 400,
      code: 'VIDEO_GEN_UNKNOWN_MODEL',
    });
  }
  const capability = fableLoomVideoCapabilities({ backend, model: videoCapabilityModel(backend, model) });
  const requestedSourceImagePath = imageInputForNode(run, asset);
  const conditioned = await conditionRequest(run, asset, 'video', capability, requestedSourceImagePath);
  if (run.mode === 'exact_inputs') assertExactConditioning(recordedConditioning, conditioned?.visualConditioning);
  const job = {
    run,
    asset,
    capability,
    conditioned,
    sourceImagePath: conditioned ? conditioned.sourceImagePath : requestedSourceImagePath,
    replayParameters: exactRenderParameters(run, recordedConditioning),
  };
  const geometry = renderGeometry(run, recordedConditioning);

  if (backend === VIDEO_GEN_MODE.LOCAL) return localVideoJob({ ...job, settings, model, geometry });
  if (backend === VIDEO_GEN_MODE.REACTOR) return reactorVideoJob(job);
  if (backend === VIDEO_GEN_MODE.FAL) {
    return cloudVideoJob({
      ...job, backend, mode: VIDEO_GEN_MODE.FAL, modelId: recordedConditioning?.capability?.modelId || null,
    });
  }
  if (backend === VIDEO_GEN_MODE.RUNWAY) {
    // As with fal, the model is the lane's catalog default: a cloud video backend carries no model pick here.
    return cloudVideoJob({ ...job, backend, mode: VIDEO_GEN_MODE.RUNWAY, modelId: null, geometry });
  }

  const cloud = resolveRenderTargetConfig(settings, RENDER_TARGET.FABLELOOM_PRODUCTION, {
    mode: IMAGE_GEN_MODE.GROK,
    needsInputImages: RENDER_NEEDS_INPUT_IMAGES,
    model: recordedConditioning?.capability?.modelId || null,
  }).cloud;
  if (!cloud?.enabled) {
    throw cloud?.disabledError || new ServerError('Grok video is disabled.', {
      status: 400,
      code: 'GROK_VIDEO_DISABLED',
    });
  }
  return cloudVideoJob({
    ...job, backend, mode: VIDEO_GEN_MODE.GROK, modelId: cloud.modelId, providerParams: cloud.providerParams, geometry,
  });
}

export async function prepareJob(run, asset) {
  if (asset.type === 'image') return prepareImageJob(run, asset);
  if (asset.type === 'dialogue') return null;
  return prepareVideoJob(run, asset);
}
