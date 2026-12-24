/** Resolves the enabled provider explicitly selected for a Digital Twin operation, and the model that answers on it. */

import { ServerError } from '../../lib/http/serverError.js';
import { resolveEffectiveModel } from '../promptRunner.js';
import { getProviderById } from '../provider/providers.js';

export async function requireEnabledProvider(providerId) {
  const provider = await getProviderById(providerId);
  if (!provider) {
    throw new ServerError(`Provider ${providerId} not found`, { status: 404, code: 'PROVIDER_NOT_FOUND' });
  }
  if (!provider.enabled) {
    throw new ServerError(`Provider ${providerId} is disabled`, { status: 400, code: 'PROVIDER_DISABLED' });
  }
  return provider;
}

/**
 * The model a test run is stored under: the one that answers, which the provider's own arguments or default can
 * decide over the requested one. '' (a string, so older peers still read the synced history) when only the
 * provider's own program knows it.
 */
export const answeringModel = (provider, model) => resolveEffectiveModel(provider, model) ?? '';
