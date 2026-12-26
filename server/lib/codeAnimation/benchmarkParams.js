/**
 * Schedule and request bounds for a Code Animation benchmark task, with no story text or provider catalog.
 *
 * The story briefs and provider classification stay on the modules that actually run a task.
 */

import { z } from '../schema/index.js';
import {
  CODE_ANIMATION_BEAT_VIDEO,
  CODE_ANIMATION_BENCHMARK_DURATIONS,
  CODE_ANIMATION_FIXED_BENCHMARK_ID,
  CODE_ANIMATION_VARIATIONS_ID,
} from './benchmarkCatalog.js';

export const CODE_ANIMATION_BENCHMARK_TASK_IDS = Object.freeze([
  CODE_ANIMATION_FIXED_BENCHMARK_ID,
  CODE_ANIMATION_VARIATIONS_ID,
  CODE_ANIMATION_BEAT_VIDEO.id,
]);

// Schedules saved with an older task id keep running on the current story: the 150 s v3 ids at 150 s,
// the v4 ids at their saved length.
const SUPERSEDED_TASK_IDS = Object.freeze({
  'story-baseline-v3': { taskId: CODE_ANIMATION_FIXED_BENCHMARK_ID, durationSec: 150 },
  'story-last-resort-variations-v2': { taskId: CODE_ANIMATION_VARIATIONS_ID, durationSec: 150 },
  'story-baseline-v4': { taskId: CODE_ANIMATION_FIXED_BENCHMARK_ID },
  'story-last-resort-variations-v3': { taskId: CODE_ANIMATION_VARIATIONS_ID },
});
const upgradeSupersededTask = (raw) => {
  // The original music video ran only at 150 seconds, whether or not a schedule stored that length.
  if (raw?.taskId === 'story-beat-video-v1') {
    const durationSec = raw.durationSec == null || Number(raw.durationSec) === 150 ? CODE_ANIMATION_BEAT_VIDEO.defaultDurationSec : raw.durationSec;
    return { ...raw, taskId: CODE_ANIMATION_BEAT_VIDEO.id, durationSec };
  }
  const current = raw && typeof raw === 'object' ? SUPERSEDED_TASK_IDS[raw.taskId] : undefined;
  if (!current) return raw;
  const durationSec = raw.durationSec ?? current.durationSec;
  return { ...raw, taskId: current.taskId, ...(durationSec != null ? { durationSec } : {}) };
};

export const CREATIVE_PROVIDER_LOCAL_FREE = 'local-free';
export const CREATIVE_PROVIDER_PAID = 'paid';
export const CREATIVE_PROVIDER_POLICIES = Object.freeze([CREATIVE_PROVIDER_LOCAL_FREE, 'allow-paid']);
export const CREATIVE_PROVIDER_POLICY_DEFAULT = CREATIVE_PROVIDER_LOCAL_FREE;

const ACCEPTS_SEED = new Set([CODE_ANIMATION_VARIATIONS_ID]);
// A custom benchmark task the person saved. Mirrors HTML_STORY_CUSTOM_ID_RE (tests keep them equal). Whether it exists,
// its length and whether it takes a seed are checked against the saved task when it starts.
export const CODE_ANIMATION_CUSTOM_TASK_ID_RE = /^custom-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const isCustomTask = (taskId) => CODE_ANIMATION_CUSTOM_TASK_ID_RE.test(String(taskId));
const emptyToUndefined = (value) => (value == null || value === '' ? undefined : value);

const benchmarkModelSchema = z.object({
  backend: z.string().trim().min(1).max(64),
  modelId: z.string().trim().min(1).max(256),
}).strict();

const benchmarkRouteSchema = z.object({
  providerId: z.string().trim().min(1).max(200),
  model: z.preprocess(emptyToUndefined, z.string().trim().min(1).max(200).optional()),
  effort: z.preprocess(emptyToUndefined, z.string().trim().min(1).max(40).optional()),
}).strict();

/** What a schedule may store. A fixed benchmark cannot carry a seed. */
export const codeAnimationBenchmarkParamsSchema = z.preprocess(upgradeSupersededTask, z.object({
  taskId: z.string().refine((id) => CODE_ANIMATION_BENCHMARK_TASK_IDS.includes(id) || isCustomTask(id), 'not a benchmark task id')
    .default(CODE_ANIMATION_FIXED_BENCHMARK_ID),
  durationSec: z.coerce.number().int().optional(),
  providerPolicy: z.enum(CREATIVE_PROVIDER_POLICIES).optional(),
  seed: z.string().trim().min(1).max(2000).optional(),
  models: z.array(benchmarkModelSchema).max(8).optional(),
  routes: z.array(benchmarkRouteSchema).max(8).optional(),
}).strict().superRefine((body, ctx) => {
  const video = body.taskId === CODE_ANIMATION_BEAT_VIDEO.id;
  const durations = video ? CODE_ANIMATION_BEAT_VIDEO.durations : CODE_ANIMATION_BENCHMARK_DURATIONS;
  if (!isCustomTask(body.taskId) && body.durationSec != null && !durations.includes(body.durationSec)) {
    const message = video ? 'Choose a whole number of seconds from 45 through 90' : 'choose 30, 60, 90 or 150 seconds';
    ctx.addIssue({ code: 'custom', message, path: ['durationSec'] });
  }
  if (body.seed && !ACCEPTS_SEED.has(body.taskId) && !isCustomTask(body.taskId)) {
    ctx.addIssue({ code: 'custom', message: 'The fixed benchmark does not take a seed', path: ['seed'] });
  }
}));

/** A start request: the schedule bag plus at least one model or provider route. */
export const codeAnimationTaskStartSchema = codeAnimationBenchmarkParamsSchema.refine(
  (body) => (body.models?.length || 0) + (body.routes?.length || 0) >= 1,
  { message: 'pick at least one model', path: ['models'] },
);

/**
 * A schedule's `codeAnimationBenchmark` bag, or null when it cannot be stored.
 * Omitted fields keep the shipped fixed-benchmark default.
 */
export function normalizeCodeAnimationBenchmarkParams(raw) {
  if (raw == null) return codeAnimationBenchmarkParamsSchema.parse({});
  const parsed = codeAnimationBenchmarkParamsSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}
