/** Plans FableLoom production and checks render formats and backend readiness. */

import { ServerError } from '../../lib/errorHandler.js';
import { GENERATION_MODE_LABELS } from '../../lib/generationModes.js';
import { getImageModels } from '../../lib/mediaModels.js';
import { resolveLocalImageModel, selectLocalImageModelFromSettings } from '../imageGen/prepareParams.js';
import { fableLoomImageBackend } from '../imageGen/fableLoomParams.js';
import { readImageSidecar } from '../imageGen/local.js';
import { IMAGE_GEN_MODE } from '../imageGen/modes.js';
import { resolveRenderTargetConfig } from '../imageGen/cloudProviderConfig.js';
import { RENDER_TARGET } from '../../lib/renderTargets.js';
import { shotClipLength } from '../../lib/video/shotClipLength.js';
import { getSettings } from '../settings.js';
import { listVideoModels } from '../videoGen/local.js';
import { loadHistory as loadVideoHistory } from '../videoGen/history.js';
import { videoFormatIssue } from '../../lib/video/videoFormats.js';
import { videoBackendIssue } from '../videoGen/backendPin.js';
import { VIDEO_GEN_MODE } from '../videoGen/modes.js';
import {
  asFableLoomRenderPreferences,
  asFableLoomRenderSettings,
  blockUnrenderableImages,
  buildEpisodeProductionPlan,
  countAssetsByStatus,
  holdClipsForApproval,
  inspectEpisodeProductionOrder,
  isLockedCanon,
} from '../../lib/fableLoom/fableLoomProduction.js';
import { fableLoomImageMode } from '../../lib/fableLoom/fableLoomImageMode.js';
import { analyzeEpisodeContinuity } from '../../lib/fableLoom/fableLoomContinuity.js';
import { analyzeSeriesStoryOutlines } from '../../lib/fableLoom/fableLoomOutline.js';
import { findLoomUniverse } from './linkedRecords.js';
import { listVoiceProfiles } from '../voice/profiles.js';
import { getLoom, findEpisode } from './records.js';
import {
  RENDER_NEEDS_INPUT_IMAGES,
  finishedRendersSaved,
  liveProductionJobs,
  normalizedRenderOptions,
  requestedLocalVideoModelId,
  requestedVideoBackend,
} from './productionConditioning.js';

const aspectMismatch = (width, height, expectedWidth, expectedHeight) => {
  if (![width, height, expectedWidth, expectedHeight].every((value) => Number.isFinite(value) && value > 0)) {
    return false;
  }
  const actual = width / height;
  const expected = expectedWidth / expectedHeight;
  return Math.abs(actual - expected) / expected > 0.02;
};

async function inspectImageDimensions(asset, node) {
  const filename = asset.existingAssetId;
  const { metadata } = await readImageSidecar(filename);
  if (Number.isFinite(Number(metadata?.width)) && Number.isFinite(Number(metadata?.height))) {
    return { width: Number(metadata.width), height: Number(metadata.height) };
  }
  const manifests = [
    node?.visualConditioning,
    ...Object.values(node?.playbackAssets?.visualConditioningByAsset || {}),
  ];
  const recorded = manifests.find((manifest) => manifest?.capability?.kind === 'image'
    && manifest?.assetId === asset.id)?.render?.parameters;
  return Number.isFinite(recorded?.width) && Number.isFinite(recorded?.height)
    ? { width: recorded.width, height: recorded.height }
    : null;
}

function inspectVideoDimensions(asset, node, historyById) {
  const history = historyById.get(asset.existingAssetId);
  if (Number.isFinite(Number(history?.width)) && Number.isFinite(Number(history?.height))) {
    return { width: Number(history.width), height: Number(history.height) };
  }
  const perAsset = node?.playbackAssets?.visualConditioningByAsset || {};
  const recorded = (perAsset[asset.existingAssetId]
    || perAsset[asset.id]
    || Object.values(perAsset).find((manifest) => manifest?.assetId === asset.id))
    ?.render?.parameters;
  return Number.isFinite(recorded?.width) && Number.isFinite(recorded?.height)
    ? { width: recorded.width, height: recorded.height }
    : null;
}

async function flagRenderFormatMismatches(plan, episode, render) {
  plan.formatMismatches = [];
  const nodeById = new Map((episode.nodes || []).map((node) => [node.id, node]));
  const existingAssets = plan.plannedAssets.filter((asset) => asset.existingAssetId
    && (asset.type === 'image' || asset.type.startsWith('video_')));
  const videoAssets = existingAssets.filter((asset) => asset.type.startsWith('video_'));
  const history = videoAssets.length ? await loadVideoHistory() : [];
  const historyById = new Map((Array.isArray(history) ? history : [])
    .filter((item) => item?.id)
    .map((item) => [item.id, item]));
  const inspected = await Promise.all(existingAssets.map(async (asset) => ({
    asset,
    dimensions: asset.type === 'image'
      ? await inspectImageDimensions(asset, nodeById.get(asset.nodeId))
      : inspectVideoDimensions(asset, nodeById.get(asset.nodeId), historyById),
  })));
  const formatMismatches = [];
  const forcedAssetIds = new Set();
  for (const { asset, dimensions } of inspected) {
    if (forcedAssetIds.has(asset.id)) continue;
    if (!dimensions || !aspectMismatch(dimensions.width, dimensions.height, render.width, render.height)) continue;
    const mismatch = {
      assetId: asset.id,
      assetType: asset.type,
      nodeId: asset.nodeId,
      nodeTitle: asset.nodeTitle,
      actualWidth: dimensions.width,
      actualHeight: dimensions.height,
      expectedWidth: render.width,
      expectedHeight: render.height,
      expectedAspectRatio: render.aspectRatio,
    };
    formatMismatches.push(mismatch);
    const relatedAssets = asset.type === 'image'
      ? plan.plannedAssets.filter((candidate) => candidate.nodeId === asset.nodeId
        && (candidate.type === 'image' || candidate.type.startsWith('video_'))
        && candidate.existingAssetId)
      : [asset];
    for (const related of relatedAssets) {
      related.formatMismatch = mismatch;
      if (related.readiness?.ready !== false) related.status = 'ready';
      forcedAssetIds.add(related.id);
    }
  }
  plan.formatMismatches = formatMismatches;
}

/** Why this machine cannot render new images for the plan. A local job runs `resolveLocalImageModel` again. */
function imageEnvironmentIssues(render, settings) {
  if (render.imageMode !== IMAGE_GEN_MODE.LOCAL) {
    const { cloud } = resolveRenderTargetConfig(settings, RENDER_TARGET.FABLELOOM_PRODUCTION, {
      mode: render.imageMode, needsInputImages: RENDER_NEEDS_INPUT_IMAGES,
    });
    return cloud && !cloud.enabled ? [`${render.imageMode} image generation is disabled in Media Gen Settings.`] : [];
  }
  if (render.imageModel && !getImageModels().some((model) => model.id === render.imageModel)) {
    return [`Image model "${render.imageModel}" is not available on this machine.`];
  }
  const provider = imageProvider(render, settings);
  if (!provider) return [];
  try {
    resolveLocalImageModel(settings, { modelId: render.imageModel || undefined, width: render.width, height: render.height });
    return [];
  } catch (error) {
    // The batch gives an edit-only model the scene's first canon picture to edit.
    if (error.code === 'IMAGE_GEN_EDIT_IMAGE_REQUIRED' && provider.capability.referenceBudget > 0) return [];
    return [error.message];
  }
}

/** The run's image provider as `{ mode, name, capability }`, or null when no local model is there to ask. */
function imageProvider(render, settings) {
  const mode = render.imageMode;
  const localModel = mode === IMAGE_GEN_MODE.LOCAL
    ? selectLocalImageModelFromSettings(settings, render.imageModel || undefined)
    : null;
  if (mode === IMAGE_GEN_MODE.LOCAL && !localModel) return null;
  const { cloud } = resolveRenderTargetConfig(settings, RENDER_TARGET.FABLELOOM_PRODUCTION, {
    mode, needsInputImages: RENDER_NEEDS_INPUT_IMAGES,
  });
  return {
    mode,
    name: localModel?.name || GENERATION_MODE_LABELS[mode] || mode,
    capability: fableLoomImageBackend({ mode, localModel, cloudModel: cloud?.modelId }).capability,
  };
}

/**
 * Why the plan's video backend or local model cannot make its clips here. Only a batch that renders video is
 * blocked by these. `needsImage` says that a clip has to start from its image. A draft scene can do without it.
 */
function videoEnvironmentIssues(render, settings, { needsImage }) {
  const backendIssue = videoBackendIssue(settings, render.videoMode) || videoFormatIssue(render.videoMode, render.aspectRatio);
  if (backendIssue) return [backendIssue];
  if (render.videoMode !== VIDEO_GEN_MODE.LOCAL) return [];
  const modelId = requestedLocalVideoModelId(settings, render);
  const model = listVideoModels().find(({ id }) => id === modelId);
  if (!model) return [modelId ? `Video model "${modelId}" is not available on this machine.` : 'No local video model is available on this machine.'];
  const modes = model.supportedModes || [];
  if (modes.includes('image') || (!needsImage && modes.includes('text'))) return [];
  return [`${model.name || model.id} cannot start a clip from an image, which this story needs. Choose another video model.`];
}

/** The clip length of each video the batch will render, so it is on screen before a start. */
function addClipLengths(plan, episode, render, settings) {
  const modelId = render.videoMode === VIDEO_GEN_MODE.LOCAL ? requestedLocalVideoModelId(settings, render) : null;
  const model = modelId && listVideoModels().find((candidate) => candidate.id === modelId);
  const shotById = new Map((episode.nodes || []).map((node) => [node.id, node.shot]));
  for (const asset of plan.plannedAssets) {
    if (!asset.type.startsWith('video_') || ['already_rendered', 'skipped', 'queued'].includes(asset.status)) continue;
    const shotSeconds = shotById.get(asset.nodeId)?.durationSeconds;
    const clip = shotClipLength(render.videoMode, shotSeconds, { model });
    if (clip) asset.clip = { shotSeconds, seconds: clip.seconds };
  }
}

/** Plan production assets and topological execution for an episode. */
export async function planEpisodeProduction(loomId, episodeId, options = {}) {
  const liveJobs = liveProductionJobs({ loomId, episodeId });
  await finishedRendersSaved();
  const loom = await getLoom(loomId);
  if (!loom) throw new ServerError('Loom not found', { status: 404, code: 'NOT_FOUND' });
  const episode = findEpisode(loom, episodeId);
  if (!episode) throw new ServerError('Episode not found', { status: 404, code: 'NOT_FOUND' });
  const [universe, voiceProfiles] = await Promise.all([
    findLoomUniverse(loom),
    listVoiceProfiles(),
  ]);
  const plan = buildEpisodeProductionPlan({
    loom,
    episode,
    universe,
    localVoiceProfiles: voiceProfiles,
  });
  const render = {
    ...asFableLoomRenderPreferences(loom.renderSettings),
    ...normalizedRenderOptions(options),
    ...asFableLoomRenderSettings(loom.renderSettings),
  };
  const settings = await getSettings();
  // Named here, not at each render, so a changed default cannot move a started batch to another provider.
  render.imageMode = fableLoomImageMode(settings, render);
  render.videoMode = requestedVideoBackend(settings, render);
  await flagRenderFormatMismatches(plan, episode, render);
  const makesImages = plan.plannedAssets.some(({ type, status }) => type === 'image' && status === 'ready');
  plan.imageIssues = makesImages ? imageEnvironmentIssues(render, settings) : [];
  // A format change can ask for new images, so both rules run again.
  blockUnrenderableImages(plan.plannedAssets, {
    loom, nodes: episode.nodes || [], universe,
    provider: makesImages && !plan.imageIssues.length ? imageProvider(render, settings) : null,
  });
  holdClipsForApproval(plan.plannedAssets, episode.nodes || []);
  for (const asset of plan.plannedAssets) {
    if (asset.status === 'ready' && liveJobs.has(asset.id)) asset.status = 'queued';
  }
  Object.assign(plan, countAssetsByStatus(plan.plannedAssets));
  addClipLengths(plan, episode, render, settings);
  const episodeOrderReadiness = inspectEpisodeProductionOrder(loom, episode);
  plan.episodeOrderReadiness = episodeOrderReadiness;
  if (!episodeOrderReadiness.ready) {
    plan.planningIssues.push(`Episode order: ${episodeOrderReadiness.reason}`);
  }
  const seriesStoryReadiness = analyzeSeriesStoryOutlines(loom);
  plan.seriesStoryReadiness = seriesStoryReadiness;
  for (const issue of seriesStoryReadiness.issues.filter((candidate) => candidate.severity === 'error')) {
    plan.planningIssues.push(`Story arc: ${issue.message}`);
  }
  const lockedIds = new Set((episode.nodes || []).filter(isLockedCanon).map(({ id }) => id));
  const newClips = plan.plannedAssets.filter(({ type, status, awaitsApproval }) => type.startsWith('video_')
    && (status === 'ready' || awaitsApproval));
  plan.videoIssues = newClips.length ? videoEnvironmentIssues(render, settings, {
    needsImage: newClips.some(({ nodeId }) => !universe || lockedIds.has(nodeId)),
  }) : [];
  plan.isFullyReady = plan.blockedAssetsCount === 0
    && plan.planningIssues.length === 0
    && plan.imageIssues.length === 0
    && plan.videoIssues.length === 0;
  return {
    ...plan,
    renderOptions: render,
  };
}

/** Perform a user-triggered continuity review across an episode. */
export async function reviewEpisodeContinuity(loomId, episodeId) {
  const loom = await getLoom(loomId);
  if (!loom) throw new ServerError('Loom not found', { status: 404, code: 'NOT_FOUND' });
  const episode = findEpisode(loom, episodeId);
  if (!episode) throw new ServerError('Episode not found', { status: 404, code: 'NOT_FOUND' });
  const [universe, voiceProfiles] = await Promise.all([
    findLoomUniverse(loom),
    listVoiceProfiles(),
  ]);
  return analyzeEpisodeContinuity({
    loom,
    episode,
    universe,
    localVoiceProfiles: voiceProfiles,
  });
}
