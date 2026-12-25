import { useCallback, useId, useState } from 'react';
import ListLoadError from '../components/ui/ListLoadError';
import LoadFailedState from '../components/ui/LoadFailedState';
import Pill from '../components/ui/Pill';
import { usePagedCollection } from '../hooks/usePagedCollection.js';
import { getUserActions } from '../services/apiRuns.js';
import { formatDateTime } from '../lib/formatters';

const PAGE_SIZE = 50;
const EMPTY_FILTERS = { type: '', actor: '', success: '', target: '', range: '' };
const EMPTY_OPTIONS = { types: [], actors: [] };
const FIELD_CLASS = 'min-h-[44px] w-full min-w-0 rounded-lg border border-port-border bg-port-bg px-3 text-white';
const BUTTON_CLASS = 'min-h-[44px] rounded-lg border border-port-border bg-port-card px-3 text-sm text-port-accent hover:border-port-accent hover:text-white disabled:opacity-50';
const PRIMARY_BUTTON_CLASS = 'port-btn port-btn-primary min-h-[44px]';

const appliedFilters = (value) => ({ ...value, target: value.target.trim() });

const filtersDiffer = (left, right) => {
  const appliedLeft = appliedFilters(left);
  const appliedRight = appliedFilters(right);
  return Object.keys(EMPTY_FILTERS).some((key) => appliedLeft[key] !== appliedRight[key]);
};

const filtersActive = (value) => Object.values(value).some(Boolean);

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
          {expanded ? 'Hide details' : 'Details'}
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
    const { range, ...query } = filters;
    const offset = cursor?.offset ?? 0;
    const dateFilter = cursor?.dateWindow ?? { range: range || 'all' };
    const response = await getUserActions({ ...query, ...dateFilter, limit: PAGE_SIZE, offset }, { signal, silent: true });
    if (!Array.isArray(response?.events)) throw new Error('Invalid operator ledger response.');
    // Replay the server's initial time window for the rest of the offset pages.
    const dateWindow = cursor?.dateWindow ?? response.dateWindow;
    const hasMore = response.events.length === PAGE_SIZE;
    if (hasMore && !dateWindow?.to) throw new Error('Missing operator ledger time window.');
    const filterOptions = response.filterOptions;
    if (!signal.aborted && Array.isArray(filterOptions?.types) && Array.isArray(filterOptions?.actors)) {
      setOptions(filterOptions);
    }
    return {
      items: response.events,
      nextCursor: hasMore ? { offset: offset + PAGE_SIZE, dateWindow } : null,
    };
  }, [filters]);
  const { items, loaded, loading, error, hasMore, loadMore } = usePagedCollection(fetchPage);

  const updateDraft = (key) => (event) => {
    const value = event.target.value;
    setDraft(prev => ({ ...prev, [key]: value }));
  };
  const applyFilters = (event) => {
    event.preventDefault();
    setFilters(appliedFilters(draft));
  };
  const resetFilters = () => {
    setDraft(EMPTY_FILTERS);
    setFilters(EMPTY_FILTERS);
  };
  const filtered = filtersActive(filters);
  const canReset = filtersActive(draft) || filtered;
  const draftDiffers = filtersDiffer(draft, filters);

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
          <select id="ledger-range" className={FIELD_CLASS} value={draft.range} onChange={updateDraft('range')}>
            <option value="">All time</option>
            <option value="24h">Last 24 hours</option>
            <option value="7d">Last 7 days</option>
            <option value="30d">Last 30 days</option>
          </select>
        </LedgerFilter>
        <div className="flex flex-wrap items-center gap-2">
          <button type="submit" className={draftDiffers ? PRIMARY_BUTTON_CLASS : BUTTON_CLASS}>Apply filters</button>
          {canReset && (
            <button type="button" className={BUTTON_CLASS} onClick={resetFilters}>Reset</button>
          )}
        </div>
      </form>

      <div className="rounded-xl border border-port-border bg-port-card">
        {!loaded && (error ? (
          <LoadFailedState title="Could not load operator actions." onRetry={loadMore} />
        ) : (
          <p role="status" className="p-6 text-center text-gray-400">Loading operator actions…</p>
        ))}
        {loaded && items.length === 0 && (
          <div className="space-y-3 p-6 text-center text-gray-400">
            <p>{filtered ? 'No operator actions match these filters.' : 'No operator actions recorded yet'}</p>
            {filtered && (
              <button type="button" className={BUTTON_CLASS} onClick={resetFilters}>Reset</button>
            )}
          </div>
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
