import { useEffect, useRef, useState } from 'react';
import { AlertCircle, Check, Loader } from '../../icons';
import { getPostRecommendations } from '../../../services/apiMeatspace.js';
import BenchmarkDueCard from './BenchmarkDueCard';
import PostSessionSummary from './PostSessionSummary';
import PostCompletionActions from './PostCompletionActions';
import WeakDrillPracticeCard, { findLowestScoringWeakDrill } from './WeakDrillPracticeCard';
import useCompletionSave from './useCompletionSave';
import { hasRecordedEvidence } from './usePostSession';
import useMounted from '../../../hooks/useMounted';

// Completed sessions that captured at least one recorded answer (including
// legitimate deliberate non-presses on signal-detection drills) save in the
// background on mount so leaving the results screen never drops recorded
// practice. Zero-evidence runs (both on-time expiries and lapsed runs) and
// lapsed timed benchmarks preserve manual opt-in so unattended timeouts never
// silently persist an empty run or inflate funnel starts/completions.
// `autoNavigate` (one-tap `?start=one` runs) redirects as soon as an automatic
// save succeeds; standard sessions stay on the results screen so the user can
// review scores or continue today's routine.
export default function PostSessionResults({
  session,
  conditions = {},
  autoNavigate = false,
  returnPath = null,
  onSaved,
  onPracticeDrill,
}) {
  const {
    drillResults, sessionScore, state, saveSession, isTraining, sessionPlan,
    benchmark, savedSession, lapsed, runGeneration, isCurrentRun,
  } = session;

  const [saving, setSaving] = useState(false);
  const [hasSaved, setHasSaved] = useState(false);
  const [manualSaveError, setManualSaveError] = useState('');
  const [practicingWeakDrill, setPracticingWeakDrill] = useState(false);
  const [benchmarkDue, setBenchmarkDue] = useState(false);
  const mountedRef = useMounted();
  const autoStartedRef = useRef(false);
  const manualActionRef = useRef(false);
  const autoNavigateRef = useRef(autoNavigate);
  autoNavigateRef.current = autoNavigate;
  const onSavedRef = useRef(onSaved);
  onSavedRef.current = onSaved;

  const isStaleRun = (generation) => (
    !mountedRef.current
    || (typeof isCurrentRun === 'function' && generation !== undefined && !isCurrentRun(generation))
  );

  async function saveOnce() {
    const saveGeneration = runGeneration;
    if (mountedRef.current) setSaving(true);
    try {
      const result = await saveSession(conditions);
      if (isStaleRun(saveGeneration)) return null;
      if (!result) {
        throw new Error(
          isTraining
            ? 'Could not save training session. Try again below.'
            : 'Could not save session. Try again below.',
        );
      }
      setHasSaved(true);
      if (autoNavigateRef.current && !manualActionRef.current) {
        await onSavedRef.current?.(result, { continueDaily: false });
      }
      return result;
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  }

  const hasEvidence = hasRecordedEvidence(drillResults);
  const canAutoSave = state === 'complete' && hasEvidence && !(lapsed && benchmark);
  const { ensureSaved, saveError: autoSaveError } = useCompletionSave(canAutoSave, () => {
    autoStartedRef.current = true;
    return [saveOnce];
  });

  const shownSaveError = autoSaveError || manualSaveError;
  const isSaved = (hasSaved || state === 'saved') && !shownSaveError;
  const isSavingInFlight = saving || state === 'saving';

  async function saveManual() {
    setManualSaveError('');
    try {
      return await saveOnce();
    } catch (error) {
      if (mountedRef.current) {
        setManualSaveError(error?.message || 'Could not save session. Try again below.');
      }
      throw error;
    }
  }

  async function handleAction(continueDaily) {
    const actionGeneration = runGeneration;
    manualActionRef.current = true;
    let result;
    if (autoStartedRef.current) {
      const [saved] = await ensureSaved();
      result = saved;
    } else if (state === 'saved' && savedSession) {
      result = savedSession;
    } else {
      result = await saveManual();
    }
    if (!result || isStaleRun(actionGeneration)) return;
    await onSaved(result, { continueDaily });
  }

  const isFinishedState = state === 'complete' || state === 'saving' || state === 'saved';
  const showActions = isFinishedState && !(autoNavigate && isSavingInFlight);
  const shouldCheckBenchmarkDue = showActions && isSaved && !isSavingInFlight && !benchmark && !isTraining;
  const weakDrill = !isTraining ? findLowestScoringWeakDrill(drillResults) : null;

  useEffect(() => {
    let cancelled = false;
    setBenchmarkDue(false);
    if (!shouldCheckBenchmarkDue) {
      return () => { cancelled = true; };
    }
    getPostRecommendations(1, { silent: true })
      .then(recs => {
        if (!cancelled) setBenchmarkDue(recs?.benchmark?.due === true);
      })
      .catch(() => {
        if (!cancelled) setBenchmarkDue(false);
      });
    return () => { cancelled = true; };
  }, [shouldCheckBenchmarkDue, runGeneration]);
  const requiresManualOptIn = Boolean(!hasEvidence || (lapsed && benchmark));
  const needsManualSave = Boolean(shownSaveError || (requiresManualOptIn && !isSaved));
  const saveLabel = needsManualSave
    ? (isTraining ? 'Log Training' : 'Save Session')
    : 'Done';

  async function handlePracticeWeakDrill() {
    if (!weakDrill || !onPracticeDrill || practicingWeakDrill) return;
    const actionGeneration = runGeneration;
    manualActionRef.current = true;
    setPracticingWeakDrill(true);
    try {
      let result;
      if (autoStartedRef.current) {
        const [saved] = await ensureSaved();
        result = saved;
      } else if (state === 'saved' && savedSession) {
        result = savedSession;
      } else {
        result = await saveManual();
      }
      if (!result || isStaleRun(actionGeneration)) return;
      await onPracticeDrill(weakDrill);
    } catch {
      // Save error is already surfaced in the alert banner by saveManual/useCompletionSave.
    } finally {
      if (mountedRef.current) setPracticingWeakDrill(false);
    }
  }

  return (
    <div className="max-w-4xl mx-auto space-y-6">
      <PostSessionSummary
        drillResults={drillResults}
        sessionScore={sessionScore}
        isTraining={isTraining}
        plan={sessionPlan}
        actualDurationMs={savedSession?.actualDurationMs}
        initialExpandedDrill={drillResults?.findIndex(result => result.type === 'digit-span') ?? -1}
      />

      {benchmark && (
        <p className="text-center text-xs text-port-text-muted">
          Fixed benchmark · form {benchmark.formId.toUpperCase()} · protocol v{benchmark.protocolVersion}
        </p>
      )}

      {shownSaveError && (
        <div
          role="alert"
          className="flex items-center gap-2 rounded-lg border border-port-error/40 bg-port-error/10 px-4 py-3 text-sm text-port-error"
        >
          <AlertCircle size={16} className="shrink-0" />
          <span>{shownSaveError}</span>
        </div>
      )}

      {lapsed ? (
        <p className="text-center text-xs text-port-text-muted">
          {benchmark
            ? 'Benchmark paused past the time limit — not auto-saved.'
            : hasEvidence
              ? 'Session paused past the time limit — recorded progress is saved as lapsed.'
              : 'Session paused past the time limit with no recorded answers — not auto-saved.'}
        </p>
      ) : !hasEvidence && isFinishedState ? (
        <p className="text-center text-xs text-port-text-muted">
          No recorded answers — not auto-saved.
        </p>
      ) : null}

      {!autoNavigate && !shownSaveError && (!requiresManualOptIn || isSavingInFlight || isSaved) && isFinishedState && (
        <div
          role="status"
          aria-live="polite"
          className="flex items-center justify-center gap-2 text-xs text-port-text-muted"
        >
          {isSavingInFlight ? (
            <>
              <Loader size={14} className="animate-spin" />
              <span>Saving results...</span>
            </>
          ) : isSaved ? (
            <>
              <Check size={14} className="text-port-success" />
              <span>Saved to history</span>
            </>
          ) : null}
        </div>
      )}

      {autoNavigate && isSavingInFlight && (
        <div role="status" aria-live="polite" className="text-center text-port-text-muted py-3">
          Saving...
        </div>
      )}

      {showActions && (
        <WeakDrillPracticeCard
          weakDrill={weakDrill}
          onPractice={onPracticeDrill ? handlePracticeWeakDrill : null}
          starting={practicingWeakDrill}
        />
      )}

      {shouldCheckBenchmarkDue && benchmarkDue && (
        <BenchmarkDueCard returnTo={returnPath} />
      )}

      {/* Every completed assessment offers the same explicit daily-routine fork. */}
      {showActions && (
        <PostCompletionActions
          saveLabel={saveLabel}
          saved={isSaved}
          onSave={() => handleAction(false)}
          onContinue={() => handleAction(true)}
        />
      )}
    </div>
  );
}
