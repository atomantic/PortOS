import { beforeEach, describe, expect, it, vi } from 'vitest';

const startCodeAnimationTask = vi.hoisted(() => vi.fn());

vi.mock('../codeAnimation/tasks.js', () => ({ startCodeAnimationTask }));

import { countPending, run } from './codeAnimationBenchmark.js';

beforeEach(() => {
  startCodeAnimationTask.mockReset();
  startCodeAnimationTask.mockResolvedValue({
    runs: [{ id: 'run-1' }],
    task: { label: 'The Last Resort: fixed benchmark' },
    providerPolicy: 'local-free',
  });
});

describe('code-animation-benchmark scheduled handler', () => {
  it('waits until a model is chosen, then queues the fixed benchmark', async () => {
    expect(await countPending({ params: { codeAnimationBenchmark: { taskId: 'story-baseline-v3' } } })).toMatchObject({ count: 0 });
    const pending = await countPending({
      params: { codeAnimationBenchmark: { taskId: 'story-baseline-v3' } },
      job: { providerId: 'codex', model: 'gpt-5.6-terra' },
    });
    expect(pending.count).toBe(1);
    const outcome = await run({
      params: { codeAnimationBenchmark: { taskId: 'story-baseline-v3' } },
      job: { providerId: 'codex', model: 'gpt-5.6-terra' },
    });
    expect(outcome.dispatched).toBe(true);
    expect(startCodeAnimationTask).toHaveBeenCalledWith({
      taskId: 'story-baseline-v3',
      models: [],
      routes: [{ providerId: 'codex', model: 'gpt-5.6-terra' }],
    });
  });

  it('passes a variations seed and a per-run policy', async () => {
    const outcome = await run({
      params: {
        codeAnimationBenchmark: {
          taskId: 'story-last-resort-variations-v2',
          seed: 'Colder light.',
          providerPolicy: 'allow-paid',
        },
      },
      job: { providerId: 'openrouter' },
    });
    expect(outcome.dispatched).toBe(true);
    expect(startCodeAnimationTask).toHaveBeenCalledWith(expect.objectContaining({
      taskId: 'story-last-resort-variations-v2',
      seed: 'Colder light.',
      providerPolicy: 'allow-paid',
      routes: [{ providerId: 'openrouter' }],
    }));
  });
});
