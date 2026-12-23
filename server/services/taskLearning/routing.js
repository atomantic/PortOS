/**
 * Task Learning — heuristic routing & scheduling decisions
 *
 * The "read" side of the learning data that drives runtime decisions:
 * priority multipliers, advisory model-tier suggestions (reported in the CoS
 * Learning view, never applied at dispatch — #8149), routing-accuracy matrices,
 * the advisory low-success list, and per-task-type confidence tiers. None of
 * these mutate the store.
 */

import { loadLearningData, isSandboxedTaskType, computeEffectiveSuccessRate, isSkipCandidate, DEFAULT_WINDOW_MAX_AGE_MS, ENVIRONMENTAL_ERROR_CATEGORIES } from './store.js';

/**
 * A recorded tier name → the tier a user can actually pin today, or null.
 * Learning data from before #8149 carries the retired thinking-level names;
 * pinning one (`high`) would be read as a literal model id, so advice maps them
 * onto the tier they resolved to (`off` → the provider default, `high`/`xhigh`
 * → heavy). `user-specified` and the local-only levels (`minimal`/`low`) name no
 * pinnable tier, so they never appear as advice — their history stays in the matrix.
 */
const ADVISORY_TIERS = Object.freeze({
  light: 'light', medium: 'medium', heavy: 'heavy', ultra: 'ultra', default: 'default',
  off: 'default', high: 'heavy', xhigh: 'heavy',
});
const advisoryTier = (tier) => (Object.hasOwn(ADVISORY_TIERS, tier) ? ADVISORY_TIERS[tier] : null);

/** Tiers advice may recommend, cheapest first. Ultra is an explicit capability request, never a learned upgrade. */
const SUGGESTABLE_TIERS = ['light', 'default', 'medium', 'heavy'];

/** Success rate (%) a tier needs to be suggested outright, and the rate below which it is avoided (a misroute). */
const HIGH_SUCCESS_THRESHOLD = 80;
const MISROUTE_THRESHOLD = 40;
/** The lower bar for naming an alternative when another tier is misrouted and none clears the high one. */
const ALTERNATIVE_SUCCESS_THRESHOLD = 60;
/** A tier needs this many attempts on a task type before any threshold applies. */
const MIN_TIER_ATTEMPTS = 3;

/** Local-only levels nothing can be pinned to; their rows are no evidence for advice either. */
const LOCAL_ONLY_TIERS = new Set(['minimal', 'low']);

const isMisroute = ({ successRate, total }) => total >= MIN_TIER_ATTEMPTS && successRate < MISROUTE_THRESHOLD;

/** Matrix cells summed under the pinnable tier they resolve to, so a retired name never contradicts its current one. */
function pinnableResults(tiers) {
  const sums = new Map();
  for (const { tier, succeeded, total } of tiers) {
    const name = advisoryTier(tier);
    if (!name) continue;
    const sum = sums.get(name) ?? { succeeded: 0, total: 0 };
    sums.set(name, { succeeded: sum.succeeded + succeeded, total: sum.total + total });
  }
  return [...sums]
    .map(([tier, { succeeded, total }]) => ({ tier, total, successRate: Math.round((succeeded / total) * 100) }))
    .filter(t => t.total >= MIN_TIER_ATTEMPTS);
}

/**
 * True when all-time misroute rates are stale (#2617): the task type's recent
 * window is healthy and none of `failingTiers` has a failure sample inside it.
 * The task-wide ring names no tier, so the failure samples supply that half.
 */
function hasRecovered(data, taskType, failingTiers) {
  const { source, successRate } = computeEffectiveSuccessRate(data.byTaskType?.[taskType]);
  if (source !== 'windowed' || successRate < ALTERNATIVE_SUCCESS_THRESHOLD) return false;
  const cutoff = Date.now() - DEFAULT_WINDOW_MAX_AGE_MS;
  return !Object.entries(data.failureSignatures || {}).some(([category, bucket]) =>
    // An outage says nothing about the tier (#2618).
    !ENVIRONMENTAL_ERROR_CATEGORIES.has(category) && (bucket?.recent || []).some(sample =>
      sample?.taskType === taskType
      && failingTiers.has(advisoryTier(sample.modelTier) ?? sample.modelTier)
      && Date.parse(sample.recordedAt) >= cutoff));
}

/**
 * The tier advice for one matrix row: the cheapest proven pinnable tier (or,
 * beside a misroute, the best passable one) plus the misrouted ones to avoid.
 * ADVISORY ONLY (#8149) — dispatch never reads it. Returns null when history
 * says neither.
 */
function tierAdvice(data, { taskType, tiers }) {
  const results = pinnableResults(tiers);
  const avoidTiers = results.filter(isMisroute).map(t => t.tier);
  const candidates = SUGGESTABLE_TIERS.map(name => results.find(t => t.tier === name)).filter(Boolean);
  let tier = candidates.find(t => t.successRate >= HIGH_SUCCESS_THRESHOLD)?.tier ?? null;
  let reason = `Lightest tier with at least ${HIGH_SUCCESS_THRESHOLD}% success over ${MIN_TIER_ATTEMPTS}+ runs`;
  // Every recorded row says how the task type is doing, including ones like
  // `user-specified` that name no tier to suggest or avoid.
  const evidence = tiers.filter(t => t.total >= MIN_TIER_ATTEMPTS && !LOCAL_ONLY_TIERS.has(t.tier));
  const anyProven = evidence.some(t => t.tier !== 'ultra' && t.successRate >= HIGH_SUCCESS_THRESHOLD);
  const failingTiers = new Set([...avoidTiers, ...evidence.filter(isMisroute).map(t => advisoryTier(t.tier) ?? t.tier)]);
  if (!tier && !anyProven && failingTiers.size > 0) {
    if (hasRecovered(data, taskType, failingTiers)) return null;
    // Stable sort: equal rates keep the cheapest-first order.
    tier = candidates
      .filter(t => t.successRate >= ALTERNATIVE_SUCCESS_THRESHOLD)
      .sort((a, b) => b.successRate - a.successRate)[0]?.tier ?? null;
    if (tier) reason = `Best tier with at least ${ALTERNATIVE_SUCCESS_THRESHOLD}% success over ${MIN_TIER_ATTEMPTS}+ runs`;
  }
  if (!tier && avoidTiers.length === 0) return null;
  if (!tier) reason = `Under ${MISROUTE_THRESHOLD}% success over ${MIN_TIER_ATTEMPTS}+ runs`;
  return { tier, avoidTiers, reason };
}

/**
 * Get routing accuracy metrics showing which model tiers succeed/fail for each task type
 * Returns a matrix suitable for display in the Learning tab UI
 */
export function summarizeRoutingAccuracy(data) {
  const routingData = data.routingAccuracy || {};

  const matrix = [];
  const tierSummary = {};

  for (const [taskType, tiers] of Object.entries(routingData)) {
    const taskEntry = { taskType, tiers: [] };

    for (const [tier, counts] of Object.entries(tiers)) {
      const total = counts.succeeded + counts.failed;
      if (total === 0) continue;

      const successRate = Math.round((counts.succeeded / total) * 100);
      taskEntry.tiers.push({
        tier,
        succeeded: counts.succeeded,
        failed: counts.failed,
        total,
        successRate,
        lastAttempt: counts.lastAttempt
      });

      // Aggregate tier summary
      if (!tierSummary[tier]) {
        tierSummary[tier] = { succeeded: 0, failed: 0, taskTypes: 0, misroutes: 0 };
      }
      tierSummary[tier].succeeded += counts.succeeded;
      tierSummary[tier].failed += counts.failed;
      tierSummary[tier].taskTypes++;
      if (isMisroute({ successRate, total })) {
        tierSummary[tier].misroutes++;
      }
    }

    // Sort tiers by success rate descending
    taskEntry.tiers.sort((a, b) => b.successRate - a.successRate);
    if (taskEntry.tiers.length > 0) {
      matrix.push(taskEntry);
    }
  }

  // Calculate tier-level success rates
  const tierOverview = Object.entries(tierSummary).map(([tier, s]) => {
    const total = s.succeeded + s.failed;
    return {
      tier,
      successRate: total > 0 ? Math.round((s.succeeded / total) * 100) : 0,
      total,
      taskTypes: s.taskTypes,
      misroutes: s.misroutes
    };
  }).sort((a, b) => b.successRate - a.successRate);

  // Identify misroutes: task+tier combos with <40% success and 3+ attempts
  const misroutes = [];
  for (const entry of matrix) {
    for (const tier of entry.tiers) {
      if (isMisroute(tier)) {
        misroutes.push({
          taskType: entry.taskType,
          tier: tier.tier,
          successRate: tier.successRate,
          failed: tier.failed,
          total: tier.total
        });
      }
    }
  }
  misroutes.sort((a, b) => a.successRate - b.successRate);

  // Advice, not routing: the tier each task type's history recommends, for the
  // user to pin on the task or schedule if they agree. The sandboxed
  // `external/untyped` bucket aggregates unrelated work (#2333), so gets none.
  for (const entry of matrix) {
    const suggestion = isSandboxedTaskType(entry.taskType) ? null : tierAdvice(data, entry);
    if (suggestion) entry.suggestion = suggestion;
  }

  return { matrix, tierOverview, misroutes, totalMisroutes: misroutes.length };
}

/**
 * Get a performance summary for logging during task evaluation
 * Provides insights about how different task types are performing
 */
export async function getPerformanceSummary(options) {
  return summarizePerformance(await loadLearningData(), options);
}

export function summarizePerformance(data, { sinceByTaskType = {}, since = null } = {}) {
  const summary = {
    totalCompleted: data.totals.completed,
    overallSuccessRate: data.totals.completed > 0
      ? Math.round((data.totals.succeeded / data.totals.completed) * 100)
      : 0,
    avgDurationMin: Math.round(data.totals.avgDurationMs / 60000),
    topPerformers: [],
    needsAttention: [],
    skipped: []
  };

  // Analyze each task type on the EFFECTIVE rate (issue #2617) so this
  // summary — logged during evaluation and served to the Learning UI — agrees
  // with the actual cooldown/skip decisions instead of resurrecting the
  // "punished forever" lifetime view they just stopped using.
  for (const [taskType, metrics] of Object.entries(data.byTaskType)) {
    if (metrics.completed < 3) continue;

    // Alert acknowledgements reset only the evidence window, never learning
    // history or scheduler decisions. Undated samples cannot prove a new issue.
    const cutoff = Math.max(Date.parse(since) || 0, Date.parse(sinceByTaskType[taskType]) || 0);
    const alertMetrics = cutoff ? { ...metrics, recentOutcomes: (metrics.recentOutcomes || [])
      .filter(outcome => Date.parse(outcome.t) > cutoff) } : metrics;
    const { successRate, source: rateSource, windowedCompleted } = computeEffectiveSuccessRate(alertMetrics);
    if (cutoff && rateSource !== 'windowed') continue;
    const entry = {
      taskType,
      successRate,
      // Evidence pairing (issue #2617): a windowed rate must travel with its
      // own sample count — "0% success across 200 tasks" (lifetime completed
      // next to a 6-sample windowed rate) materially overstates the evidence.
      rateSource,
      windowedCompleted,
      completed: metrics.completed,
      lastCompleted: metrics.lastCompleted || null,
      avgDurationMin: Math.round(metrics.avgDurationMs / 60000)
    };

    if (successRate >= 80) {
      summary.topPerformers.push(entry);
    } else if (successRate !== null && successRate < 50 && metrics.completed >= 5) {
      summary.needsAttention.push(entry);
      // Also mark as skipped if very low (same predicate as findLowSuccessTaskTypes)
      if (isSkipCandidate(alertMetrics)) {
        summary.skipped.push(entry);
      }
    }
  }

  // Sort by success rate
  summary.topPerformers.sort((a, b) => b.successRate - a.successRate);
  summary.needsAttention.sort((a, b) => a.successRate - b.successRate);

  return summary;
}

/**
 * Find low-success task types for the Learning dashboard advisory.
 */
export function findLowSuccessTaskTypes(data) {
  const skipped = [];

  for (const [taskType, metrics] of Object.entries(data.byTaskType)) {
    // Sandboxed fallback is never globally skipped (issue #2333).
    if (isSandboxedTaskType(taskType)) continue;
    // Skip if: completed >= 5 AND effective success rate < 30%
    if (isSkipCandidate(metrics)) {
      const { successRate, source: rateSource, windowedCompleted } = computeEffectiveSuccessRate(metrics);
      skipped.push({
        taskType,
        successRate,
        // Evidence pairing (issue #2617): a windowed rate ships with its own
        // sample count so consumers never render it beside the lifetime total.
        rateSource,
        windowedCompleted,
        completed: metrics.completed,
        lastCompleted: metrics.lastCompleted
      });
    }
  }

  return skipped;
}

/**
 * Pure classifier — returns { tier, autoApprove, successRate, rateSource } for
 * a given metrics object. Shared by getTaskTypeConfidence() and
 * summarizeConfidenceLevels() so the auto-approve gate and the Learning tab display
 * always agree. Classifies on the EFFECTIVE success rate (issue #2617):
 * windowed when the outcome ring has enough samples, else lifetime — so a type
 * with a poor lifetime rate but a healthy recent window regains auto-approval.
 * The returned `successRate` is the rate the tier was classified on.
 */
function classifyConfidenceTier(metrics, { highThreshold = 80, lowThreshold = 50, minSamples = 5 } = {}) {
  const completed = metrics?.completed ?? 0;
  const effective = computeEffectiveSuccessRate(metrics);
  // Compare on a 0-defaulted value, but RETURN the raw nullable rate — the
  // null sentinel ("no rate recorded") must survive to callers (repo
  // absent-vs-empty rule), not collapse into a fabricated 0%.
  const rate = effective.successRate ?? 0;
  const result = { successRate: effective.successRate, rateSource: effective.source, windowedCompleted: effective.windowedCompleted };

  if (completed < minSamples) return { tier: 'new', autoApprove: true, ...result };
  if (rate >= highThreshold) return { tier: 'high', autoApprove: true, ...result };
  if (rate >= lowThreshold) return { tier: 'medium', autoApprove: true, ...result };
  return { tier: 'low', autoApprove: false, ...result };
}

/**
 * Calculate confidence tier for a specific task type based on learning data.
 *
 * @param {string} taskType - The task type to evaluate
 * @param {Object} [thresholds] - Override default thresholds
 * @returns {Promise<Object>} Confidence assessment
 */
export async function getTaskTypeConfidence(taskType, thresholds = {}) {
  const data = await loadLearningData();
  const metrics = data.byTaskType[taskType];
  const { tier, autoApprove, successRate, rateSource, windowedCompleted } = classifyConfidenceTier(metrics, thresholds);

  // Reasons quote the EFFECTIVE rate the tier was classified on (issue #2617),
  // annotated when it came from the recency window — and paired with the
  // WINDOW's sample count, not the lifetime one, so "100% recent success
  // across 15 recent runs" never overstates its evidence as 200 lifetime runs.
  const rateLabel = rateSource === 'windowed' ? `${successRate ?? 0}% recent success` : `${successRate ?? 0}% success`;
  const attemptsLabel = rateSource === 'windowed' ? `${windowedCompleted} recent runs` : `${metrics?.completed} runs`;
  const reasons = {
    new: `Fewer than ${thresholds.minSamples ?? 5} completions — auto-approve by default`,
    high: `${rateLabel} across ${attemptsLabel} — high confidence`,
    medium: `${rateLabel} — acceptable confidence`,
    low: `${rateLabel} after ${attemptsLabel} — requires approval`
  };

  return {
    taskType,
    tier,
    autoApprove,
    // Nullable: preserves the "no rate recorded" sentinel (absent bucket OR a
    // bucket without a stored rate and a thin window) instead of a fake 0.
    successRate,
    rateSource,
    windowedCompleted,
    completed: metrics?.completed ?? 0,
    reason: reasons[tier]
  };
}

/**
 * Get confidence levels for all tracked task types.
 * Returns a summary suitable for display in the Learning tab UI.
 *
 * `gateEnabled` mirrors the optional confidence gate (off unless
 * `thresholds.enabled === true`): the tiers are always reported, and a low tier
 * counts toward `requireApproval` only while the gate holds it.
 *
 * @param {Object} data - Learning snapshot
 * @param {Object} [thresholds] - The stored `confidenceAutoApproval` config
 * @returns {Object} All task types grouped by confidence tier
 */
export function summarizeConfidenceLevels(data, thresholds = {}) {
  const levels = { high: [], medium: [], low: [], new: [] };

  for (const [taskType, metrics] of Object.entries(data.byTaskType)) {
    const { tier, autoApprove, successRate, rateSource, windowedCompleted } = classifyConfidenceTier(metrics, thresholds);
    levels[tier].push({
      taskType,
      successRate: successRate ?? 0, // display list keeps the pre-existing 0 default
      rateSource,
      windowedCompleted,
      completed: metrics.completed || 0,
      autoApprove,
      lastCompleted: metrics.lastCompleted
    });
  }

  for (const tier of Object.values(levels)) {
    tier.sort((a, b) => b.successRate - a.successRate);
  }

  const { highThreshold = 80, lowThreshold = 50, minSamples = 5 } = thresholds;
  const gateEnabled = thresholds.enabled === true;
  return {
    levels,
    gateEnabled,
    thresholds: { highThreshold, lowThreshold, minSamples },
    summary: {
      high: levels.high.length,
      medium: levels.medium.length,
      low: levels.low.length,
      new: levels.new.length,
      total: Object.values(levels).reduce((sum, arr) => sum + arr.length, 0),
      requireApproval: gateEnabled ? levels.low.length : 0
    }
  };
}
