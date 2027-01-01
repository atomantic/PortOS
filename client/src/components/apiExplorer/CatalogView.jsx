import { useMemo, useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { ExternalLink } from '../icons';
import LoadFailedState from '../ui/LoadFailedState';
import { CardGridSkeleton } from '../ui/TabSkeleton';
import CatalogListShell, { Stat } from './CatalogListShell';
import HttpOperationRow from './HttpOperationRow';
import { HTTP_METHODS, PAGE_SIZE, usePagedList } from './apiExplorerUtils';

const METHOD_OPTIONS = [
  { value: 'all', label: 'All' },
  ...HTTP_METHODS.map((value) => ({ value, label: value })),
];

const CONTRACT_OPTIONS = [
  { value: 'all', label: 'All' },
  { value: 'modeled', label: 'Modeled' },
  { value: 'generated', label: 'Generated' },
];

export default function CatalogView({ catalog, error, onRetry, retrying }) {
  const [query, setQuery] = useState('');
  const [method, setMethod] = useState('all');
  const [domain, setDomain] = useState('all');
  const [coverage, setCoverage] = useState('all');

  const filtered = useMemo(() => {
    if (!catalog?.operations) return [];
    const needle = query.trim().toLowerCase();
    return catalog.operations.filter((operation) =>
      (method === 'all' || operation.method === method)
      && (domain === 'all' || operation.domain === domain)
      && (coverage === 'all' || operation.contractStatus === coverage)
      && (!needle || `${operation.method} ${operation.path} ${operation.summary} ${operation.domain} ${operation.domainLabel || ''}`.toLowerCase().includes(needle)));
  }, [catalog, coverage, domain, method, query]);

  const { visible, remaining, showMore } = usePagedList(filtered, PAGE_SIZE, `${coverage}|${domain}|${method}|${query}`);
  const filtersActive = query !== '' || method !== 'all' || domain !== 'all' || coverage !== 'all';
  const clearFilters = () => {
    setQuery('');
    setMethod('all');
    setDomain('all');
    setCoverage('all');
  };

  if (error) return <LoadFailedState title="API catalog unavailable" hint={error} onRetry={onRetry} retrying={retrying} />;
  if (!catalog) {
    return (
      <CardGridSkeleton
        label="Loading API catalog"
        stats={5}
        statsColsClass="grid-cols-2 md:grid-cols-5"
        cards={4}
        gridColsClass="grid-cols-1"
        className="p-3 sm:p-4 max-w-[1500px] mx-auto"
      />
    );
  }

  const filters = [
    { label: 'Method', value: method, onChange: setMethod, options: METHOD_OPTIONS },
    {
      label: 'Domain',
      value: domain,
      onChange: setDomain,
      selectClassName: 'lg:max-w-52',
      options: [
        { value: 'all', label: 'All domains' },
        ...catalog.domains.map((value) => ({ value: value.id, label: `${value.label} (${value.operations})` })),
      ],
    },
    { label: 'Contract', value: coverage, onChange: setCoverage, options: CONTRACT_OPTIONS },
  ];

  return (
    <div className="p-3 sm:p-4 space-y-4 max-w-[1500px] mx-auto">
      <div className="grid grid-cols-2 md:grid-cols-5 gap-2">
        <Stat label="HTTP operations" value={catalog.stats.operations} hint={`${catalog.stats.sourceFiles} route files`} />
        <Stat label="Domains" value={catalog.stats.domains} hint={`${catalog.stats.mounts} mounts`} />
        <Stat label="Modeled" value={catalog.stats.modeled} hint="Detailed schemas" />
        <Stat label="Generated" value={catalog.stats.generated} hint="Discoverable inventory" />
        <Stat className="col-span-2 md:col-span-1" label="Spec version" value="3.1" hint="OpenAPI" />
      </div>

      <CatalogListShell
        searchLabel="Search API operations"
        searchPlaceholder="Search method, path, summary, or domain"
        query={query}
        onQueryChange={setQuery}
        filters={filters}
        totalCount={filtered.length}
        countLabel="matching operations"
        filtersActive={filtersActive}
        onClearFilters={clearFilters}
        actions={(
          <>
            <Link to="/settings/api-access" className="text-port-accent hover:underline">Configure external access</Link>
            <a href="/api/api-docs/internal/openapi.json" target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-port-accent hover:underline">
              Open JSON <ExternalLink size={11} />
            </a>
          </>
        )}
        emptyMessage="No operations match these filters."
        unfilteredEmptyMessage="No API operations are available."
        remaining={remaining}
        onShowMore={showMore}
      >
        {visible.map((operation) => (
          <HttpOperationRow
            key={`${operation.method}-${operation.path}`}
            method={operation.method}
            path={operation.path}
            badges={(
              <>
                <span className="rounded bg-port-bg px-1.5 py-0.5 text-[10px] text-port-text-muted">{operation.domainLabel}</span>
                <span className={`rounded px-1.5 py-0.5 text-[10px] ${operation.contractStatus === 'modeled' ? 'bg-port-success/10 text-port-success' : 'bg-port-warning/10 text-port-warning'}`}>
                  {operation.contractStatus}
                </span>
                <span className="rounded bg-port-bg px-1.5 py-0.5 text-[10px] text-port-text-muted">{operation.sideEffect}</span>
              </>
            )}
            summary={operation.summary}
            summaryMeta={operation.access}
          />
        ))}
      </CatalogListShell>
    </div>
  );
}
