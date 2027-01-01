import ProgressBar from '../../ui/ProgressBar.jsx';
import { SkeletonCard, SkeletonRegion } from '../../ui/Skeleton';
import { useState, useEffect, useRef, useCallback } from 'react';
import { CheckCircle, XCircle } from '../../icons';

import { LEARN_DRILL_TYPES, MEMORY_DRILL_TYPES, DRILL_LABELS } from './constants';
import { formatSequenceGraduatedHint, isMemorySequenceSelfPaced, normalizeRecall, scoreSequenceRecall } from '../../../../../server/lib/post/postMemoryText.js';
import { powersBreakdownFromPrompt } from '../../../lib/powersBreakdown.js';
import { shouldIgnoreGlobalKey } from '../../../lib/a11yKeyboard.js';
import EstimationPrecision from './EstimationPrecision';
import ColorSwatch from './ColorSwatch';
import MusicLearnStaff from './MusicLearnStaff';
import { musicLearnCard } from './musicLearnCard';

// Answer-input copy for the drill types that need their own wording. Types not
// listed here (including every text/memory drill) take the default.
const INPUT_COPY = {
  'applied-numeracy': { placeholder: 'Number (unit optional)', ariaLabel: 'Your numeric answer' },
  estimation: { placeholder: 'Estimate', ariaLabel: 'Your estimate' },
};
const DEFAULT_INPUT_COPY = { placeholder: 'Answer', ariaLabel: 'Your answer' };
const SEQUENCE_HINT_TIER_LABELS = ['Full hint', 'Partial hint', 'Minimal hint'];

function PowersLesson({ prompt }) {
  const breakdown = powersBreakdownFromPrompt(prompt);
  if (!breakdown || breakdown.fallback) return null;
  return (
    <div className="mt-3 w-full max-w-md rounded-lg border border-port-accent/30 bg-port-bg p-3 text-left">
      <div className="mb-2 text-xs font-semibold text-port-accent">{breakdown.label}</div>
      <ol className="space-y-1 text-sm font-mono text-port-text">
        {breakdown.steps.map((step, index) => <li key={`${step}-${index}`}>{step}</li>)}
      </ol>
    </div>
  );
}

function AppliedNumeracyLesson({ method }) {
  if (!method) return null;
  return (
    <div className="mt-3 w-full max-w-md rounded-lg border border-port-accent/30 bg-port-bg p-3 text-left text-sm text-port-text">
      <div className="mb-1 text-xs font-semibold text-port-accent">Shortest method</div>
      {method}
    </div>
  );
}

function SequenceExpectedFeedback({ expected, missedWords, className }) {
  const tokens = String(expected ?? '').split(/\s+/).filter(Boolean);
  if (!tokens.length || !missedWords?.length) {
    return <div className={`${className} text-port-success`}>{expected}</div>;
  }
  const remainingMissed = new Map();
  for (const word of missedWords) {
    remainingMissed.set(word, (remainingMissed.get(word) || 0) + 1);
  }
  return (
    <div className={className}>
      {tokens.map((token, idx) => {
        const norm = normalizeRecall(token);
        const missedCount = norm ? (remainingMissed.get(norm) || 0) : 0;
        const isMissed = missedCount > 0;
        if (isMissed) remainingMissed.set(norm, missedCount - 1);
        return (
          <span key={`${idx}-${token}`}>
            {idx > 0 ? ' ' : ''}
            <span className={isMissed ? 'text-port-warning underline decoration-port-warning' : 'text-port-success'}>
              {token}
            </span>
          </span>
        );
      })}
    </div>
  );
}

export default function PostDrillRunner({ session, onPracticeStart = null }) {
  const {
    currentDrill,
    currentQuestionIndex,
    currentDrillIndex,
    drillCount,
    drillStartedAt,
    state,
    isTraining,
    benchmark,
    answers = [],
    drillResults = [],
    lastAnswer,
    submitAnswer,
    skipQuestion,
    acknowledgeAnswer,
    finishEarly,
    timeExpired
  } = session;

  const [inputValue, setInputValue] = useState('');
  const [blankValues, setBlankValues] = useState({});
  const [hintRevealed, setHintRevealed] = useState(false);
  const [previewDismissedKey, setPreviewDismissedKey] = useState(null);
  const [timeLeft, setTimeLeft] = useState(0);
  const inputRef = useRef(null);
  const previewRef = useRef(null);
  const verdictRef = useRef(null);
  const timerRef = useRef(null);
  const timeExpiredRef = useRef(timeExpired);
  const practiceStartedRef = useRef(false);
  const notifyPracticeStart = useCallback(() => {
    if (practiceStartedRef.current) return;
    practiceStartedRef.current = true;
    onPracticeStart?.();
  }, [onPracticeStart]);

  const isLearnDrill = LEARN_DRILL_TYPES.includes(currentDrill?.type);
  const isMemoryDrill = MEMORY_DRILL_TYPES.includes(currentDrill?.type);
  const isSequenceDrill = currentDrill?.type === 'memory-sequence';
  // Training and self-paced drills run untimed and show the answer after each question.
  const selfPaced = isTraining || (isSequenceDrill ? isMemorySequenceSelfPaced(currentDrill) : currentDrill?.selfPaced === true);
  const timeLimitMs = (currentDrill?.timeLimitSec || 120) * 1000;
  const totalQuestions = currentDrill?.questions?.length || 0;
  const question = currentDrill?.questions?.[currentQuestionIndex];
  const questionKey = `${currentDrillIndex}:${currentQuestionIndex}:${question?.cardId ?? ''}`;
  const showNewCardPreview = state === 'drilling'
    && isLearnDrill
    && question?.isNew === true
    && !lastAnswer
    && previewDismissedKey !== questionKey;
  const dismissPreview = useCallback(() => {
    setPreviewDismissedKey(questionKey);
  }, [questionKey]);
  const isFillBlankQuestion = currentDrill?.type === 'memory-fill-blank'
    && Array.isArray(question?.answers)
    && question.answers.length > 0;
  const spotCheckDue = isMemoryDrill && currentDrill?.spotCheckDue === true;
  const effectiveHintLevel = spotCheckDue
    ? 3
    : (Number.isFinite(question?.hintLevel) ? Math.max(0, Math.floor(question.hintLevel)) : 0);
  const sequenceHintText = isSequenceDrill && !spotCheckDue && question?.expected
    ? formatSequenceGraduatedHint(question.expected, effectiveHintLevel)
    : null;
  const canRevealSequenceHint = isSequenceDrill && !spotCheckDue && sequenceHintText != null;

  // Keep ref current to avoid stale closure in timer
  useEffect(() => {
    timeExpiredRef.current = timeExpired;
  }, [timeExpired]);

  // Timer (disabled in self-paced drills — no time pressure)
  useEffect(() => {
    if (state !== 'drilling' || !currentDrill) return;

    if (selfPaced) {
      setTimeLeft(0);
      return;
    }

    const startTime = drillStartedAt ?? Date.now();
    const limit = (currentDrill.timeLimitSec || 120) * 1000;
    const initialRemaining = Math.max(0, limit - (Date.now() - startTime));
    setTimeLeft(initialRemaining);
    // A drill whose time ran out during a reload expires at once.
    if (initialRemaining <= 0) {
      timeExpiredRef.current();
      return;
    }

    // biome-ignore lint/plugin/lint-no-view-interval: Drill countdown timer; no I/O.
    timerRef.current = setInterval(() => {
      const elapsed = Date.now() - startTime;
      const remaining = Math.max(0, limit - elapsed);
      setTimeLeft(remaining);
      if (remaining <= 0) {
        clearInterval(timerRef.current);
        timeExpiredRef.current();
      }
    }, 100);

    return () => clearInterval(timerRef.current);
  }, [state, currentDrill, currentDrillIndex, selfPaced, drillStartedAt]);

  // Auto-focus input and reset per-question hint state on question change
  useEffect(() => {
    setHintRevealed(false);
    if (!showNewCardPreview) inputRef.current?.focus();
  }, [currentQuestionIndex, currentDrillIndex, showNewCardPreview]);

  // Enter advances past the new-card preview to the recall input — using the
  // same non-button focus + global keydown pattern as the verdict screen so a
  // held Enter from the prior card cannot skip the preview.
  useEffect(() => {
    if (!showNewCardPreview) return undefined;
    const onKey = (e) => {
      if (e.key !== 'Enter' || shouldIgnoreGlobalKey(e)) return;
      e.preventDefault();
      dismissPreview();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [showNewCardPreview, dismissPreview]);

  useEffect(() => {
    if (showNewCardPreview) previewRef.current?.focus();
  }, [showNewCardPreview, questionKey]);

  // Enter advances past the training verdict — from here rather than from an
  // `autoFocus` on the Next button. The Enter that submitted the answer is still
  // down when that button mounts and takes focus, so the browser activates it
  // off the same keystroke (its keypress/keyup, or the first auto-repeat) and
  // the verdict is gone in the tick it appeared. `shouldIgnoreGlobalKey` drops
  // auto-repeat and stands down for a focused control, so one press advances
  // once.
  useEffect(() => {
    if (!selfPaced || !lastAnswer) return undefined;
    const onKey = (e) => {
      if (e.key !== 'Enter' || shouldIgnoreGlobalKey(e)) return;
      e.preventDefault();
      acknowledgeAnswer();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selfPaced, lastAnswer, acknowledgeAnswer]);

  useEffect(() => {
    if (selfPaced && lastAnswer) verdictRef.current?.focus();
  }, [selfPaced, lastAnswer]);

  // Leaving a question clears its answer in the same update. An effect on the next
  // question would run late and keep the old text in front of fast typing.
  const clearAnswer = useCallback(() => {
    setInputValue('');
    setBlankValues({});
    setHintRevealed(false);
  }, []);

  const handleSubmit = useCallback((e) => {
    e.preventDefault();
    if (isFillBlankQuestion) {
      const values = question.answers.map(answer => ({
        index: answer.index,
        value: blankValues[answer.index] || null,
      }));
      if (!values.some(entry => entry.value != null)) return;
      if (values.some(entry => entry.value != null && String(entry.value).trim() !== '')) {
        notifyPracticeStart();
      }
      submitAnswer(values);
      clearAnswer();
      return;
    }
    if (inputValue.trim() === '') return;
    notifyPracticeStart();
    if (canRevealSequenceHint && hintRevealed) {
      submitAnswer(inputValue.trim(), { hintUsed: true });
    } else {
      submitAnswer(inputValue.trim());
    }
    clearAnswer();
  }, [clearAnswer, blankValues, canRevealSequenceHint, hintRevealed, inputValue, isFillBlankQuestion, notifyPracticeStart, question, submitAnswer]);

  if (state === 'loading') {
    return (
      <SkeletonRegion label="Loading drill" className="max-w-2xl mx-auto py-8">
        <SkeletonCard titleWidthClass="w-1/2" lineWidths={['w-3/4', 'w-1/2']} />
      </SkeletonRegion>
    );
  }

  if (state !== 'drilling' || !currentDrill) return null;

  // MEMORY_DRILL_TYPES now includes 'memory-fill-blank' (issue #2099/#2116),
  // so the explicit extra check this used to need is gone.
  const isTextDrill = isLearnDrill || MEMORY_DRILL_TYPES.includes(currentDrill.type);
  const usesReadingTypography = isLearnDrill || isSequenceDrill;
  const music = isLearnDrill ? musicLearnCard(lastAnswer || question) : null;
  // Card and lyric lines can be full sentences, so they wrap at a reading size
  // instead of the display size a sum or single word gets.
  const promptClass = usesReadingTypography ? 'text-xl font-semibold break-words whitespace-pre-wrap' : 'text-4xl font-mono font-bold';
  const answerClass = usesReadingTypography ? 'max-w-full text-xl font-semibold break-words whitespace-pre-wrap' : 'text-3xl font-mono font-bold';
  const isAppliedNumeracy = currentDrill.type === 'applied-numeracy';
  const isEstimation = currentDrill.type === 'estimation';
  const canFinishEarly = !benchmark && (answers.length > 0 || drillResults.length > 0);
  const showEarlyExitAuditWarning = canFinishEarly && spotCheckDue && answers.length < totalQuestions;
  const inputCopy = INPUT_COPY[currentDrill.type] || DEFAULT_INPUT_COPY;
  const timePct = timeLimitMs > 0 ? (timeLeft / timeLimitMs) * 100 : 0;
  const progressPct = totalQuestions > 0 ? ((currentQuestionIndex + 1) / totalQuestions) * 100 : 0;

  // Timer bar color
  let timerTone = 'accent';
  if (timePct <= 10) timerTone = 'error';
  else if (timePct <= 25) timerTone = 'warning';

  // Self-paced: show feedback overlay
  if (selfPaced && lastAnswer) {
    const structuredAnswers = Array.isArray(lastAnswer.answered) ? lastAnswer.answered : null;
    const structuredCorrect = structuredAnswers?.filter(answer => answer.correct).length;
    const sequenceEval = isSequenceDrill && typeof lastAnswer.expected === 'string'
      ? scoreSequenceRecall(lastAnswer.answered, lastAnswer.expected, { hintUsed: lastAnswer.hintUsed === true })
      : null;
    const sequenceCreditPct = sequenceEval ? Math.round(sequenceEval.credit * 100) : null;
    return (
      <div className="max-w-lg mx-auto space-y-6">
        <div className="flex items-center justify-between text-sm text-port-text-muted">
          <span className={isTraining ? 'text-port-accent-2' : ''}>{DRILL_LABELS[currentDrill.type] || currentDrill.type}{isTraining && ' — Training'}</span>
          <span>Drill {currentDrillIndex + 1} of {drillCount}</span>
        </div>

        {/* Focus lands here on submit (a non-button, so the still-down Enter cannot activate Next) and the polite region announces the verdict. */}
        <div ref={verdictRef} role="status" aria-live="polite" tabIndex={-1} className="text-center py-8 outline-hidden">
          <div className={`${usesReadingTypography ? 'text-lg break-words whitespace-pre-wrap' : 'text-2xl font-mono'} text-port-text-muted mb-4`}>{lastAnswer.prompt}</div>
          {lastAnswer.color && <ColorSwatch color={lastAnswer.color} className="mb-4 h-24 w-48" />}
          <MusicLearnStaff staff={music?.staff} />
          {lastAnswer.correct ? (
            <div className="flex flex-col items-center gap-2">
              <CheckCircle size={48} className="text-port-success" />
              {structuredAnswers ? (
                <div className="space-y-1 text-left font-mono text-port-success">
                  {structuredAnswers.map(answer => <div key={answer.index}>{answer.value}</div>)}
                </div>
              ) : sequenceEval ? (
                <SequenceExpectedFeedback
                  expected={lastAnswer.expected}
                  missedWords={sequenceEval.missedWords}
                  className={answerClass}
                />
              ) : <div className={`${answerClass} text-port-success`}>{lastAnswer.answered}</div>}
              <div className="text-sm text-port-text-muted">
                {structuredAnswers
                  ? `${structuredCorrect} of ${structuredAnswers.length} blanks correct`
                  : sequenceEval
                    ? `Correct · ${sequenceCreditPct}% word credit (${sequenceEval.matchedWords} of ${sequenceEval.totalWords} words)`
                    : 'Correct'}
              </div>
            </div>
          ) : (
            <div className="flex flex-col items-center gap-3">
              <XCircle size={48} className="text-port-error" />
              {structuredAnswers ? (
                <div className="space-y-1 text-left font-mono text-port-error">
                  {structuredAnswers.map(answer => (
                    <div key={answer.index}>
                      <span className={answer.correct ? 'text-port-success' : 'line-through'}>{answer.value || '—'}</span>
                      {!answer.correct && <span className="text-port-success ml-2">→ {answer.expected}</span>}
                    </div>
                  ))}
                </div>
              ) : lastAnswer.answered != null ? (
                <div className={`${usesReadingTypography ? 'max-w-full text-lg break-words whitespace-pre-wrap' : 'text-2xl font-mono'} text-port-error line-through`}>{lastAnswer.answered}</div>
              ) : (
                <div className="text-sm text-port-text-muted">Skipped</div>
              )}
              {sequenceEval && (
                <div className="text-sm text-port-text-muted">
                  {lastAnswer.hintUsed
                    ? `${sequenceCreditPct}% session score credit (capped at 50% — hint used · 0% mastery & SRS review credit)`
                    : `${sequenceCreditPct}% word credit (${sequenceEval.matchedWords} of ${sequenceEval.totalWords} words)`}
                </div>
              )}
              {structuredAnswers ? (
                <div className="text-sm text-port-text-muted">{structuredCorrect} of {structuredAnswers.length} blanks correct</div>
              ) : (
                <>
                  <div className="text-sm text-port-text-muted">Expected</div>
                  {sequenceEval ? (
                    <SequenceExpectedFeedback
                      expected={lastAnswer.expected}
                      missedWords={sequenceEval.missedWords}
                      className={answerClass}
                    />
                  ) : (
                    <div className={`${answerClass} text-port-success`}>{lastAnswer.expected}</div>
                  )}
                  {isEstimation && <EstimationPrecision tolerancePct={currentDrill.config?.tolerancePct} />}
                </>
              )}
              <PowersLesson prompt={lastAnswer.prompt} />
              {/* Hint: break down the calculation */}
              {!usesReadingTypography && lastAnswer.prompt && powersBreakdownFromPrompt(lastAnswer.prompt)?.fallback !== false && (
                <div className="text-xs text-port-text-muted mt-2 bg-port-bg border border-port-border rounded px-3 py-2">
                  {formatHint(lastAnswer.prompt, lastAnswer.expected)}
                </div>
              )}
            </div>
          )}
          <AppliedNumeracyLesson method={lastAnswer.method} />
        </div>

        <button
          type="button"
          onClick={acknowledgeAnswer}
          className="w-full px-6 py-3 bg-port-accent-2 hover:bg-port-accent-2/80 text-port-on-accent-2 font-medium rounded-lg transition-colors"
        >
          Next
        </button>

        {canFinishEarly && (
          <div className="text-center">
            <button
              type="button"
              onClick={() => finishEarly?.()}
              className="port-btn port-btn-secondary min-h-11 px-4 text-sm"
            >
              Finish and save
            </button>
            {showEarlyExitAuditWarning && (
              <p className="mt-2 text-center text-xs text-port-warning">
                Exiting early leaves this retention audit due; seen prompts still count toward mastery.
              </p>
            )}
          </div>
        )}

        <div className="space-y-1">
          <div className="flex justify-between text-xs text-port-text-muted">
            <span>Question {currentQuestionIndex + 1} of {totalQuestions}</span>
            <span>{Math.round(progressPct)}%</span>
          </div>
          <ProgressBar
            percent={progressPct}
            label="Question progress"
            valueText={`Question ${currentQuestionIndex + 1} of ${totalQuestions} · ${Math.round(progressPct)}%`}
            tone="accent2"
            track="border"
          />
        </div>
      </div>
    );
  }

  // First-exposure Learn cards show a brief preview before recall testing.
  if (showNewCardPreview) {
    return (
      <div className="max-w-lg mx-auto space-y-6">
        <div className="flex items-center justify-between text-sm text-port-text-muted">
          <span className={isTraining ? 'text-port-accent-2' : ''}>{DRILL_LABELS[currentDrill.type] || currentDrill.type}{isTraining && ' — Training'}</span>
          <span>Drill {currentDrillIndex + 1} of {drillCount}</span>
        </div>

        <div ref={previewRef} tabIndex={-1} className="text-center py-8 outline-hidden">
          <div className="inline-block rounded-full bg-port-accent/15 px-3 py-1 text-xs font-medium text-port-accent mb-3">
            New card
          </div>
          {question?.promptLabel && (
            <div className="text-sm text-port-text-muted mb-2">{question.promptLabel}</div>
          )}
          <div className={`${promptClass} text-port-text`}>
            {question?.prompt}
          </div>
          {question?.color && <ColorSwatch color={question.color} className="mt-4 h-32 w-64 max-w-full" />}
          <MusicLearnStaff staff={music?.staff} />
          <div className="mt-6 rounded-lg border border-port-accent/30 bg-port-bg px-4 py-3">
            <div className="text-xs font-medium text-port-text-muted mb-1">Answer</div>
            <div className={`${answerClass} text-port-success`}>{question?.expected}</div>
          </div>
        </div>

        <button
          type="button"
          onClick={dismissPreview}
          className={`w-full min-h-11 px-6 py-3 ${isTraining ? 'bg-port-accent-2 hover:bg-port-accent-2/80 text-port-on-accent-2' : 'bg-port-accent hover:bg-port-accent/80 text-port-on-accent'} font-medium rounded-lg transition-colors`}
        >
          Test recall
        </button>

        {canFinishEarly && (
          <div className="text-center">
            <button
              type="button"
              onClick={() => finishEarly?.()}
              className="port-btn port-btn-secondary min-h-11 px-4 text-sm"
            >
              Finish and save
            </button>
          </div>
        )}

        <div className="space-y-1">
          <div className="flex justify-between text-xs text-port-text-muted">
            <span>Question {currentQuestionIndex + 1} of {totalQuestions}</span>
            <span>{Math.round(progressPct)}%</span>
          </div>
          <ProgressBar
            percent={progressPct}
            label="Question progress"
            valueText={`Question ${currentQuestionIndex + 1} of ${totalQuestions} · ${Math.round(progressPct)}%`}
            tone={isTraining ? 'accent2' : 'accent'}
            track="border"
          />
        </div>
      </div>
    );
  }

  return (
    <div className="max-w-lg mx-auto space-y-6">
      {/* Drill header */}
      <div className="flex items-center justify-between text-sm text-port-text-muted">
        <span className={isTraining ? 'text-port-accent-2' : ''}>
          {DRILL_LABELS[currentDrill.type] || currentDrill.type}
          {currentDrill.progression && (
            <span className="ml-2 text-xs text-port-accent">
              Lvl {currentDrill.progression.level + 1} · {currentDrill.progression.label}
            </span>
          )}
          {isTraining && ' — Training'}
        </span>
        <span>Drill {currentDrillIndex + 1} of {drillCount}</span>
      </div>

      {/* Timer bar (hidden when self-paced) */}
      {!selfPaced && (
        <>
          <ProgressBar
            percent={timePct}
            label="Time remaining"
            valueText={`${Math.ceil(timeLeft / 1000)} seconds remaining`}
            tone={timerTone}
            track="border"
            size="md"
            duration={100}
          />
          <div className="text-center text-sm text-port-text-muted">
            {Math.ceil(timeLeft / 1000)}s remaining
          </div>
        </>
      )}

      {/* Question */}
      <div className="text-center py-8">
        {question?.promptLabel && (
          <div className="text-sm text-port-text-muted mb-2">{question.promptLabel}</div>
        )}
        <div className={`${promptClass} text-port-text`}>
          {question?.prompt}
        </div>
        {canRevealSequenceHint && hintRevealed && (
          <div className="mt-4 rounded-lg border border-port-accent/30 bg-port-bg px-4 py-3 text-left">
            <div className="text-xs font-semibold text-port-accent mb-1">
              {SEQUENCE_HINT_TIER_LABELS[effectiveHintLevel] || SEQUENCE_HINT_TIER_LABELS[0]} · session score capped at 50% · 0% mastery &amp; SRS review credit
            </div>
            <div className="text-base font-mono break-words whitespace-pre-wrap text-port-text">
              {sequenceHintText}
            </div>
          </div>
        )}
        {question?.color && <ColorSwatch color={question.color} className="mt-4 h-32 w-64 max-w-full" />}
        <MusicLearnStaff staff={music?.staff} />
        {isEstimation && (
          <EstimationPrecision tolerancePct={currentDrill.config?.tolerancePct} className="mt-3 text-sm text-port-text-muted" />
        )}
      </div>

      {/* Input */}
      {music ? (
        <div aria-label="Choose an answer" role="group" className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {music.choices.map(choice => (
            <button key={choice} type="button" onClick={() => { notifyPracticeStart(); submitAnswer(choice); clearAnswer(); }} className="port-btn port-btn-secondary min-h-12 whitespace-normal break-words">
              {choice}
            </button>
          ))}
        </div>
      ) : (
      <form onSubmit={handleSubmit} className="space-y-3">
        {isFillBlankQuestion ? (
          <div className="space-y-3">
            <div className="text-sm text-port-text-muted">Fill every blank. Partial recall earns partial credit.</div>
            {question.answers.map((answer, index) => {
              const inputId = `post-blank-${currentDrillIndex}-${currentQuestionIndex}-${answer.index}`;
              return (
                <div key={answer.index}>
                  <label htmlFor={inputId} className="block text-xs text-port-text-muted mb-1">Blank {index + 1}</label>
                  <input
                    id={inputId}
                    ref={index === 0 ? inputRef : undefined}
                    type="text"
                    value={blankValues[answer.index] || ''}
                    onChange={e => setBlankValues(prev => ({ ...prev, [answer.index]: e.target.value }))}
                    placeholder={`Answer for blank ${index + 1}`}
                    autoFocus={index === 0}
                    className="w-full bg-port-bg border border-port-border rounded-lg px-4 py-3 text-xl font-mono text-port-text text-center placeholder-port-text-muted focus:border-port-accent focus:outline-hidden"
                  />
                </div>
              );
            })}
          </div>
        ) : (
          <input
            ref={inputRef}
            type={isTextDrill || isAppliedNumeracy ? 'text' : 'number'}
            inputMode={isTextDrill ? 'text' : isAppliedNumeracy ? 'decimal' : 'numeric'}
            value={inputValue}
            onChange={e => setInputValue(e.target.value)}
            placeholder={inputCopy.placeholder}
            aria-label={inputCopy.ariaLabel}
            autoComplete="off"
            {...(isLearnDrill ? { autoCapitalize: 'none', autoCorrect: 'off', spellCheck: false } : {})}
            autoFocus
            className="w-full bg-port-bg border border-port-border rounded-lg px-4 py-3 text-xl font-mono text-port-text text-center placeholder-port-text-muted focus:border-port-accent focus:outline-hidden"
          />
        )}
        <button
          type="submit"
          disabled={isFillBlankQuestion
            ? !Object.values(blankValues).some(value => value.trim() !== '')
            : inputValue.trim() === ''}
          className={`w-full px-6 py-3 ${isTraining ? 'bg-port-accent-2 hover:bg-port-accent-2/80 text-port-on-accent-2' : 'bg-port-accent hover:bg-port-accent/80 text-port-on-accent'} disabled:opacity-50 font-medium rounded-lg transition-colors`}
        >
          Enter
        </button>
      </form>
      )}

      {/* Skip / Hint / Finish early */}
      <div className="flex flex-wrap items-center justify-center gap-3">
        {canRevealSequenceHint && !hintRevealed && (
          <button
            type="button"
            onClick={() => { setHintRevealed(true); inputRef.current?.focus(); }}
            className="port-btn port-btn-secondary min-h-11 px-4 text-sm"
          >
            Show hint
          </button>
        )}
        <button
          type="button"
          onClick={() => { skipQuestion(); clearAnswer(); }}
          className={`text-sm text-port-text-muted hover:text-port-text transition-colors ${usesReadingTypography ? 'min-h-11 px-4' : ''}`}
        >
          {isLearnDrill ? 'Show the answer' : 'Skip'}
        </button>
        {canFinishEarly && (
          <button
            type="button"
            onClick={() => finishEarly?.()}
            className="port-btn port-btn-secondary min-h-11 px-4 text-sm"
          >
            Finish and save
          </button>
        )}
      </div>
      {showEarlyExitAuditWarning && (
        <p className="text-center text-xs text-port-warning">
          Exiting early leaves this retention audit due; seen prompts still count toward mastery.
        </p>
      )}
      {spotCheckDue ? (
        <p className="text-center text-xs text-port-text-muted">
          {isSequenceDrill
            ? 'Recall check due — hints are hidden so your first attempt counts cleanly.'
            : 'Recall check due — complete every prompt so this retention audit settles cleanly.'}
        </p>
      ) : isSequenceDrill && question?.expected && (
        effectiveHintLevel >= 3 ? (
          <p className="text-center text-xs text-port-text-muted">
            Mastered chunk — hints are off for unaided recall.
          </p>
        ) : canRevealSequenceHint && !hintRevealed ? (
          <p className="text-center text-xs text-port-text-muted">
            Hints cap session score at 50% and earn 0% mastery or SRS review credit.
          </p>
        ) : null
      )}

      {/* Progress bar */}
      <div className="space-y-1">
        <div className="flex justify-between text-xs text-port-text-muted">
          <span>Question {currentQuestionIndex + 1} of {totalQuestions}</span>
          <span>{Math.round(progressPct)}%</span>
        </div>
        <ProgressBar
          percent={progressPct}
          label="Question progress"
          valueText={`Question ${currentQuestionIndex + 1} of ${totalQuestions} · ${Math.round(progressPct)}%`}
          tone={isTraining ? 'accent2' : 'accent'}
          track="border"
        />
      </div>
    </div>
  );
}

function formatHint(prompt, expected) {
  // Break down the calculation for learning
  const match = prompt.match(/^(-?\d+)\s*([+\-x^])\s*(-?\d+)$/);
  if (!match) return `${prompt} = ${expected}`;
  const [, a, op, b] = match;
  if (op === 'x') return `${a} × ${b} = ${expected}`;
  return `${prompt} = ${expected}`;
}
