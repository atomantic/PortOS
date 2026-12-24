/**
 * World Builder roles (#25618): which provider > model > effort does each job.
 *
 * What is stored is what will run: the effort is clamped to the ladder the
 * chosen model really has (`resolveCliEffort`), and cleared for a provider or
 * model with no effort control. No provider calls.
 */
import { ServerError } from '../../lib/errorHandler.js';
import { canReviewImages } from '../../lib/image/imageReviewProviders.js';
import { resolveCliEffort } from '../../lib/provider/providerModels.js';
import { isAuthoringOneShotProvider } from '../../lib/provider/providerVendors.js';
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

/**
 * Roles that run now read untrusted material (imported reference images, a
 * model's findings, saved style text) and answer in JSON, so they run one-shot with no
 * host-writing tool: the reviewer must see images that way (a vision API,
 * Codex in its read-only sandbox, or Claude Code / Grok with only their read
 * tool), the concept designer and editor must run tool-free or read-only. The same tests back the
 * providers route's `imageReview` / `authoringOneShot` flags the pickers filter on.
 */
const ROLE_CAPABILITY = {
  concept: { job: 'design concepts', allowed: isAuthoringOneShotProvider, needs: 'run without host tools (an API provider, or a tool-free or read-only CLI)' },
  modeler: { job: 'build models', allowed: canReviewImages, needs: 'look at images without host tools (a vision API, Codex, Claude Code or Grok); it answers with the model script' },
  rigger: { job: 'rig models', allowed: canReviewImages, needs: 'look at images without host tools (a vision API, Codex, Claude Code or Grok); it answers with the model script' },
  assembler: { job: 'lay out the scene', allowed: canReviewImages, needs: 'look at images without host tools (a vision API, Codex, Claude Code or Grok); it answers with the layout as data' },
  animator: { job: 'animate the scene', allowed: isAuthoringOneShotProvider, needs: 'run without host tools (an API provider, or a tool-free or read-only CLI); it answers with the beats as data' },
  director: { job: 'direct the scene', allowed: isAuthoringOneShotProvider, needs: 'run without host tools (an API provider, or a tool-free or read-only CLI); it answers with the shots and lights as data' },
  reviewer: { job: 'review renders and images', allowed: canReviewImages, needs: 'look at images without host tools (a vision API, Codex, Claude Code or Grok)' },
  editor: { job: 'act on reviews', allowed: isAuthoringOneShotProvider, needs: 'run without host tools (an API provider, or a tool-free or read-only CLI)' },
};

/** Refuse a provider that cannot do this role's job safely. */
export function assertRoleCapable(role, provider) {
  const capability = ROLE_CAPABILITY[role];
  if (!capability || capability.allowed(provider)) return;
  throw new ServerError(`${provider.name || provider.id} cannot ${capability.job}: it must ${capability.needs}.`,
    { status: 400, code: 'PROVIDER_ROLE_UNSUPPORTED' });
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
    if (!input) {
      resolved[role] = null;
      continue;
    }
    const { provider, agent } = await resolveWorldAgent(input);
    assertRoleCapable(role, provider);
    resolved[role] = agent;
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
