import { describe, expect, it } from 'vitest';
import { HTML_STORY_BASELINE, HTML_STORY_LAST_RESORT_DURATIONS, HTML_STORY_LAST_RESORT_VARIATIONS, htmlStoryRequests } from '../htmlStoryBench.js';
import { CODE_ANIMATION_BENCHMARK_DURATIONS } from './benchmarkCatalog.js';
import {
  CODE_ANIMATION_BENCHMARK_TASK_IDS,
  codeAnimationBenchmarkParamsSchema,
  codeAnimationTaskStartSchema,
  normalizeCodeAnimationBenchmarkParams,
} from './benchmarkParams.js';
import { codeAnimationTask, presentCodeAnimationTask } from './tasks.js';

describe('code animation tasks', () => {
  it('offers The Last Resort fixed brief and variations as music-tool tasks', () => {
    const fixed = codeAnimationTask('story-baseline-v5');
    const variations = codeAnimationTask('story-last-resort-variations-v4');
    expect(CODE_ANIMATION_BENCHMARK_DURATIONS).toEqual(HTML_STORY_LAST_RESORT_DURATIONS);
    expect(presentCodeAnimationTask(fixed)).toMatchObject({ storyChallenge: HTML_STORY_BASELINE, durationSec: 30, durations: [30, 60, 90, 150] });
    expect(presentCodeAnimationTask(variations, 60)).toMatchObject({ storyChallenge: 'story-last-resort-variations-v6-60s', durationSec: 60 });
    expect(presentCodeAnimationTask(variations)).toMatchObject({ storyChallenge: HTML_STORY_LAST_RESORT_VARIATIONS });
    expect(presentCodeAnimationTask(fixed)).toMatchObject({
      id: 'story-baseline-v5',
      assetMode: 'music',
      allowsAssets: false,
      tools: ['music_create', 'music_analyze', 'music_import_suno'],
      acceptsSeed: false,
    });
    expect(presentCodeAnimationTask(variations)).toMatchObject({
      id: 'story-last-resort-variations-v4',
      assetMode: 'music',
      acceptsSeed: true,
      allowsAssets: false,
    });
    const requests = htmlStoryRequests(HTML_STORY_BASELINE);
    expect(requests.plan).toBeNull();
    expect(requests.render).toContain('The Last Resort');
    expect(requests.render).toContain('1,440,000 sample frames');
    expect(requests.render).toContain('__MUSIC_CHOICE__');
    expect(requests.render).not.toMatch(/walzer/i);
    expect(htmlStoryRequests(HTML_STORY_LAST_RESORT_VARIATIONS, variations && 'seed').plan).toContain('director');
  });

  it('offers the music video at every whole second from 45 through 90 and rejects seeds and other lengths', () => {
    const taskId = 'story-beat-video-v2';
    const routes = [{ providerId: 'example' }];
    expect(normalizeCodeAnimationBenchmarkParams({ taskId })).toEqual({ taskId });
    const task = codeAnimationTask(taskId);
    expect(presentCodeAnimationTask(task).durations).toEqual(Array.from({ length: 46 }, (_, i) => 45 + i));
    for (let durationSec = 45; durationSec <= 90; durationSec++) {
      const request = { taskId, routes, durationSec };
      expect(codeAnimationTaskStartSchema.parse(request)).toEqual(request);
      expect(normalizeCodeAnimationBenchmarkParams(request)).toEqual(request);
      expect(presentCodeAnimationTask(task, durationSec)).toMatchObject({ durationSec, storyChallenge: `${taskId}-${durationSec}s` });
    }
    for (const invalid of [{ seed: 'Pick this genre' }, ...[30, 44, 64.5, 91, 150].map(durationSec => ({ durationSec }))]) {
      expect(normalizeCodeAnimationBenchmarkParams({ taskId, ...invalid })).toBeNull();
      expect(codeAnimationTaskStartSchema.safeParse({ taskId, routes, ...invalid }).success).toBe(false);
    }
  });

  it('moves saved 150 s music video schedules to the 75 s default without losing their targets', () => {
    const routes = [{ providerId: 'example' }];
    for (const length of [{}, { durationSec: 150 }, { durationSec: '150' }]) {
      expect(normalizeCodeAnimationBenchmarkParams({ taskId: 'story-beat-video-v1', ...length, routes }))
        .toEqual({ taskId: 'story-beat-video-v2', durationSec: 75, routes });
    }
  });

  it('keeps a fixed benchmark from storing a seed and requires a model to start', () => {
    expect(normalizeCodeAnimationBenchmarkParams({ taskId: 'story-baseline-v5' })).toEqual({ taskId: 'story-baseline-v5' });
    expect(normalizeCodeAnimationBenchmarkParams({ taskId: 'story-baseline-v5', seed: 'rewrite it' })).toBeNull();
    expect(normalizeCodeAnimationBenchmarkParams({ taskId: 'story-baseline-v3' })).toEqual({ taskId: 'story-baseline-v5', durationSec: 150 });
    expect(normalizeCodeAnimationBenchmarkParams({ taskId: 'story-baseline-v4' })).toEqual({ taskId: 'story-baseline-v5' });
    expect(normalizeCodeAnimationBenchmarkParams({ taskId: 'story-last-resort-variations-v3', durationSec: 60, seed: 'Dawn.' }))
      .toEqual({ taskId: 'story-last-resort-variations-v4', durationSec: 60, seed: 'Dawn.' });
    expect(normalizeCodeAnimationBenchmarkParams({ durationSec: 90 })).toEqual({ taskId: 'story-baseline-v5', durationSec: 90 });
    expect(normalizeCodeAnimationBenchmarkParams({ durationSec: 45 })).toBeNull();
    expect(normalizeCodeAnimationBenchmarkParams({ taskId: 'story-last-resort-variations-v2', seed: 'A quieter factory.' }))
      .toEqual({ taskId: 'story-last-resort-variations-v4', durationSec: 150, seed: 'A quieter factory.' });
    expect(normalizeCodeAnimationBenchmarkParams({ taskId: 'story-baseline-v2' })).toBeNull();
    expect(normalizeCodeAnimationBenchmarkParams({ taskId: 'nope' })).toBeNull();
    expect(CODE_ANIMATION_BENCHMARK_TASK_IDS).toEqual(['story-baseline-v5', 'story-last-resort-variations-v4', 'story-beat-video-v2']);
    expect(codeAnimationBenchmarkParamsSchema.safeParse({ taskId: 'story-last-resort-variations-v4', seed: 'A quieter factory.' }).success).toBe(true);
    expect(codeAnimationBenchmarkParamsSchema.safeParse({ taskId: 'story-last-resort-variations', seed: 'A quieter factory.' }).success).toBe(false);
    const started = codeAnimationTaskStartSchema.safeParse({
      taskId: 'story-baseline-v5',
      routes: [{ providerId: 'codex', model: 'gpt-5.6-terra' }],
    });
    expect(started.success).toBe(true);
    expect(codeAnimationTaskStartSchema.safeParse({ taskId: 'story-baseline-v5' }).success).toBe(false);
    expect(codeAnimationTaskStartSchema.safeParse({
      taskId: 'story-baseline-v5',
      routes: [{ providerId: 'codex' }],
      seed: 'no',
    }).success).toBe(false);
  });
});
