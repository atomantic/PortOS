import { useEffect, useRef, useState } from 'react';
import { AlertCircle, Check, Loader } from '../../icons';
import PostSessionSummary from './PostSessionSummary';
import PostCompletionActions from './PostCompletionActions';
import useCompletionSave from './useCompletionSave';

// Non-lapsed completed sessions save in the background on mount so leaving the
// results screen never drops finished practice. `autoNavigate` (one-tap `?start=one`
// runs) redirects as soon as that save succeeds; standard sessions stay on the
// results screen so the user can review scores or continue today's routine.
export default function PostSessionResults({
  session,
  conditions = {},
  autoNavigate = false,
  onSaved,
}) {
  const {
    drillResults, sessionScore, state, saveSession, isTraining, sessionPlan,
    benchmark, savedSession, lapsed, runGeneration, isCurrentRun,
  } = session;

  const [saving, setSaving] = useState(false);
  const [hasSaved, setHasSaved] = useState(false);
  const [manualSaveError, setManualSaveError] = useState('');
  const mountedRef = useRef(true);
  const autoStartedRef = useRef(false);
  const manualActionRef = useRef(false);
  const autoNavigateRef = useRef(autoNavigate);
  autoNavigateRef.current = autoNavigate;
  const onSavedRef = useRef(onSaved);
  onSavedRef.current = onSaved;

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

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

  const canAutoSave = state === 'complete' && !lapsed;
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
  const needsManualSave = Boolean(lapsed || shownSaveError);
  const saveLabel = needsManualSave
    ? (isTraining ? 'Log Training' : 'Save Session')
    : 'Done';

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

      {!autoNavigate && !shownSaveError && !lapsed && isFinishedState && (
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
