import { beforeEach, describe, expect, it, vi } from 'vitest';

const doubles = vi.hoisted(() => ({
  getProviderById: vi.fn(),
  startRuns: vi.fn(),
}));

vi.mock('../provider/providers.js', () => ({ getProviderById: doubles.getProviderById }));
vi.mock('../htmlPages/index.js', () => ({ startRuns: doubles.startRuns }));
vi.mock('../settings.js', () => ({ getSettings: vi.fn(async () => ({})) }));

import { dispatchCodeAnimationCreativeTool, listCodeAnimationCreativeTools } from './creativeTools.js';
import { startCodeAnimationTask } from './tasks.js';

beforeEach(() => {
  doubles.getProviderById.mockReset();
  doubles.startRuns.mockReset();
  doubles.startRuns.mockResolvedValue([{ id: 'htmlpages-1' }]);
});

describe('startCodeAnimationTask', () => {
  it('queues the locked Last Resort brief without a seed or assets', async () => {
    doubles.getProviderById.mockResolvedValue({ id: 'codex', type: 'cli', command: 'codex', enabled: true });
    const started = await startCodeAnimationTask({
      taskId: 'story-baseline-v5',
      routes: [{ providerId: 'codex', model: 'gpt-5.6-terra' }],
    });
    expect(started).toMatchObject({
      assetMode: 'music',
      allowsAssets: false,
      providerPolicy: 'local-free',
      task: { id: 'story-baseline-v5' },
    });
    expect(doubles.startRuns).toHaveBeenCalledWith({
      models: [],
      routes: [{ providerId: 'codex', model: 'gpt-5.6-terra' }],
      storyChallenge: 'story-baseline-v7-30s',
    });
    await startCodeAnimationTask({ taskId: 'story-baseline-v5', durationSec: 90, routes: [{ providerId: 'codex' }] });
    expect(doubles.startRuns).toHaveBeenLastCalledWith(expect.objectContaining({ storyChallenge: 'story-baseline-v7-90s' }));
  });

  it('defaults the beat video to 75 s with no creative tools even when paid providers are allowed', async () => {
    const taskId = 'story-beat-video-v2';
    const storyChallenge = 'story-beat-video-v2-75s';
    const models = [{ backend: 'ollama', modelId: 'example' }];
    const started = await startCodeAnimationTask({ taskId, models, providerPolicy: 'allow-paid' });
    expect(started).toMatchObject({
      assetMode: 'pure-code', allowsAssets: false, tools: [],
      task: {
        id: taskId, storyChallenge, assetMode: 'pure-code', tools: [], acceptsSeed: false,
        mode: 'fixed', durationSec: 75, defaultDurationSec: 75,
      },
    });
    expect(doubles.startRuns).toHaveBeenCalledWith({ models, routes: [], storyChallenge });
    for (const { name } of listCodeAnimationCreativeTools()) {
      await expect(dispatchCodeAnimationCreativeTool(name, {}, { assetMode: started.assetMode, providerPolicy: started.providerPolicy }))
        .rejects.toMatchObject({ code: 'ASSET_MODE_FORBIDDEN' });
    }
  });

  it('sends the selected music video length to every target in the same comparison', async () => {
    const models = [{ backend: 'ollama', modelId: 'example' }, { backend: 'ollama', modelId: 'other' }];
    const started = await startCodeAnimationTask({ taskId: 'story-beat-video-v2', models, durationSec: 63 });
    expect(started.task).toMatchObject({ durationSec: 63, defaultDurationSec: 75 });
    expect(doubles.startRuns).toHaveBeenCalledWith({ models, routes: [], storyChallenge: 'story-beat-video-v2-63s' });
  });

  it('refuses a paid route unless the run allows it, and passes a variation seed through', async () => {
    doubles.getProviderById.mockResolvedValue({ id: 'openrouter', type: 'api', endpoint: 'https://openrouter.ai/api/v1', enabled: true });
    await expect(startCodeAnimationTask({
      taskId: 'story-last-resort-variations-v4',
      routes: [{ providerId: 'openrouter' }],
    })).rejects.toMatchObject({ code: 'PROVIDER_POLICY' });
    expect(doubles.startRuns).not.toHaveBeenCalled();
    const started = await startCodeAnimationTask({
      taskId: 'story-last-resort-variations-v4',
      routes: [{ providerId: 'openrouter' }],
      seed: 'A quieter factory, same drone.',
      durationSec: 150,
      providerPolicy: 'allow-paid',
    });
    expect(started.providerPolicy).toBe('allow-paid');
    expect(doubles.startRuns).toHaveBeenCalledWith(expect.objectContaining({
      storyChallenge: 'story-last-resort-variations-v6-150s',
      pages: ['A quieter factory, same drone.'],
    }));
  });

  it('refuses a seed on the fixed benchmark and an unknown local runtime', async () => {
    await expect(startCodeAnimationTask({
      taskId: 'story-baseline-v5',
      models: [{ backend: 'ollama', modelId: 'example' }],
      seed: 'no',
    })).rejects.toMatchObject({ code: 'TASK_SEED_FORBIDDEN' });
    await expect(startCodeAnimationTask({
      taskId: 'story-baseline-v5',
      models: [{ backend: 'not-a-runtime', modelId: 'example' }],
    })).rejects.toThrow();
  });
});
