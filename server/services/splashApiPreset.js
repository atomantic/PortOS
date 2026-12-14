/** Reuse only the built-in Direct API route to the local Splash daemon. */
import { SPLASH_MODEL, SPLASH_MODELS, SPLASH_ORIGIN } from '../lib/splashRuntime.js';
import { isLocalInstanceHost } from '../lib/localEndpoint.js';
import { effectiveModelAccess, providerConfiguredModels, scopeModelsByAccess } from '../lib/aiToolkit/internal/modelAccess.js';
import { ServerError } from '../lib/errorHandler.js';
import { getProviderById, updateProvider } from './provider/providers.js';

export const SPLASH_API_PRESET_ID = 'splash';

export function isSplashApiPreset(provider) {
  if (provider?.id !== SPLASH_API_PRESET_ID || provider.type !== 'api' || provider.executionSourceProviderId) return false;
  try {
    const endpoint = new URL(provider.endpoint);
    const origin = new URL(SPLASH_ORIGIN);
    return isLocalInstanceHost(endpoint.hostname) && endpoint.protocol === origin.protocol
      && endpoint.port === origin.port && endpoint.pathname.replace(/\/$/, '') === '/v1'
      && !endpoint.search && !endpoint.hash && !endpoint.username && !endpoint.password;
  } catch {
    return false;
  }
}

function splashPresetOffersModel(provider, id) {
  const listed = Array.isArray(provider?.models) ? provider.models : [];
  if (listed.length && !listed.includes(id) && provider.defaultModel !== id) return false;
  return scopeModelsByAccess([id], effectiveModelAccess(provider), {
    keep: providerConfiguredModels(provider),
  }).length > 0;
}

export function splashPresetOffersInkling(provider) {
  return splashPresetOffersModel(provider, SPLASH_MODEL);
}

export async function enableSplashApiPreset(requiredModel = null) {
  const eligible = (provider) => isSplashApiPreset(provider) && SPLASH_MODELS.some(({ id }) =>
    (!requiredModel || id === requiredModel) && splashPresetOffersModel(provider, id));
  const provider = await getProviderById(SPLASH_API_PRESET_ID);
  if (!eligible(provider)) return null;
  if (provider.enabled === true) return provider;
  return updateProvider(SPLASH_API_PRESET_ID, { enabled: true }, {
    assertCatalog: (records) => {
      const current = records.find(record => record.id === SPLASH_API_PRESET_ID);
      if (!eligible(current)) {
        throw new ServerError('The Splash API preset changed. Review it in Providers.', { status: 409, code: 'SPLASH_PRESET_CHANGED' });
      }
    },
  });
}
