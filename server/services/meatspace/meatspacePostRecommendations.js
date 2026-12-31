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
  BENCHMARK_CADENCE_DAYS,
  recModuleForDrillType,
  weakestSkillsFromStats,
  stalledProgressions,
  formatStalledProgressionTitle,
  formatStalledProgressionDetail,
  isRecDrillRunnable,
  isRecDrillProgressive,
  orderDueRecallItems,
  buildLearnDueRec,
  buildLearnNewRec,
  practicedTodayFromActivity,
  memoryPracticeDeepLink,
  memoryDrillType,
  recentPracticeFromActivity,
} from './postRecommendations.js';
import { getPostStats } from './meatspacePostStats.js';
import { dayRotationIndex, orderByRecencyRotation, shuffleForDay } from '../../lib/post/postRotation.js';
import { MASTERY_DEFAULTS } from '../../lib/post/postMultiplicationLadder.js';
import { EXECUTIVE_CONTROL_TYPES } from '../../lib/post/postDrillTypes.js';
import { POST_TOPICS, isBenchmarkEnabled, isMemoryItemEnabled, isTopicEnabled } from '../../lib/post/postTopics.js';
import { getMemoryItems, isMemoryItemDue } from './meatspacePostMemory.js';
import { listLearnDecks } from './meatspacePostLearn.js';
import { getReviewSchedule, isReviewDue, REVIEW_INTERVALS_DAYS } from './meatspacePostReview.js';
import { getMorseProgress, MAX_KOCH_LEVEL } from './meatspacePostMorse.js';
import { todayInTimezone } from '../../lib/timezone.js';
import { scrubHomePath } from '../../lib/homePath.js';
import { normalizeYmd, recordDayKey, ymdToUTC } from '../../lib/post/postStreak.js';
import { getUserTimezone } from '../userTimezone.js';
import { filterPostEvidenceHistory, loadPostHistory } from './postSessionHistory.js';
import { benchmarkCompatibility } from './postBenchmark.js';

const DRILL_LABEL = (type) =>
  String(type || '').replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());

const SEVERE_WEAK_SKILL_ACCURACY_THRESHOLD = 0.7;

export async function getPostRecommendations({ limit = RECOMMENDATION_LIMIT, history } = {}) {
  const postHistory = history ?? await loadPostHistory();
  const evidenceHistory = filterPostEvidenceHistory(postHistory);
  const atDate = new Date();
  const [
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
      console.log(`⚠️ POST recommendations: Learn cards unavailable (${scrubHomePath(error?.message || String(error))})`);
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
  const orderedWeakest = orderByRecencyRotation(runnableWeakest, {
    dayKey: recentPractice.dayKey,
    isRecent: (skill) => practicedRecently(skill.type),
    // Accuracy IS the priority here — rotation only breaks ties between drills
    // the user is equally weak at, so a genuinely weaker skill still leads.
    rank: (skill) => skill.accuracy,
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
  // Prioritize stalled ladders closest to advancement using unit-normalized
  // `remainingRatio` while rotating recently practiced drills and ties by local day.
  const stalled = orderByRecencyRotation(runnableStalled, {
    dayKey: recentPractice.dayKey,
    isRecent: (stall) => practicedRecently(stall.drillType),
    rank: (stall) => (typeof stall.remainingRatio === 'number'
      ? stall.remainingRatio
      : Number.MAX_SAFE_INTEGER),
  });

  // Build the unified daily set with reserved leading slots for scheduled items
  // (memory-due, learn-due, skill-review), followed by progression signals
  // (stalled ladders closest to advancement and weakest skill), optional
  // benchmark check-ins, and remaining day-shuffled variety. Keep scheduled
  // items practiced today inside the reserved pool so completion demotes them
  // via `practicedToday` sorting instead of swapping new drills into the day's
  // fixed slots.
  const practicedToday = practicedTodayFromActivity(sessions, training, todayStr, timezone);

  let compatibleBenchmarkCount = 0;
  let latestCompatibleBenchmarkDate = null;
  let benchmarkRanToday = false;
  let compatibleBeforeTodayCount = 0;
  let latestCompatibleBeforeTodayDate = null;
  const normalizedToday = normalizeYmd(todayStr, timezone);
  for (const session of sessions || []) {
    if (benchmarkCompatibility(session) !== 'compatible') continue;
    compatibleBenchmarkCount += 1;
    const dayKey = recordDayKey(session, timezone);
    if (!dayKey) {
      compatibleBeforeTodayCount += 1;
      continue;
    }
    if (!latestCompatibleBenchmarkDate || dayKey > latestCompatibleBenchmarkDate) {
      latestCompatibleBenchmarkDate = dayKey;
    }
    if (normalizedToday && dayKey === normalizedToday) {
      benchmarkRanToday = true;
    } else if (!normalizedToday || dayKey < normalizedToday) {
      compatibleBeforeTodayCount += 1;
      if (!latestCompatibleBeforeTodayDate || dayKey > latestCompatibleBeforeTodayDate) {
        latestCompatibleBeforeTodayDate = dayKey;
      }
    }
  }
  const normalizedLatestBenchmark = normalizeYmd(latestCompatibleBenchmarkDate, timezone);
  const daysSinceLatestBenchmark = normalizedToday && normalizedLatestBenchmark
    ? Math.floor((ymdToUTC(normalizedToday) - ymdToUTC(normalizedLatestBenchmark)) / 86400000)
    : null;
  const normalizedLatestBeforeToday = normalizeYmd(latestCompatibleBeforeTodayDate, timezone);
  const daysSinceLatestBeforeToday = normalizedToday && normalizedLatestBeforeToday
    ? Math.floor((ymdToUTC(normalizedToday) - ymdToUTC(normalizedLatestBeforeToday)) / 86400000)
    : null;
  const benchmark = {
    compatibleCount: compatibleBenchmarkCount,
    latestDate: normalizedLatestBenchmark,
    daysSinceLatest: daysSinceLatestBenchmark,
    ranToday: benchmarkRanToday,
  };
  const benchmarkDue = compatibleBenchmarkCount === 0
    || (compatibleBenchmarkCount > 0 && daysSinceLatestBenchmark != null && daysSinceLatestBenchmark >= BENCHMARK_CADENCE_DAYS);
  // Preserve a benchmark that was due when the local day began as a completed
  // (`practicedToday: true`) row in today's fixed daily set after completion,
  // while `benchmark.due` flips to false for the standalone CTA.
  const benchmarkWasDueAtStartOfDay = compatibleBeforeTodayCount === 0
    || (compatibleBeforeTodayCount > 0 && daysSinceLatestBeforeToday != null && daysSinceLatestBeforeToday >= BENCHMARK_CADENCE_DAYS);
  const benchmarkRunnable = isBenchmarkEnabled(config);
  const includeBenchmarkRec = benchmarkRunnable
    && (benchmarkDue || (benchmarkRanToday && benchmarkWasDueAtStartOfDay));
  const isBaselineBenchmark = benchmarkDue
    ? compatibleBenchmarkCount === 0
    : compatibleBeforeTodayCount === 0;
  const benchmarkCadenceDays = benchmarkDue
    ? daysSinceLatestBenchmark
    : daysSinceLatestBeforeToday;
  const benchmarkRec = includeBenchmarkRec
    ? {
      id: 'benchmark:foundation',
      kind: 'benchmark-due',
      title: isBaselineBenchmark ? 'Run baseline benchmark' : 'Run benchmark check-in',
      detail: isBaselineBenchmark
        ? 'Optional two-drill fixed battery to set your baseline score'
        : `Optional ${BENCHMARK_CADENCE_DAYS}-day check-in — ${benchmarkCadenceDays} days since your last compatible run`,
      deepLink: '/post/launcher?start=benchmark',
      drillType: null,
      practicedToday: benchmarkRanToday,
    }
    : null;

  const memoryItems = await getMemoryItems();
  const learnDecksLoaded = Array.isArray(learnDecks);
  const learnEnabled = isRecDrillRunnable(config, 'learn', 'learn-cards');
  const learnInSession = !Array.isArray(config?.sessionModules) || config.sessionModules.includes('learn');
  const dueLearnCards = learnEnabled && learnDecksLoaded
    ? learnDecks.reduce((sum, deck) => sum + (deck.dueCount || 0), 0)
    : 0;
  const newLearnCards = learnEnabled && learnDecksLoaded
    ? learnDecks.reduce((sum, deck) => sum + (deck.newCount || 0), 0)
    : 0;
  const newLearnRemainingToday = learnEnabled && learnDecksLoaded && learnDecks.length > 0
    ? Math.min(newLearnCards, learnDecks[0].newRemainingToday ?? 0)
    : 0;
  const showLearnSetup = learnEnabled && learnInSession && learnDecksLoaded && learnDecks.length === 0;
  const cognitiveInSession = !Array.isArray(config?.sessionModules) || config.sessionModules.includes('cognitive');
  const showExecutiveControlOptIn = config?.cognitive?.enabled !== false
    && cognitiveInSession
    && isTopicEnabled(config, 'cognitive')
    && EXECUTIVE_CONTROL_TYPES.every((type) => config?.cognitive?.drillTypes?.[type]?.enabled === false);

  const memoryEnabled = isTopicEnabled(config, 'memory') && config?.memory?.enabled !== false;
  const reservedMemory = memoryEnabled
    ? memoryItems
      .filter(item =>
        isMemoryItemEnabled(config, item.id)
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
      }))
    : [];

  const reservedLearn = dueLearnCards > 0
    ? [{
      ...buildLearnDueRec(dueLearnCards),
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
      title: DRILL_LABEL(type),
      detail: "Today's challenge mix", drillType: type,
      deepLink: topic.id === 'morse' ? `/post/morse/${type.replace('morse-', '')}` : '/post/launcher',
      practicedToday: practicedToday.drillTypes.has(type),
    })));
  if (dueLearnCards === 0 && newLearnRemainingToday > 0) {
    dailyPool.push({
      ...buildLearnNewRec(newLearnRemainingToday),
      practicedToday: practicedToday.drillTypes.has('learn-cards'),
    });
  }

  const effectiveLimit = Math.max(1, limit);
  const windowLimit = effectiveLimit === 1 ? RECOMMENDATION_LIMIT : effectiveLimit;
  const urgentScheduledCount = reservedMemory.length + reservedLearn.length + urgentNeedsRefreshCount;
  const nonUrgentCapacity = Math.max(0, windowLimit - urgentScheduledCount);
  // Reserve trailing slots for optional setup prompts behind runnable daily
  // challenges, never displacing the top runnable drill when limit is 1 or
  // displacing urgent due recall items. When limit >= 5 and at least one
  // non-urgent slot exists, guarantee one trailing slot for the opt-in
  // executive-control pack so active learners still discover it.
  const reserveLearnSetup = showLearnSetup && effectiveLimit > 1;
  const reserveExecutiveControlOptIn = showExecutiveControlOptIn
    && (effectiveLimit > 2 || (effectiveLimit > 1 && !showLearnSetup));
  const guaranteeExecutiveControlOptIn = showExecutiveControlOptIn
    && effectiveLimit >= RECOMMENDATION_LIMIT
    && nonUrgentCapacity >= 1;
  const baseSetupSlots = Math.min(
    nonUrgentCapacity,
    Number(reserveLearnSetup) + Number(reserveExecutiveControlOptIn),
  );
  const reservedPoolDrillTypes = new Set(reservedPool.map((rec) => rec.drillType).filter(Boolean));
  const preliminaryWeakest = orderedWeakest.find((skill) => !reservedPoolDrillTypes.has(skill.type))
    || orderedWeakest[0]
    || null;
  const uniqueProgressionTypes = new Set([
    ...stalled.map((stall) => stall.drillType),
    ...(preliminaryWeakest ? [preliminaryWeakest.type] : []),
  ]);
  const progressionSignalCount = Math.min(2, uniqueProgressionTypes.size);
  const minActiveForProgression = progressionSignalCount
    + (benchmarkRec ? 1 : 0)
    + (dailyPool.length > 0 ? 1 : 0);
  const availableSetupSlots = progressionSignalCount > 0
    ? Math.min(baseSetupSlots, Math.max(0, windowLimit - reservedPool.length - minActiveForProgression))
    : baseSetupSlots;
  const reservedSetupSlots = guaranteeExecutiveControlOptIn
    ? Math.max(1, availableSetupSlots)
    : availableSetupSlots;
  const dailyMixLimit = Math.max(1, windowLimit - reservedSetupSlots);

  const reservedDrillTypes = new Set(reservedPool.slice(0, dailyMixLimit).map(rec => rec.drillType).filter(Boolean));
  const hasRunnableVariety = dailyPool.some(rec => !reservedDrillTypes.has(rec.drillType));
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

  const weakestSkill = orderedWeakest.find((skill) => !selectedReservedDrillTypes.has(skill.type)) || null;
  const weakestAccuracyPct = weakestSkill ? Math.round((weakestSkill.accuracy || 0) * 100) : null;
  const stalledRecs = stalled
    .filter((stall) => !selectedReservedDrillTypes.has(stall.drillType))
    .map((stall) => {
      const baseDetail = formatStalledProgressionDetail(stall);
      const isAlsoWeakest = Boolean(weakestSkill && stall.drillType === weakestSkill.type);
      return {
        id: `stalled:${stall.drillType}`,
        kind: 'stalled-progression',
        title: formatStalledProgressionTitle(stall),
        detail: isAlsoWeakest
          ? `${baseDetail} · Weakest skill lately (${weakestAccuracyPct}% accuracy)`
          : baseDetail,
        deepLink: stall.deepLink,
        drillType: stall.drillType,
        practicedToday: practicedToday.drillTypes.has(stall.drillType),
      };
    });
  const stalledDrillTypes = new Set(stalledRecs.map((rec) => rec.drillType));
  const weakestSkillRec = weakestSkill
    && !stalledDrillTypes.has(weakestSkill.type)
    ? {
      id: `weak-skill:${weakestSkill.key}`,
      kind: 'weak-skill',
      title: `Shore up ${DRILL_LABEL(weakestSkill.type)}`,
      detail: `Weakest skill lately — ${weakestAccuracyPct}% accuracy`,
      deepLink: weakestSkill.deepLink || '/post/launcher',
      drillType: weakestSkill.type,
      practicedToday: practicedToday.drillTypes.has(weakestSkill.type),
    }
    : null;
  const mergedWeakestStalled = weakestSkill && stalledDrillTypes.has(weakestSkill.type)
    ? stalledRecs.find((rec) => rec.drillType === weakestSkill.type)
    : null;

  const hasProgressionSignals = stalledRecs.length > 0 || Boolean(weakestSkillRec);
  const afterReservedSlots = Math.max(0, dailyMixLimit - selectedReserved.length);
  const minVarietySlots = (reserveVarietySlot && afterReservedSlots >= 1 && urgentScheduledCount < dailyMixLimit) ? 1 : 0;
  const signalCapacity = Math.max(0, afterReservedSlots - minVarietySlots);
  const benchmarkSlots = (benchmarkRec && signalCapacity >= 1 && (!hasProgressionSignals || signalCapacity >= 2)) ? 1 : 0;
  const progressionSlots = Math.max(0, signalCapacity - benchmarkSlots);

  const weakestCandidate = weakestSkillRec || mergedWeakestStalled;
  const isDistinctWeakest = Boolean(
    weakestCandidate
    && stalledRecs[0]
    && weakestCandidate.drillType !== stalledRecs[0].drillType,
  );
  // Under single-slot contention, prioritize severe weak drills (<70% accuracy)
  // ahead of stalled ladders and alternate moderately weak drills by local day
  // parity so neither signal starves. Multi-slot ordering stays stalled-first.
  const prioritizeWeakest = progressionSlots === 1
    && isDistinctWeakest
    && (
      (typeof weakestSkill?.accuracy === 'number' && weakestSkill.accuracy < SEVERE_WEAK_SKILL_ACCURACY_THRESHOLD)
      || dayRotationIndex(todayStr, 2) === 1
    );
  // Deduplicate progression entries by drillType so one drill (e.g. both
  // weakest skill and a stalled ladder) never consumes two daily slots.
  const progressionCandidates = prioritizeWeakest
    ? [weakestCandidate, stalledRecs[0], ...stalledRecs.slice(1)]
    : [stalledRecs[0], weakestCandidate, ...stalledRecs.slice(1)];
  const progressionPool = [];
  const seenProgressionTypes = new Set();
  for (const rec of progressionCandidates) {
    if (!rec || (rec.drillType && seenProgressionTypes.has(rec.drillType))) continue;
    if (rec.drillType) seenProgressionTypes.add(rec.drillType);
    progressionPool.push(rec);
  }

  const selectedProgression = progressionPool.slice(0, progressionSlots);
  const selectedBenchmark = benchmarkSlots > 0 ? [benchmarkRec] : [];
  const selectedDrillTypes = new Set(
    [...selectedReserved, ...selectedProgression].map(rec => rec.drillType).filter(Boolean),
  );
  const varietyPool = dailyPool.filter(rec => !selectedDrillTypes.has(rec.drillType));
  const remainingSlots = Math.max(
    0,
    dailyMixLimit - selectedReserved.length - selectedProgression.length - selectedBenchmark.length,
  );
  const selectedVariety = shuffleForDay(varietyPool.sort((a, b) => a.id.localeCompare(b.id)), todayStr)
    .slice(0, remainingSlots);

  const dailyMix = [...selectedReserved, ...selectedProgression, ...selectedBenchmark, ...selectedVariety]
    .sort((a, b) => Number(a.practicedToday) - Number(b.practicedToday));
  const learnSetupCard = showLearnSetup
    ? {
      id: 'daily:learn-setup',
      kind: 'learn-setup',
      title: 'Set up Learn Cards',
      detail: 'Pick a starter deck or add your own cards',
      drillType: null,
      deepLink: '/post/learn',
      practicedToday: false,
    }
    : null;
  const executiveControlSetupCard = showExecutiveControlOptIn
    ? {
      id: 'daily:executive-control-setup',
      kind: 'executive-control-setup',
      title: 'Enable executive-control drills',
      detail: 'Add Task Switching, Go / No-Go, and Flanker to cognitive practice',
      drillType: null,
      deepLink: '/post/config?tab=cognitive',
      practicedToday: false,
    }
    : null;
  const trailingSetupSlots = Math.max(0, effectiveLimit - dailyMix.length);
  if (guaranteeExecutiveControlOptIn && learnSetupCard && trailingSetupSlots === 1) {
    dailyMix.push(executiveControlSetupCard);
  } else {
    if (learnSetupCard) dailyMix.push(learnSetupCard);
    if (executiveControlSetupCard) dailyMix.push(executiveControlSetupCard);
  }
  const recommendations = dailyMix
    .slice(0, effectiveLimit)
    .map((rec, priority) => ({ ...rec, priority }));

  return {
    dailyRecommendations: recommendations,
    recommendations,
    benchmark: {
      ...benchmark,
      due: benchmarkDue && benchmarkRunnable,
    },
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
