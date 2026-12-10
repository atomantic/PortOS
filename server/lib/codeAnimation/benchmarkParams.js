/**
 * Schedule and request bounds for a Code Animation benchmark task, with no story text or provider catalog.
 *
 * Cos task metadata and the schedule card import this leaf. The story briefs and provider
 * classification stay on the modules that actually run a task.
 */

import { z } from '../schema/index.js';

export const CODE_ANIMATION_BENCHMARK_TASK_IDS = Object.freeze([
  'story-baseline-v4',
  'story-last-resort-variations-v3',
]);
export const CODE_ANIMATION_FIXED_BENCHMARK_ID = 'story-baseline-v4';
export const CODE_ANIMATION_VARIATIONS_ID = 'story-last-resort-variations-v3';
// Film lengths each task is written for. Mirrors HTML_STORY_LAST_RESORT_DURATIONS (tests keep them equal).
export const CODE_ANIMATION_BENCHMARK_DURATIONS = Object.freeze([30, 60, 90, 150]);
export const CODE_ANIMATION_BENCHMARK_DEFAULT_DURATION = 30;

// Schedules saved with the 150 s v3 task ids keep running, at 150 s, on the current story.
const SUPERSEDED_TASK_IDS = Object.freeze({
  'story-baseline-v3': CODE_ANIMATION_FIXED_BENCHMARK_ID,
  'story-last-resort-variations-v2': CODE_ANIMATION_VARIATIONS_ID,
});
const upgradeSupersededTask = (raw) => {
  const current = raw && typeof raw === 'object' ? SUPERSEDED_TASK_IDS[raw.taskId] : undefined;
  return current ? { ...raw, taskId: current, durationSec: raw.durationSec ?? 150 } : raw;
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
  if (!isCustomTask(body.taskId) && body.durationSec != null && !CODE_ANIMATION_BENCHMARK_DURATIONS.includes(body.durationSec)) {
    ctx.addIssue({ code: 'custom', message: 'choose 30, 60, 90 or 150 seconds', path: ['durationSec'] });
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
