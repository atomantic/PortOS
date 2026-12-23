/**
 * `useListResource`'s shape for a list the server announces changes to: `{ items, state, error, retry,
 * setItems }`, re-read on the named events, reconnect and tab show. Use when: a list section must follow
 * writes made elsewhere (another tab, an agent, a peer) — `useListResource` reads once.
 */

import { useCallback } from 'react';
import { useSocketResource } from './useSocketResource';

const NO_ITEMS = [];

/**
 * `events` must be referentially stable (module-level). Pass `resourceKey` when the fetcher's arguments
 * can change. A burst of events within `coalesceMs` costs one read, and a failed re-read keeps the rows
 * already shown.
 */
export default function useSocketListResource(fetcher, { events, resourceKey = null, enabled = true, coalesceMs = 1000 }) {
  const { data, error, refetch, updateData } = useSocketResource(
    async () => {
      const list = await fetcher();
      return Array.isArray(list) ? list : [];
    },
    { events, resourceKey, enabled, coalesceMs },
  );

  // Applies a local mutation; an older in-flight read cannot overwrite it.
  const setItems = useCallback((update) => {
    updateData(
      (previous) => previous && (typeof update === 'function' ? update(previous) : update),
      { reconcilePending: true },
    );
  }, [updateData]);

  return {
    items: data ?? NO_ITEMS,
    state: data ? 'ready' : error ? 'error' : 'loading',
    error: data || !error ? null : error,
    retry: refetch,
    setItems,
  };
}
