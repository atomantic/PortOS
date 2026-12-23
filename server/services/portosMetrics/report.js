/**
 * PortOS Metrics report: one versioned, aggregate-only snapshot of the product
 * signals PortOS is trying to grow (daily POST use, learning progress, the
 * creative feedback loop, agent run outcomes and user verdicts on self-improving output).
 *
 * Every consumer reads the same report: the Insights > PortOS Metrics tab, the
 * Persistent Mind `metrics.report` tool, and any optional outbound reporter.
 * The report therefore carries counts, percentages, scores and dates only,
 * never record contents (memory item titles, commission names, prompts or
 * answers), so it is safe to hand to an agent or an external service.
 *
 * Regenerable: derived on read from the source stores; nothing is persisted.
 */

import { getOutputMetrics } from './outputs.js';
import { getProductEngagement, toProductMetricsAggregate } from '../portosProductMetrics.js';
import { ymdShift } from '../../lib/post/postStreak.js';

export const PORTOS_METRICS_SCHEMA = 'portos.metrics';
// Bump when a field changes meaning or is removed; adding a field is compatible.
export const PORTOS_METRICS_VERSION = 2;
export const PORTOS_METRICS_SERIES_DAYS = 30;
// Score trend compares the most recent two weeks with the two weeks before.
const TREND_WINDOW_DAYS = 14;

const mean = (values) => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null);
const round = (value) => (value == null ? null : Math.round(value));
const finite = (value) => typeof value === 'number' && Number.isFinite(value);

/**
 * Per-domain score trend from the POST progress `byDomain` series. A domain
 * with no scores in either window still appears so a neglected skill is
 * visible, with null scores rather than a misleading zero.
 */
export function summarizeDomainTrends(byDomain, today) {
  if (!byDomain || typeof byDomain !== 'object' || typeof today !== 'string') return [];
  const recentStart = ymdShift(today, -(TREND_WINDOW_DAYS - 1));
  const priorStart = ymdShift(today, -(TREND_WINDOW_DAYS * 2 - 1));
  return Object.entries(byDomain)
    .filter(([domain]) => typeof domain === 'string' && domain && domain !== 'undefined')
    .map(([domain, points]) => {
      const recent = [];
      const prior = [];
      for (const point of Array.isArray(points) ? points : []) {
        if (!finite(point?.score) || typeof point.date !== 'string') continue;
        if (point.date >= recentStart && point.date <= today) recent.push(point.score);
        else if (point.date >= priorStart && point.date < recentStart) prior.push(point.score);
      }
      const recentScore = round(mean(recent));
      const priorScore = round(mean(prior));
      return {
        domain,
        recentScore,
        priorScore,
        change: recentScore != null && priorScore != null ? recentScore - priorScore : null,
        recentDays: recent.length,
      };
    })
    .sort((a, b) => a.domain.localeCompare(b.domain));
}

/** Memory practice rollup. Item titles stay out; only counts and mastery. */
export function summarizeMemory(memoryItems) {
  if (!Array.isArray(memoryItems)) {
    return { status: 'unavailable', reason: 'memory-items-read-failed' };
  }
  const pcts = memoryItems.map((item) => item?.overallPct).filter(finite);
  return {
    status: 'ok',
    items: memoryItems.length,
    due: memoryItems.reduce((sum, item) => sum + (item?.dueCount ? 1 : 0), 0),
    averageMasteryPct: round(mean(pcts)),
  };
}

/** Skill retention rollup from the POST review schedule. */
export function summarizeSkillRetention(reviews) {
  if (!reviews || typeof reviews !== 'object') {
    return { status: 'unavailable', reason: 'review-schedule-read-failed' };
  }
  return {
    status: 'ok',
    retentionPct: finite(reviews.retentionPct) ? reviews.retentionPct : null,
  };
}

/**
 * Learn card outcome over its window. Fields are named one by one so card and
 * deck text can never ride along into the report.
 */
export function summarizeNewMaterial(learn) {
  if (!learn) return { status: 'unavailable', reason: 'learn-cards-read-failed' };
  const { windowDays, cardsAdded, reviews, recallPct, cardsCheckedAt7Days, cardsRetainedAt7Days } = learn;
  return { status: 'ok', windowDays, cardsAdded, reviews, recallPct, cardsCheckedAt7Days, cardsRetainedAt7Days };
}

/** One row per local day for the last `days` days, oldest first, gaps filled. */
export function buildDailySeries(byDay, today, days = PORTOS_METRICS_SERIES_DAYS) {
  if (typeof today !== 'string') return [];
  const byDate = new Map((Array.isArray(byDay) ? byDay : []).map((row) => [row?.date, row]));
  const series = [];
  for (let offset = days - 1; offset >= 0; offset -= 1) {
    const date = ymdShift(today, -offset);
    const row = byDate.get(date);
    series.push({
      date,
      postActive: Boolean(row && ((row.sessions || 0) > 0 || (row.minutes || 0) > 0)),
      postScore: finite(row?.score) ? row.score : null,
      postMinutes: finite(row?.minutes) ? row.minutes : 0,
    });
  }
  return series;
}

/** Pure assembly from already-read sources, so tests need no stores. */
export function buildPortosMetricsReport({ engagement, progress, outputs, generatedAt }) {
  const aggregate = toProductMetricsAggregate(engagement);
  const today = aggregate.today || null;
  const postEnabled = engagement.post?.status !== 'disabled';
  let post;
  if (!postEnabled) {
    post = { status: 'disabled' };
  } else if (engagement.post?.status !== 'ok') {
    post = { status: 'unavailable', reason: engagement.post?.reason || 'unknown' };
  } else if (!progress) {
    // Engagement read fine but the learning read failed: keep what we know
    // and say which half is missing instead of reporting empty learning.
    post = { ...engagement.post, learning: { status: 'unavailable', reason: 'post-progress-read-failed' } };
  } else {
    const memorySummary = summarizeMemory(progress.mastery?.memoryItems);
    const skillRetention = summarizeSkillRetention(progress.mastery?.reviews);
    post = {
      ...engagement.post,
      learning: {
        status: 'ok',
        minutesLast30: progress.totals?.minutesTrained ?? null,
        domains: summarizeDomainTrends(progress.series?.byDomain, today),
        memory: memorySummary.status === 'ok'
          ? {
            ...memorySummary,
            // First-attempt recall when mastered items come due; null when none did.
            delayedRecallPct: progress.mastery?.delayedRecall?.recallPct ?? null,
            delayedRecallReviews: progress.mastery?.delayedRecall?.reviews ?? null,
          }
          : memorySummary,
        newMaterial: summarizeNewMaterial(progress.mastery?.newMaterial),
        skillRetention,
        skillRetentionPct: skillRetention.status === 'ok' ? skillRetention.retentionPct : null,
      },
    };
  }
  return {
    schema: PORTOS_METRICS_SCHEMA,
    version: PORTOS_METRICS_VERSION,
    generatedAt,
    today,
    post,
    creativeCommissions: aggregate.creativeCommissions,
    outputs,
    daily: postEnabled && progress ? buildDailySeries(progress.series?.byDay, today) : [],
  };
}

export async function getPortosMetricsReport({ now = new Date() } = {}) {
  const [engagement, outputs] = await Promise.all([
    getProductEngagement({ now, includePostHistory: true }),
    getOutputMetrics({ now }),
  ]);
  const { postHistory, ...engagementReport } = engagement;
  const postReadable = engagementReport.post?.status === 'ok';
  const progress = postReadable
    ? await import('../meatspace/postProgress.js')
      .then(({ getPostProgress }) => getPostProgress({
        days: PORTOS_METRICS_SERIES_DAYS,
        ...(postHistory ? { history: postHistory } : {}),
      }))
      .catch((error) => {
        console.log(`⚠️ PortOS metrics: POST progress unavailable (${error?.message || error})`);
        return null;
      })
    : null;
  return buildPortosMetricsReport({ engagement: engagementReport, progress, outputs, generatedAt: engagementReport.checkedAt });
}
