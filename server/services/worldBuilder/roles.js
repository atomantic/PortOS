/**
 * World Builder roles (#25618): which provider > model > effort does each job.
 *
 * What is stored is what will run: the effort is clamped to the ladder the
 * chosen model really has (`resolveCliEffort`), and cleared for a provider or
 * model with no effort control. No provider calls.
 */
import { ServerError } from '../../lib/errorHandler.js';
import { resolveCliEffort } from '../../lib/provider/providerModels.js';
import { getActiveProvider, getProviderById } from '../provider/providers.js';
import { mutateWorldProject } from './store.js';

export const AGENT_PROVIDER_TYPES = new Set(['api', 'cli', 'tui']);

async function enabledProvider(providerId) {
  const provider = providerId ? await getProviderById(providerId) : await getActiveProvider();
  if (!provider || provider.enabled === false) {
    throw new ServerError(providerId ? 'That AI provider is not enabled. Choose another one.' : 'No AI provider is active. Choose one for this role.',
      { status: 400, code: 'PROVIDER_UNAVAILABLE' });
  }
  if (!AGENT_PROVIDER_TYPES.has(provider.type)) {
    throw new ServerError(`${provider.name || provider.id} cannot run World Builder agents.`, { status: 400, code: 'PROVIDER_TYPE_UNSUPPORTED' });
  }
  return provider;
}

/** An agent as it will run: `{ providerId, model, effort }` plus the provider record. */
export async function resolveWorldAgent(input) {
  const provider = await enabledProvider(input?.providerId || null);
  const model = input?.model || null;
  return {
    provider,
    agent: { providerId: provider.id, model, effort: resolveCliEffort(input?.effort || null, provider, model || provider.defaultModel || null) },
  };
}

/** Assign or clear roles; a role not named keeps its agent. */
export async function setWorldRoles(projectId, patch) {
  const resolved = {};
  for (const [role, input] of Object.entries(patch)) {
    resolved[role] = input ? (await resolveWorldAgent(input)).agent : null;
  }
  return mutateWorldProject(projectId, (current) => {
    const roles = { ...current.roles };
    for (const [role, agent] of Object.entries(resolved)) {
      if (agent) roles[role] = agent;
      else delete roles[role];
    }
    return { ...current, roles };
  });
}
