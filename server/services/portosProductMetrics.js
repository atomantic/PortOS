/**
 * PortOS product-engagement metrics.
 *
 * This is a read-only signal layer for surfaces that need to answer two
 * questions the generic CoS telemetry cannot: did the user exercise POST today,
 * and did they close the feedback loop on completed creative commissions?
 * The aggregate shape is deliberately safe to put in a reasoning prompt. POST
 * also gives the Review Hub one optional row; new creative work has its own
 * row there (the `ideas` source).
 */

import { asArray } from '../lib/arrayUtils.js';
import { isPlainObject as isObject } from '../lib/objects.js';
import { getPostSessions } from './meatspace/postSessionHistory.js';
import { benchmarkCompatibility, BENCHMARK_CADENCE_DAYS } from './meatspace/postBenchmark.js';
import { getPostConfig } from './meatspace/postConfig.js';
import { readPostFunnel } from './meatspace/meatspacePostFunnel.js';
import { getAllTrainingEntries } from './postTrainingLogStore.js';
import { listCommissions } from './creativeCommissions/store.js';
import { getProjectsByIds } from './creativeDirector/local.js';
import { getInstanceFeatureStatus } from './instanceFeatures.js';
import { isBenchmarkEnabled } from '../lib/post/postTopics.js';
import {
  computeUnifiedStreak,
  filterPostActivityHistory,
  isCausalPostDate,
  recordDayKey,
  ymdShift,
  ymdToUTC,
} from '../lib/post/postStreak.js';
import { todayInTimezone } from '../lib/timezone.js';
import { getUserTimezone } from './userTimezone.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const FEEDBACK_WINDOW_DAYS = 30;
const COMPLETED_PROJECT_STATUSES = new Set(['complete', 'completed']);
const NON_REVIEWABLE_RUN_STATUSES = new Set(['failed', 'skipped', 'cancelled', 'canceled', 'error']);


function dateKey(value, timezone) {
  return recordDayKey(value, timezone);
}

function windowStart(today, days) {
  return ymdShift(today, -(days - 1));
}

function inWindow(date, today, days) {
  return isCausalPostDate(date, today) && date >= windowStart(today, days);
}

function daysSinceDate(lastDate, today) {
  if (!lastDate) return null;
  const age = Math.floor((ymdToUTC(today) - ymdToUTC(lastDate)) / DAY_MS);
  return Math.max(0, age);
}

/**
 * Pure benchmark-due check matching meatspacePostRecommendations.js.
 * Fails closed (`false`) when config or local day is unavailable, or when
 * either benchmark topic (`math` or `cognitive`) is disabled.
 */
export function isPostBenchmarkDue({ sessions = [], config = null, today, timezone }) {
  if (typeof today !== 'string' || !today || !isObject(config) || config.status === 'unavailable') return false;
  if (!isBenchmarkEnabled(config)) return false;

  let compatibleCount = 0;
  let latestCompatibleDate = null;
  for (const session of asArray(sessions)) {
    if (benchmarkCompatibility(session) !== 'compatible') continue;
    const dayKey = dateKey(session, timezone);
    if (dayKey && !isCausalPostDate(dayKey, today)) continue;
    compatibleCount += 1;
    if (dayKey && (!latestCompatibleDate || dayKey > latestCompatibleDate)) {
      latestCompatibleDate = dayKey;
    }
  }
  if (compatibleCount === 0) return true;
  const daysSinceLatest = daysSinceDate(latestCompatibleDate, today);
  return daysSinceLatest != null && daysSinceLatest >= BENCHMARK_CADENCE_DAYS;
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

  const { sessions: scored, training } = filterPostActivityHistory({
    sessions: asArray(sessions),
    training: asArray(trainingEntries),
  });
  const scoredDates = new Set(
    scored.map((record) => dateKey(record, timezone)).filter((date) => isCausalPostDate(date, today)),
  );
  const trainingDates = new Set(
    training.map((record) => dateKey(record, timezone)).filter((date) => isCausalPostDate(date, today)),
  );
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
 * Pure creative-feedback rollup. A render of a project run is reviewable only after its
 * Creative Director project reaches a terminal success state; an in-flight or
 * failed commission must never become a false overdue prompt.
 *
 * An idea-set run has no project: each of its `sketches` (ideas with media) is one render,
 * reviewed when the idea itself has a rating or a note. The run's `feedback[]` is not read for
 * them, because it holds a copy of the same rating. A project run is one render even when its
 * finished work is also an idea.
 */
export function summarizeCreativeFeedback({ commissions = [], projects = [], sketches = [], now = new Date() }) {
  const sketchesByRun = Map.groupBy(asArray(sketches), (sketch) => sketch.run_id);
  const projectById = new Map(asArray(projects).filter((project) => project?.id).map((project) => [project.id, project]));
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
  const effectiveNow = Number.isFinite(nowMs) ? nowMs : Date.now();
  const reviewable = [];
  const add = (ranAtMs, reviewed) => reviewable.push({
    ranAt: new Date(ranAtMs).toISOString(),
    ageDays: Math.max(0, Math.floor((effectiveNow - ranAtMs) / DAY_MS)),
    reviewed,
  });

  for (const commission of asArray(commissions)) {
    if (!commission?.id || commission.deleted) continue;
    const feedbackByRun = latestFeedbackByRun(commission.feedback);
    for (const run of asArray(commission.runs)) {
      const ranAtMs = runTimestamp(run);
      if (ranAtMs === null || ranAtMs > effectiveNow) continue;
      if (run.sketchIds?.length) {
        // The run's status is not read: an idea that failed and was retried is a render all the same.
        for (const sketch of sketchesByRun.get(run.id) ?? []) add(ranAtMs, Boolean(sketch.rating || sketch.note));
        continue;
      }
      if (!runCanBeReviewed(run, projectById.get(run.projectId))) continue;
      add(ranAtMs, feedbackByRun.has(run.id));
    }
  }

  reviewable.sort((a, b) => Date.parse(a.ranAt) - Date.parse(b.ranAt));
  const recent = reviewable.filter((entry) => {
    const ageMs = effectiveNow - Date.parse(entry.ranAt);
    return ageMs >= 0 && ageMs <= FEEDBACK_WINDOW_DAYS * DAY_MS;
  });
  const unreviewed = reviewable.filter((entry) => !entry.reviewed);
  const reviewedCount = reviewable.length - unreviewed.length;
  const recentReviewedCount = recent.filter((entry) => entry.reviewed).length;
  const coverage = (reviewed, total) => total > 0 ? Math.round((reviewed / total) * 100) : null;

  return {
    status: 'ok',
    configuredCount: asArray(commissions).filter((commission) => commission && !commission.deleted).length,
    completedRenders: reviewable.length,
    completedRendersLast30: recent.length,
    reviewedRenders: reviewedCount,
    reviewedRendersLast30: recentReviewedCount,
    unreviewedRenders: unreviewed.length,
    unreviewedRendersLast30: recent.filter((entry) => !entry.reviewed).length,
    oldestUnreviewedAgeDays: unreviewed.length ? unreviewed[0].ageDays : null,
    feedbackCoveragePercent: coverage(reviewedCount, reviewable.length),
    feedbackCoverageLast30Percent: coverage(recentReviewedCount, recent.length),
  };
}

function unavailableMetrics(reason) {
  return { status: 'unavailable', reason };
}

export function buildProductActions({ post }) {
  const actions = [];

  if (post?.status === 'ok' && !post.completedToday) {
    const daysSince = post.daysSinceActivity;
    const benchmarkDue = post.benchmarkDue === true;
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
      benchmarkDue,
      ...(typeof post.today === 'string' && post.today ? { occurrence: post.today } : {}),
      metadata: {
        completedToday: false,
        daysSinceActivity: daysSince,
        activeDaysLast7: post.activeDaysLast7,
        currentStreak: post.currentStreak,
        benchmarkDue,
      },
    });
  }

  return actions;
}

export function toProductMetricsAggregate(metrics) {
  const aggregate = {
    today: metrics.today,
    creativeCommissions: metrics.creativeCommissions,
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
 * user reminder or a misleading recommendation.
 */
export async function getProductEngagement({
  now = new Date(),
  timezone: configuredTimezone,
  includePostHistory = false,
  includePostConfig = false,
} = {}) {
  const nowDate = now instanceof Date ? now : new Date(now);
  let timezoneReadFailed = false;
  const timezoneResult = configuredTimezone
    ? Promise.resolve(configuredTimezone)
    : getUserTimezone().catch(() => {
      timezoneReadFailed = true;
      return null;
    });
  const [timezone, postFeatureStatus] = await Promise.all([
    timezoneResult,
    getInstanceFeatureStatus('post'),
  ]);
  const postEnabled = postFeatureStatus === 'enabled';
  const today = timezone ? todayInTimezone(timezone, nowDate) : null;

  let postHistory = null;
  let postConfig = null;
  const postPromise = postEnabled && timezone && today
    ? Promise.all([
      getPostSessions(undefined, undefined, { strict: true }),
      getAllTrainingEntries({ strict: true }),
      // Config is only needed for optional benchmark eligibility; fail closed if unreadable.
      getPostConfig().catch((error) => {
        console.log(`⚠️ PortOS metrics: POST config unavailable (${error?.message || error})`);
        return { status: 'unavailable', reason: 'post-config-read-failed' };
      }),
    ])
      .then(async ([sessions, trainingEntries, loadedPostConfig]) => {
        postHistory = { sessions, training: trainingEntries };
        postConfig = loadedPostConfig ?? null;
        const evidence = filterPostActivityHistory(postHistory);
        const activeDates = [...new Set([
          ...evidence.sessions.map((record) => dateKey(record, timezone)),
          ...evidence.training.map((record) => dateKey(record, timezone)),
        ].filter((date) => isCausalPostDate(date, today)))];
        return {
          ...summarizePostEngagement({
            sessions: evidence.sessions,
            trainingEntries: evidence.training,
            today,
            timezone,
          }),
          benchmarkDue: isPostBenchmarkDue({
            sessions: evidence.sessions,
            config: postConfig,
            today,
            timezone,
          }),
          // Reading never counts a prompt as shown: the surfaces report that.
          funnel: await readPostFunnel(today, { activeDates, postConfig }),
        };
      })
      .catch(() => null)
    : Promise.resolve(null);

  const creativePromise = listCommissions({ strict: true })
    .then(async (commissions) => {
      const runs = asArray(commissions).flatMap((commission) => asArray(commission?.runs));
      const projectIds = [...new Set(runs.map((run) => run?.projectId).filter(Boolean))];
      const [projects, sketches] = await Promise.all([
        projectIds.length ? getProjectsByIds(projectIds) : [],
        runs.some((run) => run?.sketchIds?.length)
          ? import('./creativeSketches/store.js').then(({ listCommissionSketchOutputs }) => listCommissionSketchOutputs())
          : [],
      ]);
      return summarizeCreativeFeedback({ commissions, projects, sketches, now: nowDate });
    })
    .catch(() => null);

  const [postData, creativeData] = await Promise.all([postPromise, creativePromise]);
  let post;
  if (postFeatureStatus === 'unavailable') {
    post = unavailableMetrics('settings-read-failed');
  } else if (postFeatureStatus === 'disabled') {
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
    ...(includePostConfig && postData ? { postConfig } : {}),
  };
}
