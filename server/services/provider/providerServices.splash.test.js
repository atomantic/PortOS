/**
 * Managed Splash derived service ownership, removal/reuse lifecycle, and
 * stale-snapshot concurrency guard tests.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const graphState = vi.hoisted(() => ({ current: { connections: [], bindings: [], routes: [] } }));
const settingsState = vi.hoisted(() => ({ current: {} }));
const store = vi.hoisted(() => ({
  readGraph: vi.fn(async () => structuredClone(graphState.current)),
  writeGraph: vi.fn(async ({ connections = [] }) => {
    for (const connection of connections) {
      const idx = graphState.current.connections.findIndex((row) => row.id === connection.id);
      if (idx >= 0) graphState.current.connections[idx] = structuredClone(connection);
      else graphState.current.connections.push(structuredClone(connection));
    }
    return { connections: connections.length, bindings: 0, routes: 0 };
  }),
  saveConnectionSettings: vi.fn(async (connection) => {
    const idx = graphState.current.connections.findIndex((row) => row.id === connection.id);
    if (idx < 0) return null;
    const revision = (graphState.current.connections[idx].revision || 1) + 1;
    graphState.current.connections[idx] = { ...structuredClone(connection), revision };
    return revision;
  }),
  applyReconciliation: vi.fn(async () => {}),
  applyServiceColumnBackfill: vi.fn(async () => {}),
  mergeServiceInstances: vi.fn(async () => {}),
}));
vi.mock('./providerGraphStore.js', () => store);
vi.mock('../settings.js', () => ({
  settingsEvents: { on: () => {}, emit: () => {} },
  getSettings: vi.fn(async () => structuredClone(settingsState.current)),
  updateSettingsWith: vi.fn(async (mutate) => {
    settingsState.current = await mutate(structuredClone(settingsState.current));
    return settingsState.current;
  }),
}));
vi.mock('./providerRuntimeInstaller.js', async (importOriginal) => ({
  ...(await importOriginal()),
  peekProviderRuntimeStatuses: () => ({ claude: { installed: true, version: '2.0.0' } }),
}));
const toolkitState = vi.hoisted(() => ({ toolkit: null }));
vi.mock('../../lib/aiToolkitState.js', () => ({ requireToolkit: () => toolkitState.toolkit, setAIToolkitInstance: () => {} }));

const { createProviderService } = await import('../../lib/aiToolkit/providers.js');
const graph = await import('./providerGraph.js');
const composite = await import('../compositeProviders.js');
const { isManagedSplashConnection, managedSplashConnectionId, syncSplashServiceInstances } = await import('./providerServices.js');
const { getSelectableProviders } = await import('./providers.js');
const { resolveProviderAndModel } = await import('../promptRunner.js');

const uuid = (n) => `${n}${n}${n}${n}${n}${n}${n}${n}-${n}${n}${n}${n}-4${n}${n}${n}-8${n}${n}${n}-${n}${n}${n}${n}${n}${n}${n}${n}${n}${n}${n}${n}`;

let dataDir;
beforeEach(async () => {
  vi.clearAllMocks();
  dataDir = await mkdtemp(join(tmpdir(), 'portos-splash-services-'));
  toolkitState.toolkit = {
    services: {
      providers: createProviderService({
        dataDir,
        providersCacheTtlMs: 0,
        onProvidersSaved: () => graph.onProvidersSaved(),
        resolveCompositeProvider: composite.resolveCompositeProvider,
        resolveProviderAvailability: composite.resolveDerivedProviderAvailability,
      }),
    },
  };
  graphState.current = { connections: [], bindings: [], routes: [] };
  settingsState.current = {};
  composite.invalidateCompositeCache();
  graph.resetProviderGraphState();
  await graph.initProviderGraph();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dataDir, { recursive: true, force: true });
});

const providerService = () => toolkitState.toolkit.services.providers;

describe('syncSplashServiceInstances ownership and lifecycle', () => {
  it('never modifies a colliding non-Splash connection or copies its credentials', async () => {
    const userOpenAi = {
      id: uuid(2),
      revision: 3,
      kind: 'api',
      label: 'My Remote OpenAI Named splash-8010',
      slug: 'splash-8010',
      definitionId: 'openai',
      plan: 'paid',
      enabled: true,
      credentialVia: 'stored',
      transports: { openai: { baseUrl: 'https://api.openai.com/v1' } },
      credentials: { apiKey: 'sk-unrelated-secret-key' },
      catalog: { state: 'known', models: ['gpt-5'] },
    };
    graphState.current.connections.push(structuredClone(userOpenAi));

    const changed = await syncSplashServiceInstances(
      [{ port: 8010, name: 'Custom Slot', model: 'qwen4-35b-a3b' }],
      { reconcileAbsent: true },
    );

    expect(changed).toEqual([]);
    expect(store.writeGraph).not.toHaveBeenCalled();
    expect(store.saveConnectionSettings).not.toHaveBeenCalled();
    expect(graphState.current.connections).toEqual([userOpenAi]);
    expect(isManagedSplashConnection(graphState.current.connections[0], 8010)).toBe(false);

    // Explicitly disabling port 8010 must also leave the colliding connection untouched.
    const disabled = await syncSplashServiceInstances([], { disablePorts: [8010] });
    expect(disabled).toEqual([]);
    expect(graphState.current.connections).toEqual([userOpenAi]);
  });

  it('never modifies a user-created Splash connection that lacks managed ownership identity', async () => {
    const userSplash = {
      id: uuid(4),
      revision: 2,
      kind: 'splash',
      label: 'Remote LAN Splash',
      slug: 'splash-8010',
      definitionId: 'splash',
      plan: 'local',
      enabled: true,
      credentialVia: 'stored',
      transports: {
        openai: { baseUrl: 'http://127.0.0.1:8010/v1' },
        anthropic: { baseUrl: 'http://127.0.0.1:8010' },
      },
      credentials: { apiKey: 'user-custom-token' },
      catalog: { state: 'known', models: ['custom-model'] },
    };
    graphState.current.connections.push(structuredClone(userSplash));

    const changed = await syncSplashServiceInstances(
      [{ port: 8010, name: 'Local Slot', model: 'qwen4-35b-a3b' }],
      { reconcileAbsent: true },
    );

    expect(changed).toEqual([]);
    expect(store.saveConnectionSettings).not.toHaveBeenCalled();
    expect(graphState.current.connections).toEqual([userSplash]);
    expect(isManagedSplashConnection(graphState.current.connections[0], 8010)).toBe(false);
  });

  it('disables absent managed Splash services while preserving user presets, then re-enables and re-derives on port reuse', async () => {
    const initialModel = 'inkling2-mini';
    const registered = await syncSplashServiceInstances([{ port: 8010, name: 'Writing Slot', model: initialModel }]);
    expect(registered).toEqual(['splash-8010']);

    const row = graphState.current.connections.find((c) => c.slug === 'splash-8010');
    expect(row).toMatchObject({
      id: managedSplashConnectionId(8010),
      slug: 'splash-8010',
      definitionId: 'splash',
      kind: 'splash',
      plan: 'local',
      enabled: true,
      credentials: { apiKey: 'local-only', ANTHROPIC_AUTH_TOKEN: 'splash' },
      catalog: { state: 'known', models: [initialModel] },
    });
    expect(isManagedSplashConnection(row, 8010)).toBe(true);

    // Save a derived user preset pointing at splash-8010.
    await providerService().createProvider({
      id: 'my-splash-preset',
      name: 'My Writing Rig',
      type: 'cli',
      command: 'claude',
      args: ['--print'],
      endpoint: 'http://127.0.0.1:8010/v1',
      apiKey: '',
      splashBacked: true,
      enabled: true,
      serviceId: 'splash-8010',
      harnessId: 'claude',
      method: 'cli',
      effort: 'high',
      defaultModel: initialModel,
      models: [initialModel],
      envVars: {
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:8010',
        ANTHROPIC_AUTH_TOKEN: 'splash',
        ANTHROPIC_MODEL: initialModel,
      },
      secretEnvVars: ['ANTHROPIC_AUTH_TOKEN'],
    });

    // Composite and direct saved-preset execution both resolve while slot is present.
    expect(await composite.resolveCompositeProvider('claude.cli@splash-8010')).not.toBeNull();
    expect(await resolveProviderAndModel({ providerId: 'my-splash-preset' })).toMatchObject({
      provider: { id: 'my-splash-preset', enabled: true },
      selectedModel: initialModel,
    });

    // Remove the slot -> derived service is disabled & unresolved, user preset config is preserved
    // on disk, while direct execution and preflight/selectable resolution enforce enabled: false.
    const disabled = await syncSplashServiceInstances([], { disablePorts: [8010] });
    expect(disabled).toEqual(['splash-8010']);

    const afterDisable = graphState.current.connections.find((c) => c.slug === 'splash-8010');
    expect(afterDisable).toMatchObject({
      id: managedSplashConnectionId(8010),
      enabled: false,
      catalog: { state: 'unknown', models: [] },
    });
    expect(await composite.resolveCompositeProvider('claude.cli@splash-8010')).toBeNull();
    expect(await composite.describeCompositeProvider('claude.cli@splash-8010')).toMatchObject({
      eligible: false,
      code: 'service-disabled',
    });
    const preservedPreset = await providerService().getProviderById('my-splash-preset');
    expect(preservedPreset).toMatchObject({
      id: 'my-splash-preset',
      name: 'My Writing Rig',
      effort: 'high',
      serviceId: 'splash-8010',
      defaultModel: initialModel,
      enabled: false,
    });
    expect(preservedPreset.unavailableReason).toMatch(/splash-8010/);

    // Direct saved-preset execution and active-provider resolution must refuse to run.
    await expect(resolveProviderAndModel({ providerId: 'my-splash-preset' })).rejects.toMatchObject({
      status: 409,
      code: 'PROVIDER_DISABLED',
    });
    await providerService().setActiveProvider('my-splash-preset');
    await expect(resolveProviderAndModel()).rejects.toMatchObject({
      status: 409,
      code: 'PROVIDER_DISABLED',
    });

    // Preflight / selectable provider listing also sees the preset as disabled.
    const selectableWhileDisabled = await getSelectableProviders();
    expect(selectableWhileDisabled.providers.find((p) => p.id === 'my-splash-preset')).toMatchObject({
      id: 'my-splash-preset',
      enabled: false,
      unavailableReason: expect.stringMatching(/splash-8010/),
    });

    // The persisted providers.json record retains the user's configuration untouched.
    const onDisk = JSON.parse(await readFile(join(dataDir, 'providers.json'), 'utf8'));
    expect(onDisk.providers['my-splash-preset']).toMatchObject({
      name: 'My Writing Rig',
      effort: 'high',
      enabled: true,
      serviceId: 'splash-8010',
    });
    expect(onDisk.providers['my-splash-preset'].unavailableReason).toBeUndefined();

    // Reuse port 8010 with a new model -> service re-enables, preserved user preset re-derives
    // and direct execution / preflight resolution is safely restored.
    const nextModel = 'qwen4-35b-a3b';
    const reused = await syncSplashServiceInstances([{ port: 8010, name: 'Coding Slot', model: nextModel }]);
    expect(reused).toEqual(['splash-8010']);

    const afterReuse = graphState.current.connections.find((c) => c.slug === 'splash-8010');
    expect(afterReuse).toMatchObject({
      id: managedSplashConnectionId(8010),
      label: 'Coding Slot',
      enabled: true,
      catalog: { state: 'known', models: [nextModel] },
    });
    expect(await composite.resolveCompositeProvider('claude.cli@splash-8010')).toMatchObject({
      defaultModel: nextModel,
      models: [nextModel],
    });
    const updatedPreset = await providerService().getProviderById('my-splash-preset');
    expect(updatedPreset).toMatchObject({
      name: 'My Writing Rig',
      effort: 'high',
      enabled: true,
      defaultModel: nextModel,
      models: [nextModel],
      envVars: { ANTHROPIC_MODEL: nextModel },
    });
    expect(updatedPreset.unavailableReason).toBeUndefined();
    expect(await resolveProviderAndModel({ providerId: 'my-splash-preset' })).toMatchObject({
      provider: { id: 'my-splash-preset', enabled: true },
      selectedModel: nextModel,
    });
  });

  it('refuses direct execution for a derived Splash preset whose service is missing and respects manual user disable across reuse', async () => {
    // 1) Missing managed Splash service in graph -> disabled at resolution time.
    await providerService().createProvider({
      id: 'orphaned-splash-preset',
      name: 'Orphaned Splash',
      type: 'cli',
      command: 'claude',
      args: ['--print'],
      endpoint: 'http://127.0.0.1:8019/v1',
      apiKey: '',
      splashBacked: true,
      enabled: true,
      serviceId: 'splash-8019',
      harnessId: 'claude',
      method: 'cli',
      defaultModel: 'inkling2-mini',
      models: ['inkling2-mini'],
      envVars: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8019', ANTHROPIC_AUTH_TOKEN: 'splash', ANTHROPIC_MODEL: 'inkling2-mini' },
      secretEnvVars: ['ANTHROPIC_AUTH_TOKEN'],
    });
    const orphaned = await providerService().getProviderById('orphaned-splash-preset');
    expect(orphaned).toMatchObject({ enabled: false, unavailableReason: expect.stringMatching(/splash-8019/) });
    await expect(resolveProviderAndModel({ providerId: 'orphaned-splash-preset' })).rejects.toMatchObject({
      status: 409,
      code: 'PROVIDER_DISABLED',
    });

    // 2) Manually disabled derived Splash preset stays disabled when port is reused.
    await syncSplashServiceInstances([{ port: 8012, name: 'Manual Off Slot', model: 'inkling2-mini' }]);
    await providerService().createProvider({
      id: 'manually-disabled-splash',
      name: 'Manually Disabled',
      type: 'cli',
      command: 'claude',
      args: ['--print'],
      endpoint: 'http://127.0.0.1:8012/v1',
      apiKey: '',
      splashBacked: true,
      enabled: false,
      serviceId: 'splash-8012',
      harnessId: 'claude',
      method: 'cli',
      defaultModel: 'inkling2-mini',
      models: ['inkling2-mini'],
      envVars: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8012', ANTHROPIC_AUTH_TOKEN: 'splash', ANTHROPIC_MODEL: 'inkling2-mini' },
      secretEnvVars: ['ANTHROPIC_AUTH_TOKEN'],
    });
    await syncSplashServiceInstances([], { disablePorts: [8012] });
    await syncSplashServiceInstances([{ port: 8012, name: 'Reused Slot', model: 'qwen4-35b-a3b' }]);
    const afterReuse = await providerService().getProviderById('manually-disabled-splash');
    expect(afterReuse).toMatchObject({ enabled: false, defaultModel: 'qwen4-35b-a3b' });
    await expect(resolveProviderAndModel({ providerId: 'manually-disabled-splash' })).rejects.toMatchObject({
      status: 409,
      code: 'PROVIDER_DISABLED',
    });
  });

  it('reconciles absent managed Splash services during full snapshot sync without touching non-Splash rows', async () => {
    await syncSplashServiceInstances([
      { port: 8001, name: 'Splash (primary)', model: 'inkling2-mini' },
      { port: 8010, name: 'Old Slot', model: 'qwen4-35b-a3b' },
    ]);
    const unrelated = {
      id: uuid(7),
      revision: 1,
      kind: 'ollama',
      label: 'Ollama',
      slug: 'ollama',
      definitionId: 'ollama',
      plan: 'local',
      enabled: true,
      credentialVia: 'stored',
      transports: { openai: { baseUrl: 'http://127.0.0.1:11434/v1' } },
      credentials: {},
      catalog: { state: 'known', models: ['llama3'] },
    };
    graphState.current.connections.push(structuredClone(unrelated));

    const changed = await syncSplashServiceInstances(
      [{ port: 8001, name: 'Splash (primary)', model: 'inkling2-mini' }],
      { reconcileAbsent: true },
    );

    expect(changed).toEqual(['splash-8010']);
    expect(graphState.current.connections.find((c) => c.slug === 'splash-8001')?.enabled).toBe(true);
    expect(graphState.current.connections.find((c) => c.slug === 'splash-8010')?.enabled).toBe(false);
    expect(graphState.current.connections.find((c) => c.slug === 'ollama')).toEqual(unrelated);
  });

  it('drops stale status snapshots when shouldApply returns false before or inside the graph queue', async () => {
    await syncSplashServiceInstances([{ port: 8010, name: 'New Save', model: 'qwen4-35b-a3b' }]);

    const staleChanged = await syncSplashServiceInstances(
      [{ port: 8010, name: 'Stale Snapshot', model: 'inkling2-mini' }],
      { reconcileAbsent: true, shouldApply: () => false },
    );

    expect(staleChanged).toEqual([]);
    expect(graphState.current.connections.find((c) => c.slug === 'splash-8010')).toMatchObject({
      label: 'New Save',
      enabled: true,
      catalog: { state: 'known', models: ['qwen4-35b-a3b'] },
    });
  });

  it('refuses direct execution when a previously linked Splash preset row is replaced or edited to a non-managed same-slug connection', async () => {
    const initialModel = 'inkling2-mini';
    await syncSplashServiceInstances([{ port: 8010, name: 'Writing Slot', model: initialModel }]);
    await providerService().createProvider({
      id: 'linked-splash-preset',
      name: 'Linked Splash',
      type: 'cli',
      command: 'claude',
      args: ['--print'],
      endpoint: 'http://127.0.0.1:8010/v1',
      apiKey: '',
      splashBacked: true,
      enabled: true,
      serviceId: 'splash-8010',
      harnessId: 'claude',
      method: 'cli',
      defaultModel: initialModel,
      models: [initialModel],
      envVars: {
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:8010',
        ANTHROPIC_AUTH_TOKEN: 'splash',
        ANTHROPIC_MODEL: initialModel,
      },
      secretEnvVars: ['ANTHROPIC_AUTH_TOKEN'],
    });
    expect(await resolveProviderAndModel({ providerId: 'linked-splash-preset' })).toMatchObject({
      provider: { id: 'linked-splash-preset', enabled: true },
      selectedModel: initialModel,
    });

    // 1) Replace the managed row with an enabled unrelated OpenAI connection reusing slug splash-8010.
    graphState.current.connections = [{
      id: uuid(8),
      revision: 1,
      kind: 'api',
      label: 'Reassigned OpenAI',
      slug: 'splash-8010',
      definitionId: 'openai',
      plan: 'paid',
      enabled: true,
      credentialVia: 'stored',
      transports: { openai: { baseUrl: 'https://api.openai.com/v1' } },
      credentials: { apiKey: 'sk-reassigned' },
      catalog: { state: 'known', models: ['gpt-5'] },
    }];
    composite.invalidateCompositeCache();

    const afterOpenAiReplacement = await providerService().getProviderById('linked-splash-preset');
    expect(afterOpenAiReplacement).toMatchObject({
      id: 'linked-splash-preset',
      enabled: false,
      unavailableReason: expect.stringMatching(/splash-8010.*no longer a PortOS-managed Splash instance/i),
    });
    await expect(resolveProviderAndModel({ providerId: 'linked-splash-preset' })).rejects.toMatchObject({
      status: 409,
      code: 'PROVIDER_DISABLED',
    });
    const selectable = await getSelectableProviders();
    expect(selectable.providers.find((p) => p.id === 'linked-splash-preset')).toMatchObject({
      enabled: false,
      unavailableReason: expect.stringMatching(/no longer a PortOS-managed Splash instance/i),
    });

    // 2) An unrelated ordinary derived preset pointing at that same enabled splash-8010 OpenAI row must NOT fail closed.
    await providerService().createProvider({
      id: 'ordinary-openai-preset',
      name: 'Ordinary OpenAI',
      type: 'api',
      endpoint: 'https://api.openai.com/v1',
      apiKey: 'sk-reassigned',
      enabled: true,
      serviceId: 'splash-8010',
      harnessId: 'direct',
      method: 'api',
      defaultModel: 'gpt-5',
      models: ['gpt-5'],
      envVars: {},
      secretEnvVars: [],
    });
    const ordinary = await providerService().getProviderById('ordinary-openai-preset');
    expect(ordinary).toMatchObject({ id: 'ordinary-openai-preset', enabled: true });
    expect(ordinary.unavailableReason).toBeUndefined();
    expect(await resolveProviderAndModel({ providerId: 'ordinary-openai-preset' })).toMatchObject({
      provider: { id: 'ordinary-openai-preset', enabled: true },
      selectedModel: 'gpt-5',
    });

    // 3) Replace with an enabled user-created Splash connection (different id/credentials) on splash-8010.
    graphState.current.connections = [{
      id: uuid(6),
      revision: 1,
      kind: 'splash',
      label: 'Manual LAN Splash',
      slug: 'splash-8010',
      definitionId: 'splash',
      plan: 'local',
      enabled: true,
      credentialVia: 'stored',
      transports: {
        openai: { baseUrl: 'http://127.0.0.1:8010/v1' },
        anthropic: { baseUrl: 'http://127.0.0.1:8010' },
      },
      credentials: { apiKey: 'custom-user-token' },
      catalog: { state: 'known', models: [initialModel] },
    }];
    composite.invalidateCompositeCache();

    await expect(resolveProviderAndModel({ providerId: 'linked-splash-preset' })).rejects.toMatchObject({
      status: 409,
      code: 'PROVIDER_DISABLED',
    });

    // 4) Even if the managed id is retained, editing its transports/credentials breaks managed ownership.
    graphState.current.connections = [{
      id: managedSplashConnectionId(8010),
      revision: 2,
      kind: 'splash',
      label: 'Edited Managed Row',
      slug: 'splash-8010',
      definitionId: 'splash',
      plan: 'local',
      enabled: true,
      credentialVia: 'stored',
      transports: {
        openai: { baseUrl: 'http://127.0.0.1:9999/v1' },
        anthropic: { baseUrl: 'http://127.0.0.1:9999' },
      },
      credentials: { apiKey: 'local-only', ANTHROPIC_AUTH_TOKEN: 'splash' },
      catalog: { state: 'known', models: [initialModel] },
    }];
    composite.invalidateCompositeCache();

    await expect(resolveProviderAndModel({ providerId: 'linked-splash-preset' })).rejects.toMatchObject({
      status: 409,
      code: 'PROVIDER_DISABLED',
    });
  });
});
