import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { usePagedCollection } from '../../hooks/usePagedCollection';
import { useSocketEvent } from '../../hooks/useSocketEvent';
import { searchTimeline } from '../../services/apiTimeline.js';
import LoadFailedState from '../ui/LoadFailedState';
import TimelineEventRow from './TimelineEventRow';

export default function TimelineSearch({ reloadKey }) {
  const inputId = useId();
  const [draft, setDraft] = useState('');
  const [query, setQuery] = useState('');
  const fetchPage = useCallback(async ({ cursor, signal }) => {
    const result = await searchTimeline({ q: query, before: cursor, signal, silent: true });
    return { items: result.events, meta: result.timezone, nextCursor: result.eventPage.nextBefore };
  }, [query]);
  const { items, meta: timezone, loaded, loading, error, hasMore, loadMore, refreshFirst, mergeFirst } = usePagedCollection(fetchPage, {
    enabled: Boolean(query),
    replaceOnRefresh: true,
  });
  const lastReloadKey = useRef(reloadKey);
  useEffect(() => {
    if (lastReloadKey.current === reloadKey) return;
    lastReloadKey.current = reloadKey;
    void refreshFirst();
  }, [reloadKey, refreshFirst]);
  // Search spans every day, so any recorded or erased activity can change its results.
  const mergeResults = () => { if (query) void mergeFirst(); };
  useSocketEvent('timeline:changed', mergeResults, { reconcile: mergeResults });
  const groups = Map.groupBy(items, (event) => event.date);
  const clear = () => {
    setDraft('');
    setQuery('');
  };

  return (
    <section aria-label="Timeline search" className="space-y-3">
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          setQuery(draft.trim());
        }}
      >
        <div className="flex min-w-0 grow flex-col gap-1 sm:grow-0">
          <label htmlFor={inputId} className="text-xs font-medium text-gray-400">Search across days</label>
          <input
            id={inputId}
            type="search"
            maxLength={200}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            placeholder="Title, summary, or URL"
            className="w-full rounded border border-port-border bg-port-card px-3 py-2 text-sm text-gray-100 sm:w-64"
          />
        </div>
        <button type="submit" disabled={!draft.trim()} className="rounded border border-port-border bg-port-card px-3 py-2 text-sm hover:border-port-accent disabled:opacity-40">
          Search
        </button>
        {query && (
          <button type="button" onClick={clear} className="rounded border border-port-border px-3 py-2 text-sm hover:border-port-accent">
            Clear search
          </button>
        )}
      </form>

      {query && (
        <div aria-label="Search results" className="space-y-3">
          {!loaded && !error && <p role="status" className="text-sm text-gray-400">Searching timeline…</p>}
          {loaded && items.length === 0 && <p role="status" className="text-sm text-gray-400">No matching events.</p>}
          {[...groups].map(([date, events]) => (
            <section key={date} className="space-y-2">
              <h2 className="text-sm font-medium">
                <Link to={`/timeline/${date}`} onClick={clear} className="text-port-accent underline">
                  {date}
                </Link>
              </h2>
              {events.map((event) => <TimelineEventRow key={event.id} event={event} timezone={timezone} />)}
            </section>
          ))}
          {error ? (
            <LoadFailedState title="Could not load timeline search results" onRetry={loadMore} />
          ) : loaded && hasMore && (
            <button type="button" disabled={loading} onClick={loadMore} className="rounded border border-port-border px-3 py-2 text-sm hover:border-port-accent disabled:opacity-40">
              {loading ? 'Loading matches…' : 'Load more matches'}
            </button>
          )}
        </div>
      )}
    </section>
  );
}
