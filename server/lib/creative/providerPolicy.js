/**
 * Classifies every creative provider as local-free or paid, and resolves which class a run may dispatch.
 *
 * Local runtimes and services already on the user's plan (Codex, LTX, Grok Build and Grok Imagine,
 * Gemini in the signed-in browser, local music engines) are local-free. Metered upstream APIs
 * (Suno, fal, Higgsfield, Runway, and other paid APIs, including the xAI API) are paid.
 * A provider's declared `servicePlan` wins over inference: `free`, `local`, and `subscription`
 * are local-free, and `paid` is paid. An unrecognized provider fails closed as paid.
 */

import { ServerError } from '../errorHandler.js';
import { isLoopbackEndpoint, isPrivateNetworkEndpoint } from '../localEndpoint.js';
import { MEDIA_BACKEND_BILLING } from '../generationModes.js';
import { hasLocalRuntimeMarker } from '../aiToolkit/internal/localRuntimeMarkers.js';
import { SERVICE_DEFINITIONS, serviceDefinitionById, serviceDefinitionForLocalRuntime } from '../serviceDefinitions.js';
import {
  CREATIVE_PROVIDER_LOCAL_FREE,
  CREATIVE_PROVIDER_PAID,
  CREATIVE_PROVIDER_POLICIES,
  CREATIVE_PROVIDER_POLICY_DEFAULT,
} from '../codeAnimation/benchmarkParams.js';

export {
  CREATIVE_PROVIDER_LOCAL_FREE,
  CREATIVE_PROVIDER_PAID,
  CREATIVE_PROVIDER_POLICIES,
  CREATIVE_PROVIDER_POLICY_DEFAULT,
};

// Local music sidecars plus Gemini Create music on the user's Google account.
// `suno` is not one of those engines. A parity test pins this list to ENGINES.
export const LOCAL_MUSIC_ENGINE_IDS = Object.freeze([
  'musicgen', 'audioldm2', 'acestep', 'acestep15', 'minimax-music3', 'minimax-music3-mlx', 'gemini-web',
]);
export const PAID_MUSIC_ENGINE_IDS = Object.freeze(['suno']);

// Binary basename → service definition. Subscription harnesses are the user's plan;
// `kimi` is an API-key service. Kept beside SERVICE_DEFINITIONS so a new harness
// command is a one-line alias plus the parity test.
const COMMAND_SERVICE_ID = Object.freeze({
  claude: 'claude-subscription',
  codex: 'codex-subscription',
  grok: 'grok-build',
  agy: 'antigravity',
  cursor: 'cursor',
  'cursor-agent': 'cursor',
  kimi: 'kimi',
});

const LOCAL_FREE_FAMILIES = new Set(['local', 'subscription']);

const commandBasename = (command) => {
  if (typeof command !== 'string' || !command.trim()) return '';
  return command.trim().split(/[/\\]/).pop().toLowerCase();
};

const familyClass = (family) => (LOCAL_FREE_FAMILIES.has(family) ? CREATIVE_PROVIDER_LOCAL_FREE : CREATIVE_PROVIDER_PAID);

const serviceForEndpoint = (endpoint) => {
  if (typeof endpoint !== 'string' || !endpoint.trim()) return null;
  let href;
  try {
    href = new URL(endpoint).href.replace(/\/$/, '');
  } catch {
    return null;
  }
  for (const definition of SERVICE_DEFINITIONS) {
    for (const transport of Object.values(definition.transports || {})) {
      const base = transport?.defaultBaseUrl;
      if (typeof base !== 'string' || !base) continue;
      const normalized = base.replace(/\/$/, '');
      if (href === normalized || href.startsWith(`${normalized}/`)) return definition;
    }
  }
  return null;
};

const usesBedrock = (provider) => {
  const flag = provider?.envVars?.CLAUDE_CODE_USE_BEDROCK;
  return flag === '1' || flag === 1 || flag === true;
};

/**
 * @param {object|null|undefined} provider a persisted LLM provider record
 * @returns {'local-free'|'paid'}
 */
export function classifyLlmProvider(provider) {
  if (!provider || typeof provider !== 'object') return CREATIVE_PROVIDER_PAID;
  if (provider.servicePlan === 'paid') return CREATIVE_PROVIDER_PAID;
  if (provider.servicePlan === 'free' || provider.servicePlan === 'local' || provider.servicePlan === 'subscription') {
    return CREATIVE_PROVIDER_LOCAL_FREE;
  }
  if (hasLocalRuntimeMarker(provider)) return CREATIVE_PROVIDER_LOCAL_FREE;
  if (typeof provider.endpoint === 'string' && (isLoopbackEndpoint(provider.endpoint) || isPrivateNetworkEndpoint(provider.endpoint))) {
    return CREATIVE_PROVIDER_LOCAL_FREE;
  }
  if (usesBedrock(provider)) return CREATIVE_PROVIDER_PAID;
  const gatewayId = typeof provider.gatewayBacked === 'string'
    ? provider.gatewayBacked
    : (provider.orcarouterBacked === true ? 'orcarouter' : (typeof provider.serviceId === 'string' ? provider.serviceId : ''));
  const gateway = gatewayId ? serviceDefinitionById(gatewayId) : null;
  if (gateway) return familyClass(gateway.family);
  const byId = typeof provider.id === 'string' ? serviceDefinitionById(provider.id) : null;
  if (byId) return familyClass(byId.family);
  const byEndpoint = serviceForEndpoint(provider.endpoint);
  if (byEndpoint) return familyClass(byEndpoint.family);
  const commandService = serviceDefinitionById(COMMAND_SERVICE_ID[commandBasename(provider.command)] || '');
  if (commandService) return familyClass(commandService.family);
  if (provider.type === 'cli' || provider.type === 'tui') return CREATIVE_PROVIDER_LOCAL_FREE;
  return CREATIVE_PROVIDER_PAID;
}

/** @param {string} id media-queue mode (`local`, `fal`, `grok`, …) */
export function classifyMediaBackend(id) {
  const row = MEDIA_BACKEND_BILLING.find((backend) => backend.id === id);
  if (!row) return CREATIVE_PROVIDER_PAID;
  return row.metered ? CREATIVE_PROVIDER_PAID : CREATIVE_PROVIDER_LOCAL_FREE;
}

/** @param {string} id music engine id, including `suno` */
export function classifyMusicEngine(id) {
  if (PAID_MUSIC_ENGINE_IDS.includes(id)) return CREATIVE_PROVIDER_PAID;
  if (LOCAL_MUSIC_ENGINE_IDS.includes(id)) return CREATIVE_PROVIDER_LOCAL_FREE;
  return CREATIVE_PROVIDER_PAID;
}

/**
 * @param {{ kind: 'llm'|'media'|'music'|'runtime', id?: string, provider?: object }} subject
 * @returns {'local-free'|'paid'}
 */
export function classifyCreativeProvider(subject) {
  if (!subject || typeof subject !== 'object') return CREATIVE_PROVIDER_PAID;
  if (subject.kind === 'media') return classifyMediaBackend(subject.id);
  if (subject.kind === 'music') return classifyMusicEngine(subject.id);
  if (subject.kind === 'runtime') return serviceDefinitionForLocalRuntime(subject.id) ? CREATIVE_PROVIDER_LOCAL_FREE : CREATIVE_PROVIDER_PAID;
  return classifyLlmProvider(subject.provider || { id: subject.id, type: 'api' });
}

/** The classification table: media backends, music engines, and service definitions. */
export function creativeProviderCatalog() {
  return {
    media: MEDIA_BACKEND_BILLING.map((row) => ({ id: row.id, label: row.label, class: classifyMediaBackend(row.id) })),
    music: [
      ...LOCAL_MUSIC_ENGINE_IDS.map((id) => ({ id, class: CREATIVE_PROVIDER_LOCAL_FREE })),
      ...PAID_MUSIC_ENGINE_IDS.map((id) => ({ id, class: CREATIVE_PROVIDER_PAID })),
    ],
    services: SERVICE_DEFINITIONS.map((definition) => ({
      id: definition.id,
      family: definition.family,
      class: familyClass(definition.family),
    })),
  };
}

/**
 * Per-run override, then the stored install policy, then local-free.
 * An unknown value is a 400. An empty override falls through.
 */
export function resolveCreativeProviderPolicy({ override, stored } = {}) {
  const pick = (value) => {
    if (value == null || value === '') return null;
    if (!CREATIVE_PROVIDER_POLICIES.includes(value)) {
      throw new ServerError(`Provider policy must be ${CREATIVE_PROVIDER_POLICIES.join(' or ')}`, {
        status: 400,
        code: 'INVALID_PROVIDER_POLICY',
      });
    }
    return value;
  };
  return pick(override) || pick(stored) || CREATIVE_PROVIDER_POLICY_DEFAULT;
}

const subjectLabel = (subject, cost) => {
  if (subject?.kind === 'llm') return subject.provider?.name || subject.provider?.id || subject.id || 'that provider';
  return subject?.id || cost;
};

/**
 * Refuse a paid provider when the run's policy is local-free.
 * `allow-paid` accepts every class. Returns the class either way.
 */
export function assertCreativeProviderAllowed(subject, policy) {
  const resolved = resolveCreativeProviderPolicy({ override: policy });
  const cost = classifyCreativeProvider(subject);
  if (resolved === CREATIVE_PROVIDER_LOCAL_FREE && cost === CREATIVE_PROVIDER_PAID) {
    const name = subjectLabel(subject, cost);
    throw new ServerError(
      `${name} is a paid provider. This run may use only local and plan services (Codex, LTX, Grok on your plan, local models). Change the creative provider policy, or set this run to allow paid providers.`,
      { status: 403, code: 'PROVIDER_POLICY', context: { provider: name, class: cost, policy: resolved } },
    );
  }
  return { policy: resolved, class: cost };
}
