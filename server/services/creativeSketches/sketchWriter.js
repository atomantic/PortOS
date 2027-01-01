/** Resolve the AI model that writes a commission's sketch set, or refuse one that needs tools or an operator. */
import { ServerError } from '../../lib/errorHandler.js';
import { PROVIDERS_PAGE_BREADCRUMB } from '../../lib/navManifest.js';
import { isLocalOnlyModel } from '../../lib/provider/localOnlyModel.js';
import { isMoaProvider } from '../../lib/provider/providerTypes.js';
import { isAuthoringOneShotProvider } from '../../lib/provider/providerVendors.js';
import { normalizePersistentMindProfile } from '../../lib/persistent/persistentMindProfile.js';

export const NO_LOCAL_WRITER = 'SKETCH_NO_LOCAL_MODEL';

/**
 * The model of a commission without one. A set sends the owner's notes, ideas and taste out every
 * day, so only the owner's own pick may take them off this machine: the Persistent Mind's model when
 * it is local, else the active provider's, else the first local provider that has a model.
 */
async function resolveLocalWriter({ resolveEffectiveModel }) {
  const [{ getActiveProvider, getProviderById, listProviders }, { getConfig }] = await Promise.all([
    import('../provider/providers.js'), import('../cos/cosState.js'),
  ]);
  const [providers, active, config] = await Promise.all([listProviders(), getActiveProvider(), getConfig()]);
  const mind = normalizePersistentMindProfile(config?.persistentMindProfile);
  // By id, not the saved list: a "Custom combination" the Mind picked is not saved there. A failed lookup is no candidate.
  const mindProvider = mind.enabled ? await getProviderById(mind.providerId).catch(() => null) : null;
  const candidates = [
    ...(mind.enabled ? [{ provider: mindProvider, model: mind.model, effort: mind.effort }] : []),
    ...[active, ...providers].map(provider => ({ provider })),
  ];
  for (const { provider, model, effort } of candidates) {
    if (!provider || provider.enabled === false) continue;
    const effective = resolveEffectiveModel(provider, model);
    if (isLocalOnlyModel(provider, effective)) return { provider, model: effective, effort: effort || undefined };
  }
  throw new ServerError(`This commission has no AI model of its own, so its prompts are written by a local model, and none is set up. Choose an AI model on the commission, or enable a local API provider in ${PROVIDERS_PAGE_BREADCRUMB}.`,
    { status: 409, code: NO_LOCAL_WRITER });
}

/** What the form says about that default: `{ provider, model }`, or `{ reason }` when no set can run on it. */
export async function describeLocalWriter() {
  try {
    const { provider, model } = await resolveSketchWriter(null);
    return { provider: provider.name || provider.id, model };
  } catch (err) {
    if (err.code !== NO_LOCAL_WRITER) throw err;
    return { reason: err.message };
  }
}

// A set runs with nobody at the keyboard, so only a provider that can answer once without tools may write it.
export async function resolveSketchWriter(assignment) {
  const promptRunner = await import('../promptRunner.js');
  if (!assignment?.providerId) return resolveLocalWriter(promptRunner);
  const { provider, selectedModel } = await promptRunner.resolveProviderAndModel({ providerId: assignment.providerId, model: assignment.model || undefined });
  promptRunner.assertProvider(provider, { message: 'Choose an AI model to write the sketches.', status: 400, code: 'SKETCH_WRITER' });
  if (!isAuthoringOneShotProvider(provider) && !isMoaProvider(provider)) {
    throw new ServerError(`${provider.name || provider.id} cannot write without tools, so it cannot run this commission on a schedule. Choose an API provider, or a CLI that can run without tools, for this commission.`,
      { status: 400, code: 'SKETCH_WRITER' });
  }
  return { provider, model: selectedModel, effort: assignment.effort || undefined };
}
