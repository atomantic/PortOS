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
import {
  COGNITIVE_DRILL_TYPES,
  LEARN_DRILL_TYPES,
  LLM_DRILL_TYPES,
  MATH_DRILL_TYPES,
  MEMORY_DRILL_TYPES,
  MEMORY_PRACTICE_DRILL_TYPES,
  POST_BENCHMARK_DOMAINS,
  POST_BUILTIN_DOMAINS,
  RHETORIC_DRILL_TYPES,
} from '../../lib/post/postDrillTypes.js';
import { MORSE_DRILL_TYPES } from '../../lib/morseModes.js';
import { MATH_LADDER_TYPES } from '../../lib/post/postMathLadder.js';
import { COGNITIVE_LADDER_TYPES } from '../../lib/post/postProgression.js';
import {
  isBenchmarkEnabled,
  isCognitiveEnabled,
  isMemoryItemEnabled,
  isMemoryPracticeEnabled,
  isMentalMathEnabled,
  isTopicEnabled,
  resolveTopicForDrillType,
} from '../../lib/post/postTopics.js';

export const PORTOS_METRICS_SCHEMA = 'portos.metrics';
// Bump when a field changes meaning or is removed; adding a field is compatible.
export const PORTOS_METRICS_VERSION = 2;
export const PORTOS_METRICS_SERIES_DAYS = 30;
// Score trend compares the most recent two weeks with the two weeks before.
const TREND_WINDOW_DAYS = 14;

// Strict enum allowlists so free-text or unexpected keys can never enter the report.
const BUILTIN_DOMAIN_TYPES = new Set([
  'mental-math',
  'llm-drills',
  'cognitive',
  'memory',
  'learn',
  'morse',
  'rhetoric',
]);
const BUILTIN_DRILL_TYPES = new Set([
  ...MATH_DRILL_TYPES,
  ...LLM_DRILL_TYPES,
  ...COGNITIVE_DRILL_TYPES,
  ...LEARN_DRILL_TYPES,
  ...MEMORY_DRILL_TYPES,
  ...MEMORY_PRACTICE_DRILL_TYPES,
  ...MORSE_DRILL_TYPES,
  ...RHETORIC_DRILL_TYPES,
]);
const SORTED_MATH_LADDER_TYPES = [...MATH_LADDER_TYPES].sort();
const SORTED_COGNITIVE_LADDER_TYPES = [...COGNITIVE_LADDER_TYPES].sort();
const BUILTIN_DOMAIN_SET = new Set(POST_BUILTIN_DOMAINS);
const SKILL_REVIEW_INTERVALS_DAYS = [7, 30, 90];
const LEARN_INTERVALS_DAYS = [1, 3, 7, 30, 90];

const mean = (values) => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null);
const round = (value) => (value == null ? null : Math.round(value));
const finite = (value) => typeof value === 'number' && Number.isFinite(value);
const nonNegInt = (value) => (finite(value) && value >= 0 ? Math.round(value) : 0);

function summarizeWindowScores(points, recentStart, priorStart, today) {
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
    recentScore,
    priorScore,
    change: recentScore != null && priorScore != null ? recentScore - priorScore : null,
    recentDays: recent.length,
  };
}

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
    .filter(([domain]) => BUILTIN_DOMAIN_TYPES.has(domain))
    .map(([domain, points]) => ({
      domain,
      ...summarizeWindowScores(points, recentStart, priorStart, today),
    }))
    .sort((a, b) => a.domain.localeCompare(b.domain));
}

/**
 * Per-drill score trend from the POST progress `byDrill` series, strictly
 * allowlisted by built-in drill type enums so arbitrary strings never leak.
 */
export function summarizeDrillTrends(byDrill, today) {
  if (!byDrill || typeof byDrill !== 'object' || typeof today !== 'string') return [];
  const recentStart = ymdShift(today, -(TREND_WINDOW_DAYS - 1));
  const priorStart = ymdShift(today, -(TREND_WINDOW_DAYS * 2 - 1));
  return Object.entries(byDrill)
    .filter(([drill]) => BUILTIN_DRILL_TYPES.has(drill))
    .map(([drill, points]) => ({
      drill,
      ...summarizeWindowScores(points, recentStart, priorStart, today),
    }))
    .sort((a, b) => a.drill.localeCompare(b.drill));
}

const isPostConfigUnavailable = (postConfig) => postConfig === null
  || (typeof postConfig === 'object' && postConfig.status === 'unavailable');
const hasReadablePostConfig = (postConfig) => Boolean(
  postConfig && typeof postConfig === 'object' && !isPostConfigUnavailable(postConfig),
);
const isLadderEnabled = (postConfig, sectionKey, drillType) => {
  const topic = resolveTopicForDrillType(drillType);
  if (topic && !isTopicEnabled(postConfig, topic.id)) return false;
  const section = postConfig?.[sectionKey];
  if (section?.enabled === false) return false;
  const drill = section?.drillTypes?.[drillType];
  return drill?.enabled !== false && drill?.progressive !== false;
};
const isLearnPracticeEnabled = (postConfig) => (
  isTopicEnabled(postConfig, 'learn')
  && postConfig?.learn?.enabled !== false
  && postConfig?.learn?.drillTypes?.['learn-cards']?.enabled !== false
);
const isMorseEnabled = (postConfig) => (
  isTopicEnabled(postConfig, 'morse')
  && postConfig?.morse?.enabled !== false
);
const isSkillReviewsEnabled = (postConfig) => (
  isMentalMathEnabled(postConfig) || isCognitiveEnabled(postConfig)
);
const isSkillReviewsDisabled = (postConfig) => (
  hasReadablePostConfig(postConfig) && !isSkillReviewsEnabled(postConfig)
);
const isAllSkillReviewsDisabled = (reviews, postConfig) => {
  if (!hasReadablePostConfig(postConfig) || !reviews || typeof reviews !== 'object') return false;
  const storedCount = finite(reviews.storedCount) ? nonNegInt(reviews.storedCount) : null;
  if (storedCount == null || storedCount <= 0) return false;
  const trackedCount = finite(reviews.trackedCount)
    ? nonNegInt(reviews.trackedCount)
    : Array.isArray(reviews.skills)
      ? reviews.skills.length
      : null;
  return trackedCount === 0;
};
const isMemoryDisabled = (postConfig) => hasReadablePostConfig(postConfig) && !isMemoryPracticeEnabled(postConfig);
const isLearnDisabled = (postConfig) => hasReadablePostConfig(postConfig) && !isLearnPracticeEnabled(postConfig);
const isBenchmarkDisabled = (postConfig) => hasReadablePostConfig(postConfig) && !isBenchmarkEnabled(postConfig);
const filterEnabledMemoryItems = (memoryItems, postConfig) => (
  hasReadablePostConfig(postConfig)
    ? memoryItems.filter((item) => isMemoryItemEnabled(postConfig, item?.id))
    : memoryItems
);
const isAllMemoryItemsDisabled = (memoryItems, postConfig, storedCount) => {
  if (!Array.isArray(memoryItems)) return false;
  const enabledItems = filterEnabledMemoryItems(memoryItems, postConfig);
  const hasStoredItems = (finite(storedCount) && storedCount > 0) || memoryItems.length > 0;
  return enabledItems.length === 0 && hasStoredItems;
};

const pickLadderLevel = (entry, postConfig, sectionKey, drillType) => {
  const hasEntry = Boolean(entry && typeof entry === 'object' && !Array.isArray(entry));
  const base = hasEntry
    ? {
      level: finite(entry.level) ? entry.level : null,
      floorLevel: finite(entry.floorLevel) ? entry.floorLevel : null,
      ...(entry.recovery?.active ? { recovering: true } : {}),
    }
    : {
      level: null,
      floorLevel: null,
    };
  if (hasReadablePostConfig(postConfig) && !isLadderEnabled(postConfig, sectionKey, drillType)) {
    return {
      status: 'disabled',
      ...base,
    };
  }
  if (!hasEntry) {
    return {
      status: 'unavailable',
      reason: 'ladder-progress-unavailable',
      ...base,
    };
  }
  if (isPostConfigUnavailable(postConfig)) {
    return {
      status: 'unavailable',
      reason: postConfig?.reason || 'post-config-read-failed',
      ...base,
    };
  }
  if (hasReadablePostConfig(postConfig)) {
    return {
      status: 'ok',
      ...base,
    };
  }
  return base;
};

const pickMorseDifficulty = (entry, postConfig) => {
  if (entry === undefined) return null;
  const hasEntry = Boolean(entry && typeof entry === 'object');
  const base = hasEntry
    ? {
      level: finite(entry.level) ? entry.level : null,
      maxLevel: finite(entry.maxLevel) ? entry.maxLevel : null,
      levelSet: typeof entry.levelSet === 'boolean' ? entry.levelSet : null,
      ...(finite(entry.lastPracticedLevel) ? { lastPracticedLevel: entry.lastPracticedLevel } : {}),
    }
    : {
      level: null,
      maxLevel: null,
      levelSet: null,
    };
  if (hasReadablePostConfig(postConfig) && !isMorseEnabled(postConfig)) {
    return {
      status: 'disabled',
      ...base,
    };
  }
  if (!hasEntry) {
    return {
      status: 'unavailable',
      reason: 'morse-progress-read-failed',
      ...base,
    };
  }
  if (entry.status === 'unavailable') {
    return {
      status: 'unavailable',
      reason: entry.reason || 'historical-state-unavailable',
      ...base,
    };
  }
  if (isPostConfigUnavailable(postConfig)) {
    return {
      status: 'unavailable',
      reason: postConfig?.reason || 'post-config-read-failed',
      ...base,
    };
  }
  return {
    status: 'ok',
    ...base,
  };
};

/**
 * Current ladder levels and anti-demotion floors across multiplication,
 * powers, applied numeracy, numeric math ladders, laddered cognitive drills,
 * and Morse Koch progression.
 */
export function summarizeDifficulty(mastery, postConfig) {
  const mathLadders = {};
  const mathSource = mastery?.mathLadders && typeof mastery.mathLadders === 'object' && !Array.isArray(mastery.mathLadders)
    ? mastery.mathLadders
    : null;
  for (const type of SORTED_MATH_LADDER_TYPES) {
    mathLadders[type] = pickLadderLevel(mathSource?.[type], postConfig, 'mentalMath', type);
  }
  const cognitive = {};
  const cognitiveSource = mastery?.cognitive && typeof mastery.cognitive === 'object' && !Array.isArray(mastery.cognitive)
    ? mastery.cognitive
    : null;
  for (const type of SORTED_COGNITIVE_LADDER_TYPES) {
    cognitive[type] = pickLadderLevel(cognitiveSource?.[type], postConfig, 'cognitive', type);
  }
  return {
    multiplication: pickLadderLevel(mastery?.multiplication, postConfig, 'mentalMath', 'multiplication'),
    powers: pickLadderLevel(mastery?.powers, postConfig, 'mentalMath', 'powers'),
    appliedNumeracy: pickLadderLevel(mastery?.appliedNumeracy, postConfig, 'mentalMath', 'applied-numeracy'),
    mathLadders,
    cognitive,
    morse: pickMorseDifficulty(mastery?.morse, postConfig),
  };
}

/**
 * Multi-horizon recall rollup across skills ([7, 30, 90]d + state counts),
 * Learn cards ([1, 3, 7, 30, 90]d), and memory items (30d and 90d).
 * Unreadable sub-stores report `status: 'unavailable'` with an explicit reason;
 * disabled modules report `status: 'disabled'`; empty sample buckets report
 * `null` percentages rather than `0`.
 */
export function summarizeRecallHorizons(mastery, postConfig) {
  const configUnavailable = isPostConfigUnavailable(postConfig);
  const configUnavailableReason = postConfig?.reason || 'post-config-read-failed';
  const skillsDisabled = isSkillReviewsDisabled(postConfig);
  const learnDisabled = isLearnDisabled(postConfig);
  const memoryDisabled = isMemoryDisabled(postConfig);

  const reviews = mastery?.reviews;
  let skills;
  if (configUnavailable) {
    skills = { status: 'unavailable', reason: configUnavailableReason };
  } else if (skillsDisabled) {
    skills = { status: 'disabled' };
  } else if (reviews && typeof reviews === 'object') {
    if (reviews.status === 'unavailable') {
      skills = {
        status: 'unavailable',
        reason: reviews.reason || 'historical-state-unavailable',
        ...(finite(reviews.unreconstructableCount) ? { unreconstructableCount: nonNegInt(reviews.unreconstructableCount) } : {}),
      };
    } else if (isAllSkillReviewsDisabled(reviews, postConfig)) {
      skills = { status: 'disabled' };
    } else {
      const stages = SKILL_REVIEW_INTERVALS_DAYS.map((intervalDays) => {
        const stage = Array.isArray(reviews.stages)
          ? reviews.stages.find((entry) => entry?.intervalDays === intervalDays)
          : null;
        return {
          intervalDays,
          tracked: nonNegInt(stage?.tracked),
          due: nonNegInt(stage?.due),
          reviewsTaken: nonNegInt(stage?.reviewsTaken),
          reviewsPassed: nonNegInt(stage?.reviewsPassed),
          retentionPct: finite(stage?.retentionPct) ? round(stage.retentionPct) : null,
        };
      });
      const reviewsTaken = finite(reviews.reviewsTaken)
        ? nonNegInt(reviews.reviewsTaken)
        : stages.reduce((sum, stage) => sum + stage.reviewsTaken, 0);
      const reviewsPassed = finite(reviews.reviewsPassed)
        ? nonNegInt(reviews.reviewsPassed)
        : stages.reduce((sum, stage) => sum + stage.reviewsPassed, 0);
      const refreshTaken = nonNegInt(reviews.refresh?.reviewsTaken);
      const refreshPassed = nonNegInt(reviews.refresh?.reviewsPassed);
      const refreshRetentionPct = refreshTaken
        ? (finite(reviews.refresh?.retentionPct) ? round(reviews.refresh.retentionPct) : Math.round((refreshPassed / refreshTaken) * 100))
        : null;
      skills = {
        status: reviews.status === 'partial' ? 'partial' : 'ok',
        ...(reviews.status === 'partial'
          ? {
            reason: reviews.reason || 'truncated-review-history',
            ...(finite(reviews.unreconstructableCount) ? { unreconstructableCount: nonNegInt(reviews.unreconstructableCount) } : {}),
          }
          : {}),
        windowDays: finite(reviews.windowDays) ? reviews.windowDays : 90,
        trackedCount: nonNegInt(reviews.trackedCount),
        dueCount: nonNegInt(reviews.dueCount),
        reviewsTaken,
        reviewsPassed,
        retentionPct: finite(reviews.retentionPct) ? round(reviews.retentionPct) : null,
        states: {
          fresh: nonNegInt(reviews.states?.fresh),
          due: nonNegInt(reviews.states?.due),
          'needs-refresh': nonNegInt(reviews.states?.['needs-refresh']),
          permanent: nonNegInt(reviews.states?.permanent),
        },
        stages,
        refresh: {
          reviewsTaken: refreshTaken,
          reviewsPassed: refreshPassed,
          retentionPct: refreshRetentionPct,
        },
        unattributed: {
          reviewsTaken: nonNegInt(reviews.unattributed?.reviewsTaken),
          reviewsPassed: nonNegInt(reviews.unattributed?.reviewsPassed),
        },
      };
    }
  } else {
    skills = { status: 'unavailable', reason: 'review-schedule-read-failed' };
  }

  const newMaterial = mastery?.newMaterial;
  const learn = configUnavailable
    ? { status: 'unavailable', reason: configUnavailableReason }
    : learnDisabled
      ? { status: 'disabled' }
      : newMaterial && typeof newMaterial === 'object'
        ? newMaterial.status === 'unavailable'
          ? {
            status: 'unavailable',
            reason: newMaterial.reason || 'historical-state-unavailable',
            ...(finite(newMaterial.unreconstructableCount) ? { unreconstructableCount: nonNegInt(newMaterial.unreconstructableCount) } : {}),
          }
          : {
            status: newMaterial.status === 'partial' ? 'partial' : 'ok',
            ...(newMaterial.status === 'partial'
              ? {
                reason: newMaterial.reason || 'historical-state-partial',
                ...(finite(newMaterial.unreconstructableCount) ? { unreconstructableCount: nonNegInt(newMaterial.unreconstructableCount) } : {}),
              }
              : {}),
            windowDays: finite(newMaterial.windowDays) ? newMaterial.windowDays : 30,
            totalCards: nonNegInt(newMaterial.totalCards),
            dueCount: nonNegInt(newMaterial.dueCount),
            states: {
              new: nonNegInt(newMaterial.states?.new),
              due: nonNegInt(newMaterial.states?.due),
              scheduled: nonNegInt(newMaterial.states?.scheduled),
              learned: nonNegInt(newMaterial.states?.learned),
            },
            intervals: LEARN_INTERVALS_DAYS.map((intervalDays) => {
              const bucket = Array.isArray(newMaterial.intervals)
                ? newMaterial.intervals.find((entry) => entry?.intervalDays === intervalDays)
                : null;
              return {
                intervalDays,
                cards: nonNegInt(bucket?.cards),
                reviews: nonNegInt(bucket?.reviews),
                passed: nonNegInt(bucket?.passed),
                recallPct: finite(bucket?.recallPct) ? round(bucket.recallPct) : null,
              };
            }),
          }
        : { status: 'unavailable', reason: 'learn-cards-read-failed' };

  const memoryTruncated = mastery?.delayedRecall?.status === 'partial'
    || mastery?.delayedRecall90?.status === 'partial';
  const memoryTruncatedReason = mastery?.delayedRecall?.status === 'partial'
    ? (mastery.delayedRecall.reason || 'truncated-recall-history')
    : mastery?.delayedRecall90?.status === 'partial'
      ? (mastery.delayedRecall90.reason || 'truncated-recall-history')
      : null;
  const hasUnreconstructableMemory = finite(mastery?.memoryStatus?.unreconstructableCount)
    && mastery.memoryStatus.unreconstructableCount > 0;
  const memory = configUnavailable
    ? { status: 'unavailable', reason: configUnavailableReason }
    : memoryDisabled
      ? { status: 'disabled' }
      : !Array.isArray(mastery?.memoryItems)
        ? { status: 'unavailable', reason: 'memory-items-read-failed' }
        : !hasUnreconstructableMemory && isAllMemoryItemsDisabled(mastery.memoryItems, postConfig, mastery?.memoryStoredCount)
          ? { status: 'disabled' }
          : {
            status: memoryTruncated ? 'partial' : 'ok',
            ...(memoryTruncated ? { reason: memoryTruncatedReason } : {}),
            horizons: [
              {
                windowDays: 30,
                reviews: nonNegInt(mastery?.delayedRecall?.reviews),
                recallPct: finite(mastery?.delayedRecall?.recallPct) ? round(mastery.delayedRecall.recallPct) : null,
              },
              {
                windowDays: 90,
                reviews: nonNegInt(mastery?.delayedRecall90?.reviews),
                recallPct: finite(mastery?.delayedRecall90?.recallPct) ? round(mastery.delayedRecall90.recallPct) : null,
              },
            ],
          };

  return { skills, learn, memory };
}

function summarizeBenchmarkSeries(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const sessions = list.reduce((sum, row) => {
    if (finite(row?.sessions)) return sum + row.sessions;
    if (finite(row?.count)) return sum + row.count;
    return sum + (finite(row?.score) ? 1 : 0);
  }, 0);
  const scored = list
    .filter((row) => typeof row?.date === 'string' && finite(row?.score))
    .sort((a, b) => a.date.localeCompare(b.date));
  const firstDate = scored.length ? scored[0].date : null;
  const latestDate = scored.length ? scored[scored.length - 1].date : null;
  const firstScore = scored.length ? round(scored[0].score) : null;
  const latestScore = scored.length ? round(scored[scored.length - 1].score) : null;
  const deltaFromFirst = scored.length >= 2 && firstScore != null && latestScore != null
    ? latestScore - firstScore
    : null;
  return { sessions, firstDate, latestDate, latestScore, deltaFromFirst };
}

/**
 * Protocol-scoped fixed-form benchmark summary from `progress.series.benchmark`.
 */
export function summarizeBenchmark(benchmark, { postConfig } = {}) {
  if (isPostConfigUnavailable(postConfig)) {
    return { status: 'unavailable', reason: postConfig?.reason || 'post-config-read-failed' };
  }
  if (isBenchmarkDisabled(postConfig)) {
    return { status: 'disabled' };
  }
  if (!benchmark || typeof benchmark !== 'object' || Array.isArray(benchmark) || benchmark.status === 'unavailable') {
    return {
      status: 'unavailable',
      reason: benchmark?.reason || 'benchmark-series-unavailable',
    };
  }
  const overall = summarizeBenchmarkSeries(benchmark.byDay);
  const rawByDomain = benchmark.byDomain && typeof benchmark.byDomain === 'object' ? benchmark.byDomain : {};
  const byDomain = {};
  for (const domain of POST_BENCHMARK_DOMAINS) {
    const domainSummary = summarizeBenchmarkSeries(rawByDomain[domain]);
    byDomain[domain] = {
      sessions: domainSummary.sessions,
      latestScore: domainSummary.latestScore,
      deltaFromFirst: domainSummary.deltaFromFirst,
    };
  }
  return {
    status: 'ok',
    protocolId: typeof benchmark.protocolId === 'string' ? benchmark.protocolId : null,
    protocolVersion: finite(benchmark.protocolVersion) ? benchmark.protocolVersion : null,
    scorerVersion: typeof benchmark.scorerVersion === 'string' ? benchmark.scorerVersion : null,
    sessions: overall.sessions,
    firstDate: overall.firstDate,
    latestDate: overall.latestDate,
    latestScore: overall.latestScore,
    deltaFromFirst: overall.deltaFromFirst,
    excludedCount: nonNegInt(benchmark.excludedCount),
    byDomain,
  };
}

/**
 * Aggregate-only cross-domain transfer rollup built from the protocol benchmark
 * domain splits and non-benchmark training exposure over the interval between
 * comparable baseline and retest. Returns `status: 'unavailable'` when benchmark
 * input is missing or unavailable, and explicit `untrainedDeltaState` metadata
 * distinguishing measured deltas, all-benchmark-domains-trained, missing exposure,
 * and insufficient benchmark days.
 */
export function summarizeTransfer(benchmark, trainingExposure = benchmark?.trainingExposure, { postConfig } = {}) {
  if (isPostConfigUnavailable(postConfig)) {
    return { status: 'unavailable', reason: postConfig?.reason || 'post-config-read-failed' };
  }
  if (isBenchmarkDisabled(postConfig)) {
    return { status: 'disabled' };
  }
  if (!benchmark || typeof benchmark !== 'object' || Array.isArray(benchmark) || benchmark.status === 'unavailable') {
    return {
      status: 'unavailable',
      reason: benchmark?.reason || 'benchmark-series-unavailable',
    };
  }
  if (benchmark.status === 'disabled') {
    return { status: 'disabled' };
  }
  const summary = Array.isArray(benchmark.byDay)
    ? summarizeBenchmark(benchmark, { postConfig })
    : benchmark;
  if (!summary || summary.status === 'unavailable') {
    return {
      status: 'unavailable',
      reason: summary?.reason || 'benchmark-series-unavailable',
    };
  }
  if (summary.status === 'disabled') {
    return { status: 'disabled' };
  }

  const benchmarkDomainDeltas = {};
  for (const domain of POST_BENCHMARK_DOMAINS) {
    const delta = summary?.byDomain?.[domain]?.deltaFromFirst;
    benchmarkDomainDeltas[domain] = finite(delta) ? delta : null;
  }

  const allDeltasPresent = POST_BENCHMARK_DOMAINS.every((domain) => finite(benchmarkDomainDeltas[domain]));
  const bothBenchmarkDomainsImproved = allDeltasPresent
    ? POST_BENCHMARK_DOMAINS.every((domain) => benchmarkDomainDeltas[domain] > 0)
    : null;

  const hasBenchmarkSpan = typeof summary?.firstDate === 'string'
    && typeof summary?.latestDate === 'string'
    && summary.firstDate < summary.latestDate;
  const rawExposureByDomain = trainingExposure && typeof trainingExposure === 'object'
    && trainingExposure.byDomain && typeof trainingExposure.byDomain === 'object'
    && !Array.isArray(trainingExposure.byDomain)
    ? trainingExposure.byDomain
    : null;
  const exposureKnown = hasBenchmarkSpan
    && rawExposureByDomain !== null
    && (trainingExposure.fromDate == null || trainingExposure.fromDate === summary.firstDate)
    && (trainingExposure.toDate == null || trainingExposure.toDate === summary.latestDate);

  if (!exposureKnown) {
    return {
      status: 'ok',
      benchmarkDomainDeltas,
      trainedDomainsCount: null,
      bothBenchmarkDomainsImproved,
      untrainedBenchmarkDomainsCount: null,
      untrainedDomainBenchmarkDelta: null,
      untrainedDeltaState: hasBenchmarkSpan ? 'exposure-unknown' : 'insufficient-benchmark-days',
    };
  }

  const trainedDomains = new Set();
  for (const [domain, count] of Object.entries(rawExposureByDomain)) {
    if (!BUILTIN_DOMAIN_SET.has(domain)) continue;
    if (finite(count) && count > 0) trainedDomains.add(domain);
  }

  const untrainedBenchmarkDomains = POST_BENCHMARK_DOMAINS.filter((domain) => !trainedDomains.has(domain));
  const untrainedBenchmarkDomainsCount = untrainedBenchmarkDomains.length;
  const untrainedDeltas = untrainedBenchmarkDomains
    .map((domain) => benchmarkDomainDeltas[domain])
    .filter(finite);
  const untrainedDomainBenchmarkDelta = round(mean(untrainedDeltas));
  const untrainedDeltaState = untrainedBenchmarkDomainsCount === 0
    ? 'all-benchmark-domains-trained'
    : untrainedDomainBenchmarkDelta != null
      ? 'measured'
      : 'insufficient-benchmark-days';

  return {
    status: 'ok',
    benchmarkDomainDeltas,
    trainedDomainsCount: trainedDomains.size,
    bothBenchmarkDomainsImproved,
    untrainedBenchmarkDomainsCount,
    untrainedDomainBenchmarkDelta,
    untrainedDeltaState,
  };
}

/** Memory practice rollup. Item titles stay out; only counts and mastery. */
export function summarizeMemory(memoryItems, { postConfig, storedCount, memoryStatus } = {}) {
  if (isPostConfigUnavailable(postConfig)) {
    return { status: 'unavailable', reason: postConfig?.reason || 'post-config-read-failed' };
  }
  if (isMemoryDisabled(postConfig)) {
    return { status: 'disabled' };
  }
  if (!Array.isArray(memoryItems)) {
    return { status: 'unavailable', reason: 'memory-items-read-failed' };
  }
  if (memoryStatus?.status === 'unavailable') {
    return {
      status: 'unavailable',
      reason: memoryStatus.reason || 'historical-state-unavailable',
      ...(finite(memoryStatus.unreconstructableCount)
        ? { unreconstructableCount: nonNegInt(memoryStatus.unreconstructableCount) }
        : {}),
    };
  }
  const enabledItems = filterEnabledMemoryItems(memoryItems, postConfig);
  const hasUnreconstructable = finite(memoryStatus?.unreconstructableCount)
    && memoryStatus.unreconstructableCount > 0;
  const hasStoredItems = (finite(storedCount) && storedCount > 0) || memoryItems.length > 0;
  if (enabledItems.length === 0 && !hasUnreconstructable && hasStoredItems) {
    return { status: 'disabled' };
  }
  const pcts = enabledItems.map((item) => item?.overallPct).filter(finite);
  const isPartial = memoryStatus?.status === 'partial';
  return {
    status: isPartial ? 'partial' : 'ok',
    ...(isPartial
      ? {
        reason: memoryStatus.reason || 'historical-state-partial',
        ...(finite(memoryStatus.unreconstructableCount)
          ? { unreconstructableCount: nonNegInt(memoryStatus.unreconstructableCount) }
          : {}),
      }
      : {}),
    items: enabledItems.length,
    due: enabledItems.reduce((sum, item) => sum + (item?.dueCount ? 1 : 0), 0),
    averageMasteryPct: round(mean(pcts)),
  };
}

/** Skill retention rollup from the POST review schedule. */
export function summarizeSkillRetention(reviews, { postConfig } = {}) {
  if (isPostConfigUnavailable(postConfig)) {
    return { status: 'unavailable', reason: postConfig?.reason || 'post-config-read-failed' };
  }
  if (isSkillReviewsDisabled(postConfig)) {
    return { status: 'disabled' };
  }
  if (!reviews || typeof reviews !== 'object') {
    return { status: 'unavailable', reason: 'review-schedule-read-failed' };
  }
  if (reviews.status === 'unavailable') {
    return {
      status: 'unavailable',
      reason: reviews.reason || 'historical-state-unavailable',
      ...(finite(reviews.unreconstructableCount) ? { unreconstructableCount: nonNegInt(reviews.unreconstructableCount) } : {}),
    };
  }
  if (isAllSkillReviewsDisabled(reviews, postConfig)) {
    return { status: 'disabled' };
  }
  const reviewsTaken = finite(reviews.reviewsTaken)
    ? nonNegInt(reviews.reviewsTaken)
    : Array.isArray(reviews.stages)
      ? reviews.stages.reduce((sum, stage) => sum + nonNegInt(stage?.reviewsTaken), 0)
      : 0;
  const reviewsPassed = finite(reviews.reviewsPassed)
    ? nonNegInt(reviews.reviewsPassed)
    : Array.isArray(reviews.stages)
      ? reviews.stages.reduce((sum, stage) => sum + nonNegInt(stage?.reviewsPassed), 0)
      : 0;
  return {
    status: reviews.status === 'partial' ? 'partial' : 'ok',
    ...(reviews.status === 'partial'
      ? {
        reason: reviews.reason || 'truncated-review-history',
        ...(finite(reviews.unreconstructableCount) ? { unreconstructableCount: nonNegInt(reviews.unreconstructableCount) } : {}),
      }
      : {}),
    reviewsTaken,
    reviewsPassed,
    retentionPct: finite(reviews.retentionPct) ? round(reviews.retentionPct) : null,
  };
}

/**
 * Learn card outcome over its window. Fields are named one by one so card and
 * deck text can never ride along into the report.
 */
export function summarizeNewMaterial(learn) {
  if (!learn) return { status: 'unavailable', reason: 'learn-cards-read-failed' };
  if (learn.status === 'unavailable') {
    return {
      status: 'unavailable',
      reason: learn.reason || 'historical-state-unavailable',
      ...(finite(learn.unreconstructableCount) ? { unreconstructableCount: nonNegInt(learn.unreconstructableCount) } : {}),
    };
  }
  const { windowDays, cardsAdded, reviews, recallPct, cardsCheckedAt7Days, cardsRetainedAt7Days } = learn;
  return {
    status: learn.status === 'partial' ? 'partial' : 'ok',
    ...(learn.status === 'partial'
      ? {
        reason: learn.reason || 'historical-state-partial',
        ...(finite(learn.unreconstructableCount) ? { unreconstructableCount: nonNegInt(learn.unreconstructableCount) } : {}),
      }
      : {}),
    windowDays,
    deckCount: nonNegInt(learn.deckCount),
    totalCards: nonNegInt(learn.totalCards),
    newCards: nonNegInt(learn.states?.new),
    dueCards: nonNegInt(learn.dueCount),
    learnedCards: nonNegInt(learn.states?.learned),
    cardsAdded,
    reviews,
    recallPct,
    cardsCheckedAt7Days,
    cardsRetainedAt7Days,
  };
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
      postActive: Boolean(row && ((row.sessions || 0) > 0 || (row.trainingEntries || 0) > 0 || (row.minutes || 0) > 0)),
      postScore: finite(row?.score) ? row.score : null,
      postMinutes: finite(row?.minutes) ? row.minutes : 0,
    });
  }
  return series;
}

/** Pure assembly from already-read sources, so tests need no stores. */
export function buildPortosMetricsReport({ engagement, progress, outputs, generatedAt, postConfig }) {
  const aggregate = toProductMetricsAggregate(engagement);
  const today = aggregate.today || null;
  const postEnabled = engagement.post?.status !== 'disabled';
  const learnDisabled = isLearnDisabled(postConfig);
  const configUnavailable = isPostConfigUnavailable(postConfig);
  const configUnavailableReason = postConfig?.reason || 'post-config-read-failed';
  let post;
  let dailyStatus;
  if (!postEnabled) {
    post = { status: 'disabled' };
    dailyStatus = { status: 'disabled' };
  } else if (engagement.post?.status !== 'ok') {
    const reason = engagement.post?.reason || 'unknown';
    post = { status: 'unavailable', reason };
    dailyStatus = { status: 'unavailable', reason };
  } else if (!progress) {
    // Engagement read fine but the learning read failed: keep what we know
    // and say which half is missing instead of reporting empty learning.
    post = { ...engagement.post, learning: { status: 'unavailable', reason: 'post-progress-read-failed' } };
    dailyStatus = { status: 'unavailable', reason: 'post-progress-read-failed' };
  } else {
    const memorySummary = summarizeMemory(progress.mastery?.memoryItems, {
      postConfig,
      storedCount: progress.mastery?.memoryStoredCount,
      memoryStatus: progress.mastery?.memoryStatus,
    });
    const memoryDelayedTruncated = progress.mastery?.delayedRecall?.status === 'partial';
    const memory = memorySummary.status === 'ok' || memorySummary.status === 'partial'
      ? {
        ...memorySummary,
        ...(memorySummary.status === 'ok' && memoryDelayedTruncated
          ? {
            status: 'partial',
            reason: progress.mastery.delayedRecall.reason || 'truncated-recall-history',
          }
          : {}),
        // First-attempt recall when mastered items come due; null when none did.
        delayedRecallPct: progress.mastery?.delayedRecall?.recallPct ?? null,
        delayedRecallReviews: progress.mastery?.delayedRecall?.reviews ?? null,
      }
      : memorySummary;
    const skillRetention = summarizeSkillRetention(progress.mastery?.reviews, { postConfig });
    const newMaterial = configUnavailable
      ? { status: 'unavailable', reason: configUnavailableReason }
      : learnDisabled
        ? { status: 'disabled' }
        : summarizeNewMaterial(progress.mastery?.newMaterial);
    const benchmark = summarizeBenchmark(progress.series?.benchmark, { postConfig });
    post = {
      ...engagement.post,
      learning: {
        status: 'ok',
        ...(configUnavailable ? { configStatus: { status: 'unavailable', reason: configUnavailableReason } } : {}),
        minutesLast30: progress.totals?.minutesTrained ?? null,
        domains: summarizeDomainTrends(progress.series?.byDomain, today),
        drills: summarizeDrillTrends(progress.series?.byDrill, today),
        difficulty: summarizeDifficulty(progress.mastery, postConfig),
        memory,
        newMaterial,
        skillRetention,
        skillRetentionPct: skillRetention.status === 'ok' || skillRetention.status === 'partial'
          ? skillRetention.retentionPct
          : null,
        recallHorizons: summarizeRecallHorizons(progress.mastery, postConfig),
        benchmark,
        transfer: summarizeTransfer(benchmark, progress.series?.benchmark?.trainingExposure, { postConfig }),
      },
    };
    dailyStatus = typeof today === 'string' && today
      ? { status: 'ok' }
      : { status: 'unavailable', reason: 'missing-local-day' };
  }
  return {
    schema: PORTOS_METRICS_SCHEMA,
    version: PORTOS_METRICS_VERSION,
    generatedAt,
    today,
    post,
    creativeCommissions: aggregate.creativeCommissions,
    outputs,
    daily: dailyStatus.status === 'ok' ? buildDailySeries(progress.series?.byDay, today) : [],
    dailyStatus,
  };
}

export async function getPortosMetricsReport({ now } = {}) {
  const hasExplicitNow = now != null;
  const effectiveNow = hasExplicitNow ? now : new Date();
  const [engagement, outputs] = await Promise.all([
    getProductEngagement({ now: effectiveNow, includePostHistory: true, includePostConfig: true }),
    getOutputMetrics({ now: effectiveNow }),
  ]);
  const { postHistory, postConfig: sharedPostConfig, ...engagementReport } = engagement;
  const postReadable = engagementReport.post?.status === 'ok';
  let postConfig;
  let progress = null;
  if (postReadable) {
    postConfig = sharedPostConfig !== undefined
      ? sharedPostConfig
      : await import('../meatspace/postConfig.js')
        .then(({ getPostConfig }) => getPostConfig())
        .catch((error) => {
          console.log(`⚠️ PortOS metrics: POST config unavailable (${error?.message || error})`);
          return { status: 'unavailable', reason: 'post-config-read-failed' };
        });
    progress = await import('../meatspace/postProgress.js')
      .then(({ getPostProgress }) => getPostProgress({
        days: PORTOS_METRICS_SERIES_DAYS,
        now: effectiveNow,
        useLiveMorseLevel: !hasExplicitNow,
        postConfig,
        ...(postHistory ? { history: postHistory } : {}),
      }))
      .catch((error) => {
        console.log(`⚠️ PortOS metrics: POST progress unavailable (${error?.message || error})`);
        return null;
      });
  }
  return buildPortosMetricsReport({
    engagement: engagementReport,
    progress,
    outputs,
    generatedAt: engagementReport.checkedAt,
    postConfig,
  });
}
