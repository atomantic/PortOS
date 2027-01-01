import { useMemo, useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { ExternalLink } from '../icons';
import LoadFailedState from '../ui/LoadFailedState';
import { CardGridSkeleton } from '../ui/TabSkeleton';
import { getOpenApiSpec } from '../../services/apiSystem.js';
import CatalogListShell, { Stat } from './CatalogListShell';
import HttpOperationRow from './HttpOperationRow';
import useCatalogFetch from './useCatalogFetch';
import {
  HTTP_METHODS,
  PAGE_SIZE,
  operationsFromCatalog,
  operationsFromOpenApi,
  usePagedList,
} from './apiExplorerUtils';

const METHOD_OPTIONS = [
  { value: 'all', label: 'All' },
  ...HTTP_METHODS.map((value) => ({ value, label: value })),
];

export default function RestReferenceView({ catalog, catalogError, onRetryCatalog, retryingCatalog }) {
  const [surface, setSurface] = useState('internal');
  const [query, setQuery] = useState('');
  const [method, setMethod] = useState('all');
  const specPath = surface === 'internal' ? '/api/api-docs/internal/openapi.json' : '/api/api-docs/openapi.json';

  const {
    data: publicSpec,
    error: publicError,
    retrying: publicRetrying,
    retry: retryPublic,
  } = useCatalogFetch(() => getOpenApiSpec({ silent: true }), {
    enabled: surface === 'public',
    fallbackError: 'Could not load OpenAPI spec.',
  });

  const isInternal = surface === 'internal';
  const error = isInternal ? catalogError : publicError;
  const retrying = isInternal ? retryingCatalog : publicRetrying;
  const onRetry = isInternal ? onRetryCatalog : retryPublic;
  const loaded = isInternal ? Boolean(catalog) : Boolean(publicSpec);

  const operations = useMemo(
    () => (isInternal ? operationsFromCatalog(catalog) : operationsFromOpenApi(publicSpec)),
    [isInternal, catalog, publicSpec],
  );
  const pathCount = useMemo(
    () => (isInternal ? new Set(operations.map((op) => op.path)).size : Object.keys(publicSpec?.paths || {}).length),
    [isInternal, operations, publicSpec],
  );
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return operations.filter((operation) =>
      (method === 'all' || operation.method === method)
      && (!needle || `${operation.method} ${operation.path} ${operation.summary} ${operation.tags.join(' ')}`.toLowerCase().includes(needle)));
  }, [method, operations, query]);

  const { visible, remaining, showMore } = usePagedList(filtered, PAGE_SIZE, `${method}|${query}|${surface}`);
  const filtersActive = query !== '' || method !== 'all';
  const clearFilters = () => {
    setQuery('');
    setMethod('all');
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 border-b border-port-border bg-port-card px-3 py-2">
        <div>
          <div className="text-sm font-medium text-port-text">{isInternal ? 'Complete internal surface' : 'Currently exposed public surface'}</div>
          <div className="text-xs text-port-text-muted">Read-only OpenAPI inventory; request execution stays off this tab.</div>
        </div>
        <div role="group" aria-label="REST API surface" className="flex rounded-lg border border-port-border p-0.5">
          {['internal', 'public'].map((value) => (
            <button key={value} type="button" aria-pressed={surface === value} onClick={() => setSurface(value)} className={`rounded-md px-3 py-1.5 text-xs ${surface === value ? 'bg-port-accent text-port-on-accent' : 'text-port-text-muted hover:text-port-text'}`}>
              {value === 'internal' ? 'Internal' : 'Exposed'}
            </button>
          ))}
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-auto bg-port-bg">
        {error && (
          <LoadFailedState
            title={isInternal ? 'API catalog unavailable' : 'OpenAPI spec unavailable'}
            hint={error}
            onRetry={onRetry}
            retrying={retrying}
          />
        )}
        {!error && !loaded && (
          <CardGridSkeleton
            label="Loading REST reference"
            stats={3}
            statsColsClass="grid-cols-2 md:grid-cols-3"
            cards={4}
            gridColsClass="grid-cols-1"
            className="p-3 sm:p-4 max-w-[1500px] mx-auto"
          />
        )}
        {!error && loaded && (
          <div className="p-3 sm:p-4 space-y-4 max-w-[1500px] mx-auto">
            <div className="grid grid-cols-2 md:grid-cols-3 gap-2">
              <Stat label="HTTP operations" value={operations.length} hint={`${pathCount} paths`} />
              <Stat label="OpenAPI" value={isInternal ? (catalog?.stats?.openApiVersion || '—') : (publicSpec?.openapi || '—')} hint={isInternal ? 'PortOS Internal' : (publicSpec?.info?.title || 'PortOS')} />
              <Stat label="Spec version" value={isInternal ? (catalog?.stats?.specVersion || '—') : (publicSpec?.info?.version || '—')} hint={isInternal ? 'Internal surface' : 'Exposed surface'} />
            </div>

            <CatalogListShell
              searchLabel="Search OpenAPI operations"
              searchPlaceholder="Search method, path, summary, or tag"
              query={query}
              onQueryChange={setQuery}
              filters={[{ label: 'Method', value: method, onChange: setMethod, options: METHOD_OPTIONS }]}
              totalCount={filtered.length}
              countLabel="matching operations"
              filtersActive={filtersActive}
              onClearFilters={clearFilters}
              actions={(
                <a href={specPath} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-port-accent hover:underline">
                  Open JSON <ExternalLink size={11} />
                </a>
              )}
              emptyMessage="No operations match these filters."
              unfilteredEmptyMessage={isInternal
                ? 'No internal REST operations are available.'
                : 'No REST APIs are exposed externally yet. Enable an API in API access settings to publish its endpoints here.'}
              emptyAction={isInternal ? null : (
                <Link
                  to="/settings/api-access"
                  className="inline-flex min-h-[44px] pointer-coarse:min-h-11 sm:min-h-0 items-center text-xs text-port-accent hover:underline"
                >
                  Configure API access
                </Link>
              )}
              remaining={remaining}
              onShowMore={showMore}
            >
              {visible.map((operation) => (
                <HttpOperationRow
                  key={`${operation.method}-${operation.path}`}
                  method={operation.method}
                  path={operation.path}
                  badges={operation.tags.map((tag) => (
                    <span key={tag} className="rounded bg-port-bg px-1.5 py-0.5 text-[10px] text-port-text-muted">{tag}</span>
                  ))}
                  summary={operation.summary}
                />
              ))}
            </CatalogListShell>
          </div>
        )}
      </div>
    </div>
  );
}
