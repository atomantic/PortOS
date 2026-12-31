import { useState, useRef, useCallback } from 'react';
import { scoreSchulteClick } from '../cognitiveScoring';
import DrillShell from './DrillShell';
import useCognitiveDrillLifecycle from './useCognitiveDrillLifecycle';

export default function SchulteTableRunner({ drill, drillIndex, drillCount, onComplete, onFinishEarly = null, onPracticeStart = null, hasCompletedDrills = false, benchmark = null, isTraining }) {
  const cells = drill.cells || [];
  const size = drill.config?.size || 5;
  const total = cells.length;

  const [target, setTarget] = useState(1);
  const [flash, setFlash] = useState(null); // value of a just-missed (wrong) click
  const questionsRef = useRef([]);
  const stepStartRef = useRef(Date.now());
  const flashTimeoutRef = useRef(null);
  // Mirrors `target` synchronously so a double-tap/double-click that fires two
  // handleClick calls before React commits the setTarget update can't both read
  // the same stale `target` and both advance — the second call sees the bumped
  // ref and is treated as a miss instead of a duplicate correct answer.
  const targetRef = useRef(target);
  const found = Math.min(target - 1, total);

  const { finishedRef, finishRef, finishEarly, canFinishEarly, notifyPracticeStart, scheduleTimer, clearTimer } = useCognitiveDrillLifecycle({
    type: 'schulte-table',
    drill,
    onComplete,
    onFinishEarly,
    onPracticeStart,
    hasCompletedDrills,
    benchmark,
    hasProgress: found > 0,
    hasEarlyEvidence: () => targetRef.current > 1,
    getQuestions: () => questionsRef.current,
  });

  const handleClick = useCallback((value) => {
    if (finishedRef.current) return;
    notifyPracticeStart();
    const current = targetRef.current;
    const question = scoreSchulteClick({
      target: current,
      value,
      responseMs: Date.now() - stepStartRef.current,
    });
    questionsRef.current.push(question);
    if (!question.correct) {
      setFlash(value);
      clearTimer(flashTimeoutRef.current);
      flashTimeoutRef.current = scheduleTimer(() => setFlash(null), 200);
      return;
    }
    // Advance the ref immediately (synchronously) so a second handleClick call
    // racing in before this render commits sees the bumped value, not `current`.
    targetRef.current = current + 1;
    stepStartRef.current = Date.now();
    if (current >= total) finishRef.current();
    else setTarget(current + 1);
  }, [clearTimer, finishRef, finishedRef, notifyPracticeStart, scheduleTimer, total]);

  const progressPct = total > 0 ? (found / total) * 100 : 0;

  return (
    <DrillShell
      type="schulte-table"
      isTraining={isTraining}
      drillIndex={drillIndex}
      drillCount={drillCount}
      onFinishEarly={canFinishEarly ? finishEarly : null}
      progressPct={progressPct}
      progressText={`${found} / ${total} found`}
      progressLabel="Schulte table numbers found"
      progressValueText={`${found} of ${total} found`}
    >

      <p className="text-center text-sm text-gray-400">
        Tap the numbers in order — <span className="text-rose-400 font-semibold">1, 2, 3...</span> — as fast as you can.
      </p>

      <div className="flex items-center justify-center gap-2 text-sm text-gray-400">
        <span>Find:</span>
        <span className="text-2xl font-mono font-bold text-white">{Math.min(target, total)}</span>
      </div>

      <div
        className="grid gap-1.5 mx-auto w-full"
        style={{ gridTemplateColumns: `repeat(${size}, minmax(0, 1fr))`, maxWidth: `${size * 3.5}rem` }}
      >
        {cells.map((value, i) => {
          const isDone = value < target;
          const isFlashing = flash === value;
          return (
            <button
              key={i}
              type="button"
              onClick={() => handleClick(value)}
              disabled={isDone}
              className={`aspect-square flex items-center justify-center rounded-md font-mono font-semibold text-sm border transition-colors ${
                isDone
                  ? 'bg-port-success/10 border-port-success/30 text-port-success/50'
                  : isFlashing
                  ? 'bg-port-error/30 border-port-error/60 text-white'
                  : 'bg-port-card border-port-border text-white hover:bg-port-bg'
              }`}
            >
              {value}
            </button>
          );
        })}
      </div>

    </DrillShell>
  );
}
