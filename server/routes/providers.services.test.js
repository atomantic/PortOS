/**
 * Service instances end to end (#7563): real Express route → real Zod schema →
 * the real `providerServices` / `providerGraph` services → a doubled store,
 * toolkit, models probe and harness lister.
 *
 * What only this boundary can pin:
 *
 *   - two instances of ONE definition under different plans refresh to
 *     different catalogs from one probe answer, and the plan is what decides;
 *   - a failed refresh keeps the previous catalog; a harness whose binary is
 *     missing reports `failed`, never an empty list; an empty success is `[]`;
 *   - a `bootstrap` instance stores nothing whatever was sent;
 *   - no response carries a credential value, and the redaction placeholder is
 *     refused when echoed back;
 *   - a slug and a UUID address the same row on both surfaces.
 *
 * Fixtures are synthetic. Nothing here is read out of a running install.
 */

import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express, { Router } from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { REDACTED_CREDENTIAL } from '../lib/provider/providerConnections.js';

import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';
import { expectAuthorizedWorkflows, expectRemoteRefusal } from '../test/helpers/hostControlTestHarness.js';

const auth = vi.hoisted(() => ({ enabled: false }));
vi.mock('../services/auth.js', async (importOriginal) => ({
  ...(await importOriginal()),
  isAuthEnabled: vi.fn(async () => auth.enabled),
}));
vi.mock('../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-provider-catalog-') }));
afterAll(cleanupTempDataRoots);

const store = {
  readGraph: vi.fn(),
  writeGraph: vi.fn().mockResolvedValue({ connections: 1, bindings: 0, routes: 0 }),
  applyReconciliation: vi.fn().mockResolvedValue(undefined),
  applyServiceColumnBackfill: vi.fn().mockResolvedValue(undefined),
  acknowledgeProjection: vi.fn().mockResolvedValue(undefined),
  deleteConnection: vi.fn(),
  mergeServiceInstances: vi.fn().mockResolvedValue(undefined),
  saveConnectionSettings: vi.fn().mockResolvedValue(2),
};
vi.mock('../services/provider/providerGraphStore.js', async () => (await import('../test/helpers/providerGraphStoreDouble.js')).withGraphReadCache(store));

const providerService = {
  getAllProviders: vi.fn(),
  applyProviderPatches: vi.fn(),
  refreshProviderModelsBatch: vi.fn(),
  fetchProviderModels: vi.fn(),
  getProviderById: vi.fn(),
  refreshProviderModels: vi.fn(),
};
vi.mock('../lib/aiToolkitState.js', async (importOriginal) => ({
  ...(await importOriginal()),
  requireToolkit: () => ({ services: { providers: providerService } }),
}));

const probe = vi.fn();
vi.mock('../lib/openAiModelsProbe.js', async (importOriginal) => ({ ...(await importOriginal()), probeOpenAiModels: probe }));

const harnessModels = vi.fn();
vi.mock('../services/harnesses.js', () => ({ refreshHarnessModels: harnessModels, harnessCatalogRuntime: vi.fn(() => null) }));

const mtplxManager = vi.hoisted(() => ({
  ensureMtplxRunning: vi.fn(),
  getMtplxSavedLaunch: vi.fn(),
}));
vi.mock('../services/mtplxServerManager.js', async (importOriginal) => ({
  ...(await importOriginal()),
  ...mtplxManager,
}));

const slotstreamManager = vi.hoisted(() => ({
  ensureSlotstreamRunning: vi.fn(),
  getSlotstreamSavedLaunch: vi.fn(),
}));
vi.mock('../services/slotstreamServerManager.js', async (importOriginal) => ({
  ...(await importOriginal()),
  ...slotstreamManager,
}));

const isPortInUse = vi.hoisted(() => vi.fn());
vi.mock('../lib/platform.js', async (importOriginal) => ({ ...(await importOriginal()), isPortInUse }));

vi.mock('../services/credentialInventory.js', async (importOriginal) => ({
  ...(await importOriginal()),
  loadInstallEnvFile: async () => new Map([['CEREBRAS_API_KEY', 'example-env-file-key']]),
}));

const graph = await import('../services/provider/providerGraph.js');
const { createPortOSProviderRoutes } = await import('./providers.js');
const { invalidateGraphCache } = await import('../services/provider/providerGraphStore.js');

const ZEN_FREE = '11111111-1111-4111-8111-111111111111';
const ZEN_PAID = '22222222-2222-4222-8222-222222222222';
const NIM_FREE = '33333333-3333-4333-8333-333333333333';
const NIM_PAID = '44444444-4444-4444-8444-444444444444';
const CLAUDE_SUB = '55555555-5555-4555-8555-555555555555';
const BOOTSTRAP = '66666666-6666-4666-8666-666666666666';
const LEGACY = '77777777-7777-4777-8777-777777777777';
const BINDING = '88888888-8888-4888-8888-888888888888';
const ZEN_KEY = 'example-zen-secret';

const instance = (overrides) => ({
  revision: 1,
  label: 'Example',
  credentials: {},
  catalog: { state: 'unknown', models: [] },
  enabled: true,
  credentialVia: 'stored',
  ...overrides,
});

const graphFixture = () => ({
  connections: [
    instance({
      id: ZEN_FREE, kind: 'vendor', slug: 'opencode-zen', definitionId: 'opencode-zen', plan: 'free',
      transports: { openai: { baseUrl: 'https://opencode.ai/zen/v1' } }, credentials: { apiKey: ZEN_KEY },
      catalog: { state: 'known', models: ['old-free'] },
    }),
    instance({
      id: ZEN_PAID, kind: 'vendor', slug: 'opencode-zen-2', definitionId: 'opencode-zen', plan: 'paid',
      transports: { openai: { baseUrl: 'https://opencode.ai/zen/v1' } }, credentials: { apiKey: ZEN_KEY },
    }),
    instance({
      id: NIM_FREE, kind: 'gateway:nvidia-nim', slug: 'nvidia-nim', definitionId: 'nvidia-nim', plan: 'free',
      transports: { openai: { baseUrl: 'https://integrate.api.nvidia.com/v1' } }, credentials: { apiKey: 'example-nim-key' },
    }),
    instance({
      id: NIM_PAID, kind: 'gateway:nvidia-nim', slug: 'nvidia-nim-2', definitionId: 'nvidia-nim', plan: 'paid',
      transports: { openai: { baseUrl: 'https://integrate.api.nvidia.com/v1' } }, credentials: { apiKey: 'example-nim-key' },
    }),
    instance({
      id: CLAUDE_SUB, kind: 'vendor', slug: 'claude-subscription', definitionId: 'claude-subscription', plan: 'subscription',
      transports: {}, credentialVia: 'cli-login', catalog: { state: 'known', models: ['claude-example'] },
    }),
    instance({
      id: BOOTSTRAP, kind: 'api', slug: 'openai', definitionId: 'openai', plan: 'paid',
      transports: { openai: { baseUrl: 'https://api.openai.com/v1' } }, credentialVia: 'bootstrap',
    }),
    // A row from before the columns existed: no slug, no definition.
    instance({ id: LEGACY, kind: 'api', slug: null, definitionId: null, plan: 'paid', transports: { openai: { baseUrl: 'http://127.0.0.1:9999/v1' } } }),
  ],
  bindings: [{
    id: BINDING, revision: 1, connectionId: NIM_PAID, harnessId: 'opencode',
    variantKey: 'default', label: 'OpenCode', enabled: false, selectedModels: [],
  }],
  routes: [],
});

const providerRouter = () => createPortOSProviderRoutes({
  services: { providers: providerService }, routes: { providers: Router() },
});

function app() {
  const server = express();
  server.use(express.json());
  server.use('/api/providers', providerRouter());
  server.use(errorMiddleware);
  return server;
}

beforeEach(async () => {
  auth.enabled = false;
  vi.clearAllMocks();
  graph.resetProviderGraphState();
  invalidateGraphCache();
  store.readGraph.mockResolvedValue(graphFixture());
  store.saveConnectionSettings.mockResolvedValue(2);
  providerService.getAllProviders.mockResolvedValue({ activeProvider: null, providers: [] });
  providerService.applyProviderPatches.mockImplementation(async (patches) => Object.keys(patches));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await graph.initProviderGraph();
  vi.clearAllMocks();
  store.readGraph.mockResolvedValue(graphFixture());
  store.saveConnectionSettings.mockResolvedValue(2);
});

afterEach(() => vi.restoreAllMocks());

describe('GET /api/providers/services', () => {
  it('lists every instance with presence and source, and never a credential value', async () => {
    const res = await request(app()).get('/api/providers/services');
    expect(res.status).toBe(200);
    expect(res.text).not.toContain(ZEN_KEY);
    expect(res.text).not.toContain('example-nim-key');
    const bySlug = Object.fromEntries(res.body.services.map((service) => [service.slug, service]));
    expect(bySlug['opencode-zen']).toMatchObject({ plan: 'free', hasCredentials: true, credentialVia: 'stored', credentialSource: 'settings', readiness: 'ready' });
    expect(bySlug['claude-subscription']).toMatchObject({ hasCredentials: false, credentialVia: 'cli-login', credentialSource: 'cli', readiness: 'ready' });
    expect(bySlug.openai).toMatchObject({ hasCredentials: false, credentialVia: 'bootstrap', credentialSource: 'config', enabled: true });
    expect(bySlug['nvidia-nim-2'].bindingCount).toBe(1);
    // The unnamed legacy row is still listed, honestly: no definition yet.
    expect(res.body.services.find((service) => service.id === LEGACY)).toMatchObject({ slug: null, definition: null, readiness: 'unknown-definition' });
  });

  it('names the boot backfill for a row that predates the columns, without a provider call', async () => {
    graph.resetProviderGraphState();
    store.readGraph.mockResolvedValue(graphFixture());
    await graph.initProviderGraph();
    expect(store.applyServiceColumnBackfill).toHaveBeenCalledWith([
      { id: LEGACY, slug: 'openai-compatible', definitionId: 'openai-compatible', plan: 'free' },
    ]);
    expect(probe).not.toHaveBeenCalled();
    expect(harnessModels).not.toHaveBeenCalled();
  });
});

describe('stored catalog errors', () => {
  // Older rows hold raw probe output, so the scrub has to happen on read.
  it.each(['/api/providers/services', '/api/providers/catalog'])('%s shows the home folder as ~', async (path) => {
    const fixture = graphFixture();
    fixture.connections[0].catalog = { state: 'failed', models: [], error: `spawn ${join(homedir(), 'bin', 'example-cli')} ENOENT` };
    store.readGraph.mockResolvedValue(fixture);

    const res = await request(app()).get(path);

    expect(res.status).toBe(200);
    expect(res.body.services.find((service) => service.id === ZEN_FREE).catalog.error).toBe(`spawn ${join('~', 'bin', 'example-cli')} ENOENT`);
    expect(res.text).not.toContain(homedir());
  });
});

describe('POST /api/providers/services', () => {
  it('hides Nodecode from new service definitions, but still lists configured legacy services', async () => {
    const existing = graphFixture();
    existing.connections.push(instance({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', kind: 'gateway:nodecode', slug: 'nodecode', definitionId: 'nodecode',
      plan: 'paid', transports: { openai: { baseUrl: 'https://api.nodecode.ai/v1' } },
      credentials: { apiKey: 'example-legacy-key' },
    }));
    store.readGraph.mockResolvedValue(existing);
    const definitions = await request(app()).get('/api/providers/service-definitions');
    expect(definitions.status).toBe(200);
    expect(definitions.body.definitions.map((row) => row.id)).toContain('openai-compatible');
    expect(definitions.body.definitions.map((row) => row.id)).not.toContain('nodecode');
    const services = await request(app()).get('/api/providers/services');
    expect(services.body.services.find((row) => row.slug === 'nodecode')).toMatchObject({ definitionId: 'nodecode', readiness: 'ready' });
    const creation = await request(app()).post('/api/providers/services').send({ definitionId: 'nodecode' });
    expect(creation.status).toBe(400);
    expect(creation.body.code).toBe('SERVICE_DEFINITION_LEGACY_ONLY');
    expect(store.writeGraph).not.toHaveBeenCalled();
  });

  it('creates an instance from a definition with the next free slug, the first plan, and no probe', async () => {
    const res = await request(app()).post('/api/providers/services')
      .send({ definitionId: 'nvidia-nim', credentials: { apiKey: 'example-new-key' } });
    expect(res.status).toBe(201);
    const [written] = store.writeGraph.mock.calls.at(-1);
    expect(written.connections[0]).toMatchObject({
      kind: 'gateway:nvidia-nim', slug: 'nvidia-nim-3', definitionId: 'nvidia-nim', plan: 'free', enabled: true,
      transports: { openai: { baseUrl: 'https://integrate.api.nvidia.com/v1' } }, credentials: { apiKey: 'example-new-key' },
      catalog: { state: 'unknown', models: [] },
    });
    expect(res.body.service).toMatchObject({ slug: 'nvidia-nim-3', plan: 'free', hasCredentials: true, readiness: 'ready' });
    expect(res.text).not.toContain('example-new-key');
    expect(probe).not.toHaveBeenCalled();
  });

  it('stores no secret for a bootstrap instance, reports it keyless and enabled', async () => {
    const res = await request(app()).post('/api/providers/services')
      .send({ definitionId: 'anthropic', slug: 'anthropic-wrapped', credentialVia: 'bootstrap', credentials: { apiKey: 'must-not-land' } });
    expect(res.status).toBe(201);
    const [written] = store.writeGraph.mock.calls.at(-1);
    expect(written.connections[0]).toMatchObject({ credentials: {}, credentialVia: 'bootstrap', enabled: true, kind: 'api' });
    expect(res.body.service).toMatchObject({ hasCredentials: false, credentialVia: 'bootstrap', enabled: true, slug: 'anthropic-wrapped' });
  });

  it('refuses a plan the definition does not sell, a taken slug and an unknown definition', async () => {
    expect((await request(app()).post('/api/providers/services').send({ definitionId: 'anthropic', plan: 'free' })).status).toBe(400);
    const taken = await request(app()).post('/api/providers/services').send({ definitionId: 'nvidia-nim', slug: 'nvidia-nim' });
    expect(taken.status).toBe(409);
    expect(taken.body.code).toBe('SERVICE_SLUG_TAKEN');
    expect((await request(app()).post('/api/providers/services').send({ definitionId: 'no-such-service' })).status).toBe(400);
    expect((await request(app()).post('/api/providers/services').send({ definitionId: 'nvidia-nim', slug: 'Not Valid' })).status).toBe(400);
    expect(store.writeGraph).not.toHaveBeenCalled();
  });
});

describe('PATCH /api/providers/services/:slug', () => {
  it('changes the plan and enablement on the row, addressed by slug', async () => {
    const res = await request(app()).patch('/api/providers/services/nvidia-nim')
      .send({ expectedRevision: 1, plan: 'paid', enabled: false });
    expect(res.status).toBe(200);
    expect(store.saveConnectionSettings).toHaveBeenCalledWith(expect.objectContaining({
      id: NIM_FREE, plan: 'paid', enabled: false, credentials: { apiKey: 'example-nim-key' },
    }), []);
  });

  it('refuses a stale revision, an unsupported plan and an echoed redaction placeholder', async () => {
    expect((await request(app()).patch('/api/providers/services/nvidia-nim').send({ expectedRevision: 9, plan: 'paid' })).status).toBe(409);
    expect((await request(app()).patch(`/api/providers/services/${BOOTSTRAP}`).send({ expectedRevision: 1, plan: 'free' })).status).toBe(400);
    const echoed = await request(app()).patch('/api/providers/services/opencode-zen')
      .send({ expectedRevision: 1, credentials: { apiKey: REDACTED_CREDENTIAL } });
    expect(echoed.status).toBe(400);
    expect(echoed.body.code).toBe('PROVIDER_GRAPH_REDACTED_CREDENTIAL');
    expect(store.saveConnectionSettings).not.toHaveBeenCalled();
  });

  it('drops the stored secret when an instance switches to bootstrap', async () => {
    await request(app()).patch('/api/providers/services/opencode-zen').send({ expectedRevision: 1, credentialVia: 'bootstrap' });
    expect(store.saveConnectionSettings).toHaveBeenCalledWith(expect.objectContaining({ id: ZEN_FREE, credentials: {}, credentialVia: 'bootstrap' }), []);
  });
});

describe('PATCH /api/providers/services/:slug key changes', () => {
  const OLD = 'example-old-key';
  const NEW = 'example-new-key';
  const URL_ = 'https://integrate.api.nvidia.com/v1';

  const ordinary = { id: 'example-api', name: 'Example', type: 'api', endpoint: URL_, apiKey: OLD, models: [] };
  const derived = { id: 'example-derived', name: 'Derived', type: 'api', endpoint: URL_, apiKey: OLD, models: [], harnessId: 'opencode', method: 'api', serviceId: 'nvidia-nim' };
  const claude = { id: 'example-claude', name: 'Claude', type: 'cli', command: 'claude', envVars: { ANTHROPIC_AUTH_TOKEN: OLD }, models: [] };

  // One service row bound to one route, saved and patched through the doubles.
  const patchKey = async (record, held, apiKey, body = { credentials: { apiKey } }) => {
    const fixture = graphFixture();
    fixture.connections.find((row) => row.id === NIM_FREE).credentials = held;
    fixture.bindings = [{ ...fixture.bindings[0], connectionId: NIM_FREE, enabled: true }];
    fixture.routes = [{ providerId: record.id, bindingId: BINDING, pending: null }];
    store.readGraph.mockResolvedValue(fixture);
    providerService.getAllProviders.mockResolvedValue({ activeProvider: null, providers: [structuredClone(record)] });
    const res = await request(app()).patch('/api/providers/services/nvidia-nim').send({ expectedRevision: 1, ...body });
    expect(res.status).toBe(200);
    const provider = providerService.applyProviderPatches.mock.calls
      .reduce((merged, [patches]) => ({ ...merged, ...patches[record.id] }), structuredClone(record));
    return { row: store.saveConnectionSettings.mock.calls.at(-1)[0].credentials, provider };
  };

  it.each([
    ['an ordinary provider', ordinary],
    ['a derived preset', derived],
  ])('replaces and clears the key of %s', async (_, record) => {
    const replaced = await patchKey(record, { apiKey: OLD }, NEW);
    expect(replaced.row).toEqual({ apiKey: NEW });
    expect(replaced.provider.apiKey).toBe(NEW);

    const cleared = await patchKey(record, { apiKey: OLD }, null);
    expect(cleared.row).toEqual({});
    expect(cleared.provider.apiKey).toBe('');
  });

  it('replaces and clears a key held under an environment name', async () => {
    const held = { ANTHROPIC_AUTH_TOKEN: OLD };
    for (const record of [claude, ordinary]) {
      const replaced = await patchKey(record, held, NEW);
      expect(replaced.row).toEqual({ ANTHROPIC_AUTH_TOKEN: NEW });
      expect(JSON.stringify(replaced.provider)).not.toContain(OLD);
      expect(replaced.provider.envVars?.ANTHROPIC_AUTH_TOKEN ?? replaced.provider.apiKey).toBe(NEW);

      const cleared = await patchKey(record, held, null);
      expect(cleared.row).toEqual({});
      expect(cleared.provider.envVars?.ANTHROPIC_AUTH_TOKEN ?? cleared.provider.apiKey).toBe('');
    }
  });

  it('keeps an unrelated second key on replace and drops both on clear', async () => {
    const held = { ANTHROPIC_AUTH_TOKEN: OLD, OPENAI_API_KEY: 'example-other-key' };
    const record = { ...claude, envVars: { ...held } };

    const replaced = await patchKey(record, held, NEW);
    expect(replaced.row).toEqual({ ANTHROPIC_AUTH_TOKEN: NEW, OPENAI_API_KEY: 'example-other-key' });
    expect(replaced.provider.envVars).toEqual(replaced.row);

    const cleared = await patchKey(record, held, null);
    expect(cleared.row).toEqual({});
    expect(cleared.provider.envVars).toEqual({ ANTHROPIC_AUTH_TOKEN: '', OPENAI_API_KEY: '' });
  });

  it('lets a named variable win over apiKey in either order', async () => {
    const named = { OPENAI_API_KEY: NEW };
    for (const credentials of [{ apiKey: null, ...named }, { ...named, apiKey: null }]) {
      const saved = await patchKey(ordinary, { apiKey: OLD }, undefined, { credentials });
      expect(saved.row).toEqual(named);
    }
  });

  it('leaves a key that a provider holds for itself when the service key changes or is cleared', async () => {
    const record = { ...claude, envVars: { ANTHROPIC_AUTH_TOKEN: 'example-own-key' } };
    for (const next of [NEW, null]) {
      const { provider } = await patchKey(record, { apiKey: OLD }, next);
      expect(provider.envVars.ANTHROPIC_AUTH_TOKEN).toBe('example-own-key');
    }
  });

  it('sends a new address to ordinary providers, each by its own protocol', async () => {
    const transports = { anthropic: { baseUrl: 'https://new-anthropic.example.com' }, openai: { baseUrl: 'https://new-openai.example.com/v1' } };
    const api = await patchKey(ordinary, { apiKey: OLD }, undefined, { transports });
    expect(api.provider.endpoint).toBe('https://new-openai.example.com/v1');

    const record = { ...claude, envVars: { ...claude.envVars, ANTHROPIC_BASE_URL: 'https://old-anthropic.example.com' } };
    const cli = await patchKey(record, { ANTHROPIC_AUTH_TOKEN: OLD }, undefined, { transports });
    expect(cli.provider.envVars.ANTHROPIC_BASE_URL).toBe('https://new-anthropic.example.com');
  });

  it('changes no stored key on an edit that does not touch it', async () => {
    const held = { ANTHROPIC_AUTH_TOKEN: OLD };
    const kept = await patchKey({ ...ordinary, envVars: { ...held } }, held, undefined, { label: 'Renamed' });
    expect(kept.row).toEqual(held);
    expect(kept.provider.apiKey).toBe(OLD);
    expect(kept.provider.envVars).toEqual(held);
  });
});

describe('DELETE /api/providers/services/:slug', () => {
  it('refuses while a binding still names the row, and deletes an unbound one by slug', async () => {
    store.deleteConnection.mockResolvedValueOnce({ deleted: false, reason: 'referenced-by-binding' });
    expect((await request(app()).delete('/api/providers/services/nvidia-nim-2')).status).toBe(409);
    store.deleteConnection.mockResolvedValueOnce({ deleted: true });
    expect((await request(app()).delete('/api/providers/services/nvidia-nim')).status).toBe(200);
    expect(store.deleteConnection).toHaveBeenLastCalledWith(NIM_FREE);
    expect((await request(app()).delete('/api/providers/services/nobody')).status).toBe(404);
  });
});

describe('POST /api/providers/services/:slug/refresh-catalog', () => {
  const listing = ['big-pickle', 'example-paid-model', 'mimo-v2.5-free', 'deepseek-v4-flash-free'];

  it('commits a settings save during the probe and applies the result to the saved plan', async () => {
    const current = graphFixture();
    store.readGraph.mockImplementation(async () => structuredClone(current));
    store.saveConnectionSettings.mockImplementation(async next => {
      current.connections[current.connections.findIndex(row => row.id === next.id)] = { ...next, revision: next.revision + 1 };
      return next.revision + 1;
    });
    const entered = Promise.withResolvers();
    const result = Promise.withResolvers();
    probe.mockImplementationOnce(() => { entered.resolve(); return result.promise; });
    const refresh = request(app()).post('/api/providers/services/opencode-zen/refresh-catalog').then(response => response);
    let save;
    let settings;
    try {
      await entered.promise;
      save = request(app()).patch('/api/providers/services/opencode-zen').send({ expectedRevision: 1, plan: 'paid', enabled: false })
        .then(response => { settings = response; });
      await vi.waitFor(() => expect(settings?.status).toBe(200));
    } finally {
      result.resolve({ reachable: true, models: listing });
      await Promise.all([refresh, save]);
    }
    expect(await refresh).toMatchObject({ status: 200, body: { service: { plan: 'paid', enabled: false, catalog: { models: listing } } } });
    expect(current.connections[0]).toMatchObject({ plan: 'paid', enabled: false });
  });

  it('gives two plans of one definition different catalogs from one probe answer', async () => {
    probe.mockResolvedValue({ reachable: true, models: listing, contextWindows: { 'big-pickle': 128000 }, error: null });
    const free = await request(app()).post('/api/providers/services/opencode-zen/refresh-catalog');
    const paid = await request(app()).post(`/api/providers/services/${ZEN_PAID}/refresh-catalog`);
    expect(free.status).toBe(200);
    expect(free.body.service.catalog).toMatchObject({ state: 'known', models: ['big-pickle', 'mimo-v2.5-free', 'deepseek-v4-flash-free'], error: null });
    expect(paid.body.service.catalog).toMatchObject({ state: 'known', models: listing, capabilities: { 'big-pickle': { contextWindow: 128000 } } });
    // Its OWN endpoint with its OWN key — never a route's.
    expect(probe).toHaveBeenCalledWith('https://opencode.ai/zen/v1', expect.objectContaining({ apiKey: ZEN_KEY }));
    expect(free.text).not.toContain(ZEN_KEY);
    expect(providerService.refreshProviderModelsBatch).not.toHaveBeenCalled();
  });

  it('lists the whole answer for both NIM plans, where no tier marker exists', async () => {
    probe.mockResolvedValue({ reachable: true, models: listing, contextWindows: {}, error: null });
    const free = await request(app()).post('/api/providers/services/nvidia-nim/refresh-catalog');
    const paid = await request(app()).post('/api/providers/services/nvidia-nim-2/refresh-catalog');
    expect(free.body.service.catalog.models).toEqual(listing);
    expect(paid.body.service.catalog.models).toEqual(listing);
    expect(free.body.service.plan).toBe('free');
    expect(paid.body.service.plan).toBe('paid');
  });

  it('reads the key of an environment service from its variable, not from the row', async () => {
    const fixture = graphFixture();
    Object.assign(fixture.connections.find((row) => row.id === NIM_FREE), { credentialVia: 'env', credentials: { apiKey: 'example-stored-key' } });
    store.readGraph.mockResolvedValue(fixture);
    vi.stubEnv('NVIDIA_API_KEY', 'example-environment-key');
    probe.mockResolvedValue({ reachable: true, models: listing, contextWindows: {}, error: null });
    try {
      const res = await request(app()).post('/api/providers/services/nvidia-nim/refresh-catalog');
      expect(res.body.service.catalog).toMatchObject({ state: 'known', models: listing });
      expect(probe).toHaveBeenCalledWith('https://integrate.api.nvidia.com/v1', expect.objectContaining({ apiKey: 'example-environment-key' }));
    } finally { vi.unstubAllEnvs(); }
  });

  it('keeps the previous catalog on a failure, with the secret stripped from the reason', async () => {
    probe.mockResolvedValue({ reachable: true, models: null, contextWindows: null, error: `authentication required for ${ZEN_KEY}` });
    const res = await request(app()).post('/api/providers/services/opencode-zen/refresh-catalog');
    expect(res.status).toBe(200);
    expect(res.body.service.catalog).toMatchObject({ state: 'failed', models: ['old-free'] });
    expect(res.body.service.catalog.error).toContain(REDACTED_CREDENTIAL);
    expect(res.body.service.catalog.error).not.toContain(ZEN_KEY);
    expect(store.saveConnectionSettings.mock.calls[0][0].catalog.error).not.toContain(ZEN_KEY);
  });

  it('sends no request carrying the key to a base URL the endpoint guard refuses', async () => {
    const blocked = graphFixture();
    blocked.connections[0].transports.openai.baseUrl = 'https://untrusted.example.com/v1';
    store.readGraph.mockResolvedValue(blocked);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const res = await request(app()).post('/api/providers/services/opencode-zen/refresh-catalog');
    expect(res.status).toBe(200);
    expect(probe).not.toHaveBeenCalled();
    expect(res.body.service.catalog).toMatchObject({ state: 'failed', models: ['old-free'] });
    expect(res.body.service.catalog.error).toContain('Endpoint blocked');
  });

  it('records a successful empty answer as known-and-empty', async () => {
    probe.mockResolvedValue({ reachable: true, models: [], contextWindows: {}, error: null });
    const res = await request(app()).post('/api/providers/services/opencode-zen/refresh-catalog');
    expect(res.body.service.catalog).toMatchObject({ state: 'known', models: [], error: null });
  });

  it('asks the signing-in program for a harness catalog, and reports a missing binary as failed, never []', async () => {
    harnessModels.mockResolvedValue({ ok: false, reason: 'Claude Code is not installed on this host.', models: [], updated: [] });
    const res = await request(app()).post('/api/providers/services/claude-subscription/refresh-catalog');
    expect(harnessModels).toHaveBeenCalledWith('claude', { probeOnly: true });
    expect(res.body.service.catalog).toMatchObject({ state: 'failed', models: ['claude-example'], error: 'Claude Code is not installed on this host.' });
    expect(probe).not.toHaveBeenCalled();

    harnessModels.mockResolvedValue({ ok: true, models: ['claude-a', 'claude-b'], updated: [] });
    const ok = await request(app()).post('/api/providers/services/claude-subscription/refresh-catalog');
    expect(ok.body.service.catalog).toMatchObject({ state: 'known', models: ['claude-a', 'claude-b'] });
  });

  // Codex's row now has its own lister (`listModels`, driving `codex
  // app-server` — services/harnesses.js #8497) and no longer needs this
  // fallback. But Claude Code still has neither `modelsArgs` nor `listModels`
  // — its catalog is read from a per-record on-disk cache, only reachable
  // through a bound route's own toolkit lister — so `listByHarness` still
  // falls back to one when the harness itself refuses with `noLister`.
  it('falls back to a bound route\'s own lister when the harness has no models command', async () => {
    const withRoute = graphFixture();
    withRoute.bindings.push({ id: '99999999-9999-4999-8999-999999999999', revision: 1, connectionId: CLAUDE_SUB, harnessId: 'claude', variantKey: 'default', label: 'Claude', enabled: true, selectedModels: [] });
    withRoute.routes.push({ providerId: 'example-claude-tui', bindingId: '99999999-9999-4999-8999-999999999999' });
    store.readGraph.mockResolvedValue(withRoute);
    harnessModels.mockResolvedValue({ ok: false, reason: 'Claude Code has no command for listing its models.', noLister: true, models: [], updated: [] });
    providerService.fetchProviderModels.mockResolvedValue(['claude-new', 'claude-example']);

    const res = await request(app()).post('/api/providers/services/claude-subscription/refresh-catalog');
    expect(providerService.fetchProviderModels).toHaveBeenCalledWith('example-claude-tui');
    expect(res.body.service.catalog).toMatchObject({ state: 'known', models: ['claude-new', 'claude-example'] });
  });

  it('refreshes a derived preset through its service catalog, never onto the record alone', async () => {
    const preset = { id: 'example-claude-tui', name: 'Claude', type: 'tui', command: 'claude', models: ['claude-example'], harnessId: 'claude', method: 'tui', serviceId: 'claude-subscription' };
    providerService.getProviderById.mockResolvedValue(preset);
    harnessModels.mockResolvedValue({ ok: true, models: ['claude-a', 'claude-b'], updated: [] });
    const res = await request(app()).post('/api/providers/example-claude-tui/refresh-models');
    expect(res.status).toBe(200);
    expect(providerService.refreshProviderModels).not.toHaveBeenCalled();
    expect(store.saveConnectionSettings).toHaveBeenCalledWith(expect.objectContaining({ id: CLAUDE_SUB, catalog: expect.objectContaining({ state: 'known', models: ['claude-a', 'claude-b'] }) }));

    harnessModels.mockResolvedValue({ ok: false, reason: 'Claude Code is not installed on this host.', models: [], updated: [] });
    const failed = await request(app()).post('/api/providers/example-claude-tui/refresh-models');
    expect(failed.status).toBe(502);
    expect(failed.body.error).toContain('not installed');
  });

  it('replaces only the refreshed preset narrowing, preserving it on failure and on service refresh', async () => {
    const preset = { id: 'example-claude-cli', name: 'Example Claude', type: 'cli', command: 'claude', models: ['claude-example'], catalogNarrowing: ['claude-example'], harnessId: 'claude', method: 'cli', serviceId: 'claude-subscription' };
    const sibling = { ...preset, id: 'example-claude-sibling' };
    providerService.getAllProviders.mockResolvedValue({ providers: [preset, sibling] });
    providerService.getProviderById.mockResolvedValue(preset);
    harnessModels.mockResolvedValue({ ok: false, reason: 'Catalog unavailable' });
    expect((await request(app()).post(`/api/providers/${preset.id}/refresh-models`)).status).toBe(502);
    for (const [patches] of providerService.applyProviderPatches.mock.calls) {
      expect(patches[preset.id]?.catalogNarrowing).not.toBeNull();
    }

    harnessModels.mockResolvedValue({ ok: true, models: ['claude-new', 'claude-example'] });
    providerService.applyProviderPatches.mockClear();
    expect((await request(app()).post('/api/providers/services/claude-subscription/refresh-catalog')).status).toBe(200);
    for (const [patches] of providerService.applyProviderPatches.mock.calls) {
      expect(patches[preset.id]?.catalogNarrowing).not.toBeNull();
    }

    providerService.applyProviderPatches.mockClear();
    expect((await request(app()).post(`/api/providers/${preset.id}/refresh-models`)).status).toBe(200);
    const patches = Object.assign({}, ...providerService.applyProviderPatches.mock.calls.map(([value]) => value));
    expect(patches[preset.id]).toMatchObject({ models: ['claude-new', 'claude-example'], catalogNarrowing: null });
    expect(patches[sibling.id]?.catalogNarrowing).not.toBeNull();
    expect(patches[sibling.id]?.models ?? sibling.models).toEqual(['claude-example']);
  });

  it('clears the narrowing on both modes of a preset when either mode refreshes', async () => {
    const cli = { id: 'example-claude', name: 'Example Claude', type: 'cli', command: 'claude', models: ['claude-old'], catalogNarrowing: ['claude-old'], harnessId: 'claude', method: 'cli', serviceId: 'claude-subscription' };
    const tui = { ...cli, id: 'example-claude-tui', name: 'Example Claude TUI', type: 'tui', method: 'tui' };
    providerService.getAllProviders.mockResolvedValue({ providers: [cli, tui] });
    providerService.getProviderById.mockResolvedValue(tui);
    harnessModels.mockResolvedValue({ ok: true, models: ['claude-new', 'claude-old'] });
    providerService.applyProviderPatches.mockClear();
    expect((await request(app()).post(`/api/providers/${tui.id}/refresh-models`)).status).toBe(200);
    const patches = Object.assign({}, ...providerService.applyProviderPatches.mock.calls.map(([value]) => value));
    for (const id of [cli.id, tui.id]) {
      expect(patches[id]).toMatchObject({ models: ['claude-new', 'claude-old'], catalogNarrowing: null });
    }
  });

  it('refuses a row with no definition to list through, and 404s an unknown slug', async () => {
    const res = await request(app()).post(`/api/providers/services/${LEGACY}/refresh-catalog`);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('SERVICE_DEFINITION_UNKNOWN');
    expect((await request(app()).post('/api/providers/services/nobody/refresh-catalog')).status).toBe(404);
    expect(probe).not.toHaveBeenCalled();
  });
});

describe.each([
  { runtime: 'mtplx', port: 8000, getSavedLaunch: mtplxManager.getMtplxSavedLaunch, ensureRunning: mtplxManager.ensureMtplxRunning },
  { runtime: 'slotstream', port: 5564, getSavedLaunch: slotstreamManager.getSlotstreamSavedLaunch, ensureRunning: slotstreamManager.ensureSlotstreamRunning },
])('managed $runtime catalog refresh', ({ runtime, port, getSavedLaunch, ensureRunning }) => {
  const serviceId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const endpoint = `http://127.0.0.1:${port}/v1`;
  const servicePath = `/api/providers/services/${runtime}/refresh-catalog`;
  const presetPath = `/api/providers/opencode-${runtime}/refresh-models`;
  const catalogPaths = [['service', servicePath], ['preset', presetPath]];
  const models = [`${runtime}-served`];

  const runtimeFixture = (baseUrl = endpoint) => ({
    connections: [instance({
      id: serviceId, kind: 'api', slug: runtime, definitionId: runtime, plan: 'local',
      transports: { openai: { baseUrl } },
    })],
    bindings: [],
    routes: [],
  });

  beforeEach(() => {
    store.readGraph.mockResolvedValue(runtimeFixture());
    providerService.getProviderById.mockResolvedValue({
      id: `opencode-${runtime}`, name: `OpenCode ${runtime}`, type: 'cli', command: 'opencode',
      models, harnessId: 'opencode', method: 'cli', serviceId: runtime,
    });
    probe.mockResolvedValue({ reachable: true, models, contextWindows: {} });
    ensureRunning.mockResolvedValue({ ready: true, reason: null });
    getSavedLaunch.mockResolvedValue({ model: 'example-checkpoint', port, raw: { model: 'example-checkpoint', port } });
    isPortInUse.mockResolvedValue(false);
  });

  it.each(catalogPaths)('wakes the managed daemon before probing from the %s route', async (_surface, path) => {
    const res = await request(app()).post(path);
    expect(res.status).toBe(200);
    expect(ensureRunning).toHaveBeenCalledTimes(1);
    expect(probe).toHaveBeenCalledWith(endpoint, expect.any(Object));
    expect(ensureRunning).toHaveBeenCalledBefore(probe);
    expect(res.body.service?.catalog.models ?? res.body.models).toEqual(models);
    expect(store.saveConnectionSettings).toHaveBeenCalledWith(expect.objectContaining({
      id: serviceId, catalog: expect.objectContaining({ state: 'known', models }),
    }));
  });

  it.each(catalogPaths)('probes an external daemon without a saved launch from the %s route', async (_surface, path) => {
    getSavedLaunch.mockResolvedValue({ model: null, port: null, raw: {} });
    isPortInUse.mockResolvedValue(true);
    const res = await request(app()).post(path);
    expect(res.status).toBe(200);
    expect(isPortInUse).toHaveBeenCalledWith(port);
    expect(probe).toHaveBeenCalledWith(endpoint, expect.any(Object));
    expect(res.body.service?.catalog.models ?? res.body.models).toEqual(models);
    expect(ensureRunning).not.toHaveBeenCalled();
  });

  it('returns a typed refusal when there is no listener or saved launch', async () => {
    getSavedLaunch.mockResolvedValue({ model: null, port: null, raw: {} });
    const res = await request(app()).post(presetPath);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe(`${runtime.toUpperCase()}_STOPPED`);
    expect(res.body.context.refreshNotice).toEqual({ runtime, manageUrl: `/models/llms-runtimes/${runtime}` });
    expect(res.body.error).toContain('Runtimes');
    expect(ensureRunning).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();
    expect(console.error).not.toHaveBeenCalled();
  });

  it('reports a wake failure before probing', async () => {
    ensureRunning.mockResolvedValue({ ready: false, reason: 'Daemon exited while loading' });
    const res = await request(app()).post(presetPath);
    expect(res.status).toBe(502);
    expect(res.body.code).toBe(`${runtime.toUpperCase()}_START_FAILED`);
    expect(res.body.error).toContain('Daemon exited while loading');
    expect(probe).not.toHaveBeenCalled();
  });

  it('probes a remote endpoint without consulting the local daemon', async () => {
    const remoteEndpoint = `http://192.0.2.10:${port}/v1`;
    store.readGraph.mockResolvedValue(runtimeFixture(remoteEndpoint));
    const res = await request(app()).post(servicePath);
    expect(res.status).toBe(200);
    expect(getSavedLaunch).not.toHaveBeenCalled();
    expect(isPortInUse).not.toHaveBeenCalled();
    expect(ensureRunning).not.toHaveBeenCalled();
    expect(probe).toHaveBeenCalledWith(remoteEndpoint, expect.any(Object));
  });

  it('requires host control before waking a daemon on either route', async () => {
    const mounts = [['/api/providers', providerRouter()]];
    const workflows = catalogPaths.map(([, path]) => ['post', path, undefined, ensureRunning, 200]);
    for (const workflow of workflows) await expectRemoteRefusal(mounts, workflow);
    await expectAuthorizedWorkflows({ auth, mounts, workflows });
  });
});

describe('generic endpoint trust boundary', () => {
  const endpoint = 'https://preview.example.com/v1';
  const key = 'example-preview-key';
  const body = { definitionId: 'openai-compatible', slug: 'preview', plan: 'free', transports: { openai: { baseUrl: endpoint } }, credentials: { apiKey: key } };
  const connection = (trustedEndpointOrigin) => instance({ id: LEGACY, kind: 'api', slug: 'preview', definitionId: 'openai-compatible',
    plan: 'free', transports: body.transports, credentials: body.credentials, trustedEndpointOrigin });

  it('stores only explicit HTTPS origin consent, without probing or returning the key', async () => {
    const result = await request(app()).post('/api/providers/services').send({ ...body, trustCustomEndpoint: true });
    expect(result.status).toBe(201);
    expect(result.body.service).toMatchObject({ trustedEndpointOrigin: 'https://preview.example.com', readiness: 'ready' });
    expect(result.text).not.toContain(key);
    expect(probe).not.toHaveBeenCalled();
    const [fragment] = store.writeGraph.mock.calls.at(-1);
    expect(fragment.connections[0].trustedEndpointOrigin).toBe('https://preview.example.com');
    const invalid = await request(app()).post('/api/providers/services').send({ ...body, trustCustomEndpoint: true,
      transports: { openai: { baseUrl: 'https://169.254.169.254/v1' } } });
    expect(invalid.status).toBe(400);
  });

  it('refreshes only the explicitly trusted origin with its own key', async () => {
    const fixture = graphFixture();
    fixture.connections = [connection('https://preview.example.com')];
    store.readGraph.mockResolvedValue(fixture);
    probe.mockResolvedValue({ reachable: true, models: ['stealth/preview'], contextWindows: {}, error: null });
    const result = await request(app()).post('/api/providers/services/preview/refresh-catalog');
    expect(result.body.service.catalog).toMatchObject({ state: 'known', models: ['stealth/preview'] });
    expect(probe).toHaveBeenCalledWith(endpoint, expect.objectContaining({ apiKey: key }));
    probe.mockClear();
    fixture.connections[0].transports = { openai: { baseUrl: 'https://different.example.com/v1' } };
    const refused = await request(app()).post('/api/providers/services/preview/refresh-catalog');
    expect(refused.body.service.catalog.state).toBe('failed');
    expect(probe).not.toHaveBeenCalled();
  });

  it('refuses reusing a key on another origin without explicit re-entry', async () => {
    const fixture = graphFixture();
    fixture.connections = [connection('https://preview.example.com')];
    store.readGraph.mockResolvedValue(fixture);
    const result = await request(app()).patch('/api/providers/services/preview').send({ expectedRevision: 1, trustCustomEndpoint: true,
      transports: { openai: { baseUrl: 'https://different.example.com/v1' } } });
    expect(result.status).toBe(400);
    expect(result.body.code).toBe('SERVICE_KEY_REBIND_REQUIRED');
    expect(store.saveConnectionSettings).not.toHaveBeenCalled();
  });
});
