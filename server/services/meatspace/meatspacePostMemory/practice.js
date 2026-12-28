/**
 * Practice session submission and spaced-repetition / mastery advancement.
 */

import { randomUUID } from 'node:crypto';
import { getUserTimezone, userLocalToday } from '../../userTimezone.js';
import { advanceSchedule, mergeScheduleAdvance } from '../../../lib/spacedRepetition.js';
import { normalizeRecall } from '../../../lib/post/postMemoryText.js';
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
  resumeTrainingAfterFailedSpotCheck,
  unhintedRecallCredit,
} from './mastery.js';

// Only these modes are scored retrieval. Learn, flash-card study, and other
// non-scored surfaces may record time/activity, but must never promote mastery
// or move the spaced-repetition schedule from a self-reported exposure.
const RETRIEVAL_PRACTICE_MODES = new Set(['spaced', 'sequence', 'fill-blank', 'element-flash']);

function recordChunkResults(item, chunkId, results, nowIso) {
  if (!item.mastery.chunks[chunkId]) {
    item.mastery.chunks[chunkId] = { correct: 0, attempts: 0, lastPracticed: null };
  }
  const chunk = item.mastery.chunks[chunkId];
  chunk.attempts += results.length;
  chunk.correct += results.filter(r => r.correct && r.hintUsed !== true).length;
  chunk.lastPracticed = nowIso;
  for (const result of results) pushRecent(chunk, Boolean(result.correct && result.hintUsed !== true));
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

/**
 * Resolve per-element mastery outcomes for a single question/practice result.
 * Hinted answers never promote element mastery. For multi-element sequence
 * lines, each target element is credited individually when its normalized
 * element name appears in the user's recalled text.
 */
function resolveElementOutcomes(item, result) {
  if (!result || result.hintUsed === true) return [];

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

async function saveMemoryPracticeRun({ memoryItemId, mode, chunkId, results, totalMs, date, timestamp, exposure = false }) {
  const practiceId = randomUUID();
  const runId = `memory-practice:${practiceId}`;
  const correctCount = results.filter(result => result.correct).length;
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
      correct: correctCount,
      total: results.length,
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
      correct: exposure || results.length === 0 ? null : correctCount === results.length,
      score: exposure || results.length === 0 ? null : (correctCount / results.length) * 100,
      latencyMs: totalMs || 0,
      completion: exposure || results.length === 0 ? null : 1,
      hintUsed: !exposure && results.some(result => result?.hintUsed === true),
      inputMode: 'unknown',
      scorerProvenance: 'memory-practice',
      data: record,
    }],
  });
  return practiceId;
}

export async function submitPractice(id, practiceData) {
  const { mode, chunkId, results = [], totalMs } = practiceData;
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
  // result harmless: the service ignores the payload entirely in this branch.
  if (!RETRIEVAL_PRACTICE_MODES.has(mode)) {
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
  const applied = await queueMemoryWrite(() => applyRetrievalPracticeLocked(id, { chunkId, results, nowDate, now, timezone }));
  if (!applied) return null;
  const { item, correctCount } = applied;

  const practiceId = await saveMemoryPracticeRun({
    memoryItemId: id,
    mode,
    chunkId,
    results,
    totalMs,
    date: todayLocal,
    timestamp: now,
  });

  console.log(`🧠 Practice logged: ${item.id} mode=${mode} ${correctCount}/${results.length} → next review in ${item.schedule.intervalDays}d`);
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
async function applyRetrievalPracticeLocked(id, { chunkId, results, nowDate, now, timezone }) {
  const items = await loadMemoryItems();
  const item = items.find(i => i.id === id);
  if (!item) return null;

  const correctCount = results.filter(r => r.correct).length;
  const ratio = results.length ? correctCount / results.length : 0;
  const spotCheckDue = isMemorySpotCheckDue(item, nowDate);
  if (spotCheckDue) {
    recordRecallCheck(item, results, nowDate);
  } else if (isMemoryItemDue(item, nowDate)) {
    const delayedResults = collectDelayedRecallResults(item, results, nowDate, chunkId);
    if (delayedResults.length) recordRecallCheck(item, delayedResults, nowDate);
  }
  if (spotCheckDue && ratio < MASTERY_TARGET_ACCURACY) {
    resumeTrainingAfterFailedSpotCheck(item, nowDate);
  }

  // Update chunk mastery
  if (chunkId) {
    recordChunkResults(item, chunkId, results, now);
  } else {
    const resultsByChunk = new Map();
    for (const result of results) {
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
  if (results) {
    for (const r of results) {
      for (const [symbol, recalled] of resolveElementOutcomes(item, r)) {
        recordElementOutcome(item, symbol, recalled, now);
      }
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
  if (spotCheckDue && ratio >= MASTERY_TARGET_ACCURACY) {
    completeSpotCheck(item, nowDate);
  } else if (!spotCheckDue && promoteCompletedMastery(item, nowDate)) {
    item.mastery.overallPct = computeOverallMastery(item);
  } else if (!['attested', 'mastered'].includes(item.mastery.retention?.status)) {
    const advanced = advanceSchedule(item.schedule, ratio, nowDate);
    item.schedule = mergeScheduleAdvance(item.schedule, advanced, nowDate, timezone);
  }

  item.updatedAt = now;
  await saveMemoryItems(items);
  return { item, correctCount };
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
function applyScheduleAdvanceToItem(item, ratio, now, timezone) {
  const normalizedRatio = normalizeAccuracy(ratio);
  if (isMemorySpotCheckDue(item, now)) {
    if (meetsAccuracyThreshold(normalizedRatio, MASTERY_TARGET_ACCURACY)) completeSpotCheck(item, now);
    else resumeTrainingAfterFailedSpotCheck(item, now);
    item.updatedAt = now.toISOString();
    return item.schedule;
  }
  if (['attested', 'mastered'].includes(item.mastery?.retention?.status)) {
    item.updatedAt = now.toISOString();
    return item.schedule;
  }
  const advanced = advanceSchedule(item.schedule, normalizedRatio, now);
  item.schedule = mergeScheduleAdvance(item.schedule, advanced, now, timezone);
  item.updatedAt = now.toISOString();
  return item.schedule;
}

// In-place mastery merge shared by mergeMasteryFromSession and
// applySessionToMemoryItems — same single-core-of-truth rationale as
// applyScheduleAdvanceToItem above.
function applyMasteryMergeToItem(item, questions, now, { skipSpotCheck = false } = {}) {
  const nowIso = now.toISOString();
  const ratio = meanUnhintedRecallCredit(questions);
  const spotCheckDue = !skipSpotCheck && isMemorySpotCheckDue(item, now);
  if (spotCheckDue && !meetsAccuracyThreshold(ratio, MASTERY_TARGET_ACCURACY)) {
    resumeTrainingAfterFailedSpotCheck(item, now);
  }
  for (const q of questions) {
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
  if (spotCheckDue && meetsAccuracyThreshold(ratio, MASTERY_TARGET_ACCURACY)) {
    completeSpotCheck(item, now);
  } else if (!spotCheckDue && promoteCompletedMastery(item, now)) {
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
 * submit path attaches one to (POST_SUPPORTED_MEMORY_TYPES). Per task the
 * schedule ratio is correct-over-total, matching the legacy per-task caller.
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
  let updated = 0;
  for (const task of memoryTasks) {
    const item = items.find(i => i.id === task.memoryItemId);
    if (!item) continue;
    const expanded = expandMemoryQuestionResults(task.questions);
    const questions = expanded.filter(q => q?.unseen !== true);
    if (!questions.length) continue;
    const hasUnseen = (Array.isArray(task.questions) && task.questions.some(q => q?.unseen === true))
      || questions.length < expanded.length;
    const spotCheckDue = isMemorySpotCheckDue(item, now);
    // Partial early-finish spot-checks lack whole-item evidence: record only
    // seen per-unit mastery and keep the audit due without completing, lapsing,
    // recording a recall check, or advancing the schedule.
    const partialSpotCheck = spotCheckDue && hasUnseen;
    const ratio = meanUnhintedRecallCredit(questions);
    if (spotCheckDue) {
      if (!partialSpotCheck) recordRecallCheck(item, questions, now);
    } else if (isMemoryItemDue(item, now)) {
      const delayedResults = collectDelayedRecallResults(item, questions, now);
      if (delayedResults.length) recordRecallCheck(item, delayedResults, now);
    }
    if (!partialSpotCheck) applyScheduleAdvanceToItem(item, ratio, now, timezone);
    applyMasteryMergeToItem(item, questions, now, { skipSpotCheck: partialSpotCheck });
    updated += 1;
    console.log(`🧠 POST session reviewed ${item.id} → next review in ${item.schedule.intervalDays}d`);
  }

  if (updated) await saveMemoryItems(items);
  return { updated };
}

