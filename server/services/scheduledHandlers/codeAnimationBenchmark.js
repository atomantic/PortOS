/**
 * Scheduled handler `code-animation-benchmark` — queue The Last Resort benchmark with no one retyping the brief.
 *
 * PROGRAMMATIC: no agent is spawned. The task's provider and model on the schedule card
 * are one route. `taskMetadata.codeAnimationBenchmark` can name the fixed brief or the
 * variations seed, extra models, and a per-run provider policy. Count stays at zero until
 * a model is selected, so a fresh install spends nothing.
 */

import { normalizeCodeAnimationBenchmarkParams } from '../../lib/codeAnimation/benchmarkParams.js';
import { ServerError } from '../../lib/errorHandler.js';

const targetsOf = (spec, job) => {
  const models = spec.models || [];
  const routes = [...(spec.routes || [])];
  if (job?.providerId) {
    const model = job.model || undefined;
    const effort = job.effort || undefined;
    const already = routes.some((route) => route.providerId === job.providerId && (route.model || undefined) === model);
    if (!already) routes.push({ providerId: job.providerId, ...(model ? { model } : {}), ...(effort ? { effort } : {}) });
  }
  return { models, routes };
};

export async function countPending({ params, job } = {}) {
  const spec = normalizeCodeAnimationBenchmarkParams(params?.codeAnimationBenchmark);
  if (!spec) return { count: 0, detail: 'Code animation benchmark settings are not valid' };
  const { models, routes } = targetsOf(spec, job);
  if (!models.length && !routes.length) {
    return { count: 0, detail: 'Choose a provider and model on the Code Animation benchmark task' };
  }
  return { count: 1, detail: `Ready: ${spec.taskId}` };
}

export async function run({ params, job } = {}) {
  const spec = normalizeCodeAnimationBenchmarkParams(params?.codeAnimationBenchmark);
  if (!spec) return { dispatched: false, reason: 'code animation benchmark settings are not valid' };
  const { models, routes } = targetsOf(spec, job);
  if (!models.length && !routes.length) {
    return { dispatched: false, reason: 'choose a provider and model on the Code Animation benchmark task' };
  }
  try {
    const { startCodeAnimationTask } = await import('../codeAnimation/tasks.js');
    const started = await startCodeAnimationTask({
      taskId: spec.taskId,
      ...(spec.durationSec ? { durationSec: spec.durationSec } : {}),
      models,
      routes,
      ...(spec.seed ? { seed: spec.seed } : {}),
      ...(spec.providerPolicy ? { providerPolicy: spec.providerPolicy } : {}),
    });
    return {
      dispatched: true,
      summary: `Queued ${started.runs.length} ${started.task.label} run${started.runs.length === 1 ? '' : 's'} (${started.providerPolicy})`,
    };
  } catch (error) {
    const reason = error instanceof ServerError ? error.message : `benchmark failed: ${error.message}`;
    return { dispatched: false, reason };
  }
}
