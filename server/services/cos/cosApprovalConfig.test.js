import { beforeEach, describe, expect, it, vi } from 'vitest';

const stored = {
  confidenceAutoApproval: { enabled: true, highThreshold: 80, lowThreshold: 50, minSamples: 5 },
  safetyKindApproval: { enabled: true, alwaysApproveKinds: ['content', 'publish', 'federation', 'external-pr'] },
};

vi.mock('./cosState.js', async () => {
  const actual = await vi.importActual('./cosState.js');
  return {
    ...actual,
    loadConfig: vi.fn(async () => structuredClone(stored)),
    saveConfig: vi.fn(async (config) => config),
    withConfigLock: vi.fn(async (fn) => fn()),
  };
});

vi.mock('../provider/providers.js', async (importOriginal) => ({
  ...await importOriginal(),
  getProviderById: vi.fn(async (id) => ({ id, type: 'cli', command: id })),
}));

vi.mock('../persistent/persistentMindThinkingRequests.js', () => ({
  approvePersistentMindThinkingPresets: vi.fn(),
  cancelPersistentMindThinkingRequest: vi.fn(),
}));
vi.mock('../userActionScheduleLog.js', () => ({ logCosScheduleUpdate: vi.fn() }));
vi.mock('./cosEvents.js', () => ({
  cosEvents: { emit: vi.fn(), on: vi.fn() },
  emitLog: vi.fn(),
}));

const { updateConfig } = await import('./cos.js');
const { saveConfig, loadConfig } = await import('./cosState.js');

describe('updateConfig approval gates', () => {
  beforeEach(() => {
    loadConfig.mockResolvedValue(structuredClone(stored));
    saveConfig.mockImplementation(async (config) => config);
  });

  it('field-merges a partial confidence patch and keeps sibling fields', async () => {
    const next = await updateConfig({ confidenceAutoApproval: { lowThreshold: 40 } });
    expect(next.confidenceAutoApproval).toEqual({
      enabled: true,
      highThreshold: 80,
      lowThreshold: 40,
      minSamples: 5,
    });
    expect(next.safetyKindApproval).toEqual(stored.safetyKindApproval);
  });

  it('rejects a threshold that crosses the stored sibling', async () => {
    await expect(updateConfig({ confidenceAutoApproval: { highThreshold: 40 } }))
      .rejects.toMatchObject({ status: 400 });
    expect(saveConfig).not.toHaveBeenCalled();
  });

  it('refuses a setup write if a Mind route was saved before it acquired the config lock', async () => {
    loadConfig.mockResolvedValueOnce({ ...stored, persistentMindProfile: { enabled: false, providerId: 'chosen', model: 'other' } });
    await expect(updateConfig({
      persistentMindProfile: { enabled: true, providerId: 'ollama', model: 'inkling-2-mini:latest' },
    }, { requireUnconfiguredMind: true })).rejects.toMatchObject({ status: 409, code: 'MIND_ALREADY_CONFIGURED' });
    expect(saveConfig).not.toHaveBeenCalled();
  });

  it('applies saved provider-tool policy to profile and preset changes, and lets the user revoke it', async () => {
    const route = { providerId: 'codex', model: 'example-model' };
    const persistentMindThinkingPresets = { presets: [{ id: 'deep', label: 'Deep', ...route }] };
    const denied = { status: 400, code: 'PROVIDER_NOT_TOOL_FREE' };

    await expect(updateConfig({ persistentMindProfile: route })).rejects.toMatchObject(denied);
    await expect(updateConfig({ persistentMindThinkingPresets })).rejects.toMatchObject(denied);
    expect(saveConfig).not.toHaveBeenCalled();

    const permitted = await updateConfig({ persistentMindProfile: { ...route, allowSandboxedProviderTools: true } });
    loadConfig.mockResolvedValue(permitted);
    const withPreset = await updateConfig({ persistentMindThinkingPresets });
    expect(withPreset.persistentMindThinkingPresets.presets).toMatchObject([route]);
    await expect(updateConfig({ persistentMindProfile: { providerId: 'unknown-cli' } })).rejects.toMatchObject(denied);

    loadConfig.mockResolvedValue(withPreset);
    const revoked = await updateConfig({ persistentMindProfile: { allowSandboxedProviderTools: false } });
    expect(revoked.persistentMindProfile).toMatchObject({ ...route, allowSandboxedProviderTools: false });
    expect(revoked.persistentMindThinkingPresets).toBe(withPreset.persistentMindThinkingPresets);
  });

  it('field-merges a safety-kind list without clearing the enabled flag', async () => {
    const next = await updateConfig({ safetyKindApproval: { alwaysApproveKinds: ['content'] } });
    expect(next.safetyKindApproval).toEqual({ enabled: true, alwaysApproveKinds: ['content'] });
    expect(next.confidenceAutoApproval).toEqual(stored.confidenceAutoApproval);
  });
});
