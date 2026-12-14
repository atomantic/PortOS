import { describe, expect, it, vi } from 'vitest';

vi.mock('./provider/providerReadiness.js', () => ({
  resetProviderReadinessCache: vi.fn(),
}));

import { resetProviderReadinessCache } from './provider/providerReadiness.js';
import { applyRecommendedLocalProvider, getRecommendedLocalSetupStatus } from './recommendedLocalSetup.js';

const MAC_64 = { platform: 'darwin', arch: 'arm64', appleSilicon: true, totalMemoryGb: 64, cuda: { status: 'absent', gpus: [], maxVramGb: null } };

describe('getRecommendedLocalSetupStatus', () => {
  it('verifies a later usable preset when the first match has a missing harness', async () => {
    const common = { enabled: true, endpoint: 'http://localhost:8001/v1', defaultModel: 'inkling2-mini' };
    const data = await getRecommendedLocalSetupStatus({
      detectSystemCapabilities: async () => MAC_64, supportsManagedSplash: async () => true,
      getAllProviders: async () => ({ providers: [{ ...common, id: 'example-cli', type: 'cli', command: 'claude' },
        { ...common, id: 'example-api', type: 'api' }] }),
      getProviderRuntimeStatuses: async () => ({ claude: { installed: false } }),
      detectRuntimeInstallation: async () => 'managed',
      configuredSplashModel: async () => 'inkling2-mini',
      readPreparedSplashModels: async () => ['inkling2-mini'],
      probeOpenAiModels: async () => ({ reachable: true, models: ['inkling2-mini'] }),
    });
    expect(data.verification).toMatchObject({ verified: true, providerId: 'example-api' });
  });

  it('reports unconfigured Splash + Inkling 2 Mini steps on a fresh 64 GB Apple Silicon Mac', async () => {
    const status = await getRecommendedLocalSetupStatus({
      detectSystemCapabilities: async () => MAC_64,
      supportsManagedSplash: async () => true,
      getAllProviders: async () => ({
        providers: [
          { id: 'opencode-splash-tui', name: 'OpenCode · Splash TUI (local)', enabled: false, splashBacked: true, endpoint: 'http://127.0.0.1:8001/v1', defaultModel: 'inkling2-mini' },
        ],
      }),
      getProviderRuntimeStatuses: async () => ({
        opencode: { id: 'opencode', label: 'OpenCode CLI', installed: false, installable: true, method: 'npm', version: null, blockedReason: null, docsUrl: 'https://opencode.ai/docs' },
        claude: { id: 'claude', label: 'Claude Code CLI', installed: true, installable: true, method: 'npm', version: '2.1.0', blockedReason: null, docsUrl: 'https://docs.claude.com' },
      }),
      detectRuntimeInstallation: async () => null,
      configuredSplashModel: async () => 'inkling2-mini',
      probeOpenAiModels: async () => ({ reachable: false, models: null }),
      runtimeSetupBlockedReason: async () => null,
    });

    expect(status.recommendation.id).toBe('apple-splash-inkling-2-mini');
    expect(status.configured.isConfigured).toBe(false);
    expect(status.configured.presetByHarness.opencode).toMatchObject({ exists: true, enabled: false, configured: false });
    expect(status.runtime).toMatchObject({ kind: 'splash', installed: false, running: false, modelPresent: false });
    expect(status.runtime.setup).toMatchObject({
      action: 'install-start', actionLabel: 'Install & start Splash with Inkling 2 Mini (~17 GB)', provisions: true,
    });
    expect(status.harnesses.opencode).toMatchObject({ installed: false, installable: true });
    expect(status.harnesses.claude).toMatchObject({ installed: true, version: '2.1.0' });
  });

  it.each([
    ['only Qwen prepared and selected', '1.7.6', ['qwen4-35b-a3b'], 'qwen4-35b-a3b', 'empty', null, /Select Inkling 2 Mini/],
    ['Inkling prepared with Qwen selected', '1.7.6', ['inkling2-mini'], 'qwen4-35b-a3b', 'ready', null, /Select Inkling 2 Mini/],
    ['Qwen selected before installation', null, [], 'qwen4-35b-a3b', 'empty', null, /Select Inkling 2 Mini/],
    ['Inkling selected but unprepared', '1.7.6', ['qwen4-35b-a3b'], 'inkling2-mini', 'empty', null, /Prepare Inkling 2 Mini/],
    ['Inkling selected and prepared', '1.7.6', ['inkling2-mini'], 'inkling2-mini', 'ready', 'start', null],
  ])('reports stopped Splash with %s', async (_name, version, prepared, selected, weights, action, guidance) => {
    const readPreparedSplashModels = vi.fn(async () => prepared);
    const status = await getRecommendedLocalSetupStatus({
      detectSystemCapabilities: async () => MAC_64,
      supportsManagedSplash: async () => true,
      getAllProviders: async () => ({ providers: [] }),
      getProviderRuntimeStatuses: async () => ({}),
      detectRuntimeInstallation: async () => version,
      configuredSplashModel: async () => selected,
      readPreparedSplashModels,
      probeOpenAiModels: async () => ({ reachable: false, models: null, error: 'ECONNREFUSED' }),
      runtimeSetupBlockedReason: async () => null,
    });
    expect(status.runtime).toMatchObject({
      installed: Boolean(version), running: false, serving: false, modelPresent: weights === 'ready', weights,
      setup: { action, blockedReason: guidance ? expect.stringMatching(guidance) : null, provisions: false },
    });
    if (version) expect(readPreparedSplashModels).toHaveBeenCalledWith(version);
    else expect(readPreparedSplashModels).not.toHaveBeenCalled();
  });

  it('marks isConfigured true when an enabled federated client provider exists', async () => {
    const status = await getRecommendedLocalSetupStatus({
      detectSystemCapabilities: async () => MAC_64,
      supportsManagedSplash: async () => true,
      getAllProviders: async () => ({
        providers: [
          { id: 'fleet-gpu-pi', name: 'Fleet GPU · Pi', enabled: true, endpoint: 'http://gpu-box.example.ts.net:18022/v1', defaultModel: 'qwen3.8-27b' },
        ],
      }),
      getProviderRuntimeStatuses: async () => ({}),
      detectRuntimeInstallation: async () => null,
      configuredSplashModel: async () => 'inkling2-mini',
      probeOpenAiModels: async () => ({ reachable: false, models: null }),
      runtimeSetupBlockedReason: async () => null,
    });

    expect(status.configured.isConfigured).toBe(true);
    expect(status.configured.fleetClientConfigured).toBe(true);
    expect(status.configured.localConfigured).toBe(false);
  });
});

describe('applyRecommendedLocalProvider', () => {
  it('enables and configures an existing disabled preset without changing the default unless requested', async () => {
    const updateProvider = vi.fn(async (id, patch) => ({ id, ...patch }));
    const createProvider = vi.fn();
    const setActiveProvider = vi.fn();

    const result = await applyRecommendedLocalProvider(
      { harnessId: 'opencode', setDefault: false },
      {
        detectSystemCapabilities: async () => MAC_64,
        supportsManagedSplash: async () => true,
        getAllProviders: async () => ({
          providers: [{ id: 'opencode-splash-tui', enabled: false, models: ['inkling2-mini'] }],
        }),
        probeOpenAiModels: async () => ({ reachable: true, models: ['inkling2-mini'] }),
        updateProvider,
        createProvider,
        setActiveProvider,
      },
    );

    expect(result).toMatchObject({ success: true, created: false, activeProviderSet: false });
    expect(updateProvider).toHaveBeenCalledWith('opencode-splash-tui', {
      enabled: true,
      defaultModel: 'inkling2-mini',
      models: ['inkling2-mini'],
    });
    expect(createProvider).not.toHaveBeenCalled();
    expect(setActiveProvider).not.toHaveBeenCalled();
    expect(resetProviderReadinessCache).toHaveBeenCalled();
  });

  it('creates a missing preset and sets it active when setDefault is true', async () => {
    const createProvider = vi.fn(async (record) => record);
    const setActiveProvider = vi.fn(async () => ({}));

    const result = await applyRecommendedLocalProvider(
      { harnessId: 'claude', setDefault: true },
      {
        detectSystemCapabilities: async () => MAC_64,
        supportsManagedSplash: async () => true,
        getAllProviders: async () => ({ providers: [] }),
        probeOpenAiModels: async () => ({ reachable: false, models: null }),
        createProvider,
        updateProvider: vi.fn(),
        setActiveProvider,
      },
    );

    expect(result).toMatchObject({ success: true, created: true, activeProviderSet: true });
    expect(createProvider).toHaveBeenCalledWith(expect.objectContaining({ id: 'claude-splash', enabled: true, splashBacked: true }));
    expect(setActiveProvider).toHaveBeenCalledWith('claude-splash');
  });

  it('rechecks a create confirmation inside the provider write queue', async () => {
    const deps = {
      detectSystemCapabilities: async () => MAC_64, supportsManagedSplash: async () => true,
      getAllProviders: async () => ({ providers: [] }),
      probeOpenAiModels: async () => ({ reachable: false, models: null, error: 'ECONNREFUSED' }),
      createProvider: async (record, { assertCatalog }) => {
        assertCatalog([{ ...record, enabled: false }]);
        throw new Error('Reached write after stale confirmation');
      },
    };
    const snapshot = await getRecommendedLocalSetupStatus({ ...deps, detectRuntimeInstallation: async () => null,
      getProviderRuntimeStatuses: async () => ({}), runtimeSetupBlockedReason: async () => null });
    const expectedRevision = snapshot.configured.presetByHarness.api.revision;
    const create = vi.fn(deps.createProvider);
    await expect(applyRecommendedLocalProvider({ harnessId: 'api', expectedRevision }, { ...deps, createProvider: create }))
      .rejects.toMatchObject({ status: 409, code: 'PRESET_CHANGED' });
    expect(create).toHaveBeenCalledTimes(1);
    create.mockClear();
    await expect(applyRecommendedLocalProvider({ harnessId: 'api', expectedRevision }, { ...deps, createProvider: create,
      probeOpenAiModels: async () => ({ reachable: true, models: ['inkling2-mini-revised'] }) }))
      .rejects.toMatchObject({ status: 409, code: 'PRESET_CHANGED' });
  });

  it('rejects an unsupported harness option with 400', async () => {
    await expect(applyRecommendedLocalProvider(
      { harnessId: 'nonexistent' },
      {
        detectSystemCapabilities: async () => MAC_64,
        supportsManagedSplash: async () => true,
        getAllProviders: async () => ({ providers: [] }),
        probeOpenAiModels: async () => ({ reachable: false, models: null }),
      },
    )).rejects.toMatchObject({ status: 400, code: 'INVALID_HARNESS_OPTION' });
  });
});
