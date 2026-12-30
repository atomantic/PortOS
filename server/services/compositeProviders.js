/**
 * COMPOSITE provider resolution (#7564, epic #7561): turning a
 * `<harness>.<method>@<service-slug>[+<bootstrap-slug>]` id into the executable
 * record every run path already consumes — through the same seam it resolves a
 * preset id today (`getProviderById`), so `{ providerId, model, effort }`
 * selections keep their shape.
 *
 * A composite is materialized on every resolve from three live inputs and is
 * NEVER persisted: the harness registry (code), the service instance (an
 * `ai_connections` row addressed by slug) and settings (harness enablement,
 * bootstrap apps). Disabling the harness or the service makes it ineligible;
 * re-enabling restores it, with nothing to migrate.
 *
 * Every refusal has a reason (`describeCompositeProvider`), so a saved
 * selection that names an ineligible composite stays VISIBLE with its reason
 * rather than being substituted — never a silent swap onto another provider.
 *
 * The credential rides the record exactly as a preset's does: a `field`
 * credential is attached NON-enumerably (the `attachGatewaySiblingKey`
 * discipline, so a spread/JSON round-trip drops it), and an env-borne one
 * sits in `envVars` under a name listed in `secretEnvVars`, which every
 * client-facing sanitizer redacts. The record's `id` is the composite itself,
 * so a status/readiness lookup keyed on it answers for the composition.
 *
 * Settings-only and local I/O only: nothing here probes a binary or contacts a
 * provider (AGENTS.md "No cold-bootstrap LLM calls").
 */

import { parseProviderRef } from '../lib/provider/providerRef.js';
import { isDerivedPreset } from '../lib/provider/providerGraphRecords.js';
import { PROVIDER_HARNESSES, harnessById, isCompatible } from '../lib/provider/providerHarnesses.js';
import { materializeRouteOutcome, routeClassificationFields } from '../lib/provider/providerRouteRecipes.js';
import { bootstrapInputFor } from '../lib/provider/providerPresets.js';
import { applyServicePlanFilter, instanceForConnection } from '../lib/provider/providerServiceInstances.js';
import { effortLevelsForProvider } from '../lib/provider/providerModels.js';
import { listCredentialBootstraps, presentCredentialBootstraps } from './credentialBootstrapApps.js';
import { harnessEnablementFrom, harnessSettingsRevision, listHarnessEnablement } from './harnessEnablement.js';
import { findConnectionByRef, providerGraphEnabled } from './provider/providerGraph.js';
import { readGraph } from './provider/providerGraphStore.js';
import { isManagedSplashConnection, listServices } from './provider/providerServices.js';
import { peekProviderRuntimeStatuses } from './provider/providerRuntimeInstaller.js';
import { getSettings } from './settings.js';
import { createSingleFlight } from '../lib/singleFlight.js';

/**
 * Short TTL on the graph read. The hot path is an N-way failure storm — each
 * failing run re-resolves its provider — and a composite lookup would otherwise
 * be three SELECTs each time. Human-paced edits to a service arrive on the next
 * tick; the materialized record itself is keyed on the row's revision below.
 */
const GRAPH_SNAPSHOT_TTL_MS = 1000;
let graphSnapshot = null;
let graphSnapshotAt = -Infinity;
// One read per cold window even when N callers miss it together.
const graphReads = createSingleFlight();

/**
 * id → { key, outcome } — one entry per composite, replaced when its inputs
 * move. The key is the graph snapshot's timestamp plus the settings revision:
 * a service edit lands on the next snapshot, a settings save bumps the
 * revision, and a warm hit costs no I/O at all.
 */
const materialized = new Map();

/** Drop every cached derivation. Exported for tests and for a caller that just changed a service row. */
export function invalidateCompositeCache() {
  graphSnapshot = null;
  graphSnapshotAt = -Infinity;
  materialized.clear();
}

async function graphWithinTtl() {
  if (graphSnapshot && Date.now() - graphSnapshotAt < GRAPH_SNAPSHOT_TTL_MS) return graphSnapshot;
  return graphReads.run('graph', async () => {
    graphSnapshot = await readGraph();
    graphSnapshotAt = Date.now();
    return graphSnapshot;
  });
}

/**
 * The parts a (harness, method, service, bootstrap) tuple names, or the reason
 * one of them does not resolve — shared by the composite resolver and the
 * preset save (#7565), so both refuse the same input with the same code.
 * Enablement is NOT checked here: a stored preset on a switched-off harness is
 * still editable, while a composite on one is not runnable.
 *
 * @returns {{harness: object, connection: object, instance: object, bootstrap: object|null, code: null, reason: null}
 *   | {harness: null, connection: null, instance: null, bootstrap: null, code: string, reason: string}}
 */
export function resolveCompositeParts({ harnessId, method, serviceSlug, bootstrapSlug = null }, { graph, bootstraps, env = process.env }) {
  const refuse = (code, reason) => ({ harness: null, connection: null, instance: null, bootstrap: null, code, reason });
  const harness = harnessById(harnessId);
  if (!harness) return refuse('harness-unknown', `No harness "${harnessId}"`);
  if (!harness.modes.includes(method)) return refuse('method-unsupported', `${harness.label} has no ${method} mode`);
  const connection = findConnectionByRef(graph, serviceSlug);
  if (!connection || connection.slug !== serviceSlug) return refuse('service-unknown', `No service is addressed as "${serviceSlug}"`);
  const instance = instanceForConnection(connection, env);
  if (!instance) return refuse('service-undefined', `Service "${serviceSlug}" has no definition this build composes onto`);
  let bootstrap = null;
  if (bootstrapSlug) {
    const app = bootstraps?.[bootstrapSlug];
    if (!app) return refuse('bootstrap-unknown', `No credential bootstrap app is addressed as "${bootstrapSlug}"`);
    bootstrap = bootstrapInputFor(bootstrapSlug, app);
  }
  return { harness, connection, instance, bootstrap, code: null, reason: null };
}

/** The models a composed route lists, and the one a run with no model pick gets. */
function composedModels(connection, instance) {
  const pinnedFree = instance.definition.id === 'openai-compatible' && Boolean(instance.trustedEndpointOrigin) && instance.plan === 'free';
  const models = pinnedFree && connection.catalog?.state !== 'known'
    ? [] : applyServicePlanFilter(instance.definition, instance.plan, connection.catalog?.models || []);
  // No model pin unless the selection pairs one; the catalog's first entry
  // is the default — mirroring a record with no `defaultModel`, whose runs
  // take the first of `models` today. A trusted free endpoint pins nothing.
  return { models, defaultModel: pinnedFree ? null : models[0] ?? null };
}

/**
 * Resolve, with the reason for a refusal. Pure over its inputs so the tests
 * pin the policy without a store: the graph, the settings and the bootstrap
 * table arrive as data.
 *
 * @param {string} id
 * @param {{graph: {connections: object[]}, settings: object, bootstraps: object, runtimes?: object, env?: object}} inputs
 * @returns {{record: object|null, code: string|null, reason: string|null, parts: object|null}}
 */
export function materializeComposite(id, { graph, settings, bootstraps, runtimes = undefined, env = process.env }) {
  const ref = parseProviderRef(id);
  if (ref?.kind !== 'composite') return { record: null, code: 'not-composite', reason: `"${id}" is not a composite provider id`, parts: null };
  const parts = { harnessId: ref.harnessId, method: ref.method, serviceSlug: ref.serviceSlug, bootstrapSlug: ref.bootstrapSlug };
  const refuse = (code, reason) => ({ record: null, code, reason, parts });

  const harness = harnessById(ref.harnessId);
  if (!harness) return refuse('harness-unknown', `No harness "${ref.harnessId}"`);
  const enablement = harnessEnablementFrom(ref.harnessId, { settings, runtimes });
  if (!enablement?.enabled) {
    return refuse('harness-disabled', `${harness.label} is ${enablement?.source === 'setting' ? 'switched off' : 'not detected on this machine'}`);
  }
  const resolved = resolveCompositeParts(parts, { graph, bootstraps, env });
  if (resolved.code) return refuse(resolved.code, resolved.reason);
  const { connection, instance, bootstrap } = resolved;
  if (connection.enabled === false) return refuse('service-disabled', `Service "${ref.serviceSlug}" is switched off`);
  if (!isCompatible(harness, instance)) return refuse('incompatible', `${harness.label} cannot be pointed at ${instance.definition.label}`);

  const { models, defaultModel } = composedModels(connection, instance);
  const { record, error } = materializeRouteOutcome({
    harness,
    method: ref.method,
    serviceInstance: instance,
    bootstrap,
    providerId: id,
    name: `${harness.label} · ${connection.label || instance.definition.label}`,
    selection: { model: defaultModel },
    overrides: { models: [...models] },
  });
  // A refusal is a REASON on this composite, not a failure of the lookup: the
  // caller asked "is this runnable?", and "no, because…" is the answer.
  if (error) return refuse(error.code, error.message);
  return { record: withHiddenCredential(record), code: null, reason: null, parts };
}

/**
 * Move a `field` credential off the enumerable surface. Same discipline as
 * `attachGatewaySiblingKey`: a spread or JSON round-trip drops it, and every
 * caller that clones a record for execution already re-carries it.
 */
function withHiddenCredential(record) {
  if (!Object.hasOwn(record, 'apiKey')) return record;
  const { apiKey, ...rest } = record;
  if (apiKey) Object.defineProperty(rest, 'apiKey', { value: apiKey, enumerable: false, configurable: true });
  return rest;
}

/**
 * The full verdict for a composite id, from live inputs. `eligible: false`
 * carries the code and reason a picker shows beside a saved selection.
 *
 * @param {string} id
 * @returns {Promise<{id: string, eligible: boolean, code: string|null, reason: string|null, parts: object|null, record: object|null}>}
 */
export async function describeCompositeProvider(id) {
  const ref = parseProviderRef(id);
  if (ref?.kind !== 'composite') {
    return { id, eligible: false, code: 'not-composite', reason: `"${id}" is not a composite provider id`, parts: null, record: null };
  }
  if (!providerGraphEnabled()) {
    return { id, eligible: false, code: 'graph-unavailable', reason: 'Service instances are unavailable on this install', parts: null, record: null };
  }
  const graph = await graphWithinTtl();
  const key = `${graphSnapshotAt}|${harnessSettingsRevision()}`;
  const cached = materialized.get(id);
  if (cached && cached.key === key) return { id, ...cached.outcome };
  const [settings, bootstraps] = await Promise.all([getSettings(), listCredentialBootstraps()]);
  const { record, code, reason, parts } = materializeComposite(id, { graph, settings, bootstraps, runtimes: peekProviderRuntimeStatuses() });
  const outcome = { eligible: record !== null, code, reason, parts, record };
  materialized.set(id, { key, outcome });
  return { id, ...outcome };
}

/**
 * The host resolver the toolkit calls from `getProviderById` for a composite
 * id (`createProviderService({ resolveCompositeProvider })`). `null` for
 * anything that is not runnable right now — the toolkit then answers exactly
 * as it does for an unknown preset id, and the caller's existing "provider not
 * found / using active provider" path names it.
 *
 * @param {string} id
 * @returns {Promise<object|null>}
 */
export async function resolveCompositeProvider(id) {
  return (await describeCompositeProvider(id)).record;
}

const SPLASH_SERVICE_SLUG_RE = /^splash-(\d+)$/;

/**
 * Enforce managed Splash service availability and ownership on a stored
 * derived preset at read/execution resolution time without mutating
 * `data/providers.json`.
 *
 * When a Splash slot is removed, Splash is uninstalled, or a managed
 * `splash-<port>` row is edited or replaced by a non-managed connection,
 * projecting `enabled: false` and `unavailableReason` here ensures direct
 * preset execution (`getProviderById`, `getActiveProvider`,
 * `resolveProviderAndModel`, preflight) refuses to run against the stale
 * loopback endpoint. Unrelated ordinary presets whose service slug happens
 * to match `splash-<port>` (without `splashBacked: true`) are left untouched.
 * Once the managed Splash service is re-enabled on that port, the preset is
 * automatically restored (respecting any manual `enabled: false` saved by
 * the user on the preset itself).
 *
 * @param {object} record
 * @returns {Promise<object>}
 */
export async function resolveDerivedProviderAvailability(record) {
  if (!record || typeof record !== 'object' || !isDerivedPreset(record)) return record;
  if (record.splashBacked !== true || !providerGraphEnabled()) return record;
  const match = typeof record.serviceId === 'string' ? SPLASH_SERVICE_SLUG_RE.exec(record.serviceId) : null;
  if (!match) return record;
  const expectedPort = Number(match[1]);
  if (!Number.isInteger(expectedPort) || expectedPort <= 0) return record;
  const graph = await graphWithinTtl();
  const connection = findConnectionByRef(graph, record.serviceId);
  const isManaged = isManagedSplashConnection(connection, expectedPort);
  if (isManaged && connection.enabled !== false) return record;
  const unavailableReason = !connection
    ? `Splash service "${record.serviceId}" is no longer configured.`
    : !isManaged
      ? `Service "${record.serviceId}" is no longer a PortOS-managed Splash instance.`
      : `Splash service "${record.serviceId}" is disabled or its instance was removed.`;
  const next = { ...record, enabled: false, unavailableReason };
  const key = Object.getOwnPropertyDescriptor(record, 'apiKey');
  if (key && !key.enumerable) Object.defineProperty(next, 'apiKey', key);
  return next;
}

/**
 * A providers map with every composite among `ids` materialized into it, for
 * the toolkit's `getFallbackProvider` — which reads its candidates off the map
 * and applies the caller's `allowedModes` to each. So a composite is admitted
 * as a fallback under exactly the mode policy every stored candidate meets
 * (#6368), and never otherwise.
 *
 * @param {Record<string, object>} providersMap — mutated and returned
 * @param {Array<string|null|undefined>} ids
 */
export async function withCompositeCandidates(providersMap, ids) {
  for (const id of ids) {
    if (typeof id !== 'string' || providersMap[id] || parseProviderRef(id)?.kind !== 'composite') continue;
    const record = await resolveCompositeProvider(id);
    if (record) providersMap[id] = record;
  }
  return providersMap;
}

/**
 * The ladder a harness accepts, read through the same function every route uses.
 * `models` is the catalog the ladder is narrowed against: Antigravity publishes
 * one entry per rung (`<base>-low|medium|high`), so `effortLevelsForProvider`
 * needs the surrounding catalog to tell which rungs a model actually offers.
 * Omitting it collapsed every per-model ladder onto the harness default.
 * `backend` is the service's `routeClassificationFields`: OpenCode and direct
 * API have a ladder only on a marked backend.
 */
const harnessEffortLevels = (harness, model = null, models = [], backend = {}) => effortLevelsForProvider(
  { ...backend, harnessId: harness.id, command: harness.recipe?.command ?? null, type: harness.modes[0], models },
  model,
);

const sameLadder = (a, b) => a === b || (Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((rung, i) => rung === b[i]));

/** `{ model: ladder }` for only the models whose ladder differs from `base`. */
const narrowedLadders = (harness, base, models, backend) => Object.fromEntries(models
  .map((model) => [model, harnessEffortLevels(harness, model, models, backend)])
  .filter(([, ladder]) => !sameLadder(ladder, base)));

/** One (harness, service) pairing's ladders; `default` is for a run with no model pick. */
function serviceEffortLevels(harness, { connection, instance }) {
  const { models, defaultModel } = composedModels(connection, instance);
  const backend = routeClassificationFields(harness, instance);
  const base = harnessEffortLevels(harness, defaultModel, models, backend);
  return { default: base, byModel: narrowedLadders(harness, base, models, backend) };
}

/**
 * The composition catalog (`GET /api/providers/catalog`): every axis a picker
 * composes over, derived from cache and settings only — harness detection is
 * the runtime probe's cache, services are the graph rows, presets are the
 * stored records the caller hands in already sanitized.
 *
 * @param {{presets?: object[]}} [input]
 */
export async function buildProviderCatalog({ presets = [] } = {}) {
  const graphEnabled = providerGraphEnabled();
  const graph = graphEnabled ? await graphWithinTtl() : { connections: [] };
  const [harnesses, bootstraps, services] = await Promise.all([
    listHarnessEnablement(),
    listCredentialBootstraps(),
    graphEnabled ? listServices({ graph }).then((result) => result.services) : [],
  ]);
  const instances = graph.connections.map((connection) => ({ connection, instance: instanceForConnection(connection) }))
    .filter(({ instance }) => instance !== null);

  // One compatibility pass, read by both the slug map and the per-model ladders.
  const compatible = new Map(PROVIDER_HARNESSES.map((harness) => [harness.id, instances.filter(({ instance }) => isCompatible(harness, instance))]));
  const compatibility = Object.fromEntries([...compatible].map(([harnessId, rows]) => [harnessId, rows.map(({ instance }) => instance.slug)]));
  const effortLevels = Object.fromEntries(PROVIDER_HARNESSES.map((harness) => [harness.id, harnessEffortLevels(harness)]));
  // Per-model ladders, only where a model narrows or widens the harness's own
  // (Codex's Ultra-capable models, Antigravity's per-model rungs): every
  // catalog model of a compatible service, keyed under the harness.
  const effortLevelsByModel = Object.fromEntries(PROVIDER_HARNESSES.map((harness) => {
    const models = new Set(compatible.get(harness.id)
      .flatMap(({ connection, instance }) => applyServicePlanFilter(instance.definition, instance.plan, connection.catalog?.models || [])));
    return [harness.id, narrowedLadders(harness, effortLevels[harness.id], [...models])];
  }));
  // The two maps above carry no backend, so they are null for OpenCode and
  // direct API; a composed route's exact ladder is here. They stay for older clients.
  const effortLevelsByService = Object.fromEntries(PROVIDER_HARNESSES.map((harness) => [harness.id,
    Object.fromEntries(compatible.get(harness.id).map((row) => [row.instance.slug, serviceEffortLevels(harness, row)])),
  ]));

  return {
    harnesses,
    services,
    bootstraps: presentCredentialBootstraps(bootstraps),
    compatibility,
    effortLevels,
    effortLevelsByModel,
    effortLevelsByService,
    presets,
  };
}
