/**
 * The one builder for a queued image render's job params: which backend, which
 * model, which Python, which cleaners. Every creative surface that puts an
 * image on the media queue goes through it, so a new backend or render setting
 * is one edit here.
 *
 * `queueableImageParams` is the whole path. A surface that needs the backend
 * before it can write its prompt (how many references fit, which size the model
 * takes) calls its two halves: `resolveQueueableImage`, then `imageJob`.
 *
 * The backend is the request's own mode when given, else the record's pin, else
 * the render target's saved default, else the install's default. Only queueable
 * backends apply, because a completion hook rides the media queue.
 */

import { ServerError } from '../../lib/errorHandler.js';
import { IMAGE_GEN_MODE, QUEUEABLE_IMAGE_MODES } from '../../lib/generationModes.js';
import { requestTakesInputImages } from '../../lib/image/imageGenCapabilities.js';
import { resolveImageCleaners } from '../../lib/image/imageCleanDefaults.js';

/** `route.noLocalModel` for a surface that refuses a render when the image catalog is empty. */
export const NO_LOCAL_IMAGE_MODEL = Object.freeze({
  message: 'No local image-gen models are registered.', status: 400, code: 'IMAGE_GEN_UNKNOWN_MODEL',
});

/**
 * A record's local model pin: its model id only when the record pinned the local
 * backend (or none). An id pinned for a cloud backend must not become a local
 * model when that backend is off and the render falls through to local (#7363).
 */
export const localPinModelId = (pin) => (!pin.mode || pin.mode === IMAGE_GEN_MODE.LOCAL ? pin.modelId : null);

function refuseBackend({ mode, exact }, resolvedMode, { what, message, status = 409, code, allowExternal = true }) {
  const substituted = (exact || mode) && resolvedMode !== mode;
  if (!substituted && QUEUEABLE_IMAGE_MODES.includes(resolvedMode) && (allowExternal || resolvedMode !== IMAGE_GEN_MODE.EXTERNAL)) return;
  const text = typeof message === 'function' ? message(resolvedMode)
    : message || `The ${mode || resolvedMode} image backend cannot render ${what}`;
  throw new ServerError(text, { status, code });
}

/**
 * The backend one surface's renders run on.
 *
 * @param {object} settings - getSettings() result
 * @param {object} route
 * @param {string|null} [route.mode] - the request's own backend; wins over every pin
 * @param {string|null} [route.model] - the request's own model
 * @param {boolean} [route.exact] - `mode` is a decision made earlier: refuse every other backend, also when `mode` is absent
 * @param {{ mode: string|null, modelId: string|null }} [route.pin] - the record's `recordRenderPin`
 * @param {string|null} [route.target] - RENDER_TARGET whose saved default applies
 * @param {string|null} [route.fallbackMode] - the backend when nothing else resolves
 * @param {boolean} [route.usableInstallFallback] - when the install's saved provider is switched off, take
 *   another enabled one; false refuses instead
 * @param {boolean} route.needsInputImages - does this render carry input images?
 * @param {string|null} [route.localModelId] - the exact local model (null = the install's). Omitted, `model`
 *   applies and then the inherited pins
 * @param {(modelCandidates: string[]) => object|undefined} [route.pickLocalModel] - the surface's own choice of
 *   local model, for one that reads the model's limits before it builds the job or that skips an unknown id
 * @param {{ message: string, status: number, code: string }} [route.noLocalModel] - refusal when no local model exists
 * @param {boolean} [route.checkLocalRuntime] - false builds a local job without checking the runtime and inputs, for
 *   a surface that still changes the params afterwards; the worker checks the finished job
 * @param {boolean} [route.savedCleaners] - false leaves the saved cleaner settings off the job
 * @param {object|null} refusal - `{ what | message, code, status, allowExternal }`: how this surface refuses a
 *   backend it cannot queue. Null skips the backend and disabled-provider checks, for a caller that made them
 * @returns {Promise<{ settings, mode, cloud, localModel, route, modelCandidates }>}
 */
export async function resolveQueueableImage(settings, route, refusal) {
  const { resolveRenderTargetConfig } = await import('./cloudProviderConfig.js');
  const { mode, cloud, modelCandidates } = resolveRenderTargetConfig(settings, route.target ?? null, {
    mode: route.mode, model: route.model, recordMode: route.pin?.mode, recordModel: route.pin?.modelId,
    fallbackMode: route.fallbackMode, usableInstallFallback: route.usableInstallFallback ?? true,
    needsInputImages: route.needsInputImages,
  });
  if (refusal) {
    refuseBackend(route, mode, refusal);
    if (cloud && !cloud.enabled) throw cloud.disabledError;
  }
  const localModel = mode === IMAGE_GEN_MODE.LOCAL && route.pickLocalModel ? route.pickLocalModel(modelCandidates) ?? null : null;
  return { settings, mode, cloud, localModel, route, modelCandidates };
}

async function selectLocalModel({ settings, localModel, route = {}, modelCandidates }, common) {
  const prepare = await import('./prepareParams.js');
  // An exact id is never replaced by the surface's pick: an unknown one is refused below.
  const chosen = route.localModelId || (localModel?.id ?? route.localModelId);
  const { pythonPath, selectedModel } = route.checkLocalRuntime === false
    ? { pythonPath: prepare.localImagePythonPath(settings), selectedModel: localModel }
    : chosen === undefined
      ? prepare.resolveLocalImageModel(settings, { ...common, modelId: route.model || common.modelId }, modelCandidates)
      : prepare.resolveLocalImageModel(settings, { ...common, modelId: chosen || undefined });
  if (!selectedModel && route.noLocalModel) {
    const { message, ...options } = route.noLocalModel;
    throw new ServerError(message, options);
  }
  return { pythonPath, selectedModel };
}

/**
 * One render's job on a resolved backend. `common` is what every backend gets
 * (prompt, size, input images, tag…); its own cleaner flags win over the saved
 * ones. A batch passes `{}` once and spreads each item over `params`.
 *
 * @returns {Promise<{ mode: string, model: string|null, localModel: object|null, params: object }>}
 */
export async function imageJob(target, common) {
  const { settings, mode, cloud, route = {} } = target;
  const shared = route.savedCleaners === false ? common : { ...common, ...resolveImageCleaners(common, settings, mode) };
  if (cloud) return { mode, model: cloud.modelId || null, localModel: null, params: { ...cloud.jobParams, ...shared } };
  if (mode === IMAGE_GEN_MODE.EXTERNAL) {
    const { externalImageJobParams } = await import('./external.js');
    return { mode, model: null, localModel: null, params: externalImageJobParams(settings, shared) };
  }
  const { pythonPath, selectedModel } = await selectLocalModel(target, common);
  const model = selectedModel?.id || null;
  return { mode, model, localModel: selectedModel || null, params: { ...shared, pythonPath, ...(model ? { modelId: model } : {}) } };
}

/** Resolve a surface's backend and build one render's job on it. `needsInputImages` follows from `common`. */
export async function queueableImageParams(settings, route, common, refusal) {
  const target = await resolveQueueableImage(settings, { needsInputImages: requestTakesInputImages(common), ...route }, refusal);
  return imageJob(target, common);
}
