/**
 * POST "what to practice next" orchestration.
 *
 * Collects current settings, practice history, review schedules, and progress
 * for the recommendation rules.
 */
import { getPostConfig } from './postConfig.js';
import {
  getMultiplicationProgress,
  getPowersProgress,
  getMathLaddersProgress,
  getAppliedNumeracyProgress,
  getCognitiveProgress,
} from './postProgress.js';
import {
  RECOMMENDATION_LIMIT,
  recModuleForDrillType,
  weakestSkillsFromStats,
  stalledProgressions,
  isRecDrillRunnable,
  isRecDrillProgressive,
  memoryItemIdFromReview,
  composePostRecommendations,
  orderDueRecallItems,
  practicedTodayFromActivity,
  memoryPracticeDeepLink,
  memoryDrillType,
  recentPracticeFromActivity,
} from './postRecommendations.js';
import { getPostStats } from './meatspacePostStats.js';
import { orderByRecencyRotation, shuffleForDay } from '../../lib/post/postRotation.js';
import { MASTERY_DEFAULTS } from '../../lib/post/postMultiplicationLadder.js';
import { EXECUTIVE_CONTROL_TYPES } from '../../lib/post/postDrillTypes.js';
import { POST_TOPICS, isMemoryItemEnabled, isTopicEnabled } from '../../lib/post/postTopics.js';
import { getDueMemoryItems, getMemoryItems, isMemoryItemDue } from './meatspacePostMemory.js';
import { listLearnDecks } from './meatspacePostLearn.js';
import { getDueReviews, getReviewSchedule, isReviewDue, REVIEW_INTERVALS_DAYS } from './meatspacePostReview.js';
import { getMorseProgress, MAX_KOCH_LEVEL } from './meatspacePostMorse.js';
import { todayInTimezone } from '../../lib/timezone.js';
import { normalizeYmd, recordDayKey, ymdToUTC } from '../../lib/post/postStreak.js';
import { getUserTimezone } from '../userTimezone.js';
import { filterPostEvidenceHistory, loadPostHistory } from './postSessionHistory.js';
import { benchmarkCompatibility } from './postBenchmark.js';

export async function getPostRecommendations({ limit = RECOMMENDATION_LIMIT, history } = {}) {
  const postHistory = history ?? await loadPostHistory();
  const evidenceHistory = filterPostEvidenceHistory(postHistory);
  const atDate = new Date();
  const [
    dueMemoryItems,
    dueReviews,
    reviewSchedule,
    stats,
    mulProgress,
    powersProgress,
    mathLaddersProgress,
    appliedNumeracyProgress,
    cogProgress,
    morse,
    sessions,
    config,
    training,
    timezone,
    learnDecks,
  ] = await Promise.all([
    getDueMemoryItems(),
    getDueReviews(atDate, Infinity),
    getReviewSchedule(),
    getPostStats(MASTERY_DEFAULTS.windowDays, postHistory),
    getMultiplicationProgress(postHistory),
    getPowersProgress(postHistory),
    getMathLaddersProgress(postHistory),
    getAppliedNumeracyProgress(postHistory),
    getCognitiveProgress(postHistory),
    getMorseProgress(MASTERY_DEFAULTS.windowDays),
    evidenceHistory.sessions,
    getPostConfig(),
    evidenceHistory.training,
    getUserTimezone(),
    // Unreadable Learn cards cost only the Learn suggestion. Keep `null`
    // distinct from `[]` so a read failure is never mistaken for zero decks.
    listLearnDecks(atDate).catch((error) => {
      console.log(`⚠️ POST recommendations: Learn cards unavailable (${error.message})`);
      return null;
    }),
  ]);
  const todayStr = todayInTimezone(timezone, atDate);

  // Multi-day window that varies the HEURISTIC tiers only (issue #5319). The
  // schedule-driven tiers below never consult it — a genuinely due item still
  // wins the top slot even when it was practiced yesterday.
  const recentPractice = recentPracticeFromActivity(sessions, training, todayStr, timezone);
  const practicedRecently = (drillType) => Boolean(drillType) && recentPractice.drillTypes.has(drillType);

  // Every ranked candidate is filtered for runnability BEFORE selection, so a
  // disabled or module-excluded weakest drill no longer sinks the whole tier —
  // the next eligible one takes its place (issue #5319).
  // Learn is left out: its cards are scheduled one by one, so it is due or it is not.
  const runnableWeakest = weakestSkillsFromStats(stats)
    .filter((skill) => skill.module !== 'learn' && isRecDrillRunnable(config, skill.module, skill.type))
    .map((skill) => ({ ...skill, deepLink: skill.module === 'memory' ? '/post/memory' : '/post/launcher' }));
  const weakestSkill = orderByRecencyRotation(runnableWeakest, {
    dayKey: recentPractice.dayKey,
    isRecent: (skill) => practicedRecently(skill.type),
    // Accuracy IS the priority here — rotation only breaks ties between drills
    // the user is equally weak at, so a genuinely weaker skill still leads.
    rank: (skill) => skill.accuracy,
  })[0] || null;

  const enabledDueMemoryItems = dueMemoryItems
    .filter((item) => isMemoryItemEnabled(config, item.id));
  const enabledDueReviews = dueReviews.filter((review) => {
    if (review.kind === 'memory') return isMemoryItemEnabled(config, memoryItemIdFromReview(review));
    return isRecDrillRunnable(config, recModuleForDrillType(review.drillType, 'cognitive'), review.drillType);
  });
  const runnableStalled = stalledProgressions(
    mulProgress,
    powersProgress,
    cogProgress,
    {
      kochLevel: morse?.kochLevel,
      kochLevelSet: morse?.kochLevelSet,
      maxKochLevel: MAX_KOCH_LEVEL,
    },
    mathLaddersProgress,
    appliedNumeracyProgress,
  ).filter((stall) => {
    const module = recModuleForDrillType(stall.drillType, 'cognitive');
    return isRecDrillRunnable(config, module, stall.drillType)
      && isRecDrillProgressive(config, module, stall.drillType);
  });
  // Every stalled ladder is equally "N reps from the next rung", so this tier
  // has no intrinsic priority — it used to resolve to ladder-construction order
  // and pin one drill. Recency first, then a day rotation across the rest.
  const stalled = orderByRecencyRotation(runnableStalled, {
    dayKey: recentPractice.dayKey,
    isRecent: (stall) => practicedRecently(stall.drillType),
  });

  // Build the daily set with reserved leading slots for scheduled items
  // (memory-due, learn-due, skill-review) before filling remaining slots from
  // the day-shuffled variety pool. Keep scheduled items practiced today inside
  // the reserved pool so completion demotes them via `practicedToday` sorting
  // instead of swapping new drills into the day's fixed slots.
  const practicedToday = practicedTodayFromActivity(sessions, training, todayStr, timezone);

  let compatibleBenchmarkCount = 0;
  let latestCompatibleBenchmarkDate = null;
  let benchmarkRanToday = false;
  const normalizedToday = normalizeYmd(todayStr, timezone);
  for (const session of sessions || []) {
    if (benchmarkCompatibility(session) !== 'compatible') continue;
    compatibleBenchmarkCount += 1;
    const dayKey = recordDayKey(session, timezone);
    if (!dayKey) continue;
    if (!latestCompatibleBenchmarkDate || dayKey > latestCompatibleBenchmarkDate) {
      latestCompatibleBenchmarkDate = dayKey;
    }
    if (normalizedToday && dayKey === normalizedToday) {
      benchmarkRanToday = true;
    }
  }
  const normalizedLatestBenchmark = normalizeYmd(latestCompatibleBenchmarkDate, timezone);
  const daysSinceLatestBenchmark = normalizedToday && normalizedLatestBenchmark
    ? Math.floor((ymdToUTC(normalizedToday) - ymdToUTC(normalizedLatestBenchmark)) / 86400000)
    : null;
  const benchmark = {
    compatibleCount: compatibleBenchmarkCount,
    latestDate: normalizedLatestBenchmark,
    daysSinceLatest: daysSinceLatestBenchmark,
    ranToday: benchmarkRanToday,
  };
  const memoryItems = await getMemoryItems();
  const learnDecksLoaded = Array.isArray(learnDecks);
  const learnEnabled = isRecDrillRunnable(config, 'learn', 'learn-cards');
  const learnInSession = !Array.isArray(config?.sessionModules) || config.sessionModules.includes('learn');
  const dueLearnCards = learnEnabled && learnDecksLoaded
    ? learnDecks.reduce((sum, deck) => sum + deck.dueCount, 0)
    : 0;
  const showLearnSetup = learnEnabled && learnInSession && learnDecksLoaded && learnDecks.length === 0;
  const cognitiveInSession = !Array.isArray(config?.sessionModules) || config.sessionModules.includes('cognitive');
  const showExecutiveControlOptIn = config?.cognitive?.enabled !== false
    && cognitiveInSession
    && isTopicEnabled(config, 'cognitive')
    && EXECUTIVE_CONTROL_TYPES.every((type) => config?.cognitive?.drillTypes?.[type]?.enabled === false);

  const reservedMemory = memoryItems
    .filter(item =>
      isRecDrillRunnable(config, 'memory', memoryDrillType(item.id), item.id)
      && (isMemoryItemDue(item, atDate) || practicedToday.memoryItemIds.has(item.id))
    )
    .sort((a, b) => a.id.localeCompare(b.id))
    .map(item => ({
      id: `memory-due:${item.id}`,
      kind: 'memory-due',
      title: `Review "${item.title}"`,
      detail: 'Due for spaced-repetition practice',
      memoryItemId: item.id,
      drillType: memoryDrillType(item.id),
      deepLink: memoryPracticeDeepLink(item.id),
      practicedToday: practicedToday.memoryItemIds.has(item.id),
    }));

  const reservedLearn = (dueLearnCards > 0 || (learnEnabled && learnDecksLoaded && learnDecks.length > 0 && practicedToday.drillTypes.has('learn-cards')))
    ? [{
      id: 'learn-due',
      kind: 'learn-due',
      title: 'Practice your Learn cards',
      detail: dueLearnCards > 0
        ? `${dueLearnCards} card${dueLearnCards === 1 ? '' : 's'} due for recall`
        : 'Recall practice on your own cards',
      drillType: 'learn-cards',
      deepLink: '/post/launcher',
      practicedToday: practicedToday.drillTypes.has('learn-cards'),
    }]
    : [];

  const wasReviewedToday = (review) => (
    (Boolean(review?.lastReviewedAt) && recordDayKey({ date: review.lastReviewedAt }, timezone) === todayStr)
    || (Boolean(review?.skillId) && Boolean(practicedToday.reviewedSkillIds?.has(review.skillId)))
  );

  // Determine whether a skill review entered today as `needs-refresh` so
  // completing a refresh rep today (which flips `status` to `fresh` and
  // advances `nextReviewAt`) preserves its start-of-day urgency rank and
  // slot-cap contribution instead of swapping other reviews or variety drills
  // into today's fixed slots.
  const wasNeedsRefreshAtStartOfDay = (review) => {
    const history = Array.isArray(review?.reviewHistory) ? review.reviewHistory : [];
    const firstTodayIdx = history.findIndex(
      h => Boolean(h?.date) && recordDayKey({ date: h.date }, timezone) === todayStr,
    );
    if (firstTodayIdx === -1) {
      return review?.status === 'needs-refresh';
    }
    const firstToday = history[firstTodayIdx];
    if (firstToday?.refresh === true) return true;
    if (typeof firstToday?.intervalDays === 'number' && Number.isFinite(firstToday.intervalDays)) {
      return firstToday.intervalDays < REVIEW_INTERVALS_DAYS[0] - 0.5;
    }
    if (Number.isInteger(firstToday?.stage) && firstToday.stage >= 0) return false;
    if (firstTodayIdx > 0) return history[firstTodayIdx - 1]?.passed === false;
    return false;
  };

  const eligibleSkillReviews = reviewSchedule
    .filter(review => (
      review.kind !== 'memory'
      && isRecDrillRunnable(config, recModuleForDrillType(review.drillType, 'cognitive'), review.drillType)
      && (isReviewDue(review, atDate) || wasReviewedToday(review))
    ))
    .sort((a, b) => (
      (wasNeedsRefreshAtStartOfDay(a) ? 0 : 1) - (wasNeedsRefreshAtStartOfDay(b) ? 0 : 1)
      || String(a.skillId || '').localeCompare(String(b.skillId || ''))
    ));

  const urgentNeedsRefreshCount = eligibleSkillReviews
    .filter(wasNeedsRefreshAtStartOfDay)
    .length;

  const reservedSkillReviews = eligibleSkillReviews.map(review => ({
    id: `skill-review:${review.skillId}`,
    kind: 'skill-review',
    title: `Re-verify ${review.label}`,
    detail: review.status === 'needs-refresh'
      ? 'Needs a refresh — last review slipped'
      : 'Maintenance rep due',
    deepLink: '/post/launcher',
    drillType: review.drillType || null,
    practicedToday: wasReviewedToday(review),
  }));

  const reservedPool = [...orderDueRecallItems(reservedMemory, reservedLearn, todayStr), ...reservedSkillReviews];
  const dailyPool = POST_TOPICS.filter(topic => !['memory', 'learn'].includes(topic.module)).flatMap(topic =>
    topic.drillTypes.filter(type => isRecDrillRunnable(config, topic.module || topic.id, type)).map(type => ({
      id: `daily:${type}`, kind: 'daily-mix',
      title: type.replace(/-/g, ' ').replace(/\b\w/g, c => c.toUpperCase()),
      detail: "Today's challenge mix", drillType: type,
      deepLink: topic.id === 'morse' ? `/post/morse/${type.replace('morse-', '')}` : '/post/launcher',
      practicedToday: practicedToday.drillTypes.has(type),
    })));

  const effectiveLimit = Math.max(1, limit);
  const windowLimit = effectiveLimit === 1 ? RECOMMENDATION_LIMIT : Math.min(RECOMMENDATION_LIMIT, effectiveLimit);
  // Reserve trailing slots for optional setup prompts behind runnable daily
  // challenges, never displacing the top runnable drill when limit is 1.
  const reserveLearnSetup = showLearnSetup && effectiveLimit > 1;
  const reserveExecutiveControlOptIn = showExecutiveControlOptIn
    && (effectiveLimit > 2 || (effectiveLimit > 1 && !showLearnSetup));
  const reservedSetupSlots = Number(reserveLearnSetup) + Number(reserveExecutiveControlOptIn);
  const dailyMixLimit = Math.max(1, windowLimit - reservedSetupSlots);

  const reservedDrillTypes = new Set(reservedPool.slice(0, dailyMixLimit).map(rec => rec.drillType).filter(Boolean));
  const hasRunnableVariety = dailyPool.some(rec => !reservedDrillTypes.has(rec.drillType));
  const urgentScheduledCount = reservedMemory.length + reservedLearn.length + urgentNeedsRefreshCount;
  // Guarantee at least 1 variety drill when 3+ slots are requested (or when
  // limit=1 reads the head of the 5-slot daily routine) and runnable variety
  // drills exist, unless all slots are needed by due memory or overdue
  // needs-refresh reviews.
  const reserveVarietySlot = hasRunnableVariety && dailyMixLimit >= 2 && (effectiveLimit === 1 || effectiveLimit >= 3);
  const reservedLimit = reserveVarietySlot
    ? Math.min(dailyMixLimit, Math.max(dailyMixLimit - 1, urgentScheduledCount))
    : dailyMixLimit;

  const selectedReserved = reservedPool.slice(0, reservedLimit);
  const selectedReservedDrillTypes = new Set(selectedReserved.map(rec => rec.drillType).filter(Boolean));
  const varietyPool = dailyPool.filter(rec => !selectedReservedDrillTypes.has(rec.drillType));
  const remainingSlots = Math.max(0, dailyMixLimit - selectedReserved.length);
  const selectedVariety = shuffleForDay(varietyPool.sort((a, b) => a.id.localeCompare(b.id)), todayStr)
    .slice(0, remainingSlots);

  const dailyMix = [...selectedReserved, ...selectedVariety]
    .sort((a, b) => Number(a.practicedToday) - Number(b.practicedToday));
  if (showLearnSetup) {
    dailyMix.push({
      id: 'daily:learn-setup',
      kind: 'learn-setup',
      title: 'Set up Learn Cards',
      detail: 'Pick a starter deck or add your own cards',
      drillType: null,
      deepLink: '/post/learn',
      practicedToday: false,
    });
  }
  if (showExecutiveControlOptIn) {
    dailyMix.push({
      id: 'daily:executive-control-setup',
      kind: 'executive-control-setup',
      title: 'Enable executive-control drills',
      detail: 'Add Task Switching, Go / No-Go, and Flanker to cognitive practice',
      drillType: null,
      deepLink: '/post/config?tab=cognitive',
      practicedToday: false,
    });
  }
  const dailyRecommendations = dailyMix
    .slice(0, effectiveLimit)
    .map((rec, priority) => ({ ...rec, priority }));

  return {
    dailyRecommendations,
    recommendations: composePostRecommendations({
      dueMemoryItems: enabledDueMemoryItems,
      dueLearnCards,
      dueReviews: enabledDueReviews,
      benchmark,
      weakestSkill,
      stalled,
      hasHistory: sessions.length > 0,
      practicedToday: { ...practicedToday, completedBenchmark: benchmarkRanToday },
      dayKey: todayStr,
      limit,
    }),
    // The client's Quick-session composer rotates its own domain picks off the
    // same window and day key, so both surfaces agree on what counts as
    // "already practiced lately". Sets are serialized as arrays for JSON.
    recentPractice: {
      dayKey: recentPractice.dayKey,
      drillTypes: [...recentPractice.drillTypes],
      memoryItemIds: [...recentPractice.memoryItemIds],
    },
  };
}
