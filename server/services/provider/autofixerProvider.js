/** Validate Autofixer pins against the stored provider registry. */
import { getAllProviders } from './providers.js';
import { isAutofixerProvider } from '../../lib/provider/providerOneShotArgs.js';
import { ServerError } from '../../lib/errorHandler.js';

export async function assertAutofixerProvider(providerId) {
  if (!providerId) return;
  // The standalone Autofixer can only look up a stored ID, not a transient composite.
  const { providers } = await getAllProviders();
  if (!isAutofixerProvider(providers.find(provider => provider.id === providerId))) {
    throw new ServerError('Autofixer requires an enabled Claude Code or Codex CLI provider.', {
      status: 400, code: 'VALIDATION_ERROR',
    });
  }
}
