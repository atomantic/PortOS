/**
 * A connection edit that the process does not live to finish (#26449).
 *
 * Real graph service, real `portos_test` rows and a real toolkit provider file
 * in a temp dir: the edit is cut off right after its store call, then the next
 * boot pass runs. The planning policy is pinned in
 * `server/lib/provider/providerGraphRecords.test.js`, the rows in
 * `providerGraphStore.db.test.js`.
 *
 * Fixtures are synthetic. Runs via `npm run test:db` only.
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkHealth, close, ensureSchema, query } from '../../lib/db.js';
import { requireDbOrSkip } from '../../lib/dbTestGate.js';
import { createProviderService } from '../../lib/aiToolkit/providers.js';
import { setAIToolkitInstance } from '../../lib/aiToolkitState.js';

const stop = vi.hoisted(() => ({ afterSave: false }));
vi.mock('./providerGraphStore.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    saveConnectionSettings: async (...args) => {
      const revision = await actual.saveConnectionSettings(...args);
      if (stop.afterSave) throw new Error('process stopped');
      return revision;
    },
  };
});
vi.mock('../credentialBootstrapApps.js', () => ({ listCredentialBootstraps: async () => ({}) }));

const graph = await import('./providerGraph.js');
const store = await import('./providerGraphStore.js');

const health = await checkHealth().catch((err) => ({ connected: false, error: err?.message }));
if (health.connected) await ensureSchema();
const runDb = requireDbOrSkip('services/provider/providerGraph.db.test', health.connected,
  `Postgres not reachable (${health.error || 'no connection'})`);

const OLD_KEY = 'example-old-key';
const NEW_KEY = 'example-new-key';
const OLLAMA = {
  id: randomUUID(), revision: 1, kind: 'ollama', label: 'Ollama', slug: 'ollama', definitionId: 'ollama', plan: 'local',
  transports: { openai: { baseUrl: 'http://127.0.0.1:11434/v1' }, anthropic: { baseUrl: 'http://127.0.0.1:11434' } },
  credentials: { ANTHROPIC_AUTH_TOKEN: OLD_KEY }, catalog: { state: 'known', models: ['example-model'] },
};
const preset = (harnessId, envVars) => ({
  id: `example-${harnessId}`, name: harnessId, type: 'cli', command: harnessId, enabled: true, ollamaBacked: true,
  models: ['example-model'], harnessId, method: 'cli', serviceId: 'ollama', envVars,
});
const CLAUDE = preset('claude', { ANTHROPIC_BASE_URL: 'http://127.0.0.1:11434', ANTHROPIC_AUTH_TOKEN: OLD_KEY });
const OPENCODE = preset('opencode', {
  OPENCODE_CONFIG_CONTENT: JSON.stringify({ provider: { ollama: { options: { baseURL: 'http://127.0.0.1:11434/v1' } } } }),
});

describe.skipIf(!runDb)('an interrupted connection edit', () => {
  let dataDir;
  let providers;

  const clearRows = async () => {
    for (const table of ['ai_route_bindings', 'ai_harness_bindings', 'ai_connections']) await query(`DELETE FROM ${table}`);
  };
  const boot = async () => {
    graph.resetProviderGraphState();
    await graph.initProviderGraph();
  };
  const start = async (records, connections = []) => {
    await store.writeGraph({ connections, bindings: [], routes: [] });
    await writeFile(join(dataDir, 'providers.json'), JSON.stringify({
      activeProvider: null, providers: Object.fromEntries(records.map((record) => [record.id, record])),
    }));
    await boot();
  };
  const edit = async (changes) => {
    const [connection] = (await store.readGraph()).connections;
    return graph.updateConnectionSettings({ connectionId: connection.id, expectedRevision: connection.revision, ...changes });
  };
  const interruptedEdit = async (changes, whileStopped = async () => {}) => {
    stop.afterSave = true;
    await expect(edit(changes)).rejects.toThrow('process stopped');
    stop.afterSave = false;
    graph.resetProviderGraphState();
    await whileStopped();
    await boot();
  };
  const pendingRoutes = async () => (await store.readGraph()).routes.map((route) => route.pending);

  beforeEach(async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await clearRows();
    dataDir = await mkdtemp(join(tmpdir(), 'portos-provider-graph-db-'));
    providers = createProviderService({ dataDir, providersCacheTtlMs: 0, onProvidersSaved: () => graph.onProvidersSaved() });
    setAIToolkitInstance({ services: { providers } });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    stop.afterSave = false;
    graph.resetProviderGraphState();
    setAIToolkitInstance(null);
    await rm(dataDir, { recursive: true, force: true });
  });

  afterAll(async () => {
    await clearRows().catch(() => {});
    await close();
  });

  it('clears the key on the provider in the next pass', async () => {
    await start([{ id: 'example-api', name: 'Example', type: 'api', endpoint: 'https://api.example.com/v1', apiKey: OLD_KEY, models: ['example-model'] }]);

    await interruptedEdit({ credentials: { apiKey: null } });

    expect((await providers.getProviderById('example-api')).apiKey).toBe('');
    expect((await store.readGraph()).connections[0].credentials).toEqual({});
    expect(await pendingRoutes()).toEqual([null]);
  });

  it('moves a derived preset to the new endpoint, its inline config included', async () => {
    await start([OPENCODE], [OLLAMA]);
    await edit({ label: 'Materialized' });
    expect((await providers.getProviderById(OPENCODE.id)).envVars.OPENCODE_CONFIG_CONTENT).toContain('127.0.0.1:11434');

    await interruptedEdit({ transports: { openai: { baseUrl: 'http://127.0.0.1:12345/v1' } } });

    const moved = await providers.getProviderById(OPENCODE.id);
    expect(moved.envVars.OPENCODE_CONFIG_CONTENT).toContain('127.0.0.1:12345');
    expect(moved.envVars.OPENCODE_CONFIG_CONTENT).not.toContain('127.0.0.1:11434');
    expect(moved.endpoint).toBe('http://127.0.0.1:12345/v1');
    expect(await pendingRoutes()).toEqual([null]);
  });

  it('finishes when an earlier edit changed which values the preset carries', async () => {
    await start([CLAUDE], [OLLAMA]);
    await edit({ credentials: { apiKey: null } });
    await edit({ credentials: { ANTHROPIC_AUTH_TOKEN: OLD_KEY } });

    await interruptedEdit({ credentials: { ANTHROPIC_AUTH_TOKEN: NEW_KEY } });

    expect((await providers.getProviderById(CLAUDE.id)).envVars.ANTHROPIC_AUTH_TOKEN).toBe(NEW_KEY);
    expect(await pendingRoutes()).toEqual([null]);
  });

  it('finishes one preset without overwriting another that changed while stopped', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await start([CLAUDE, OPENCODE], [OLLAMA]);
    const byHand = { ...CLAUDE.envVars, ANTHROPIC_AUTH_TOKEN: 'example-hand-edited-key' };

    await interruptedEdit(
      { transports: { openai: { baseUrl: 'http://127.0.0.1:12345/v1' }, anthropic: { baseUrl: 'http://127.0.0.1:12345' } } },
      () => providers.applyProviderPatches({ [CLAUDE.id]: { envVars: byHand } }),
    );

    expect((await providers.getProviderById(CLAUDE.id)).envVars).toEqual(byHand);
    expect((await providers.getProviderById(OPENCODE.id)).envVars.OPENCODE_CONFIG_CONTENT).toContain('127.0.0.1:12345');
  });

  it('leaves the routes editable after an edit that changes no provider', async () => {
    await start([CLAUDE], [OLLAMA]);
    await edit({ label: 'First' });
    await edit({ label: 'Second' });
    await edit({ label: 'Third' });
    expect(await pendingRoutes()).toEqual([null]);
  });
});
