/**
 * POST "what to practice next" orchestration.
 *
 * Collects current settings, practice history, review schedules, and progress
 * for the recommendation rules.
 */
import { getPostConfig } from './postConfig.js';
import { getMultiplicationProgress, getPowersProgress, getCognitiveProgress } from './postProgress.js';
import {
  RECOMMENDATION_LIMIT,
  recModuleForDrillType,
  weakestSkillsFromStats,
  stalledProgressions,
  isRecDrillRunnable,
  memoryItemIdFromReview,
  composePostRecommendations,
  practicedTodayFromActivity,
  memoryPracticeDeepLink,
  recentPracticeFromActivity,
} from './postRecommendations.js';
import { getPostStats } from './meatspacePostStats.js';
import { orderByRecencyRotation, shuffleForDay } from '../../lib/post/postRotation.js';
import { MASTERY_DEFAULTS } from '../../lib/post/postMultiplicationLadder.js';
import { EXECUTIVE_CONTROL_TYPES } from '../../lib/post/postDrillTypes.js';
import { POST_TOPICS, isMemoryItemEnabled, isTopicEnabled } from '../../lib/post/postTopics.js';
import { getDueMemoryItems, getMemoryItems, isMemoryItemDue } from './meatspacePostMemory.js';
import { listLearnDecks } from './meatspacePostLearn.js';
import { getDueReviews } from './meatspacePostReview.js';
import { getMorseProgress, MAX_KOCH_LEVEL } from './meatspacePostMorse.js';
import { todayInTimezone } from '../../lib/timezone.js';
import { getUserTimezone } from '../userTimezone.js';
import { loadPostHistory } from './postSessionHistory.js';
import { benchmarkCompatibility } from './postBenchmark.js';
import { normalizeYmd, recordDayKey, ymdToUTC } from '../../lib/post/postStreak.js';

export async function getPostRecommendations({ limit = RECOMMENDATION_LIMIT, history } = {}) {
  const postHistory = history ?? await loadPostHistory();
  const atDate = new Date();
  const [dueMemoryItems, dueReviews, stats, mulProgress, powersProgress, cogProgress, morse, sessions, config, training, timezone, learnDecks] = await Promise.all([
    getDueMemoryItems(),
    getDueReviews(new Date(), Infinity),
    getPostStats(MASTERY_DEFAULTS.windowDays, postHistory),
    getMultiplicationProgress(postHistory),
    getPowersProgress(postHistory),
    getCognitiveProgress(postHistory),
    getMorseProgress(MASTERY_DEFAULTS.windowDays),
    postHistory.sessions,
    getPostConfig(),
    postHistory.training,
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
  const runnableStalled = stalledProgressions(mulProgress, powersProgress, cogProgress, {
    kochLevel: morse?.kochLevel,
    kochLevelSet: morse?.kochLevelSet,
    maxKochLevel: MAX_KOCH_LEVEL,
  }).filter((stall) => isRecDrillRunnable(config, recModuleForDrillType(stall.drillType, 'cognitive'), stall.drillType));
  // Every stalled ladder is equally "N reps from the next rung", so this tier
  // has no intrinsic priority — it used to resolve to ladder-construction order
  // and pin one drill. Recency first, then a day rotation across the rest.
  const stalled = orderByRecencyRotation(runnableStalled, {
    dayKey: recentPractice.dayKey,
    isRecent: (stall) => practicedRecently(stall.drillType),
  });

  // Build the daily set independently of mastery signals. Keep items practiced
  // today in the pool after their due date advances, so completion cannot swap
  // another challenge into the day's fixed five slots.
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
  const dailyPool = POST_TOPICS.filter(topic => !['memory', 'learn'].includes(topic.module)).flatMap(topic =>
    topic.drillTypes.filter(type => isRecDrillRunnable(config, topic.module || topic.id, type)).map(type => ({
      id: `daily:${type}`, kind: 'daily-mix',
      title: type.replace(/-/g, ' ').replace(/\b\w/g, c => c.toUpperCase()),
      detail: "Today's challenge mix", drillType: type,
      deepLink: topic.id === 'morse' ? `/post/morse/${type.replace('morse-', '')}` : '/post/launcher',
      practicedToday: practicedToday.drillTypes.has(type),
    })));
  dailyPool.push(...memoryItems.filter(item =>
    isRecDrillRunnable(config, 'memory', item.id === 'elements-song' ? 'memory-element-flash' : 'memory-sequence', item.id)
    && (isMemoryItemDue(item, atDate) || practicedToday.memoryItemIds.has(item.id))
  ).map(item => ({
    id: `daily:memory:${item.id}`, kind: 'daily-mix', title: `Practice "${item.title}"`,
    detail: 'Spaced-repetition practice', memoryItemId: item.id, drillType: null,
    deepLink: memoryPracticeDeepLink(item.id),
    practicedToday: practicedToday.memoryItemIds.has(item.id),
  })));
  if (dueLearnCards > 0 || (learnDecksLoaded && learnDecks.length > 0 && practicedToday.drillTypes.has('learn-cards'))) {
    dailyPool.push({
      id: 'daily:learn-cards', kind: 'daily-mix', title: 'Learn Cards', detail: 'Recall practice on your own cards',
      drillType: 'learn-cards', deepLink: '/post/learn', practicedToday: practicedToday.drillTypes.has('learn-cards'),
    });
  }
  const effectiveLimit = Math.max(1, limit);
  // Reserve trailing slots for optional setup prompts behind runnable daily
  // challenges, never displacing the top runnable drill when limit is 1.
  const reserveLearnSetup = showLearnSetup && effectiveLimit > 1;
  const reserveExecutiveControlOptIn = showExecutiveControlOptIn
    && (effectiveLimit > 2 || (effectiveLimit > 1 && !showLearnSetup));
  const reservedSetupSlots = Number(reserveLearnSetup) + Number(reserveExecutiveControlOptIn);
  const dailyMixLimit = reservedSetupSlots > 0
    ? Math.min(RECOMMENDATION_LIMIT, effectiveLimit) - reservedSetupSlots
    : RECOMMENDATION_LIMIT;
  const dailyMix = shuffleForDay(dailyPool.sort((a, b) => a.id.localeCompare(b.id)), todayStr)
    .slice(0, dailyMixLimit)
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
      deepLink: '/post/config',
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
