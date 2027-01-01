// `votableModels(results)` — the distinct models of a comparison that answered, as a vote records them.

import { localLlmTargetKey } from './localLlmTargetKey';

// Failed and cancelled runs carry `error`; they can neither win nor count as a comparison.
export function votableModels(results) {
  const byKey = new Map(results.filter((r) => !r.error).map((r) => [
    localLlmTargetKey(r),
    { backend: r.backend, modelId: r.modelId, ...(r.runId ? { runId: r.runId } : {}) },
  ]));
  return [...byKey.values()];
}
