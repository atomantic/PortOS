/** Resolves FableLoom render backends and compiles each asset's visual conditioning. */

import { ServerError } from '../../lib/errorHandler.js';
import { IMAGE_GEN_MODE, QUEUEABLE_IMAGE_MODES, resolveQueueImageMode } from '../imageGen/modes.js';
import { resolveRenderTargetConfig } from '../imageGen/cloudProviderConfig.js';
import { RENDER_TARGET } from '../../lib/renderTargets.js';
import { assertVideoBackendUsable } from '../videoGen/backendPin.js';
import { defaultVideoModelId } from '../videoGen/local.js';
import { VIDEO_GEN_MODE, VIDEO_GEN_MODES, defaultVideoMode } from '../videoGen/modes.js';
import { compileFableLoomVisualRequest } from './visualConditioning.js';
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
  // What the scene had when this was planned. The save keeps anything the user put there since.
  tag.replaces = asset.existingAssetId || null;
  return tag;
}

/** The story as it is now. An image this run made stands in only where the scene still has none. */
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
        ? { ...node, image: node.image || outputByNode.get(node.id) }
        : node)),
    })),
  };
}

/** The image backend for one FableLoom render: the requested one, else the install ladder. */
export function resolveImageBackend(settings, render) {
  const queueOptions = { needsInputImages: RENDER_NEEDS_INPUT_IMAGES };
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

/** The video backend a render asks for: its own pick, then local when it names a local model, then the install default. */
export const requestedVideoBackend = (settings, render) => render.videoMode
  || (render.videoModel ? VIDEO_GEN_MODE.LOCAL : defaultVideoMode(settings));

export const requestedLocalVideoModelId = (settings, render) => render.videoModel
  || settings.videoGen?.defaultModelId
  || defaultVideoModelId();

/** The video backend for one FableLoom render: the requested one, or a refusal when it cannot run here. */
export function resolveVideoBackend(settings, render) {
  const backend = requestedVideoBackend(settings, render);
  assertVideoBackendUsable(settings, backend);
  return backend;
}

export function conditionRequest(run, asset, kind, capability, { sourceImagePath = null, clipSeconds = null } = {}) {
  return compileFableLoomVisualRequest({
    tag: productionTag(run, asset),
    kind,
    capability,
    authoredPrompt: asset.prompt,
    sourceImagePath,
    clipSeconds,
    loadLoom: () => loadRunLoom(run),
  });
}
