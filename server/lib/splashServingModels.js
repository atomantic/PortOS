/** Read-only projection of the model IDs actually advertised by a local Splash endpoint. */
import { isLocalInstanceHost } from './localEndpoint.js';
import { isVitestRunner, usesInstallSidecars } from './runtimeEnv.js';
import { SPLASH_ORIGIN, collapseSplashModelAliases, splashLocalFileId } from './splashRuntime.js';
import { bareLocalModelId, getOpencodeLocalProviderNamespace, parseOpencodeConfigContent } from './provider/providerModels.js';
import { applyModelAccess, effectiveModelAccess, scopeModelsByAccess } from './aiToolkit/internal/modelAccess.js';
import { createSingleFlight } from './singleFlight.js';

const flights = createSingleFlight();

// Only an operator-configured, marked loopback provider can select the origin.
// Reject credentials, non-HTTP schemes, paths other than /v1, and redirects.
export function splashServingOrigin(provider) {
  if (provider?.splashBacked !== true) return null;
  const config = getOpencodeLocalProviderNamespace(provider) === 'splash'
    ? parseOpencodeConfigContent(provider.envVars?.OPENCODE_CONFIG_CONTENT)?.provider?.splash?.options?.baseURL : null;
  const endpoint = provider.envVars?.ANTHROPIC_BASE_URL || config || provider.endpoint || SPLASH_ORIGIN;
  try {
    const url = new URL(endpoint);
    if (!isLocalInstanceHost(url.hostname) || url.protocol !== 'http:' || url.username || url.password
      || url.search || url.hash || !['/', '/v1', '/v1/'].includes(url.pathname)) return null;
    return url.origin;
  } catch { return null; }
}

export function readSplashServingModels(origin) {
  if (!origin || isVitestRunner() || !usesInstallSidecars()) return Promise.resolve(null);
  return flights.run(origin, async () => {
    const response = await fetch(`${origin}/v1/models`, {
      redirect: 'error', signal: AbortSignal.timeout(1500),
    }).catch(() => null);
    if (!response?.ok) {
      await response?.body?.cancel().catch(() => {});
      return null;
    }
    const body = await response.json().catch(() => null);
    if (!Array.isArray(body?.data)) return null;
    return [...new Set(body.data.filter(row => row?.owned_by === 'splash' && typeof row.id === 'string' && row.id).map(row => row.id))];
  });
}

export async function scopeSplashServingModels(provider, readModels = readSplashServingModels, readLocalModels) {
  const origin = splashServingOrigin(provider);
  if (!origin || provider.enabled === false) return provider;
  const scoped = applyModelAccess(provider);
  const served = await readModels(origin);
  const configured = scoped.modelCatalog || provider.models || [];
  const allowed = scopeModelsByAccess(served || [], effectiveModelAccess(provider));
  // Keep the stored catalog separate even when the process is stopped. A
  // refreshed catalog may name a model no longer loaded; serving is authoritative.
  const preferred = bareLocalModelId(provider.defaultModel, 'splash');
  const models = collapseSplashModelAliases(allowed, preferred);
  const result = {
    ...scoped, models, modelCatalog: configured,
    splashServing: { available: served !== null, models: allowed },
  };
  // Only disclose labels for files actually served and allowed on this endpoint.
  if (readLocalModels && allowed.some(splashLocalFileId)) {
    const ids = new Set(allowed.map(splashLocalFileId));
    const candidates = await readLocalModels();
    if (candidates) {
      result.splashServing.localLabels = Object.fromEntries(candidates
        .filter(model => model.prepared && ids.has(model.id))
        .map(model => [model.id, model.label]));
    }
  }
  if (Object.hasOwn(provider, "apiKey") && !Object.prototype.propertyIsEnumerable.call(provider, "apiKey")) {
    Object.defineProperty(result, "apiKey", Object.getOwnPropertyDescriptor(provider, "apiKey"));
  }
  return result;
}

export function scopeSplashServingList(providers, readLocalModels) {
  return Promise.all((providers || []).map(provider => scopeSplashServingModels(provider, readSplashServingModels, readLocalModels)));
}
