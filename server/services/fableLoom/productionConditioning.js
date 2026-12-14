/** Resolves FableLoom render backends and reconstructs exact-input conditioning. */

import { basename } from 'node:path';
import { sanitizeVisualConditioning } from '../../lib/fableLoom/fableLoomPlayback.js';
import { weaveLoraTriggers } from '../../lib/loraTriggers.js';
import { prepareFableLoomImageParams } from '../imageGen/fableLoomParams.js';
import { restoreRequestInputs, unfingerprintedCanonImages } from './requestInputs.js';
import { ServerError } from '../../lib/errorHandler.js';
import { IMAGE_GEN_MODE, QUEUEABLE_IMAGE_MODES, resolveQueueImageMode } from '../imageGen/modes.js';
import { resolveRenderTargetConfig } from '../imageGen/cloudProviderConfig.js';
import { RENDER_TARGET } from '../../lib/renderTargets.js';
import { VIDEO_GEN_MODE, VIDEO_GEN_MODES, resolveVideoMode } from '../videoGen/modes.js';
import { compileFableLoomVisualRequest } from './visualConditioning.js';
import { exactRenderParameterIssues } from '../../lib/fableLoom/fableLoomProduction.js';
import { readTriggerWordsByFilename } from '../loras.js';
import { getLoom } from './records.js';

// Every FableLoom render is canon-conditioned (character, environment and predecessor
// references), and its backend is chosen before that conditioning is built, so each backend
// resolution declares input images (#23018): a derived default that takes none is skipped.
export const RENDER_NEEDS_INPUT_IMAGES = true;

const EFFECTIVE_PARAMETER_KEYS = Object.freeze([
  'width', 'height', 'numFrames', 'fps', 'steps', 'guidance', 'guidanceScale',
  'seed', 'imageStrength', 'quantize', 'effort', 'mode', 'videoMode',
  'aspectRatio', 'disableAudio', 'tiling', 'seconds',
]);

const text = (value) => (typeof value === 'string' ? value.trim() : '');

export function effectiveParameters(params = {}) {
  return Object.fromEntries(EFFECTIVE_PARAMETER_KEYS.flatMap((key) => {
    const value = params[key];
    if (typeof value === 'number' && Number.isFinite(value)) return [[key, value]];
    if (typeof value === 'boolean') return [[key, value]];
    if (typeof value === 'string' && value.trim()) return [[key, value.trim()]];
    return [];
  }));
}

const exactInputError = (message) => new ServerError(message, {
  status: 409,
  code: 'EXACT_INPUTS_REFUSED',
});

const hasOwn = (value, key) => Object.hasOwn(value, key);

export function normalizedRenderOptions(options = {}) {
  const normalized = {};
  if (hasOwn(options, 'imageMode')) {
    normalized.imageMode = QUEUEABLE_IMAGE_MODES.includes(options.imageMode) ? options.imageMode : null;
    if (normalized.imageMode && normalized.imageMode !== IMAGE_GEN_MODE.LOCAL) normalized.imageModel = null;
  }
  if (hasOwn(options, 'imageModel')) normalized.imageModel = text(options.imageModel) || null;
  if (hasOwn(options, 'videoMode')) {
    normalized.videoMode = VIDEO_GEN_MODES.includes(options.videoMode) ? options.videoMode : null;
  }
  if (hasOwn(options, 'videoModel')) normalized.videoModel = text(options.videoModel) || null;
  if (hasOwn(options, 'effort')) normalized.effort = text(options.effort) || null;
  if (normalized.imageMode && normalized.imageMode !== IMAGE_GEN_MODE.LOCAL) normalized.imageModel = null;
  if (normalized.videoMode && normalized.videoMode !== VIDEO_GEN_MODE.LOCAL) normalized.videoModel = null;
  return normalized;
}

export function renderGeometry(run, recordedConditioning = null) {
  const recorded = exactRenderParameters(run, recordedConditioning);
  return {
    width: Number.isFinite(recorded.width) ? recorded.width : run.render.width,
    height: Number.isFinite(recorded.height) ? recorded.height : run.render.height,
    aspectRatio: text(recorded.aspectRatio) || run.render.aspectRatio,
  };
}

export function exactRenderParameters(run, recordedConditioning) {
  if (run.mode !== 'exact_inputs') return {};
  const issues = exactRenderParameterIssues(recordedConditioning);
  if (issues.length) {
    throw exactInputError(`Exact-input reproduction refused: ${issues.join(' ')}`);
  }
  return effectiveParameters(recordedConditioning.render.parameters);
}

export async function loadRecordedConditioning(run, asset) {
  if (run.mode !== 'exact_inputs') return null;
  const loom = await getLoom(run.loomId);
  const episode = loom?.episodes?.find((item) => item.id === run.episodeId);
  const node = episode?.nodes?.find((item) => item.id === asset.nodeId);
  const perAsset = node?.playbackAssets?.visualConditioningByAsset || {};
  const matched = perAsset[asset.id]
    || Object.values(perAsset).find((manifest) => manifest?.assetId === asset.id)
    || (asset.existingAssetId ? perAsset[asset.existingAssetId] : null);
  return matched || node?.visualConditioning || null;
}

// Never treat a matching canon filename as proof of the bytes an older render sent.
export function unverifiableCanonMessage(manifest) {
  const missing = unfingerprintedCanonImages(manifest);
  return missing.length
    ? `Recorded canon ${missing.length === 1 ? 'image' : 'images'} ${missing.map((name) => `"${name}"`).join(', ')} ${missing.length === 1 ? 'has no content fingerprint' : 'have no content fingerprints'}; this render predates canon image verification, so use "Regenerate with current canon" instead.`
    : null;
}

function exactConditioningMismatches(recorded, current) {
  if (!recorded || !current) return ['The recorded visual conditioning could not be reconstructed.'];
  const unverifiable = unverifiableCanonMessage(recorded);
  if (unverifiable) return [unverifiable];
  recorded = sanitizeVisualConditioning(recorded);
  current = sanitizeVisualConditioning(current);
  const mismatches = [];
  if (!recorded || !current) return ['The recorded visual conditioning could not be reconstructed.'];
  if (JSON.stringify(recorded.visualProfile || null) !== JSON.stringify(current.visualProfile || null)) mismatches.push('Recorded visual profile changed.');
  const recordedCapability = recorded.capability || {};
  const currentCapability = current.capability || {};
  for (const key of ['kind', 'backend', 'modelId', 'modelRevision']) {
    if (recordedCapability[key] != null && recordedCapability[key] !== currentCapability[key]) {
      mismatches.push(`Recorded ${key} "${recordedCapability[key]}" does not match the current compiled value "${currentCapability[key] || 'unknown'}".`);
    }
  }
  for (const key of ['bindings', 'assets', 'adapters', 'temporalSourceNodeId', 'referenceImageStrengths']) {
    if (recorded[key] !== undefined && JSON.stringify(recorded[key]) !== JSON.stringify(current[key])) {
      mismatches.push(`Recorded visual conditioning ${key} changed.`);
    }
  }
  // Older Reactor manifests listed automatic exclusions that never reached the model.
  const reactorVideo = recordedCapability.kind === 'video' && recordedCapability.backend === VIDEO_GEN_MODE.REACTOR;
  for (const key of reactorVideo ? ['compiledPrompt'] : ['compiledPrompt', 'compiledNegativePrompt']) {
    if (recorded[key] !== undefined && recorded[key] !== current[key]) {
      mismatches.push(`Recorded ${key} changed.`);
    }
  }
  return mismatches;
}

export function assertExactConditioning(recorded, current) {
  const mismatches = exactConditioningMismatches(recorded, current);
  if (mismatches.length) {
    throw exactInputError(`Exact-input reproduction refused: ${mismatches.join(' ')}`);
  }
}

// A runner that applies no per-reference strength rendered the same image whatever an older manifest listed.
export function atFullStrength(recorded) {
  return Array.isArray(recorded?.referenceImageStrengths)
    ? { ...recorded, referenceImageStrengths: recorded.referenceImageStrengths.map(() => 1) } : recorded;
}

export function enrichConditioning(conditioning, job, asset) {
  if (!conditioning) return null;
  return {
    ...conditioning,
    assetId: asset.id,
    render: {
      provider: job.provider,
      modelId: job.modelId || null,
      modelRevision: job.modelRevision || conditioning.capability?.modelRevision || null,
      parameters: effectiveParameters(job.params),
    },
  };
}

export function productionTag(run, asset) {
  const tag = {
    loomId: run.loomId,
    episodeId: run.episodeId,
    nodeId: asset.nodeId,
  };
  if (asset.type === 'image') tag.role = 'image';
  if (asset.type !== 'image' && asset.role) tag.role = asset.role;
  if (asset.transitionId) tag.transitionId = asset.transitionId;
  return tag;
}

export async function loadRunLoom(run) {
  const loom = await getLoom(run.loomId);
  if (!loom) throw new ServerError('Loom not found', { status: 404, code: 'NOT_FOUND' });
  const outputByNode = new Map(run.assets
    .filter((asset) => asset.type === 'image' && asset.status === 'completed' && asset.result?.filename)
    .map((asset) => [asset.nodeId, asset.result.filename]));
  if (!outputByNode.size) return loom;
  return {
    ...loom,
    episodes: loom.episodes.map((episode) => (episode.id !== run.episodeId ? episode : {
      ...episode,
      nodes: episode.nodes.map((node) => (outputByNode.has(node.id)
        ? { ...node, image: outputByNode.get(node.id) }
        : node)),
    })),
  };
}

export function requestedImageModel(render, recordedConditioning = null) {
  return recordedConditioning?.capability?.modelId
    || render.imageModel
    || undefined;
}

/** The image backend for one FableLoom render: the recorded backend for an exact replay, else the requested one, else the install ladder. */
export function resolveImageBackend(settings, render, recordedConditioning = null) {
  const queueOptions = { needsInputImages: RENDER_NEEDS_INPUT_IMAGES };
  const recordedBackend = recordedConditioning?.capability?.backend;
  if (recordedBackend) {
    if (render.imageMode && render.imageMode !== recordedBackend) {
      throw exactInputError(`Exact-input reproduction refuses image backend "${render.imageMode}"; the recorded render used "${recordedBackend}".`);
    }
    if (!QUEUEABLE_IMAGE_MODES.includes(recordedBackend)) {
      throw exactInputError(`Exact-input reproduction cannot replay unsupported image backend "${recordedBackend}".`);
    }
    const resolvedRecorded = resolveQueueImageMode(recordedBackend, settings, queueOptions);
    if (resolvedRecorded !== recordedBackend) {
      const recordedCloud = resolveRenderTargetConfig(settings, RENDER_TARGET.FABLELOOM_PRODUCTION, {
        mode: recordedBackend, needsInputImages: RENDER_NEEDS_INPUT_IMAGES,
      }).cloud;
      throw exactInputError(recordedCloud?.disabledError?.message
        || `Exact-input reproduction cannot use recorded image backend "${recordedBackend}" on this machine.`);
    }
    return recordedBackend;
  }
  const requested = render.imageMode || (render.imageModel ? IMAGE_GEN_MODE.LOCAL : null);
  const mode = resolveQueueImageMode(requested || null, settings, queueOptions);
  if (requested && mode !== requested) {
    const requestedCloud = resolveRenderTargetConfig(settings, RENDER_TARGET.FABLELOOM_PRODUCTION, {
      mode: requested, needsInputImages: RENDER_NEEDS_INPUT_IMAGES,
    }).cloud;
    if (requestedCloud?.disabledError) throw requestedCloud.disabledError;
  }
  return mode;
}

export function resolveVideoBackend(settings, render, recordedConditioning = null) {
  const recordedBackend = recordedConditioning?.capability?.backend;
  if (recordedBackend) {
    if (render.videoMode && render.videoMode !== recordedBackend) {
      throw exactInputError(`Exact-input reproduction refuses video backend "${render.videoMode}"; the recorded render used "${recordedBackend}".`);
    }
    if (!VIDEO_GEN_MODES.includes(recordedBackend)) {
      throw exactInputError(`Exact-input reproduction cannot replay unsupported video backend "${recordedBackend}".`);
    }
    const resolvedRecorded = resolveVideoMode(recordedBackend, settings);
    if (resolvedRecorded !== recordedBackend) {
      throw exactInputError(`Exact-input reproduction cannot use recorded video backend "${recordedBackend}" on this machine.`);
    }
    return recordedBackend;
  }
  const requested = render.videoMode;
  const mode = requested ? resolveVideoMode(requested, settings) : resolveVideoMode(null, settings);
  if (requested === VIDEO_GEN_MODE.GROK && mode !== VIDEO_GEN_MODE.GROK) {
    throw new ServerError('Grok video is disabled — enable Grok in Media Gen Settings first', {
      status: 400,
      code: 'GROK_VIDEO_DISABLED',
    });
  }
  if (requested === VIDEO_GEN_MODE.FAL && mode !== VIDEO_GEN_MODE.FAL) {
    throw new ServerError('No fal.ai API key configured — set it in Settings → Credentials first', {
      status: 400,
      code: 'FAL_VIDEO_DISABLED',
    });
  }
  if (requested === VIDEO_GEN_MODE.REACTOR && mode !== VIDEO_GEN_MODE.REACTOR) {
    throw new ServerError('Reactor video is not configured — set an API key in Settings → Credentials.', { status: 400, code: 'REACTOR_NOT_CONFIGURED' });
  }
  if (requested === VIDEO_GEN_MODE.RUNWAY && mode !== VIDEO_GEN_MODE.RUNWAY) {
    throw new ServerError('No Runway API key configured — set it in Settings → Credentials first', { status: 400, code: 'RUNWAY_NOT_CONFIGURED' });
  }
  return mode;
}

export function conditionRequest(run, asset, kind, capability, sourceImagePath = null) {
  return compileFableLoomVisualRequest({
    tag: productionTag(run, asset),
    kind,
    capability,
    authoredPrompt: asset.prompt,
    sourceImagePath,
    loadLoom: () => loadRunLoom(run),
  });
}

export function isAuthoredExactReplay(run, recordedConditioning) {
  return run.mode === 'exact_inputs' && typeof recordedConditioning?.authoredPrompt === 'string';
}

// Rebuild the recorded authored request byte-for-byte; a changed input file or a
// changed adapter activation prompt refuses rather than rendering something else.
export async function replayAuthoredImageInputs(run, asset, recordedConditioning, { mode, settings, requestedModel }) {
  const replayInputs = await restoreRequestInputs(recordedConditioning);
  if (replayInputs.error) throw exactInputError(`Exact-input reproduction refused: ${replayInputs.error}`);
  const params = {
    fableLoom: productionTag(run, asset),
    prompt: recordedConditioning.authoredPrompt,
    negativePrompt: recordedConditioning.authoredNegativePrompt,
    modelId: requestedModel,
    cloudModel: recordedConditioning.capability.modelId,
    referenceImagePaths: replayInputs.refs,
    referenceImageStrengths: replayInputs.strengths,
    loraPaths: replayInputs.adapters,
    loraScales: replayInputs.scales,
    ...(replayInputs.init ? { initImagePath: replayInputs.init } : {}),
    ...(replayInputs.initStrength != null ? { initImageStrength: replayInputs.initStrength } : {}),
    ...(hasOwn(recordedConditioning, 'visualProfileOverride')
      ? { visualProfileOverride: recordedConditioning.visualProfileOverride } : {}),
  };
  const conditioned = await prepareFableLoomImageParams({ params, mode, settings });
  if (typeof recordedConditioning.renderedPrompt === 'string' && mode === IMAGE_GEN_MODE.LOCAL) {
    const names = [...conditioned.loraFilenames, ...conditioned.loraPaths];
    const words = await readTriggerWordsByFilename(names);
    const sent = weaveLoraTriggers(conditioned.prompt, names.map(name => words[basename(name)])).prompt;
    if (sent !== recordedConditioning.renderedPrompt) throw exactInputError('Exact-input reproduction refused: the recorded adapter activation prompt changed.');
  }
  return { replayInputs, conditioned };
}
