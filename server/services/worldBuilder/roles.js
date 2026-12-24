/**
 * World Builder roles (#25618): which provider > model > effort does each job.
 *
 * Every run takes its agent from `resolveRoleAgent`: the run's own choice, the
 * job's, the world's one agent, then the active provider. PortOS picks no other
 * (#26467): `describeAgents` suggests one, and nothing runs on it until a person
 * takes it. What is stored is what will run: the effort is clamped to the ladder
 * the chosen model really has (`resolveCliEffort`), and cleared for a provider or
 * model with no effort control. No provider calls.
 */
import { ServerError } from '../../lib/errorHandler.js';
import { canReviewImages } from '../../lib/image/imageReviewProviders.js';
import { localRuntimeKind } from '../../lib/modelPinMembership.js';
import { harnessForProvider } from '../../lib/provider/providerHarnesses.js';
import { resolveCliEffort, resolveCliModel } from '../../lib/provider/providerModels.js';
import { isAuthoringOneShotProvider } from '../../lib/provider/providerVendors.js';
import { WORLD_ROLES } from '../../lib/worldBuilder/worldRoles.js';
import { resolveEffectiveModel } from '../promptRunner.js';
import { getAllProviders, getProviderById } from '../provider/providers.js';
import { listWorldProjectRecords, mutateWorldProject } from './store.js';

/**
 * Runs read untrusted material (imported reference images, a model's findings,
 * saved style text) and answer in JSON, so they run one-shot with no
 * host-writing tool: an agent that looks at images must see them that way, and
 * the others must run tool-free or read-only. The providers route reports the
 * same tests under these names, and the pickers filter on them.
 */
const CAPABILITIES = {
  imageReview: { allowed: canReviewImages, needs: 'look at images without host tools (a vision API, Codex, Claude Code or Grok)' },
  authoringOneShot: { allowed: isAuthoringOneShotProvider, needs: 'run without host tools (an API provider, or a tool-free or read-only CLI)' },
};
const capabilityOf = (role) => CAPABILITIES[WORLD_ROLES[role].capability];
const JOBS = Object.keys(WORLD_ROLES);
const jobName = (role) => `"${WORLD_ROLES[role].label}"`;
const providerName = (provider) => provider.name || provider.id;

const isOn = (provider) => Boolean(provider) && provider.enabled !== false;
const canDo = (role, provider) => isOn(provider) && capabilityOf(role).allowed(provider);
const refusal = (code, message) => new ServerError(message, { status: 400, code });

/** The provider's agent as it will run: a blank model is the provider's own, and the effort fits the model. */
const agentOn = (provider, { model, effort } = {}) => ({
  providerId: provider.id,
  model: model || null,
  effort: resolveCliEffort(effort || null, provider, model || provider.defaultModel || null),
});

/** Refuse a provider a person chose for `use` that is gone or switched off. */
function requireOn(provider, use) {
  if (isOn(provider)) return;
  throw refusal('PROVIDER_UNAVAILABLE', provider
    ? `${providerName(provider)}, the AI chosen for ${use}, is switched off. Turn it on in AI Providers or choose another one.`
    : `The AI chosen for ${use} no longer exists. Choose another one.`);
}

/** The agent a person chose for one job. It is refused, never swapped, when it cannot do the job. */
function chosenAgent(role, provider, input) {
  requireOn(provider, jobName(role));
  if (!canDo(role, provider)) {
    throw refusal('PROVIDER_ROLE_UNSUPPORTED', `${providerName(provider)} cannot do ${jobName(role)}: it must ${capabilityOf(role).needs}. Choose another AI for it.`);
  }
  return agentOn(provider, input);
}

async function pickRoleAgent(project, role, override, { providers, activeProvider }) {
  // The list has no custom combination; only a read by id resolves one.
  const find = async (id) => providers.find((provider) => provider.id === id) || getProviderById(id);
  const own = override || project.roles[role];
  if (own) {
    const provider = await find(own.providerId);
    return { provider, agent: chosenAgent(role, provider, own), source: override ? 'run' : 'role' };
  }
  if (project.agent) {
    const provider = await find(project.agent.providerId);
    requireOn(provider, 'every job');
    if (canDo(role, provider)) return { provider, agent: agentOn(provider, project.agent), source: 'world' };
  }
  const active = providers.find((provider) => provider.id === activeProvider);
  if (canDo(role, active)) return { provider: active, agent: agentOn(active), source: 'active' };
  throw refusal('PROVIDER_ROLE_UNSUPPORTED', isOn(active)
    ? `${providerName(active)}, the active provider, cannot do ${jobName(role)}: it must ${capabilityOf(role).needs}.`
    : `No AI is chosen for ${jobName(role)}, and no provider is active.`);
}

/**
 * What PortOS knows of an agent's eyes: 'supported', 'unsupported' or 'unknown'. A provider that can be shown
 * pictures may run a model that cannot read them.
 */
async function eyesOf({ provider, agent }) {
  const { resolvePersistentMindImageCapability } = await import('../persistent/persistentMindImageCapability.js');
  return (await resolvePersistentMindImageCapability({ provider, model: agent.model })).status;
}

/** Whether this agent can look at pictures without host tools, as far as PortOS knows. */
export const seesPictures = async (picked) => canReviewImages(picked.provider) && await eyesOf(picked) === 'supported';

/** Who does a job in this world: `{ provider, agent, source }`, or a refusal. `override` is the run's own choice. */
export async function resolveRoleAgent(project, role, override = null) {
  const picked = await pickRoleAgent(project, role, override, await getAllProviders());
  // The list leaves out a key the provider inherits from its gateway; a run needs it.
  const resolved = { ...picked, provider: await getProviderById(picked.provider.id) };
  if (WORLD_ROLES[role].capability === 'imageReview' && await eyesOf(resolved) === 'unsupported') {
    const { model, providerName: name } = describeAgent(resolved);
    throw refusal('PROVIDER_ROLE_UNSUPPORTED', `${model}, the model ${name} would run, cannot look at pictures, and ${jobName(role)} has to. Choose another model for it.`);
  }
  return resolved;
}

function describeAgent({ provider, agent, source }) {
  const model = resolveCliModel(resolveEffectiveModel(provider, agent.model));
  return {
    providerId: provider.id, providerName: providerName(provider), model,
    effort: agent.effort || resolveCliEffort(provider.effort, provider, model), source,
  };
}

/** The agent chosen last for a world, or null when it is switched off since. */
export async function lastWorldAgent() {
  const agent = (await listWorldProjectRecords()).find((project) => project.agent)?.agent;
  return agent && isOn(await getProviderById(agent.providerId)) ? agent : null;
}

/** An agent that can do every job, to offer: the last one chosen, else the active provider's vendor first and a model on this machine last. */
async function suggestAgent({ providers, activeProvider }) {
  const last = await lastWorldAgent();
  if (last) return last;
  const active = providers.find((provider) => provider.id === activeProvider);
  const vendor = isOn(active) && harnessForProvider(active);
  const rank = (provider) => {
    const local = localRuntimeKind(provider);
    if (vendor && harnessForProvider(provider) === vendor && local === localRuntimeKind(active)) return 0;
    return local ? 2 : 1;
  };
  // A copy of a provider with launch options of its own is left for a person to find.
  const [best] = providers.filter((p) => JOBS.every((role) => canDo(role, p)) && !p.executionSourceProviderId && !p.executionSelectionRoot)
    .sort((a, b) => rank(a) - rank(b));
  return best ? agentOn(best) : null;
}

/**
 * `{ agents, suggestedAgent }`: who does each job now, with the model and effort
 * that will run (null when only the provider knows), or `{ error }` for a job
 * nobody can do; then an agent to offer for every job. A provider list that
 * cannot be read is that error too, so this never fails the project read.
 */
export async function describeAgents(project) {
  const catalog = getAllProviders();
  const describe = async (role) => describeAgent(await pickRoleAgent(project, role, null, await catalog));
  const agents = Object.fromEntries(await Promise.all(JOBS.map(async (role) => (
    [role, await describe(role).catch((error) => ({ error: error.message }))]))));
  const blocked = JOBS.some((role) => agents[role].error);
  return { agents, suggestedAgent: blocked ? await catalog.then(suggestAgent).catch(() => null) : null };
}

/** The world's agent for every job, as stored; refused only when it can do none of them. */
export async function resolveWorldAgent(input) {
  const provider = await getProviderById(input.providerId);
  requireOn(provider, 'every job');
  if (!JOBS.some((role) => canDo(role, provider))) {
    throw refusal('PROVIDER_ROLE_UNSUPPORTED', `${providerName(provider)} can do none of World Builder's jobs: it must ${CAPABILITIES.authoringOneShot.needs}. Choose another AI.`);
  }
  return agentOn(provider, input);
}

/** Assign or clear roles; a role not named keeps its agent. */
export async function setWorldRoles(projectId, patch) {
  const resolved = {};
  for (const [role, input] of Object.entries(patch)) {
    resolved[role] = input ? chosenAgent(role, await getProviderById(input.providerId), input) : null;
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
