/** Resolves the enabled provider explicitly selected for a Digital Twin operation. */

import { ServerError } from '../../lib/http/serverError.js';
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
