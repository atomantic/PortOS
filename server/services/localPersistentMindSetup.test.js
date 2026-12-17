import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../lib/systemCapabilities.js', () => ({
  detectSystemCapabilities: vi.fn(),
}));
vi.mock('../lib/processEnv.js', () => ({
  findCommandOnPath: vi.fn(),
}));
vi.mock('./provider/providers.js', () => ({
  getProviderById: vi.fn(),
  updateProvider: vi.fn(),
}));
vi.mock('./splashManagedRuntime.js', () => ({
  probeSplashEndpoint: vi.fn(),
  readInstalledSplashVersion: vi.fn(),
}));
vi.mock('./localLlm.js', () => ({
  listManagedBackendModels: vi.fn(),
}));
vi.mock('./ollamaManager.js', () => ({
  getStatus: vi.fn(),
  getBaseUrl: () => 'http://127.0.0.1:11434',
}));
vi.mock('./cos/cosState.js', () => ({
  getConfig: vi.fn(),
}));
vi.mock('./cos/cos.js', () => ({
  updateConfig: vi.fn(),
}));

const { detectSystemCapabilities } = await import('../lib/systemCapabilities.js');
const { findCommandOnPath } = await import('../lib/processEnv.js');
const { getProviderById, updateProvider } = await import('./provider/providers.js');
const { listManagedBackendModels } = await import('./localLlm.js');
const listModels = {
  mockResolvedValue: (models) => listManagedBackendModels.mockResolvedValue({ models, error: null }),
  mockRejectedValue: (error) => listManagedBackendModels.mockResolvedValue({ models: [], error: error.message }),
};
const { probeSplashEndpoint, readInstalledSplashVersion } = await import('./splashManagedRuntime.js');
const splashProvider = {
  id: 'splash', type: 'api', endpoint: 'http://localhost:8001/v1',
  enabled: false, models: ['inkling2-mini'], defaultModel: 'inkling2-mini',
};
const ollamaManager = await import('./ollamaManager.js');
const { getConfig } = await import('./cos/cosState.js');
const { updateConfig } = await import('./cos/cos.js');
const {
  applyLocalPersistentMindSetup,
  describeLocalPersistentMindSetup,
} = await import('./localPersistentMindSetup.js');

const grokBox = {
  platform: 'linux',
  appleSilicon: false,
  totalMemoryGb: 16,
  cuda: { status: 'absent', gpus: [], maxVramGb: null },
};

const apple64 = {
  platform: 'darwin',
  appleSilicon: true,
  totalMemoryGb: 64,
  cuda: { status: 'absent', gpus: [], maxVramGb: null },
};

beforeEach(() => {
  vi.clearAllMocks();
  detectSystemCapabilities.mockResolvedValue(grokBox);
  probeSplashEndpoint.mockResolvedValue({ state: 'missing' });
  readInstalledSplashVersion.mockResolvedValue(null);
  findCommandOnPath.mockResolvedValue('/usr/local/bin/ollama');
  ollamaManager.getStatus.mockResolvedValue({ available: true });
  listModels.mockResolvedValue([{ id: 'qwen2.5:7b-instruct' }]);
  getProviderById.mockResolvedValue({
    id: 'ollama',
    type: 'api',
    endpoint: 'http://localhost:11434/v1',
    enabled: false,
    defaultModel: null,
    models: [],
  });
  getConfig.mockResolvedValue({
    persistentMindProfile: { enabled: false, providerId: '', model: '' },
  });
  updateProvider.mockResolvedValue({ id: 'ollama', enabled: true });
  updateConfig.mockImplementation(async (updates) => ({
    persistentMindProfile: updates.persistentMindProfile,
  }));
});

describe('describeLocalPersistentMindSetup', () => {
  it('recommends ready Splash before Ollama without pulling or inspecting its model list', async () => {
    detectSystemCapabilities.mockResolvedValue(apple64);
    probeSplashEndpoint.mockResolvedValue({ state: 'external', model: 'inkling2-mini' });
    getProviderById.mockResolvedValue(splashProvider);
    const status = await describeLocalPersistentMindSetup();
    expect(status).toMatchObject({
      recommendation: { providerId: 'splash', model: 'inkling2-mini' },
      canConfigureMind: true, providerEnabled: false,
    });
    expect(status.steps.some(step => step.action?.kind === 'pull-model')).toBe(false);
    expect(listManagedBackendModels).not.toHaveBeenCalled();
    expect(updateConfig).not.toHaveBeenCalled();
  });

  it('links to an installed but stopped Splash without recommending a second download', async () => {
    detectSystemCapabilities.mockResolvedValue(apple64);
    readInstalledSplashVersion.mockResolvedValue('1.7.2');
    getProviderById.mockResolvedValue(splashProvider);
    const status = await describeLocalPersistentMindSetup();
    expect(status.recommendation.providerId).toBe('splash');
    expect(status.canConfigureMind).toBe(false);
    expect(status.steps.find(step => step.id === 'splash-running').detail).toMatch(/Start it/);
    expect(listManagedBackendModels).not.toHaveBeenCalled();
  });

  it('says Splash is serving another model instead of claiming it is stopped', async () => {
    detectSystemCapabilities.mockResolvedValue(apple64);
    readInstalledSplashVersion.mockResolvedValue('1.7.2');
    probeSplashEndpoint.mockResolvedValue({ state: 'external', model: 'qwen4-35b-a3b' });
    getProviderById.mockResolvedValue(splashProvider);
    const status = await describeLocalPersistentMindSetup();
    const detail = status.steps.find(step => step.id === 'splash-running').detail;
    expect(detail).toMatch(/running Qwen4-35B-A3B/);
    expect(detail).not.toMatch(/already installed/);
  });

  it('recommends Inkling on Apple Silicon and prefers installed MLX over an alias', async () => {
    detectSystemCapabilities.mockResolvedValue(apple64);
    listModels.mockResolvedValue([{ id: 'inkling-2-mini:latest' }, { id: 'inkling-2-mini:26b-a5b-nvfp4' }]);
    const status = await describeLocalPersistentMindSetup();
    expect(status.recommendation).toMatchObject({ model: 'inkling-2-mini:26b-a5b-nvfp4', providerId: 'ollama' });
    expect(status.matchedModel).toBe('inkling-2-mini:26b-a5b-nvfp4');
    expect(status.canConfigureMind).toBe(true);
    expect(status.steps.find(step => step.id === 'model-present').action).toBeNull();
  });

  it('reuses an answering Ollama daemon without asking to reinstall the CLI', async () => {
    detectSystemCapabilities.mockResolvedValue(apple64);
    findCommandOnPath.mockResolvedValue(null);
    listModels.mockResolvedValue([{ id: 'inkling-2-mini:latest' }]);
    const status = await describeLocalPersistentMindSetup();
    expect(status.steps.find(step => step.id === 'ollama-installed').action).toBeNull();
    expect(status.canConfigureMind).toBe(true);
  });

  it('offers the exact Inkling pull when only another model is installed', async () => {
    detectSystemCapabilities.mockResolvedValue(apple64);
    const status = await describeLocalPersistentMindSetup();
    expect(status.steps.find(step => step.id === 'model-present').action.modelId).toBe('inkling-2-mini:26b-a5b-nvfp4');
    expect(status.canConfigureMind).toBe(false);
  });

  it('reports todo steps on a fresh Grok-box host', async () => {
    listModels.mockResolvedValue([]);
    const status = await describeLocalPersistentMindSetup();
    expect(status.applicable).toBe(true);
    expect(status.recommendation.model).toBe('qwen2.5:7b-instruct');
    expect(status.steps.find((s) => s.id === 'ollama-installed').status).toBe('ready');
    expect(status.steps.find((s) => s.id === 'model-present').status).toBe('todo');
    expect(status.steps.find((s) => s.id === 'model-present').action?.modelId).toBe('qwen2.5:7b-instruct');
    expect(status.steps.find((s) => s.id === 'provider-enabled').status).toBe('todo');
    expect(status.ready).toBe(false);
  });

  it('accepts qwen2.5:7b as satisfying the model step', async () => {
    listModels.mockResolvedValue([{ id: 'qwen2.5:7b' }]);
    getProviderById.mockResolvedValue({
      id: 'ollama',
      enabled: true,
      defaultModel: 'qwen2.5:7b',
      models: ['qwen2.5:7b'],
    });
    const status = await describeLocalPersistentMindSetup();
    expect(status.matchedModel).toBe('qwen2.5:7b');
    expect(status.steps.find((s) => s.id === 'model-present').status).toBe('ready');
    expect(status.steps.find((s) => s.id === 'provider-enabled').status).toBe('ready');
  });

  it('does not report a mind profile pinned to an unpulled model as ready', async () => {
    listModels.mockResolvedValue([]);
    getConfig.mockResolvedValue({
      persistentMindProfile: { enabled: true, providerId: 'ollama', model: 'qwen2.5:7b-instruct' },
    });
    const status = await describeLocalPersistentMindSetup();
    const mindStep = status.steps.find((s) => s.id === 'mind-profile');
    expect(mindStep.status).toBe('todo');
    expect(mindStep.detail).toMatch(/not pulled/);
    expect(status.mindProfileReady).toBe(false);
    expect(status.modelCatalog).toBe('listed');
  });

  it('does not call a stopped daemon "model not pulled"', async () => {
    ollamaManager.getStatus.mockResolvedValue({ available: false });
    getConfig.mockResolvedValue({
      persistentMindProfile: { enabled: true, providerId: 'ollama', model: 'qwen2.5:7b-instruct' },
    });
    const status = await describeLocalPersistentMindSetup();
    const mindStep = status.steps.find((s) => s.id === 'mind-profile');
    expect(status.modelCatalog).toBe('daemon-down');
    expect(mindStep.status).toBe('todo');
    expect(mindStep.detail).toMatch(/unavailable/);
    expect(mindStep.detail).not.toMatch(/not pulled/);
    expect(listManagedBackendModels).not.toHaveBeenCalled();
  });

  it('does not treat an unreadable model list as proof the model is missing', async () => {
    listModels.mockRejectedValue(new Error('tags failed'));
    getConfig.mockResolvedValue({
      persistentMindProfile: { enabled: true, providerId: 'ollama', model: 'qwen2.5:7b-instruct' },
    });
    const status = await describeLocalPersistentMindSetup();
    const mindStep = status.steps.find((s) => s.id === 'mind-profile');
    expect(status.modelCatalog).toBe('list-failed');
    expect(status.steps.find((s) => s.id === 'model-present').status).toBe('blocked');
    expect(mindStep.detail).toMatch(/could not be read/);
    expect(mindStep.detail).not.toMatch(/not pulled/);
  });
});

describe('applyLocalPersistentMindSetup', () => {
  it('enables the Splash API only on explicit Mind apply and pins exactly Splash', async () => {
    detectSystemCapabilities.mockResolvedValue(apple64);
    probeSplashEndpoint.mockResolvedValue({ state: 'external', model: 'inkling2-mini' });
    getProviderById.mockResolvedValue(splashProvider);
    const result = await applyLocalPersistentMindSetup({ providerId: 'splash', setMindProfile: true });
    expect(result).toMatchObject({ success: true, profile: { enabled: true, providerId: 'splash', model: 'inkling2-mini' } });
    expect(updateProvider).toHaveBeenCalledWith('splash', { enabled: true }, { assertCatalog: expect.any(Function) });
    const { assertCatalog } = updateProvider.mock.calls[0][2];
    expect(() => assertCatalog([{ ...splashProvider, endpoint: 'https://example.test/v1' }])).toThrow(/preset changed/);
    expect(updateConfig).toHaveBeenCalledWith({
      persistentMindProfile: { enabled: true, providerId: 'splash', model: 'inkling2-mini' },
    }, { requireUnconfiguredMind: true });
  });

  it('does not opt into Ollama if Splash goes away, or overwrite a chosen profile', async () => {
    detectSystemCapabilities.mockResolvedValue(apple64);
    getProviderById.mockResolvedValue(splashProvider);
    const stopped = await applyLocalPersistentMindSetup({ providerId: 'splash', setMindProfile: true });
    expect(stopped).toMatchObject({ success: false });
    probeSplashEndpoint.mockResolvedValue({ state: 'external', model: 'inkling2-mini' });
    getConfig.mockResolvedValue({ persistentMindProfile: { enabled: false, providerId: 'other', model: 'custom' } });
    const configured = await applyLocalPersistentMindSetup({ providerId: 'splash', setMindProfile: true });
    expect(configured).toMatchObject({ success: false });
    expect(listManagedBackendModels).not.toHaveBeenCalled();
    expect(updateProvider).not.toHaveBeenCalled();
    expect(updateConfig).not.toHaveBeenCalled();
  });

  it('enables the ollama provider and optionally pins the mind profile', async () => {
    const result = await applyLocalPersistentMindSetup({ setMindProfile: true });
    expect(result.success).toBe(true);
    expect(updateProvider).toHaveBeenCalledWith('ollama', expect.objectContaining({
      enabled: true,
      defaultModel: 'qwen2.5:7b-instruct',
      models: expect.arrayContaining(['qwen2.5:7b-instruct']),
    }));
    expect(updateConfig).toHaveBeenCalledWith({
      persistentMindProfile: expect.objectContaining({
        enabled: true,
        providerId: 'ollama',
        model: 'qwen2.5:7b-instruct',
      }),
    }, { requireUnconfiguredMind: true });
    expect(result.profile.providerId).toBe('ollama');
  });

  it('refuses to pin the mind profile before the recommended model is pulled', async () => {
    listModels.mockResolvedValue([]);
    const result = await applyLocalPersistentMindSetup({ setMindProfile: true });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Pull `qwen2\.5:7b-instruct`/);
    expect(updateProvider).not.toHaveBeenCalled();
    expect(updateConfig).not.toHaveBeenCalled();
  });

  it('enables the provider without repointing its default model when nothing is pulled', async () => {
    listModels.mockResolvedValue([]);
    getProviderById.mockResolvedValue({
      id: 'ollama',
      enabled: false,
      defaultModel: 'llama3.2:3b',
      models: ['llama3.2:3b'],
    });
    const result = await applyLocalPersistentMindSetup({ setMindProfile: false });
    expect(result.success).toBe(true);
    expect(updateProvider).toHaveBeenCalledWith('ollama', { enabled: true });
    expect(updateConfig).not.toHaveBeenCalled();
  });

  it('refuses an explicit recommended tag that the daemon has not listed', async () => {
    listModels.mockResolvedValue([{ id: 'llama3.2:3b' }]);
    const result = await applyLocalPersistentMindSetup({
      setMindProfile: true,
      modelId: 'qwen2.5:7b-instruct',
    });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Pull `qwen2\.5:7b-instruct`/);
    expect(updateProvider).not.toHaveBeenCalled();
    expect(updateConfig).not.toHaveBeenCalled();
  });

  it('pins the installed alias when the request names the unpulled recommended spelling', async () => {
    listModels.mockResolvedValue([{ id: 'qwen2.5:7b' }]);
    const result = await applyLocalPersistentMindSetup({
      setMindProfile: true,
      modelId: 'qwen2.5:7b-instruct',
    });
    expect(result.success).toBe(true);
    expect(updateProvider).toHaveBeenCalledWith('ollama', expect.objectContaining({
      enabled: true,
      defaultModel: 'qwen2.5:7b',
    }));
    expect(updateConfig).toHaveBeenCalledWith({
      persistentMindProfile: expect.objectContaining({ model: 'qwen2.5:7b' }),
    }, { requireUnconfiguredMind: true });
  });

  it('refuses to pin while Ollama is not answering', async () => {
    ollamaManager.getStatus.mockResolvedValue({ available: false });
    const result = await applyLocalPersistentMindSetup({ setMindProfile: true });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Start Ollama/);
    expect(result.error).not.toMatch(/not pulled/);
    expect(updateProvider).not.toHaveBeenCalled();
  });

  it('pins the installed Inkling alias without changing the shared provider default', async () => {
    detectSystemCapabilities.mockResolvedValue(apple64);
    listModels.mockResolvedValue([{ id: 'inkling-2-mini:latest' }]);
    getProviderById.mockResolvedValue({
      id: 'ollama', type: 'api', endpoint: 'http://localhost:11434/v1',
      enabled: true, models: ['inkling-2-mini:latest', 'gemma:latest'], defaultModel: 'gemma:latest',
    });
    const result = await applyLocalPersistentMindSetup({ setMindProfile: true });
    expect(result.success).toBe(true);
    expect(result.profile.model).toBe('inkling-2-mini:latest');
    expect(updateProvider).not.toHaveBeenCalled();
  });

  it('does not overwrite a disabled but configured Mind or a different Ollama endpoint', async () => {
    detectSystemCapabilities.mockResolvedValue(apple64);
    listModels.mockResolvedValue([{ id: 'inkling-2-mini:latest' }]);
    getConfig.mockResolvedValueOnce({ persistentMindProfile: { enabled: false, providerId: 'other', model: 'custom' } });
    const configured = await applyLocalPersistentMindSetup({ setMindProfile: true });
    expect(configured).toMatchObject({ success: false, status: { mindConfigured: true, canConfigureMind: false } });
    getProviderById.mockResolvedValue({ id: 'ollama', type: 'api', endpoint: 'https://example.com/v1', enabled: true });
    const custom = await applyLocalPersistentMindSetup({ setMindProfile: true });
    expect(custom).toMatchObject({ success: false, status: { providerUsable: false, canConfigureMind: false } });
    expect(updateConfig).not.toHaveBeenCalled();
    expect(updateProvider).not.toHaveBeenCalled();
  });

  it('does not offer or pin an Inkling model excluded by the provider model policy', async () => {
    detectSystemCapabilities.mockResolvedValue(apple64);
    listModels.mockResolvedValue([{ id: 'inkling-2-mini:latest' }]);
    getProviderById.mockResolvedValue({
      id: 'ollama', type: 'api', endpoint: 'http://localhost:11434/v1', enabled: true,
      modelAccess: { mode: 'allow', patterns: ['gemma:*'] },
    });
    const result = await applyLocalPersistentMindSetup({ setMindProfile: true });
    expect(result).toMatchObject({ success: false, status: { canConfigureMind: false } });
    expect(result.error).toMatch(/Model access/);
    expect(updateConfig).not.toHaveBeenCalled();
    expect(updateProvider).not.toHaveBeenCalled();
  });

  it('refuses apply on hosts outside the free local-mind path', async () => {
    detectSystemCapabilities.mockResolvedValue({ platform: 'win32', totalMemoryGb: 32, cuda: { status: 'available', maxVramGb: 24 } });
    const result = await applyLocalPersistentMindSetup({ setMindProfile: true });
    expect(result.success).toBe(false);
    expect(updateProvider).not.toHaveBeenCalled();
    expect(updateConfig).not.toHaveBeenCalled();
  });
});
