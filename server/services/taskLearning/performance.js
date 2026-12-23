/**
 * Task Learning — run statistics
 *
 * The read side of the learning data: the success summary the health alerts
 * use, the dashboard health counts, and the per-task-type rows of the Learning
 * tab. None of these mutate the store.
 */

import { ownRecord } from '../../lib/objects.js';
import { loadLearningData, computeEffectiveSuccessRate, isSkipCandidate } from './store.js';

/**
 * Get a performance summary for logging during task evaluation
 * Provides insights about how different task types are performing
 */
export async function getPerformanceSummary(options) {
  return summarizePerformance(await loadLearningData(), options);
}

function summarizePerformance(data, { sinceByTaskType = {}, since = null } = {}) {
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
      // Also mark as skipped if very low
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
 * Get a lightweight learning health summary for dashboard display
 * Returns just the key metrics needed for a quick health overview
 */
export async function getLearningSummary() {
  const data = await loadLearningData();

  // Count task types in various health states
  let healthyCount = 0;
  let warningCount = 0;
  let criticalCount = 0;
  let skippedCount = 0;

  // Historical performance is advisory, not evidence of scheduler pauses.
  // Keep the legacy skipped count for API compatibility only.
  for (const [, metrics] of Object.entries(data.byTaskType)) {
    if (metrics.completed < 3) continue; // Insufficient data

    const { successRate } = computeEffectiveSuccessRate(metrics);
    if (successRate >= 70) {
      healthyCount++;
    } else if (successRate >= 40) {
      warningCount++;
    } else {
      criticalCount++;
      if (isSkipCandidate(metrics)) {
        skippedCount++;
      }
    }
  }

  const totalTypes = healthyCount + warningCount + criticalCount;

  // Determine overall health status
  let status = 'good';
  let statusMessage = 'All task types healthy';

  if (skippedCount > 0) {
    status = 'warning';
    statusMessage = `${skippedCount} task type${skippedCount > 1 ? 's' : ''} with low historical success`;
  } else if (criticalCount > 0) {
    status = 'warning';
    statusMessage = `${criticalCount} need${criticalCount === 1 ? 's' : ''} attention`;
  } else if (warningCount > 0) {
    status = 'ok';
    statusMessage = `${warningCount} underperforming`;
  } else if (totalTypes === 0) {
    status = 'none';
    statusMessage = 'No data yet';
  }

  return {
    status,
    statusMessage,
    totalTypes,
    healthy: healthyCount,
    warning: warningCount,
    critical: criticalCount,
    skipped: skippedCount, // Legacy advisory count, not actual scheduler skips.
    lowSuccessCount: skippedCount,
    advisoryOnly: true,
    overallSuccessRate: data.totals.completed > 0
      ? Math.round((data.totals.succeeded / data.totals.completed) * 100)
      : null,
    totalCompleted: data.totals.completed
  };
}

/** The newest retained failure sample of each task type. */
function latestFailureByTaskType(failureSignatures) {
  const latest = new Map();
  for (const [category, bucket] of Object.entries(failureSignatures || {})) {
    for (const sample of bucket?.recent || []) {
      const at = sample?.recordedAt || null;
      const current = latest.get(sample?.taskType);
      if (current && (current.at || '') >= (at || '')) continue;
      latest.set(sample?.taskType, {
        category,
        at,
        message: sample?.messageSnippet || null,
        provider: sample?.provider || null,
        model: sample?.model || null
      });
    }
  }
  return latest;
}

/**
 * Failure categories of one task type, most frequent first. `notCounted` is the
 * share that was an outage, which never dents a success rate (#2618).
 */
function errorsForTaskType(data, taskType) {
  return Object.entries(data.errorPatterns || {})
    .map(([category, pattern]) => ({
      category,
      count: ownRecord(pattern?.taskTypes, taskType) || 0,
      notCounted: ownRecord(data.environmentalFailures?.[category]?.taskTypes, taskType) || 0
    }))
    .filter(error => error.count > 0)
    .sort((a, b) => b.count - a.count);
}

/**
 * One row per task type for the Learning tab. A duration or failure that was
 * never recorded is null, never 0. The success rate is the recent one once the
 * outcome ring holds enough samples (`rateSource`), else the lifetime one.
 */
export function summarizeTaskTypes(data) {
  const lastFailures = latestFailureByTaskType(data.failureSignatures);
  return Object.entries(data.byTaskType).map(([taskType, metrics]) => {
    const { successRate, source: rateSource, windowedCompleted } = computeEffectiveSuccessRate(metrics);
    return {
      taskType,
      completed: metrics.completed || 0,
      succeeded: metrics.succeeded || 0,
      failed: metrics.failed || 0,
      successRate,
      rateSource,
      windowedCompleted,
      avgDurationMs: metrics.avgDurationMs || null,
      p80DurationMs: metrics.p80DurationMs || null,
      maxDurationMs: metrics.successMaxDurationMs || null,
      lastCompleted: metrics.lastCompleted || null,
      lastFailure: lastFailures.get(taskType) ?? null,
      errors: errorsForTaskType(data, taskType)
    };
  });
}
