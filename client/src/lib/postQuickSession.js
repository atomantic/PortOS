// Pure Quick POST duration presets, local-observation estimator, deterministic budget composer, and
// preview metadata.
//
// Pure planning helpers for the composed POST Quick session. Keeping the
// estimator and composer side-effect free makes the time-budget contract easy
// to test and keeps provider calls out of the planning path.

import { EXECUTIVE_CONTROL_TYPES } from '../../../server/lib/post/postDrillTypes.js';
import { COGNITIVE_LADDERS } from '../../../server/lib/post/postProgression.js';
import { orderByRecencyRotation } from './postRotation.js';

const EXECUTIVE_CONTROL_SET = new Set(EXECUTIVE_CONTROL_TYPES);

function executiveControlMinCount(type) {
  if (!EXECUTIVE_CONTROL_SET.has(type)) return null;
  const counts = (COGNITIVE_LADDERS[type]?.levels || [])
    .map(level => Number(level?.count))
    .filter(count => Number.isFinite(count) && count > 0);
  return counts.length ? Math.min(...counts) : null;
}

export const QUICK_DURATION_MINUTES = [3, 5, 10, 15];
const DEFAULT_QUICK_DURATION_MINUTES = 5;
export const QUICK_DURATION_TOLERANCE_SEC = 30;

const DEFAULT_ESTIMATE_SEC = {
  math: 45,
  cognitive: 45,
  memory: 40,
  learn: 50,
  llm: 60,
  review: 45,
};

const median = (values) => {
  const sorted = values
    .filter(value => Number.isFinite(value) && value > 0)
    .slice()
    .sort((a, b) => a - b);
  if (!sorted.length) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
};

/** Keep persisted or hand-edited preset values inside the supported choices. */
export function normalizeQuickDurationMinutes(value) {
  const numeric = Number(value);
  return QUICK_DURATION_MINUTES.includes(numeric)
    ? numeric
    : DEFAULT_QUICK_DURATION_MINUTES;
}

/**
 * Derive local observations from saved task durations. Three samples are the
 * minimum before a user's history can replace the stable new-install defaults.
 */
export function deriveQuickObservedDurations(sessions = []) {
  const byType = {};
  for (const session of sessions || []) {
    for (const task of session?.tasks || []) {
      const seconds = Number(task?.totalMs) / 1000;
      if (!task?.type || !Number.isFinite(seconds) || seconds <= 0) continue;
      (byType[task.type] ||= []).push(seconds);
    }
  }
  return byType;
}

/**
 * Forward every cognitive drill parameter (all 25 manual knobs) with an
 * optional `maxCount` cap for short Quick / one-drill sessions. Shared by
 * `buildQuickDrillConfig` and `postLauncherBuilders.js` so full and quick
 * sessions never drift on manual cognitive fields.
 */
export function buildCognitiveDrillConfig(cfg = {}, { maxCount } = {}) {
  const count = maxCount != null
    ? (cfg.count ? Math.min(cfg.count, maxCount) : undefined)
    : cfg.count;
  return {
    n: cfg.n,
    length: cfg.length,
    stimulusMs: cfg.stimulusMs,
    direction: cfg.direction,
    startLength: cfg.startLength,
    maxLength: cfg.maxLength,
    showMs: cfg.showMs,
    count,
    incongruentPct: cfg.incongruentPct,
    size: cfg.size,
    rotationComplexity: cfg.rotationComplexity,
    optionCount: cfg.optionCount,
    mode: cfg.mode,
    minDelayMs: cfg.minDelayMs,
    maxDelayMs: cfg.maxDelayMs,
    choices: cfg.choices,
    ruleCount: cfg.ruleCount,
    switchRatePct: cfg.switchRatePct,
    cueStimulusIntervalMs: cfg.cueStimulusIntervalMs,
    responseDeadlineMs: cfg.responseDeadlineMs,
    noGoPct: cfg.noGoPct,
    lureSimilarity: cfg.lureSimilarity,
    congruentPct: cfg.congruentPct,
    flankerDistance: cfg.flankerDistance,
    flankerStrength: cfg.flankerStrength,
  };
}

/** Mirror the launcher's existing short-form config rules in one pure helper. */
export function buildQuickDrillConfig({ type, cfg = {}, source, memoryItemId, dueOnly = false } = {}) {
  if (source === 'math') {
    return {
      steps: cfg.steps,
      count: cfg.count ? Math.min(cfg.count, 5) : undefined,
      maxDigits: cfg.maxDigits,
      subtrahend: cfg.subtrahend,
      startRange: cfg.startRange,
      bases: cfg.bases,
      maxExponent: cfg.maxExponent,
      tolerancePct: cfg.tolerancePct,
      difficulty: cfg.difficulty,
      family: cfg.family,
    };
  }
  if (source === 'cognitive') {
    const minCount = executiveControlMinCount(type);
    const applyExecutiveFloor = minCount != null && cfg.progressive !== false;
    const quick = buildCognitiveDrillConfig(cfg, { maxCount: applyExecutiveFloor ? minCount : 10 });
    if (applyExecutiveFloor) {
      return {
        ...quick,
        count: Math.max(minCount, Number.isFinite(quick.count) ? quick.count : minCount),
      };
    }
    return quick;
  }
  const count = Math.min(cfg.count || 5, source === 'learn' ? 5 : 3);
  return source === 'memory'
    ? { count, memoryItemId, ...(dueOnly ? { dueOnly: true } : {}) }
    : { count };
}

function sourceForCandidate(candidate) {
  if (candidate?.kind === 'review') return 'review';
  return candidate?.source || 'math';
}

function defaultEstimateSec(candidate) {
  const source = sourceForCandidate(candidate);
  const config = candidate?.quickConfig || candidate?.config || {};
  const count = Number(config.count);
  if (source === 'math') {
    const steps = Number(config.steps);
    return Math.max(30, (Number.isFinite(count) ? count * 5 : 25) + (Number.isFinite(steps) ? steps * 2 : 10));
  }
  if (source === 'cognitive') {
    const minCount = executiveControlMinCount(candidate?.type);
    const applyExecutiveFloor = minCount != null && candidate?.cfg?.progressive !== false;
    const length = Number(config.length);
    const maxLength = Number(config.maxLength);
    const size = Number(config.size);
    const baseTrials = Number.isFinite(count)
      ? count
      : Number.isFinite(length)
        ? length
        : Number.isFinite(maxLength)
          ? maxLength
          : Number.isFinite(size)
            ? size * size
            : (applyExecutiveFloor ? minCount : 10);
    const trials = applyExecutiveFloor
      ? Math.max(minCount, baseTrials)
      : baseTrials;
    return Math.max(30, Math.round(trials * (candidate?.type === 'reaction-time' ? 2 : 2.5)));
  }
  if (source === 'memory') return Math.max(30, (Number.isFinite(count) ? count : 3) * 12);
  if (source === 'learn') return Math.max(20, (Number.isFinite(count) ? count : 5) * 10);
  if (source === 'llm') return Math.max(35, (Number.isFinite(count) ? count : 3) * 20);
  return DEFAULT_ESTIMATE_SEC[source] || DEFAULT_ESTIMATE_SEC.review;
}

/**
 * Estimate one candidate. Local medians are deliberately gated at three
 * observations, so a fresh install always has explicit deterministic defaults.
 */
export function estimateQuickDrillDurationSec(candidate, observedDurations = {}) {
  const observations = observedDurations?.[candidate?.type];
  const observed = Array.isArray(observations) && observations.length >= 3
    ? median(observations)
    : null;
  return Math.max(1, Math.round(observed ?? defaultEstimateSec(candidate)));
}

function inferSource(rep) {
  if (rep?.module === 'cognitive') return 'cognitive';
  if (rep?.module === 'llm-drills') return 'llm';
  if (rep?.module === 'memory') return 'memory';
  return 'math';
}

/**
 * Normalize the server's `recentPractice` payload into a membership test.
 * A memory drill's identity is its ITEM — practicing the Elements Song must not
 * make every other memory item look recently practiced (issue #5319) — while
 * every other drill is identified by its type.
 */
function recentPracticeMatcher({ drillTypes = [], memoryItemIds = [] } = {}) {
  const types = new Set(drillTypes);
  const items = new Set(memoryItemIds);
  return (candidate, memoryItemId) => (
    candidate?.source === 'memory' && memoryItemId
      ? items.has(memoryItemId)
      : types.has(candidate?.type)
  );
}

// Recommendation kinds whose priority is SCHEDULE-driven, not heuristic. The
// server deliberately keeps these outside the multi-day recency window (a
// genuinely due item wins the top slot even if practiced yesterday), so the
// client must not re-apply that window to them either — rotating away from a
// due item is exactly the spaced-repetition miss the schedule exists to prevent.
export const SCHEDULED_RECOMMENDATION_KINDS = new Set(['memory-due', 'learn-due', 'skill-review']);
const SPACED_REPETITION_SOURCES = new Set(['learn', 'memory']);

function candidateForDomain(
  domain,
  drills,
  recommendation,
  memoryItemIds = {},
  { dayKey = null, isRecent = () => false, excludeTypes = null } = {},
) {
  const list = (drills || []).filter(drill => !excludeTypes?.has(drill.type));
  if (!list.length) return null;
  // A memory recommendation names the ITEM it wants practiced; honor that over
  // the domain drill's configured default, or Quick "satisfies" a due rec by
  // running a different item entirely.
  const memoryItemIdFor = drill => (
    (drill.type === recommendation?.drillType && recommendation?.memoryItemId)
      || drill.memoryItemId
      || memoryItemIds[drill.type]
      || undefined
  );
  const recentDrill = drill => isRecent(drill, memoryItemIdFor(drill));
  const recommended = recommendation?.drillType
    ? list.find(drill => drill.type === recommendation.drillType)
    : null;
  // A heuristic recommendation wins its domain only while it is still fresh —
  // once practiced inside the window this domain rotates to another enabled
  // candidate instead of re-serving registry-order `list[0]`. A scheduled one
  // always wins, whatever the window says.
  const recommendedWins = recommended
    && (SCHEDULED_RECOMMENDATION_KINDS.has(recommendation.kind) || !recentDrill(recommended));
  const pick = recommendedWins
    ? recommended
    : orderByRecencyRotation(list, { dayKey, isRecent: recentDrill })[0];
  const quickConfig = pick.quickConfig || buildQuickDrillConfig({
    ...pick,
    memoryItemId: memoryItemIdFor(pick),
    dueOnly: pick.source === 'memory',
  });
  return {
    kind: 'drill',
    domain,
    type: pick.type,
    cfg: pick.cfg,
    source: pick.source,
    quickConfig,
  };
}

function reviewCandidate(rep) {
  if (!rep?.type) return null;
  const skillId = rep.skillId || rep.config?.reviewSkillId || null;
  return {
    kind: 'review',
    domain: rep.domain || rep.domainKey,
    type: rep.type,
    ...(skillId ? { skillId } : {}),
    config: rep.config || {},
    source: inferSource(rep),
    isReview: true,
    reviewLabel: rep.label,
    providerId: rep.providerId,
    model: rep.model,
  };
}

function recommendationSkillId(recommendation) {
  if (recommendation?.kind !== 'skill-review') return null;
  if (typeof recommendation.skillId === 'string' && recommendation.skillId) return recommendation.skillId;
  if (typeof recommendation.id === 'string' && recommendation.id.startsWith('skill-review:')) {
    return recommendation.id.slice('skill-review:'.length) || null;
  }
  return null;
}

function reviewMatchesRecommendation(review, recommendation) {
  if (recommendation?.kind !== 'skill-review' || !review) return false;
  const targetSkillId = recommendationSkillId(recommendation);
  if (targetSkillId) {
    return review.skillId === targetSkillId;
  }
  return Boolean(recommendation?.drillType) && review.type === recommendation.drillType;
}

/**
 * Compose a stable Quick plan. A still-fresh top recommendation wins its
 * domain, due review reps come next, and remaining domains are then admitted
 * while the target+tolerance budget has room.
 *
 * `recentPractice` (from the recommendations endpoint: `{ dayKey, drillTypes,
 * memoryItemIds }`) is what keeps a multi-drill domain from serving the same
 * registry-order drill every day — within a domain, candidates practiced in the
 * window sink, and equally-eligible ones rotate by local day. Omitting it
 * restores the previous fixed ordering, so the plan is still deterministic when
 * the recommendations fetch fails.
 */
export function composeQuickSession({
  domainEntries = [],
  recommendation = null,
  reviewReps = [],
  durationMinutes = DEFAULT_QUICK_DURATION_MINUTES,
  toleranceSec = QUICK_DURATION_TOLERANCE_SEC,
  observedDurations = {},
  memoryItemIds = {},
  recentPractice = null,
} = {}) {
  const targetDurationSec = normalizeQuickDurationMinutes(durationMinutes) * 60;
  const budgetSec = targetDurationSec + Math.max(0, toleranceSec);
  const rotation = {
    dayKey: recentPractice?.dayKey || null,
    isRecent: recentPracticeMatcher(recentPractice || {}),
  };
  const reviews = reviewReps.map(reviewCandidate).filter(Boolean).slice(0, 2);
  const matchingReview = reviews.find(review => reviewMatchesRecommendation(review, recommendation)) || null;

  const admitReviews = (startingDurationSec, skipReview = null) => {
    const admitted = [];
    const omitted = [];
    let durationSec = startingDurationSec;
    for (const review of reviews) {
      if (skipReview && review === skipReview) {
        omitted.push(review.reviewLabel || review.type);
        continue;
      }
      const estimateSec = estimateQuickDrillDurationSec(review, observedDurations);
      if (durationSec + estimateSec <= budgetSec) {
        admitted.push({ ...review, estimateSec });
        durationSec += estimateSec;
      } else {
        omitted.push(review.reviewLabel || review.type);
      }
    }
    return { admitted, omitted, durationSec };
  };

  // Only suppress a skill-review recommendation candidate if the exact matching
  // review rep actually fits within the session budget.
  const reviewsOnly = matchingReview ? admitReviews(0) : null;
  const reviewCoversRecommendation = Boolean(
    matchingReview
    && reviewsOnly?.admitted.some(review => reviewMatchesRecommendation(review, recommendation)),
  );

  const selected = [];
  let omittedReviews = [];
  let estimatedDurationSec = 0;
  let recommendationDomain = null;
  let recommendationCandidate = null;
  let admittedReviews = [];

  if (reviewCoversRecommendation) {
    admittedReviews = reviewsOnly.admitted;
    selected.push(...admittedReviews);
    omittedReviews = reviewsOnly.omitted;
    estimatedDurationSec = reviewsOnly.durationSec;
  } else {
    const initialDomains = domainEntries
      .map(entry => ({
        domain: entry.domain,
        due: entry.due,
        candidate: candidateForDomain(entry.domain, entry.drills, recommendation, memoryItemIds, rotation),
      }))
      .filter(entry => entry.candidate);
    recommendationDomain = recommendation?.drillType
      ? initialDomains.find(entry => entry.candidate.type === recommendation.drillType)?.domain || null
      : null;
    recommendationCandidate = recommendationDomain
      ? initialDomains.find(entry => entry.domain === recommendationDomain)?.candidate || null
      : null;

    let recommendationAdmitted = false;
    if (recommendationCandidate) {
      const estimateSec = estimateQuickDrillDurationSec(recommendationCandidate, observedDurations);
      if (estimatedDurationSec + estimateSec <= budgetSec) {
        selected.push({ ...recommendationCandidate, estimateSec });
        estimatedDurationSec += estimateSec;
        recommendationAdmitted = true;
      }
    }

    const reviewPass = admitReviews(estimatedDurationSec, recommendationAdmitted ? matchingReview : null);
    admittedReviews = reviewPass.admitted;
    selected.push(...admittedReviews);
    omittedReviews = reviewPass.omitted;
    estimatedDurationSec = reviewPass.durationSec;
  }

  // Filter selected review drill types out of ordinary domain rotation so a
  // reviewed drill does not immediately recur as a regular drill in the same session.
  const selectedReviewTypes = new Set(admittedReviews.map(review => review.type));
  const ordinaryRotation = { ...rotation, excludeTypes: selectedReviewTypes };
  const otherDomainEntries = domainEntries
    .filter(entry => entry.domain !== recommendationDomain)
    .map(entry => ({
      domain: entry.domain,
      due: entry.due,
      dueCount: entry.dueCount,
      candidate: candidateForDomain(entry.domain, entry.drills, null, memoryItemIds, ordinaryRotation),
    }))
    .filter(entry => entry.candidate);

  const occupiedReviewDomains = new Set(admittedReviews.map(review => review.domain).filter(Boolean));
  const dueSpacedRepetitionDomains = new Set(
    otherDomainEntries
      .filter(entry => (
        typeof entry.due === 'boolean'
          ? entry.due
          : typeof entry.dueCount === 'number'
            ? entry.dueCount > 0
            : SPACED_REPETITION_SOURCES.has(entry.candidate.source)
      ))
      .map(entry => entry.domain),
  );
  const otherDomains = otherDomainEntries.map(entry => entry.candidate);
  otherDomains.sort((a, b) => {
    const aDue = dueSpacedRepetitionDomains.has(a.domain) ? 0 : 1;
    const bDue = dueSpacedRepetitionDomains.has(b.domain) ? 0 : 1;
    if (aDue !== bDue) return aDue - bDue;
    const aSeen = occupiedReviewDomains.has(a.domain) ? 1 : 0;
    const bSeen = occupiedReviewDomains.has(b.domain) ? 1 : 0;
    return aSeen - bSeen;
  });

  for (const candidate of otherDomains) {
    const estimateSec = estimateQuickDrillDurationSec(candidate, observedDurations);
    if (estimatedDurationSec + estimateSec <= budgetSec) {
      selected.push({ ...candidate, estimateSec });
      estimatedDurationSec += estimateSec;
    }
  }

  const eligibleDomains = new Set([
    ...(recommendationDomain ? [recommendationDomain] : []),
    ...otherDomainEntries.map(entry => entry.domain),
  ]);
  const selectedDomains = new Set(selected.filter(c => c.kind === 'drill').map(c => c.domain));
  const omittedDomains = domainEntries
    .filter(entry => eligibleDomains.has(entry.domain) && !selectedDomains.has(entry.domain))
    .map(entry => entry.domain);

  return {
    selected,
    omittedDomains,
    omittedReviews,
    estimatedDurationSec,
    targetDurationSec,
    toleranceSec: Math.max(0, toleranceSec),
    budgetSec,
    withinBudget: estimatedDurationSec <= budgetSec,
  };
}
