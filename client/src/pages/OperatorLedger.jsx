import { useCallback, useId, useState } from 'react';
import ListLoadError from '../components/ui/ListLoadError';
import LoadFailedState from '../components/ui/LoadFailedState';
import Pill from '../components/ui/Pill';
import { usePagedCollection } from '../hooks/usePagedCollection.js';
import { getUserActions } from '../services/apiHistory.js';
import { formatDateTime } from '../utils/formatters';

const PAGE_SIZE = 50;
const DAY_MS = 24 * 60 * 60 * 1000;
const EMPTY_FILTERS = { type: '', actor: '', success: '', target: '', days: '' };
const EMPTY_OPTIONS = { types: [], actors: [] };
const FIELD_CLASS = 'min-h-[44px] w-full min-w-0 rounded-lg border border-port-border bg-port-bg px-3 text-white';
const BUTTON_CLASS = 'min-h-[44px] rounded-lg border border-port-border bg-port-card px-3 text-sm text-port-accent hover:border-port-accent hover:text-white disabled:opacity-50';

function LedgerFilter({ id, label, children }) {
  return (
    <div className="grid min-w-0 gap-1 text-sm text-gray-300">
      <label htmlFor={id}>{label}</label>
      {children}
    </div>
  );
}

function LedgerEntry({ event }) {
  const [expanded, setExpanded] = useState(false);
  const detailsId = useId();
  const time = formatDateTime(event.happenedAt);
  const target = event.targetName || event.target;
  const hasPayload = event.payload && Object.keys(event.payload).length > 0;

  return (
    <li className="min-w-0 p-3 sm:p-4">
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1 wrap-anywhere">
          <div className="flex flex-wrap items-center gap-2">
            <Pill tone="accent">{event.type}</Pill>
            <Pill>{event.actor}</Pill>
            <Pill tone={event.success ? 'success' : 'error'}>{event.success ? 'Success' : 'Failed'}</Pill>
            <time dateTime={event.happenedAt} className="text-xs text-gray-400">{time}</time>
          </div>
          {target && <p className="mt-2 text-sm font-medium text-white">{target}</p>}
          {event.summary && event.summary !== event.type && (
            <p className="mt-1 text-sm text-gray-300">{event.summary}</p>
          )}
        </div>
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={detailsId}
          aria-label={`Details for ${event.type}${target ? ` on ${target}` : ''} at ${time}`}
          className={`${BUTTON_CLASS} shrink-0`}
          onClick={() => setExpanded(open => !open)}
        >
          Details
        </button>
      </div>
      <div id={detailsId} hidden={!expanded} className="mt-3 space-y-2 rounded-lg bg-port-bg p-3 text-sm text-gray-300">
        {expanded && (
          <>
            {event.targetName && event.target && (
              <p className="wrap-anywhere">Target ID <code>{event.target}</code></p>
            )}
            {hasPayload ? (
              <>
                <p>Recorded metadata</p>
                <pre className="max-h-64 overflow-auto whitespace-pre-wrap wrap-anywhere text-xs">
                  {JSON.stringify(event.payload, null, 2)}
                </pre>
              </>
            ) : (
              <p>No metadata recorded.</p>
            )}
          </>
        )}
      </div>
    </li>
  );
}

export default function OperatorLedger() {
  const [draft, setDraft] = useState(EMPTY_FILTERS);
  const [filters, setFilters] = useState(EMPTY_FILTERS);
  const [options, setOptions] = useState(EMPTY_OPTIONS);
  const fetchPage = useCallback(async ({ cursor, signal }) => {
    const { days, ...query } = filters;
    const offset = cursor?.offset ?? 0;
    // Keep the date window fixed across pages while new actions arrive.
    const to = cursor?.to ?? new Date().toISOString();
    const from = days ? new Date(Date.parse(to) - Number(days) * DAY_MS).toISOString() : undefined;
    const response = await getUserActions({ ...query, from, to, limit: PAGE_SIZE, offset }, { signal, silent: true });
    if (!Array.isArray(response?.events)) throw new Error('Invalid operator ledger response.');
    const filterOptions = response.filterOptions;
    if (!signal.aborted && Array.isArray(filterOptions?.types) && Array.isArray(filterOptions?.actors)) {
      setOptions(filterOptions);
    }
    return {
      items: response.events,
      nextCursor: response.events.length === PAGE_SIZE ? { offset: offset + PAGE_SIZE, to } : null,
    };
  }, [filters]);
  const { items, loaded, loading, error, hasMore, loadMore } = usePagedCollection(fetchPage);

  const updateDraft = (key) => (event) => {
    const value = event.target.value;
    setDraft(prev => ({ ...prev, [key]: value }));
  };
  const applyFilters = (event) => {
    event.preventDefault();
    setFilters({ ...draft, target: draft.target.trim() });
  };
  const filtered = Object.values(filters).some(Boolean);

  return (
    <div className="@container space-y-4">
      <form
        aria-label="Operator ledger filters"
        onSubmit={applyFilters}
        className="grid items-end gap-3 rounded-xl border border-port-border bg-port-card p-3 @md:grid-cols-2 @2xl:grid-cols-3"
      >
        <LedgerFilter id="ledger-type" label="Action type">
          <select id="ledger-type" className={FIELD_CLASS} value={draft.type} onChange={updateDraft('type')}>
            <option value="">All action types</option>
            {options.types.map(type => <option key={type}>{type}</option>)}
          </select>
        </LedgerFilter>
        <LedgerFilter id="ledger-actor" label="Actor">
          <select id="ledger-actor" className={FIELD_CLASS} value={draft.actor} onChange={updateDraft('actor')}>
            <option value="">All actors</option>
            {options.actors.map(actor => <option key={actor}>{actor}</option>)}
          </select>
        </LedgerFilter>
        <LedgerFilter id="ledger-outcome" label="Outcome">
          <select id="ledger-outcome" className={FIELD_CLASS} value={draft.success} onChange={updateDraft('success')}>
            <option value="">All outcomes</option>
            <option value="true">Success</option>
            <option value="false">Failed</option>
          </select>
        </LedgerFilter>
        <LedgerFilter id="ledger-target" label="Target ID">
          <input id="ledger-target" className={FIELD_CLASS} value={draft.target} maxLength={200} onChange={updateDraft('target')} />
        </LedgerFilter>
        <LedgerFilter id="ledger-range" label="Date range">
          <select id="ledger-range" className={FIELD_CLASS} value={draft.days} onChange={updateDraft('days')}>
            <option value="">All time</option>
            <option value="1">Last 24 hours</option>
            <option value="7">Last 7 days</option>
            <option value="30">Last 30 days</option>
          </select>
        </LedgerFilter>
        <button type="submit" className={BUTTON_CLASS}>Apply filters</button>
      </form>

      <div className="rounded-xl border border-port-border bg-port-card">
        {!loaded && (error ? (
          <LoadFailedState title="Could not load operator actions." onRetry={loadMore} />
        ) : (
          <p role="status" className="p-6 text-center text-gray-400">Loading operator actions…</p>
        ))}
        {loaded && items.length === 0 && (
          <p className="p-6 text-center text-gray-400">
            {filtered ? 'No operator actions match these filters.' : 'No operator actions recorded yet'}
          </p>
        )}
        {items.length > 0 && (
          <ul aria-label="Operator actions" className="divide-y divide-port-border">
            {items.map(event => <LedgerEntry key={event.id} event={event} />)}
          </ul>
        )}
      </div>
      {loaded && error && <ListLoadError what="more operator actions" error={error} onRetry={loadMore} />}
      {loaded && hasMore && !error && (
        <button type="button" className={BUTTON_CLASS} disabled={loading} onClick={loadMore}>
          {loading ? 'Loading more…' : 'Load more'}
        </button>
      )}
    </div>
  );
}
