import { describe, expect, it } from 'vitest';
import { HTML_STORY_BASELINE, HTML_STORY_LAST_RESORT_VARIATIONS, htmlStoryRequests } from '../htmlStoryBench.js';
import {
  CODE_ANIMATION_BENCHMARK_TASK_IDS,
  codeAnimationBenchmarkParamsSchema,
  codeAnimationTaskStartSchema,
  normalizeCodeAnimationBenchmarkParams,
} from './benchmarkParams.js';
import { codeAnimationTask, presentCodeAnimationTask } from './tasks.js';

describe('code animation tasks', () => {
  it('offers The Last Resort fixed brief and variations as pure-code tasks', () => {
    const fixed = codeAnimationTask(HTML_STORY_BASELINE);
    const variations = codeAnimationTask(HTML_STORY_LAST_RESORT_VARIATIONS);
    expect(presentCodeAnimationTask(fixed)).toMatchObject({
      id: 'story-baseline-v2',
      assetMode: 'pure-code',
      allowsAssets: false,
      acceptsSeed: false,
    });
    expect(presentCodeAnimationTask(variations)).toMatchObject({
      id: 'story-last-resort-variations',
      acceptsSeed: true,
      allowsAssets: false,
    });
    const requests = htmlStoryRequests(HTML_STORY_BASELINE);
    expect(requests.plan).toBeNull();
    expect(requests.render).toContain('The Last Resort');
    expect(requests.render).toContain('No libraries, imports, network requests, remote assets');
    expect(htmlStoryRequests(HTML_STORY_LAST_RESORT_VARIATIONS, variations && 'seed').plan).toContain('director');
  });

  it('keeps a fixed benchmark from storing a seed and requires a model to start', () => {
    expect(normalizeCodeAnimationBenchmarkParams({ taskId: 'story-baseline-v2' })).toEqual({ taskId: 'story-baseline-v2' });
    expect(normalizeCodeAnimationBenchmarkParams({ taskId: 'story-baseline-v2', seed: 'rewrite it' })).toBeNull();
    expect(normalizeCodeAnimationBenchmarkParams({ taskId: 'nope' })).toBeNull();
    expect(CODE_ANIMATION_BENCHMARK_TASK_IDS).toEqual([HTML_STORY_BASELINE, HTML_STORY_LAST_RESORT_VARIATIONS]);
    expect(codeAnimationBenchmarkParamsSchema.safeParse({ taskId: 'story-last-resort-variations', seed: 'A quieter factory.' }).success).toBe(true);
    const started = codeAnimationTaskStartSchema.safeParse({
      taskId: 'story-baseline-v2',
      routes: [{ providerId: 'codex', model: 'gpt-5.6-terra' }],
    });
    expect(started.success).toBe(true);
    expect(codeAnimationTaskStartSchema.safeParse({ taskId: 'story-baseline-v2' }).success).toBe(false);
    expect(codeAnimationTaskStartSchema.safeParse({
      taskId: 'story-baseline-v2',
      routes: [{ providerId: 'codex' }],
      seed: 'no',
    }).success).toBe(false);
  });
});
