import { useCallback, useEffect, useRef, useState } from 'react';
import { startRetryableSaves } from './completionSave';

/**
 * Starts the completion save once, the moment a round reaches its done screen,
 * so abandoning the screen cannot lose a finished round. `createActions` runs
 * at that moment and returns the save thunks. The ref guard keeps StrictMode's
 * doubled effects from submitting twice. `ensureSaved` is what the completion
 * buttons await: it reuses a successful save and retries a failed one.
 */
export default function useCompletionSave(done, createActions) {
  const [saveError, setSaveError] = useState('');
  const ensureRef = useRef(null);
  const createRef = useRef(createActions);
  createRef.current = createActions;

  useEffect(() => {
    if (!done || ensureRef.current) return;
    ensureRef.current = startRetryableSaves(
      createRef.current(),
      error => setSaveError(error?.message || 'Could not save this round'),
    );
  }, [done]);

  const ensureSaved = useCallback(async () => {
    setSaveError('');
    return ensureRef.current ? ensureRef.current() : [];
  }, []);

  return { ensureSaved, saveError };
}
