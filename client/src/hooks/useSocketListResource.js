/**
 * `useListResource`'s shape for a list the server announces changes to. Use when: a list must follow
 * writes made elsewhere (another tab, an agent, a peer).
 *
 * Returns `{ items, state, error, retry, setItems }` and re-reads on the events, reconnect and tab show.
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

  // Applies a local mutation; an older in-flight read cannot overwrite it. With no rows read yet there is
  // nothing to mutate, and writing through would clear a read error and leave the list loading forever.
  const hasData = data !== null;
  const setItems = useCallback((update) => {
    if (!hasData) return;
    updateData(
      (previous) => (typeof update === 'function' ? update(previous) : update),
      { reconcilePending: true },
    );
  }, [updateData, hasData]);

  return {
    items: data ?? NO_ITEMS,
    state: data ? 'ready' : error ? 'error' : 'loading',
    error: data || !error ? null : error,
    retry: refetch,
    setItems,
  };
}
