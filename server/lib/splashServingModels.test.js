import { describe, expect, it, vi } from 'vitest';
import { scopeSplashServingModels, splashServingOrigin } from './splashServingModels.js';

const provider = {
  id: 'claude-splash', type: 'cli', command: 'claude', enabled: true, splashBacked: true,
  endpoint: 'http://127.0.0.1:8123/v1', defaultModel: 'qwen4-35b-a3b',
  models: ['inkling2-mini', 'qwen4-35b-a3b', 'muse-glimmer-1.5-30b'],
};

describe('Splash serving model projection', () => {
  it('uses the configured slot port and keeps the persisted catalog untouched', async () => {
    const probe = vi.fn(async () => ['inkling2-mini', 'unsloth/Inkling-2-Mini-GGUF:UD-Q4_K_M']);
    const result = await scopeSplashServingModels(provider, probe);
    expect(probe).toHaveBeenCalledExactlyOnceWith('http://127.0.0.1:8123');
    expect(result.models).toEqual(['inkling2-mini']);
    expect(result.modelCatalog).toEqual(provider.models);
    expect(provider.models).toHaveLength(3);
    expect(result.defaultModel).toBe('qwen4-35b-a3b');
  });

  it('projects only prepared, served and allowed local labels without leaking the inventory', async () => {
    const id = `local-gguf-${'a'.repeat(64)}`;
    const other = `local-gguf-${'b'.repeat(64)}`;
    const probe = async () => [id, `local/${id}`, other];
    const inventory = vi.fn(async () => [
      { id, label: 'example/Inkling-2-Mini:Q4', prepared: true, size: 123 },
      { id: other, label: 'Other', prepared: true },
    ]);
    const scoped = { ...provider, modelAccess: { mode: 'allow', patterns: ['local/*'] } };
    const result = await scopeSplashServingModels(scoped, probe, inventory);
    expect(result.splashServing).toEqual({
      available: true, models: [`local/${id}`], localLabels: { [id]: 'example/Inkling-2-Mini:Q4' },
    });
    expect((await scopeSplashServingModels(provider, probe)).splashServing).not.toHaveProperty('localLabels');
    await scopeSplashServingModels(scoped, async () => [other], inventory);
    expect(inventory).toHaveBeenCalledTimes(1);
    const unprepared = await scopeSplashServingModels(provider, async () => [id], async () => [
      { id, label: 'Unprepared', prepared: false }, { id: other, label: 'Stopped', prepared: true },
    ]);
    expect(unprepared.splashServing.localLabels).toEqual({});
  });

  it('does not invent a loaded model when the endpoint cannot be read', async () => {
    expect(await scopeSplashServingModels(provider, async () => null)).toMatchObject({
      models: [], modelCatalog: provider.models, splashServing: { available: false, models: [] },
    });
  });

  it('honors model access and never probes hosted endpoints', async () => {
    const probe = vi.fn(async () => ['qwen4-35b-a3b']);
    expect(await scopeSplashServingModels({ ...provider, modelAccess: { mode: 'allow', patterns: ['inkling*'] } }, probe))
      .toMatchObject({ models: [] });
    const remote = { ...provider, endpoint: 'https://example.test/v1' };
    expect(await scopeSplashServingModels(remote, probe)).toBe(remote);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(splashServingOrigin({ ...provider, endpoint: 'http://user:pass@127.0.0.1:8123/v1' })).toBeNull();
  });
});
