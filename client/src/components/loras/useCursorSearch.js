import { useState, useCallback, useRef } from 'react';

// Shared cursor-paginated search state machine for LoRA discovery panels.
// `items === null` is the explicit sentinel meaning "no live search/fetch yet"
// (distinct from `[]`, which is a real empty result). `requestIdRef` discards
// stale in-flight responses when a newer request starts or `reset()` is called.
export default function useCursorSearch({ getKey, defaultError = 'Search failed', onError } = {}) {
  const [items, setItems] = useState(null);
  const [cursor, setCursor] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const requestIdRef = useRef(0);

  // Keep caller callbacks/options in refs so `fetchPage` and `reset` maintain
  // stable identities across renders (safe to use in effect dependency lists).
  const getKeyRef = useRef(getKey);
  getKeyRef.current = getKey;
  const defaultErrorRef = useRef(defaultError);
  defaultErrorRef.current = defaultError;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  const reset = useCallback(() => {
    requestIdRef.current += 1;
    setItems(null);
    setCursor(null);
    setError(null);
    setLoading(false);
  }, []);

  const fetchPage = useCallback(async (fetcher, { append = false, onSuccess } = {}) => {
    const requestId = requestIdRef.current + 1;
    requestIdRef.current = requestId;
    setLoading(true);
    setError(null);
    try {
      const res = await fetcher();
      if (requestIdRef.current !== requestId) return null;
      const results = res?.items || [];
      setCursor(res?.nextCursor || null);
      setItems((prev) => {
        if (!append || prev === null) return results;
        const keyOf = getKeyRef.current;
        if (!keyOf) return [...prev, ...results];
        const seen = new Set(prev.map(keyOf));
        return [...prev, ...results.filter((item) => !seen.has(keyOf(item)))];
      });
      onSuccess?.(res);
      return res;
    } catch (err) {
      if (requestIdRef.current !== requestId) return null;
      const message = err?.message || defaultErrorRef.current;
      setError(message);
      onErrorRef.current?.(message, err);
      return null;
    } finally {
      if (requestIdRef.current === requestId) setLoading(false);
    }
  }, []);

  return { items, cursor, loading, error, fetchPage, reset };
}
