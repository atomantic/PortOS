import { useCallback, useEffect, useRef, useState } from 'react';
import useMounted from '../../hooks/useMounted';

/**
 * Shared async loader for API Explorer views with request-ID stale-response
 * guards and retry state.
 *
 * - Default (`retainInFlight: false`): cancels in-flight requests on effect
 *   cleanup and resets state when `enabled` transitions from false to true.
 * - `retainInFlight: true`: keeps an in-flight request alive while `enabled`
 *   temporarily turns false (e.g., switching tabs away and back), guarding
 *   state updates with `useMounted()` and `requestIdRef`.
 */
export default function useCatalogFetch(
  fetcher,
  { enabled = true, retainInFlight = false, fallbackError = 'Could not load data.' } = {},
) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [retrying, setRetrying] = useState(false);
  const [retryCount, setRetryCount] = useState(0);

  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;
  const fallbackErrorRef = useRef(fallbackError);
  fallbackErrorRef.current = fallbackError;
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;

  const mountedRef = useMounted();
  const requestIdRef = useRef(0);
  const requestedRef = useRef(false);
  const lastEnabledRef = useRef(enabled);

  useEffect(() => {
    if (retainInFlight) {
      if (!enabled) {
        setError('');
        setRetrying(false);
        return undefined;
      }
      if (requestedRef.current) return undefined;
      const requestId = ++requestIdRef.current;
      requestedRef.current = true;
      fetcherRef.current()
        .then((value) => {
          if (!mountedRef.current || requestId !== requestIdRef.current) return;
          setData(value);
          setError('');
          setRetrying(false);
        })
        .catch((err) => {
          if (requestId === requestIdRef.current) requestedRef.current = false;
          if (!mountedRef.current || requestId !== requestIdRef.current) return;
          if (enabledRef.current) {
            setError(err?.message || fallbackErrorRef.current);
          }
          setRetrying(false);
        });
      return undefined;
    }

    const enabledChanged = lastEnabledRef.current !== enabled;
    lastEnabledRef.current = enabled;
    if (!enabled) {
      setRetrying(false);
      return undefined;
    }
    let cancelled = false;
    const requestId = ++requestIdRef.current;
    if (enabledChanged) {
      setData(null);
      setError('');
      setRetrying(false);
    }
    fetcherRef.current()
      .then((value) => {
        if (cancelled || requestId !== requestIdRef.current) return;
        setData(value);
        setError('');
        setRetrying(false);
      })
      .catch((err) => {
        if (cancelled || requestId !== requestIdRef.current) return;
        setError(err?.message || fallbackErrorRef.current);
        setRetrying(false);
      });
    return () => { cancelled = true; };
  }, [enabled, mountedRef, retainInFlight, retryCount]);

  const retry = useCallback(() => {
    if (retrying) return;
    if (retainInFlight) requestedRef.current = false;
    setRetrying(true);
    setRetryCount((count) => count + 1);
  }, [retainInFlight, retrying]);

  return { data, error, retrying, retry };
}
