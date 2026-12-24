import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  installed: [], userModels: [], platformSupported: true, cuda: {}, inspectCache: vi.fn(),
}));
vi.mock('./pipeline/musicGen.js', async (importOriginal) => {
  const original = await importOriginal();
  return {
    ...original,
    isEngineHealthy: async (id) => original.ENGINES[id].hosted === true || state.installed.includes(id),
    isEnginePlatformSupported: () => state.platformSupported,
  };
});
vi.mock('./audioModels.js', async () => {
  const { ENGINES } = await import('./pipeline/musicGen.js');
  return { listEngineModels: async (id) => [...ENGINES[id].models, ...state.userModels] };
});
vi.mock('../lib/hfCache.js', () => ({ inspectModelCache: (...args) => state.inspectCache(...args) }));
vi.mock('../lib/cudaCapability.js', () => ({ getCudaCapability: async () => state.cuda }));

const { resolveMusicEngineSelection } = await import('./musicEngineCatalog.js');
const { ENGINES } = await import('./pipeline/musicGen.js');

beforeEach(() => {
  state.installed = Object.keys(ENGINES);
  state.userModels = [];
  state.platformSupported = true;
  state.cuda = { status: 'available', maxVramGb: 24 };
  state.inspectCache.mockReset().mockResolvedValue({ cached: true });
});

describe('commission music engine selection', () => {
  it.each([
    [undefined, Object.keys(ENGINES), { engine: 'musicgen', modelId: 'musicgen-medium' }],
    [30, Object.keys(ENGINES), { engine: 'musicgen', modelId: 'musicgen-medium', durationSec: 30 }],
    [90, Object.keys(ENGINES), { engine: 'audioldm2', modelId: 'audioldm2', durationSec: 90 }],
    [180, Object.keys(ENGINES), { engine: 'acestep', modelId: 'ace-step-v1-3.5b', durationSec: 180 }],
    [600, ['musicgen', 'acestep15', 'audioldm2'], { engine: 'acestep15', modelId: 'ace-step-v1.5', durationSec: 240 }],
  ])('chooses an installed local engine for %s seconds and names no repository', async (seconds, installed, selection) => {
    state.installed = installed;
    await expect(resolveMusicEngineSelection({ seconds })).resolves.toEqual({ status: 'ready', selection });
  });

  it('uses a hosted engine only when it was picked', async () => {
    state.installed = [];
    await expect(resolveMusicEngineSelection({ seconds: 60 })).resolves.toEqual({ status: 'unavailable', reason: 'music-engine-unavailable' });
    await expect(resolveMusicEngineSelection({ engineId: 'gemini-web', seconds: 60 })).resolves.toMatchObject({ status: 'ready', selection: { engine: 'gemini-web' } });
  });

  it('keeps the default engine for a model saved without one, and names the repository of a model the user added', async () => {
    state.userModels = [{ id: 'example/tuned', repo: 'example/tuned', userAdded: true }];
    await expect(resolveMusicEngineSelection({ modelId: 'example/tuned', seconds: 180 })).resolves.toEqual({
      status: 'ready', selection: { engine: 'musicgen', modelId: 'example/tuned', repo: 'example/tuned', durationSec: 30 },
    });
  });

  it('fails closed for a removed model or unavailable runtime', async () => {
    await expect(resolveMusicEngineSelection({ modelId: 'removed' })).resolves.toEqual({
      status: 'unavailable', reason: 'music-model-unavailable',
    });
    state.installed = ['acestep'];
    await expect(resolveMusicEngineSelection({ engineId: 'musicgen' })).resolves.toEqual({
      status: 'unavailable', reason: 'music-engine-unavailable',
    });
  });

  it('fails closed on an unsupported platform even if a stale runtime looks healthy', async () => {
    state.platformSupported = false;
    await expect(resolveMusicEngineSelection()).resolves.toEqual({
      status: 'unavailable', reason: 'music-engine-unavailable',
    });
  });

  it.each([12, null])('rejects the cached CUDA engine with %s GB of reported VRAM', async (maxVramGb) => {
    state.cuda = { status: 'available', maxVramGb };
    await expect(resolveMusicEngineSelection({ engineId: 'minimax-music3' })).resolves.toEqual({
      status: 'unavailable', reason: 'music-engine-unavailable',
    });
  });

  it('requires the selected pinned checkpoint even when the default weights are cached', async () => {
    const engineId = 'minimax-music3-mlx';
    const [cachedModel, unavailableModel] = ENGINES[engineId].models;
    state.inspectCache.mockImplementation(async (repo, { revision }) => ({
      cached: repo !== unavailableModel.repo || revision !== unavailableModel.revision,
    }));
    await expect(resolveMusicEngineSelection({ engineId })).resolves.toMatchObject({
      status: 'ready', selection: { engine: engineId, modelId: cachedModel.id },
    });
    // Nobody picked the engine, so the checkpoint that is installed will do.
    state.installed = [engineId];
    state.inspectCache.mockImplementation(async (repo) => ({ cached: repo === unavailableModel.repo }));
    await expect(resolveMusicEngineSelection()).resolves.toMatchObject({ selection: { modelId: unavailableModel.id } });
    state.inspectCache.mockImplementation(async (repo) => ({ cached: repo === cachedModel.repo }));
    await expect(resolveMusicEngineSelection({ engineId, modelId: unavailableModel.id })).resolves.toEqual({
      status: 'unavailable', reason: 'music-model-unavailable',
    });
    expect(state.inspectCache).toHaveBeenCalledWith(unavailableModel.repo, { revision: unavailableModel.revision });
  });
});
