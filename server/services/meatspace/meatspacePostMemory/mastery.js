/**
 * Pure memory-item mastery, retention spot-check and due-date math. No I/O.
 */

import {
  DEFAULT_EASE,
  advanceSchedule,
  defaultSchedule,
  isScheduleDue,
  mergeScheduleAdvance,
  scheduleOrDefault,
} from '../../../lib/spacedRepetition.js';
import { isRecallMatch, normalizeRecall } from '../../../lib/post/postMemoryText.js';

// =============================================================================
// SPACED-REPETITION SCHEDULER (SM-2 inspired)
// =============================================================================
//
// Every memory item carries a lightweight review schedule:
//   { ease, intervalDays, nextReview, lastReviewed }
// An item is "due" when `nextReview <= now`. Practicing it advances the schedule
// (a correct-heavy session pushes the next review further out; a miss resets it
// to "due now" so the item resurfaces immediately). The 4-field shape is
// additive and migration-safe — legacy items with no schedule are treated as
// due now (see `ensureSchedule`) and get a persisted default by migration 154.
//
// The scheduling MATH itself now lives in `lib/spacedRepetition.js`, shared with
// SongBook repertoire practice (#4102). It is re-exported here so the existing
// callers and tests of this service keep their import site.

export { DEFAULT_EASE, advanceSchedule, defaultSchedule, mergeScheduleAdvance };

// =============================================================================
// WINDOWED (DECAY-AWARE) MASTERY
// =============================================================================
//
// Element/chunk mastery is judged over a rolling window of the most-recent
// attempts, NOT cumulative all-time counts — so a run of recent misses lowers
// mastery (decay-aware) instead of an early wrong answer being permanently
// diluted, and mastery reflects whether you STILL know it. The cumulative
// `correct`/`attempts` counts are kept for history; the window rides alongside
// as a bounded `recent` array of per-attempt correctness (1/0, most-recent
// last, capped at MASTERY_WINDOW). Legacy items with no `recent` array fall back
// to the cumulative counts so old data still reports sensibly (issue #2096).
export const MASTERY_WINDOW = 10;
// Mastery gate: at least this many attempts (in the window) at ≥ this accuracy.
export const MASTERY_MIN_ATTEMPTS = 3;
export const MASTERY_TARGET_ACCURACY = 0.8;
export const SPOT_CHECK_MIN_DAYS = 30;
export const SPOT_CHECK_MAX_DAYS = 90;
export const SPOT_CHECK_MAX_INTERVAL_DAYS = 180;
// Window the delayed-recall average is reported over.
const RECALL_WINDOW_DAYS = 30;
// Delayed-recall evidence kept per item; far more than one window can produce.
export const MAX_RECALL_CHECKS = 25;

const DAY_MS = 24 * 60 * 60 * 1000;
export const DELAYED_RECALL_MIN_INTERVAL_MS = DAY_MS;

const CREDIT_PRECISION = 10000;
const ACCURACY_PRECISION = 1e12;
const ACCURACY_EPSILON = 1e-12;

function clampCredit(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
  }
  return value ? 1 : 0;
}

function roundCredit(value) {
  return Math.round(value * CREDIT_PRECISION) / CREDIT_PRECISION;
}

/**
 * Normalize a derived accuracy/credit ratio so IEEE 754 sum/division noise
 * (e.g. `(0.7 + 0.8 + 0.9) / 3 === 0.7999999999999999`) snaps back to the
 * exact rational boundary without promoting genuinely sub-threshold values.
 */
export function normalizeAccuracy(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * ACCURACY_PRECISION) / ACCURACY_PRECISION;
}

/** Floating-point-safe `accuracy >= threshold` check for mastery and spot-check gates. */
export function meetsAccuracyThreshold(accuracy, threshold = MASTERY_TARGET_ACCURACY) {
  return Number.isFinite(accuracy) && accuracy + ACCURACY_EPSILON >= threshold;
}

/**
 * Unhinted recall credit in [0, 1] for a memory question/result.
 * Hinted answers always yield 0 so hints cannot advance SRS, chunk mastery,
 * or delayed recall. Uses fractional `wordCredit` when present, otherwise
 * falls back to 1/0 from `correct`.
 */
export function unhintedRecallCredit(result) {
  if (!result || result.hintUsed === true) return 0;
  if (typeof result.wordCredit === 'number' && Number.isFinite(result.wordCredit)) {
    return Math.max(0, Math.min(1, result.wordCredit));
  }
  return result.correct ? 1 : 0;
}

/** Normalized mean unhinted recall credit across a batch of memory questions/results. */
export function meanUnhintedRecallCredit(results) {
  if (!Array.isArray(results) || !results.length) return 0;
  const creditSum = results.reduce((sum, result) => sum + unhintedRecallCredit(result), 0);
  return normalizeAccuracy(creditSum / results.length);
}

/** Push a per-attempt credit (0..1) or correctness flag onto a mastery stat's rolling window. */
export function pushRecent(stat, credit) {
  if (!Array.isArray(stat.recent)) stat.recent = [];
  stat.recent.push(clampCredit(credit));
  if (stat.recent.length > MASTERY_WINDOW) {
    stat.recent = stat.recent.slice(-MASTERY_WINDOW);
  }
}

/**
 * Recency-weighted accuracy for a mastery stat: uses the bounded `recent`
 * window when present (decay-aware — recent misses lower it), else falls back to
 * the cumulative all-time `correct`/`attempts` for legacy items with no window.
 * Returns `{ attempts, accuracy }` where `attempts` is the count the mastery
 * gate is judged against.
 */
export function windowedAccuracy(stat) {
  if (Array.isArray(stat?.recent) && stat.recent.length) {
    const attempts = stat.recent.length;
    const correct = stat.recent.reduce((sum, r) => sum + clampCredit(r), 0);
    return { attempts, accuracy: attempts ? normalizeAccuracy(correct / attempts) : 0 };
  }
  const attempts = Number.isFinite(stat?.attempts) ? stat.attempts : 0;
  const correct = Number.isFinite(stat?.correct) ? stat.correct : 0;
  return { attempts, accuracy: attempts ? normalizeAccuracy(correct / attempts) : 0 };
}

/** True when a mastery stat clears the windowed gate (≥3 recent attempts, ≥0.8). */
export function isStatMastered(stat) {
  if (typeof stat?.masteredAt === 'string') return true;
  const { attempts, accuracy } = windowedAccuracy(stat);
  return attempts >= MASTERY_MIN_ATTEMPTS && meetsAccuracyThreshold(accuracy, MASTERY_TARGET_ACCURACY);
}

/** Freeze a fact once it has cleared the mastery gate. */
export function preserveStatMastery(stat, nowIso, source = 'verified') {
  if (!stat.masteredAt && isStatMastered(stat)) {
    stat.masteredAt = nowIso;
    stat.masterySource = source;
  }
  return stat;
}

/** Randomized one-time retention audit, 30–90 days after mastery. */
export function scheduleSpotCheckAt(now = new Date(), random = Math.random) {
  const sample = random();
  const clamped = Math.max(0, Math.min(0.999999, Number.isFinite(sample) ? sample : 0));
  const days = SPOT_CHECK_MIN_DAYS
    + Math.floor(clamped * (SPOT_CHECK_MAX_DAYS - SPOT_CHECK_MIN_DAYS + 1));
  return new Date(now.getTime() + days * DAY_MS).toISOString();
}

/**
 * Guarantee an item has a valid schedule. Legacy/built-in items with none get a
 * default anchored to their own `updatedAt`/`createdAt` (stable + in the past →
 * due now), so "due" state doesn't flap between reads. Mutates in place.
 */
export function ensureSchedule(item) {
  item.schedule = scheduleOrDefault(item);
  return item;
}

export function ensureMastery(item) {
  if (!item.mastery || typeof item.mastery !== 'object') {
    item.mastery = { overallPct: 0, chunks: {}, elements: {}, retention: { status: 'learning' } };
  }
  if (!item.mastery.chunks || typeof item.mastery.chunks !== 'object') item.mastery.chunks = {};
  if (!item.mastery.elements || typeof item.mastery.elements !== 'object') item.mastery.elements = {};
  if (!item.mastery.retention || typeof item.mastery.retention !== 'object') {
    item.mastery.retention = { status: 'learning' };
  }
  return item.mastery;
}

export function targetMasteryEntries(item) {
  ensureMastery(item);
  if (item.id === 'elements-song' && item.content?.elementMap) {
    return Object.keys(item.content.elementMap).map(key => [key, item.mastery.elements, item.mastery.elements[key]]);
  }
  return (item.content?.chunks || []).map(chunk => [chunk.id, item.mastery.chunks, item.mastery.chunks[chunk.id]]);
}

function isItemFullyMastered(item) {
  const targets = targetMasteryEntries(item);
  return targets.length > 0 && targets.every(([, , stat]) => isStatMastered(stat));
}

export function setAuditSchedule(item, spotCheckAt, now = new Date()) {
  ensureSchedule(item);
  item.schedule = {
    ...item.schedule,
    intervalDays: Math.max(0, Math.round((Date.parse(spotCheckAt) - now.getTime()) / DAY_MS)),
    nextReview: spotCheckAt,
  };
}

export function promoteCompletedMastery(item, now, random = Math.random) {
  const mastery = ensureMastery(item);
  const retention = mastery.retention;
  if (!isItemFullyMastered(item) || ['attested', 'mastered'].includes(retention.status)) return false;
  const nowIso = now.toISOString();
  const spotCheckAt = scheduleSpotCheckAt(now, random);
  mastery.retention = {
    status: 'mastered',
    masteredAt: nowIso,
    spotCheckAt,
    spotCheckCompletedAt: null,
    lapsedAt: null,
  };
  setAuditSchedule(item, spotCheckAt, now);
  return true;
}

function resolveSpotCheckIntervalDays(item) {
  const retention = item?.mastery?.retention;
  const scheduleInterval = Number.isFinite(item?.schedule?.intervalDays) && item.schedule.intervalDays > 0
    ? item.schedule.intervalDays
    : 0;
  const completedMs = Date.parse(retention?.spotCheckCompletedAt ?? '');
  const dueMs = Date.parse(retention?.spotCheckAt ?? '');
  const anchorMs = Number.isFinite(completedMs) && Number.isFinite(dueMs) && dueMs > completedMs
    ? completedMs
    : Date.parse(retention?.masteredAt || retention?.attestedAt || '');
  const derivedInterval = Number.isFinite(anchorMs) && Number.isFinite(dueMs) && dueMs > anchorMs
    ? Math.round((dueMs - anchorMs) / DAY_MS)
    : 0;
  return Math.max(SPOT_CHECK_MIN_DAYS, scheduleInterval || derivedInterval || SPOT_CHECK_MIN_DAYS);
}

/**
 * Effective timestamp (ms) when a mastered/attested item's next spot check is
 * due. For legacy items whose one-time check already passed (`spotCheckAt <=
 * spotCheckCompletedAt`), derives the next recurring audit date from
 * `spotCheckCompletedAt` while preserving the completed evidence.
 */
export function effectiveSpotCheckAtMs(item) {
  const retention = item?.mastery?.retention;
  if (!['attested', 'mastered'].includes(retention?.status)) return null;
  const dueMs = Date.parse(retention.spotCheckAt ?? '');
  const completedMs = Date.parse(retention.spotCheckCompletedAt ?? '');
  if (Number.isFinite(dueMs) && (!Number.isFinite(completedMs) || dueMs > completedMs)) {
    return dueMs;
  }
  if (Number.isFinite(completedMs)) {
    const baseDays = resolveSpotCheckIntervalDays(item);
    const nextDays = Math.min(SPOT_CHECK_MAX_INTERVAL_DAYS, Math.round(baseDays * 2));
    return completedMs + nextDays * DAY_MS;
  }
  return null;
}

export function isMemorySpotCheckDue(item, now = new Date()) {
  const dueMs = effectiveSpotCheckAtMs(item);
  return Number.isFinite(dueMs) && dueMs <= now.getTime();
}

function resolveRecallUnit(item, result, defaultChunkId = null) {
  if (result?.element && item?.mastery?.elements?.[result.element]) {
    return { key: `element:${result.element}`, stat: item.mastery.elements[result.element] };
  }
  const chunkId = result?.chunkId || defaultChunkId;
  if (chunkId && item?.mastery?.chunks?.[chunkId]) {
    return { key: `chunk:${chunkId}`, stat: item.mastery.chunks[chunkId] };
  }
  return null;
}

function hasDelayedRecallInterval(item, stat, now) {
  const unitTimestamps = [stat?.lastPracticed, stat?.masteredAt]
    .map(ts => Date.parse(ts ?? ''))
    .filter(Number.isFinite);
  let referenceMs;
  if (unitTimestamps.length) {
    referenceMs = Math.max(...unitTimestamps);
  } else {
    const lastReviewedMs = Date.parse(item?.schedule?.lastReviewed ?? '');
    referenceMs = Number.isFinite(lastReviewedMs) ? lastReviewedMs : Date.parse(item?.updatedAt ?? '');
  }
  if (!Number.isFinite(referenceMs)) return false;
  return now.getTime() - referenceMs >= DELAYED_RECALL_MIN_INTERVAL_MS;
}

/**
 * Resolve per-element mastery outcomes for a single question/practice result.
 * Immediate in-session retries (`result.retry === true`) are always excluded.
 * Hinted answers never promote element mastery unless `includeHinted` is set
 * (e.g. delayed-recall tracking, where hinted attempts stay in the denominator
 * and fail recall). For multi-element lines, each target element is credited
 * individually when its normalized element name appears in the user's recalled
 * text.
 */
export function resolveElementOutcomes(item, result, { includeHinted = false } = {}) {
  if (!result || result.retry === true || (!includeHinted && result.hintUsed === true)) return [];

  const outcomes = new Map();
  if (result.element) {
    outcomes.set(result.element, Boolean(result.correct));
  }

  if (Array.isArray(result.elements) && result.elements.length > 0) {
    const elementMap = item?.content?.elementMap;
    const hasAnsweredText = typeof result.answered === 'string';
    const givenWords = hasAnsweredText
      ? new Set(normalizeRecall(result.answered).split(' ').filter(Boolean))
      : null;

    for (const sym of result.elements) {
      if (!sym || outcomes.has(sym)) continue;
      if (givenWords && elementMap?.[sym]?.name) {
        const elementNameNorm = normalizeRecall(elementMap[sym].name);
        const recalled = elementNameNorm
          ? elementNameNorm.split(' ').every(word => givenWords.has(word))
          : Boolean(result.correct);
        outcomes.set(sym, recalled);
      } else {
        const recalled = result.answered === null && result.correct !== true ? false : Boolean(result.correct);
        outcomes.set(sym, recalled);
      }
    }
  }

  return [...outcomes.entries()];
}

function isDelayedMasteredStat(item, stat, now) {
  return Boolean(stat && isStatMastered(stat) && hasDelayedRecallInterval(item, stat, now));
}

/**
 * Filter a due item's results to first-attempt reviews of already-mastered
 * chunks or elements that have waited at least 24 hours since last review.
 * Each mastered element or chunk is counted at most once on its first unprimed
 * appearance in the batch. Multi-element results (`result.elements`) attribute
 * eligible outcomes per mastered element using `resolveElementOutcomes` so
 * missing an unmastered element on the same line does not fail a recalled
 * mastered element, drop any inherited whole-line `wordCredit` on the synthetic
 * per-element evidence (while preserving `hintUsed`), and fall back to the
 * chunk only when no element on the line is eligible (avoiding double-counting
 * the chunk).
 */
export function collectDelayedRecallResults(item, results, now = new Date(), defaultChunkId = null) {
  const delayed = [];
  const seenUnits = new Set();
  for (const result of Array.isArray(results) ? results : []) {
    if (!result || result.retry === true) continue;

    if (Array.isArray(result.elements) && result.elements.length > 0) {
      const eligibleElements = resolveElementOutcomes(item, result, { includeHinted: true })
        .filter(([sym]) => isDelayedMasteredStat(item, item?.mastery?.elements?.[sym], now));
      if (eligibleElements.length > 0) {
        const { wordCredit: _lineWordCredit, ...elementBase } = result;
        for (const [sym, recalled] of eligibleElements) {
          const unitKey = `element:${sym}`;
          if (seenUnits.has(unitKey)) continue;
          seenUnits.add(unitKey);
          delayed.push({ ...elementBase, element: sym, correct: recalled });
        }
        continue;
      }
      const chunkId = result.chunkId || defaultChunkId;
      const chunkStat = chunkId ? item?.mastery?.chunks?.[chunkId] : null;
      if (isDelayedMasteredStat(item, chunkStat, now)) {
        const unitKey = `chunk:${chunkId}`;
        if (!seenUnits.has(unitKey)) {
          seenUnits.add(unitKey);
          delayed.push(result);
        }
      }
      continue;
    }

    const unit = resolveRecallUnit(item, result, defaultChunkId);
    if (unit && isDelayedMasteredStat(item, unit.stat, now) && !seenUnits.has(unit.key)) {
      seenUnits.add(unit.key);
      delayed.push(result);
    }
  }
  return delayed;
}

/** Expand the recurring spot-check audit interval (doubling up to 180 days). */
export function scheduleNextSpotCheckAt(item, now = new Date()) {
  const retention = item?.mastery?.retention;
  const completedMs = Date.parse(retention?.spotCheckCompletedAt ?? '');
  const dueMs = Date.parse(retention?.spotCheckAt ?? '');
  const isLegacyCompleted = Number.isFinite(completedMs) && (!Number.isFinite(dueMs) || dueMs <= completedMs);
  let baseDays = resolveSpotCheckIntervalDays(item);
  if (isLegacyCompleted) {
    // The audit just completed was itself the derived recurring check (2x the
    // prior interval), so expand from that interval on the next cycle.
    baseDays = Math.min(SPOT_CHECK_MAX_INTERVAL_DAYS, Math.round(baseDays * 2));
  }
  const nextDays = Math.min(SPOT_CHECK_MAX_INTERVAL_DAYS, Math.round(baseDays * 2));
  return new Date(now.getTime() + nextDays * DAY_MS).toISOString();
}

/**
 * Record how much of a due mastered item came back on the first attempt. Call it
 * before the spot check settles, so each due review is recorded once. Retries are
 * dropped, and an answer given after a hint (or after re-reading the text while
 * the check was due) stays in the total but never counts as recalled.
 */
export function recordRecallCheck(item, results, now) {
  const firstAttempts = (Array.isArray(results) ? results : []).filter(result => result && result.retry !== true);
  if (!firstAttempts.length) return;
  const mastery = ensureMastery(item);
  const studied = typeof mastery.retention.studiedWhileDueAt === 'string';
  const correct = studied
    ? 0
    : roundCredit(firstAttempts.reduce((sum, result) => sum + unhintedRecallCredit(result), 0));
  mastery.recallChecks = [
    ...(Array.isArray(mastery.recallChecks) ? mastery.recallChecks : []),
    { at: now.toISOString(), correct, total: firstAttempts.length },
  ].slice(-MAX_RECALL_CHECKS);
}

function isAfterMs(value, nowMs) {
  const ms = Date.parse(value ?? '');
  return !Number.isNaN(ms) && ms > nowMs;
}

function isCausalMemoryItem(item, nowMs) {
  if (!item || typeof item !== 'object') return false;
  if (item.builtin) return true;
  return !isAfterMs(item.createdAt, nowMs);
}

function hasPostCutoffStatMutation(bucket, nowMs) {
  if (!bucket || typeof bucket !== 'object') return false;
  return Object.values(bucket).some((stat) => (
    isAfterMs(stat?.lastPracticed, nowMs) || isAfterMs(stat?.masteredAt, nowMs)
  ));
}

/**
 * True when a memory item carries evidence of in-place mutations after `now`
 * (practice, attestation, spot-check completion/lapse, or post-cutoff recall
 * checks). Future scheduled dates (`schedule.nextReview`, `retention.spotCheckAt`)
 * are intentionally excluded because they represent planned future reviews.
 */
export function hasMemoryItemPostCutoffMutation(item, now = new Date()) {
  if (!item || typeof item !== 'object') return false;
  const nowMs = now.getTime();
  // Built-in seeds (e.g. elements-song) carry a static seed `createdAt === updatedAt`
  // timestamp; an untouched built-in item has not been mutated after `now`.
  const isUntouchedBuiltinSeed = Boolean(
    item.builtin && typeof item.createdAt === 'string' && item.updatedAt === item.createdAt,
  );
  if (!isUntouchedBuiltinSeed && isAfterMs(item.updatedAt, nowMs)) return true;
  if (isAfterMs(item.schedule?.lastReviewed, nowMs)) return true;
  const retention = item.mastery?.retention;
  if (
    isAfterMs(retention?.masteredAt, nowMs)
    || isAfterMs(retention?.attestedAt, nowMs)
    || isAfterMs(retention?.spotCheckCompletedAt, nowMs)
    || isAfterMs(retention?.lapsedAt, nowMs)
    || isAfterMs(retention?.studiedWhileDueAt, nowMs)
  ) {
    return true;
  }
  const recallChecks = Array.isArray(item.mastery?.recallChecks) ? item.mastery.recallChecks : [];
  if (recallChecks.some((check) => isAfterMs(check?.at, nowMs))) return true;
  if (hasPostCutoffStatMutation(item.mastery?.chunks, nowMs)) return true;
  if (hasPostCutoffStatMutation(item.mastery?.elements, nowMs)) return true;
  return false;
}

/**
 * Filter memory items to those causally eligible as of `now` (excluding custom
 * items with `createdAt > now` while keeping built-in items) and partition them
 * into reconstructable vs post-cutoff-mutated sets.
 */
export function partitionCausalMemoryItems(items, now = new Date()) {
  const nowMs = now.getTime();
  const causalItems = [];
  const reconstructableItems = [];
  const mutatedItems = [];
  for (const item of Array.isArray(items) ? items : []) {
    if (!isCausalMemoryItem(item, nowMs)) continue;
    causalItems.push(item);
    if (hasMemoryItemPostCutoffMutation(item, now)) {
      mutatedItems.push(item);
    } else {
      reconstructableItems.push(item);
    }
  }
  const unreconstructableCount = mutatedItems.length;
  const historicalStatus = unreconstructableCount > 0
    ? {
      status: unreconstructableCount === causalItems.length ? 'unavailable' : 'partial',
      reason: 'post-cutoff-mutation',
      unreconstructableCount,
    }
    : null;
  return {
    causalItems,
    reconstructableItems,
    mutatedItems,
    unreconstructableCount,
    historicalStatus,
  };
}

/**
 * Average first-attempt recall over the due reviews taken in the window. Every
 * review weighs the same, so one long text cannot drown out the others.
 * `recallPct` is null when no due review was taken. Flags `status: 'partial'`
 * with `reason: 'truncated-recall-history'` when any causal item hits
 * `MAX_RECALL_CHECKS` with post-cutoff entries that may have evicted older
 * in-window checks.
 */
export function summarizeDelayedRecall(items, now = new Date(), windowDays = RECALL_WINDOW_DAYS) {
  const nowMs = now.getTime();
  const cutoff = nowMs - windowDays * DAY_MS;
  const causalItems = (Array.isArray(items) ? items : []).filter((item) => isCausalMemoryItem(item, nowMs));
  let truncated = false;
  const ratios = [];
  for (const item of causalItems) {
    const checks = Array.isArray(item?.mastery?.recallChecks) ? item.mastery.recallChecks : [];
    const hasPostCutoffCheck = checks.some((check) => isAfterMs(check?.at, nowMs));
    if (checks.length >= MAX_RECALL_CHECKS && hasPostCutoffCheck) {
      truncated = true;
    }
    for (const check of checks) {
      const t = Date.parse(check?.at ?? '');
      if (!Number.isNaN(t) && t >= cutoff && t <= nowMs && check.total > 0) {
        ratios.push(check.correct / check.total);
      }
    }
  }
  return {
    ...(truncated ? { status: 'partial', reason: 'truncated-recall-history' } : {}),
    reviews: ratios.length,
    recallPct: ratios.length ? Math.round((ratios.reduce((sum, ratio) => sum + ratio, 0) / ratios.length) * 100) : null,
  };
}

export function completeSpotCheck(item, now) {
  const retention = ensureMastery(item).retention;
  const nowIso = now.toISOString();
  const nextSpotCheckAt = scheduleNextSpotCheckAt(item, now);
  item.mastery.retention = {
    ...retention,
    status: 'mastered',
    masteredAt: retention.masteredAt || nowIso,
    spotCheckAt: nextSpotCheckAt,
    spotCheckCompletedAt: nowIso,
    lapsedAt: null,
    studiedWhileDueAt: undefined,
  };
  setAuditSchedule(item, nextSpotCheckAt, now);
  item.schedule.lastReviewed = nowIso;
  for (const [, , stat] of targetMasteryEntries(item)) {
    if (!stat) continue;
    stat.masteredAt ||= nowIso;
    stat.masterySource = 'verified';
  }
}

export function resumeTrainingAfterFailedSpotCheck(item, now) {
  const nowIso = now.toISOString();
  for (const [, , stat] of targetMasteryEntries(item)) {
    if (!stat) continue;
    delete stat.masteredAt;
    delete stat.masterySource;
    stat.recent = [];
  }
  item.mastery.retention = {
    status: 'lapsed',
    masteredAt: null,
    spotCheckAt: null,
    spotCheckCompletedAt: null,
    lapsedAt: nowIso,
  };
  item.schedule = defaultSchedule(nowIso);
}

/** True when an item is due for routine learning or its one-time spot check. */
export function isMemoryItemDue(item, now = new Date()) {
  const retention = item?.mastery?.retention;
  if (['attested', 'mastered'].includes(retention?.status)) {
    return isMemorySpotCheckDue(item, now);
  }
  return isScheduleDue(item?.schedule, now);
}

/**
 * Expand the indexed answer list introduced for multi-blank recall into the
 * per-blank attempts used by mastery and scheduling. A legacy scalar question
 * deliberately remains one attempt, even if its generated prompt once had
 * several hidden words.
 */
export function expandMemoryQuestionResults(questions = []) {
  return (Array.isArray(questions) ? questions : []).flatMap(question => {
    if (!Array.isArray(question?.answered)) return [question];
    const { wordCredit: _lineWordCredit, ...questionBase } = question;
    return question.answered.map(answer => {
      const answered = answer?.value ?? null;
      // New clients send the answer key with each indexed response. For a
      // one-entry legacy structured payload, the question-level expected value
      // is a safe fallback; never apply a scalar key to every blank.
      const expected = answer?.expected ?? (
        question.answered.length === 1 && typeof question.expected === 'string'
          ? question.expected
          : undefined
      );
      const correct = typeof expected === 'string'
        ? isRecallMatch(answered, expected)
        : Boolean(answer?.correct);
      return {
        ...questionBase,
        expected,
        answered,
        correct,
        ...(answer?.element !== undefined ? { element: answer.element } : {}),
      };
    });
  });
}

/** Recompute question-level correctness for persisted multi-blank results. */
export function normalizeMemoryQuestionResults(questions = []) {
  return (Array.isArray(questions) ? questions : []).map(question => {
    if (!Array.isArray(question?.answered)) return question;
    const attempts = expandMemoryQuestionResults([question]);
    return {
      ...question,
      answered: question.answered.map((answer, index) => ({
        ...answer,
        value: attempts[index]?.answered ?? null,
        ...(attempts[index]?.expected !== undefined ? { expected: attempts[index].expected } : {}),
        correct: attempts[index]?.correct ?? false,
        ...(attempts[index]?.element !== undefined ? { element: attempts[index].element } : {}),
      })),
      correct: attempts.length > 0 && attempts.every(attempt => attempt.correct),
    };
  });
}

/**
 * Get chunk mastery stats for spaced repetition.
 * Returns chunks sorted by mastery (lowest first) with hint level.
 */
export function getChunkMasteryOrder(item) {
  const chunks = item.content?.chunks || [];
  return chunks.map(chunk => {
    const stats = item.mastery?.chunks?.[chunk.id];
    const { accuracy } = windowedAccuracy(stats);
    // Hint level: 0 = full hints, 1 = partial, 2 = minimal, 3 = no hints
    const hintLevel = meetsAccuracyThreshold(accuracy, 0.9) ? 3
      : meetsAccuracyThreshold(accuracy, 0.7) ? 2
      : meetsAccuracyThreshold(accuracy, 0.4) ? 1 : 0;
    return {
      ...chunk,
      accuracy: Math.round(accuracy * 100),
      attempts: stats?.attempts || 0,
      lastPracticed: stats?.lastPracticed || null,
      hintLevel,
    };
  }).sort((a, b) => a.accuracy - b.accuracy);
}

// =============================================================================
// HELPERS
// =============================================================================

export function computeOverallMastery(item) {
  // For elements song: mastery is per-element, judged over the recency window
  // (decay-aware, issue #2096) — a recent run of misses lowers the count. The
  // ≥3-attempt gate is kept, but applied to the window (or the cumulative
  // fallback for legacy items with no window).
  if (item.id === 'elements-song' && item.content.elementMap) {
    const totalElements = Object.keys(item.content.elementMap).length;
    if (totalElements === 0) return 0;
    let masteredCount = 0;
    for (const sym of Object.keys(item.content.elementMap)) {
      const m = item.mastery.elements[sym];
      if (m && isStatMastered(m)) masteredCount++;
    }
    return Math.round((masteredCount / totalElements) * 100);
  }

  // For generic items: durable chunks remain at 100%; learning chunks continue
  // to show their rolling-window accuracy, and an unpracticed chunk counts as 0.
  const chunks = (item.content?.chunks || []).map(({ id }) => item.mastery.chunks[id]);
  if (!chunks.length) return 0;
  const avgAccuracy = chunks.reduce(
    (sum, c) => sum + (typeof c?.masteredAt === 'string' ? 1 : windowedAccuracy(c).accuracy),
    0,
  ) / chunks.length;
  return Math.round(avgAccuracy * 100);
}
