/** Pure POST benchmark protocol definitions and compatibility predicates. */

export const BENCHMARK_CADENCE_DAYS = 14;

// The first fixed benchmark battery is intentionally small and deterministic:
// one seeded arithmetic drill plus one seeded executive-control drill. It is a
// protocol, not a projection of the user's adaptive configuration, so later
// forms can be added without changing the meaning of an existing result.
export const POST_BENCHMARK_PROTOCOL = Object.freeze({
  protocolId: 'post-foundation-battery',
  protocolVersion: 1,
  // v2: benchmark scoring now ignores the user's live config.scoring.weights
  // and mentalMath.drillTypes[type].timeLimitSec, using the protocol's fixed
  // weighting (uniform) and the registered form's timeLimitSec instead — a
  // scoring-contract change, so the version bumps (issue #4442 codex
  // review). A v1-scored session (weighted by whatever config was active at
  // submit time) is no longer "compatible" with a v2 one — benchmarkCompatibility()
  // correctly buckets it as legacy/excluded rather than blending two
  // different scoring formulas into one trend.
  scorerVersion: 'post-deterministic-v2',
  forms: Object.freeze([
    Object.freeze({
      formId: 'a',
      tasks: Object.freeze([
        Object.freeze({ type: 'doubling-chain', domain: 'mental-math', config: Object.freeze({ startValue: 5, steps: 8 }), timeLimitSec: 60 }),
        Object.freeze({ type: 'task-switching', domain: 'cognitive', config: Object.freeze({ seed: 'post-foundation-a', count: 12, ruleCount: 2, switchRatePct: 50, cueStimulusIntervalMs: 700, incongruentPct: 50, responseDeadlineMs: 2200 }) }),
      ]),
    }),
    Object.freeze({
      formId: 'b',
      tasks: Object.freeze([
        Object.freeze({ type: 'doubling-chain', domain: 'mental-math', config: Object.freeze({ startValue: 7, steps: 8 }), timeLimitSec: 60 }),
        Object.freeze({ type: 'task-switching', domain: 'cognitive', config: Object.freeze({ seed: 'post-foundation-b', count: 12, ruleCount: 2, switchRatePct: 50, cueStimulusIntervalMs: 700, incongruentPct: 50, responseDeadlineMs: 2200 }) }),
      ]),
    }),
  ]),
});

export function getPostBenchmarkForm(formId) {
  return POST_BENCHMARK_PROTOCOL.forms.find((form) => form.formId === formId) || null;
}

// A benchmark session is "compatible" only when its stored protocol/version/
// scorer triple exactly matches the CURRENTLY registered protocol — never
// fabricated, never inferred by shape. `null` marks a plain (non-benchmark)
// session so trend code can tell "not a benchmark run" apart from "a
// benchmark run under a retired protocol/scorer version" (issue #4442);
// both are excluded from the compatible series, but for different reasons.
export function benchmarkCompatibility(session) {
  const benchmark = session?.benchmark;
  if (!benchmark) return null;
  if (session?.status === 'lapsed') return 'lapsed';
  return benchmark.protocolId === POST_BENCHMARK_PROTOCOL.protocolId
    && benchmark.protocolVersion === POST_BENCHMARK_PROTOCOL.protocolVersion
    && benchmark.scorerVersion === POST_BENCHMARK_PROTOCOL.scorerVersion
    ? 'compatible'
    : 'legacy';
}

export function isBenchmarkSession(session) {
  return benchmarkCompatibility(session) !== null;
}
