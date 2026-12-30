/**
 * A service write is visible to the composite resolver and the credential pool
 * at once (#27902): real service and graph calls over real `portos_test` rows,
 * with the clock stopped so the read cache's TTL can never be what refreshes it.
 *
 * Fixtures are synthetic. Runs via `npm run test:db` only.
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkHealth, close, ensureSchema, query } from '../../lib/db.js';
import { requireDbOrSkip } from '../../lib/dbTestGate.js';
import { createProviderService } from '../../lib/aiToolkit/providers.js';
import { setAIToolkitInstance } from '../../lib/aiToolkitState.js';

vi.mock('../credentialBootstrapApps.js', () => ({
  listCredentialBootstraps: async () => ({}),
  presentCredentialBootstraps: () => [],
}));
vi.mock('../settings.js', () => ({
  settingsEvents: { on: () => {}, emit: () => {} },
  getSettings: async () => ({ harnesses: { pi: { enabled: true } } }),
  updateSettingsWith: async () => ({}),
}));

const graph = await import('./providerGraph.js');
const services = await import('./providerServices.js');
const composite = await import('../compositeProviders.js');
const { openCredentialSession, resetCredentialPoolRuntime } = await import('./credentialPoolRuntime.js');

const health = await checkHealth().catch((err) => ({ connected: false, error: err?.message }));
if (health.connected) await ensureSchema();
const runDb = requireDbOrSkip('services/provider/providerGraphReadCache.db.test', health.connected,
  `Postgres not reachable (${health.error || 'no connection'})`);

const ROUTER = 'https://openrouter.ai/api/v1';
const PRIMARY = 'example-primary-key-0001';
const ROTATED = 'example-rotated-key-0002';
const BACKUP = 'example-backup-key-0003';
const COMPOSITE = 'pi.tui@openrouter';

const session = (apiKey) => openCredentialSession(
  { id: 'example-preset', type: 'api', serviceId: 'openrouter', endpoint: ROUTER, apiKey }, 'example-model',
);
const describeIt = () => composite.describeCompositeProvider(COMPOSITE);
const catalogSlugs = async () => (await composite.buildProviderCatalog()).services.map((service) => service.slug);

const createRouter = () => services.createService({
  definitionId: 'openrouter',
  slug: 'openrouter',
  plan: 'paid',
  credentials: {
    apiKey: PRIMARY,
    credentialPool: { entries: [{ id: 'key-b', label: 'Backup', source: 'stored', apiKey: BACKUP, origin: 'https://openrouter.ai', enabled: true }] },
  },
});

describe.skipIf(!runDb)('a service write is visible without waiting for the TTL', () => {
  let dataDir;

  const clearRows = async () => {
    for (const table of ['ai_route_bindings', 'ai_harness_bindings', 'ai_connections']) await query(`DELETE FROM ${table}`);
  };
  // Leave a cached copy of the current graph behind, as a picker or a run would.
  const warm = async () => {
    await describeIt();
    await session(PRIMARY);
    await composite.buildProviderCatalog();
  };

  beforeEach(async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await clearRows();
    dataDir = await mkdtemp(join(tmpdir(), 'portos-provider-read-cache-db-'));
    await writeFile(join(dataDir, 'providers.json'), JSON.stringify({ activeProvider: null, providers: {} }));
    setAIToolkitInstance({ services: { providers: createProviderService({ dataDir, providersCacheTtlMs: 0 }) } });
    graph.resetProviderGraphState();
    await graph.initProviderGraph();
    resetCredentialPoolRuntime();
    vi.spyOn(Date, 'now').mockReturnValue(Date.now());
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    graph.resetProviderGraphState();
    setAIToolkitInstance(null);
    await rm(dataDir, { recursive: true, force: true });
  });

  afterAll(async () => {
    await clearRows().catch(() => {});
    await close();
  });

  it('after createService', async () => {
    await warm();
    expect(await describeIt()).toMatchObject({ code: 'service-unknown' });

    await createRouter();

    expect(await describeIt()).toMatchObject({ eligible: true });
    expect(await session(PRIMARY)).not.toBeNull();
    expect(await catalogSlugs()).toEqual(['openrouter']);
  });

  it('after refreshServiceCatalog', async () => {
    await createRouter();
    await warm();

    await services.refreshServiceCatalog('openrouter', { probe: async () => ({ reachable: true, models: ['example/fresh-model'] }) });

    expect((await describeIt()).record.models).toEqual(['example/fresh-model']);
    const { services: [row] } = await composite.buildProviderCatalog();
    expect(row.catalog.models).toEqual(['example/fresh-model']);
  });

  it('after updateService', async () => {
    await createRouter();
    await warm();

    const { service } = await services.getService('openrouter');
    await services.updateService('openrouter', { expectedRevision: service.revision, credentials: { apiKey: ROTATED } });
    expect(await session(PRIMARY)).toBeNull();
    expect(await session(ROTATED)).not.toBeNull();

    const next = (await services.getService('openrouter')).service;
    await services.updateService('openrouter', { expectedRevision: next.revision, enabled: false });
    expect(await session(ROTATED)).toBeNull();
    expect(await describeIt()).toMatchObject({ code: 'service-disabled' });
  });

  it('after removeConnection', async () => {
    const { service } = await createRouter();
    await warm();

    await graph.removeConnection(service.id);

    expect(await describeIt()).toMatchObject({ code: 'service-unknown' });
    expect(await session(PRIMARY)).toBeNull();
    expect(await catalogSlugs()).toEqual([]);
  });

  it('after a reconciliation pass imports a legacy provider', async () => {
    expect(await catalogSlugs()).toEqual([]);
    await writeFile(join(dataDir, 'providers.json'), JSON.stringify({
      activeProvider: null,
      providers: { 'example-api': { id: 'example-api', name: 'Example', type: 'api', endpoint: 'https://api.example.com/v1', apiKey: PRIMARY, models: ['example-model'] } },
    }));

    await graph.reconcileProviderGraph('manual');

    expect(await catalogSlugs()).toHaveLength(1);
  });
});
