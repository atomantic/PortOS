import { useMemo, useState } from 'react';
import { Copy, ExternalLink, RadioTower } from '../icons';
import LoadFailedState from '../ui/LoadFailedState';
import { CardGridSkeleton } from '../ui/TabSkeleton';
import { copyToClipboard } from '../../lib/clipboard';
import { getSocketEventCatalog } from '../../services/apiSystem.js';
import CatalogListShell, { Stat } from './CatalogListShell';
import useCatalogFetch from './useCatalogFetch';
import { PAGE_SIZE, usePagedList } from './apiExplorerUtils';

const DIRECTION_OPTIONS = [
  { value: 'all', label: 'All' },
  { value: 'client-to-server', label: 'Client → server' },
  { value: 'server-to-client', label: 'Server → client' },
];

const CONTRACT_OPTIONS = [
  { value: 'all', label: 'All' },
  { value: 'modeled', label: 'Modeled' },
  { value: 'generated', label: 'Generated' },
];

export default function EventCatalogView() {
  const {
    data: catalog,
    error,
    retrying,
    retry,
  } = useCatalogFetch(() => getSocketEventCatalog({ silent: true }), {
    fallbackError: 'Could not load event catalog.',
  });

  const [query, setQuery] = useState('');
  const [direction, setDirection] = useState('all');
  const [domain, setDomain] = useState('all');
  const [coverage, setCoverage] = useState('all');

  const events = useMemo(() => {
    if (!catalog?.events) return [];
    const needle = query.trim().toLowerCase();
    return catalog.events.filter((event) =>
      (direction === 'all' || event.directions.includes(direction))
      && (domain === 'all' || event.domain === domain)
      && (coverage === 'all' || event.contractStatus === coverage)
      && (!needle || `${event.event} ${event.summary} ${event.domain} ${event.domainLabel || ''}`.toLowerCase().includes(needle)));
  }, [catalog, coverage, direction, domain, query]);

  const { visible: visibleEvents, remaining: remainingEvents, showMore: showMoreEvents } = usePagedList(
    events,
    PAGE_SIZE,
    `${coverage}|${direction}|${domain}|${query}`,
  );
  const filtersActive = query !== '' || direction !== 'all' || domain !== 'all' || coverage !== 'all';
  const clearFilters = () => {
    setQuery('');
    setDirection('all');
    setDomain('all');
    setCoverage('all');
  };

  if (error) return <LoadFailedState title="Event catalog unavailable" hint={error} onRetry={retry} retrying={retrying} />;
  if (!catalog) {
    return (
      <CardGridSkeleton
        label="Loading event catalog"
        stats={5}
        statsColsClass="grid-cols-2 md:grid-cols-5"
        cards={4}
        gridColsClass="grid-cols-1"
        className="p-3 sm:p-4 max-w-[1500px] mx-auto"
      />
    );
  }

  const filters = [
    { label: 'Direction', value: direction, onChange: setDirection, options: DIRECTION_OPTIONS },
    {
      label: 'Domain',
      value: domain,
      onChange: setDomain,
      selectClassName: 'lg:max-w-52',
      options: [
        { value: 'all', label: 'All domains' },
        ...catalog.domains.map((value) => ({ value: value.id, label: `${value.label} (${value.events})` })),
      ],
    },
    { label: 'Contract', value: coverage, onChange: setCoverage, options: CONTRACT_OPTIONS },
  ];

  return (
    <div className="p-3 sm:p-4 space-y-4 max-w-[1500px] mx-auto">
      <div className="grid grid-cols-2 md:grid-cols-5 gap-2">
        <Stat label="Socket.IO events" value={catalog.stats.events} hint={`${catalog.stats.sourceFiles} source files`} />
        <Stat label="Client → server" value={catalog.stats.clientToServer} hint="Commands and subscriptions" />
        <Stat label="Server → client" value={catalog.stats.serverToClient} hint="Progress and live state" />
        <Stat label="Modeled payloads" value={catalog.stats.modeled} hint="Runtime-backed schemas" />
        <Stat className="col-span-2 md:col-span-1" label="Spec version" value="3.0" hint="AsyncAPI" />
      </div>

      <CatalogListShell
        searchLabel="Search Socket.IO events"
        searchPlaceholder="Search event, summary, or domain"
        query={query}
        onQueryChange={setQuery}
        filters={filters}
        totalCount={events.length}
        countLabel="matching events"
        filtersActive={filtersActive}
        onClearFilters={clearFilters}
        actions={(
          <a href="/api/api-docs/asyncapi.json" target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-port-accent hover:underline">
            Open AsyncAPI JSON <ExternalLink size={11} />
          </a>
        )}
        emptyMessage="No events match these filters."
        unfilteredEmptyMessage="No Socket.IO events are available."
        remaining={remainingEvents}
        onShowMore={showMoreEvents}
      >
        {visibleEvents.map((event) => (
          <div key={event.event} className="bg-port-card px-3 py-3 hover:bg-port-border/20">
            <div className="flex items-start gap-3">
              <RadioTower size={15} className="mt-1 shrink-0 text-port-accent" />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <code className="text-sm text-port-text break-all">{event.event}</code>
                  {event.directions.map((value) => <span key={value} className="rounded bg-port-bg px-1.5 py-0.5 text-[10px] text-port-text-muted">{value === 'client-to-server' ? 'client → server' : 'server → client'}</span>)}
                  <span className={`rounded px-1.5 py-0.5 text-[10px] ${event.contractStatus === 'modeled' ? 'bg-port-success/10 text-port-success' : 'bg-port-warning/10 text-port-warning'}`}>{event.contractStatus}</span>
                </div>
                <p className="mt-1 text-xs text-port-text-muted">{event.summary} · {event.domainLabel}</p>
                {Object.keys(event.payloadSchemas).length > 0 && (
                  <details className="mt-2 text-xs text-port-text-muted">
                    <summary className="cursor-pointer">Payload schema</summary>
                    <pre className="mt-2 overflow-x-auto rounded border border-port-border bg-port-bg p-3 text-[11px] text-port-text">{JSON.stringify(event.payloadSchemas, null, 2)}</pre>
                  </details>
                )}
              </div>
              <button type="button" onClick={() => copyToClipboard(event.event, 'Event copied')} className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1.5 text-port-text-muted hover:text-port-text" aria-label={`Copy ${event.event}`}><Copy size={13} /></button>
            </div>
          </div>
        ))}
      </CatalogListShell>
    </div>
  );
}
