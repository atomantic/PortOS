/**
 * The preset service (#7565): "Save as preset" stores exactly what its
 * composite runs as, a derived preset's save re-derives from the service and
 * refuses a moved connection-owned value, and "Convert to derived preset"
 * stamps a legacy record only on the fixpoint the boot backfill demands.
 *
 * Fixtures mirror `compositeProviders.test.js`; the toolkit's provider service
 * runs on a temp dir so the created record is the one `providers.json` holds.
 * Nothing is spawned; nothing is read out of a running install.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const slots = vi.hoisted(() => vi.fn());
const withSplashTargetMock = vi.hoisted(() => vi.fn());
vi.mock('../splashServerManager.js', () => ({ getSplashSlots: slots, withSplashPresetTarget: withSplashTargetMock }));
const graphState = vi.hoisted(() => ({ current: { connections: [], bindings: [], routes: [] }, enabled: true }));
const settingsState = vi.hoisted(() => ({ current: {} }));
const settingsMock = vi.hoisted(() => ({
  settingsEvents: { on: () => {}, emit: () => {} },
  getSettings: vi.fn(async () => structuredClone(settingsState.current)),
  updateSettingsWith: vi.fn(async (mutate) => { settingsState.current = await mutate(structuredClone(settingsState.current)); return settingsState.current; }),
}));
vi.mock('../settings.js', () => settingsMock);
const store = vi.hoisted(() => ({
  readGraph: vi.fn(async () => structuredClone(graphState.current)),
  applyReconciliation: vi.fn(async () => {}),
  applyServiceColumnBackfill: vi.fn(async () => {}),
  mergeServiceInstances: vi.fn(async () => {}),
}));
vi.mock('./providerGraphStore.js', async () => (await import('../../test/helpers/providerGraphStoreDouble.js')).withGraphReadCache(store));
vi.mock('./providerRuntimeInstaller.js', async (importOriginal) => ({
  ...(await importOriginal()),
  peekProviderRuntimeStatuses: () => ({ pi: { installed: true, version: '1.0.0' }, claude: { installed: true, version: '2.0.0' } }),
}));
const syncSplashMock = vi.hoisted(() => vi.fn());
vi.mock('./providerServices.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    listServices: vi.fn(async () => ({ services: [] })),
    isManagedSplashConnection: actual.isManagedSplashConnection,
    managedSplashConnectionId: actual.managedSplashConnectionId,
    syncSplashServiceInstances: syncSplashMock,
  };
});
const toolkitState = vi.hoisted(() => ({ toolkit: null }));
vi.mock('../../lib/aiToolkitState.js', () => ({ requireToolkit: () => toolkitState.toolkit }));

const { createProviderService } = await import('../../lib/aiToolkit/providers.js');
const graph = await import('./providerGraph.js');
const composite = await import('../compositeProviders.js');
const { invalidateGraphCache } = await import('./providerGraphStore.js');
const presets = await import('./providerPresets.js');
const { managedSplashConnectionId } = await import('./providerServices.js');
const { splashPresetTargets } = await import('../../lib/splashRuntime.js');
const { ServerError } = await import('../../lib/errorHandler.js');
const { buildCliChildEnv } = await import('../../lib/cliChildEnv.js');
const { buildTuiInvocation } = await import('../../lib/tuiHandshake.js');
const { providerModeGroups } = await import('../../lib/aiToolkit/internal/providerModes.js');

const uuid = (n) => `${n}${n}${n}${n}${n}${n}${n}${n}-${n}${n}${n}${n}-4${n}${n}${n}-8${n}${n}${n}-${n}${n}${n}${n}${n}${n}${n}${n}${n}${n}${n}${n}`;
const NIM = {
  id: uuid(1), revision: 1, enabled: true, credentialVia: 'stored', kind: 'gateway:nvidia-nim', label: 'NVIDIA NIM (free)', slug: 'nvidia-nim-free', definitionId: 'nvidia-nim', plan: 'free',
  transports: { openai: { baseUrl: 'https://integrate.api.nvidia.com/v1' } }, credentials: { apiKey: 'nim-key' },
  catalog: { state: 'known', models: ['nvidia/example-nemotron', 'meta/example-llama'] },
};
const OLLAMA = {
  id: uuid(3), revision: 1, enabled: true, credentialVia: 'stored', kind: 'ollama', label: 'Ollama', slug: 'ollama', definitionId: 'ollama', plan: 'local',
  transports: { openai: { baseUrl: 'http://127.0.0.1:11434/v1' }, anthropic: { baseUrl: 'http://127.0.0.1:11434' } },
  credentials: { ANTHROPIC_AUTH_TOKEN: 'ollama' }, catalog: { state: 'known', models: ['example-llama'] },
};

let dataDir;
beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'portos-presets-'));
  toolkitState.toolkit = { services: { providers: createProviderService({ dataDir, providersCacheTtlMs: 0, onProvidersSaved: () => graph.onProvidersSaved(), resolveCompositeProvider: composite.resolveCompositeProvider, resolveProviderAvailability: composite.resolveDerivedProviderAvailability }) } };
  graphState.current = { connections: [structuredClone(NIM), structuredClone(OLLAMA)], bindings: [], routes: [] };
  withSplashTargetMock.mockReset().mockImplementation(async ({ port, model }, run) => {
    const status = await slots();
    const target = splashPresetTargets(status).find((item) => item.port === port);
    if (!target || target.model !== model || target.unavailable || status?.operation) {
      throw new ServerError('Splash instance changed or unavailable. Check its configuration and try again.', { status: 409, code: 'SPLASH_PRESET_UNAVAILABLE' });
    }
    if (graph.providerGraphEnabled()) await syncSplashMock([target]);
    return run({ target, status });
  });
  syncSplashMock.mockReset().mockImplementation(async (targets = []) => {
    const synced = [];
    for (const target of targets) {
      const slug = `splash-${target.port}`;
      const origin = `http://127.0.0.1:${target.port}`;
      const existing = graphState.current.connections.find((conn) => conn.slug === slug);
      if (existing && existing.id !== managedSplashConnectionId(target.port)) continue;
      const next = {
        id: managedSplashConnectionId(target.port),
        revision: 1,
        enabled: true,
        credentialVia: 'stored',
        kind: 'splash',
        label: `Splash · ${target.name} (:${target.port})`,
        slug,
        definitionId: 'splash',
        plan: 'local',
        transports: { openai: { baseUrl: `${origin}/v1` }, anthropic: { baseUrl: origin } },
        credentials: { apiKey: 'local-only', ANTHROPIC_AUTH_TOKEN: 'splash' },
        catalog: { state: target.unavailable ? 'error' : 'known', models: target.model ? [target.model] : [] },
      };
      const idx = graphState.current.connections.findIndex((conn) => conn.slug === slug);
      if (idx >= 0) {
        next.id = graphState.current.connections[idx].id;
        next.revision = (graphState.current.connections[idx].revision || 1) + 1;
        graphState.current.connections[idx] = next;
      } else {
        graphState.current.connections.push(next);
      }
      synced.push(next);
    }
    return synced;
  });
  settingsState.current = {};
  invalidateGraphCache();
  graph.resetProviderGraphState();
  await graph.initProviderGraph();
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dataDir, { recursive: true, force: true });
});

const providerService = () => toolkitState.toolkit.services.providers;

describe('createPresetFromComposite', () => {
  const model = `local-gguf-${'a'.repeat(64)}`;
  const custom = { name: 'Writing', port: 8010, model, state: 'running', servedModel: model };
  const input = { splashPort: 8010, harnessId: 'claude', method: 'cli', model };
  it('persists both Claude modes against one configured GGUF with distinct argv and shared context', async () => {
    slots.mockResolvedValue({ supported: true, installed: true, slots: [custom] });
    const cli = await presets.createPresetFromComposite({ ...input, name: 'Drafting', bothModes: true });
    const tui = await providerService().getProviderById(`${cli.id}-tui`);
    expect(cli).toMatchObject({ name: 'Drafting', type: 'cli', args: ['--print'], command: 'claude',
      serviceId: 'splash-8010', harnessId: 'claude', method: 'cli',
      endpoint: 'http://127.0.0.1:8010/v1', splashBacked: true, harnessContext: { followRuntime: true },
      defaultModel: model, models: [model], envVars: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8010', ANTHROPIC_MODEL: model } });
    expect(cli.companion).toMatchObject({ id: `${cli.id}-tui`, type: 'tui', method: 'tui', serviceId: 'splash-8010', harnessId: 'claude' });
    expect(tui).toMatchObject({ type: 'tui', command: 'claude', serviceId: 'splash-8010', harnessId: 'claude', method: 'tui', envVars: cli.envVars, defaultModel: model, headlessArgs: [] });
    expect(tui.args).not.toContain('--print');
    expect(providerModeGroups([cli, tui])).toHaveLength(1);
    expect(syncSplashMock).toHaveBeenCalledWith([expect.objectContaining({ port: 8010, slug: 'splash-8010' })]);
  });
  it('re-derives linked Splash presets when the instance model changes without overwriting user name or effort', async () => {
    slots.mockResolvedValue({ supported: true, installed: true, slots: [custom] });
    const created = await presets.createPresetFromComposite({ ...input, name: 'My Writing Rig', effort: 'high', bothModes: true });
    expect(created).toMatchObject({ name: 'My Writing Rig', effort: 'high', serviceId: 'splash-8010', defaultModel: model });
    // Also store a static legacy Splash preset to ensure it is unaffected by re-derivation.
    await providerService().createProvider({
      id: 'legacy-static-splash', name: 'Legacy Static Splash', type: 'cli', command: 'claude', args: ['--print'],
      endpoint: 'http://127.0.0.1:8010/v1', splashBacked: true, enabled: true, defaultModel: model, models: [model],
      envVars: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8010', ANTHROPIC_MODEL: model, ANTHROPIC_AUTH_TOKEN: 'splash' },
    });

    const nextModel = 'qwen4-35b-a3b';
    const [updatedConnection] = await syncSplashMock([{ ...custom, model: nextModel, servedModel: nextModel }]);
    await graph.rematerializeDerivedPresets(updatedConnection);

    const updatedCli = await providerService().getProviderById(created.id);
    const updatedTui = await providerService().getProviderById(created.companion.id);
    const legacy = await providerService().getProviderById('legacy-static-splash');
    expect(updatedCli).toMatchObject({
      name: 'My Writing Rig',
      effort: 'high',
      defaultModel: nextModel,
      models: [nextModel],
      envVars: { ANTHROPIC_MODEL: nextModel, ANTHROPIC_SMALL_FAST_MODEL: nextModel },
    });
    expect(updatedTui).toMatchObject({
      effort: 'high',
      defaultModel: nextModel,
      models: [nextModel],
      envVars: { ANTHROPIC_MODEL: nextModel },
    });
    expect(legacy).toMatchObject({ defaultModel: model, envVars: { ANTHROPIC_MODEL: model } });
  });
  it('returns an actionable 409 collision error without creating an unguarded legacy preset when splash-<port> is occupied by a non-managed row', async () => {
    const colliding = {
      id: uuid(9), revision: 1, enabled: true, credentialVia: 'stored', kind: 'api', label: 'User API',
      slug: 'splash-8010', definitionId: 'openai', plan: 'paid',
      transports: { openai: { baseUrl: 'https://api.openai.com/v1' } },
      credentials: { apiKey: 'sk-unrelated' }, catalog: { state: 'known', models: ['gpt-5'] },
    };
    graphState.current.connections.push(structuredClone(colliding));
    slots.mockResolvedValue({ supported: true, installed: true, slots: [custom] });

    const beforeIds = (await providerService().getAllProviders()).providers.map((p) => p.id);
    await expect(presets.createPresetFromComposite({ ...input, name: 'Blocked Splash Preset', bothModes: true })).rejects.toMatchObject({
      status: 409,
      code: 'SPLASH_SERVICE_SLUG_CONFLICT',
      message: expect.stringMatching(/splash-8010.*User API/i),
    });
    const afterIds = (await providerService().getAllProviders()).providers.map((p) => p.id);
    expect(afterIds).toEqual(beforeIds);
    expect(graphState.current.connections.find((conn) => conn.slug === 'splash-8010')).toEqual(colliding);

    // Same refusal when a user-created Splash connection occupies splash-8010 without managed ownership.
    const userSplash = {
      id: uuid(8), revision: 1, enabled: true, credentialVia: 'stored', kind: 'splash', label: 'Manual Splash',
      slug: 'splash-8010', definitionId: 'splash', plan: 'local',
      transports: { openai: { baseUrl: 'http://127.0.0.1:8010/v1' }, anthropic: { baseUrl: 'http://127.0.0.1:8010' } },
      credentials: { apiKey: 'custom-secret' }, catalog: { state: 'known', models: [model] },
    };
    graphState.current.connections = [structuredClone(NIM), structuredClone(OLLAMA), structuredClone(userSplash)];
    await expect(presets.createPresetFromComposite({ ...input, name: 'Blocked Manual Splash' })).rejects.toMatchObject({
      status: 409,
      code: 'SPLASH_SERVICE_SLUG_CONFLICT',
      message: expect.stringMatching(/splash-8010.*Manual Splash/i),
    });
    expect((await providerService().getAllProviders()).providers.map((p) => p.id)).toEqual(beforeIds);
  });
  it('preserves user enabled state and strips transient unavailableReason when editing a derived Splash preset while its service is disabled', async () => {
    slots.mockResolvedValue({ supported: true, installed: true, slots: [custom] });
    const created = await presets.createPresetFromComposite({ ...input, name: 'Drafting' });
    const conn = graphState.current.connections.find((row) => row.slug === 'splash-8010');
    conn.enabled = false;
    invalidateGraphCache();

    const readWhileDisabled = await providerService().getProviderById(created.id);
    expect(readWhileDisabled.enabled).toBe(false);
    expect(readWhileDisabled.unavailableReason).toMatch(/splash-8010/);

    const stored = await presets.materializeStoredPreset(
      { ...readWhileDisabled, name: 'Renamed Drafting' },
      { updates: { name: 'Renamed Drafting' }, previous: readWhileDisabled },
    );
    expect(stored.name).toBe('Renamed Drafting');
    expect(stored).not.toHaveProperty('unavailableReason');
    expect(stored).not.toHaveProperty('enabled');
  });
  it('saves the configured primary and independent Glimmer companion without requiring a service record', async () => {
    slots.mockResolvedValue({ supported: true, installed: true, primaryModel: 'inkling2-mini', companionSupported: true, slots: [] });
    const primary = await presets.createPresetFromComposite({ splashPort: 8001, harnessId: 'direct', method: 'api', model: 'inkling2-mini' });
    expect(primary).toMatchObject({ type: 'api', endpoint: 'http://127.0.0.1:8001/v1', apiKey: '', defaultModel: 'inkling2-mini' });
    const companion = await presets.createPresetFromComposite({ ...input, splashPort: 8004, model: 'muse-glimmer-1.5-30b' });
    expect(companion.envVars.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:8004');
    expect(companion.envVars.ANTHROPIC_MODEL).toBe('muse-glimmer-1.5-30b');
  });
  it('uses the actual OpenCode endpoint and refuses obsolete, incompatible, mismatched and disabled selections', async () => {
    slots.mockResolvedValue({ supported: true, installed: true, slots: [custom] });
    const code = await presets.createPresetFromComposite({ ...input, harnessId: 'opencode', method: 'tui' });
    expect(JSON.parse(code.envVars.OPENCODE_CONFIG_CONTENT).provider.splash.options.baseURL).toBe('http://127.0.0.1:8010/v1');
    await expect(presets.createPresetFromComposite({ ...input, model: 'inkling2-mini' })).rejects.toMatchObject({ status: 409 });
    await expect(presets.createPresetFromComposite({ ...input, harnessId: 'pi' })).rejects.toMatchObject({ status: 400 });
    settingsState.current = { harnesses: { claude: { enabled: false } } };
    await expect(presets.createPresetFromComposite(input)).rejects.toMatchObject({ code: 'harness-disabled' });
    slots.mockResolvedValue({ supported: true, installed: true, slots: [{ ...custom, servedModel: 'other' }] });
    await expect(presets.createPresetFromComposite(input)).rejects.toMatchObject({ status: 409 });
  });
  it('creates a paired service preset without losing the provider argument or TUI method', async () => {
    const cli = await presets.createPresetFromComposite({ compositeId: 'pi.cli@nvidia-nim-free', bothModes: true });
    const tui = await providerService().getProviderById(`${cli.id}-tui`);
    expect(tui).toMatchObject({ method: 'tui', type: 'tui', serviceId: 'nvidia-nim-free' });
    expect(tui.args).toContain('--provider');
    expect(providerModeGroups([cli, tui])).toHaveLength(1);
    await expect(presets.createPresetFromComposite({ compositeId: 'direct.api@nvidia-nim-free', bothModes: true })).rejects.toMatchObject({ status: 400 });
  });

  it('pi.tui@nvidia-nim-free → a stored, enabled preset that spawns with the composite\'s exact argv and env', async () => {
    const source = await providerService().getProviderById('pi.tui@nvidia-nim-free');
    const created = await presets.createPresetFromComposite({ compositeId: 'pi.tui@nvidia-nim-free', model: 'meta/example-llama', effort: 'high' });

    expect(created).toMatchObject({ id: 'pi-tui-nvidia-nim-free', harnessId: 'pi', method: 'tui', serviceId: 'nvidia-nim-free', enabled: true, defaultModel: 'meta/example-llama', effort: 'high' });
    expect(created).not.toHaveProperty('servicePlan');
    const stored = await providerService().getProviderById('pi-tui-nvidia-nim-free');
    // The saved effort is the one difference from the bare composite, and it is the caller's.
    expect(buildTuiInvocation(stored, 'meta/example-llama')).toEqual(buildTuiInvocation({ ...source, effort: 'high' }, 'meta/example-llama'));
    const env = (provider) => buildCliChildEnv({ baseEnv: { PATH: '/usr/bin' }, provider, cwd: process.cwd() });
    expect(env(stored).NVIDIA_API_KEY).toBe('nim-key');
    expect(env(stored)).toEqual(env(source));
    // A second save mints the next free id rather than colliding.
    expect((await presets.createPresetFromComposite({ compositeId: 'pi.tui@nvidia-nim-free' })).id).toBe('pi-tui-nvidia-nim-free-2');
  });

  it('carries the +bootstrap suffix as credentialBootstrapId and writes the inline object the spawner reads', async () => {
    settingsState.current = { credentialBootstraps: { 'corp-auth': { label: 'Corp', command: 'corp-auth', args: ['run'], argsSeparator: '--', harnessNames: { claude: 'claude-code' } } } };
    graphState.current.connections.push({ id: uuid(5), revision: 1, enabled: true, kind: 'api', label: 'Anthropic', slug: 'anthropic', definitionId: 'anthropic', plan: 'paid', transports: { anthropic: { baseUrl: 'https://api.anthropic.com' } }, credentials: {}, credentialVia: 'bootstrap', catalog: { state: 'unknown', models: [] } });
    invalidateGraphCache();
    const created = await presets.createPresetFromComposite({ compositeId: 'claude.cli@anthropic+corp-auth', name: 'Claude (corp)' });
    expect(created).toMatchObject({ id: 'claude-cli-anthropic-corp-auth', name: 'Claude (corp)', credentialBootstrapId: 'corp-auth', credentialBootstrap: { command: 'corp-auth', harnessId: 'claude-code', argsSeparator: '--' } });
  });

  it('refuses an ineligible composite with the resolver\'s own code, a taken id, an unlisted model and an unsupported effort', async () => {
    await expect(presets.createPresetFromComposite({ compositeId: 'pi.tui@no-such-service' })).rejects.toMatchObject({ status: 400, code: 'service-unknown' });
    await expect(presets.createPresetFromComposite({ compositeId: 'pi.tui@nvidia-nim-free', model: 'nvidia/not-listed' })).rejects.toMatchObject({ status: 400, code: 'PRESET_MODEL_UNKNOWN' });
    await expect(presets.createPresetFromComposite({ compositeId: 'direct.api@nvidia-nim-free', effort: 'high' })).rejects.toMatchObject({ status: 400, code: 'PRESET_EFFORT_UNSUPPORTED' });
    await presets.createPresetFromComposite({ compositeId: 'pi.tui@nvidia-nim-free', id: 'mine' });
    await expect(presets.createPresetFromComposite({ compositeId: 'pi.tui@nvidia-nim-free', id: 'mine' })).rejects.toMatchObject({ status: 409, code: 'PRESET_ID_TAKEN' });
  });
});

describe('materializeStoredPreset', () => {
  it.each([false, true])('keeps a derived pair grouped after adding and saving its interactive mode (legacy copied method: %s)', async (legacyMethod) => {
    const service = providerService();
    const cli = await presets.createPresetFromComposite({ compositeId: 'claude.cli@ollama', id: 'claude-pair-test' });
    const tui = await service.createProviderTuiMode(cli.id, { args: [] });
    expect(tui).toMatchObject({ id: `${cli.id}-tui`, type: 'tui', method: 'tui', harnessId: cli.harnessId, serviceId: cli.serviceId });
    if (legacyMethod) await service.applyProviderPatches({ [tui.id]: { method: 'cli' } });

    // Mirrors Add interactive → Edit interactive → Save: the route sends the
    // materialized record to the toolkit and the list groups the stored records.
    const previous = await service.getProviderById(tui.id);
    const updates = { name: 'Interactive edit', type: 'tui', args: ['--verbose'], harnessContext: { tokens: 131072 } };
    const candidate = await presets.storableProviderRecord({ ...previous, ...updates }, updates, previous);
    await service.updateProvider(tui.id, candidate);

    const { providers } = await service.getAllProviders();
    const modeGroup = providerModeGroups(providers).find(group => group.some(mode => mode.id === cli.id));
    expect(modeGroup).toMatchObject([
      { id: cli.id, type: 'cli', method: 'cli', harnessContext: { tokens: 131072 } },
      { id: tui.id, type: 'tui', method: 'tui', name: 'Interactive edit', args: ['--verbose'], harnessContext: { tokens: 131072 } },
    ]);
  });

  it('preserves a still-working legacy interactive mode when re-deriving its service', async () => {
    const service = providerService();
    const cli = await presets.createPresetFromComposite({ compositeId: 'claude.cli@ollama', id: 'claude-refresh-pair' });
    const tui = await service.createProviderTuiMode(cli.id, { args: ['--verbose'] });
    await service.applyProviderPatches({ [tui.id]: { method: 'cli' } });
    await graph.rematerializeDerivedPresets(OLLAMA);
    expect(await service.getProviderById(tui.id)).toMatchObject({ type: 'tui', method: 'tui', args: ['--verbose'] });
  });

  it('re-derives a derived preset from its service, reads a models edit as a narrowing, and refuses a moved connection-owned value', async () => {
    const created = await presets.createPresetFromComposite({ compositeId: 'claude.cli@ollama' });
    const stored = await providerService().getProviderById(created.id);

    const edited = await presets.materializeStoredPreset({ ...stored, effort: 'low', args: ['--print', '--verbose'], models: ['example-llama'] }, { updates: { effort: 'low', args: ['--print', '--verbose'], models: ['example-llama'] } });
    expect(edited).toMatchObject({ effort: 'low', args: ['--print', '--verbose'], envVars: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:11434', ANTHROPIC_AUTH_TOKEN: 'ollama' } });
    expect(edited.catalogNarrowing).toBeNull();

    await expect(presets.materializeStoredPreset({ ...stored, envVars: { ...stored.envVars, ANTHROPIC_BASE_URL: 'http://elsewhere.test' } }, {
      updates: { envVars: { ...stored.envVars, ANTHROPIC_BASE_URL: 'http://elsewhere.test' } },
      previous: stored,
    }))
      .rejects.toMatchObject({ status: 400, code: 'PRESET_FIELD_DERIVED', context: { fields: ['envVars.ANTHROPIC_BASE_URL'], serviceId: 'ollama' } });
    await expect(presets.materializeStoredPreset({ ...stored, serviceId: 'nowhere' })).rejects.toMatchObject({ status: 400, code: 'service-unknown' });
  });

  it('never lets a stale service catalog shrink a preset: an echoed list is not a narrowing, and a narrowing keeps ids not listed yet', async () => {
    const created = await presets.createPresetFromComposite({ compositeId: 'pi.tui@nvidia-nim-free' });
    // A record whose models got ahead of its service catalog (a newer listing
    // written onto the record). Saving the editor echoes that list back.
    const previous = { ...(await providerService().getProviderById(created.id)), models: ['meta/example-llama', 'meta/example-new'] };
    const echoed = await presets.materializeStoredPreset({ ...previous, name: 'Renamed' }, { updates: { name: 'Renamed', models: previous.models }, previous });
    expect(echoed.catalogNarrowing ?? null).toBeNull();
    expect(echoed.models).toEqual(['nvidia/example-nemotron', 'meta/example-llama']);

    const updates = { models: ['meta/example-llama', 'meta/example-new'] };
    const narrowed = await presets.materializeStoredPreset({ ...previous, ...updates }, { updates, previous: { ...previous, models: ['meta/example-llama'] } });
    expect(narrowed.catalogNarrowing).toEqual(['meta/example-llama', 'meta/example-new']);
    expect(narrowed.models).toEqual(['meta/example-llama']);
  });

  it('accepts an ordinary preset save after its NVIDIA service key changes and stores the new service value', async () => {
    const created = await presets.createPresetFromComposite({ compositeId: 'pi.tui@nvidia-nim-free' });
    const previous = await providerService().getProviderById(created.id);
    expect(previous.envVars.NVIDIA_API_KEY).toBe('nim-key');

    graphState.current.connections.find((connection) => connection.slug === 'nvidia-nim-free').credentials.apiKey = 'new-test-key';
    const updates = { ...previous, name: 'Pi on NVIDIA NIM' };
    const edited = await presets.materializeStoredPreset({ ...previous, ...updates }, { updates, previous });

    expect(edited).toMatchObject({
      name: 'Pi on NVIDIA NIM',
      serviceId: 'nvidia-nim-free',
      envVars: { NVIDIA_API_KEY: 'new-test-key' },
    });
  });
});

describe('derivePreset', () => {
  it('stamps a legacy record the graph routes onto a named instance, and refuses one whose re-derivation would change its run', async () => {
    const legacy = { id: 'claude-ollama', name: 'Claude on Ollama', type: 'cli', command: 'claude', args: ['--print'], ollamaBacked: true, enabled: true, models: ['example-llama'],
      envVars: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:11434', ANTHROPIC_AUTH_TOKEN: 'ollama' }, secretEnvVars: ['ANTHROPIC_AUTH_TOKEN'] };
    await providerService().createProvider(legacy);
    // The record is unmapped, so the pass its save fires imports it — as its
    // own fragment, a second instance of the daemon (import never auto-links),
    // which is the service it is then derived from in that same pass; the same
    // pass then folds that copy into the `ollama` instance it duplicates, so
    // the preset ends up naming the one service. The store double records the
    // plan and the next read serves it back.
    store.applyReconciliation.mockImplementation(async (plan) => {
      const imported = plan.imports;
      graphState.current = {
        connections: [...graphState.current.connections, ...imported.connections],
        bindings: [...graphState.current.bindings, ...imported.bindings],
        routes: [...graphState.current.routes, ...imported.routes],
      };
    });
    const derived = await presets.derivePreset('claude-ollama');
    expect(derived).toMatchObject({ harnessId: 'claude', method: 'cli', serviceId: 'ollama', command: 'claude', args: ['--print'] });
    expect(store.mergeServiceInstances).toHaveBeenCalledWith(expect.objectContaining({ absorbedSlugs: ['ollama-2'], keeper: expect.objectContaining({ slug: 'ollama' }) }));

    await providerService().createProvider({ ...legacy, id: 'claude-path', command: '/opt/bin/claude' });
    await expect(presets.derivePreset('claude-path')).rejects.toMatchObject({ status: 409, code: 'PRESET_NOT_DERIVABLE' });
    await expect(presets.derivePreset('nope')).rejects.toMatchObject({ status: 404 });
  });

  it('refuses a composite id before resolving it or running a reconciliation pass', async () => {
    store.applyReconciliation.mockClear();
    await expect(presets.derivePreset('pi.tui@nvidia-nim-free')).rejects.toMatchObject({ status: 400, code: 'PRESET_ONLY' });
    expect(store.applyReconciliation).not.toHaveBeenCalled();
  });
});
