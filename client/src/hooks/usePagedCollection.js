/**
 * `usePagedCollection(fetchPage, { enabled })` — bounded cursor pages, deduplication by id,
 * single-flight loading, abort/stale-query protection, retry, reset, and local mutation via setItems.
 *
 * Set `replaceOnRefresh` when a refreshed first page should replace previous pages on success.
 * `mergeFirst` refreshes the first page into the loaded pages even under `replaceOnRefresh`.
 * `syncFirst` refreshes the first page and also drops loaded rows that left the collection:
 * with a `compare(a, b)` option (negative when `a` displays before `b`), a loaded row missing from the
 * fresh page is dropped when it sorts at or before the page's last row, or whenever the fresh page
 * is the whole collection. Rows sorting after it belong to later loaded pages and are kept.
 * An optional `meta` returned by `fetchPage` is exposed as the latest page's response-level data.
 * Use when: Growing cursor-based collections; pair with `InfiniteScrollFooter`.
 */

import { useCallback, useEffect, useRef, useState } from 'react';

const emptyPage = () => ({ items: [], total: null, meta: null, nextCursor: null, loaded: false, loading: false, error: null });

// fetchPage({ cursor, signal }) returns { items, total?, meta?, nextCursor }.
// `meta` is the latest page's response-level data (e.g. a day summary); it is
// replaced by each page and shares the items' stale-query protection.
// Its identity is the query key: memoize it over the collection's filters.
export function usePagedCollection(fetchPage, { enabled = true, replaceOnRefresh = false, compare = null } = {}) {
  const [page, setPage] = useState(emptyPage);
  const state = useRef(page);
  const generation = useRef(0);
  const pending = useRef(null);
  const restartPending = useRef(null);
  const currentRead = useRef(null);
  const refreshQueued = useRef(null);
  const retryRefresh = useRef(null);
  const commit = useCallback(next => { state.current = next; setPage(next); }, []);

  const read = useCallback(async function readPage(refresh = false, rebase = false, replace = replaceOnRefresh, prune = false) {
    if (!enabled || (!refresh && state.current.loaded && state.current.nextCursor == null)) return;
    if (pending.current) {
      if (refresh) refreshQueued.current = {
        rebase: rebase || !!refreshQueued.current?.rebase,
        replace: replace || !!refreshQueued.current?.replace,
        prune: prune || !!refreshQueued.current?.prune,
      };
      return;
    }
    const epoch = generation.current;
    const controller = new AbortController();
    pending.current = controller;
    restartPending.current = () => readPage(refresh, rebase, replace, prune);
    commit({ ...state.current, loading: true, error: null });
    try {
      const result = await fetchPage({ cursor: refresh ? null : state.current.nextCursor, signal: controller.signal });
      if (generation.current !== epoch) return;
      const existingIds = new Set(state.current.items.map(item => item.id));
      const overlaps = result.items.some(item => existingIds.has(item.id));
      // Preserve encounter order; domains with a chronological display sort
      // their records after merging, including gaps backfilled after reconnect.
      const items = new Map((refresh ? result.items : state.current.items).map(item => [item.id, item]));
      if (!refresh || !replace) {
        const last = result.items.at(-1);
        const departed = item => prune && refresh && (result.nextCursor == null || (compare && last && compare(item, last) <= 0));
        for (const item of refresh ? state.current.items : result.items) if (!refresh || (!items.has(item.id) && !departed(item))) items.set(item.id, item);
      }
      commit({ items: [...items.values()], total: result.total ?? state.current.total, meta: result.meta ?? state.current.meta,
        nextCursor: refresh && overlaps && !rebase && !replace && !(prune && result.nextCursor == null) ? state.current.nextCursor : result.nextCursor ?? null, loaded: true, loading: false, error: null });
    } catch (error) {
      if (generation.current === epoch) {
        // A cursor the server no longer decodes (minted before an upgrade) can never succeed: retry from the first page.
        retryRefresh.current = !refresh && error?.code === 'INVALID_CURSOR'
          ? { refresh: true, rebase: true, replace: false, prune: false }
          : { refresh, rebase, replace, prune };
        commit({ ...state.current, loading: false, error });
      }
    } finally {
      if (pending.current === controller) {
        pending.current = null;
        if (refreshQueued.current && generation.current === epoch) {
          const queued = refreshQueued.current;
          refreshQueued.current = null;
          readPage(true, queued.rebase, queued.replace, queued.prune);
        }
      }
    }
  }, [enabled, fetchPage, commit, replaceOnRefresh]);

  useEffect(() => { currentRead.current = read; }, [read]);

  const loadMore = useCallback(() => {
    const retry = state.current.error ? retryRefresh.current : null;
    return read(retry?.refresh || false, retry?.rebase || false, retry?.replace, retry?.prune);
  }, [read]);
  const refreshFirst = useCallback(() => read(true), [read]);
  // Replace the window only once the new first page succeeds.
  const replaceFirst = useCallback(() => read(true, false, true), [read]);
  // A background invalidation adds new rows to the loaded pages without discarding
  // them, even when the collection replaces on refresh.
  const mergeFirst = useCallback(() => read(true, false, false), [read]);
  const syncFirst = useCallback(() => read(true, false, false, true), [read]);
  // A membership change shifts offset cursors. Keep the visible rows while
  // restarting pagination so subsequent pages cannot skip shifted records.
  const reconcileFirst = useCallback(() => read(true, true), [read]);

  const reset = useCallback(() => {
    generation.current += 1;
    refreshQueued.current = null;
    retryRefresh.current = null;
    pending.current?.abort();
    pending.current = null;
    commit(emptyPage());
  }, [commit]);
  const reload = useCallback(() => { reset(); return loadMore(); }, [reset, loadMore]);
  useEffect(() => {
    reload();
    return () => { generation.current += 1; refreshQueued.current = null; pending.current?.abort(); pending.current = null; };
  }, [reload]);

  // Confirmed local changes supersede reads already in flight. Replay the
  // interrupted cursor/refresh without dropping loaded pages or queued events.
  const setItems = useCallback((update, { updateTotal } = {}) => {
    const interrupted = pending.current;
    const restart = restartPending.current;
    generation.current += 1;
    interrupted?.abort();
    pending.current = null;
    const previous = state.current;
    const items = typeof update === 'function' ? update(previous.items) : update;
    const total = updateTotal ? updateTotal(previous.total, previous.items) : previous.total;
    commit({ ...previous, items, total, loading: false });
    return interrupted ? restart() : undefined;
  }, [commit]);

  const removeItem = useCallback(id => {
    // A response may already include the deletion in its total while the
    // additive history merge retained the row. Reconcile instead of subtracting
    // twice; ordinary setItems calls need no new read when none was interrupted.
    return setItems(items => items.filter(item => item.id !== id)) ?? currentRead.current(true);
  }, [setItems]);

  return { ...page, setItems, removeItem, hasMore: !page.loaded || page.nextCursor != null, loadMore, reload, refreshFirst, mergeFirst, syncFirst, replaceFirst, reconcileFirst };
}
