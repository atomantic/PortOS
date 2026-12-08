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
  it('offers The Last Resort fixed brief and variations as music-tool tasks', () => {
    const fixed = codeAnimationTask(HTML_STORY_BASELINE);
    const variations = codeAnimationTask(HTML_STORY_LAST_RESORT_VARIATIONS);
    expect(presentCodeAnimationTask(fixed)).toMatchObject({
      id: 'story-baseline-v3',
      assetMode: 'music',
      allowsAssets: false,
      tools: ['music_create', 'music_analyze', 'music_import_suno'],
      acceptsSeed: false,
    });
    expect(presentCodeAnimationTask(variations)).toMatchObject({
      id: 'story-last-resort-variations-v2',
      assetMode: 'music',
      acceptsSeed: true,
      allowsAssets: false,
    });
    const requests = htmlStoryRequests(HTML_STORY_BASELINE);
    expect(requests.plan).toBeNull();
    expect(requests.render).toContain('The Last Resort');
    expect(requests.render).toContain('7,200,000 sample frames');
    expect(requests.render).toContain('__MUSIC_CHOICE__');
    expect(requests.render).toContain('walzer');
    expect(htmlStoryRequests(HTML_STORY_LAST_RESORT_VARIATIONS, variations && 'seed').plan).toContain('director');
  });

  it('keeps a fixed benchmark from storing a seed and requires a model to start', () => {
    expect(normalizeCodeAnimationBenchmarkParams({ taskId: 'story-baseline-v3' })).toEqual({ taskId: 'story-baseline-v3' });
    expect(normalizeCodeAnimationBenchmarkParams({ taskId: 'story-baseline-v3', seed: 'rewrite it' })).toBeNull();
    expect(normalizeCodeAnimationBenchmarkParams({ taskId: 'story-baseline-v2' })).toBeNull();
    expect(normalizeCodeAnimationBenchmarkParams({ taskId: 'nope' })).toBeNull();
    expect(CODE_ANIMATION_BENCHMARK_TASK_IDS).toEqual([HTML_STORY_BASELINE, HTML_STORY_LAST_RESORT_VARIATIONS]);
    expect(codeAnimationBenchmarkParamsSchema.safeParse({ taskId: 'story-last-resort-variations-v2', seed: 'A quieter factory.' }).success).toBe(true);
    expect(codeAnimationBenchmarkParamsSchema.safeParse({ taskId: 'story-last-resort-variations', seed: 'A quieter factory.' }).success).toBe(false);
    const started = codeAnimationTaskStartSchema.safeParse({
      taskId: 'story-baseline-v3',
      routes: [{ providerId: 'codex', model: 'gpt-5.6-terra' }],
    });
    expect(started.success).toBe(true);
    expect(codeAnimationTaskStartSchema.safeParse({ taskId: 'story-baseline-v3' }).success).toBe(false);
    expect(codeAnimationTaskStartSchema.safeParse({
      taskId: 'story-baseline-v3',
      routes: [{ providerId: 'codex' }],
      seed: 'no',
    }).success).toBe(false);
  });
});
