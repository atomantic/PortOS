import { firstCompatibleBinding, harnessById } from '../../lib/provider/providerHarnesses.js';
import { tuiArgsForCliRecord } from '../../lib/provider/providerModePairing.js';
import { materializeRouteOutcome } from '../../lib/provider/providerRouteRecipes.js';
import { resolveServiceInstance } from '../../lib/serviceDefinitions.js';
import { splashServiceSlug } from '../../lib/splashRuntime.js';
import { listHarnessEnablement } from '../harnessEnablement.js';
import { isDeepStrictEqual } from 'node:util';
import { ServerError } from '../../lib/errorHandler.js';
import { requireToolkit } from '../../lib/aiToolkitState.js';
import { isDerivedPreset } from '../../lib/provider/providerGraphRecords.js';
import { effortLevelsForProvider } from '../../lib/provider/providerModels.js';
import { listedModels, materializeDerivedPreset, refusedDerivedEdits, repairCopiedTuiMethod } from '../../lib/provider/providerPresets.js';
import { isCompositeProviderId, PRESET_ONLY_MESSAGE } from '../../lib/provider/providerRef.js';
import { allocateServiceSlug } from '../../lib/provider/providerServiceInstances.js';
import { listCredentialBootstraps } from '../credentialBootstrapApps.js';
import { describeCompositeProvider, resolveCompositeParts } from '../compositeProviders.js';
import { findConnectionByRef, providerGraphEnabled, reconcileProviderGraph, requireProviderGraph } from './providerGraph.js';
import { readGraph } from './providerGraphStore.js';
import { isManagedSplashConnection } from './providerServices.js';

/**
 * PRESET orchestration (#7565, epic #7561): the store-backed half of
 * `lib/provider/providerPresets.js`.
 *
 *   - `materializeStoredPreset` — what `POST /api/providers` and `PUT
 *     /api/providers/:id` hand the toolkit for a DERIVED preset: the record
 *     with its connection-owned values re-derived from the service instance it
 *     names, and a direct edit to one of those values refused with a pointer
 *     at the service.
 *   - `createPresetFromComposite` — "Save as preset": a composite id the
 *     resolver already judges runnable becomes a stored record, enabled, with
 *     the selection's model and effort as its defaults.
 *   - `derivePreset` — "Convert to derived preset" for one legacy record: the
 *     same fixpoint rule the boot backfill applies, on demand.
 *
 * Every write lands in `data/providers.json` through the toolkit, so an older
 * release executes a derived preset exactly as any record. Local I/O only;
 * nothing here contacts a provider.
 */

const providerService = () => requireToolkit().services.providers;

/**
 * The harness, instance and bootstrap a derived record names — resolved by
 * the same lookup a composite id goes through, so a name nothing answers to
 * is the same 400 (`service-unknown`, `bootstrap-unknown`, …) either way.
 */
async function presetInputs(record) {
  requireProviderGraph();
  const [graph, bootstraps] = await Promise.all([readGraph(), listCredentialBootstraps()]);
  const resolved = resolveCompositeParts(
    { harnessId: record.harnessId, method: record.method, serviceSlug: record.serviceId, bootstrapSlug: record.credentialBootstrapId ?? null },
    { graph, bootstraps },
  );
  if (resolved.code) throw new ServerError(resolved.reason, { status: 400, code: resolved.code });
  return resolved;
}

/**
 * The record a save stores for a derived preset.
 *
 * `candidate` is the stored record with the client's updates already merged
 * (secrets restored); `updates` is the patch itself, so a connection-owned
 * value the client MOVED is refused while one it merely echoed back is not.
 * A `models` edit on a derived preset is read as a narrowing of the service
 * catalog rather than refused: which of the catalog a preset offers is the
 * preset's own choice.
 *
 * @param {object} candidate
 * @param {{updates?: object, previous?: object}} [options]
 * @returns {Promise<object>} the record to hand `createProvider` / `updateProvider`
 */
export async function materializeStoredPreset(candidate, { updates = {}, previous = null } = {}) {
  const record = previous?.type === 'tui' && !Object.hasOwn(updates, 'method')
    ? repairCopiedTuiMethod({ ...candidate, method: candidate.method ?? candidate.type })
    : { ...candidate, method: candidate.method ?? candidate.type };
  const { harness, connection, instance, bootstrap } = await presetInputs(record);
  const listed = listedModels(instance, connection.catalog);
  // An editor Save echoes the stored list back; only a CHANGED list is a
  // narrowing. And a narrowing keeps ids the catalog does not list yet
  // (`derivedPresetModels` filters them at derivation) — dropping them here
  // turned a stale instance catalog into a permanent one-model preset.
  if (Array.isArray(updates.models) && listed.length > 0
    && !(previous && isDeepStrictEqual(updates.models, previous.models))) {
    const chosen = new Set(updates.models);
    record.catalogNarrowing = listed.every((model) => chosen.has(model)) ? null : [...chosen];
  }
  const { record: derived, error, ownedEnvNames } = materializeDerivedPreset({
    record, harness, instance, catalog: connection.catalog, bootstrap,
  });
  if (error) throw new ServerError(error.message, { status: 400, code: error.code });
  const refused = refusedDerivedEdits(updates, derived, ownedEnvNames, previous);
  if (refused.length > 0) {
    throw new ServerError(
      `${refused.join(', ')} ${refused.length === 1 ? 'is' : 'are'} derived from service "${record.serviceId}"; edit the service (PATCH /api/providers/services/${record.serviceId}) instead`,
      { status: 400, code: 'PRESET_FIELD_DERIVED', context: { fields: refused, serviceId: record.serviceId } },
    );
  }
  // Never persist transient read-only availability projections back to providers.json.
  delete derived.unavailableReason;
  if (!Object.hasOwn(updates, 'enabled') && previous?.unavailableReason) {
    delete derived.enabled;
  }
  return derived;
}

/** A readable, free record id for a composite: `pi-tui-nvidia-nim-free`, `claude-cli-anthropic-corp-auth`, suffixed when taken. */
const mintPresetId = (parts, taken) =>
  allocateServiceSlug([parts.harnessId, parts.method, parts.serviceSlug, parts.bootstrapSlug].filter(Boolean).join('-'), taken);

// Build the preset record from an authoritative, lock-held Splash target whose
// derived service has already been synced under the config generation guard.
async function buildSplashPresetVerdict(target, { harnessId, method, model }) {
  const harnesses = await listHarnessEnablement();
  const harness = harnesses.find(item => item.id === harnessId);
  if (!harness?.enabled) throw new ServerError('Enable this harness before saving a preset.', { status: 400, code: 'harness-disabled' });
  const origin = `http://127.0.0.1:${target.port}`;
  const serviceSlug = splashServiceSlug(target.port);
  let linkedToGraph = false;
  if (providerGraphEnabled()) {
    const graph = await readGraph();
    const existing = findConnectionByRef(graph, serviceSlug);
    if (!isManagedSplashConnection(existing, target.port)) {
      if (existing) {
        throw new ServerError(
          `Cannot save a Splash preset for port ${target.port} because service "${serviceSlug}" is already used by another connection ("${existing.label || existing.id}"). Rename or remove that service, or move this Splash instance to a different port.`,
          { status: 409, code: 'SPLASH_SERVICE_SLUG_CONFLICT', context: { serviceSlug, port: target.port, conflictingServiceId: existing.id } },
        );
      }
      throw new ServerError(
        `Managed Splash service "${serviceSlug}" is unavailable in the provider graph. Check the Splash instance configuration and try again.`,
        { status: 409, code: 'SPLASH_SERVICE_UNAVAILABLE', context: { serviceSlug, port: target.port } },
      );
    }
    if (existing.enabled === false) {
      throw new ServerError(
        `Managed Splash service "${serviceSlug}" is disabled in the provider graph. Check the Splash instance configuration and try again.`,
        { status: 409, code: 'SPLASH_SERVICE_UNAVAILABLE', context: { serviceSlug, port: target.port } },
      );
    }
    linkedToGraph = true;
  }
  const binding = firstCompatibleBinding(harnessId, resolveServiceInstance('splash'));
  const { record, error } = materializeRouteOutcome({
    harness: harnessId, method, name: `${target.name} · ${harness.label}`,
    serviceInstance: {
      definitionId: 'splash', slug: serviceSlug,
      transports: { openai: { baseUrl: `${origin}/v1` }, anthropic: { baseUrl: origin } },
      credentials: binding?.credential?.required ? { apiKey: 'splash' } : {},
    },
    selection: { model }, overrides: { models: [model], timeout: 900000 },
  });
  if (error) throw new ServerError(error.message, { status: 400, code: error.code });
  if (!linkedToGraph) {
    delete record.serviceId;
    delete record.harnessId;
    delete record.method;
  }
  if (harnessId === 'claude' || harnessId === 'opencode') record.harnessContext = { followRuntime: true };
  if (harnessId === 'claude') Object.assign(record.envVars, {
    ANTHROPIC_MODEL: model, ANTHROPIC_DEFAULT_OPUS_MODEL: model, ANTHROPIC_DEFAULT_SONNET_MODEL: model,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: model, ANTHROPIC_SMALL_FAST_MODEL: model, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  });
  return { eligible: true, record, parts: { harnessId, method, serviceSlug } };
}

async function persistPresetFromVerdict(verdict, input) {
  const { compositeId, id, name, model, effort, executionOptions, bothModes } = input;
  if (!verdict.eligible) throw new ServerError(verdict.reason, { status: 400, code: verdict.code });
  const { record, parts } = verdict;
  const { providers } = await providerService().getAllProviders();
  const taken = new Set(providers.map((provider) => provider.id));
  if (id && taken.has(id)) throw new ServerError(`Provider "${id}" already exists`, { status: 409, code: 'PRESET_ID_TAKEN' });
  const harness = harnessById(parts.harnessId);
  const recipe = harness?.recipe;
  if (bothModes) {
    if (parts.method !== 'cli' || !recipe?.modes.tui || !harness.modes.includes('tui')) {
      throw new ServerError('Choose a harness with both CLI and TUI modes.', { status: 400, code: 'PRESET_PAIR_UNSUPPORTED' });
    }
    for (const provider of providers) if (provider.id.endsWith('-tui')) taken.add(provider.id.slice(0, -4));
    if (id && (taken.has(id) || id.endsWith('-tui') || id.length > 76)) {
      throw new ServerError('Choose a free preset ID with room for the TUI suffix.', { status: 409, code: 'PRESET_ID_TAKEN' });
    }
  }
  const defaultModel = model ?? record.defaultModel ?? null;
  if (model && record.models.length > 0 && !record.models.includes(model)) {
    throw new ServerError(`${parts.serviceSlug} lists no model "${model}"`, { status: 400, code: 'PRESET_MODEL_UNKNOWN' });
  }
  if (effort) {
    const levels = effortLevelsForProvider(record, defaultModel);
    if (!levels || !levels.includes(effort)) {
      throw new ServerError(levels ? `This preset accepts effort ${levels.join(', ')}` : 'This preset\'s harness takes no effort setting',
        { status: 400, code: 'PRESET_EFFORT_UNSUPPORTED' });
    }
  }
  const body = {
    ...record,
    // The composite's key rides non-enumerably; a stored preset carries it as any record does.
    apiKey: record.apiKey ?? '',
    id: id ?? mintPresetId(parts, taken),
    name: name ?? record.name,
    defaultModel,
    ...(effort ? { effort } : {}),
    ...(executionOptions ? { executionOptions } : {}),
    ...(parts.bootstrapSlug ? { credentialBootstrapId: parts.bootstrapSlug } : {}),
  };
  delete body.servicePlan;
  if (bothModes) {
    // Keep endpoint arguments (for example Pi's --provider) after the interactive argv.
    const tui = recipe.modes.tui;
    const args = tuiArgsForCliRecord(record, harness);
    const [primary, companion] = await providerService().createProviderModes({ ...body, modes: { cli: {}, tui: { ...tui, args } } });
    console.log(`🔗 Saved ${compositeId || parts.serviceSlug} as paired presets ${primary.id}, ${companion?.id ?? 'none'}`);
    return companion ? { ...primary, companion } : primary;
  }
  const created = await providerService().createProvider(body);
  console.log(`🔗 Saved ${compositeId || parts.serviceSlug} as preset ${created.id}`);
  return created;
}

/**
 * "Save as preset": store the record a composite id resolves to.
 *
 * The resolver's verdict is the gate — an ineligible composite is a 400 with
 * the same code and reason a picker shows beside it, never a stored record
 * that cannot run. The stored record is the composite's materialization
 * (so it spawns with the identical argv and env) plus the caller's model and
 * effort as its defaults and the `+<bootstrap>` suffix as its
 * `credentialBootstrapId`; a later save re-derives it like any derived preset.
 *
 * @param {object} input - Validated composite or saved Splash target, optionally paired across CLI and TUI.
 * @returns {Promise<object>} the created record
 */
export async function createPresetFromComposite(input) {
  if (input.splashPort) {
    const { withSplashPresetTarget } = await import('../splashServerManager.js');
    return withSplashPresetTarget({ port: input.splashPort, model: input.model }, async ({ target }) => {
      const verdict = await buildSplashPresetVerdict(target, input);
      return persistPresetFromVerdict(verdict, input);
    });
  }
  const verdict = await describeCompositeProvider(input.compositeId);
  return persistPresetFromVerdict(verdict, input);
}

/**
 * Convert ONE legacy preset into a derived one, on demand.
 *
 * The conversion IS a reconcile pass: it imports a record the graph has never
 * routed (as its own fragment, named as a service instance) and stamps every
 * routed legacy record whose re-derivation is a fixpoint — the same rule the
 * boot backfill applies, so the button and the boot pass cannot disagree about
 * what is convertible. Refused with the pass's own reason when re-deriving
 * this record would change how it runs.
 *
 * @param {string} id
 * @returns {Promise<object>} the record as stored afterwards
 */
export async function derivePreset(id) {
  requireProviderGraph();
  // A composite id materializes an ephemeral record; there is no stored preset to convert.
  if (isCompositeProviderId(id)) throw new ServerError(PRESET_ONLY_MESSAGE, { status: 400, code: 'PRESET_ONLY' });
  const before = await providerService().getProviderById(id);
  if (!before) throw new ServerError('Provider not found', { status: 404 });
  if (isDerivedPreset(before)) return before;
  const pass = await reconcileProviderGraph('derive');
  const after = await providerService().getProviderById(id);
  if (after && isDerivedPreset(after)) {
    console.log(`🔗 Converted ${id} into a derived preset on service ${after.serviceId}`);
    return after;
  }
  const reason = pass?.presets?.skipped.find((entry) => entry.id === id)?.reason ?? 'not-derivable';
  throw new ServerError(`"${id}" cannot be derived from a service as it is configured (${reason})`,
    { status: 409, code: 'PRESET_NOT_DERIVABLE', context: { reason } });
}

/** Whether a save has to go through {@link materializeStoredPreset}: the record is derived and the graph can answer for its service. */
export const savesAsDerivedPreset = (candidate) => isDerivedPreset(candidate) && providerGraphEnabled();

/**
 * What a create or update hands the toolkit: the service-derived record for a
 * derived preset, the caller's own body for a legacy one. `candidate` is the
 * record as it would be stored; `updates` the patch the client sent.
 */
export const storableProviderRecord = (candidate, updates, previous = null) =>
  (savesAsDerivedPreset(candidate) ? materializeStoredPreset(candidate, { updates, previous }) : Promise.resolve(updates));
