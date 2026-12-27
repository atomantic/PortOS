/** Probes the local Splash HTTP server for readiness, served model, context window and vision support. */

import { isLocalInstanceHost } from './localEndpoint.js';
import { ISOLATED_SIDECARS_REASON, usesInstallSidecars } from './runtimeEnv.js';
import { SPLASH_COMPANION_ORIGIN, SPLASH_MODEL, SPLASH_ORIGIN } from './splashRuntime.js';
import { createSingleFlight } from './singleFlight.js';

const splashProbeFlight = createSingleFlight();
const AMBIGUOUS_READY_STATUSES = new Set([401, 403, 408, 429]);

function isValidModelEntry(item) {
  return typeof item?.id === 'string' && item.id.trim().length > 0
    && typeof item?.owned_by === 'string' && item.owned_by.trim().length > 0;
}

export function isLocalSplashProvider(provider) {
  if (provider?.splashBacked !== true) return false;
  const raw = String(provider.envVars?.ANTHROPIC_BASE_URL || provider.endpoint || '').trim();
  if (!raw) return true;
  try { return isLocalInstanceHost(new URL(raw).hostname); } catch { return false; }
}

function modelVisionCapability(model) {
  if (typeof model?.vision === 'boolean') return model.vision;
  if (Array.isArray(model?.input_modalities)) return model.input_modalities.includes('image');
  return undefined;
}

async function probeSplashEndpointOnce(expectedModel, origin, includeModels) {
  if (!usesInstallSidecars()) return { state: 'unavailable', reason: ISOLATED_SIDECARS_REASON };
  const probe = (path) => fetch(`${origin}${path}`, {
    redirect: 'error',
    signal: AbortSignal.timeout(1500),
  }).catch(() => null);

  // Do not infer readiness from a model listing alone: Splash exposes that
  // route even when its engine is recovering.
  const ready = await probe('/ready');
  let readiness = null;
  if (ready) {
    try {
      readiness = await ready.json();
    } catch (error) {
      // Mid-body timeout/abort is indeterminate rather than a non-JSON unrelated response.
      if (!(error instanceof SyntaxError)) return { state: 'missing' };
    }
  }
  if (ready?.status === 503 && readiness?.status === 'unavailable') return { state: 'not-ready' };
  if (ready?.ok && readiness?.status === 'ready') {
    const listing = await probe('/v1/models');
    if (!listing || !listing.ok) {
      if (listing) await listing.body?.cancel().catch(() => null);
      return { state: 'not-ready' };
    }
    const body = await listing.json().catch(() => null);
    if (!Array.isArray(body?.data)) return { state: 'not-ready' };
    const models = body.data.filter((item) => isValidModelEntry(item) && item.owned_by === 'splash');
    const model = models.find((item) => item.id === expectedModel) ?? models[0];
    if (model) {
      const window = [model.max_model_len, model.context_length].find((value) => Number.isSafeInteger(value) && value > 0);
      const vision = modelVisionCapability(model);
      return {
        state: 'external',
        model: model.id,
        ...(window && { servedContextWindow: window }),
        ...(typeof vision === 'boolean' && { vision }),
        ...(includeModels && { models: models.map(item => ({ id: item.id, vision: modelVisionCapability(item) })) }),
      };
    }
    if (body.data.length > 0 && body.data.every(isValidModelEntry)) return { state: 'unrecognized' };
    return { state: 'not-ready' };
  }
  if (ready) {
    if (ready.status >= 500 || AMBIGUOUS_READY_STATUSES.has(ready.status)) return { state: 'unrecognized', indeterminate: true };
    return { state: 'unrecognized' };
  }
  return { state: 'missing' };
}

export function probeSplashEndpoint(expectedModel = SPLASH_MODEL, { companion = false, port, includeModels = false } = {}) {
  const origin = Number.isInteger(port) ? `http://127.0.0.1:${port}` : companion ? SPLASH_COMPANION_ORIGIN : SPLASH_ORIGIN;
  return splashProbeFlight.run(`${origin}/${expectedModel}/${includeModels}`, () => probeSplashEndpointOnce(expectedModel, origin, includeModels));
}
