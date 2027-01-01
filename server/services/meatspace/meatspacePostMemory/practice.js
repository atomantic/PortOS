/**
 * Practice session submission and spaced-repetition / mastery advancement.
 */

import { randomUUID } from 'node:crypto';
import { ServerError } from '../../../lib/errorHandler.js';
import { POLLUTING_KEYS } from '../../../lib/objects.js';
import { SPEED_RUN_TYPED_PROTOCOL, isRecallMatch, speedRunRecallableLines } from '../../../lib/post/postMemoryText.js';
import { getUserTimezone, userLocalToday } from '../../userTimezone.js';
import { advanceSchedule, mergeScheduleAdvance } from '../../../lib/spacedRepetition.js';
import { saveStoredTrainingRun } from '../../postRunStore.js';
import { loadMemoryItems, saveMemoryItems, getMemoryItem, queueMemoryWrite } from './store.js';
import {
  MASTERY_TARGET_ACCURACY,
  collectDelayedRecallResults,
  completeSpotCheck,
  computeOverallMastery,
  expandMemoryQuestionResults,
  isMemoryItemDue,
  isMemorySpotCheckDue,
  meanUnhintedRecallCredit,
  meetsAccuracyThreshold,
  normalizeAccuracy,
  preserveStatMastery,
  promoteCompletedMastery,
  pushRecent,
  recordRecallCheck,
  resolveElementOutcomes,
  resumeTrainingAfterFailedSpotCheck,
  unhintedRecallCredit,
} from './mastery.js';

// Only these modes are unconditionally scored retrieval. Learn, flash-card
// study, legacy reveal-and-self-mark speed-run (without the typed protocol
// marker), and other non-scored surfaces may record time/activity, but must
// never promote mastery or move the spaced-repetition schedule from exposure.
const RETRIEVAL_PRACTICE_MODES = new Set(['spaced', 'sequence', 'fill-blank', 'element-flash']);

function findChunkForLine(item, lineIndex) {
  for (const chunk of item.content?.chunks || []) {
    const [start, end] = Array.isArray(chunk?.lineRange) ? chunk.lineRange : [];
    if (Number.isInteger(start) && Number.isInteger(end) && lineIndex >= start && lineIndex <= end) {
      return chunk.id;
    }
  }
  return null;
}

function canonicalLineElements(item, rawElements) {
  const elementMap = item?.content?.elementMap;
  if (!elementMap || typeof elementMap !== 'object' || !Array.isArray(rawElements) || rawElements.length === 0) {
    return undefined;
  }
  const normalized = [];
  const seen = new Set();
  for (const sym of rawElements) {
    if (typeof sym !== 'string' || !sym || POLLUTING_KEYS.has(sym) || seen.has(sym)) continue;
    if (!Object.hasOwn(elementMap, sym)) continue;
    seen.add(sym);
    normalized.push(sym);
  }
  return normalized.length > 0 ? normalized : undefined;
}

/**
 * Validate and re-score a typed Speed Run submission against the item's
 * current canonical recallable lines. Client-supplied `correct`, `chunkId`,
 * `element`, and `elements` are ignored in favor of server-derived identity
 * and shared `isRecallMatch` scoring.
 */
function scoreTypedSpeedRunResults(item, results, { spotCheckDue }) {
  const canonicalLines = speedRunRecallableLines(item.content?.lines);
  if (!canonicalLines.length) {
    throw new ServerError('Memory item has no recallable lines for typed speed-run', { status: 400, code: 'VALIDATION_ERROR' });
  }
  if (!Array.isArray(results) || results.length === 0) {
    throw new ServerError('Typed speed-run requires at least one result', { status: 400, code: 'VALIDATION_ERROR' });
  }
  if (results.length > canonicalLines.length) {
    throw new ServerError('Typed speed-run results exceed stored recallable lines', { status: 400, code: 'VALIDATION_ERROR' });
  }
  if (spotCheckDue && results.length !== canonicalLines.length) {
    throw new ServerError('A due Speed Run recall check requires completing the full sequence', { status: 400, code: 'VALIDATION_ERROR' });
  }

  return results.map((submitted, position) => {
    const canonical = canonicalLines[position];
    if (!submitted || typeof submitted !== 'object') {
      throw new ServerError(`Malformed typed speed-run result at position ${position}`, { status: 400, code: 'VALIDATION_ERROR' });
    }
    if (submitted.retry === true || submitted.hintUsed === true) {
      throw new ServerError(`Typed speed-run does not allow hints or retries at position ${position}`, { status: 400, code: 'VALIDATION_ERROR' });
    }
    if (!Number.isInteger(submitted.lineIndex) || submitted.lineIndex !== canonical.lineIndex) {
      throw new ServerError(`Typed speed-run lineIndex mismatch at position ${position}`, { status: 400, code: 'VALIDATION_ERROR' });
    }
    if (typeof submitted.expected !== 'string' || submitted.expected !== canonical.text) {
      throw new ServerError(`Typed speed-run expected text does not match stored line at position ${position}`, { status: 400, code: 'VALIDATION_ERROR' });
    }
    if (typeof submitted.answered !== 'string') {
      throw new ServerError(`Typed speed-run answered text must be a string at position ${position}`, { status: 400, code: 'VALIDATION_ERROR' });
    }
    const derivedChunkId = findChunkForLine(item, canonical.lineIndex);
    const derivedElements = canonicalLineElements(item, canonical.elements);
    return {
      lineIndex: canonical.lineIndex,
      ...(derivedChunkId ? { chunkId: derivedChunkId } : {}),
      ...(derivedElements ? { elements: derivedElements } : {}),
      expected: canonical.text,
      answered: submitted.answered,
      correct: isRecallMatch(submitted.answered, canonical.text),
    };
  });
}

function roundCredit(value) {
  return Math.round(value * 10000) / 10000;
}

function filterFirstAttempts(results) {
  return (Array.isArray(results) ? results : []).filter(result => result && result.retry !== true);
}

/**
 * Shared spot-check policy for standalone retrieval practice and session
 * settlement. Evaluates whether a due spot check was compromised by passive
 * study (`studiedWhileDueAt`), forcing a 0 audit ratio and 0-credit mastery
 * attempts so primed answers can never certify or re-verify mastery.
 */
function resolveSpotCheckPolicy(item, ratio, now, { skipSpotCheck = false } = {}) {
  const normalizedRatio = normalizeAccuracy(ratio);
  const spotCheckDue = isMemorySpotCheckDue(item, now);
  const studiedWhileDue = spotCheckDue && typeof item.mastery?.retention?.studiedWhileDueAt === 'string';
  const settleSpotCheck = spotCheckDue && !skipSpotCheck;
  const effectiveRatio = studiedWhileDue ? 0 : normalizedRatio;
  const passedSpotCheck = settleSpotCheck && meetsAccuracyThreshold(effectiveRatio, MASTERY_TARGET_ACCURACY);
  return {
    spotCheckDue,
    settleSpotCheck,
    studiedWhileDue,
    effectiveRatio,
    passedSpotCheck,
  };
}

function zeroMasteryAttemptCredit(attempts) {
  return attempts.map(({ wordCredit: _wordCredit, ...attempt }) => ({
    ...attempt,
    correct: false,
    answered: '',
  }));
}

function recordChunkResults(item, chunkId, results, nowIso) {
  if (!results.length) return;
  if (!item.mastery.chunks[chunkId]) {
    item.mastery.chunks[chunkId] = { correct: 0, attempts: 0, lastPracticed: null };
  }
  const chunk = item.mastery.chunks[chunkId];
  for (const result of results) {
    const credit = unhintedRecallCredit(result);
    chunk.attempts += 1;
    chunk.correct = roundCredit(chunk.correct + credit);
    pushRecent(chunk, credit);
  }
  chunk.lastPracticed = nowIso;
  preserveStatMastery(chunk, nowIso);
}

function recordElementOutcome(item, symbol, correct, nowIso) {
  if (!item.mastery.elements[symbol]) {
    item.mastery.elements[symbol] = { correct: 0, attempts: 0, lastPracticed: null };
  }
  const el = item.mastery.elements[symbol];
  el.attempts += 1;
  if (correct) el.correct += 1;
  el.lastPracticed = nowIso;
  pushRecent(el, correct);
  preserveStatMastery(el, nowIso);
}

async function saveMemoryPracticeRun({ memoryItemId, mode, chunkId, results, totalMs, date, timestamp, exposure = false }) {
  const practiceId = randomUUID();
  const runId = `memory-practice:${practiceId}`;
  const firstAttempts = filterFirstAttempts(results);
  const creditSum = roundCredit(firstAttempts.reduce((sum, result) => sum + unhintedRecallCredit(result), 0));
  const ratio = meanUnhintedRecallCredit(firstAttempts);
  const hasScoredAttempts = !exposure && firstAttempts.length > 0;
  const record = {
    id: practiceId,
    runId,
    memoryItemId,
    mode,
    chunkId: chunkId || null,
    totalMs: totalMs || 0,
    date,
    timestamp,
    ...(exposure ? {} : {
      correct: creditSum,
      total: firstAttempts.length,
    }),
    inputMode: 'unknown',
    scorerProvenance: 'memory-practice',
  };
  await saveStoredTrainingRun({
    id: runId,
    mode: 'training',
    localDay: date,
    startedAt: timestamp,
    completedAt: timestamp,
    status: 'completed',
    planned: { modules: ['memory'] },
    data: { id: runId, mode: 'training' },
    attempts: [{
      id: practiceId,
      module: 'memory',
      drillType: mode || 'unknown',
      correct: hasScoredAttempts ? meetsAccuracyThreshold(ratio, 1) : null,
      score: hasScoredAttempts ? normalizeAccuracy(ratio * 100) : null,
      latencyMs: totalMs || 0,
      completion: hasScoredAttempts ? 1 : null,
      hintUsed: !exposure && firstAttempts.some(result => result?.hintUsed === true),
      inputMode: 'unknown',
      scorerProvenance: 'memory-practice',
      data: record,
    }],
  });
  return practiceId;
}

export async function submitPractice(id, practiceData) {
  const { mode, protocol, chunkId, results = [], totalMs } = practiceData;
  const isTypedSpeedRun = mode === 'speed-run' && protocol === SPEED_RUN_TYPED_PROTOCOL;
  if (protocol !== undefined && !isTypedSpeedRun) {
    throw new ServerError('Unsupported practice protocol', { status: 400, code: 'VALIDATION_ERROR' });
  }
  const nowDate = new Date();
  const now = nowDate.toISOString();
  // Day-key in the user's local timezone (issue #2681): this practice is a
  // training-log entry feeding the SHARED unified streak, which now reads against
  // the user's local `today`. A full UTC ISO here (the old `date: now`) split to
  // the UTC day would drop a local-evening practice from today's streak. `date`
  // is a day-key (every reader does `String(date).split('T')[0]`); `timestamp`
  // keeps the exact instant, matching submitTrainingEntry's shape. Derive the day
  // from the SAME `nowDate` so a midnight boundary can't split date and timestamp.
  const timezone = await getUserTimezone();
  const todayLocal = await userLocalToday(nowDate);

  // Passive study is activity, not retrieval. Keep the event for time/streak
  // reporting, but do not touch mastery, retention, schedule, or correctness.
  // This also makes old clients that sent a synthetic `{ correct: true }` learn
  // result or legacy reveal-and-self-mark speed-run harmless: the service
  // ignores the payload entirely in this branch.
  if (!RETRIEVAL_PRACTICE_MODES.has(mode) && !isTypedSpeedRun) {
    const item = await getMemoryItem(id);
    if (!item) return null;
    // Re-reading the text right before its recall check gives the answers away.
    if (isMemorySpotCheckDue(item, nowDate)) await queueMemoryWrite(() => markStudiedWhileDueLocked(id, nowDate));
    const practiceId = await saveMemoryPracticeRun({
      memoryItemId: id,
      mode,
      chunkId: null,
      results,
      totalMs,
      date: todayLocal,
      timestamp: now,
      exposure: true,
    });
    console.log(`🧠 Memory exposure logged: ${item.id} mode=${mode}`);
    return { mastery: item.mastery, schedule: item.schedule, practiceId };
  }

  // Only the item load/edit/save runs under the store queue; the training-log
  // append does not depend on the item pre-image, so it stays outside the lock.
  const applied = await queueMemoryWrite(() => applyRetrievalPracticeLocked(id, { chunkId, results, nowDate, now, timezone, isTypedSpeedRun }));
  if (!applied) return null;
  const { item, correctCount, totalCount, scoredResults } = applied;

  const practiceId = await saveMemoryPracticeRun({
    memoryItemId: id,
    mode,
    chunkId: isTypedSpeedRun ? null : chunkId,
    results: scoredResults,
    totalMs,
    date: todayLocal,
    timestamp: now,
  });

  console.log(`🧠 Practice logged: ${item.id} mode=${mode} ${correctCount}/${totalCount} → next review in ${item.schedule.intervalDays}d`);
  return { mastery: item.mastery, schedule: item.schedule, practiceId };
}

async function markStudiedWhileDueLocked(id, now) {
  const items = await loadMemoryItems();
  const item = items.find(i => i.id === id);
  if (!isMemorySpotCheckDue(item, now)) return;
  item.mastery.retention.studiedWhileDueAt = now.toISOString();
  await saveMemoryItems(items);
}

// Mutation half of submitPractice. Callers must hold queueMemoryWrite.
async function applyRetrievalPracticeLocked(id, { chunkId, results, nowDate, now, timezone, isTypedSpeedRun = false }) {
  const items = await loadMemoryItems();
  const item = items.find(i => i.id === id);
  if (!item) return null;

  const spotCheckDue = isMemorySpotCheckDue(item, nowDate);
  if (isTypedSpeedRun && chunkId != null) {
    throw new ServerError('Typed speed-run does not accept a top-level chunkId', { status: 400, code: 'VALIDATION_ERROR' });
  }
  const effectiveResults = isTypedSpeedRun
    ? scoreTypedSpeedRunResults(item, results, { spotCheckDue })
    : results;
  const firstAttempts = isTypedSpeedRun ? effectiveResults : filterFirstAttempts(effectiveResults);
  if (!firstAttempts.length) {
    return { item, correctCount: 0, totalCount: 0, scoredResults: effectiveResults };
  }

  const correctCount = roundCredit(firstAttempts.reduce((sum, r) => sum + unhintedRecallCredit(r), 0));
  const ratio = meanUnhintedRecallCredit(firstAttempts);
  // Reading/exposing the text while a spot check is due invalidates unaided
  // recall credit for the audit verdict, matching `recordRecallCheck`.
  const policy = resolveSpotCheckPolicy(item, ratio, nowDate);
  if (policy.spotCheckDue) {
    recordRecallCheck(item, firstAttempts, nowDate);
  } else if (isMemoryItemDue(item, nowDate)) {
    const delayedResults = collectDelayedRecallResults(item, firstAttempts, nowDate, chunkId);
    if (delayedResults.length) recordRecallCheck(item, delayedResults, nowDate);
  }
  if (policy.settleSpotCheck && !policy.passedSpotCheck) {
    resumeTrainingAfterFailedSpotCheck(item, nowDate);
  }

  // Update chunk and element mastery. When answers followed passive study while
  // a spot check was due, record 0-credit attempts so lapsed units do not fall
  // back to cumulative accuracy or re-verify mastery from post-study answers.
  const masteryAttempts = policy.studiedWhileDue
    ? zeroMasteryAttemptCredit(firstAttempts)
    : firstAttempts;
  if (chunkId) {
    recordChunkResults(item, chunkId, masteryAttempts, now);
  } else {
    const resultsByChunk = new Map();
    for (const result of masteryAttempts) {
      if (!result.chunkId) continue;
      const bucket = resultsByChunk.get(result.chunkId) || [];
      bucket.push(result);
      resultsByChunk.set(result.chunkId, bucket);
    }
    for (const [resultChunkId, chunkResults] of resultsByChunk) {
      recordChunkResults(item, resultChunkId, chunkResults, now);
    }
  }

  // Update element-level mastery (for elements song)
  for (const r of masteryAttempts) {
    for (const [symbol, recalled] of resolveElementOutcomes(item, r)) {
      recordElementOutcome(item, symbol, recalled, now);
    }
  }

  // Recompute overall mastery percentage
  item.mastery.overallPct = computeOverallMastery(item);

  // Advance the spaced-repetition schedule from this session's accuracy. The
  // schedule is per-ITEM (mastery is per-chunk); practicing any part of an item
  // counts as reviewing it, so it resurfaces on the next review day rather than
  // staying due today. `mergeScheduleAdvance` gates interval growth to once per
  // day so the per-chunk submits of a spaced session don't compound the interval,
  // while a miss anywhere still resets the item to due-now.
  if (policy.passedSpotCheck) {
    completeSpotCheck(item, nowDate);
  } else if (!policy.spotCheckDue && promoteCompletedMastery(item, nowDate)) {
    item.mastery.overallPct = computeOverallMastery(item);
  } else if (!['attested', 'mastered'].includes(item.mastery.retention?.status)) {
    const advanced = advanceSchedule(item.schedule, policy.effectiveRatio, nowDate);
    item.schedule = mergeScheduleAdvance(item.schedule, advanced, nowDate, timezone);
  }

  item.updatedAt = now;
  await saveMemoryItems(items);
  return { item, correctCount, totalCount: firstAttempts.length, scoredResults: effectiveResults };
}

/**
 * Advance a memory item's spaced-repetition schedule from a POST-session
 * memory drill's accuracy ratio (0..1). Mirrors the schedule half of
 * `submitPractice` — a POST-session memory drill IS a review, so it should
 * reschedule the item and clear it from "Due Today" just like MemoryBuilder's
 * dedicated practice flow. Unlike `submitPractice`, this does NOT touch
 * chunk/element mastery — POST sessions don't carry the chunk/element-level
 * result data `submitPractice` uses for that.
 *
 * Returns the updated schedule, or `null` when `memoryItemId` is absent or
 * doesn't match a known item. The composed-session path uses
 * `applySessionToMemoryItems`, which gates tasks to scored retrieval types.
 */
export async function advanceScheduleFromSession(memoryItemId, ratio, now = new Date()) {
  if (!memoryItemId) return null;
  const timezone = await getUserTimezone();
  return queueMemoryWrite(() => advanceScheduleFromSessionLocked(memoryItemId, ratio, now, timezone));
}

async function advanceScheduleFromSessionLocked(memoryItemId, ratio, now, timezone) {
  const items = await loadMemoryItems();
  const item = items.find(i => i.id === memoryItemId);
  if (!item) return null;

  applyScheduleAdvanceToItem(item, ratio, now, timezone);
  await saveMemoryItems(items);

  console.log(`🧠 POST session reviewed ${item.id} → next review in ${item.schedule.intervalDays}d`);
  return item.schedule;
}

// In-place schedule advance shared by advanceScheduleFromSession (one load+save)
// and applySessionToMemoryItems (one load+save for the WHOLE session). Keeping a
// single core guarantees the consolidated one-pass path produces byte-identical
// schedule results to the legacy per-task path.
function applyScheduleAdvanceToItem(item, ratio, now, timezone, { spotCheckPolicy } = {}) {
  const policy = spotCheckPolicy ?? resolveSpotCheckPolicy(item, ratio, now);
  if (policy.settleSpotCheck) {
    if (policy.passedSpotCheck) completeSpotCheck(item, now);
    else resumeTrainingAfterFailedSpotCheck(item, now);
    item.updatedAt = now.toISOString();
    return item.schedule;
  }
  if (['attested', 'mastered'].includes(item.mastery?.retention?.status)) {
    item.updatedAt = now.toISOString();
    return item.schedule;
  }
  const advanced = advanceSchedule(item.schedule, policy.effectiveRatio, now);
  item.schedule = mergeScheduleAdvance(item.schedule, advanced, now, timezone);
  item.updatedAt = now.toISOString();
  return item.schedule;
}

// In-place mastery merge shared by mergeMasteryFromSession and
// applySessionToMemoryItems — same single-core-of-truth rationale as
// applyScheduleAdvanceToItem above.
function applyMasteryMergeToItem(item, questions, now, { skipSpotCheck = false, spotCheckPolicy } = {}) {
  const nowIso = now.toISOString();
  const ratio = meanUnhintedRecallCredit(questions);
  const policy = spotCheckPolicy ?? resolveSpotCheckPolicy(item, ratio, now, { skipSpotCheck });
  const shouldSettleSpotCheck = policy.settleSpotCheck && isMemorySpotCheckDue(item, now);
  if (shouldSettleSpotCheck && !policy.passedSpotCheck) {
    resumeTrainingAfterFailedSpotCheck(item, now);
  }
  const masteryAttempts = policy.studiedWhileDue
    ? zeroMasteryAttemptCredit(questions)
    : questions;
  for (const q of masteryAttempts) {
    const credit = unhintedRecallCredit(q);
    if (q.chunkId) {
      if (!item.mastery.chunks[q.chunkId]) {
        item.mastery.chunks[q.chunkId] = { correct: 0, attempts: 0, lastPracticed: null };
      }
      const chunk = item.mastery.chunks[q.chunkId];
      chunk.attempts += 1;
      chunk.correct = Math.round((chunk.correct + credit) * 10000) / 10000;
      chunk.lastPracticed = nowIso;
      pushRecent(chunk, credit);
      preserveStatMastery(chunk, nowIso);
    }
    for (const [symbol, recalled] of resolveElementOutcomes(item, q)) {
      recordElementOutcome(item, symbol, recalled, nowIso);
    }
  }

  item.mastery.overallPct = computeOverallMastery(item);
  if (shouldSettleSpotCheck && policy.passedSpotCheck) {
    completeSpotCheck(item, now);
  } else if (!policy.spotCheckDue && promoteCompletedMastery(item, now)) {
    item.mastery.overallPct = computeOverallMastery(item);
  }
  item.updatedAt = nowIso;
  return item.mastery;
}

/**
 * Merge a POST session's per-question memory drill results into an item's
 * chunk/element mastery (`item.mastery.chunks`/`item.mastery.elements`) —
 * the mastery half of what `submitPractice` does, deferred out of #2010
 * (schedule-only) into #2016 because POST-session answers didn't carry
 * chunk/element attribution until `usePostSession.js`'s `submitAnswer` started
 * preserving `q.chunkId` / `q.element` onto each answer.
 *
 * Unlike `submitPractice` (one `chunkId` for the whole batch — a dedicated
 * chunk-practice session), a POST-session memory-sequence drill can span
 * several chunks and a memory-element-flash drill spans several elements, so
 * this buckets PER-QUESTION by whichever attribution that question carries.
 * Questions with neither `chunkId` nor `element` (e.g. an unsupported/legacy
 * shape) are counted toward correctness of nothing — they simply don't shift
 * `item.mastery`.
 *
 * Returns the updated mastery, or `null` when `memoryItemId`/`questions` are
 * absent or the id doesn't match a known item.
 */
export function mergeMasteryFromSession(memoryItemId, questions, now = new Date()) {
  if (!memoryItemId || !Array.isArray(questions) || !questions.length) return Promise.resolve(null);
  return queueMemoryWrite(() => mergeMasteryFromSessionLocked(memoryItemId, questions, now));
}

async function mergeMasteryFromSessionLocked(memoryItemId, questions, now) {
  const items = await loadMemoryItems();
  const item = items.find(i => i.id === memoryItemId);
  if (!item) return null;

  const expanded = expandMemoryQuestionResults(questions);
  const attempts = expanded.filter(q => q?.unseen !== true);
  if (!attempts.length) return null;
  const hasUnseen = (Array.isArray(questions) && questions.some(q => q?.unseen === true))
    || attempts.length < expanded.length;
  applyMasteryMergeToItem(item, attempts, now, { skipSpotCheck: hasUnseen });
  await saveMemoryItems(items);

  console.log(`🧠 POST session mastery merged: ${item.id} ${attempts.length} answers → ${item.mastery.overallPct}% overall`);
  return item.mastery;
}

/**
 * Consolidated post-session memory bookkeeping: advance schedule AND merge
 * chunk/element mastery for every memory drill in a session, reading and writing
 * the shared memory-items file exactly ONCE regardless of task count (the
 * previous path did 2 full read-modify-write round-trips PER memory task). A
 * task is a memory drill iff it carries a `memoryItemId` — the only tasks the
 * submit path attaches one to (POST_SUPPORTED_MEMORY_TYPES). Tasks targeting
 * the same `memoryItemId` are grouped so delayed recall, spot checks, schedule
 * advancement, and mastery merging evaluate the combined session once per item.
 *
 * @param {Array<{memoryItemId?, questions?}>} tasks - the session's scored tasks
 * @returns {Promise<{updated:number}>} how many memory items were touched
 */
export async function applySessionToMemoryItems(tasks, now = new Date()) {
  const memoryTasks = (Array.isArray(tasks) ? tasks : []).filter(t => (
    t?.memoryItemId
    && (!t.type || ['memory-fill-blank', 'memory-sequence', 'memory-element-flash'].includes(t.type))
  ));
  if (!memoryTasks.length) return { updated: 0 };
  const timezone = await getUserTimezone();
  return queueMemoryWrite(() => applySessionToMemoryItemsLocked(memoryTasks, now, timezone));
}

async function applySessionToMemoryItemsLocked(memoryTasks, now, timezone) {
  const items = await loadMemoryItems();
  const tasksByItemId = new Map();
  for (const task of memoryTasks) {
    const bucket = tasksByItemId.get(task.memoryItemId) || [];
    bucket.push(task);
    tasksByItemId.set(task.memoryItemId, bucket);
  }

  let updated = 0;
  for (const [memoryItemId, itemTasks] of tasksByItemId) {
    const item = items.find(i => i.id === memoryItemId);
    if (!item) continue;

    const questions = [];
    let hasUnseen = false;
    for (const task of itemTasks) {
      const expanded = expandMemoryQuestionResults(task.questions);
      const seen = expanded.filter(q => q?.unseen !== true);
      if ((Array.isArray(task.questions) && task.questions.some(q => q?.unseen === true))
        || seen.length < expanded.length) {
        hasUnseen = true;
      }
      questions.push(...filterFirstAttempts(seen));
    }
    if (!questions.length) continue;

    const spotCheckDue = isMemorySpotCheckDue(item, now);
    const itemDue = isMemoryItemDue(item, now);
    // Partial early-finish spot-checks lack whole-item evidence: record only
    // seen per-unit mastery and keep the audit due without completing, lapsing,
    // recording a recall check, or advancing the schedule.
    const partialSpotCheck = spotCheckDue && hasUnseen;
    const ratio = meanUnhintedRecallCredit(questions);
    const spotCheckPolicy = resolveSpotCheckPolicy(item, ratio, now, { skipSpotCheck: partialSpotCheck });
    if (spotCheckPolicy.spotCheckDue) {
      if (!partialSpotCheck) recordRecallCheck(item, questions, now);
    } else if (itemDue) {
      const delayedResults = collectDelayedRecallResults(item, questions, now);
      if (delayedResults.length) recordRecallCheck(item, delayedResults, now);
    }
    if (!partialSpotCheck) applyScheduleAdvanceToItem(item, ratio, now, timezone, { spotCheckPolicy });
    applyMasteryMergeToItem(item, questions, now, { skipSpotCheck: partialSpotCheck, spotCheckPolicy });
    updated += 1;
    console.log(`🧠 POST session reviewed ${item.id} → next review in ${item.schedule.intervalDays}d`);
  }

  if (updated) await saveMemoryItems(items);
  return { updated };
}

