/**
 * PortOS product-engagement metrics.
 *
 * This is a read-only signal layer for surfaces that need to answer two
 * questions the generic CoS telemetry cannot: did the user exercise POST today,
 * and did they close the feedback loop on completed creative commissions?
 * The aggregate shape is deliberately safe to put in a reasoning prompt; the
 * user-facing action projection may additionally carry deep links to every
 * item needing attention.
 */

import { asArray } from '../lib/arrayUtils.js';
import { isPlainObject as isObject } from '../lib/objects.js';
import { getPostSessions } from './meatspace/postSessionHistory.js';
import { readPostFunnel } from './meatspace/meatspacePostFunnel.js';
import { getAllTrainingEntries } from './postTrainingLogStore.js';
import { listCommissions } from './creativeCommissions/store.js';
import { getProjectsByIds } from './creativeDirector/local.js';
import { isInstanceFeatureEnabled } from './instanceFeatures.js';
import { computeUnifiedStreak, recordDayKey, ymdShift, ymdToUTC } from '../lib/post/postStreak.js';
import { todayInTimezone } from '../lib/timezone.js';
import { getUserTimezone } from './userTimezone.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const FEEDBACK_WINDOW_DAYS = 30;
const SOURCE_MAX_CHARS = 8000;
const COMPLETED_PROJECT_STATUSES = new Set(['complete', 'completed']);
const NON_REVIEWABLE_RUN_STATUSES = new Set(['failed', 'skipped', 'cancelled', 'canceled', 'error']);


function dateKey(value, timezone) {
  return recordDayKey(value, timezone);
}

function windowStart(today, days) {
  return ymdShift(today, -(days - 1));
}

function inWindow(date, today, days) {
  return Boolean(date && date >= windowStart(today, days) && date <= today);
}

function daysSinceDate(lastDate, today) {
  if (!lastDate) return null;
  const age = Math.floor((ymdToUTC(today) - ymdToUTC(lastDate)) / DAY_MS);
  return Math.max(0, age);
}

/**
 * Pure POST activity rollup. Scored sessions and training entries both count
 * as a daily exercise, while their separate counts remain visible for
 * evaluation instead of collapsing into one opaque total.
 */
export function summarizePostEngagement({ sessions = [], trainingEntries = [], today, timezone }) {
  if (typeof today !== 'string' || !today) {
    return { status: 'unavailable', reason: 'missing-local-day' };
  }

  const scored = asArray(sessions);
  const training = asArray(trainingEntries);
  const scoredDates = new Set(scored.map((record) => dateKey(record, timezone)).filter(Boolean));
  const trainingDates = new Set(training.map((record) => dateKey(record, timezone)).filter(Boolean));
  const activeDates = new Set([...scoredDates, ...trainingDates]);
  const sortedDates = [...activeDates].sort();
  const firstActiveDate = sortedDates[0] || null;
  const lastActiveDate = sortedDates.at(-1) || null;
  const unified = computeUnifiedStreak(scored, training, today, timezone);

  const countRecent = (records, days) => records.filter((record) => inWindow(dateKey(record, timezone), today, days)).length;
  const activeDays = (days) => [...activeDates].filter((date) => inWindow(date, today, days)).length;
  // Adherence is measured only over days POST could have been used: a user who
  // started a week ago and practiced all 7 days is fully adherent, not 23%.
  // History predating the window counts the full 30 days.
  const eligibleDaysLast30 = firstActiveDate
    ? Math.min(30, (daysSinceDate(firstActiveDate, today) ?? 0) + 1)
    : 0;

  return {
    status: 'ok',
    today,
    completedToday: activeDates.has(today),
    firstActiveDate,
    lastActiveDate,
    daysSinceActivity: daysSinceDate(lastActiveDate, today),
    currentStreak: unified.current,
    longestStreak: unified.longest,
    activeDaysLast7: activeDays(7),
    activeDaysLast30: activeDays(30),
    adherenceLast30Percent: eligibleDaysLast30 > 0
      ? Math.round((activeDays(30) / eligibleDaysLast30) * 100)
      : null,
    scoredSessionsLast7: countRecent(scored, 7),
    scoredSessionsLast30: countRecent(scored, 30),
    trainingEntriesLast7: countRecent(training, 7),
    trainingEntriesLast30: countRecent(training, 30),
  };
}

function feedbackIsUsable(feedback) {
  return feedback?.rating === 'up'
    || feedback?.rating === 'down'
    || (typeof feedback?.rating === 'number' && feedback.rating !== 0);
}

function feedbackTimestamp(feedback) {
  const value = Date.parse(feedback?.at || feedback?.updatedAt || '');
  return Number.isFinite(value) ? value : null;
}

function latestFeedbackByRun(feedback) {
  const latest = new Map();
  for (const entry of asArray(feedback)) {
    if (!entry?.runId || !feedbackIsUsable(entry)) continue;
    const previous = latest.get(entry.runId);
    const currentAt = feedbackTimestamp(entry) ?? 0;
    const previousAt = feedbackTimestamp(previous) ?? 0;
    if (!previous || currentAt >= previousAt) latest.set(entry.runId, entry);
  }
  return latest;
}

function runTimestamp(run) {
  const value = Date.parse(run?.ranAt || '');
  return Number.isFinite(value) ? value : null;
}

function runCanBeReviewed(run, project) {
  if (!run?.id || !run?.projectId || !isObject(project)) return false;
  if (NON_REVIEWABLE_RUN_STATUSES.has(run.status)) return false;
  return COMPLETED_PROJECT_STATUSES.has(project.status);
}

/**
 * Pure creative-feedback rollup. A render is reviewable only after its
 * Creative Director project reaches a terminal success state; an in-flight or
 * failed commission must never become a false overdue prompt.
 */
export function summarizeCreativeFeedback({ commissions = [], projects = [], now = new Date() }) {
  const projectById = new Map(asArray(projects).filter((project) => project?.id).map((project) => [project.id, project]));
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
  const effectiveNow = Number.isFinite(nowMs) ? nowMs : Date.now();
  const reviewable = [];

  for (const commission of asArray(commissions)) {
    if (!commission?.id || commission.deleted) continue;
    const feedbackByRun = latestFeedbackByRun(commission.feedback);
    for (const run of asArray(commission.runs)) {
      const ranAtMs = runTimestamp(run);
      const project = projectById.get(run?.projectId);
      if (!runCanBeReviewed(run, project) || ranAtMs === null || ranAtMs > effectiveNow) continue;
      const feedback = feedbackByRun.get(run.id) || null;
      reviewable.push({
        commissionId: commission.id,
        commissionName: typeof commission.name === 'string' && commission.name.trim()
          ? commission.name.trim().slice(0, 160)
          : 'Creative commission',
        runId: run.id,
        ranAt: new Date(ranAtMs).toISOString(),
        ageDays: Math.max(0, Math.floor((effectiveNow - ranAtMs) / DAY_MS)),
        reviewed: Boolean(feedback),
      });
    }
  }

  reviewable.sort((a, b) => Date.parse(a.ranAt) - Date.parse(b.ranAt));
  const recent = reviewable.filter((entry) => {
    const ageMs = effectiveNow - Date.parse(entry.ranAt);
    return ageMs >= 0 && ageMs <= FEEDBACK_WINDOW_DAYS * DAY_MS;
  });
  const pendingReviews = reviewable.filter((entry) => !entry.reviewed);
  const reviewedCount = reviewable.length - pendingReviews.length;
  const recentReviewedCount = recent.filter((entry) => entry.reviewed).length;
  const coverage = (reviewed, total) => total > 0 ? Math.round((reviewed / total) * 100) : null;

  return {
    status: 'ok',
    configuredCount: asArray(commissions).filter((commission) => commission && !commission.deleted).length,
    completedRenders: reviewable.length,
    completedRendersLast30: recent.length,
    reviewedRenders: reviewedCount,
    reviewedRendersLast30: recentReviewedCount,
    unreviewedRenders: pendingReviews.length,
    unreviewedRendersLast30: recent.filter((entry) => !entry.reviewed).length,
    oldestUnreviewedAgeDays: pendingReviews.length ? pendingReviews[0].ageDays : null,
    feedbackCoveragePercent: coverage(reviewedCount, reviewable.length),
    feedbackCoverageLast30Percent: coverage(recentReviewedCount, recent.length),
    // Keep every reviewable run addressable. The Review Queue applies its own
    // bounded source read and discloses truncation at that boundary, while
    // this compatibility service remains a complete metrics projection.
    pendingReviews,
  };
}

function unavailableMetrics(reason) {
  return { status: 'unavailable', reason };
}

export function buildProductActions({ post, creativeCommissions }) {
  const actions = [];

  if (post?.status === 'ok' && !post.completedToday) {
    const daysSince = post.daysSinceActivity;
    actions.push({
      id: 'daily-post',
      type: 'post_engagement',
      // Rest is free: days away never raise it.
      severity: 'normal',
      title: 'Daily POST',
      detail: 'A short brain exercise, scored and saved like any other session.',
      link: '/post/launcher',
      featureId: 'post',
      featureLabel: 'POST',
      required: false,
      isRecommendation: true,
      ...(typeof post.today === 'string' && post.today ? { occurrence: post.today } : {}),
      metadata: {
        completedToday: false,
        daysSinceActivity: daysSince,
        activeDaysLast7: post.activeDaysLast7,
        currentStreak: post.currentStreak,
      },
    });
  }

  if (creativeCommissions?.status === 'ok' && creativeCommissions.unreviewedRenders > 0) {
    const pendingReviews = Array.isArray(creativeCommissions.pendingReviews)
      ? creativeCommissions.pendingReviews
      : [];
    const renderCount = creativeCommissions.unreviewedRenders;

    for (const pending of pendingReviews) {
      // A queue row without both source identifiers cannot be opened or
      // triaged safely. summarizeCreativeFeedback only emits valid entries,
      // but retain the guard for legacy/forward-version records.
      if (!pending?.commissionId || !pending?.runId) continue;
      const age = Number.isFinite(pending.ageDays)
        ? pending.ageDays
        : (Number.isFinite(creativeCommissions.oldestUnreviewedAgeDays)
          ? creativeCommissions.oldestUnreviewedAgeDays
          : null);
      const name = pending.commissionName && pending.commissionName !== 'Creative commission'
        ? `: ${pending.commissionName}`
        : '';
      const runId = encodeURIComponent(pending.runId);
      const commissionId = encodeURIComponent(pending.commissionId);
      actions.push({
        id: `creative-feedback:${commissionId}:${runId}`,
        type: 'commission_feedback',
        severity: age !== null && age >= 3 ? 'high' : 'medium',
        title: `Creative feedback overdue${name}`,
        detail: `${renderCount} completed render${renderCount === 1 ? '' : 's'} ${age !== null && age > 0 ? 'awaiting review' : 'awaiting your rating'}${age !== null && age > 0 ? ` for up to ${age} days` : ''}.`,
        link: `/creative-commission/${commissionId}?run=${runId}`,
        timestamp: pending.ranAt || null,
        required: false,
        isRecommendation: true,
        // A run is the durable occurrence identity. It keeps a snooze or
        // dismissal attached to this run even when another run becomes oldest.
        occurrence: pending.runId,
        metadata: {
          commissionId: pending.commissionId,
          runId: pending.runId,
          unreviewedRenders: renderCount,
          oldestUnreviewedAgeDays: creativeCommissions.oldestUnreviewedAgeDays,
          feedbackCoveragePercent: creativeCommissions.feedbackCoveragePercent,
        },
      });
    }
  }

  return actions;
}

export function toProductMetricsAggregate(metrics) {
  const { pendingReviews: _pendingReviews, ...creative } = metrics.creativeCommissions || {};
  const aggregate = {
    today: metrics.today,
    creativeCommissions: creative,
  };
  // A disabled feature is not a metric. Keep the explicit disabled sentinel in
  // the full result for user-facing callers, but do not hand it to Layered
  // Intelligence as a product signal to interpret or improve.
  if (metrics.post?.status !== 'disabled') aggregate.post = metrics.post;
  return aggregate;
}

/**
 * Read all product signals. Each feature has an explicit unavailable sentinel,
 * so a failed read cannot masquerade as an empty history and trigger a false
 * user reminder or a misleading LI recommendation.
 */
export async function getProductEngagement({ now = new Date(), timezone: configuredTimezone, includePostHistory = false } = {}) {
  const nowDate = now instanceof Date ? now : new Date(now);
  let timezoneReadFailed = false;
  const timezoneResult = configuredTimezone
    ? Promise.resolve(configuredTimezone)
    : getUserTimezone().catch(() => {
      timezoneReadFailed = true;
      return null;
    });
  const [timezone, postEnabled] = await Promise.all([
    timezoneResult,
    isInstanceFeatureEnabled('post'),
  ]);
  const today = timezone ? todayInTimezone(timezone, nowDate) : null;

  let postHistory = null;
  const postPromise = postEnabled && timezone && today
    ? Promise.all([
      getPostSessions(undefined, undefined, { strict: true }),
      getAllTrainingEntries({ strict: true }),
    ])
      .then(async ([sessions, trainingEntries]) => {
        postHistory = { sessions, training: trainingEntries };
        const activeDates = [...new Set([
          ...asArray(sessions).map((record) => dateKey(record, timezone)),
          ...asArray(trainingEntries).map((record) => dateKey(record, timezone)),
        ].filter(Boolean))];
        return {
          ...summarizePostEngagement({ sessions, trainingEntries, today, timezone }),
          // Reading never counts a prompt as shown: the surfaces report that.
          funnel: await readPostFunnel(today, { activeDates }),
        };
      })
      .catch(() => null)
    : Promise.resolve(null);

  const creativePromise = listCommissions({ strict: true })
    .then(async (commissions) => {
      const projectIds = [...new Set(asArray(commissions).flatMap((commission) => asArray(commission?.runs)
        .map((run) => run?.projectId)
        .filter(Boolean)))];
      const projects = projectIds.length ? await getProjectsByIds(projectIds) : [];
      return summarizeCreativeFeedback({ commissions, projects, now: nowDate });
    })
    .catch(() => null);

  const [postData, creativeData] = await Promise.all([postPromise, creativePromise]);
  let post;
  if (!postEnabled) {
    post = { status: 'disabled', reason: 'instance-feature-disabled' };
  } else if (timezoneReadFailed || !timezone) {
    post = unavailableMetrics('timezone-read-failed');
  } else if (!today) {
    post = unavailableMetrics('missing-local-day');
  } else {
    post = postData || unavailableMetrics('post-read-failed');
  }
  const metrics = {
    today,
    post,
    creativeCommissions: creativeData || unavailableMetrics('creative-read-failed'),
  };
  return {
    ...metrics,
    actions: buildProductActions(metrics),
    checkedAt: nowDate.toISOString(),
    timezone: timezone || null,
    ...(includePostHistory && postData ? { postHistory } : {}),
  };
}

/** Return only aggregate metrics suitable for a Layered Intelligence prompt. */
export async function getProductMetricsSource(options = {}) {
  const result = await getProductEngagement(options);
  return JSON.stringify(toProductMetricsAggregate(result)).slice(0, SOURCE_MAX_CHARS);
}
