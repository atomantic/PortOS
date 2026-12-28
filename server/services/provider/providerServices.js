/**
 * Service INSTANCES over the provider connection graph (#7563, epic #7561).
 *
 * An `ai_connections` row is one instance of a `SERVICE_DEFINITIONS` row: a
 * slug it is addressed by, the plan the user declared, how it authenticates,
 * and the catalog it last listed. This module is the management surface for
 * that reading of the row — list, create from a definition, refresh the catalog
 * through the DEFINITION's listing strategy — while the row itself stays the
 * connection every existing graph operation already handles. Edits and deletes
 * go through `providerGraph.js` unchanged, addressed by slug.
 *
 * Every mutation runs on the graph's serialization queue. **No provider is
 * contacted except by the explicit refresh** (AGENTS.md "No cold-bootstrap LLM
 * calls"): listing and creating are local I/O only.
 */

import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { ServerError } from '../../lib/errorHandler.js';
import { localEndpointPort } from '../../lib/localEndpoint.js';
import { LOCAL_RUNTIMES } from '../../lib/localProviderRuntime.js';
import { expandPageToken } from '../../lib/navManifest.js';
import { isPortInUse } from '../../lib/platform.js';
import { probeOpenAiModels, probeOpenAiModelsWithVersionFallback } from '../../lib/openAiModelsProbe.js';
import { nextConnectionCatalog, sanitizeCatalogError } from '../../lib/provider/providerGraphRecords.js';
import {
  allocateServiceSlug,
  applyServicePlanFilter,
  credentialSourceFor,
  instanceApiKeyFor,
  kindForDefinition,
  storedTransports,
  takenServiceSlugs,
  toServiceDto,
} from '../../lib/provider/providerServiceInstances.js';
import { evaluateSecretEndpoint, hasTrustedCustomEndpoint, trustedCustomEndpointOrigin } from '../../lib/aiToolkit/endpointGuard.js';
import { requireToolkit } from '../../lib/aiToolkitState.js';
import { resolveServiceInstance, serviceDefinitionById } from '../../lib/serviceDefinitions.js';
import {
  connectionFanout,
  findConnectionByRef,
  findDerivedPresetIds,
  migrateDerivedPresets,
  providerGraphEnabled,
  rematerializeDerivedPresets,
  requireProviderGraph,
  serializeProviderGraph,
  updateConnectionSettings,
} from './providerGraph.js';
import { readGraph, saveConnectionSettings, writeGraph } from './providerGraphStore.js';
import { splashServiceSlug } from '../../lib/splashRuntime.js';

/** Hosted APIs answer `/models` slower than a loopback daemon; the probe default is tuned for the latter. */
const CATALOG_PROBE_TIMEOUT_MS = 10_000;
const ANTHROPIC_VERSION = '2023-06-01';

// Deferred: `credentialInventory.js` is otherwise unreachable from the
// providers route tree, and every suite that reaches the tree would pay its
// closure for a file read only when a service is described (server/AGENTS.md
// "Import scoping").
const loadInstallEnvFile = async () => (await import('../credentialInventory.js')).loadInstallEnvFile();

const hostOf = (url) => { try { return new URL(url).host; } catch { return null; } };
const isShippedDefaultHost = (definition, url) => {
  const host = hostOf(url);
  return host !== null && Object.values(definition.transports || {}).some((transport) => hostOf(transport.defaultBaseUrl) === host);
};

/**
 * GET `/models` on the instance's own endpoint with its own key.
 *
 * Serves both `probe` (a hosted API) and `daemon` (a local runtime): the
 * runtime managers list the INSTALL's configured daemon, not the row's
 * endpoint, and an instance pointed at a second daemon would be answered for
 * by the first. The row names where it is; that is what gets asked.
 *
 * `reachable: true, models: null` (an unreadable listing, or a 401) is a
 * FAILED refresh, never an empty one — the three-state probe is what lets
 * "answered nothing" and "could not answer" stay apart.
 */
async function listByProbe(connection, definition, { env, probe }) {
  const apiKey = instanceApiKeyFor(connection, definition, env);
  const openai = connection.transports?.openai?.baseUrl;
  const anthropic = connection.transports?.anthropic?.baseUrl;
  if (!openai && !anthropic) return { refreshed: false, error: 'This service declares no endpoint to list models from' };

  // Same guard the runner and toolkit catalog apply: never attach a key to a host
  // it would refuse. A connection carries no custom-endpoint opt-in, but a host the
  // definition itself ships as its default (opencode.ai, api.moonshot.ai) is vetted.
  {
    const target = openai || anthropic;
    const guard = evaluateSecretEndpoint(target, {
      hasSecret: Boolean(apiKey),
      allowCustomEndpoint: isShippedDefaultHost(definition, target) || hasTrustedCustomEndpoint(connection, target),
    });
    if (!guard.allowed) {
      console.warn(`⛔ Catalog refresh for ${connection.slug ?? connection.id} skipped: ${guard.reason}`);
      return { refreshed: false, error: `Endpoint blocked: ${guard.reason}` };
    }
  }

  const result = openai
    ? await probeOpenAiModelsWithVersionFallback(openai, { apiKey, timeoutMs: CATALOG_PROBE_TIMEOUT_MS }, probe)
    // The Anthropic API lists at `/v1/models` under its own header pair.
    : await probe(`${anthropic.replace(/\/+$/, '')}/v1`, {
      timeoutMs: CATALOG_PROBE_TIMEOUT_MS,
      headers: { ...(apiKey ? { 'x-api-key': apiKey } : {}), 'anthropic-version': ANTHROPIC_VERSION },
    });
  if (!Array.isArray(result.models)) return { refreshed: false, error: result.error || 'The model listing was not readable' };
  return { refreshed: true, models: result.models, contextWindows: result.contextWindows };
}

/**
 * Ask the program that signs in. `ok: false` — an uninstalled binary, a
 * signed-out CLI, a refused probe — is a failure with its reason, never an
 * empty catalog: `refreshHarnessModels` already refuses to report a blank
 * listing as "zero models", and this keeps that refusal.
 *
 * Codex now has its own lister (`listModels`, driving `codex app-server`'s
 * JSON-RPC handshake — `services/harnesses.js`, #8497) and no longer needs
 * this fallback. But it is NOT the only harness `refreshHarnessModels` refuses
 * with `noLister`: Claude Code (`claude-subscription`) still has neither
 * `modelsArgs` nor a `listModels` hook — its catalog is read from a per-record
 * on-disk cache the toolkit already knows how to fetch through a BOUND route
 * (`fetchProviderModels` → `_fetchAnthropicModels`), never from the harness
 * binary directly. Dropping the fallback entirely would make
 * `claude-subscription`'s catalog refresh fail outright even though a working
 * route sits right there, so a harness that refuses with `noLister` still
 * falls back to a bound route's own lister — that catalog can still update.
 * Any other refusal (not installed, signed out, empty probe) stays a refusal.
 */
async function listByHarness(connection, definition, graph, { harnessModels, routeModels }) {
  const result = await harnessModels(definition.harnessOnly);
  if (result?.ok) return { refreshed: true, models: result.models || [] };
  for (const route of result?.noLister ? connectionFanout(graph, connection.id).routes : []) {
    const models = await routeModels(route.providerId).catch(() => null);
    if (Array.isArray(models) && models.length > 0) return { refreshed: true, models, route };
  }
  return { refreshed: false, error: result?.reason || `${definition.label} could not list its models` };
}

/**
 * One strategy dispatch, as `definition.catalog.strategy` names it. `static`
 * has nothing to ask: the instance's declared list IS the catalog, re-stamped
 * as known.
 */
async function listByStrategy(connection, definition, graph, deps) {
  switch (definition.catalog.strategy) {
    case 'probe':
    case 'daemon':
      return listByProbe(connection, definition, deps);
    case 'harness':
      return listByHarness(connection, definition, graph, deps);
    case 'static':
      return { refreshed: true, models: connection.catalog?.models || [] };
    default:
      return { refreshed: false, error: `Unknown catalog strategy "${definition.catalog.strategy}"` };
  }
}

const defaultDeps = () => ({
  env: process.env,
  probe: probeOpenAiModels,
  // The harness registry names programs by harness id (`antigravity`,
  // `cursor`); the runtime table lists them by binary (`agy`, `cursor-agent`)
  // with the harness id as its `vendor`. Resolve through the vendor so every
  // harness-only definition reaches its lister.
  harnessModels: async (harnessId) => {
    const [{ refreshHarnessModels }, { PROVIDER_RUNTIMES }] = await Promise.all([import('../harnesses.js'), import('./providerRuntimeInstaller.js')]);
    const runtime = PROVIDER_RUNTIMES.find((row) => row.vendor === harnessId || row.id === harnessId)?.id ?? harnessId;
    // The service refresh publishes the listing through the provider graph below.
    return refreshHarnessModels(runtime, { probeOnly: true });
  },
  // Probe-only: the answer lands in the instance catalog, never on the record.
  routeModels: (providerId) => requireToolkit().services.providers.fetchProviderModels(providerId),
  now: () => new Date().toISOString(),
});

function requireService(graph, ref) {
  const connection = findConnectionByRef(graph, ref);
  if (!connection) throw new ServerError('Service not found', { status: 404, code: 'SERVICE_NOT_FOUND' });
  return connection;
}

/** The sanitized DTO for one row, with the derived fields the list also carries. */
function describe(connection, graph, envFile) {
  const definition = connection.definitionId ? serviceDefinitionById(connection.definitionId) : null;
  return toServiceDto(connection, {
    definition,
    bindingCount: graph.bindings.filter((binding) => binding.connectionId === connection.id).length,
    credentialSource: credentialSourceFor(connection, { definition, env: process.env, envFile }),
  });
}

/**
 * Every instance, sanitized: never a credential value, never a projection
 * snapshot. A caller holding a fresh graph read passes it to skip a second.
 */
export async function listServices({ graph: preread = null } = {}) {
  requireProviderGraph();
  const [graph, envFile] = await Promise.all([preread ?? readGraph(), loadInstallEnvFile()]);
  return { services: graph.connections.map((connection) => describe(connection, graph, envFile)) };
}

/** One instance by slug or UUID, sanitized like the list. */
export async function getService(ref) {
  requireProviderGraph();
  const [graph, envFile] = await Promise.all([readGraph(), loadInstallEnvFile()]);
  return { service: describe(requireService(graph, ref), graph, envFile) };
}

/**
 * Create an instance FROM a definition — the counterpart of
 * `createConnection`, which takes a bare kind and transports.
 *
 * The definition decides what is legal (`resolveServiceInstance`: a known
 * definition, a plan it sells, transports it speaks — each a typed 400), and
 * the row is stored with the `kind` reconciliation derives for that
 * definition's records, so the next pass judges it exactly as an imported
 * route would be. A `bootstrap` instance stores no secret whatever was sent:
 * the launch wrapper supplies it.
 *
 * Nothing is probed. The catalog starts `unknown`; discovery is the explicit
 * `POST /services/:slug/refresh-catalog`.
 */
export function createService({
  definitionId, slug, label, plan, enabled = true, transports = {}, credentials = {}, credentialVia = 'stored', trustCustomEndpoint,
}) {
  return serializeProviderGraph(async () => {
    requireProviderGraph();
    const [graph, envFile] = await Promise.all([readGraph(), loadInstallEnvFile()]);
    const taken = takenServiceSlugs(graph.connections);
    if (slug && taken.has(slug)) {
      throw new ServerError(`A service is already addressed as "${slug}"`, { status: 409, code: 'SERVICE_SLUG_TAKEN' });
    }
    const instance = resolveServiceInstance({
      definitionId, slug: slug ?? allocateServiceSlug(definitionId, taken), plan, transports, credentials, credentialVia,
    });
    const { definition } = instance;
    if (definition.legacyOnly) throw new ServerError('This integration is retained for existing connections only. Add an OpenAI-compatible endpoint instead.', { status: 400, code: 'SERVICE_DEFINITION_LEGACY_ONLY' });
    const trustedEndpointOrigin = trustCustomEndpoint === true && definition.id === 'openai-compatible'
      ? trustedCustomEndpointOrigin(instance.transports.openai?.baseUrl) : null;
    if (trustCustomEndpoint === true && !trustedEndpointOrigin) {
      throw new ServerError('Only a valid custom HTTPS endpoint can be explicitly trusted.', { status: 400, code: 'SERVICE_CUSTOM_ENDPOINT_INVALID' });
    }

    const connection = {
      id: randomUUID(),
      revision: 1,
      kind: kindForDefinition(definition),
      label: label ?? definition.label,
      transports: storedTransports(instance),
      credentials: credentialVia === 'bootstrap' ? {} : credentials,
      catalog: { state: 'unknown', models: [] },
      slug: instance.slug,
      definitionId: definition.id,
      plan: instance.plan,
      enabled,
      credentialVia,
      ...(trustedEndpointOrigin ? { trustedEndpointOrigin } : {}),
    };
    await writeGraph({ connections: [connection], bindings: [], routes: [] });
    console.log(`🔗 Created service instance ${connection.slug} (${definition.id}, plan ${connection.plan})`);
    return { service: describe(connection, graph, envFile) };
  });
}

/**
 * Edit an instance: the shared-backend edit (`updateConnectionSettings`, which
 * owns the availability guard, the revision gate, the credential merge and the
 * route projection) plus plan / enabled / credential mode, then the row read
 * back as a DTO.
 *
 * Not wrapped in a second `serialize`: the inner call already runs on the
 * queue, and queueing behind it from inside would wait on itself.
 */
export async function updateService(ref, input) {
  await updateConnectionSettings({ connectionId: ref, ...input });
  await import('../compositeProviders.js')
    .then(({ invalidateCompositeCache }) => invalidateCompositeCache())
    .catch(() => {});
  return getService(ref);
}

const SPLASH_MANAGED_CREDENTIALS = Object.freeze({ apiKey: 'local-only', ANTHROPIC_AUTH_TOKEN: 'splash' });
const MANAGED_SPLASH_NAMESPACE = 'portos:managed-splash-service:v1:';
const SPLASH_SLUG_RE = /^splash-(\d+)$/;

/** Deterministic RFC 4122 v5-style UUID identifying a PortOS-managed Splash service on `port`. */
export function managedSplashConnectionId(port) {
  const digest = createHash('sha256').update(`${MANAGED_SPLASH_NAMESPACE}${Number(port)}`).digest();
  digest[6] = (digest[6] & 0x0f) | 0x50;
  digest[8] = (digest[8] & 0x3f) | 0x80;
  const hex = digest.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function splashManagedTransports(port) {
  const origin = `http://127.0.0.1:${Number(port)}`;
  return { openai: { baseUrl: `${origin}/v1` }, anthropic: { baseUrl: origin } };
}

/**
 * Whether `connection` is a PortOS-managed Splash service row for `port`.
 *
 * Slug alone is NOT ownership: a user-created or non-Splash connection may
 * share `splash-<port>` and must never be overwritten, disabled, or have its
 * credentials copied onto a loopback process.
 */
export function isManagedSplashConnection(connection, port) {
  const portNumber = Number(port);
  if (!connection || !Number.isInteger(portNumber) || portNumber <= 0) return false;
  return connection.id === managedSplashConnectionId(portNumber)
    && connection.slug === splashServiceSlug(portNumber)
    && connection.definitionId === 'splash'
    && connection.kind === 'splash'
    && connection.plan === 'local'
    && (connection.credentialVia ?? 'stored') === 'stored'
    && isDeepStrictEqual(connection.transports, splashManagedTransports(portNumber))
    && isDeepStrictEqual(connection.credentials, SPLASH_MANAGED_CREDENTIALS);
}

function managedSplashPortFor(connection) {
  const match = typeof connection?.slug === 'string' ? SPLASH_SLUG_RE.exec(connection.slug) : null;
  if (!match) return null;
  const port = Number(match[1]);
  return isManagedSplashConnection(connection, port) ? port : null;
}

/**
 * Register, update, or disable PortOS-managed Splash instances (Primary,
 * Companion, Custom) as derived services in the provider graph (`ai_connections`).
 *
 * Ownership is verified via {@link isManagedSplashConnection}: pre-existing
 * user-created or non-Splash connections sharing a `splash-<port>` slug are
 * never modified and their credentials are never copied.
 *
 * When a configured slot is removed (via `disablePorts` or absent from a full
 * `reconcileAbsent` snapshot), its managed Splash service row is disabled
 * (`enabled: false`) with an empty unknown catalog so composites stop resolving
 * while user presets remain preserved. When the port is reused later, the row
 * is re-enabled and linked derived presets re-materialize automatically.
 *
 * @param {Array<{port: number, name: string, model: string}>} targets
 * @param {{
 *   reconcileAbsent?: boolean,
 *   disablePorts?: number[],
 *   portMoves?: Array<{fromPort: number, toPort: number}>,
 *   shouldApply?: () => boolean,
 *   onPresetMigration?: (report: {
 *     status: 'ok' | 'partial' | 'failed',
 *     migratedPresetIds: string[],
 *     skippedPresetIds: string[],
 *     error?: string,
 *   }) => void,
 * }} [options]
 * @returns {Promise<string[]>} slugs created, updated, or disabled
 */
export function syncSplashServiceInstances(
  targets,
  { reconcileAbsent = false, disablePorts = [], portMoves = [], shouldApply = null, onPresetMigration = null } = {},
) {
  const list = Array.isArray(targets) ? targets : [];
  const explicitDisablePorts = Array.isArray(disablePorts) ? disablePorts.map(Number).filter((p) => Number.isInteger(p) && p > 0) : [];
  const normalizedMoves = Array.isArray(portMoves)
    ? portMoves
      .map((move) => ({ fromPort: Number(move?.fromPort), toPort: Number(move?.toPort) }))
      .filter(({ fromPort, toPort }) => Number.isInteger(fromPort) && fromPort > 0 && Number.isInteger(toPort) && toPort > 0 && fromPort !== toPort)
    : [];
  if (!providerGraphEnabled() || (list.length === 0 && !reconcileAbsent && explicitDisablePorts.length === 0 && normalizedMoves.length === 0)) {
    return Promise.resolve([]);
  }
  if (shouldApply && !shouldApply()) return Promise.resolve([]);
  return serializeProviderGraph(async () => {
    if (!providerGraphEnabled() || (shouldApply && !shouldApply())) return [];
    const graph = await readGraph();
    const changedSlugs = [];
    const activePorts = new Set();
    const migratedPresetIds = [];
    const skippedPresetIds = [];
    const migrationErrors = [];

    for (const target of list) {
      if (!target?.port || !target?.model) continue;
      const port = Number(target.port);
      if (!Number.isInteger(port) || port <= 0) continue;
      activePorts.add(port);
      const id = managedSplashConnectionId(port);
      const slug = splashServiceSlug(port);
      const transports = splashManagedTransports(port);
      const catalog = { state: 'known', models: [target.model] };
      const label = target.name || `Splash · port ${port}`;
      const existingBySlug = findConnectionByRef(graph, slug);
      if (!existingBySlug) {
        if (graph.connections.some((row) => row.id === id)) {
          console.warn(`⚠️ Skipped Splash service sync for ${slug}: managed id ${id} was reassigned to another slug`);
          continue;
        }
        const connection = {
          id,
          revision: 1,
          kind: 'splash',
          label,
          transports,
          credentials: { ...SPLASH_MANAGED_CREDENTIALS },
          catalog,
          slug,
          definitionId: 'splash',
          plan: 'local',
          enabled: true,
          credentialVia: 'stored',
        };
        await writeGraph({ connections: [connection], bindings: [], routes: [] });
        graph.connections.push(connection);
        changedSlugs.push(slug);
        console.log(`🔗 Registered Splash service instance ${slug} (${target.model})`);
        continue;
      }
      if (!isManagedSplashConnection(existingBySlug, port)) {
        console.warn(`⚠️ Skipped Splash service sync for ${slug}: slug belongs to a non-managed connection (${existingBySlug.id})`);
        continue;
      }
      const needsUpdate = existingBySlug.label !== label
        || existingBySlug.enabled !== true
        || existingBySlug.catalog?.state !== 'known'
        || !isDeepStrictEqual(existingBySlug.catalog?.models, catalog.models);
      if (!needsUpdate) continue;
      const next = {
        ...existingBySlug,
        label,
        transports,
        credentials: { ...SPLASH_MANAGED_CREDENTIALS },
        catalog,
        enabled: true,
      };
      const revision = await saveConnectionSettings(next);
      const updated = { ...next, revision: revision ?? existingBySlug.revision };
      const idx = graph.connections.findIndex((row) => row.id === updated.id);
      if (idx >= 0) graph.connections[idx] = updated;
      await import('../compositeProviders.js')
        .then(({ invalidateCompositeCache }) => invalidateCompositeCache())
        .catch(() => {});
      await rematerializeDerivedPresets(updated);
      changedSlugs.push(slug);
      console.log(`🔗 Synced Splash service instance ${slug} (${target.model})`);
    }

    for (const { fromPort, toPort } of normalizedMoves) {
      const fromSlug = splashServiceSlug(fromPort);
      const toSlug = splashServiceSlug(toPort);
      const fromConnection = findConnectionByRef(graph, fromSlug);
      const toConnection = findConnectionByRef(graph, toSlug);
      if (!isManagedSplashConnection(fromConnection, fromPort)) {
        continue;
      }
      if (!isManagedSplashConnection(toConnection, toPort) || toConnection.enabled === false) {
        const blockedPresetIds = await findDerivedPresetIds(fromSlug, {
          filter: (record) => record.splashBacked === true,
        });
        skippedPresetIds.push(...blockedPresetIds);
        const reason = toConnection && !isManagedSplashConnection(toConnection, toPort)
          ? `Destination service ${toSlug} is occupied by a non-managed provider connection.`
          : !toConnection
            ? `Destination service ${toSlug} could not be created in the provider graph.`
            : `Destination service ${toSlug} is disabled.`;
        migrationErrors.push(reason);
        console.warn(`⚠️ Provider graph: skipped ${blockedPresetIds.length} preset(s) during migration from ${fromSlug} to ${toSlug}: ${reason}`);
        continue;
      }
      const result = await migrateDerivedPresets(fromSlug, toConnection, {
        filter: (record) => record.splashBacked === true,
      });
      migratedPresetIds.push(...result.migratedPresetIds);
      skippedPresetIds.push(...result.skippedPresetIds);
    }

    const disableRow = async (connection) => {
      if (connection.enabled === false && connection.catalog?.state === 'unknown'
        && Array.isArray(connection.catalog?.models) && connection.catalog.models.length === 0) {
        return;
      }
      const next = {
        ...connection,
        enabled: false,
        catalog: { state: 'unknown', models: [] },
      };
      const revision = await saveConnectionSettings(next);
      const updated = { ...next, revision: revision ?? connection.revision };
      const idx = graph.connections.findIndex((row) => row.id === updated.id);
      if (idx >= 0) graph.connections[idx] = updated;
      changedSlugs.push(connection.slug);
      console.log(`🔗 Disabled absent Splash service instance ${connection.slug}`);
    };

    for (const port of explicitDisablePorts) {
      if (activePorts.has(port)) continue;
      const slug = splashServiceSlug(port);
      const existing = findConnectionByRef(graph, slug);
      if (!existing || !isManagedSplashConnection(existing, port)) continue;
      await disableRow(existing);
    }

    if (reconcileAbsent) {
      for (const connection of graph.connections) {
        const port = managedSplashPortFor(connection);
        if (port === null || activePorts.has(port)) continue;
        await disableRow(connection);
      }
    }

    if (changedSlugs.length > 0 || migratedPresetIds.length > 0) {
      await import('../compositeProviders.js')
        .then(({ invalidateCompositeCache }) => invalidateCompositeCache())
        .catch(() => {});
    }
    if (typeof onPresetMigration === 'function') {
      const uniqueMigrated = [...new Set(migratedPresetIds)];
      const uniqueSkipped = [...new Set(skippedPresetIds)];
      const status = uniqueSkipped.length > 0 && uniqueMigrated.length > 0
        ? 'partial'
        : uniqueSkipped.length > 0 || migrationErrors.length > 0
          ? 'failed'
          : 'ok';
      const error = migrationErrors.length > 0 ? migrationErrors.join(' ') : undefined;
      onPresetMigration({
        status,
        migratedPresetIds: uniqueMigrated,
        skippedPresetIds: uniqueSkipped,
        ...(error ? { error } : {}),
      });
    }
    return changedSlugs;
  });
}

// Keep the manager imports lazy so other service operations don't load the
// process manager. Only explicit, operator-authorized refreshes opt in.
async function wakeLocalDaemonForRefresh(connection, runtimeId) {
  if (runtimeId !== 'mtplx' && runtimeId !== 'slotstream') return;
  const port = localEndpointPort(connection.transports?.openai?.baseUrl);
  if (!port) return;

  const { getSavedLaunch, ensureRunning } = runtimeId === 'mtplx'
    ? await import('../mtplxServerManager.js').then(({ getMtplxSavedLaunch, ensureMtplxRunning }) => ({
      getSavedLaunch: getMtplxSavedLaunch, ensureRunning: ensureMtplxRunning,
    }))
    : await import('../slotstreamServerManager.js').then(({ getSlotstreamSavedLaunch, ensureSlotstreamRunning }) => ({
      getSavedLaunch: getSlotstreamSavedLaunch, ensureRunning: ensureSlotstreamRunning,
    }));

  const runtime = LOCAL_RUNTIMES[runtimeId];
  const codePrefix = runtimeId.toUpperCase();
  const saved = await getSavedLaunch();
  if (Object.keys(saved?.raw ?? {}).length === 0) {
    // An external daemon needs no launch config. The catalog probe validates
    // the actual endpoint after this listener check.
    if (await isPortInUse(Number(port))) return;
    console.log(`⏭️ ${runtime.label} catalog refresh refused — the server is stopped and has no saved launch line`);
    throw new ServerError(
      expandPageToken(`${runtime.label} is stopped and has no saved launch line — open the ${runtime.label} card in {page} to start it and save its launch line, then refresh again.`, runtime),
      {
        status: 409,
        code: `${codePrefix}_STOPPED`,
        context: { refreshNotice: { runtime: runtimeId, manageUrl: runtime.manageUrl } },
      },
    );
  }

  const { ready, reason } = await ensureRunning();
  if (!ready) {
    throw new ServerError(
      `${runtime.label} is stopped and PortOS could not start it: ${reason || 'unknown error'}`,
      { status: 502, code: `${codePrefix}_START_FAILED` },
    );
  }
}

/**
 * Refresh one instance's catalog through its DEFINITION's listing strategy —
 * the whole point of the instance owning its catalog: it no longer needs an
 * executable route to have something to probe.
 *
 * The plan filter runs before the catalog rule, so two instances of one
 * definition under different plans list different models from one answer
 * (OpenCode Zen `free` keeps only `*-free`). Then `nextConnectionCatalog`'s
 * contract holds unchanged: a failure keeps what was known with a sanitized
 * reason, a successful empty answer is `known` and empty. No pin or default
 * is changed. Derived model lists follow the refreshed catalog; only
 * an explicit preset refresh (`resetPresetId`) clears that preset's narrowing.
 */
export async function refreshServiceCatalog(ref, deps = {}) {
  const { env, probe, harnessModels, routeModels, now, resetPresetId = null, wakeLocalDaemon = false } = { ...defaultDeps(), ...deps };
  requireProviderGraph();
  const [snapshot, envFile] = await Promise.all([readGraph(), loadInstallEnvFile()]);
  const source = requireService(snapshot, ref);
  const definition = source.definitionId ? serviceDefinitionById(source.definitionId) : null;
  if (!definition) {
    throw new ServerError('This service has no definition to list models through; use the connection refresh',
      { status: 409, code: 'SERVICE_DEFINITION_UNKNOWN' });
  }
  if (wakeLocalDaemon) await wakeLocalDaemonForRefresh(source, definition.localRuntime);
  const outcome = await listByStrategy(source, definition, snapshot, { env, probe, harnessModels, routeModels })
    .catch((err) => ({ refreshed: false, error: err }));

  return serializeProviderGraph(async () => {
    const graph = await readGraph();
    const connection = graph.connections.find(row => row.id === source.id);
    if (!connection) throw new ServerError('Service not found', { status: 404, code: 'SERVICE_NOT_FOUND' });
    // A listing belongs to the endpoint and credentials that answered it.
    // Changes to the plan or display settings can use the same answer.
    if (connection.definitionId !== source.definitionId || connection.credentialVia !== source.credentialVia
      || connection.trustedEndpointOrigin !== source.trustedEndpointOrigin
      || !isDeepStrictEqual(connection.transports, source.transports)
      || !isDeepStrictEqual(connection.credentials, source.credentials)
      || !isDeepStrictEqual(connection.catalog, source.catalog)
      || (outcome.route && !connectionFanout(graph, connection.id).routes.some(route => isDeepStrictEqual(route, outcome.route)))) {
      return { service: describe(connection, graph, envFile) };
    }
    const catalog = nextConnectionCatalog(connection.catalog, {
      ...outcome,
      models: outcome.refreshed ? applyServicePlanFilter(definition, connection.plan, outcome.models || []) : undefined,
      error: outcome.error == null ? null : sanitizeCatalogError(outcome.error, connection.credentials),
    }, { now });
    const revision = await saveConnectionSettings({ ...connection, catalog });
    // A derived preset's `models` is this catalog narrowed (#7565): a listing
    // that changed reaches every preset on the instance in the same request.
    await rematerializeDerivedPresets({ ...connection, catalog, revision: revision ?? connection.revision }, {
      resetPresetId: outcome.refreshed ? resetPresetId : null,
    });

    console.log(`🔗 Refreshed service ${connection.slug ?? connection.id} catalog via ${definition.catalog.strategy}: `
      + `${catalog.state}, ${catalog.models.length} models`);
    return { service: describe({ ...connection, catalog, revision: revision ?? connection.revision }, graph, envFile) };
  });
}
