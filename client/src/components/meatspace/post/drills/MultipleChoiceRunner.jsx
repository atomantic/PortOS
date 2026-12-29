import ProgressBar from '../../../ui/ProgressBar.jsx';
import { useState, useEffect, useRef, useCallback } from 'react';
import { Check, X } from '../../../icons';
import useSwapFocus from '../../../../hooks/useSwapFocus.js';
import { shouldIgnoreGlobalKey } from '../../../../lib/a11yKeyboard.js';
import { buildCognitiveResult, scoreMentalRotationTrial, scoreStroopTrial } from '../cognitiveScoring';
import DrillHeader from './DrillHeader';

const EMPTY = [];

// Renders a `[x, y]` cell list (mental-rotation shapes) as a small filled-cell
// grid within a `size x size` box — no images/canvas, just CSS grid squares.
function ShapeGrid({ cells, size = 4, cellPx = 14 }) {
  const filled = new Set((cells || EMPTY).map(([x, y]) => `${x},${y}`));
  return (
    <div
      className="grid gap-0.5"
      style={{ gridTemplateColumns: `repeat(${size}, ${cellPx}px)`, gridTemplateRows: `repeat(${size}, ${cellPx}px)` }}
    >
      {Array.from({ length: size * size }, (_, i) => {
        const x = i % size;
        const y = Math.floor(i / size);
        return (
          <div key={i} className={`rounded-sm ${filled.has(`${x},${y}`) ? 'bg-rose-400' : 'bg-port-border/30'}`} />
        );
      })}
    </div>
  );
}

export default function MultipleChoiceRunner({ type, drill, drillIndex, drillCount, onComplete, onFinishEarly = null, hasCompletedDrills = false, benchmark = null, isTraining }) {
  const isStroop = type === 'stroop';
  const trials = drill.trials || EMPTY;
  const stroopOptions = drill.options || EMPTY;
  const gridSize = drill.config?.gridSize || 4;

  const [trialIdx, setTrialIdx] = useState(0);
  const [feedback, setFeedback] = useState(null); // { correct, expected, isLast } training reveal
  const swapRef = useSwapFocus(Boolean(feedback));
  const answersRef = useRef([]);
  const trialStartRef = useRef(Date.now());
  const startedAtRef = useRef(Date.now());
  const advancingRef = useRef(false);
  const finishedRef = useRef(false);

  const finish = useCallback(() => {
    if (finishedRef.current) return;
    finishedRef.current = true;
    const questions = answersRef.current.filter(Boolean);
    onComplete(buildCognitiveResult({ type, drill, questions, totalMs: Date.now() - startedAtRef.current }));
  }, [type, drill, onComplete]);

  const finishEarly = useCallback(() => {
    if (finishedRef.current || !onFinishEarly || benchmark) return;
    const hasTrials = answersRef.current.some(Boolean);
    if (!hasTrials && !hasCompletedDrills) return;
    finishedRef.current = true;
    advancingRef.current = true;
    if (!hasTrials) {
      onFinishEarly();
      return;
    }
    const questions = trials.map((t, i) => (
      answersRef.current[i]
      || (isStroop
        ? scoreStroopTrial({ trial: t, index: i, colorName: null, responseMs: 0 })
        : scoreMentalRotationTrial({ trial: t, index: i, optionIndex: null, responseMs: 0 }))
    ));
    onFinishEarly(buildCognitiveResult({ type, drill, questions, totalMs: Date.now() - startedAtRef.current }));
  }, [benchmark, drill, hasCompletedDrills, isStroop, onFinishEarly, trials, type]);

  const finishRef = useRef(finish);
  finishRef.current = finish;

  useEffect(() => { trialStartRef.current = Date.now(); advancingRef.current = false; }, [trialIdx]);

  const answer = useCallback((choice) => {
    if (advancingRef.current || feedback) return;
    const trial = trials[trialIdx];
    if (!trial) return;
    const responseMs = Date.now() - trialStartRef.current;
    const question = isStroop
      ? scoreStroopTrial({ trial, index: trialIdx, colorName: choice, responseMs })
      : scoreMentalRotationTrial({ trial, index: trialIdx, optionIndex: choice, responseMs });
    answersRef.current[trialIdx] = question;
    const isLast = trialIdx + 1 >= trials.length;
    advancingRef.current = true;
    if (isTraining) {
      setFeedback({
        correct: question.correct,
        expected: isStroop ? trial.inkColor : trial.correctIndex,
        isLast,
      });
    } else if (isLast) {
      finishRef.current();
    } else {
      setTrialIdx(i => i + 1);
    }
  }, [feedback, isStroop, trials, trialIdx, isTraining]);

  const acknowledge = useCallback(() => {
    if (!feedback) return;
    const isLast = feedback.isLast;
    setFeedback(null);
    if (isLast) finishRef.current(); else setTrialIdx(i => i + 1);
  }, [feedback]);

  // Number keys 1..N pick the matching option.
  useEffect(() => {
    const onKey = (e) => {
      if (shouldIgnoreGlobalKey(e)) return;
      if (feedback) { if (e.key === 'Enter') { e.preventDefault(); acknowledge(); } return; }
      const currentTrial = trials[trialIdx];
      if (!currentTrial) return;
      const optionList = isStroop ? stroopOptions : (currentTrial.options || EMPTY);
      const idx = parseInt(e.key, 10) - 1;
      if (Number.isInteger(idx) && idx >= 0 && idx < optionList.length) {
        e.preventDefault();
        answer(isStroop ? optionList[idx].name : idx);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [feedback, isStroop, stroopOptions, trials, trialIdx, answer, acknowledge]);

  const trial = trials[trialIdx];
  const progressPct = trials.length > 0 ? (trialIdx / trials.length) * 100 : 0;
  const canFinishEarly = Boolean(onFinishEarly) && !benchmark && ((trialIdx + (feedback ? 1 : 0)) > 0 || hasCompletedDrills);

  return (
    <div className="max-w-lg mx-auto space-y-6">
      <DrillHeader
        type={type}
        isTraining={isTraining}
        drillIndex={drillIndex}
        drillCount={drillCount}
        onFinishEarly={canFinishEarly ? finishEarly : null}
      />

      <p className="text-center text-sm text-gray-400">
        {isStroop ? (
          <>Tap the <span className="text-white font-medium">ink color</span> of the word — not what it spells.</>
        ) : (
          <>Which shape below is the <span className="text-white font-medium">SAME</span> shape, just rotated — not mirrored?</>
        )}
      </p>

      {trial ? (
        <>
          {isStroop ? (
            <div className="text-center py-12 min-h-[8rem] flex items-center justify-center">
              <div className="text-6xl font-bold uppercase tracking-wide" style={{ color: trial.inkHex }}>
                {trial.word}
              </div>
            </div>
          ) : (
            <div className="flex justify-center py-4">
              <ShapeGrid cells={trial.target} size={gridSize} />
            </div>
          )}

          {feedback ? (
            <div className="space-y-4">
              <div ref={swapRef} role="status" className={`flex items-center justify-center gap-2 ${feedback.correct ? 'text-port-success' : 'text-port-error'}`}>
                {feedback.correct ? <Check size={24} /> : <X size={24} />}
                <span className="text-sm">
                  {feedback.correct
                    ? 'Correct'
                    : isStroop
                      ? `Ink was ${feedback.expected}`
                      : `Option ${feedback.expected + 1} was the match`}
                </span>
              </div>
              <button
                type="button"
                onClick={acknowledge}
                className="w-full px-6 py-3 bg-port-accent-2 hover:bg-port-accent-2/80 text-port-on-accent-2 font-medium rounded-lg transition-colors"
              >
                Next
              </button>
            </div>
          ) : (
            <div ref={swapRef} role="group" aria-label="Answers" className="grid grid-cols-2 gap-3">
              {isStroop ? (
                stroopOptions.map((opt, i) => (
                  <button
                    type="button"
                    key={opt.name}
                    onClick={() => answer(opt.name)}
                    className="flex items-center justify-center gap-2 px-4 py-4 bg-port-card hover:bg-port-bg border border-port-border rounded-lg text-white font-medium capitalize transition-colors"
                  >
                    <span className="w-4 h-4 rounded-full" style={{ backgroundColor: opt.hex }} aria-hidden="true" />
                    {opt.name}
                    <span className="text-xs text-gray-600">{i + 1}</span>
                  </button>
                ))
              ) : (
                (trial.options || EMPTY).map((cells, i) => (
                  <button
                    type="button"
                    key={i}
                    onClick={() => answer(i)}
                    className="flex flex-col items-center gap-1 px-4 py-4 bg-port-card hover:bg-port-bg border border-port-border rounded-lg transition-colors"
                  >
                    <ShapeGrid cells={cells} size={gridSize} />
                    <span className="text-xs text-gray-600">{i + 1}</span>
                  </button>
                ))
              )}
            </div>
          )}
        </>
      ) : (
        <div className="text-gray-500 text-center py-8">Done</div>
      )}

      <div className="space-y-1">
        <div className="flex justify-between text-xs text-gray-500">
          <span>Trial {Math.min(trialIdx + 1, trials.length)} of {trials.length}</span>
          <span>{Math.round(progressPct)}%</span>
        </div>
        <ProgressBar
          percent={progressPct}
          label={isStroop ? 'Stroop trial progress' : 'Mental rotation trial progress'}
          valueText={`Trial ${Math.min(trialIdx + 1, trials.length)} of ${trials.length}`}
          tone="accent2"
          track="border"
        />
      </div>
    </div>
  );
}
