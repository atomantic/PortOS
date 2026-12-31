/**
 * MeatSpace POST drill-run state, refresh snapshots, scoring, and idempotent test/training saves.
 *
 * Use when: POST launcher and drill runners.
 */

import { useState, useCallback, useRef, useEffect } from 'react';
import {
  generatePostDrill,
  submitPostSession,
  scorePostLlmDrill,
  submitTrainingRun,
} from '../../../services/apiMeatspace.js';
import toast from '../../ui/Toast';
import { safeReadJsonStorage, safeRemoveStorage, safeWriteJsonStorage } from '../../../lib/safeStorage.js';
import { markPostCompletedTodayIfCompleted } from '../../../lib/postCompletionCache.js';
import { uuidv4 } from '../../../lib/uuid.js';
import { isLearnAnswerCorrect } from '../../../../../server/lib/post/postLearnCards.js';
import { isMemorySequenceSelfPaced, isRecallMatch, scoreMemorySequenceDrill, scoreSequenceRecall } from '../../../../../server/lib/post/postMemoryText.js';
import { resolveEstimationTolerancePct } from '../../../../../server/lib/post/postScoring.js';
import {
  LLM_DRILL_TYPES, LEARN_DRILL_TYPES, MEMORY_DRILL_TYPES, DRILL_TO_DOMAIN, countLlmCorrect,
  WORDPLAY_LLM_DRILL_TYPES, LLM_TRAINING_CORRECT_THRESHOLD, appliedNumeracyAnswerCorrect,
} from './constants';

// localStorage key for the single in-progress run. Single-user tool → one
// active run at a time, so a single key is enough. Restored across reloads
// and tab closes within 24 hours so an interrupted run resumes cleanly.
const RUN_STORAGE_KEY = 'post.activeRun';
const RUN_STORAGE_TTL_MS = 24 * 60 * 60 * 1000;
// Only an active or completed-unsaved run is worth resuming. A run that was
// still generating a drill (`loading`) lost its in-flight request to the
// reload, and an `idle`/`saved` run has nothing live to restore.
const RESTORABLE_STATES = new Set(['drilling', 'between-drills', 'complete']);
// Sentinel representing a legacy persisted snapshot that predates `runId`.
const LEGACY_UNIDENTIFIED_RUN = Symbol('legacy-unidentified-run');
// How late the end of a timed drill can be noticed while someone is still there.
const LAPSE_GRACE_MS = 5000;

// The server validates this id with Zod `.uuid()`, so it has to stay
// spec-valid on the insecure origins where `crypto.randomUUID` is undefined —
// which is exactly what `uuidv4` guarantees.
const newRunId = () => uuidv4();

function clearRunSnapshot() {
  safeRemoveStorage(RUN_STORAGE_KEY);
}

function readRawRunSnapshot() {
  // Missing, inaccessible (Safari private mode) and corrupt all collapse to the
  // fallback here, which the checks below already treat as "start fresh".
  const snap = safeReadJsonStorage(RUN_STORAGE_KEY, null);
  if (!snap || typeof snap !== 'object') return null;
  if (snap.savedAt != null) {
    const savedAtMs = typeof snap.savedAt === 'number'
      ? snap.savedAt
      : (typeof snap.savedAt === 'string' ? Date.parse(snap.savedAt) : NaN);
    if (!Number.isFinite(savedAtMs) || Date.now() - savedAtMs > RUN_STORAGE_TTL_MS) {
      clearRunSnapshot();
      return null;
    }
  }
  return snap;
}

function isLiveRunSnapshot(snap) {
  return Boolean(snap && typeof snap === 'object' && (RESTORABLE_STATES.has(snap.state) || snap.state === 'saving'));
}

function isDifferentLiveRun(stored, ownerRunId) {
  if (!isLiveRunSnapshot(stored)) return false;
  if (stored.runId) return stored.runId !== ownerRunId;
  return ownerRunId !== LEGACY_UNIDENTIFIED_RUN;
}

function clearRunSnapshotIfOwned(ownerRunId) {
  if (!ownerRunId) return false;
  const stored = safeReadJsonStorage(RUN_STORAGE_KEY, null);
  if (!stored || typeof stored !== 'object') return false;
  if (stored.runId) {
    if (stored.runId !== ownerRunId) return false;
  } else if (ownerRunId !== LEGACY_UNIDENTIFIED_RUN) {
    return false;
  }
  clearRunSnapshot();
  return true;
}

function loadRunSnapshot() {
  const snap = readRawRunSnapshot();
  if (!snap) return null;
  if (snap.state === 'saving') {
    // Both scored and training saves use stable client run/attempt ids, so an
    // interrupted request can safely return to the results screen and retry.
    return { ...snap, state: 'complete' };
  }
  if (!RESTORABLE_STATES.has(snap.state)) return null;
  return snap;
}

function computeSessionScoreFromResults(results) {
  if (!results.length) return 0;
  // Group by domain — if any drills have domain info, use weighted avg per domain
  const byDomain = {};
  let hasDomains = false;
  for (const r of results) {
    const dk = DRILL_TO_DOMAIN[r.type];
    if (dk) {
      hasDomains = true;
      if (!byDomain[dk]) byDomain[dk] = [];
      byDomain[dk].push(r.score || 0);
    }
  }
  if (hasDomains && Object.keys(byDomain).length > 1) {
    // Average within each domain, then average across domains (equal weight per domain)
    const domainAvgs = Object.values(byDomain).map(scores =>
      Math.round(scores.reduce((a, b) => a + b, 0) / scores.length)
    );
    return Math.round(domainAvgs.reduce((a, b) => a + b, 0) / domainAvgs.length);
  }
  // Fallback: simple average
  return Math.round(results.reduce((s, r) => s + (r.score || 0), 0) / results.length);
}

// Memory drill questions carry chunk/element attribution the server needs to
// bucket mastery bookkeeping (item.mastery.chunks / item.mastery.elements) —
// chunkId on memory-sequence questions (via findChunkForLine), element on
// memory-element-flash questions. Non-memory questions never have these, so
// this only adds fields when present rather than sending explicit nulls.
// Learn questions carry the card their answer schedules and its swatch.
function questionAttribution(q) {
  const attrs = {};
  if (q?.chunkId != null) attrs.chunkId = q.chunkId;
  if (q?.element != null) attrs.element = q.element;
  if (Array.isArray(q?.elements) && q.elements.length > 0) attrs.elements = [...q.elements];
  if (q?.cardId != null) attrs.cardId = q.cardId;
  if (q?.color != null) attrs.color = q.color;
  return attrs;
}

function fillBlankAnswerKeys(question) {
  return (question?.answers || []).map((answer, fallbackIndex) => ({
    index: Number.isInteger(answer?.index) ? answer.index : fallbackIndex,
    expected: String(answer?.word ?? answer),
    ...(answer?.element != null ? { element: answer.element } : {}),
  }));
}

/**
 * Build one response for every generated blank. A scalar value is the legacy
 * client contract: match it to one indexed blank and never let it satisfy the
 * whole prompt. Structured values are keyed by answer index and missing values
 * remain explicit misses so the server can derive partial credit consistently.
 */
function buildFillBlankAnswerEntries(question, value) {
  const keys = fillBlankAnswerKeys(question);
  if (!keys.length) return [];

  if (Array.isArray(value) || value === null) {
    const submitted = new Map((Array.isArray(value) ? value : keys.map(key => ({ index: key.index, value: null })))
      .map(entry => [entry?.index, entry?.value]));
    return keys.map(key => {
      const raw = submitted.get(key.index);
      const answered = raw == null || String(raw).trim() === '' ? null : String(raw).trim();
      return {
        index: key.index,
        value: answered,
        expected: key.expected,
        correct: isRecallMatch(answered, key.expected),
        ...(key.element == null ? {} : { element: key.element }),
      };
    });
  }

  const answered = value == null || String(value).trim() === '' ? null : String(value).trim();
  const matched = answered === null
    ? null
    : keys.find(key => isRecallMatch(answered, key.expected));
  const target = matched || keys[0];
  return [{
    index: target.index,
    value: answered,
    expected: target.expected,
    correct: matched != null,
    ...(matched?.element == null ? {} : { element: matched.element }),
  }];
}

function hasAnsweredValue(value) {
  if (Array.isArray(value)) return value.some(entry => entry?.value != null && String(entry.value).trim() !== '');
  if (typeof value === 'string') return value.trim() !== '';
  return value !== null && value !== undefined;
}

/** True when at least one drill in the run captured an actual user response. */
export function hasRecordedEvidence(drillResults) {
  if (!Array.isArray(drillResults) || drillResults.length === 0) return false;
  return drillResults.some((result) => {
    if (!result || typeof result !== 'object') return false;
    if (typeof result.answeredCount === 'number' && result.answeredCount > 0) return true;
    if (Array.isArray(result.questions) && result.questions.some((q) => hasAnsweredValue(q?.answered))) {
      return true;
    }
    if (Array.isArray(result.responses) && result.responses.some((resp) => (
      (typeof resp?.response === 'string' && resp.response.trim() !== '')
      || (Array.isArray(resp?.items) && resp.items.length > 0)
      || (Array.isArray(resp?.answers) && resp.answers.some((ans) => typeof ans === 'string' && ans.trim() !== ''))
      || (typeof resp?.responseMs === 'number' && resp.responseMs > 0)
    ))) {
      return true;
    }
    return false;
  });
}

/** Count fill-blank credit by generated blank, with scalar legacy fallback. */
function countFillBlankAnswers(answers = []) {
  const entries = answers.flatMap(answer => Array.isArray(answer?.answered) ? answer.answered : [answer]);
  return {
    correct: entries.filter(entry => entry?.correct).length,
    total: entries.length,
  };
}

function buildUnansweredQuestions(drill, startIndex, { unseen = false } = {}) {
  return (drill?.questions || []).slice(startIndex).map(q => {
    const hasFillBlankAnswers = Array.isArray(q.answers) && q.answers.length > 0;
    const answered = hasFillBlankAnswers ? buildFillBlankAnswerEntries(q, null) : null;
    return {
      prompt: q.prompt,
      expected: q.answerDisplay || q.expected,
      answered,
      correct: false,
      responseMs: 0,
      ...(unseen ? { unseen: true } : {}),
      ...(q.method ? { method: q.method } : {}),
      ...questionAttribution(q),
    };
  });
}

function isStaleComposedMemoryError(drillSpec, err) {
  return Boolean(
    drillSpec?.config?.dueOnly
    && MEMORY_DRILL_TYPES.includes(drillSpec?.type)
    && (err?.code === 'MEMORY_NO_DUE_ITEMS' || err?.status === 409)
  );
}

function buildBenchmarkDrillDescriptor(benchmark, taskIndex) {
  if (!benchmark) return null;
  return {
    protocolId: benchmark.protocolId,
    protocolVersion: benchmark.protocolVersion,
    formId: benchmark.formId,
    taskIndex,
  };
}

// States: idle → loading → drilling → between-drills → complete → saving → saved
const STATES = {
  IDLE: 'idle',
  LOADING: 'loading',
  DRILLING: 'drilling',
  BETWEEN_DRILLS: 'between-drills',
  COMPLETE: 'complete',
  SAVING: 'saving',
  SAVED: 'saved'
};

export function usePostSession() {
  // Seed once from any persisted in-progress run so a refresh mid-drill (or on
  // the completed-unsaved results screen) resumes instead of dropping the run.
  const [restored] = useState(loadRunSnapshot);
  const [state, setState] = useState(restored?.state ?? STATES.IDLE);
  const [drills, setDrills] = useState(restored?.drills ?? []); // queued drill configs
  const [currentDrillIndex, setCurrentDrillIndex] = useState(restored?.currentDrillIndex ?? 0);
  const [currentDrill, setCurrentDrill] = useState(restored?.currentDrill ?? null); // generated questions
  const [currentQuestionIndex, setCurrentQuestionIndex] = useState(restored?.currentQuestionIndex ?? 0);
  const [answers, setAnswers] = useState(restored?.answers ?? []); // answers for current drill
  const [drillResults, setDrillResults] = useState(restored?.drillResults ?? []); // completed drill results
  const [sessionScore, setSessionScore] = useState(restored?.sessionScore ?? 0);
  const [savedSession, setSavedSession] = useState(null);
  const [isTraining, setIsTraining] = useState(restored?.isTraining ?? false);
  // Run id doubles as the client-generated session id (idempotent submit) and
  // the /post/session/:id results URL — so a saved session's URL === its run id.
  const [runId, setRunId] = useState(restored?.runId ?? null);
  const [conditions, setConditions] = useState(restored?.conditions ?? {}); // session conditions captured at launch
  // Carrier for a run resumed from a PRE-upgrade snapshot that still has the
  // legacy free-text `tags` shape (e.g. a mid-session refresh spanning a
  // deploy). Never written by the launcher (which only ever produces
  // `conditions` now) — captured on restore and submitted verbatim under the
  // legacy `tags` field on save, rather than silently dropped or coerced into
  // `conditions`'s fixed enums (its free-text values wouldn't validate as
  // enum members anyway). Real per-run STATE, not a plain const: it must be
  // (a) part of the periodic snapshot so a SECOND refresh of the same
  // resumed run doesn't lose it (the first snapshot write after restore
  // would otherwise drop it, since it wasn't a key the old writer knew
  // about), and (b) cleared on `startSession`/`reset` so an abandoned run's
  // legacy tags can never bleed into an unrelated new session (issue #4442
  // codex review). `restored.legacyTags` covers a snapshot already written by
  // this code; the `tags`-without-`conditions` check covers the first-ever
  // restore of a genuinely pre-upgrade snapshot.
  const [legacyTags, setLegacyTags] = useState(
    () => restored?.legacyTags ?? (restored?.tags && !restored?.conditions ? restored.tags : null)
  );
  const [sessionPlan, setSessionPlan] = useState(restored?.sessionPlan ?? null);
  const [benchmark, setBenchmark] = useState(restored?.benchmark ?? null);
  // The time ran out while the page was closed or the phone locked, so the score says nothing.
  const [lapsed, setLapsed] = useState(restored?.lapsed ?? false);
  const [drillError, setDrillError] = useState(null); // last next-drill generation failure (not persisted)
  // { correct, expected, answered } shown as feedback before the next question.
  // A reload during feedback resumes it: asking the question again, with its
  // answer already seen, would record a second "first" attempt.
  const [lastAnswer, setLastAnswer] = useState(() => (
    restored?.state === STATES.DRILLING && restored.answers?.length > restored.currentQuestionIndex
      ? restored.answers.at(-1)
      : null
  ));
  // Seed the timing refs from the restored snapshot so a mid-drill refresh keeps
  // measuring elapsed time from the ORIGINAL question/drill start — otherwise the
  // in-flight question's responseMs (and the drill's totalMs) would reset to 0 on
  // reload, under-counting time and inflating the speed bonus.
  const questionStartRef = useRef(restored?.questionStartedAt ?? Date.now());
  const drillStartRef = useRef(restored?.drillStartedAt ?? Date.now());
  const runStartedAtRef = useRef(restored?.runStartedAt ?? null);
  const runCompletedAtRef = useRef(restored?.runCompletedAt ?? null);
  const finishDrillRef = useRef(null);
  // Monotonic per-run token incremented on every startSession/reset so an
  // in-flight async save or drill request from an earlier run never mutates
  // a newer run's state, score, or live localStorage snapshot.
  const runGenerationRef = useRef(0);
  const ownedRunIdRef = useRef(restored ? (restored.runId ?? LEGACY_UNIDENTIFIED_RUN) : null);
  const authorizedOverwriteRunIdRef = useRef(null);
  const skipNextPersistRef = useRef(false);
  const isCurrentRun = useCallback((generation) => runGenerationRef.current === generation, []);

  // Persist the live run to localStorage on every meaningful change; clear it
  // once idle/saved only when this owner still owns the stored runId.
  useEffect(() => {
    if (skipNextPersistRef.current) {
      skipNextPersistRef.current = false;
      return;
    }
    if (state === STATES.IDLE || state === STATES.SAVED) {
      clearRunSnapshotIfOwned(ownedRunIdRef.current);
      ownedRunIdRef.current = null;
      return;
    }
    // While a drill is generating (initial start, next drill, or LLM scoring),
    // do NOT overwrite the last stable snapshot: `loading` isn't restorable, and
    // the in-flight request can't be resumed — but the COMPLETED results already
    // captured in the prior drilling/between-drills snapshot must survive a
    // refresh during generation. Keeping the last good snapshot lets a refresh
    // resume at the between-drills screen instead of dropping the whole run.
    if (state === STATES.LOADING) return;
    const ownerRunId = runId || ownedRunIdRef.current;
    const canOverwrite = Boolean(runId && authorizedOverwriteRunIdRef.current === runId);
    if (canOverwrite) {
      authorizedOverwriteRunIdRef.current = null;
    } else {
      const stored = readRawRunSnapshot();
      if (isDifferentLiveRun(stored, ownerRunId)) return;
    }
    // Best-effort: this effect fires on every drill-state change, and a private-mode
    // QuotaExceededError here used to take the whole training run down (#5689).
    safeWriteJsonStorage(RUN_STORAGE_KEY, {
      runId, state, drills, currentDrillIndex, currentDrill, currentQuestionIndex,
      answers, drillResults, sessionScore, isTraining, conditions, legacyTags, sessionPlan,
      benchmark, lapsed,
      savedAt: Date.now(),
      // Persist the timing anchors (mutated synchronously on each question/drill
      // transition, just before the state change that fires this effect) so a
      // refresh resumes the clock instead of restarting it.
      questionStartedAt: questionStartRef.current,
      drillStartedAt: drillStartRef.current,
      runStartedAt: runStartedAtRef.current,
      runCompletedAt: runCompletedAtRef.current,
    });
  }, [runId, state, drills, currentDrillIndex, currentDrill, currentQuestionIndex, answers, drillResults, sessionScore, isTraining, conditions, legacyTags, sessionPlan, benchmark, lapsed]);

  const syncFromStorage = useCallback(() => {
    const snap = loadRunSnapshot();
    if (!snap || !isDifferentLiveRun(snap, ownedRunIdRef.current)) return false;
    skipNextPersistRef.current = true;
    ownedRunIdRef.current = snap.runId ?? LEGACY_UNIDENTIFIED_RUN;
    authorizedOverwriteRunIdRef.current = null;
    runGenerationRef.current += 1;
    setState(snap.state);
    setDrills(snap.drills ?? []);
    setCurrentDrillIndex(snap.currentDrillIndex ?? 0);
    setCurrentDrill(snap.currentDrill ?? null);
    setCurrentQuestionIndex(snap.currentQuestionIndex ?? 0);
    setAnswers(snap.answers ?? []);
    setDrillResults(snap.drillResults ?? []);
    setSessionScore(snap.sessionScore ?? 0);
    setSavedSession(null);
    setIsTraining(snap.isTraining ?? false);
    setRunId(snap.runId ?? null);
    setConditions(snap.conditions ?? {});
    setLegacyTags(snap.legacyTags ?? (snap.tags && !snap.conditions ? snap.tags : null));
    setSessionPlan(snap.sessionPlan ?? null);
    setBenchmark(snap.benchmark ?? null);
    setLapsed(snap.lapsed ?? false);
    setDrillError(null);
    setLastAnswer(
      snap.state === STATES.DRILLING && snap.answers?.length > snap.currentQuestionIndex
        ? snap.answers.at(-1)
        : null
    );
    questionStartRef.current = snap.questionStartedAt ?? Date.now();
    drillStartRef.current = snap.drillStartedAt ?? Date.now();
    runStartedAtRef.current = snap.runStartedAt ?? null;
    runCompletedAtRef.current = snap.runCompletedAt ?? null;
    return true;
  }, []);

  const startSession = useCallback(async ({ drills: drillConfigs, training = false, conditions: sessionConditions = {}, plan = null, benchmark: benchmarkMetadata = null, overwrite = false } = {}) => {
    // drills: [{ type, config, timeLimitSec }]
    if (!drillConfigs?.length) {
      toast.error('No drills configured');
      return;
    }
    const previousOwnedRunId = ownedRunIdRef.current;
    const existingStored = readRawRunSnapshot();
    if (!overwrite && isDifferentLiveRun(existingStored, previousOwnedRunId)) {
      return null;
    }
    const generation = ++runGenerationRef.current;
    const nextRunId = newRunId();
    setState(STATES.LOADING);
    // A training run never carries benchmark metadata.
    const effectiveBenchmark = training ? null : benchmarkMetadata || null;
    setIsTraining(training);
    setSessionPlan(plan || null);
    setBenchmark(effectiveBenchmark);
    setLapsed(false);
    setDrills(drillConfigs);
    setCurrentDrillIndex(0);
    setDrillResults([]);
    setSavedSession(null);
    setLastAnswer(null);
    runStartedAtRef.current = new Date().toISOString();
    runCompletedAtRef.current = null;
    // New run → new client-side id (also the future /post/session/:id) and the
    // conditions to submit, so both survive a mid-run refresh via the snapshot.
    setRunId(nextRunId);
    setConditions(sessionConditions || {});
    // A fresh run never inherits a PRIOR (possibly abandoned) run's legacy
    // tags — those belong only to the resumed run they were restored with.
    setLegacyTags(null);

    const activeDrills = [...drillConfigs];
    while (activeDrills.length > 0) {
      const first = activeDrills[0];
      let staleSkip = false;
      const benchmarkDescriptor = buildBenchmarkDrillDescriptor(effectiveBenchmark, 0);
      const drill = await generatePostDrill(
        first.type,
        first.config,
        first.providerId,
        first.model,
        { silent: true, ...(benchmarkDescriptor && { benchmark: benchmarkDescriptor }) },
      ).catch(err => {
        if (runGenerationRef.current !== generation) return null;
        if (isStaleComposedMemoryError(first, err)) {
          staleSkip = true;
          return null;
        }
        toast.error(`Failed to generate drill: ${err.message}`);
        setState(STATES.IDLE);
        return null;
      });
      if (runGenerationRef.current !== generation) return null;
      if (staleSkip) {
        activeDrills.shift();
        setDrills([...activeDrills]);
        continue;
      }
      if (!drill) return null;
      const latestStored = readRawRunSnapshot();
      if (!overwrite && isDifferentLiveRun(latestStored, previousOwnedRunId)) {
        setState(STATES.IDLE);
        return null;
      }
      ownedRunIdRef.current = nextRunId;
      authorizedOverwriteRunIdRef.current = nextRunId;
      setDrills(activeDrills);
      setCurrentDrill({ ...drill, timeLimitSec: first.timeLimitSec });
      setCurrentQuestionIndex(0);
      setAnswers([]);
      questionStartRef.current = Date.now();
      drillStartRef.current = Date.now();
      setState(STATES.DRILLING);
      return drill;
    }
    if (runGenerationRef.current !== generation) return null;
    toast('No due memory items remain to practice');
    setState(STATES.IDLE);
    return null;
  }, []);

  const buildDrillResult = useCallback((drill, finalAnswers) => {
    const totalMs = Date.now() - drillStartRef.current;
    const timeLimitMs = (drill?.timeLimitSec || 120) * 1000;

    // Compute score. Multi-blank recall earns one unit per generated blank;
    // sequence recall uses the shared word-level scorer so client and server
    // rescoring always match.
    const isMemoryDrill = MEMORY_DRILL_TYPES.includes(drill.type);
    const isLearnDrill = LEARN_DRILL_TYPES.includes(drill.type);
    if (drill.type === 'memory-sequence') {
      const selfPaced = isMemorySequenceSelfPaced(drill);
      const scoredSequence = scoreMemorySequenceDrill(finalAnswers, timeLimitMs, { selfPaced });
      const hasExplicitSelfPaced = typeof drill.selfPaced === 'boolean' || typeof drill.config?.selfPaced === 'boolean';
      const baseConfig = drill.config && typeof drill.config === 'object' ? drill.config : {};
      const needsConfig = Boolean(drill.config) || Boolean(drill.timeLimitSec) || hasExplicitSelfPaced;
      const effectiveConfig = needsConfig
        ? {
          ...baseConfig,
          ...(drill.timeLimitSec && !baseConfig.timeLimitSec ? { timeLimitSec: drill.timeLimitSec } : {}),
          ...(hasExplicitSelfPaced ? { selfPaced } : {}),
        }
        : drill.config;
      return {
        id: newRunId(),
        module: 'memory',
        type: drill.type,
        config: effectiveConfig,
        questions: scoredSequence.questions,
        ...(drill.memoryItemId ? { memoryItemId: drill.memoryItemId } : {}),
        score: scoredSequence.score,
        accuracy: scoredSequence.accuracy,
        completion: scoredSequence.completion,
        avgResponseMs: scoredSequence.avgResponseMs,
        answeredCount: scoredSequence.answeredCount,
        totalCount: scoredSequence.totalCount,
        totalMs,
      };
    }

    const isFillBlank = drill.type === 'memory-fill-blank';
    const scored = isFillBlank
      ? countFillBlankAnswers(finalAnswers)
      : { correct: finalAnswers.filter(a => a.correct).length, total: finalAnswers.length };
    const { correct, total } = scored;
    const correctRatio = total > 0 ? correct / total : 0;
    const answered = finalAnswers.filter(a => hasAnsweredValue(a.answered));
    const answeredCount = answered.length;
    const totalCount = finalAnswers.length;
    const totalResponseMs = answered.reduce((sum, a) => sum + (a.responseMs || 0), 0);
    const avgResponseMs = answeredCount > 0 ? totalResponseMs / answeredCount : timeLimitMs;
    const speedBonus = Math.max(0, 1 - avgResponseMs / timeLimitMs);
    const isMathDrill = !isMemoryDrill && !isLearnDrill;
    const isSelfPacedMemory = isMemoryDrill && drill.selfPaced === true;
    const isSelfPacedMath = isMathDrill && (isTraining || drill.selfPaced === true);
    // Learn, self-paced memory, and untimed Train/self-paced math drills are
    // untimed practice, so their score is pure accuracy. Timed memory drills
    // scale speed bonus by accuracy so 0% accuracy always yields 0. Timed
    // scored math drills keep the 80% accuracy + 20% speedBonus formula.
    let score;
    if (isLearnDrill || isSelfPacedMemory || isSelfPacedMath) {
      score = Math.round(correctRatio * 100);
    } else if (isMemoryDrill) {
      score = Math.min(100, Math.max(0, Math.round((correctRatio * 0.8 + speedBonus * 0.2 * correctRatio) * 100)));
    } else {
      score = Math.min(100, Math.max(0, Math.round((correctRatio * 0.8 + speedBonus * 0.2) * 100)));
    }
    const answeredCorrectCount = isMathDrill ? answered.filter(a => a.correct).length : 0;
    const mathMetrics = isMathDrill ? {
      accuracy: answeredCount > 0 ? answeredCorrectCount / answeredCount : null,
      completion: totalCount > 0 ? answeredCount / totalCount : null,
      avgResponseMs: answeredCount > 0 ? Math.round(totalResponseMs / answeredCount) : null,
      answeredCount,
      totalCount,
    } : {};

    return {
      id: newRunId(),
      module: isMemoryDrill ? 'memory' : isLearnDrill ? 'learn' : 'mental-math',
      type: drill.type,
      config: drill.config,
      questions: finalAnswers,
      // Memory drills: carry the drilled item's id through to session submit so
      // the server can map this review back to it and advance its
      // spaced-repetition schedule (mirrors the MemoryBuilder practice flow).
      ...(isMemoryDrill && drill.memoryItemId ? { memoryItemId: drill.memoryItemId } : {}),
      // Learn drills: carry extraPractice through so a delayed or post-midnight
      // save never consumes due reviews or introduces new cards.
      ...(isLearnDrill && drill.extraPractice === true ? { extraPractice: true } : {}),
      score,
      ...mathMetrics,
      totalMs
    };
  }, [isTraining]);

  const finishDrill = useCallback((finalAnswers) => {
    const result = buildDrillResult(currentDrill, finalAnswers);
    const newResults = [...drillResults, result];
    setDrillResults(newResults);

    if (currentDrillIndex + 1 < drills.length) {
      setState(STATES.BETWEEN_DRILLS);
    } else {
      runCompletedAtRef.current = new Date().toISOString();
      setSessionScore(computeSessionScoreFromResults(newResults));
      setState(STATES.COMPLETE);
    }
  }, [buildDrillResult, currentDrill, drillResults, currentDrillIndex, drills]);

  // Keep ref current so submitAnswer and timeExpired always call the latest finishDrill
  finishDrillRef.current = finishDrill;

  const submitAnswer = useCallback((value, options = {}) => {
    if (state !== STATES.DRILLING || !currentDrill) return;

    const q = currentDrill.questions?.[currentQuestionIndex];
    if (!q) return;
    const responseMs = Date.now() - questionStartRef.current;
    const hasFillBlankAnswers = Array.isArray(q.answers) && q.answers.length > 0;
    const isAppliedNumeracy = currentDrill.type === 'applied-numeracy';
    const isTextAnswer = typeof q.expected === 'string' || hasFillBlankAnswers || isAppliedNumeracy;
    const hintUsed = options?.hintUsed === true;

    // For estimation drills, check within tolerance
    let correct;
    let answered;
    let wordCredit;
    if (hasFillBlankAnswers) {
      const entries = buildFillBlankAnswerEntries(q, value);
      answered = entries;
      correct = entries.length > 0 && entries.every(entry => entry.correct);
    } else if (LEARN_DRILL_TYPES.includes(currentDrill.type)) {
      answered = value;
      correct = isLearnAnswerCorrect(value, q.expected, q.accept);
    } else if (currentDrill.type === 'memory-sequence') {
      answered = typeof value === 'string' && value.trim() === '' ? null : value;
      const scored = scoreSequenceRecall(answered, q.expected, { hintUsed });
      correct = scored.correct;
      wordCredit = Math.round(scored.credit * 10000) / 10000;
    } else if (isTextAnswer) {
      answered = value;
      correct = isAppliedNumeracy
        ? appliedNumeracyAnswerCorrect(value, q)
        : value !== null && String(value).toLowerCase().trim() === String(q.expected).toLowerCase().trim();
    } else if (currentDrill.type === 'estimation') {
      const raw = (value === null || String(value).trim() === '') ? null : Number(value);
      answered = (raw !== null && isNaN(raw)) ? null : raw;
      // Same resolver the server rescore uses, so this optimistic ✓/✗ and the
      // band the drill UI states on screen can never disagree with the saved score.
      const tolerance = resolveEstimationTolerancePct(currentDrill.config?.tolerancePct) / 100;
      correct = answered !== null && Math.abs(answered - q.expected) <= Math.abs(q.expected * tolerance);
    } else {
      const raw = (value === null || String(value).trim() === '') ? null : Number(value);
      answered = (raw !== null && isNaN(raw)) ? null : raw;
      correct = answered === q.expected;
    }

    const answer = {
      prompt: q.prompt,
      expected: q.answerDisplay || q.expected,
      answered,
      correct,
      responseMs,
      ...(wordCredit !== undefined ? { wordCredit } : {}),
      ...(hintUsed ? { hintUsed: true } : {}),
      ...(q.method ? { method: q.method } : {}),
      ...questionAttribution(q),
    };

    const newAnswers = [...answers, answer];
    setAnswers(newAnswers);

    // Training and self-paced drills pause to show feedback before advancing
    const isSelfPacedDrill = currentDrill.type === 'memory-sequence'
      ? isMemorySequenceSelfPaced(currentDrill)
      : currentDrill.selfPaced === true;
    if (isTraining || isSelfPacedDrill) {
      setLastAnswer(answer);
      return;
    }

    if (currentQuestionIndex + 1 >= (currentDrill.questions?.length ?? 0)) {
      finishDrillRef.current(newAnswers);
    } else {
      setCurrentQuestionIndex(currentQuestionIndex + 1);
      questionStartRef.current = Date.now();
    }
  }, [state, currentDrill, currentQuestionIndex, answers, isTraining]);

  const skipQuestion = useCallback(() => {
    submitAnswer(null);
  }, [submitAnswer]);

  // Training mode: advance to next question after user sees feedback
  const acknowledgeAnswer = useCallback(() => {
    setLastAnswer(null);
    if (currentQuestionIndex + 1 >= (currentDrill?.questions?.length ?? 0)) {
      finishDrillRef.current(answers);
    } else {
      setCurrentQuestionIndex(currentQuestionIndex + 1);
      questionStartRef.current = Date.now();
    }
  }, [currentQuestionIndex, currentDrill, answers]);

  const nextDrill = useCallback(async () => {
    const generation = runGenerationRef.current;
    const activeDrills = [...drills];
    const nextIndex = currentDrillIndex + 1;
    setCurrentDrillIndex(nextIndex);
    setDrillError(null);
    setState(STATES.LOADING);

    while (nextIndex < activeDrills.length) {
      const next = activeDrills[nextIndex];
      let staleSkip = false;
      const benchmarkDescriptor = buildBenchmarkDrillDescriptor(benchmark, nextIndex);
      const drill = await generatePostDrill(
        next.type,
        next.config,
        next.providerId,
        next.model,
        { silent: true, ...(benchmarkDescriptor && { benchmark: benchmarkDescriptor }) },
      ).catch(err => {
        if (runGenerationRef.current !== generation) return null;
        if (isStaleComposedMemoryError(next, err)) {
          staleSkip = true;
          return null;
        }
        toast.error(`Failed to generate drill: ${err.message}`);
        // Completed results are real work: return to the between-drills screen
        // with the previous index so Continue retries this same drill, instead of
        // going idle (which clears the snapshot and drops every result).
        setDrillError(err.message || 'Drill generation failed');
        setCurrentDrillIndex(nextIndex - 1);
        setState(STATES.BETWEEN_DRILLS);
        return null;
      });
      if (runGenerationRef.current !== generation) return false;
      if (staleSkip) {
        activeDrills.splice(nextIndex, 1);
        setDrills([...activeDrills]);
        continue;
      }
      if (!drill) return false;
      setDrills(activeDrills);
      setCurrentDrill({ ...drill, timeLimitSec: next.timeLimitSec });
      setCurrentQuestionIndex(0);
      setAnswers([]);
      questionStartRef.current = Date.now();
      drillStartRef.current = Date.now();
      setState(STATES.DRILLING);
      return true;
    }

    if (runGenerationRef.current !== generation) return false;
    // All remaining drills were stale composed memory drills — finish cleanly
    // with the results already completed.
    setDrills(activeDrills);
    setCurrentDrillIndex(Math.max(0, activeDrills.length - 1));
    runCompletedAtRef.current = new Date().toISOString();
    setSessionScore(computeSessionScoreFromResults(drillResults));
    setState(STATES.COMPLETE);
    return true;
  }, [currentDrillIndex, drills, drillResults, benchmark]);

  const timeExpired = useCallback(() => {
    if (state !== STATES.DRILLING || !currentDrill) return;
    const limitMs = (currentDrill.timeLimitSec || 120) * 1000;
    if (Date.now() - drillStartRef.current > limitMs + LAPSE_GRACE_MS) setLapsed(true);

    // Mark remaining questions as unanswered
    const remaining = buildUnansweredQuestions(currentDrill, answers.length);

    const finalAnswers = [...answers, ...remaining];
    setAnswers(finalAnswers);
    finishDrillRef.current(finalAnswers);
  }, [state, currentDrill, answers]);

  const completeLlmDrill = useCallback(async (drillResult, { finishEarly: endSession = false } = {}) => {
    const generation = runGenerationRef.current;
    const isLlm = LLM_DRILL_TYPES.includes(drillResult.type);
    const hasReusableTrainingScore = isTraining
      && Number.isFinite(drillResult.score)
      && drillResult.evaluation?.scores?.length === drillResult.responses?.length
      && drillResult.evaluation?.provenance != null
      && drillResult.responses?.every((response) => Number.isFinite(response.llmScore));
    let scoredResult = drillResult;

    if (isLlm && drillResult.responses?.length > 0 && !hasReusableTrainingScore) {
      const drillConfig = drills[currentDrillIndex];
      const timeLimitMs = (drillConfig?.timeLimitSec || 120) * 1000;
      const scoreResult = await scorePostLlmDrill(
        drillResult.type, drillResult.drillData, drillResult.responses,
        timeLimitMs, drillConfig?.providerId, drillConfig?.model, { silent: true }
      ).catch(err => {
        if (runGenerationRef.current === generation) {
          toast.error(`LLM scoring failed: ${err.message}`);
        }
        throw err;
      });
      if (runGenerationRef.current !== generation) return null;

      scoredResult = {
        ...drillResult,
        score: scoreResult.score,
        responses: scoreResult.questions,
        evaluation: scoreResult.evaluation
      };
    }

    if (runGenerationRef.current !== generation) return null;
    scoredResult = { ...scoredResult, id: scoredResult.id || newRunId() };
    const newResults = [...drillResults, scoredResult];
    setDrillResults(newResults);

    if (endSession && !benchmark) {
      setLastAnswer(null);
      setDrillError(null);
      runCompletedAtRef.current = new Date().toISOString();
      setSessionScore(computeSessionScoreFromResults(newResults));
      setState(STATES.COMPLETE);
    } else if (currentDrillIndex + 1 < drills.length) {
      setState(STATES.BETWEEN_DRILLS);
    } else {
      runCompletedAtRef.current = new Date().toISOString();
      setSessionScore(computeSessionScoreFromResults(newResults));
      setState(STATES.COMPLETE);
    }
    return scoredResult;
  }, [drillResults, currentDrillIndex, drills, isTraining, benchmark]);

  // Interactive cognitive drills (n-back / digit-span / stroop) build their own
  // fully-formed result (questions + local score) and hand it back here. Unlike
  // LLM drills there is no async scoring call — the server recomputes the score
  // deterministically from drillData on submit. Mirrors completeLlmDrill's
  // advance/complete bookkeeping.
  const completeCognitiveDrill = useCallback((drillResult) => {
    const newResults = [...drillResults, { ...drillResult, id: drillResult.id || newRunId() }];
    setDrillResults(newResults);

    if (currentDrillIndex + 1 < drills.length) {
      setState(STATES.BETWEEN_DRILLS);
    } else {
      runCompletedAtRef.current = new Date().toISOString();
      setSessionScore(computeSessionScoreFromResults(newResults));
      setState(STATES.COMPLETE);
    }
  }, [drillResults, currentDrillIndex, drills]);

  const finishEarly = useCallback((partialDrillResult) => {
    if (benchmark) return false;
    if (state === STATES.BETWEEN_DRILLS || state === STATES.LOADING) {
      if (drillResults.length === 0) return false;
      if (state === STATES.LOADING) runGenerationRef.current += 1;
      setLastAnswer(null);
      setDrillError(null);
      runCompletedAtRef.current = new Date().toISOString();
      setSessionScore(computeSessionScoreFromResults(drillResults));
      setState(STATES.COMPLETE);
      return true;
    }
    if (state === STATES.DRILLING && currentDrill) {
      // Cognitive and LLM runners keep per-trial/prompt responses in local state
      // and pass a partial drill result directly. Require both `type` and `module`
      // strings so an accidental DOM/React event from `onClick={finishEarly}` is
      // never treated as a drill result.
      const isPartialDrillResult = Boolean(
        partialDrillResult
        && typeof partialDrillResult === 'object'
        && typeof partialDrillResult.type === 'string'
        && typeof partialDrillResult.module === 'string',
      );
      if (isPartialDrillResult) {
        if (LLM_DRILL_TYPES.includes(partialDrillResult.type)) {
          return completeLlmDrill(partialDrillResult, { finishEarly: true });
        }
        const normalizedResult = { ...partialDrillResult, id: partialDrillResult.id || newRunId() };
        const newResults = [...drillResults, normalizedResult];
        setDrillResults(newResults);
        setLastAnswer(null);
        setDrillError(null);
        runCompletedAtRef.current = new Date().toISOString();
        setSessionScore(computeSessionScoreFromResults(newResults));
        setState(STATES.COMPLETE);
        return true;
      }
      if (answers.length > 0) {
        // Pad remaining unseen questions as unanswered so server scoring and
        // deriveTaskCompletion preserve true partial completion, while flagging
        // them unseen so Learn/Memory SRS handlers skip them.
        const remaining = buildUnansweredQuestions(currentDrill, answers.length, { unseen: true });
        const finalAnswers = [...answers, ...remaining];
        setAnswers(finalAnswers);
        const partialResult = buildDrillResult(currentDrill, finalAnswers);
        const newResults = [...drillResults, partialResult];
        setDrillResults(newResults);
        setLastAnswer(null);
        setDrillError(null);
        runCompletedAtRef.current = new Date().toISOString();
        setSessionScore(computeSessionScoreFromResults(newResults));
        setState(STATES.COMPLETE);
        return true;
      }
      if (drillResults.length > 0) {
        setLastAnswer(null);
        setDrillError(null);
        runCompletedAtRef.current = new Date().toISOString();
        setSessionScore(computeSessionScoreFromResults(drillResults));
        setState(STATES.COMPLETE);
        return true;
      }
    }
    return false;
  }, [state, benchmark, drillResults, currentDrill, answers, buildDrillResult, completeLlmDrill]);

  const saveSession = useCallback(async (overrideConditions = {}) => {
    const saveGeneration = runGenerationRef.current;
    const isCurrent = () => runGenerationRef.current === saveGeneration;
    setState(STATES.SAVING);
    // Prefer the conditions captured at launch (survive a refresh via the
    // snapshot); an explicit arg still wins per-key for a live save.
    const finalConditions = { ...conditions, ...(overrideConditions || {}) };

    // Training mode: one validated batch + one transaction for the whole run.
    // Stable run/attempt ids make a failed-response retry idempotent.
    if (isTraining) {
      const trainingRunId = runId || newRunId();
      const attempts = drillResults.map((r, index) => {
        const questionCount = r.questions?.length || r.responses?.length || 0;
        // LLM drills score via completeLlmDrill, which stores the scored
        // responses under `r.responses` (with an `llmScore` field) rather
        // than `r.questions` (with a boolean `correct`) — the two shapes come
        // from two different result-building paths (finishDrill vs
        // completeLlmDrill). Reading `.correct` off `r.questions` for an LLM
        // drill always found `undefined`, so every LLM training entry
        // (including wordplay) silently logged correctCount=0 regardless of
        // actual performance (issue #2097).
        const isLlmDrill = LLM_DRILL_TYPES.includes(r.type);
        const correctCount = isLlmDrill
          ? countLlmCorrect(r.responses || [])
          : (r.questions?.filter(q => q.correct)?.length ?? 0);
        // Per-question breakdown (issue #2114) — the standalone Wordplay tab
        // (WordplayTrainer.jsx) already threads this through; extend the same
        // breakdown to the in-session runner's completed wordplay rounds so
        // both entry points populate it, not just the standalone tab. Scoped
        // to the four wordplay types since those are the only ones whose
        // `r.responses` entries (post-completeLlmDrill) carry a prompt/response
        // shape a future dashboard could render per-question.
        const questions = WORDPLAY_LLM_DRILL_TYPES.includes(r.type)
          ? (r.responses || []).map(resp => ({
            prompt: resp.prompt,
            response: resp.response,
            items: resp.items,
            responseMs: resp.responseMs,
            score: resp.llmScore != null ? resp.llmScore : undefined,
            feedback: resp.llmFeedback,
            correct: (resp.llmScore ?? 0) >= LLM_TRAINING_CORRECT_THRESHOLD,
          }))
          : undefined;
        const answeredCount = isLlmDrill
          ? (r.responses || []).length
          : (r.questions || []).filter((question) => hasAnsweredValue(question?.answered)).length;
        const inputMode = r.inputMode || (
          isLlmDrill || [...MEMORY_DRILL_TYPES, ...LEARN_DRILL_TYPES].includes(r.type) || r.type === 'applied-numeracy'
            ? 'text'
            : r.module === 'cognitive' ? 'interactive' : 'numeric'
        );
        return {
          id: r.id || `${trainingRunId}:attempt:${index}`,
          module: r.module,
          drillType: r.type,
          ...(r.memoryItemId ? { memoryItemId: r.memoryItemId } : {}),
          ...(r.extraPractice === true ? { extraPractice: true } : {}),
          difficulty: r.config || null,
          configVersion: r.configVersion || null,
          questionCount,
          correctCount,
          latencyMs: r.totalMs || 0,
          ...(r.drillData ? { drillData: r.drillData } : {}),
          correct: questionCount > 0 ? correctCount === questionCount : null,
          score: r.score !== undefined ? r.score : (questionCount > 0 ? (correctCount / questionCount) * 100 : null),
          completion: r.completion !== undefined ? r.completion : (questionCount > 0 ? answeredCount / questionCount : null),
          hintUsed: (r.questions || []).some((question) => question?.hintUsed === true),
          confidence: r.confidence ?? null,
          inputMode,
          scorerProvenance: isLlmDrill ? 'server-llm' : 'client-deterministic',
          ...Object.fromEntries([
            'accuracy', 'avgResponseMs', 'answeredCount', 'totalCount', 'attemptCount', 'errorCount',
            'medianMs', 'bestMs', 'span', 'hits', 'misses', 'omissions', 'commissionErrors',
            'falseAlarms', 'correctRejections', 'switchCostMs', 'switchAccuracy', 'repeatAccuracy',
            'congruencyCostMs', 'congruentAccuracy', 'incongruentAccuracy', 'falseAlarmRate',
            'latencyDistributionMs',
          ].filter(key => r[key] !== undefined).map(key => [key, r[key]])),
          ...((questions || Array.isArray(r.questions)) ? { questions: questions || r.questions } : {}),
        };
      });
      const training = await submitTrainingRun({
        id: trainingRunId,
        mode: 'training',
        ...(lapsed ? { status: 'lapsed' } : {}),
        ...(runStartedAtRef.current ? { startedAt: runStartedAtRef.current } : {}),
        ...(runCompletedAtRef.current ? { completedAt: runCompletedAtRef.current } : {}),
        planned: {
          modules: [...new Set(attempts.map((attempt) => attempt.module))],
          drillTypes: attempts.map((attempt) => attempt.drillType),
        },
        attempts,
      }, { silent: true }).catch((err) => {
        if (isCurrent()) {
          toast.error(`Failed to save training session: ${err.message}`);
          setState(STATES.COMPLETE);
        }
        return null;
      });
      if (!training || !isCurrent()) return null;
      if (Array.isArray(training.attempts)) {
        const localAttempts = new Map(attempts.map((attempt, index) => [attempt.id, { result: drillResults[index], index }]));
        const nextResults = training.attempts
          .toSorted((a, b) => (localAttempts.get(a.id)?.index ?? Infinity) - (localAttempts.get(b.id)?.index ?? Infinity))
          .map(attempt => ({
            ...localAttempts.get(attempt.id)?.result,
            ...attempt,
            type: attempt.drillType,
            config: attempt.difficulty,
          }));
        setDrillResults(nextResults);
        setSessionScore(computeSessionScoreFromResults(nextResults));
      }
      markPostCompletedTodayIfCompleted({
        requestedStatus: lapsed ? 'lapsed' : undefined,
        resultStatus: training.status,
      });
      setSavedSession(training);
      toast.success('Training session logged');
      setState(STATES.SAVED);
      return { ...training, training: true };
    }

    const modules = [...new Set(drillResults.map(r => r.module))];
    const session = await submitPostSession({
      // Client-generated id → an auto-retry after a dropped response upserts the
      // same record server-side instead of double-recording the session.
      id: runId || newRunId(),
      cadence: 'daily',
      modules,
      tasks: drillResults,
      conditions: finalConditions,
      ...(legacyTags ? { tags: legacyTags } : {}),
      startedAt: new Date(runStartedAtRef.current).toISOString(),
      ...(lapsed ? { status: 'lapsed' } : {}),
      ...(sessionPlan ? { plan: sessionPlan } : {}),
      ...(benchmark ? { benchmark } : {}),
    }, { silent: true }).catch(err => {
      if (isCurrent()) {
        toast.error(`Failed to save session: ${err.message}`);
        setState(STATES.COMPLETE);
      }
      return null;
    });
    if (!session || !isCurrent()) return null;
    if (Array.isArray(session.tasks)) setDrillResults(session.tasks);
    markPostCompletedTodayIfCompleted({
      requestedStatus: lapsed ? 'lapsed' : undefined,
      resultStatus: session.status,
    });
    setSavedSession(session);
    // Replace the pre-save estimate (computeSessionScoreFromResults, a plain
    // per-domain average) with the server's authoritative score — which now
    // additionally honors configured per-module scoring.weights (issue
    // #2099). Without this, PostSessionResults keeps showing the local
    // estimate even in the SAVED state, silently diverging from the score
    // that was actually persisted/toasted whenever weights aren't uniform
    // (issue #2099 codex review).
    setSessionScore(session.score);
    toast.success(`Brain Training complete — score: ${session.score}`);
    setState(STATES.SAVED);
    return session;
  }, [drillResults, isTraining, conditions, legacyTags, runId, sessionPlan, benchmark, lapsed]);

  const reset = useCallback((expectedGeneration) => {
    if (expectedGeneration !== undefined && expectedGeneration !== runGenerationRef.current) {
      return;
    }
    const prevOwnedRunId = ownedRunIdRef.current;
    ownedRunIdRef.current = null;
    authorizedOverwriteRunIdRef.current = null;
    runGenerationRef.current += 1;
    setState(STATES.IDLE);
    setDrills([]);
    setCurrentDrillIndex(0);
    setCurrentDrill(null);
    setCurrentQuestionIndex(0);
    setAnswers([]);
    setDrillResults([]);
    setSessionScore(0);
    setSavedSession(null);
    setIsTraining(false);
    setRunId(null);
    runStartedAtRef.current = null;
    runCompletedAtRef.current = null;
    setConditions({});
    setLegacyTags(null);
    setSessionPlan(null);
    setBenchmark(null);
    setLapsed(false);
    setLastAnswer(null);
    clearRunSnapshotIfOwned(prevOwnedRunId);
  }, []);

  return {
    state,
    currentDrill,
    currentQuestionIndex,
    currentDrillIndex,
    drills,
    drillCount: drills.length,
    drillError,
    drillStartedAt: drillStartRef.current,
    answers,
    drillResults,
    sessionScore,
    savedSession,
    isTraining,
    runId,
    runGeneration: runGenerationRef.current,
    isCurrentRun,
    syncFromStorage,
    sessionPlan,
    benchmark,
    lapsed,
    lastAnswer,
    startSession,
    submitAnswer,
    skipQuestion,
    acknowledgeAnswer,
    nextDrill,
    finishEarly,
    timeExpired,
    completeLlmDrill,
    completeCognitiveDrill,
    saveSession,
    reset
  };
}
