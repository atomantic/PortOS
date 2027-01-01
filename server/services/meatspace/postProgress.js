/** Aggregates POST progress, skill evidence, and progression ladder history. */

import { APPLIED_NUMERACY_DRILL_TYPE, APPLIED_NUMERACY_DIFFICULTIES } from '../../lib/post/postAppliedNumeracy.js';
import { MATH_DRILL_TYPES } from '../../lib/post/postDrillTypes.js';
import {
  MATH_LADDER_TYPES,
  MATH_LADDER_MASTERY_DEFAULTS,
  isMathLadderType,
  mathLadderLevelForConfig,
  resolveMathLadderLevel,
} from '../../lib/post/postMathLadder.js';
import { resolveMultiplicationLevel, MASTERY_DEFAULTS } from '../../lib/post/postMultiplicationLadder.js';
import { POWERS_MASTERY_DEFAULTS, powersTechniqueForPair, resolvePowersLevel } from '../../lib/post/postPowersLadder.js';
import {
  createProgression,
  cognitiveLadder,
  cognitiveLevelConfig,
  resolveCognitiveProgression,
  COGNITIVE_LADDER_TYPES,
  COGNITIVE_MASTERY_DEFAULTS,
} from '../../lib/post/postProgression.js';
import {
  getMemoryItems,
  isMemoryItemDue,
  partitionCausalMemoryItems,
  summarizeDelayedRecall,
  MASTERY_TARGET_ACCURACY,
} from './meatspacePostMemory.js';
import { isMemoryItemEnabled } from '../../lib/post/postTopics.js';
import { getPostConfig } from './postConfig.js';
import { getLearnMetrics } from './meatspacePostLearn.js';
import { getMorseDifficultySummary } from './meatspacePostMorse.js';
import { applySessionToReviewSchedule, getRetentionReport } from './meatspacePostReview.js';
import {
  computeUnifiedStreak,
  filterPostEvidenceHistory,
  isCausalPostDate,
  recordDayKey,
  ymdShift,
} from '../../lib/post/postStreak.js';
import { todayInTimezone } from '../../lib/timezone.js';
import { scrubHomePath } from '../../lib/homePath.js';
import { getUserTimezone } from '../userTimezone.js';
import { POST_BENCHMARK_PROTOCOL, benchmarkCompatibility, isBenchmarkSession } from './postBenchmark.js';
import { loadPostHistory } from './postSessionHistory.js';
import {
  deriveTaskAccuracy,
  deriveTaskCompletion,
  deriveTaskAvgResponseMs,
  isLapsedPostRecord,
  skillEvidenceSessions,
} from './postSkillEvidence.js';

// Request-scoped index cache keyed by the ephemeral `history` object returned
// by `loadPostHistory()` (or passed directly by callers) and then by `timezone`.
// Using a WeakMap keeps the index strictly ephemeral — once the request's
// `history` object is unreachable, the index is GC'd, preserving the stateless
// read-time timezone re-keying invariant in `postSessionHistory.js`.
const preparedHistoryCache = new WeakMap();

function positiveFiniteMs(value) {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function sessionDurationMs(session) {
  return positiveFiniteMs(session?.durationMs) || positiveFiniteMs(session?.actualDurationMs);
}

function sessionTimestampMs(session) {
  const raw = session?.completedAt || session?.startedAt || session?.timestamp;
  if (!raw) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

function parseTimestampMs(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || !value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

// Exposure boundary timestamp: anchor to stable `startedAt` first (matching
// `recordDayKey`'s `INSTANT_FIELDS` contract in `postStreak.js`) because
// `completedAt` moves on idempotent session resubmits and can cross midnight.
// Falls back to `completedAt` and `timestamp` when `startedAt` is absent/invalid.
function exposureTimestampMs(record) {
  if (!record || typeof record !== 'object') return null;
  for (const field of ['startedAt', 'completedAt', 'timestamp']) {
    const ms = parseTimestampMs(record[field]);
    if (ms != null) return ms;
  }
  return null;
}

function buildPreparedHistoryIndex(history, timezone) {
  const rawSessions = Array.isArray(history?.sessions) ? history.sessions : [];
  const rawTraining = Array.isArray(history?.training) ? history.training : [];
  const { sessions: scoredSessions, training } = filterPostEvidenceHistory({
    sessions: rawSessions,
    training: rawTraining,
  });
  const evidenceSessions = skillEvidenceSessions(scoredSessions, training);

  const sessionDayKeys = new Array(scoredSessions.length);
  const nonBenchmarkDayKeys = [];
  for (let i = 0; i < scoredSessions.length; i += 1) {
    const session = scoredSessions[i];
    const dayKey = recordDayKey(session, timezone);
    sessionDayKeys[i] = dayKey;
    if (!isBenchmarkSession(session)) {
      nonBenchmarkDayKeys.push(dayKey);
    }
  }

  const evidenceSessionCount = nonBenchmarkDayKeys.length;
  const annotated = new Array(evidenceSessions.length);
  const trainingDayKeys = new Array(training.length);
  const trainingTasks = new Array(training.length);

  for (let i = 0; i < evidenceSessions.length; i += 1) {
    const session = evidenceSessions[i];
    let dayKey;
    if (i < evidenceSessionCount) {
      dayKey = nonBenchmarkDayKeys[i];
    } else {
      const trainingIndex = i - evidenceSessionCount;
      const entry = training[trainingIndex];
      dayKey = recordDayKey(session, timezone);
      // Preserve exact recordDayKey semantics if a synthetic training entry
      // carries `startedAt`/`completedAt` in addition to `timestamp`.
      trainingDayKeys[trainingIndex] = (entry?.startedAt != null || entry?.completedAt != null)
        ? recordDayKey(entry, timezone)
        : dayKey;
      trainingTasks[trainingIndex] = session.tasks?.[0];
    }
    annotated[i] = {
      session,
      index: i,
      dayKey,
      day: dayKey || '',
      ts: sessionTimestampMs(session),
    };
  }

  annotated.sort((a, b) => {
    if (a.day !== b.day) return a.day.localeCompare(b.day);
    if (a.ts != null && b.ts != null && a.ts !== b.ts) return a.ts - b.ts;
    return a.index - b.index;
  });

  const tasksByType = new Map();
  for (let i = 0; i < annotated.length; i += 1) {
    const { session, dayKey } = annotated[i];
    const tasks = session.tasks;
    if (!tasks?.length) continue;
    for (let j = 0; j < tasks.length; j += 1) {
      const task = tasks[j];
      const type = task?.type;
      if (!type) continue;
      let bucket = tasksByType.get(type);
      if (!bucket) {
        bucket = [];
        tasksByType.set(type, bucket);
      }
      bucket.push({ task, dayKey, evidenceMode: session.evidenceMode });
    }
  }

  return {
    sessionsRef: rawSessions,
    trainingRef: rawTraining,
    sessionsLength: rawSessions.length,
    trainingLength: rawTraining.length,
    scoredSessions,
    training,
    sessionDayKeys,
    trainingDayKeys,
    trainingTasks,
    tasksByType,
  };
}

function getPreparedHistoryIndex(history, timezone) {
  const tzKey = timezone ?? '';
  const scoredSessions = Array.isArray(history?.sessions) ? history.sessions : [];
  const training = Array.isArray(history?.training) ? history.training : [];
  if (history && typeof history === 'object') {
    let byTimezone = preparedHistoryCache.get(history);
    if (!byTimezone) {
      byTimezone = new Map();
      preparedHistoryCache.set(history, byTimezone);
    }
    const cached = byTimezone.get(tzKey);
    if (
      cached
      && cached.sessionsRef === scoredSessions
      && cached.trainingRef === training
      && cached.sessionsLength === scoredSessions.length
      && cached.trainingLength === training.length
    ) {
      return cached;
    }
    const index = buildPreparedHistoryIndex(history, timezone);
    byTimezone.set(tzKey, index);
    return index;
  }
  return buildPreparedHistoryIndex(history, timezone);
}

// A maintenance-review rep must reach at least this fraction of its questions to
// count as a genuine re-verification (mirrors COGNITIVE_MASTERY_DEFAULTS
// minCompletion). Below it, the review is recorded as failed rather than passed.
const MIN_REVIEW_COMPLETION = 0.75;
const APPLIED_NUMERACY_MASTERY = {
  minSamples: 3,
  targetAccuracy: 0.8,
  minCompletion: 0.75,
  windowDays: 30,
  recentRunRecovery: true,
};
const appliedNumeracyProgression = createProgression({
  levels: APPLIED_NUMERACY_DIFFICULTIES,
  describeLevel: (level) => `Level ${APPLIED_NUMERACY_DIFFICULTIES[level]}`,
  mastery: APPLIED_NUMERACY_MASTERY,
});

// Strict protocol-domain allowlist derived directly from POST_BENCHMARK_PROTOCOL
// so benchmark domain splits never admit arbitrary keys.
const BENCHMARK_DOMAIN_SET = new Set(
  POST_BENCHMARK_PROTOCOL.forms.flatMap((form) => form.tasks.map((task) => task.domain))
);
const BENCHMARK_TASK_TYPE_DOMAIN = new Map(
  POST_BENCHMARK_PROTOCOL.forms.flatMap((form) => form.tasks.map((task) => [task.type, task.domain]))
);

function benchmarkTaskDomain(task) {
  if (typeof task?.module === 'string' && BENCHMARK_DOMAIN_SET.has(task.module)) {
    return task.module;
  }
  return BENCHMARK_TASK_TYPE_DOMAIN.get(task?.type) ?? null;
}

/**
 * Aggregate complexity-level evidence for Applied Numeracy. Its rungs measure
 * representation changes, units, and multi-step transforms rather than larger
 * operands, so retention can schedule a targeted rep at the earned level.
 */
export async function getAppliedNumeracyProgress(history, { now, timezone: providedTimezone } = {}) {
  const atDate = resolveAtDate(now);
  const postHistory = history ?? await loadPostHistory();
  const timezone = providedTimezone || await getUserTimezone();
  const todayStr = todayInTimezone(timezone, atDate);
  const cutoffStr = APPLIED_NUMERACY_MASTERY.windowDays > 0
    ? ymdShift(todayStr, -APPLIED_NUMERACY_MASTERY.windowDays)
    : null;
  const { tasksByType } = getPreparedHistoryIndex(postHistory, timezone);

  const byLevel = {};
  const rollingByLevel = {};
  const everMastered = APPLIED_NUMERACY_DIFFICULTIES.map(() => false);
  let runOrder = 0;
  let rollingOrder = 0;
  let pendingRollingDate = null;

  const evaluateRollingDay = (evalDate) => {
    if (!evalDate) return;
    const windowStart = APPLIED_NUMERACY_MASTERY.windowDays > 0
      ? ymdShift(evalDate, -APPLIED_NUMERACY_MASTERY.windowDays)
      : null;
    for (let i = 0; i < APPLIED_NUMERACY_DIFFICULTIES.length; i += 1) {
      if (everMastered[i]) continue;
      const rollingBucket = rollingByLevel[i];
      if (!rollingBucket?.runs.length) continue;
      if (windowStart) {
        while (rollingBucket.runs.length && rollingBucket.runs[0].date < windowStart) {
          rollingBucket.runs.shift();
        }
      }
      const samples = rollingBucket.runs.length;
      if (samples < APPLIED_NUMERACY_MASTERY.minSamples) continue;
      const accSum = rollingBucket.runs.reduce((sum, run) => sum + run.accuracy, 0);
      if (appliedNumeracyProgression.isLevelMastered({
        samples,
        accuracy: accSum / samples,
        runs: rollingBucket.runs,
      }, i)) {
        everMastered[i] = true;
      }
    }
  };

  for (const { task, dayKey: date } of tasksByType.get(APPLIED_NUMERACY_DRILL_TYPE) || []) {
    // Exclude undated and future-dated tasks relative to `now` before both
    // historical rolling mastery and current-window aggregation.
    if (!isCausalPostDate(date, todayStr)) continue;
    if (pendingRollingDate && date !== pendingRollingDate) {
      evaluateRollingDay(pendingRollingDate);
    }
    pendingRollingDate = date;

    const difficulty = APPLIED_NUMERACY_DIFFICULTIES.includes(task.config?.difficulty) ? task.config.difficulty : 1;
    const rungIdx = APPLIED_NUMERACY_DIFFICULTIES.indexOf(difficulty);
    const accuracy = deriveTaskAccuracy(task);
    const derivedComp = deriveTaskCompletion(task);
    const completion = derivedComp == null ? 1 : derivedComp;

    // Accumulate qualifying runs chronologically; historical mastery is
    // evaluated as of each task day using that day's 30-day rolling window so
    // earned floorLevel only advances from genuinely demonstrated mastery and
    // survives older evidence aging out of the current window.
    if (!everMastered[rungIdx] && accuracy != null && completion >= APPLIED_NUMERACY_MASTERY.minCompletion) {
      const rollingBucket = rollingByLevel[rungIdx] || (rollingByLevel[rungIdx] = { runs: [] });
      rollingBucket.runs.push({ date, order: rollingOrder++, samples: 1, accuracy });
    }

    if (cutoffStr && date < cutoffStr) continue;
    const bucket = byLevel[rungIdx] || (byLevel[rungIdx] = {
      attempts: 0,
      samples: 0,
      incompleteSamples: 0,
      accSum: 0,
      completionSum: 0,
      runs: [],
    });
    bucket.attempts += 1;
    bucket.completionSum += completion;
    if (accuracy == null || completion < APPLIED_NUMERACY_MASTERY.minCompletion) {
      bucket.incompleteSamples += 1;
      continue;
    }
    bucket.samples += 1;
    bucket.accSum += accuracy;
    bucket.runs.push({ order: runOrder++, samples: 1, accuracy });
  }
  evaluateRollingDay(pendingRollingDate);

  const stats = {};
  for (const [levelKey, b] of Object.entries(byLevel)) {
    stats[levelKey] = {
      samples: b.samples,
      attempts: b.attempts,
      accuracy: b.samples ? b.accSum / b.samples : 0,
      completion: b.attempts ? b.completionSum / b.attempts : 0,
      incompleteSamples: b.incompleteSamples,
      runs: b.runs,
    };
  }

  let floorLevel = 0;
  for (let i = 0; i < APPLIED_NUMERACY_DIFFICULTIES.length; i += 1) {
    if (!everMastered[i]) break;
    floorLevel = Math.min(i + 1, APPLIED_NUMERACY_DIFFICULTIES.length - 1);
  }

  const res = appliedNumeracyProgression.resolveLevel(stats, {}, floorLevel);
  const difficulty = APPLIED_NUMERACY_DIFFICULTIES[res.level];
  const levels = res.levels.map(({ level, descriptor, label, samples, attempts, accuracy, completion, incompleteSamples, mastered }) => ({
    level,
    difficulty: descriptor,
    label,
    samples,
    attempts,
    accuracy,
    completion,
    incompleteSamples,
    mastered,
  }));

  return {
    type: APPLIED_NUMERACY_DRILL_TYPE,
    level: res.level,
    floorLevel: res.floorLevel,
    difficulty,
    label: res.label,
    atHardest: res.atHardest,
    currentMastered: res.currentMastered,
    recovery: res.recovery,
    windowDays: APPLIED_NUMERACY_MASTERY.windowDays,
    levels,
    thresholds: {
      minSamples: APPLIED_NUMERACY_MASTERY.minSamples,
      targetAccuracy: APPLIED_NUMERACY_MASTERY.targetAccuracy,
      minCompletion: APPLIED_NUMERACY_MASTERY.minCompletion,
    },
  };
}

function isRungEligibleForReview(rung, prog) {
  if (!rung?.mastered || !prog) return false;
  if (rung.level < prog.level) return true;
  return Boolean(prog.atHardest && prog.currentMastered && rung.level === prog.level);
}

/**
 * Current mastered skills eligible for re-verification tracking:
 *   - multiplication, Powers, math-ladder, cognitive, and Applied Numeracy
 *     rungs strictly below the resolved current level, plus a mastered peak
 *     rung (`atHardest && currentMastered`) so top-rung skills still enter
 *     maintenance checks (Applied Numeracy persists difficulty via `config`).
 * Memory items own their durable-mastery + one-time spot-check lifecycle in
 * meatspacePostMemory.js, so they are intentionally not duplicated here.
 * Returns opaque skill descriptors the review scheduler upserts + schedules.
 */
export async function getMasteredSkills(history) {
  const postHistory = history ?? await loadPostHistory();
  const timezone = await getUserTimezone();
  const options = { timezone };
  const skills = [];

  const [mul, powers, mathLadders, cog, numeracy] = await Promise.all([
    getMultiplicationProgress(postHistory, options),
    getPowersProgress(postHistory, options),
    getMathLaddersProgress(postHistory, options),
    getCognitiveProgress(postHistory, options),
    getAppliedNumeracyProgress(postHistory, options),
  ]);
  for (const rung of mul.levels || []) {
    if (isRungEligibleForReview(rung, mul)) {
      skills.push({
        skillId: `multiplication:L${rung.level}`,
        kind: 'multiplication',
        label: `Multiplication ${rung.label}`,
        drillType: 'multiplication',
        module: 'mental-math',
        level: rung.level,
        factors: rung.factors,
      });
    }
  }

  for (const rung of powers.levels || []) {
    if (isRungEligibleForReview(rung, powers)) {
      skills.push({
        skillId: `powers:L${rung.level}`,
        kind: 'powers',
        label: `Powers ${rung.label}`,
        drillType: 'powers',
        module: 'mental-math',
        level: rung.level,
        config: { technique: rung.technique },
      });
    }
  }

  for (const [type, prog] of Object.entries(mathLadders)) {
    if (!prog) continue;
    for (const rung of prog.levels || []) {
      if (isRungEligibleForReview(rung, prog)) {
        skills.push({
          skillId: `math:${type}:L${rung.level}`,
          kind: 'math-ladder',
          label: `${type} ${rung.label}`,
          drillType: type,
          module: 'mental-math',
          level: rung.level,
          config: rung.config,
        });
      }
    }
  }

  for (const [type, prog] of Object.entries(cog)) {
    if (!prog) continue;
    for (const rung of prog.levels || []) {
      if (isRungEligibleForReview(rung, prog)) {
        skills.push({
          skillId: `cognitive:${type}:L${rung.level}`,
          kind: 'cognitive',
          label: `${type} ${rung.label}`,
          drillType: type,
          module: 'cognitive',
          level: rung.level,
          config: cognitiveLevelConfig(type, rung.level),
        });
      }
    }
  }

  for (const rung of numeracy.levels || []) {
    if (!isRungEligibleForReview(rung, numeracy)) continue;
    const { difficulty } = rung;
    skills.push({
      skillId: `applied-numeracy:D${difficulty}`,
      kind: APPLIED_NUMERACY_DRILL_TYPE,
      label: `Applied Numeracy level ${difficulty}`,
      drillType: APPLIED_NUMERACY_DRILL_TYPE,
      module: 'mental-math',
      config: { difficulty },
    });
  }

  return skills;
}

/**
 * A review (or gated normal practice settling a due review) passes only when
 * it's both accurate AND sufficiently completed: accuracy is answered-only, so
 * without the completion gate answering one question correctly and skipping the
 * rest would bank a "pass" (acc===1) and advance the interval without actually
 * re-verifying the skill. A low-completion attempt is recorded as a FAIL →
 * needs-refresh + sooner re-review, which is the safe outcome for a bailed rep.
 */
function didTaskPassReview(task) {
  const acc = deriveTaskAccuracy(task);
  const completion = deriveTaskCompletion(task);
  return acc != null && acc >= MASTERY_TARGET_ACCURACY
    && (completion == null || completion >= MIN_REVIEW_COMPLETION);
}

function powersQuestionLevel(question, fallbackLevel = null) {
  const match = typeof question?.prompt === 'string' ? question.prompt.match(/^(\d+)\^(\d+)$/) : null;
  if (match) {
    const pair = powersTechniqueForPair(Number(match[1]), Number(match[2]));
    return pair ? pair.level : null;
  }
  if (Number.isInteger(question?.techniqueLevel)) return question.techniqueLevel;
  return fallbackLevel;
}

function didQuestionsPassReview(questions) {
  if (!Array.isArray(questions) || !questions.length) return false;
  const answered = questions.filter(q => q?.answered != null);
  if (!answered.length) return false;
  const acc = answered.filter(q => q?.correct).length / answered.length;
  const completion = answered.length / questions.length;
  return acc >= MASTERY_TARGET_ACCURACY && completion >= MIN_REVIEW_COMPLETION;
}

function taskPracticeOutcomes(task) {
  const cfg = task.config || {};
  if (task.type === 'powers') {
    if (!Number.isInteger(cfg.level)) return [];
    const qs = Array.isArray(task.questions) ? task.questions : [];
    if (!qs.length) return [];
    // Progressive Powers pools are cumulative, so each question belongs to the
    // technique rung that actually covers its base^exponent pair (matching
    // getPowersLevelStats). Lower-rung recall items cannot certify a higher
    // rung, and a rung with no relevant questions in the drill is left due.
    const byLevel = new Map();
    for (const q of qs) {
      const sampleLevel = powersQuestionLevel(q, cfg.level);
      if (!Number.isInteger(sampleLevel)) continue;
      let bucket = byLevel.get(sampleLevel);
      if (!bucket) {
        bucket = [];
        byLevel.set(sampleLevel, bucket);
      }
      bucket.push(q);
    }
    return Array.from(byLevel, ([sampleLevel, levelQuestions]) => ({
      skillId: `powers:L${sampleLevel}`,
      passed: didQuestionsPassReview(levelQuestions),
    }));
  }
  if (task.memoryItemId) {
    const byChunk = new Map();
    for (const q of task.questions || []) {
      if (!q?.chunkId) continue;
      let bucket = byChunk.get(q.chunkId);
      if (!bucket) {
        bucket = [];
        byChunk.set(q.chunkId, bucket);
      }
      bucket.push(q);
    }
    return Array.from(byChunk, ([chunkId, chunkQuestions]) => ({
      skillId: `memory:${task.memoryItemId}:${chunkId}`,
      passed: didTaskPassReview({
        ...task,
        questions: chunkQuestions,
        accuracy: undefined,
        completion: undefined,
      }),
    }));
  }
  const passed = didTaskPassReview(task);
  if (task.type === 'multiplication' && Number.isInteger(cfg.level)) {
    return [{ skillId: `multiplication:L${cfg.level}`, passed }];
  }
  if (isMathLadderType(task.type)) {
    const level = mathLadderLevelForConfig(task.type, cfg);
    return level != null ? [{ skillId: `math:${task.type}:L${level}`, passed }] : [];
  }
  if (cognitiveLadder(task.type) && Number.isInteger(cfg.level)) {
    return [{ skillId: `cognitive:${task.type}:L${cfg.level}`, passed }];
  }
  if (task.type === APPLIED_NUMERACY_DRILL_TYPE) {
    const difficulty = APPLIED_NUMERACY_DIFFICULTIES.includes(cfg.difficulty) ? cfg.difficulty : 1;
    return [{ skillId: `applied-numeracy:D${difficulty}`, passed }];
  }
  return [];
}

/**
 * Extract, from a scored session, which tracked skills were exercised:
 *   - `reviewResults`: maintenance-review reps (tasks whose config carries a
 *     `reviewSkillId`), pass/fail decided by accuracy + completion gates.
 *   - `practiceResults`: non-review tasks on tracked skills with their gated
 *     pass/fail outcome (first attempt per skill in the session), computed from
 *     per-skill item evidence where pools are cumulative (e.g. Powers), used to
 *     update `lastPracticedAt` pre-due and settle overdue reviews when due.
 *   - `practicedSkillIds`: unique skill IDs exercised by normal tasks.
 */
export function getSessionSkillContext(session) {
  if (isLapsedPostRecord(session) || isBenchmarkSession(session)) {
    return { practicedSkillIds: [], practiceResults: [], reviewResults: [] };
  }
  const practicedSkillIds = new Set();
  const practiceResultsBySkill = new Map();
  const reviewResults = [];
  for (const task of session?.tasks || []) {
    const cfg = task.config || {};
    if (cfg.reviewSkillId) {
      reviewResults.push({ skillId: cfg.reviewSkillId, passed: didTaskPassReview(task) });
      continue;
    }
    for (const { skillId, passed } of taskPracticeOutcomes(task)) {
      practicedSkillIds.add(skillId);
      if (!practiceResultsBySkill.has(skillId)) {
        practiceResultsBySkill.set(skillId, passed);
      }
    }
  }
  const practiceResults = Array.from(practiceResultsBySkill, ([skillId, passed]) => ({ skillId, passed }));
  return { practicedSkillIds: [...practicedSkillIds], practiceResults, reviewResults };
}

/** Reconcile the review schedule against a just-completed scored session. */
export async function syncReviewScheduleForSession(session, now = new Date()) {
  const masteredSkills = await getMasteredSkills();
  const { practicedSkillIds, practiceResults, reviewResults } = getSessionSkillContext(session);
  return applySessionToReviewSchedule({ masteredSkills, practicedSkillIds, practiceResults, reviewResults, now });
}

function mean(list) {
  return list.length ? list.reduce((a, b) => a + b, 0) / list.length : null;
}

function resolveAtDate(now) {
  const parsedNow = now instanceof Date ? now : (now != null ? new Date(now) : null);
  return parsedNow && !Number.isNaN(parsedNow.getTime()) ? parsedNow : new Date();
}

// Accumulate one task's metrics into a `key -> (date -> bucket)` map, so a
// domain/drill series can aggregate multiple same-day tasks into one point.
function pushMetricSeries(map, key, date, score, accuracy, avgResponseMs) {
  if (key == null) return;
  let byDate = map.get(key);
  if (!byDate) { byDate = new Map(); map.set(key, byDate); }
  let bucket = byDate.get(date);
  if (!bucket) { bucket = { scores: [], accs: [], resp: [] }; byDate.set(date, bucket); }
  if (typeof score === 'number' && !Number.isNaN(score)) bucket.scores.push(score);
  if (accuracy != null) bucket.accs.push(accuracy);
  if (avgResponseMs != null) bucket.resp.push(avgResponseMs);
}

// Finalize a `key -> (date -> bucket)` map into `key -> [{ date, score,
// accuracy, avgResponseMs, count }]`, chronologically sorted. `count` is the
// number of score samples bucketed into that day — for a series pushed once
// per session (e.g. the benchmark trend) that's the session count; for a
// series pushed once per task (byDomain/byDrill) it's the task count.
function finalizeMetricSeries(map) {
  const out = {};
  for (const [key, byDate] of map) {
    out[key] = Array.from(byDate.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, b]) => {
        const acc = mean(b.accs);
        const resp = mean(b.resp);
        const score = mean(b.scores);
        return {
          date,
          score: score == null ? null : Math.round(score),
          accuracy: acc == null ? null : acc,
          avgResponseMs: resp == null ? null : Math.round(resp),
          count: b.scores.length,
        };
      });
  }
  return out;
}

// Historical client-scored mental-math training entries blended a 20% timed
// speedBonus into untimed practice (capping slow 100% runs at 80 and awarding
// up to 20 points for fast 0% runs). Normalize any non-server-rescored math
// training entry to its accuracy-based score so trend charts match verified
// mastery without mutating stored history.
function trainingProgressScore(entry, task, accuracy) {
  const isLegacyClientMath = (task?.module === 'mental-math' || MATH_DRILL_TYPES.includes(task?.type))
    && entry?.scorerProvenance !== 'server-deterministic';
  if (!isLegacyClientMath) return task?.score;
  const completion = deriveTaskCompletion(task);
  if (accuracy != null) {
    const effectiveRatio = completion != null ? accuracy * completion : accuracy;
    return Math.min(100, Math.max(0, Math.round(effectiveRatio * 100)));
  }
  return completion === 0 ? 0 : null;
}

/**
 * Time-series progress across scored sessions, the training log, and memory
 * mastery — the data behind the unified Progress dashboard (issue #2091).
 *
 * - `series.byDay`     per-day buckets (same-day sessions aggregated) of score,
 *   accuracy, avg response time, minutes, and session count.
 * - `series.byDomain`  per-day series keyed by coarse module (`mental-math`, …).
 * - `series.byDrill`   per-day series keyed by drill type (`multiplication`, …).
 * - `series.benchmark` protocol-scoped trend: only sessions run under the
 *   CURRENT `POST_BENCHMARK_PROTOCOL` (protocolId+protocolVersion+
 *   scorerVersion), with `excludedCount` covering benchmark runs under a
 *   retired protocol/scorer version (issue #4442). Ordinary Quick/Test/Train
 *   sessions never appear here at all.
 * - `totals`           minutes trained (sessions + practice), session count,
 *   practice-entry count over the window.
 * - `streak`           ONE unified streak (sessions OR training-log activity),
 *   computed over ALL history like `getPostStats`.
 * - `mastery`          multiplication/cognitive ladder evidence + memory items.
 *
 * Accuracy/speed are reported separately (issue #2094): the persisted per-task
 * `accuracy`/`avgResponseMs` are preferred, with a per-question derivation
 * fallback for legacy sessions.
 */
export async function getPostProgress({ days = 90, history, now, postConfig, useLiveMorseLevel } = {}) {
  const postHistory = history ?? await loadPostHistory();
  const atDate = resolveAtDate(now);
  const timezone = await getUserTimezone();
  const todayStr = todayInTimezone(timezone, atDate);
  const window = Number.isFinite(days) && days > 0 ? Math.min(days, 365) : 0;

  const {
    scoredSessions: allSessions,
    training: allTraining,
    sessionDayKeys,
    trainingDayKeys,
    trainingTasks,
  } = getPreparedHistoryIndex(postHistory, timezone);

  // Unified streak is computed over ALL history, independent of the window.
  // Passing pre-derived `{ date }` keys without `timezone` avoids re-running
  // Intl.DateTimeFormat over every record inside `computeUnifiedStreak`.
  const streak = computeUnifiedStreak(
    sessionDayKeys.map(date => ({ date })),
    trainingDayKeys.map(date => ({ date })),
    todayStr,
  );

  const cutoffStr = window > 0 ? ymdShift(todayStr, -(window - 1)) : null;
  const windowSessions = [];
  for (let i = 0; i < allSessions.length; i += 1) {
    const s = allSessions[i];
    const date = sessionDayKeys[i];
    if (!isCausalPostDate(date, todayStr)) continue;
    if (cutoffStr && date < cutoffStr) continue;
    windowSessions.push({ session: s, date });
  }
  const windowTraining = [];
  for (let i = 0; i < allTraining.length; i += 1) {
    const e = allTraining[i];
    const date = trainingDayKeys[i];
    if (!isCausalPostDate(date, todayStr)) continue;
    if (cutoffStr && date < cutoffStr) continue;
    windowTraining.push({ entry: e, date, task: trainingTasks[i] });
  }

  // Per-day buckets for the headline trends, plus per-domain/per-drill series.
  const dayMap = new Map();      // date -> { scores, accs, resp, durationMs, sessions, trainingEntries }
  const domainMap = new Map();   // module -> Map(date -> metric bucket)
  const drillMap = new Map();    // type   -> Map(date -> metric bucket)
  // Protocol-scoped series (issue #4442): pushed through the SAME date-bucket
  // aggregator as byDomain/byDrill below, computed over ALL history (matching
  // `streak`) so monthly/quarterly retests never lose their baseline when the
  // caller requests a 30-day or 90-day window. Only sessions run under the
  // CURRENT POST_BENCHMARK_PROTOCOL contribute, so the trend never blends
  // across a protocol/scorer version change or with ordinary Quick/Test/Train
  // sessions. `excludedCount` surfaces what was left out (benchmark runs under
  // a retired version) so the UI can say so rather than silently under-counting.
  const benchmarkMap = new Map();
  const benchmarkDomainMap = new Map();
  const benchmarkDayBounds = new Map(); // date -> { minTs, maxTs, hasMissingTs }
  let benchmarkExcludedCount = 0;

  for (let i = 0; i < allSessions.length; i += 1) {
    const s = allSessions[i];
    const date = sessionDayKeys[i];
    if (!isCausalPostDate(date, todayStr)) continue;
    const compat = benchmarkCompatibility(s);
    if (compat === 'compatible') {
      pushMetricSeries(benchmarkMap, 'benchmark', date, s.score, null, null);
      if (typeof s.score === 'number' && !Number.isNaN(s.score)) {
        const ts = exposureTimestampMs(s);
        let bounds = benchmarkDayBounds.get(date);
        if (!bounds) {
          bounds = { minTs: null, maxTs: null, hasMissingTs: false };
          benchmarkDayBounds.set(date, bounds);
        }
        if (ts == null) {
          bounds.hasMissingTs = true;
        } else {
          if (bounds.minTs == null || ts < bounds.minTs) bounds.minTs = ts;
          if (bounds.maxTs == null || ts > bounds.maxTs) bounds.maxTs = ts;
        }
      }
      // Aggregate each protocol domain once per compatible session using uniform
      // protocol weighting so multiple same-domain tasks never inflate session counts.
      const sessionDomains = new Map();
      for (const task of s.tasks || []) {
        const domain = benchmarkTaskDomain(task);
        if (!domain) continue;
        let bucket = sessionDomains.get(domain);
        if (!bucket) { bucket = { scores: [], accs: [], resp: [] }; sessionDomains.set(domain, bucket); }
        if (typeof task.score === 'number' && !Number.isNaN(task.score)) bucket.scores.push(task.score);
        const acc = deriveTaskAccuracy(task);
        if (acc != null) bucket.accs.push(acc);
        const resp = deriveTaskAvgResponseMs(task);
        if (resp != null) bucket.resp.push(resp);
      }
      for (const [domain, bucket] of sessionDomains) {
        const domainScore = bucket.scores.length ? Math.round(mean(bucket.scores)) : null;
        pushMetricSeries(benchmarkDomainMap, domain, date, domainScore, mean(bucket.accs), mean(bucket.resp));
      }
    } else if (compat === 'legacy') {
      benchmarkExcludedCount += 1;
    }
  }

  const ensureDay = (date) => {
    let d = dayMap.get(date);
    if (!d) { d = { scores: [], accs: [], resp: [], durationMs: 0, sessions: 0, trainingEntries: 0 }; dayMap.set(date, d); }
    return d;
  };

  for (const { session: s, date } of windowSessions) {
    if (!date) continue;
    const day = ensureDay(date);
    day.sessions += 1;
    day.durationMs += sessionDurationMs(s);
    if (typeof s.score === 'number' && !Number.isNaN(s.score)) day.scores.push(s.score);

    const isBenchmark = isBenchmarkSession(s);
    const sessionAccs = [];
    const sessionResp = [];
    for (const task of s.tasks || []) {
      const acc = deriveTaskAccuracy(task);
      const resp = deriveTaskAvgResponseMs(task);
      if (acc != null) sessionAccs.push(acc);
      if (resp != null) sessionResp.push(resp);
      if (!isBenchmark) {
        pushMetricSeries(domainMap, task.module, date, task.score, acc, resp);
        pushMetricSeries(drillMap, task.type, date, task.score, acc, resp);
      }
    }
    const sAcc = mean(sessionAccs);
    if (sAcc != null) day.accs.push(sAcc);
    const sResp = mean(sessionResp);
    if (sResp != null) day.resp.push(sResp);
  }

  // Practice time (Morse / memory) folds into each day's minutes — a practice-
  // only day still shows time-in-training even with no scored session.
  for (const { entry: e, date, task } of windowTraining) {
    if (!date) continue;
    const day = ensureDay(date);
    day.trainingEntries += 1;
    day.durationMs += positiveFiniteMs(e?.totalMs);
    const accuracy = deriveTaskAccuracy(task);
    const responseMs = deriveTaskAvgResponseMs(task);
    const progressScore = trainingProgressScore(e, task, accuracy);
    // Training updates skill/domain evidence, but it does not enter the scored
    // benchmark headline (`byDay.score`, session count, or overall score).
    pushMetricSeries(domainMap, task.module, date, progressScore, accuracy, responseMs);
    pushMetricSeries(drillMap, task.type, date, progressScore, accuracy, responseMs);
  }

  const byDay = Array.from(dayMap.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, d]) => {
      const score = mean(d.scores);
      const acc = mean(d.accs);
      const resp = mean(d.resp);
      return {
        date,
        score: score == null ? null : Math.round(score),
        accuracy: acc == null ? null : acc,
        avgResponseMs: resp == null ? null : Math.round(resp),
        minutes: d.durationMs > 0 ? Math.max(1, Math.round(d.durationMs / 60000)) : 0,
        sessions: d.sessions,
        trainingEntries: d.trainingEntries,
      };
    });

  const benchmarkByDay = (finalizeMetricSeries(benchmarkMap).benchmark || [])
    .map(({ date, score, count }) => ({ date, score, sessions: count }));
  const benchmarkByDomain = Object.fromEntries(
    Object.entries(finalizeMetricSeries(benchmarkDomainMap)).map(([domain, rows]) => [
      domain,
      rows.map(({ date, score, accuracy, avgResponseMs, count }) => ({
        date,
        score,
        accuracy,
        avgResponseMs,
        sessions: count,
      })),
    ])
  );

  // Derive actual non-benchmark training exposure over the interval between
  // comparable baseline and retest, bounded by exact benchmark timestamps on
  // `fromDate` and `toDate` (falling back to inclusive calendar-day bounds
  // when timestamps are missing) so transfer metrics never conflate benchmark
  // runs or same-day pre-baseline/post-retest drills with training.
  const scoredBenchmarkDays = benchmarkByDay.filter(
    (row) => isCausalPostDate(row.date, todayStr) && typeof row.score === 'number' && !Number.isNaN(row.score)
  );
  let benchmarkTrainingExposure = null;
  if (scoredBenchmarkDays.length >= 2) {
    const fromDate = scoredBenchmarkDays[0].date;
    const toDate = scoredBenchmarkDays[scoredBenchmarkDays.length - 1].date;
    const fromBounds = benchmarkDayBounds.get(fromDate);
    const toBounds = benchmarkDayBounds.get(toDate);
    // Preserve per-side inclusive calendar-day fallback if ANY compatible scored
    // benchmark on that boundary day lacks a valid timestamp, because the daily
    // benchmark score averages unknown-time samples too.
    const fromTs = fromBounds && !fromBounds.hasMissingTs ? fromBounds.minTs : null;
    const toTs = toBounds && !toBounds.hasMissingTs ? toBounds.maxTs : null;
    const isWithinExposureBounds = (date, record) => {
      if (!isCausalPostDate(date, todayStr) || date < fromDate || date > toDate) return false;
      if (date === fromDate && fromTs != null) {
        const recordTs = exposureTimestampMs(record);
        if (recordTs != null && recordTs <= fromTs) return false;
      }
      if (date === toDate && toTs != null) {
        const recordTs = exposureTimestampMs(record);
        if (recordTs != null && recordTs >= toTs) return false;
      }
      return true;
    };
    const exposureByDomain = {};
    const recordExposure = (domain) => {
      if (typeof domain !== 'string' || !domain || domain === 'undefined') return;
      exposureByDomain[domain] = (exposureByDomain[domain] || 0) + 1;
    };
    for (let i = 0; i < allSessions.length; i += 1) {
      const s = allSessions[i];
      if (benchmarkCompatibility(s) !== null) continue;
      if (!isWithinExposureBounds(sessionDayKeys[i], s)) continue;
      const sessionDomains = new Set();
      for (const task of s.tasks || []) {
        if (typeof task?.module === 'string' && task.module) sessionDomains.add(task.module);
      }
      for (const domain of sessionDomains) recordExposure(domain);
    }
    for (let i = 0; i < allTraining.length; i += 1) {
      if (!isWithinExposureBounds(trainingDayKeys[i], allTraining[i])) continue;
      const task = trainingTasks[i];
      if (typeof task?.module === 'string' && task.module) recordExposure(task.module);
    }
    benchmarkTrainingExposure = { fromDate, toDate, byDomain: exposureByDomain };
  }

  // Mastery block: multiplication, powers, applied numeracy, and cognitive ladder
  // evidence plus per-item memory mastery/due. Sub-stores (memory, review
  // schedule, Learn decks) degrade to null when unreadable rather than crashing
  // the rest of the progress snapshot.
  const clockOptions = { now: atDate, timezone };
  const morseUseLiveLevel = typeof useLiveMorseLevel === 'boolean' ? useLiveMorseLevel : now == null;
  const resolvedPostConfigPromise = postConfig !== undefined
    ? Promise.resolve(postConfig)
    : getPostConfig().catch((error) => {
      console.log(`⚠️ POST progress: POST config unavailable (${scrubHomePath(error?.message || String(error))})`);
      return { status: 'unavailable', reason: 'post-config-read-failed' };
    });
  const [mulProgress, powersProgress, appliedNumeracyProgress, mathLaddersProgress, cognitiveProgress, morseProgress, memoryItems, resolvedPostConfig, reviews, newMaterial] = await Promise.all([
    getMultiplicationProgress(postHistory, clockOptions),
    getPowersProgress(postHistory, clockOptions),
    getAppliedNumeracyProgress(postHistory, clockOptions),
    getMathLaddersProgress(postHistory, clockOptions),
    getCognitiveProgress(postHistory, clockOptions),
    // Null, not default rung, when the Morse store cannot be read; the rest of the page still loads.
    getMorseDifficultySummary(atDate, { useLiveLevel: morseUseLiveLevel }).catch((error) => {
      console.log(`⚠️ POST progress: Morse progress unavailable (${scrubHomePath(error?.message || String(error))})`);
      return null;
    }),
    // Null, not zeros, when a sub-store cannot be read; the rest of the page still loads.
    getMemoryItems().catch((error) => {
      console.log(`⚠️ POST progress: Memory items unavailable (${scrubHomePath(error?.message || String(error))})`);
      return null;
    }),
    resolvedPostConfigPromise,
    resolvedPostConfigPromise
      .then((cfg) => {
        const readableConfig = Boolean(cfg && typeof cfg === 'object' && cfg.status !== 'unavailable');
        return readableConfig
          ? getRetentionReport(atDate, { postConfig: cfg })
          : getRetentionReport(atDate);
      })
      .catch((error) => {
        console.log(`⚠️ POST progress: Skill retention unavailable (${scrubHomePath(error?.message || String(error))})`);
        return null;
      }),
    getLearnMetrics(atDate).catch((error) => {
      console.log(`⚠️ POST progress: Learn cards unavailable (${scrubHomePath(error?.message || String(error))})`);
      return null;
    }),
  ]);
  const configAvailable = Boolean(
    resolvedPostConfig && typeof resolvedPostConfig === 'object' && resolvedPostConfig.status !== 'unavailable',
  );
  const causalMemoryItems = Array.isArray(memoryItems)
    ? partitionCausalMemoryItems(memoryItems, atDate).causalItems
    : null;
  const memoryAvailable = Array.isArray(causalMemoryItems) && configAvailable;
  const enabledMemoryItems = memoryAvailable
    ? causalMemoryItems.filter((it) => isMemoryItemEnabled(resolvedPostConfig, it.id))
    : null;
  const enabledMemoryPartition = memoryAvailable
    ? partitionCausalMemoryItems(enabledMemoryItems, atDate)
    : null;
  const memoryHistoricalStatus = enabledMemoryPartition?.historicalStatus ?? null;
  // Skill re-verification retention state (issue #2096): per-skill fresh / due /
  // needs-refresh + a 90-day retention %. Empty on fresh installs (nothing
  // tracked until the first skill is mastered).
  return {
    days: window,
    series: {
      byDay,
      byDomain: finalizeMetricSeries(domainMap),
      byDrill: finalizeMetricSeries(drillMap),
      // Protocol-scoped benchmark trend (issue #4442) — additive, does not
      // change `byDay`'s existing blended-score semantics. `byDay` above
      // stays the general activity headline; this is the narrower "only
      // compatible, versioned benchmark runs" comparison the issue's
      // acceptance criteria require, with legacy/incompatible sessions
      // visibly excluded via `excludedCount` rather than silently dropped.
      benchmark: {
        protocolId: POST_BENCHMARK_PROTOCOL.protocolId,
        protocolVersion: POST_BENCHMARK_PROTOCOL.protocolVersion,
        scorerVersion: POST_BENCHMARK_PROTOCOL.scorerVersion,
        byDay: benchmarkByDay,
        byDomain: benchmarkByDomain,
        excludedCount: benchmarkExcludedCount,
        trainingExposure: benchmarkTrainingExposure,
      },
    },
    totals: {
      minutesTrained: byDay.reduce((sum, day) => sum + day.minutes, 0),
      sessions: windowSessions.length,
      practiceEntries: windowTraining.length,
    },
    streak,
    mastery: {
      multiplication: {
        ...mulProgress,
        type: 'multiplication',
        description: mulProgress.label,
        sampleUnit: 'questions',
      },
      powers: {
        ...powersProgress,
        type: 'powers',
        description: powersProgress.label,
        sampleUnit: 'questions',
      },
      appliedNumeracy: {
        ...appliedNumeracyProgress,
        sampleUnit: 'runs',
      },
      mathLadders: Object.fromEntries(
        Object.entries(mathLaddersProgress).map(([type, prog]) => [type, { ...prog, sampleUnit: 'runs' }])
      ),
      cognitive: cognitiveProgress,
      morse: morseProgress,
      memoryItems: memoryAvailable
        ? enabledMemoryPartition.reconstructableItems.map(it => ({
          id: it.id,
          title: it.title,
          overallPct: it.mastery?.overallPct ?? 0,
          // 0/1 per item so the client can sum to a total "due" count.
          dueCount: isMemoryItemDue(it, atDate) ? 1 : 0,
        }))
        : null,
      memoryStoredCount: Array.isArray(causalMemoryItems) ? causalMemoryItems.length : null,
      ...(memoryHistoricalStatus ? { memoryStatus: memoryHistoricalStatus } : {}),
      reviews,
      delayedRecall: memoryAvailable ? summarizeDelayedRecall(enabledMemoryItems, atDate, 30) : null,
      delayedRecall90: memoryAvailable ? summarizeDelayedRecall(enabledMemoryItems, atDate, 90) : null,
      newMaterial,
    },
  };
}

/**
 * Aggregate multiplication performance per ladder level from scored history,
 * so the progressive ladder can decide whether each level has been *speed*
 * mastered. Only answered questions count as samples; each contributes its
 * correctness and clamped response time.
 *
 * Returns both the windowed per-level stats (for the mastery decision) and the
 * `floorLevel` — the highest rung the user has EVER generated (all-time, NOT
 * windowed). The floor is the anti-demotion signal: mastery is judged over a
 * rolling window, so a rung's samples fall to 0 once its evidence ages out, but
 * a user only reaches a higher rung by clearing the ones below it, so that
 * earned progress must survive the window (see resolveMultiplicationLevel).
 *
 * @returns {Promise<{stats: Record<number, {samples,timedSamples,accuracy,avgResponseMs,runs}>, floorLevel: number}>}
 */
export async function getMultiplicationLevelStats(windowDays = MASTERY_DEFAULTS.windowDays, history, { now, timezone: providedTimezone } = {}) {
  const atDate = resolveAtDate(now);
  const postHistory = history ?? await loadPostHistory();
  // Window off the user's local today (DST-safe day math) so the cutoff stays
  // consistent with the tz-correct session dates submitPostSession now stamps
  // (issue #2681) — a UTC-day cutoff would skew the window edge by the tz offset.
  const timezone = providedTimezone || await getUserTimezone();
  const todayStr = todayInTimezone(timezone, atDate);
  const cutoffStr = windowDays > 0 ? ymdShift(todayStr, -windowDays) : null;
  const { tasksByType } = getPreparedHistoryIndex(postHistory, timezone);

  const byLevel = {};
  let floorLevel = 0;
  let runOrder = 0;
  for (const { task, dayKey: date, evidenceMode } of tasksByType.get('multiplication') || []) {
    if (!isCausalPostDate(date, todayStr)) continue;
    const level = Number.isInteger(task.config?.level) ? task.config.level : null;
    if (level == null) continue; // legacy maxDigits-only tasks carry no level
    // All-time floor: any answered question at this level (regardless of the
    // window) proves the user reached — and thus earned — this rung.
    const anyAnswered = (task.questions || []).some(q => q?.answered != null);
    if (anyAnswered && level > floorLevel) floorLevel = level;
    // Mastery stats are windowed — skip out-of-window sessions for the buckets.
    if (cutoffStr && date < cutoffStr) continue;
    const isTimed = evidenceMode !== 'training';
    const bucket = byLevel[level] || (byLevel[level] = { samples: 0, timedSamples: 0, correct: 0, totalResponseMs: 0, runs: [] });
    let taskSamples = 0;
    let taskCorrect = 0;
    for (const q of task.questions || []) {
      if (q?.answered == null) continue;
      bucket.samples += 1;
      taskSamples += 1;
      if (q.correct) {
        bucket.correct += 1;
        taskCorrect += 1;
      }
      if (isTimed && typeof q.responseMs === 'number' && Number.isFinite(q.responseMs) && q.responseMs > 0) {
        bucket.timedSamples += 1;
        // Clamp so one walked-away answer can't inflate avgResponseMs and block
        // mastery (mirrors scoreDrill's per-question clamp).
        bucket.totalResponseMs += Math.min(q.responseMs, MASTERY_DEFAULTS.responseMsCap);
      }
    }
    if (taskSamples > 0) {
      bucket.runs.push({ order: runOrder++, samples: taskSamples, accuracy: taskCorrect / taskSamples });
    }
  }

  const stats = {};
  for (const [level, b] of Object.entries(byLevel)) {
    stats[level] = {
      samples: b.samples,
      timedSamples: b.timedSamples,
      accuracy: b.samples ? b.correct / b.samples : 0,
      avgResponseMs: b.timedSamples ? b.totalResponseMs / b.timedSamples : 0,
      runs: b.runs,
    };
  }
  return { stats, floorLevel };
}

export async function getPowersLevelStats(windowDays = POWERS_MASTERY_DEFAULTS.windowDays, history, { now, timezone: providedTimezone } = {}) {
  const atDate = resolveAtDate(now);
  const postHistory = history ?? await loadPostHistory();
  const timezone = providedTimezone || await getUserTimezone();
  const todayStr = todayInTimezone(timezone, atDate);
  const cutoffStr = windowDays > 0 ? ymdShift(todayStr, -windowDays) : null;
  const { tasksByType } = getPreparedHistoryIndex(postHistory, timezone);
  const byLevel = {};
  let floorLevel = 0;
  let runOrder = 0;
  for (const { task, dayKey: date, evidenceMode } of tasksByType.get('powers') || []) {
    if (!isCausalPostDate(date, todayStr)) continue;
    const level = Number.isInteger(task.config?.level) ? task.config.level : null;
    if (level == null) continue;
    const anyAnswered = (task.questions || []).some(question => question?.answered != null);
    if (anyAnswered && level > floorLevel) floorLevel = level;
    if (cutoffStr && date < cutoffStr) continue;
    const isTimed = evidenceMode !== 'training';
    const taskByLevel = {};
    for (const question of task.questions || []) {
      if (question?.answered == null) continue;
      const match = typeof question.prompt === 'string' ? question.prompt.match(/^(\d+)\^(\d+)$/) : null;
      const pair = match ? powersTechniqueForPair(Number(match[1]), Number(match[2])) : null;
      // Progressive pools are cumulative for review, but mastery belongs to
      // the technique that actually covered this question. Otherwise quick
      // recall reps in a later-rung session could unlock that rung without
      // the user ever answering one of its new pairs.
      const sampleLevel = pair?.level ?? level;
      const bucket = byLevel[sampleLevel] || (byLevel[sampleLevel] = { samples: 0, timedSamples: 0, correct: 0, totalResponseMs: 0, runs: [] });
      bucket.samples += 1;
      if (question.correct) bucket.correct += 1;
      if (isTimed && typeof question.responseMs === 'number' && Number.isFinite(question.responseMs) && question.responseMs > 0) {
        bucket.timedSamples += 1;
        bucket.totalResponseMs += Math.min(
          question.responseMs,
          POWERS_MASTERY_DEFAULTS.responseMsCap
        );
      }
      const taskBucket = taskByLevel[sampleLevel] || (taskByLevel[sampleLevel] = { samples: 0, correct: 0 });
      taskBucket.samples += 1;
      if (question.correct) taskBucket.correct += 1;
    }
    const order = runOrder++;
    for (const [sampleLevel, taskBucket] of Object.entries(taskByLevel)) {
      byLevel[sampleLevel].runs.push({
        order,
        samples: taskBucket.samples,
        accuracy: taskBucket.correct / taskBucket.samples,
      });
    }
  }
  return {
    stats: Object.fromEntries(Object.entries(byLevel).map(([level, bucket]) => [level, {
      samples: bucket.samples,
      timedSamples: bucket.timedSamples,
      accuracy: bucket.samples ? bucket.correct / bucket.samples : 0,
      avgResponseMs: bucket.timedSamples ? bucket.totalResponseMs / bucket.timedSamples : 0,
      runs: bucket.runs,
    }])),
    floorLevel,
  };
}

/**
 * Resolve the current progressive-multiplication difficulty from history.
 * Exposed for the config UI / route so it can show the ladder + mastery status.
 */
export async function getMultiplicationProgress(history, options) {
  const { stats, floorLevel } = await getMultiplicationLevelStats(MASTERY_DEFAULTS.windowDays, history, options);
  const progression = resolveMultiplicationLevel(stats, {}, floorLevel);
  return { ...progression, windowDays: MASTERY_DEFAULTS.windowDays, thresholds: { minSamples: MASTERY_DEFAULTS.minSamples, targetAccuracy: MASTERY_DEFAULTS.targetAccuracy } };
}

export async function getPowersProgress(history, options) {
  const { stats, floorLevel } = await getPowersLevelStats(POWERS_MASTERY_DEFAULTS.windowDays, history, options);
  const progression = resolvePowersLevel(stats, {}, floorLevel);
  return {
    ...progression,
    windowDays: POWERS_MASTERY_DEFAULTS.windowDays,
    thresholds: {
      minSamples: POWERS_MASTERY_DEFAULTS.minSamples,
      targetAccuracy: POWERS_MASTERY_DEFAULTS.targetAccuracy,
    },
  };
}

/**
 * Aggregate per-rung performance for a numeric-knob math ladder
 * (`doubling-chain`, `serial-subtraction`, `estimation`) from scored sessions
 * and training entries. Each completion-qualified drill counts as one sample;
 * `floorLevel` tracks the highest all-time rung reached to prevent demotion
 * when older evidence ages out of the rolling window.
 */
export async function getMathLadderLevelStats(type, windowDays = MATH_LADDER_MASTERY_DEFAULTS.windowDays, history, { now, timezone: providedTimezone } = {}) {
  if (!isMathLadderType(type)) return { stats: {}, floorLevel: 0 };
  const atDate = resolveAtDate(now);
  const postHistory = history ?? await loadPostHistory();
  const timezone = providedTimezone || await getUserTimezone();
  const todayStr = todayInTimezone(timezone, atDate);
  const cutoffStr = windowDays > 0 ? ymdShift(todayStr, -windowDays) : null;
  const { tasksByType } = getPreparedHistoryIndex(postHistory, timezone);

  const byLevel = {};
  let floorLevel = 0;
  let runOrder = 0;
  for (const { task, dayKey: date } of tasksByType.get(type) || []) {
    if (!isCausalPostDate(date, todayStr)) continue;
    const level = mathLadderLevelForConfig(type, task.config);
    if (level == null) continue;
    const acc = deriveTaskAccuracy(task);
    const derivedComp = deriveTaskCompletion(task);
    const comp = derivedComp == null ? 1 : derivedComp;
    const reached = acc != null || ((task.totalCount ?? (task.questions?.length || 0)) > 0);
    // Only progressive tasks stamped with an explicit integer level raise
    // the earned floor; legacy unstamped runs still contribute to windowed
    // stats without locking learners onto a higher rung.
    const hasExplicitLevel = Number.isInteger(task.config?.level) && task.config.level === level;
    if (reached && hasExplicitLevel && level > floorLevel) floorLevel = level;
    if (cutoffStr && date < cutoffStr) continue;
    const bucket = byLevel[level] || (byLevel[level] = {
      attempts: 0,
      samples: 0,
      incompleteSamples: 0,
      accSum: 0,
      completionSum: 0,
      runs: [],
    });
    bucket.attempts += 1;
    bucket.completionSum += comp;
    if (acc == null || comp < MATH_LADDER_MASTERY_DEFAULTS.minCompletion) {
      bucket.incompleteSamples += 1;
      continue;
    }
    bucket.samples += 1;
    bucket.accSum += acc;
    bucket.runs.push({ order: runOrder++, samples: 1, accuracy: acc });
  }

  const stats = {};
  for (const [level, b] of Object.entries(byLevel)) {
    stats[level] = {
      samples: b.samples,
      attempts: b.attempts,
      accuracy: b.samples ? b.accSum / b.samples : 0,
      completion: b.attempts ? b.completionSum / b.attempts : 0,
      incompleteSamples: b.incompleteSamples,
      runs: b.runs,
    };
  }
  return { stats, floorLevel };
}

export async function getMathLadderProgress(type, history, options) {
  if (!isMathLadderType(type)) return null;
  const { stats, floorLevel } = await getMathLadderLevelStats(type, MATH_LADDER_MASTERY_DEFAULTS.windowDays, history, options);
  const progression = resolveMathLadderLevel(type, stats, {}, floorLevel);
  return {
    ...progression,
    windowDays: MATH_LADDER_MASTERY_DEFAULTS.windowDays,
    thresholds: {
      minSamples: MATH_LADDER_MASTERY_DEFAULTS.minSamples,
      targetAccuracy: MATH_LADDER_MASTERY_DEFAULTS.targetAccuracy,
      minCompletion: MATH_LADDER_MASTERY_DEFAULTS.minCompletion,
    },
  };
}

/**
 * Resolve the current progressive difficulty for every numeric-knob math ladder
 * (`doubling-chain`, `serial-subtraction`, `estimation`) from history.
 */
export async function getMathLaddersProgress(history, options) {
  const postHistory = history ?? await loadPostHistory();
  const out = {};
  for (const type of MATH_LADDER_TYPES) {
    out[type] = await getMathLadderProgress(type, postHistory, options);
  }
  return out;
}

/**
 * Resolve the current progressive difficulty for all six laddered mental math
 * drills (`multiplication`, `powers`, `doubling-chain`, `serial-subtraction`,
 * `estimation`, `applied-numeracy`), keyed by drill type with an explicit
 * `sampleUnit` (`questions` for question-counted ladders, `runs` for
 * run-counted ladders) so the config UI can render every drill's current rung
 * and accurate gate units in a single fetch.
 */
export async function getMathProgress(history, options = {}) {
  const postHistory = history ?? await loadPostHistory();
  const timezone = options.timezone || await getUserTimezone();
  const clockOptions = { ...options, timezone };
  const [multiplication, powers, mathLadders, appliedNumeracy] = await Promise.all([
    getMultiplicationProgress(postHistory, clockOptions),
    getPowersProgress(postHistory, clockOptions),
    getMathLaddersProgress(postHistory, clockOptions),
    getAppliedNumeracyProgress(postHistory, clockOptions),
  ]);
  return {
    multiplication: { ...multiplication, sampleUnit: 'questions' },
    powers: { ...powers, sampleUnit: 'questions' },
    ...Object.fromEntries(
      Object.entries(mathLadders).map(([type, prog]) => [type, { ...prog, sampleUnit: 'runs' }])
    ),
    [APPLIED_NUMERACY_DRILL_TYPE]: { ...appliedNumeracy, sampleUnit: 'runs' },
  };
}

/**
 * Aggregate a laddered cognitive drill's performance per level from scored
 * history so its ladder can decide whether each rung is mastered. A "sample"
 * is one completion-qualified drill (not one answered question), bucketed by
 * its exact stamped level. Each task contributes task-level accuracy (balanced
 * SDT accuracy for n-back, #2094) and response latency for the two speed-gated
 * skills. Incomplete attempts remain visible but do not bank mastery samples.
 *
 * Returns the windowed per-level stats plus the all-time `floorLevel` (the
 * highest rung ever reached), the anti-demotion signal for resolveLevel.
 *
 * @returns {Promise<{stats: Record<number, {samples,attempts,accuracy,completion,incompleteSamples,avgResponseMs}>, floorLevel: number}>}
 */
export async function getCognitiveLevelStats(type, windowDays = COGNITIVE_MASTERY_DEFAULTS.windowDays, history, { now, timezone: providedTimezone } = {}) {
  const atDate = resolveAtDate(now);
  const postHistory = history ?? await loadPostHistory();
  // Window off the user's local today (DST-safe) so the cutoff stays consistent
  // with the tz-correct session dates submitPostSession now stamps (issue #2681).
  const timezone = providedTimezone || await getUserTimezone();
  const todayStr = todayInTimezone(timezone, atDate);
  const cutoffStr = windowDays > 0 ? ymdShift(todayStr, -windowDays) : null;
  const { tasksByType } = getPreparedHistoryIndex(postHistory, timezone);
  const isSpeedGated = Array.isArray(cognitiveLadder(type)?.speedTargetsMs);

  const byLevel = {};
  let floorLevel = 0;
  let runOrder = 0;
  for (const { task, dayKey: date, evidenceMode } of tasksByType.get(type) || []) {
    if (!isCausalPostDate(date, todayStr)) continue;
    const level = Number.isInteger(task.config?.level) ? task.config.level : null;
    if (level == null) continue; // pre-#2095 tasks carry no level
    // All-time floor: any reached (non-empty) drill at this level proves the
    // user earned the rung, regardless of the window.
    const reached = ((task.totalCount ?? (task.questions?.length || 0)) > 0);
    if (reached && level > floorLevel) floorLevel = level;
    // Mastery stats are windowed.
    if (cutoffStr && date < cutoffStr) continue;
    const acc = deriveTaskAccuracy(task);
    const derivedComp = deriveTaskCompletion(task);
    const comp = derivedComp == null ? 1 : derivedComp;
    const bucket = byLevel[level] || (byLevel[level] = {
      attempts: 0,
      samples: 0,
      incompleteSamples: 0,
      accSum: 0,
      completionSum: 0,
      responseSamples: 0,
      totalResponseMs: 0,
      runs: [],
    });
    bucket.attempts += 1;
    bucket.completionSum += comp;
    // Skip low-completion runs: accuracy is answered-only, so a run that
    // leaves the harder trials blank must not bank a high-accuracy sample and
    // promote the rung (issue #2095 review). A null completion (legacy tasks)
    // is treated as complete so old history still counts.
    if (acc == null || comp < COGNITIVE_MASTERY_DEFAULTS.minCompletion) {
      bucket.incompleteSamples += 1;
      continue;
    }
    bucket.samples += 1;
    bucket.accSum += acc;
    bucket.runs.push({ order: runOrder++, samples: 1, accuracy: acc });
    if (!isSpeedGated || evidenceMode !== 'training') {
      const responseMs = deriveTaskAvgResponseMs(task);
      if (responseMs != null && responseMs > 0) {
        bucket.responseSamples += 1;
        bucket.totalResponseMs += Math.min(responseMs, COGNITIVE_MASTERY_DEFAULTS.responseMsCap);
      }
    }
  }

  const stats = {};
  for (const [level, b] of Object.entries(byLevel)) {
    stats[level] = {
      samples: b.samples,
      attempts: b.attempts,
      accuracy: b.samples ? b.accSum / b.samples : 0,
      completion: b.attempts ? b.completionSum / b.attempts : 0,
      incompleteSamples: b.incompleteSamples,
      timedSamples: b.responseSamples,
      avgResponseMs: b.responseSamples ? b.totalResponseMs / b.responseSamples : 0,
      runs: b.runs,
    };
  }
  return { stats, floorLevel };
}

/**
 * Resolve the current progressive difficulty for every laddered cognitive drill
 * from history — the current rung + per-rung mastery for the config/preview UI.
 * Keyed by drill type (`{ 'n-back': {...}, 'digit-span': {...}, … }`).
 */
export async function getCognitiveProgress(history, options) {
  const postHistory = history ?? await loadPostHistory();
  const out = {};
  for (const type of COGNITIVE_LADDER_TYPES) {
    const { stats, floorLevel } = await getCognitiveLevelStats(type, COGNITIVE_MASTERY_DEFAULTS.windowDays, postHistory, options);
    out[type] = resolveCognitiveProgression(type, stats, floorLevel);
  }
  return out;
}
