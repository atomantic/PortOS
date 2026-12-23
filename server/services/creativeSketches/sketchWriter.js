/** Resolve the AI provider that writes a commission's sketch set, or refuse one that needs tools or an operator. */
import { ServerError } from '../../lib/errorHandler.js';
import { isMoaProvider } from '../../lib/provider/providerTypes.js';
import { isAuthoringOneShotProvider } from '../../lib/provider/providerVendors.js';
import { normalizePersistentMindProfile } from '../../lib/persistent/persistentMindProfile.js';

// The commission's own provider, else the Persistent Mind's, else the active one. A set runs with
// nobody at the keyboard, so only a provider that can answer once without tools may write it.
export async function resolveSketchWriter(assignment) {
  const [{ assertProvider, resolveProviderAndModel }, { getConfig }] = await Promise.all([
    import('../promptRunner.js'), import('../cos/cosState.js'),
  ]);
  let choice = assignment?.providerId ? assignment : null;
  if (!choice) {
    const mind = normalizePersistentMindProfile((await getConfig())?.persistentMindProfile);
    if (mind.enabled && mind.providerId) choice = mind;
  }
  const { provider, selectedModel } = await resolveProviderAndModel({ providerId: choice?.providerId, model: choice?.model || undefined });
  assertProvider(provider, { message: 'Choose an AI provider to write the sketches.', status: 400, code: 'SKETCH_WRITER' });
  if (!isAuthoringOneShotProvider(provider) && !isMoaProvider(provider)) {
    throw new ServerError(`${provider.name || provider.id} cannot write without tools, so it cannot make sketches on a schedule. Choose an API provider, or a CLI that can run without tools, for this commission.`,
      { status: 400, code: 'SKETCH_WRITER' });
  }
  return { provider, model: selectedModel, effort: choice?.effort || undefined };
}
