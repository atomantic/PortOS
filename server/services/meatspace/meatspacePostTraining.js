/**
 * POST Training Log Service
 *
 * Tracks practice sessions separate from scored POST history.
 * Training mode: progressive difficulty, hints, immediate feedback.
 */

import { randomUUID } from 'node:crypto';
import { todayInTimezone } from '../../lib/timezone.js';
import { getUserTimezone, userLocalToday } from '../userTimezone.js';
import { filterPostEvidenceRecords, recordDayKey, ymdShift } from '../../lib/post/postStreak.js';
import { hasStrictPostRecordEvidence } from '../../lib/post/postEvidence.js';
import { isMemorySequenceSelfPaced, scoreMemoryDrill } from '../../lib/post/postMemoryText.js';
import { MATH_DRILL_TYPES, POST_SUPPORTED_MEMORY_TYPES } from '../../lib/post/postDrillTypes.js';
import { scrubHomePath } from '../../lib/homePath.js';
import { getUnifiedActivityStreak } from '../postActivityStreak.js';
import { getAllTrainingEntries } from '../postTrainingLogStore.js';
import { saveStoredTrainingRun } from '../postRunStore.js';
import { COGNITIVE_DRILL_TYPES, scoreCognitiveDrill } from './meatspacePostCognitive.js';
import { applySessionToLearnCards, scoreLearnTasks } from './meatspacePostLearn.js';
import { applySessionToMemoryItems } from './meatspacePostMemory.js';
import { scoreDrill } from './postDrillGenerators.js';
import { syncReviewScheduleForSession } from './postProgress.js';
import { deriveTaskCompletion, trainingEntryTask } from './postSkillEvidence.js';

export { getAllTrainingEntries };

function rescoreMathTrainingAttempt(attempt) {
  const mathConfig = attempt.difficulty && typeof attempt.difficulty === 'object'
    ? attempt.difficulty
    : (attempt.config && typeof attempt.config === 'object' ? attempt.config : {});
  const mathTimeLimitMs = (mathConfig.timeLimitSec ?? 120) * 1000;
  const sanitizedQuestions = attempt.questions.map((question) => {
    const { correct: _qCorrect, ...qRest } = question || {};
    return qRest;
  });
  const scored = scoreDrill(attempt.drillType, sanitizedQuestions, mathTimeLimitMs, mathConfig, { selfPaced: true });
  const declaredCount = Number.isInteger(attempt.questionCount) && attempt.questionCount > 0
    ? attempt.questionCount
    : 0;
  const plannedTotal = Math.max(scored.totalCount, declaredCount);
  if (plannedTotal <= scored.totalCount) return scored;
  const correctCount = scored.questions.filter((question) => question?.correct === true).length;
  return {
    ...scored,
    totalCount: plannedTotal,
    completion: plannedTotal > 0 ? scored.answeredCount / plannedTotal : null,
    score: plannedTotal > 0 ? Math.round((correctCount / plannedTotal) * 100) : 0,
  };
}

function trainingAttempt(runId, attempt, position, localDay, startedAt, status = 'completed') {
  // Training uses the same server-authoritative deterministic scorer as scored
  // sessions. The client sends drillData + raw answers for immediate feedback,
  // but its correctness, score, error counts, and cost metrics are advisory.
  const hasAnswerKey = attempt.drillData?.type === attempt.drillType;
  const isMemory = POST_SUPPORTED_MEMORY_TYPES.includes(attempt.drillType) && Array.isArray(attempt.questions) && attempt.questions.length > 0;
  const isMath = MATH_DRILL_TYPES.includes(attempt.drillType) && Array.isArray(attempt.questions) && attempt.questions.length > 0;
  const memoryTimeLimitMs = (attempt.difficulty?.timeLimitSec ?? attempt.config?.timeLimitSec ?? 120) * 1000;
  const memorySelfPaced = attempt.drillType === 'memory-sequence'
    ? isMemorySequenceSelfPaced(attempt)
    : true;
  const scored = COGNITIVE_DRILL_TYPES.includes(attempt.drillType) && hasAnswerKey
    ? scoreCognitiveDrill(attempt.drillType, attempt.drillData, attempt.questions || [])
    : isMemory
      ? scoreMemoryDrill(attempt.drillType, attempt.questions, memoryTimeLimitMs, {
        selfPaced: memorySelfPaced,
      })
      : isMath
        ? rescoreMathTrainingAttempt(attempt)
        : null;
  const normalized = scored ? { ...attempt, ...scored, scorerProvenance: 'server-deterministic' } : attempt;
  const questionCount = scored
    ? (scored.totalCount ?? scored.questions.length)
    : normalized.questionCount ?? normalized.questions?.length ?? 0;
  const correctCount = scored
    ? scored.questions.filter((question) => question?.correct === true).length
    : normalized.correctCount
    ?? normalized.questions?.filter((question) => question?.correct === true).length
    ?? 0;
  const score = normalized.score !== undefined
    ? normalized.score
    : (questionCount > 0 ? (correctCount / questionCount) * 100 : null);
  const id = normalized.id || `${runId}:attempt:${position}`;
  const record = {
    id,
    runId,
    ...(status === 'lapsed' ? { status } : {}),
    date: localDay,
    timestamp: startedAt,
    module: normalized.module,
    drillType: normalized.drillType,
    ...(normalized.memoryItemId ? { memoryItemId: normalized.memoryItemId } : {}),
    ...(normalized.extraPractice === true ? { extraPractice: true } : {}),
    questionCount,
    correctCount,
    totalMs: normalized.latencyMs ?? normalized.totalMs ?? 0,
    ...(Array.isArray(normalized.questions) ? { questions: normalized.questions } : {}),
    difficulty: normalized.difficulty !== undefined ? normalized.difficulty : (normalized.config ?? null),
    configVersion: normalized.configVersion || null,
    correct: scored
      ? (questionCount > 0 ? correctCount === questionCount : null)
      : normalized.correct !== undefined ? normalized.correct : (questionCount > 0 ? correctCount === questionCount : null),
    score,
    completion: normalized.completion !== undefined
      ? normalized.completion
      : Array.isArray(normalized.questions) && normalized.questions.some((q) => q != null && Object.hasOwn(q, 'answered'))
        ? deriveTaskCompletion({
          type: normalized.drillType,
          questions: normalized.questions,
          totalCount: Math.max(questionCount, normalized.questions.length),
        })
        : (questionCount > 0 ? 1 : null),
    hintUsed: normalized.hintUsed === true,
    confidence: normalized.confidence ?? null,
    inputMode: normalized.inputMode || 'unknown',
    scorerProvenance: normalized.scorerProvenance || 'post-client',
    ...Object.fromEntries([
      'accuracy', 'avgResponseMs', 'answeredCount', 'totalCount', 'attemptCount', 'errorCount',
      'medianMs', 'bestMs', 'span', 'hits', 'misses', 'omissions', 'commissionErrors',
      'falseAlarms', 'correctRejections', 'switchCostMs', 'switchAccuracy', 'repeatAccuracy',
      'congruencyCostMs', 'congruentAccuracy', 'incongruentAccuracy', 'falseAlarmRate',
      'latencyDistributionMs',
    ].filter(key => normalized[key] !== undefined).map(key => [key, normalized[key]])),
  };
  record.activityEvidence = status !== 'lapsed' && hasStrictPostRecordEvidence(record);
  return {
    id,
    module: record.module,
    drillType: record.drillType,
    difficulty: record.difficulty,
    configVersion: record.configVersion,
    correct: record.correct,
    score: record.score,
    latencyMs: record.totalMs,
    completion: record.completion,
    hintUsed: record.hintUsed,
    confidence: record.confidence,
    inputMode: record.inputMode,
    scorerProvenance: record.scorerProvenance,
    data: record,
  };
}

/** Atomically save a complete training run. Stable ids make retries idempotent. */
export async function submitTrainingRun(input) {
  const nowDate = new Date();
  const now = nowDate.toISOString();
  const startedAt = input.startedAt || now;
  const completedAt = input.completedAt || now;
  const localDay = await userLocalToday(new Date(startedAt));
  const status = input.status === 'lapsed' ? 'lapsed' : 'completed';
  const attempts = await scoreLearnTasks(input.attempts);
  const builtAttempts = attempts.map((attempt, position) => trainingAttempt(input.id, attempt, position, localDay, startedAt, status));
  const activityEvidence = status !== 'lapsed' && builtAttempts.some((attempt) => attempt.data?.activityEvidence === true);
  const run = {
    id: input.id,
    mode: 'training',
    localDay,
    startedAt,
    completedAt,
    status,
    planned: input.planned || {
      modules: [...new Set(input.attempts.map((attempt) => attempt.module))],
      drillTypes: input.attempts.map((attempt) => attempt.drillType),
    },
    data: { id: input.id, mode: 'training', localDay, startedAt, completedAt, ...(status === 'lapsed' ? { status } : {}), activityEvidence },
    attempts: builtAttempts,
  };
  const saved = await saveStoredTrainingRun(run);
  if (saved.isNew && status !== 'lapsed') {
    // Practice in Train is still the first attempt at a due item or card, so it
    // settles the same review a scored session would. Otherwise the next session
    // would record a "first attempt" the user has just rehearsed.
    const tasks = saved.run.attempts.map((attempt) => ({ ...(attempt.data || {}), type: attempt.drillType }));
    try {
      await applySessionToMemoryItems(tasks, nowDate);
    } catch (err) {
      console.error(`❌ POST training memory update failed (run ${run.id} still saved): ${scrubHomePath(err?.message || String(err))}`);
    }
    try {
      await applySessionToLearnCards(tasks, nowDate);
    } catch (err) {
      console.error(`❌ POST training Learn card update failed (run ${run.id} still saved): ${scrubHomePath(err?.message || String(err))}`);
    }
  }
  // Training is skill evidence, so a newly-saved run also reconciles the same
  // mastered-skill retention schedule as a scored session. Keep this AFTER the
  // atomic run transaction and gate it to first insert: a dropped-response retry
  // must not advance/reset retention twice. As with scored-session bookkeeping,
  // a secondary schedule failure cannot turn a durable save into a false 500.
  const evidencedAttempts = saved.run.attempts.filter((attempt) => attempt.data?.activityEvidence !== false);
  if (saved.isNew && status !== 'lapsed' && activityEvidence) {
    try {
      await syncReviewScheduleForSession({
        tasks: evidencedAttempts.map((attempt) => trainingEntryTask(attempt.data || attempt)),
      }, new Date(saved.run.completedAt || now));
    } catch (err) {
      console.error(`❌ POST training retention sync failed (run ${run.id} still saved): ${scrubHomePath(err?.message || String(err))}`);
    }
  }
  console.log(`🏋️ Training run ${saved.isNew ? 'saved' : 'updated'}: ${run.attempts.length} attempt(s)`);
  return {
    id: saved.run.id,
    mode: 'training',
    localDay: saved.run.localDay,
    startedAt: saved.run.startedAt,
    completedAt: saved.run.completedAt,
    ...(saved.run.status === 'lapsed' ? { status: saved.run.status } : {}),
    activityEvidence,
    attemptCount: saved.run.attempts.length,
    attempts: saved.run.attempts.map((attempt) => attempt.data),
  };
}

/**
 * Submit a training practice entry after a training-mode drill completes.
 */
export async function submitTrainingEntry(entry) {
  const runId = entry.runId || (entry.id ? `training-entry:${entry.id}` : randomUUID());
  const result = await submitTrainingRun({
    id: runId,
    attempts: [{ ...entry, id: entry.id || randomUUID(), latencyMs: entry.totalMs }],
  });
  const record = result.attempts[0];
  console.log(`🏋️ Training logged: ${record.module}/${record.drillType} ${record.correctCount}/${record.questionCount}`);
  return record;
}

/**
 * Get training stats: per-drill practice counts, streaks, recent activity.
 *
 * The streak comes from the SHARED unified streak (`getUnifiedActivityStreak` in
 * postActivityStreak.js) — the exact same number the launcher, dashboard widgets,
 * and Progress page show — so the Morse trainer can no longer disagree with them
 * (issue #2091). It counts BOTH scored sessions and training-log entries over
 * ALL history; only the per-drill breakdown below is windowed.
 */
export async function getTrainingStats(days = 30, history) {
  const atDate = new Date();
  const allEntries = filterPostEvidenceRecords(history?.training ?? await getAllTrainingEntries());
  const timezone = await getUserTimezone();
  const todayStr = todayInTimezone(timezone, atDate);

  let entries = allEntries;
  if (days > 0) {
    // Window off the user's local today (DST-safe day math) so the cutoff matches
    // the local-day strings the training/practice writers now stamp (issue #2681);
    // a UTC-day cutoff would clip the oldest local day or admit an extra one.
    const cutoffStr = ymdShift(todayStr, -days);
    entries = allEntries.filter(e => {
      const date = recordDayKey(e, timezone);
      return date && date >= cutoffStr;
    });
  }

  // Group by drill type (windowed)
  const byDrill = {};
  for (const e of entries) {
    const key = `${e.module}:${e.drillType}`;
    if (!byDrill[key]) byDrill[key] = { practiceCount: 0, totalCorrect: 0, totalQuestions: 0, totalMs: 0, dates: new Set() };
    byDrill[key].practiceCount++;
    byDrill[key].totalCorrect += e.correctCount || 0;
    byDrill[key].totalQuestions += e.questionCount || 0;
    byDrill[key].totalMs += e.totalMs || 0;
    const date = recordDayKey(e, timezone);
    if (date) byDrill[key].dates.add(date);
  }

  // ONE unified streak across sessions + training (shared helper, ALL history).
  // Pass allEntries (already loaded above) rather than re-fetching via
  // getAllTrainingEntries() — postActivityStreak.js takes training as a
  // parameter specifically so it doesn't need to import this module.
  const { current: currentStreak, longest: longestStreak } = await getUnifiedActivityStreak(allEntries, todayStr, timezone, history);
  const activeDays = new Set(entries.map(e => recordDayKey(e, timezone)).filter(Boolean)).size;

  // Summarize
  const summary = {};
  for (const [key, stats] of Object.entries(byDrill)) {
    summary[key] = {
      practiceCount: stats.practiceCount,
      accuracy: stats.totalQuestions > 0 ? Math.round((stats.totalCorrect / stats.totalQuestions) * 100) : 0,
      totalMs: stats.totalMs,
      daysActive: stats.dates.size,
    };
  }

  return {
    days,
    activeDays,
    totalEntries: entries.length,
    currentStreak,
    longestStreak,
    byDrill: summary,
  };
}
