/**
 * `useListResource(fetcher, { enabled })` → `{ items, state: 'loading'|'ready'|'error', error, retry,
 * setItems, hydrate }` — one list read whose failure stays distinct from an empty result.
 *
 * A superseded response is dropped. `fetcher` must be referentially stable. Use when: Any picker or
 * list section fed by one list fetch (LoRA library, track library, model catalog) — render
 * `<ListLoadError onRetry={retry}>` on `'error'` and the empty copy only on `'ready'`, never
 * `.catch(() => [])`.
 */

import { useCallback, useEffect, useRef, useState } from 'react';

const LOADING = Object.freeze({ items: [], state: 'loading', error: null });

/**
 * A list read that never collapses "failed" into "empty".
 *
 * Returns `{ items, state, error, retry, setItems, hydrate }` where `state` is
 * `'loading' | 'ready' | 'error'`. `items` defaults to `[]` while loading and after a
 * failure so consumers that only read the array keep working, but a picker
 * gates its "you have none" copy on `state === 'ready'` and renders
 * `<ListLoadError onRetry={retry}>` on `'error'` — the client side of the
 * root AGENTS.md sentinel rule (absent vs failed vs legitimately empty).
 *
 * `fetcher` must be referentially stable (a module-level function or a
 * `useCallback`); it re-runs when its identity changes and on `retry()`, and
 * a response from a superseded run is dropped. `enabled: false` holds the
 * resource at `'loading'` without a request. `setItems` applies a local
 * mutation (or optimistic rollback) without a refetch and schedules a reread
 * when landing during a `retainOnRetry` reload. `hydrate` applies an
 * authoritative list fetched elsewhere, marking `'ready'` and dropping any
 * in-flight load without rereading. `retainOnRetry` keeps the previous items
 * when reloading the same fetcher.
 */
export default function useListResource(fetcher, { enabled = true, retainOnRetry = false } = {}) {
  const [resource, setResource] = useState(LOADING);
  const [attempt, setAttempt] = useState(0);
  // Each run owns a generation: a retry issued while a request is in flight,
  // or a changed fetcher, supersedes it and its late answer is ignored.
  const generation = useRef(0);
  const previousFetcher = useRef(null);
  const resourceRef = useRef(resource);
  resourceRef.current = resource;

  useEffect(() => {
    if (!enabled) return undefined;
    generation.current += 1;
    const current = generation.current;
    const retain = retainOnRetry && previousFetcher.current === fetcher;
    previousFetcher.current = fetcher;
    setResource((prev) => retain ? { ...prev, state: 'loading', error: null } : LOADING);
    Promise.resolve()
      .then(() => fetcher())
      .then((list) => {
        if (generation.current !== current) return;
        setResource({ items: Array.isArray(list) ? list : [], state: 'ready', error: null });
      })
      .catch((error) => {
        if (generation.current !== current) return;
        setResource((prev) => ({
          items: retain ? prev.items : [],
          state: 'error',
          error: error instanceof Error ? error : new Error('Request failed'),
        }));
      });
    return () => { generation.current += 1; };
  }, [fetcher, enabled, retainOnRetry, attempt]);

  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  // A local mutation landing while a retained reload is in flight would otherwise be
  // overwritten by that reload's older answer: drop it and read again from the mutation.
  const setItems = useCallback((update) => {
    const reloading = retainOnRetry && resourceRef.current.state === 'loading';
    if (reloading) generation.current += 1;
    setResource((prev) => ({
      ...prev,
      ...(reloading ? { state: 'ready', error: null } : {}),
      items: typeof update === 'function' ? update(prev.items) : update,
    }));
    if (reloading) setAttempt((n) => n + 1);
  }, [retainOnRetry]);

  // Authoritative hydration from another fetch of the same resource: marks ready,
  // clears any error, and supersedes any in-flight load without scheduling a reread.
  const hydrate = useCallback((list) => {
    generation.current += 1;
    setResource({ items: Array.isArray(list) ? list : [], state: 'ready', error: null });
  }, []);

  return { ...resource, retry, setItems, hydrate };
}
