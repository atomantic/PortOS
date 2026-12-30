import { useCallback, useEffect, useRef, useState } from 'react';
import useLatestRequest from '../../hooks/useLatestRequest.js';

const IDLE_STATE = {
  status: 'idle',
  identity: null,
  attempt: 0,
  data: null,
  error: '',
};

/**
 * Shared latest-request-wins preflight state machine for FableLoom launch modals.
 *
 * Exposes explicit states (`idle`, `checking`, `ready`, `failed`), the latest
 * preflight payload for the current `identity`, any inline failure message, and
 * a `retry` callback that supersedes any in-flight request.
 */
export default function useLoomPreflight({ enabled, identity, run, onError }) {
  const begin = useLatestRequest();
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState(IDLE_STATE);
  const enabledRef = useRef(enabled);
  const runRef = useRef(run);
  const onErrorRef = useRef(onError);
  enabledRef.current = enabled;
  runRef.current = run;
  onErrorRef.current = onError;

  const execute = useCallback((currentIdentity, currentAttempt) => {
    const isCurrent = begin();
    setState({
      status: 'checking',
      identity: currentIdentity,
      attempt: currentAttempt,
      data: null,
      error: '',
    });

    let pending;
    try {
      pending = Promise.resolve(runRef.current());
    } catch (err) {
      pending = Promise.reject(err);
    }

    pending.then(
      (result) => {
        if (!isCurrent()) return;
        setState({
          status: 'ready',
          identity: currentIdentity,
          attempt: currentAttempt,
          data: result,
          error: '',
        });
      },
      (err) => {
        if (!isCurrent()) return;
        const message = err?.message || 'Preflight check failed.';
        setState({
          status: 'failed',
          identity: currentIdentity,
          attempt: currentAttempt,
          data: null,
          error: message,
        });
        onErrorRef.current?.(err);
      },
    );
  }, [begin]);

  useEffect(() => {
    if (!enabled) {
      begin();
      setState((previous) => (previous === IDLE_STATE ? previous : IDLE_STATE));
      return undefined;
    }

    execute(identity, attempt);
    return () => {
      begin();
    };
  }, [enabled, identity, attempt, begin, execute]);

  const retry = useCallback(() => {
    if (!enabledRef.current) return;
    setAttempt((previous) => previous + 1);
  }, []);

  if (!enabled) {
    return { status: 'idle', preflight: null, error: '', retry };
  }

  if (state.identity !== identity || state.attempt !== attempt) {
    return { status: 'checking', preflight: null, error: '', retry };
  }

  return {
    status: state.status,
    preflight: state.data,
    error: state.error,
    retry,
  };
}
