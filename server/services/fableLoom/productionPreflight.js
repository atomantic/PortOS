/** Plans FableLoom production and checks render formats and backend readiness. */

import { recordedAdapterFiles, restoreRequestInputs } from './requestInputs.js';
import { ServerError } from '../../lib/errorHandler.js';
import { resolveImageInputPath } from '../../lib/fileUtils.js';
import { getImageModels } from '../../lib/mediaModels.js';
import { selectLocalImageModelFromSettings } from '../imageGen/prepareParams.js';
import { readImageSidecar } from '../imageGen/local.js';
import { IMAGE_GEN_MODE, QUEUEABLE_IMAGE_MODES } from '../imageGen/modes.js';
import { resolveRenderTargetConfig } from '../imageGen/cloudProviderConfig.js';
import { RENDER_TARGET } from '../../lib/renderTargets.js';
import { shotClipLength } from '../../lib/video/shotClipLength.js';
import { getSettings } from '../settings.js';
import { listVideoModels } from '../videoGen/local.js';
import { loadHistory as loadVideoHistory } from '../videoGen/history.js';
import { videoBackendIssue } from '../videoGen/backendPin.js';
import { VIDEO_GEN_MODE, VIDEO_GEN_MODES } from '../videoGen/modes.js';
import {
  asFableLoomRenderPreferences,
  asFableLoomRenderSettings,
  buildEpisodeProductionPlan,
  FABLELOOM_PRODUCTION_MODE_DEFAULT,
  inspectEpisodeProductionOrder,
} from '../../lib/fableLoom/fableLoomProduction.js';
import { analyzeEpisodeContinuity } from '../../lib/fableLoom/fableLoomContinuity.js';
import { analyzeSeriesStoryOutlines } from '../../lib/fableLoom/fableLoomOutline.js';
import { findLinkedUniverse } from './linkedRecords.js';
import { listVoiceProfiles } from '../voice/profiles.js';
import { listLoras } from '../loras.js';
import { getLoom, findEpisode } from './records.js';
import {
  RENDER_NEEDS_INPUT_IMAGES,
  normalizedRenderOptions,
  requestedLocalVideoModelId,
  requestedVideoBackend,
  unverifiableCanonMessage,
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
  if (plan.mode === 'exact_inputs') return plan;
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
  plan.readyAssetsCount = plan.plannedAssets.filter((asset) => asset.status === 'ready').length;
  plan.alreadyRenderedCount = plan.plannedAssets.filter((asset) => asset.status === 'already_rendered').length;
  plan.skippedAssetsCount = plan.plannedAssets.filter((asset) => asset.status === 'skipped').length;
  plan.blockedAssetsCount = plan.plannedAssets.filter((asset) => asset.status === 'blocked').length;
  plan.isFullyReady = plan.blockedAssetsCount === 0
    && plan.exactInputIssues.length === 0
    && plan.planningIssues.length === 0;
  return plan;
}

function recordedVideoIssue(capability, settings) {
  if (!VIDEO_GEN_MODES.includes(capability.backend)) {
    return `Recorded visual conditioning names unsupported video backend "${capability.backend || 'unknown'}".`;
  }
  return capability.backend === VIDEO_GEN_MODE.GROK && settings.imageGen?.grok?.enabled !== true
    ? 'Recorded visual conditioning requires Grok video, which is disabled in Media Gen Settings.'
    : null;
}

function recordedImageIssue(capability, settings) {
  if (!QUEUEABLE_IMAGE_MODES.includes(capability.backend)) {
    return `Recorded visual conditioning names unsupported image backend "${capability.backend || 'unknown'}".`;
  }
  if (capability.backend === IMAGE_GEN_MODE.LOCAL) return null;
  const provider = resolveRenderTargetConfig(settings, RENDER_TARGET.FABLELOOM_PRODUCTION, {
    mode: capability.backend, needsInputImages: RENDER_NEEDS_INPUT_IMAGES,
  }).cloud;
  return provider && !provider.enabled ? provider.disabledError.message : null;
}

/** The message when this machine cannot run the backend a manifest recorded, else null. */
function recordedEnvironmentIssue(capability, settings) {
  return capability.kind === 'video'
    ? recordedVideoIssue(capability, settings)
    : recordedImageIssue(capability, settings);
}

/** Audit every node's recorded conditioning for exact-input reproduction; returns plan.exactInputIssues entries. */
async function collectExactInputIssues(episode, settings) {
  const issues = [];
  const addError = (nodeId, error) => issues.push({ nodeId, errors: [error], warnings: [] });
  const seenEnvironmentIssues = new Set();
  for (const node of episode.nodes || []) {
    const manifests = [
      node.visualConditioning,
      ...Object.values(node.playbackAssets?.visualConditioningByAsset || {}),
    ].filter((manifest) => manifest && typeof manifest === 'object');
    for (const manifest of manifests) {
      const unverifiable = unverifiableCanonMessage(manifest);
      if (unverifiable) addError(node.id, unverifiable);
      if (typeof manifest.authoredPrompt === 'string') {
        if (typeof manifest.authoredNegativePrompt !== 'string') {
          addError(node.id, 'Recorded authored negative prompt is unavailable.');
        }
        const restored = await restoreRequestInputs(manifest);
        if (restored.error) addError(node.id, restored.error);
        if (manifest.capability?.backend === IMAGE_GEN_MODE.LOCAL && typeof manifest.renderedPrompt !== 'string') {
          addError(node.id, 'Recorded local image has no executed prompt to verify.');
        }
      }
      const capability = manifest.capability || {};
      const issue = recordedEnvironmentIssue(capability, settings);
      const key = `${node.id}:${capability.kind || 'media'}:${capability.backend || 'unknown'}:${capability.modelId || 'unknown'}:${issue}`;
      if (issue && !seenEnvironmentIssues.has(key)) {
        seenEnvironmentIssues.add(key);
        addError(node.id, issue);
      }
    }
  }
  return issues;
}

/** Planning issues for the requested image backend or model this machine cannot run. */
function imageEnvironmentIssues(render, settings) {
  const issues = [];
  if (render.imageMode && render.imageMode !== IMAGE_GEN_MODE.LOCAL) {
    const imageProvider = resolveRenderTargetConfig(settings, RENDER_TARGET.FABLELOOM_PRODUCTION, {
      mode: render.imageMode, needsInputImages: RENDER_NEEDS_INPUT_IMAGES,
    }).cloud;
    if (imageProvider && !imageProvider.enabled) {
      issues.push(`${render.imageMode} image generation is disabled in Media Gen Settings.`);
    }
  }
  if (render.imageMode === IMAGE_GEN_MODE.LOCAL || render.imageModel) {
    const imageModelId = render.imageModel || selectLocalImageModelFromSettings(settings)?.id;
    if (imageModelId && !getImageModels().some((model) => model.id === imageModelId)) {
      issues.push(`Image model "${imageModelId}" is not available on this machine.`);
    }
  }
  return issues;
}

/** Why the plan's video backend or local model cannot run here. Only a batch that renders video is blocked by these. */
function videoEnvironmentIssues(render, settings) {
  const backendIssue = videoBackendIssue(settings, render.videoMode);
  if (backendIssue) return [backendIssue];
  const modelId = render.videoMode === VIDEO_GEN_MODE.LOCAL && (render.videoModel || settings.videoGen?.defaultModelId);
  return modelId && !listVideoModels().some((model) => model.id === modelId)
    ? [`Video model "${modelId}" is not available on this machine.`]
    : [];
}

/** The clip length of each video the batch will render, so it is on screen before a start. */
function addClipLengths(plan, episode, render, settings) {
  const modelId = render.videoMode === VIDEO_GEN_MODE.LOCAL ? requestedLocalVideoModelId(settings, render) : null;
  const model = modelId && listVideoModels().find((candidate) => candidate.id === modelId);
  const shotById = new Map((episode.nodes || []).map((node) => [node.id, node.shot]));
  for (const asset of plan.plannedAssets) {
    if (!asset.type.startsWith('video_') || ['already_rendered', 'skipped'].includes(asset.status)) continue;
    const shotSeconds = shotById.get(asset.nodeId)?.durationSeconds;
    const clip = shotClipLength(render.videoMode, shotSeconds, { model });
    if (clip) asset.clip = { shotSeconds, seconds: clip.seconds };
  }
}

/** Plan production assets and topological execution for an episode. */
export async function planEpisodeProduction(loomId, episodeId, options = {}) {
  const { mode = FABLELOOM_PRODUCTION_MODE_DEFAULT } = options;
  const loom = await getLoom(loomId);
  if (!loom) throw new ServerError('Loom not found', { status: 404, code: 'NOT_FOUND' });
  const episode = findEpisode(loom, episodeId);
  if (!episode) throw new ServerError('Episode not found', { status: 404, code: 'NOT_FOUND' });
  const [universe, voiceProfiles, loras] = await Promise.all([
    loom.universeId ? findLinkedUniverse(loom.universeId) : null,
    listVoiceProfiles(),
    listLoras(),
  ]);
  const exactAdapters = mode === 'exact_inputs' ? await recordedAdapterFiles(episode) : [];
  const plan = buildEpisodeProductionPlan({
    loom,
    episode,
    universe,
    mode,
    localVoiceProfiles: voiceProfiles,
    localLoras: [...exactAdapters, ...loras],
    availableImageModels: getImageModels(),
    availableVideoModels: listVideoModels(),
    resolveAsset: resolveImageInputPath,
  });
  const render = {
    ...asFableLoomRenderPreferences(loom.renderSettings),
    ...normalizedRenderOptions(options),
    ...asFableLoomRenderSettings(loom.renderSettings),
  };
  const settings = await getSettings();
  // Named here, not at each clip, so a changed default cannot move a started batch to another provider.
  // An exact replay takes its backend from the recording.
  if (mode !== 'exact_inputs') render.videoMode = requestedVideoBackend(settings, render);
  await flagRenderFormatMismatches(plan, episode, render);
  if (render.videoMode) addClipLengths(plan, episode, render, settings);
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
  if (plan.mode === 'exact_inputs') plan.exactInputIssues.push(...await collectExactInputIssues(episode, settings));
  plan.planningIssues.push(...imageEnvironmentIssues(render, settings));
  plan.videoIssues = render.videoMode ? videoEnvironmentIssues(render, settings) : [];
  plan.isFullyReady = plan.blockedAssetsCount === 0
    && plan.exactInputIssues.length === 0
    && plan.planningIssues.length === 0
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
    loom.universeId ? findLinkedUniverse(loom.universeId) : null,
    listVoiceProfiles(),
  ]);
  return analyzeEpisodeContinuity({
    loom,
    episode,
    universe,
    localVoiceProfiles: voiceProfiles,
  });
}
