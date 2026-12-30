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

  useEffect(() => {
    if (!enabled) {
      begin();
      setState((previous) => (previous === IDLE_STATE ? previous : IDLE_STATE));
      return undefined;
    }

    let active = true;
    const isCurrent = begin();
    setState({
      status: 'checking',
      identity,
      attempt,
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
        if (!active || !isCurrent()) return;
        setState({
          status: 'ready',
          identity,
          attempt,
          data: result,
          error: '',
        });
      },
      (err) => {
        if (!active || !isCurrent()) return;
        const message = err?.message || 'Preflight check failed.';
        setState({
          status: 'failed',
          identity,
          attempt,
          data: null,
          error: message,
        });
        onErrorRef.current?.(err);
      },
    );

    return () => {
      active = false;
      begin();
    };
  }, [enabled, identity, attempt, begin]);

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
