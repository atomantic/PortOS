import { getPageNavTabs } from '../../../server/lib/navManifest.js';
import { buildPageNavTabs } from '../lib/pageNavTabs.js';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, Navigate, useParams } from '../lib/router/index.js';
import {
  BookOpen, Bot, Braces, CheckCircle2, Copy, ExternalLink, RadioTower, Search,
} from '../components/icons';
import PageHeader from '../components/PageHeader';
import RouteTabsHeader from '../components/ui/RouteTabsHeader';
import TabbedSectionOutlet from '../components/TabbedSectionOutlet';
import { TabPanel } from '../components/ui/TabPills';
import LoadFailedState from '../components/ui/LoadFailedState';
import { CardGridSkeleton, StackedCardsSkeleton } from '../components/ui/TabSkeleton';
import useMounted from '../hooks/useMounted';
import { copyToClipboard } from '../lib/clipboard';
import {
  getApiCatalog,
  getOpenApiSpec,
  getSocketEventCatalog,
  getSettings,
} from '../services/apiSystem.js';
import { getCosToolCatalog, getPersistentMindTools } from '../services/apiAgents.js';
import { formatCount } from '../lib/formatters';

const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD', 'TRACE'];
const HTTP_METHOD_SET = new Set(HTTP_METHODS);

export function operationsFromOpenApi(spec) {
  if (!spec?.paths || typeof spec.paths !== 'object') return [];
  return Object.entries(spec.paths).flatMap(([path, item]) => {
    if (!item || typeof item !== 'object') return [];
    return Object.entries(item).flatMap(([method, operation]) => {
      const verb = method.toUpperCase();
      if (!HTTP_METHOD_SET.has(verb) || !operation || typeof operation !== 'object') return [];
      return [{
        method: verb,
        path,
        summary: typeof operation.summary === 'string' ? operation.summary : '',
        tags: Array.isArray(operation.tags) ? operation.tags.filter((tag) => typeof tag === 'string') : [],
      }];
    });
  });
}

export function operationsFromCatalog(catalog) {
  if (!Array.isArray(catalog?.operations)) return [];
  return catalog.operations.map((operation) => ({
    method: String(operation.method || '').toUpperCase(),
    path: operation.path,
    summary: typeof operation.summary === 'string' ? operation.summary : '',
    tags: Array.isArray(operation.tags)
      ? operation.tags.filter((tag) => typeof tag === 'string')
      : operation.domainLabel ? [operation.domainLabel] : [],
  }));
}

function usePagedList(items, pageSize, resetKey) {
  const [limit, setLimit] = useState(pageSize);
  useEffect(() => {
    if (resetKey !== undefined) setLimit(pageSize);
  }, [pageSize, resetKey]);
  const visible = useMemo(() => items.slice(0, limit), [items, limit]);
  const remaining = Math.max(0, items.length - limit);
  const showMore = () => setLimit((value) => value + pageSize);
  return { visible, remaining, showMore };
}

const TABS = buildPageNavTabs(getPageNavTabs('api-explorer'), { catalog: { icon: BookOpen }, rest: { icon: Braces }, events: { icon: RadioTower }, tools: { icon: Bot } }, 'API Explorer');

const VALID_TABS = new Set(TABS.map((tab) => tab.id));
const PAGE_SIZE = 100;

const METHOD_STYLE = {
  GET: 'text-sky-300 bg-sky-500/10 border-sky-500/30',
  POST: 'text-emerald-300 bg-emerald-500/10 border-emerald-500/30',
  PUT: 'text-amber-300 bg-amber-500/10 border-amber-500/30',
  PATCH: 'text-violet-300 bg-violet-500/10 border-violet-500/30',
  DELETE: 'text-red-300 bg-red-500/10 border-red-500/30',
};

const FILTER_INPUT_CLASS = 'w-full min-h-[44px] pointer-coarse:min-h-11 sm:min-h-0 rounded-lg border border-port-border bg-port-bg py-2 pl-9 pr-3 text-base sm:text-sm text-white';
const FILTER_SELECT_CLASS = 'w-full lg:w-auto min-w-0 min-h-[44px] pointer-coarse:min-h-11 sm:min-h-0 rounded-lg border border-port-border bg-port-bg px-2 py-2 text-base sm:text-sm text-white';
const FILTER_FIELD_CLASS = 'flex w-full min-w-0 flex-col gap-1 text-xs text-gray-400 lg:w-auto lg:shrink-0 lg:flex-row lg:items-center lg:gap-2';

function Stat({ label, value, hint, className = '' }) {
  return (
    <div className={`rounded-lg border border-port-border bg-port-card px-3 py-2 min-w-0${className ? ` ${className}` : ''}`}>
      <div className="text-xl font-bold text-white">{value ?? '—'}</div>
      <div className="text-xs font-medium text-gray-300">{label}</div>
      {hint && <div className="text-[11px] text-gray-500 truncate">{hint}</div>}
    </div>
  );
}

function ClearFiltersButton({ onClick }) {
  return (
    <button type="button" onClick={onClick} className="inline-flex min-h-[44px] pointer-coarse:min-h-11 sm:min-h-0 items-center text-xs text-port-accent hover:underline">
      Clear filters
    </button>
  );
}

function CatalogView({ catalog, error, onRetry, retrying }) {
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
      && (!needle || `${operation.method} ${operation.path} ${operation.summary} ${operation.domain}`.toLowerCase().includes(needle)));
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

  return (
    <div className="p-3 sm:p-4 space-y-4 max-w-[1500px] mx-auto">
      <div className="grid grid-cols-2 md:grid-cols-5 gap-2">
        <Stat label="HTTP operations" value={catalog.stats.operations} hint={`${catalog.stats.sourceFiles} route files`} />
        <Stat label="Domains" value={catalog.stats.domains} hint={`${catalog.stats.mounts} mounts`} />
        <Stat label="Modeled" value={catalog.stats.modeled} hint="Detailed schemas" />
        <Stat label="Generated" value={catalog.stats.generated} hint="Discoverable inventory" />
        <Stat className="col-span-2 md:col-span-1" label="Spec version" value="3.1" hint="OpenAPI" />
      </div>

      <div className="rounded-xl border border-port-border bg-port-card p-3 space-y-3">
        <div className="flex flex-col lg:flex-row lg:items-center gap-2">
          <label className="relative w-full min-w-0 flex-1">
            <span className="sr-only">Search API operations</span>
            <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-500" />
            <input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search method, path, summary, or domain"
              className={FILTER_INPUT_CLASS}
            />
          </label>
          <label className={FILTER_FIELD_CLASS}>
            <span>Method</span>
            <select value={method} onChange={(event) => setMethod(event.target.value)} className={FILTER_SELECT_CLASS}>
              <option value="all">All</option>
              {['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map((value) => <option key={value}>{value}</option>)}
            </select>
          </label>
          <label className={FILTER_FIELD_CLASS}>
            <span>Domain</span>
            <select value={domain} onChange={(event) => setDomain(event.target.value)} className={`${FILTER_SELECT_CLASS} lg:max-w-52`}>
              <option value="all">All domains</option>
              {catalog.domains.map((value) => <option key={value.id} value={value.id}>{value.label} ({value.operations})</option>)}
            </select>
          </label>
          <label className={FILTER_FIELD_CLASS}>
            <span>Contract</span>
            <select value={coverage} onChange={(event) => setCoverage(event.target.value)} className={FILTER_SELECT_CLASS}>
              <option value="all">All</option>
              <option value="modeled">Modeled</option>
              <option value="generated">Generated</option>
            </select>
          </label>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-gray-500">
          <span>{formatCount(filtered.length)} matching operations</span>
          <div className="flex flex-wrap items-center gap-3">
            {filtersActive && <ClearFiltersButton onClick={clearFilters} />}
            <Link to="/settings/api-access" className="text-port-accent hover:underline">Configure external access</Link>
            <a href="/api/api-docs/internal/openapi.json" target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-port-accent hover:underline">
              Open JSON <ExternalLink size={11} />
            </a>
          </div>
        </div>
      </div>

      <div className="rounded-xl border border-port-border overflow-hidden">
        <div className="divide-y divide-port-border">
          {visible.map((operation) => (
            <div key={`${operation.method}-${operation.path}`} className="bg-port-card px-3 py-2.5 hover:bg-port-border/20">
              <div className="flex items-start gap-2">
                <span className={`mt-0.5 w-16 shrink-0 rounded border px-1.5 py-0.5 text-center text-[11px] font-bold ${METHOD_STYLE[operation.method] || 'text-gray-300 border-port-border'}`}>
                  {operation.method}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <code className="text-sm text-white break-all">{operation.path}</code>
                    <span className="rounded bg-port-bg px-1.5 py-0.5 text-[10px] text-gray-400">{operation.domainLabel}</span>
                    <span className={`rounded px-1.5 py-0.5 text-[10px] ${operation.contractStatus === 'modeled' ? 'bg-port-success/10 text-port-success' : 'bg-port-warning/10 text-port-warning'}`}>
                      {operation.contractStatus}
                    </span>
                    <span className="rounded bg-port-bg px-1.5 py-0.5 text-[10px] text-gray-400">{operation.sideEffect}</span>
                  </div>
                  <p className="mt-1 text-xs text-gray-500">{operation.summary} · {operation.access}</p>
                </div>
                <button type="button" onClick={() => copyToClipboard(`${operation.method} ${operation.path}`, 'Operation copied')} className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1.5 text-gray-500 hover:text-white" aria-label={`Copy ${operation.method} ${operation.path}`}>
                  <Copy size={13} />
                </button>
              </div>
            </div>
          ))}
          {filtered.length === 0 && (
            <div className="bg-port-card p-8 text-center text-sm text-gray-500">
              <p>No operations match these filters.</p>
              {filtersActive && <div className="mt-3 flex justify-center"><ClearFiltersButton onClick={clearFilters} /></div>}
            </div>
          )}
        </div>
      </div>
      {remaining > 0 && (
        <button type="button" onClick={showMore} className="block mx-auto rounded-lg border border-port-border bg-port-card px-4 py-2 text-sm text-white hover:border-port-accent">
          Show {Math.min(PAGE_SIZE, remaining)} more
        </button>
      )}
    </div>
  );
}

function RestReferenceView({ catalog, catalogError, onRetryCatalog, retryingCatalog }) {
  const [surface, setSurface] = useState('internal');
  const [publicSpec, setPublicSpec] = useState(null);
  const [publicError, setPublicError] = useState('');
  const [publicRetrying, setPublicRetrying] = useState(false);
  const [publicRetryCount, setPublicRetryCount] = useState(0);
  const [query, setQuery] = useState('');
  const [method, setMethod] = useState('all');
  const publicRequestIdRef = useRef(0);
  const lastSurfaceRef = useRef(surface);
  const specPath = surface === 'internal' ? '/api/api-docs/internal/openapi.json' : '/api/api-docs/openapi.json';

  useEffect(() => {
    const surfaceChanged = lastSurfaceRef.current !== surface;
    lastSurfaceRef.current = surface;
    if (surface !== 'public') {
      setPublicRetrying(false);
      return undefined;
    }
    let cancelled = false;
    const requestId = ++publicRequestIdRef.current;
    if (surfaceChanged) {
      setPublicSpec(null);
      setPublicError('');
      setPublicRetrying(false);
    }
    getOpenApiSpec({ silent: true })
      .then((value) => {
        if (cancelled || requestId !== publicRequestIdRef.current) return;
        setPublicSpec(value);
        setPublicError('');
        setPublicRetrying(false);
      })
      .catch((err) => {
        if (cancelled || requestId !== publicRequestIdRef.current) return;
        setPublicError(err?.message || 'Could not load OpenAPI spec.');
        setPublicRetrying(false);
      });
    return () => { cancelled = true; };
  }, [surface, publicRetryCount]);

  const retryPublic = () => {
    if (publicRetrying) return;
    setPublicRetrying(true);
    setPublicRetryCount((count) => count + 1);
  };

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
          <div className="text-sm font-medium text-white">{isInternal ? 'Complete internal surface' : 'Currently exposed public surface'}</div>
          <div className="text-xs text-gray-500">Read-only OpenAPI inventory; request execution stays off this tab.</div>
        </div>
        <div role="group" aria-label="REST API surface" className="flex rounded-lg border border-port-border p-0.5">
          {['internal', 'public'].map((value) => (
            <button key={value} type="button" aria-pressed={surface === value} onClick={() => setSurface(value)} className={`rounded-md px-3 py-1.5 text-xs ${surface === value ? 'bg-port-accent text-port-on-accent' : 'text-gray-400 hover:text-white'}`}>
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
              <Stat label="OpenAPI" value={isInternal ? '3.1' : (publicSpec?.openapi || '—')} hint={isInternal ? 'PortOS Internal' : (publicSpec?.info?.title || 'PortOS')} />
              <Stat label="Spec version" value={isInternal ? (catalog?.stats?.specVersion || '—') : (publicSpec?.info?.version || '—')} hint={isInternal ? 'Internal surface' : 'Exposed surface'} />
            </div>
            <div className="rounded-xl border border-port-border bg-port-card p-3 space-y-3">
              <div className="flex flex-col lg:flex-row lg:items-center gap-2">
                <label className="relative w-full min-w-0 flex-1">
                  <span className="sr-only">Search OpenAPI operations</span>
                  <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-500" />
                  <input
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    placeholder="Search method, path, summary, or tag"
                    className={FILTER_INPUT_CLASS}
                  />
                </label>
                <label className={FILTER_FIELD_CLASS}>
                  <span>Method</span>
                  <select value={method} onChange={(event) => setMethod(event.target.value)} className={FILTER_SELECT_CLASS}>
                    <option value="all">All</option>
                    {HTTP_METHODS.map((value) => <option key={value}>{value}</option>)}
                  </select>
                </label>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-gray-500">
                <span>{formatCount(filtered.length)} matching operations</span>
                <div className="flex flex-wrap items-center gap-3">
                  {filtersActive && <ClearFiltersButton onClick={clearFilters} />}
                  <a href={specPath} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-port-accent hover:underline">
                    Open JSON <ExternalLink size={11} />
                  </a>
                </div>
              </div>
            </div>
            <div className="rounded-xl border border-port-border overflow-hidden">
              <div className="divide-y divide-port-border">
                {visible.map((operation) => (
                  <div key={`${operation.method}-${operation.path}`} className="bg-port-card px-3 py-2.5 hover:bg-port-border/20">
                    <div className="flex items-start gap-2">
                      <span className={`mt-0.5 w-16 shrink-0 rounded border px-1.5 py-0.5 text-center text-[11px] font-bold ${METHOD_STYLE[operation.method] || 'text-gray-300 border-port-border'}`}>
                        {operation.method}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                          <code className="text-sm text-white break-all">{operation.path}</code>
                          {operation.tags.map((tag) => (
                            <span key={tag} className="rounded bg-port-bg px-1.5 py-0.5 text-[10px] text-gray-400">{tag}</span>
                          ))}
                        </div>
                        {operation.summary && <p className="mt-1 text-xs text-gray-500">{operation.summary}</p>}
                      </div>
                      <button type="button" onClick={() => copyToClipboard(`${operation.method} ${operation.path}`, 'Operation copied')} className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1.5 text-gray-500 hover:text-white" aria-label={`Copy ${operation.method} ${operation.path}`}>
                        <Copy size={13} />
                      </button>
                    </div>
                  </div>
                ))}
                {filtered.length === 0 && (
                  <div className="bg-port-card p-8 text-center text-sm text-gray-500">
                    <p>No operations match these filters.</p>
                    {filtersActive && <div className="mt-3 flex justify-center"><ClearFiltersButton onClick={clearFilters} /></div>}
                  </div>
                )}
              </div>
            </div>
            {remaining > 0 && (
              <button type="button" onClick={showMore} className="block mx-auto rounded-lg border border-port-border bg-port-card px-4 py-2 text-sm text-white hover:border-port-accent">
                Show {Math.min(PAGE_SIZE, remaining)} more
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function EventCatalogView() {
  const [catalog, setCatalog] = useState(null);
  const [error, setError] = useState('');
  const [retrying, setRetrying] = useState(false);
  const [retryCount, setRetryCount] = useState(0);
  const [query, setQuery] = useState('');
  const [direction, setDirection] = useState('all');
  const [domain, setDomain] = useState('all');
  const [coverage, setCoverage] = useState('all');
  const requestIdRef = useRef(0);

  useEffect(() => {
    let cancelled = false;
    const requestId = ++requestIdRef.current;
    getSocketEventCatalog({ silent: true })
      .then((value) => {
        if (cancelled || requestId !== requestIdRef.current) return;
        setCatalog(value);
        setError('');
        setRetrying(false);
      })
      .catch((err) => {
        if (cancelled || requestId !== requestIdRef.current) return;
        setError(err?.message || 'Could not load event catalog.');
        setRetrying(false);
      });
    return () => { cancelled = true; };
  }, [retryCount]);

  const retry = () => {
    if (retrying) return;
    setRetrying(true);
    setRetryCount((count) => count + 1);
  };

  const events = useMemo(() => {
    if (!catalog?.events) return [];
    const needle = query.trim().toLowerCase();
    return catalog.events.filter((event) =>
      (direction === 'all' || event.directions.includes(direction))
      && (domain === 'all' || event.domain === domain)
      && (coverage === 'all' || event.contractStatus === coverage)
      && (!needle || `${event.event} ${event.summary} ${event.domain}`.toLowerCase().includes(needle)));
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

  return (
    <div className="p-3 sm:p-4 space-y-4 max-w-[1500px] mx-auto">
      <div className="grid grid-cols-2 md:grid-cols-5 gap-2">
        <Stat label="Socket.IO events" value={catalog.stats.events} hint={`${catalog.stats.sourceFiles} source files`} />
        <Stat label="Client → server" value={catalog.stats.clientToServer} hint="Commands and subscriptions" />
        <Stat label="Server → client" value={catalog.stats.serverToClient} hint="Progress and live state" />
        <Stat label="Modeled payloads" value={catalog.stats.modeled} hint="Runtime-backed schemas" />
        <Stat className="col-span-2 md:col-span-1" label="Spec version" value="3.0" hint="AsyncAPI" />
      </div>

      <div className="rounded-xl border border-port-border bg-port-card p-3 space-y-3">
        <div className="flex flex-col lg:flex-row lg:items-center gap-2">
          <label className="relative w-full min-w-0 flex-1">
            <span className="sr-only">Search Socket.IO events</span>
            <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-500" />
            <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search event, summary, or domain" className={FILTER_INPUT_CLASS} />
          </label>
          <label className={FILTER_FIELD_CLASS}>
            <span>Direction</span>
            <select value={direction} onChange={(event) => setDirection(event.target.value)} className={FILTER_SELECT_CLASS}>
              <option value="all">All</option>
              <option value="client-to-server">Client → server</option>
              <option value="server-to-client">Server → client</option>
            </select>
          </label>
          <label className={FILTER_FIELD_CLASS}>
            <span>Domain</span>
            <select value={domain} onChange={(event) => setDomain(event.target.value)} className={`${FILTER_SELECT_CLASS} lg:max-w-52`}>
              <option value="all">All domains</option>
              {catalog.domains.map((value) => <option key={value.id} value={value.id}>{value.label} ({value.events})</option>)}
            </select>
          </label>
          <label className={FILTER_FIELD_CLASS}>
            <span>Contract</span>
            <select value={coverage} onChange={(event) => setCoverage(event.target.value)} className={FILTER_SELECT_CLASS}>
              <option value="all">All</option>
              <option value="modeled">Modeled</option>
              <option value="generated">Generated</option>
            </select>
          </label>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-gray-500">
          <span>{formatCount(events.length)} matching events</span>
          <div className="flex flex-wrap items-center gap-3">
            {filtersActive && <ClearFiltersButton onClick={clearFilters} />}
            <a href="/api/api-docs/asyncapi.json" target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-port-accent hover:underline">Open AsyncAPI JSON <ExternalLink size={11} /></a>
          </div>
        </div>
      </div>

      <div className="rounded-xl border border-port-border overflow-hidden divide-y divide-port-border">
        {visibleEvents.map((event) => (
          <div key={event.event} className="bg-port-card px-3 py-3 hover:bg-port-border/20">
            <div className="flex items-start gap-3">
              <RadioTower size={15} className="mt-1 shrink-0 text-port-accent" />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <code className="text-sm text-white break-all">{event.event}</code>
                  {event.directions.map((value) => <span key={value} className="rounded bg-port-bg px-1.5 py-0.5 text-[10px] text-gray-400">{value === 'client-to-server' ? 'client → server' : 'server → client'}</span>)}
                  <span className={`rounded px-1.5 py-0.5 text-[10px] ${event.contractStatus === 'modeled' ? 'bg-port-success/10 text-port-success' : 'bg-port-warning/10 text-port-warning'}`}>{event.contractStatus}</span>
                </div>
                <p className="mt-1 text-xs text-gray-500">{event.summary} · {event.domainLabel}</p>
                {Object.keys(event.payloadSchemas).length > 0 && (
                  <details className="mt-2 text-xs text-gray-500">
                    <summary className="cursor-pointer">Payload schema</summary>
                    <pre className="mt-2 overflow-x-auto rounded border border-port-border bg-port-bg p-3 text-[11px] text-gray-300">{JSON.stringify(event.payloadSchemas, null, 2)}</pre>
                  </details>
                )}
              </div>
              <button type="button" onClick={() => copyToClipboard(event.event, 'Event copied')} className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1.5 text-gray-500 hover:text-white" aria-label={`Copy ${event.event}`}><Copy size={13} /></button>
            </div>
          </div>
        ))}
        {events.length === 0 && (
          <div className="bg-port-card p-8 text-center text-sm text-gray-500">
            <p>No events match these filters.</p>
            {filtersActive && <div className="mt-3 flex justify-center"><ClearFiltersButton onClick={clearFilters} /></div>}
          </div>
        )}
      </div>
      {remainingEvents > 0 && (
        <button type="button" onClick={showMoreEvents} className="block mx-auto rounded-lg border border-port-border bg-port-card px-4 py-2 text-sm text-white hover:border-port-accent">
          Show {Math.min(PAGE_SIZE, remainingEvents)} more
        </button>
      )}
    </div>
  );
}

function AgentToolsView() {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [retrying, setRetrying] = useState(false);
  const [retryCount, setRetryCount] = useState(0);
  const [query, setQuery] = useState('');
  const [grant, setGrant] = useState('all');
  const [scope, setScope] = useState('all');
  const requestIdRef = useRef(0);

  useEffect(() => {
    let cancelled = false;
    const requestId = ++requestIdRef.current;
    Promise.all([
      getCosToolCatalog({ scope: 'mind', silent: true }),
      getCosToolCatalog({ scope: 'agent', silent: true }),
      getPersistentMindTools({ silent: true }),
      getSettings({ silent: true }),
    ]).then(([catalog, agentCatalog, authority, settings]) => {
      if (cancelled || requestId !== requestIdRef.current) return;
      setData({ catalog, agentCatalog, authority, agentContext: settings.agentContext || {} });
      setError('');
      setRetrying(false);
    }).catch((err) => {
      if (cancelled || requestId !== requestIdRef.current) return;
      setError(err?.message || 'Could not load agent tools.');
      setRetrying(false);
    });
    return () => { cancelled = true; };
  }, [retryCount]);

  const retry = () => {
    if (retrying) return;
    setRetrying(true);
    setRetryCount((count) => count + 1);
  };

  const filteredTools = useMemo(() => {
    const tools = data?.catalog?.tools;
    if (!Array.isArray(tools)) return [];
    const agentTools = Array.isArray(data?.agentCatalog?.tools) ? data.agentCatalog.tools : [];
    const agentNames = new Set(agentTools.map((tool) => tool.name));
    const needle = query.trim().toLowerCase();
    return tools.filter((tool) => {
      const granted = Boolean(tool.granted);
      if (grant === 'granted' && !granted) return false;
      if (grant === 'disabled' && granted) return false;
      const toolScope = agentNames.has(tool.name) ? 'mcp' : 'mind-only';
      if (scope !== 'all' && toolScope !== scope) return false;
      if (!needle) return true;
      return `${tool.name || ''} ${tool.providerName || ''} ${tool.description || ''}`.toLowerCase().includes(needle);
    });
  }, [data, grant, query, scope]);
  const filtersActive = query !== '' || grant !== 'all' || scope !== 'all';
  const clearFilters = () => {
    setQuery('');
    setGrant('all');
    setScope('all');
  };

  if (error) return <LoadFailedState title="Agent tool catalog unavailable" hint={error} onRetry={retry} retrying={retrying} />;
  if (!data) {
    return (
      <StackedCardsSkeleton
        label="Loading agent tools"
        cards={4}
        className="p-3 sm:p-4 max-w-5xl mx-auto"
      />
    );
  }

  const { catalog, agentCatalog, authority, agentContext } = data;
  const agentToolsByName = new Map(agentCatalog.tools.map((tool) => [tool.name, tool]));

  return (
    <div className="p-3 sm:p-4 space-y-4 max-w-5xl mx-auto">
      <div className="rounded-xl border border-port-border bg-port-card p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="flex items-center gap-2 text-white"><Bot size={18} /><h2 className="font-semibold">Semantic tool catalog</h2></div>
            <p className="mt-1 text-sm text-gray-500">{catalog.stats.total} governed actions adapt PortOS services without exposing a raw HTTP proxy.</p>
          </div>
          <div className="flex flex-wrap gap-2 text-xs">
            {['portos', 'openai', 'anthropic', 'mcp'].map((format) => (
              <a key={format} href={`/api/cos/tools?scope=mind&format=${format}`} target="_blank" rel="noreferrer" className="rounded border border-port-border px-2 py-1 text-port-accent hover:border-port-accent">
                {format}
              </a>
            ))}
          </div>
        </div>
      </div>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        <div className="rounded-xl border border-port-border bg-port-card p-4">
          <h3 className="text-sm font-medium text-white">Persistent Mind adapter</h3>
          <p className="mt-1 text-xs text-gray-500">Process-local multi-round tool loop. {catalog.stats.granted} of {catalog.stats.total} actions granted.</p>
          <Link to="/cos/mind?panel=tools" className="mt-2 inline-flex items-center gap-1 text-xs text-port-accent hover:underline">Configure Mind grants <ExternalLink size={11} /></Link>
        </div>
        <div className="rounded-xl border border-port-border bg-port-card p-4">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-medium text-white">Agent Tools (MCP)</h3>
            <span className={`rounded px-1.5 py-0.5 text-[10px] ${agentContext.enabled ? 'bg-port-success/10 text-port-success' : 'bg-port-bg text-gray-500'}`}>{agentContext.enabled ? 'enabled' : 'disabled'}</span>
          </div>
          <p className="mt-1 text-xs text-gray-500">Loopback-only Streamable HTTP. {agentCatalog.stats.granted} of {agentCatalog.stats.total} semantic actions granted, plus bounded context tools.</p>
          <div className="mt-2 flex flex-wrap gap-3 text-xs">
            <Link to="/settings/api-access" className="text-port-accent hover:underline">Configure MCP grants</Link>
            <a href="/api/agent-context/manifest" target="_blank" rel="noreferrer" className="text-port-accent hover:underline">Open manifest</a>
          </div>
        </div>
      </div>
      <div className="rounded-xl border border-port-border bg-port-card p-3 space-y-3">
        <div className="flex flex-col lg:flex-row lg:items-center gap-2">
          <label className="relative w-full min-w-0 flex-1">
            <span className="sr-only">Search agent tools</span>
            <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-500" />
            <input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search name, provider, or description"
              className={FILTER_INPUT_CLASS}
            />
          </label>
          <label className={FILTER_FIELD_CLASS}>
            <span>Grant</span>
            <select value={grant} onChange={(event) => setGrant(event.target.value)} className={FILTER_SELECT_CLASS}>
              <option value="all">All</option>
              <option value="granted">Granted</option>
              <option value="disabled">Disabled</option>
            </select>
          </label>
          <label className={FILTER_FIELD_CLASS}>
            <span>Scope</span>
            <select value={scope} onChange={(event) => setScope(event.target.value)} className={FILTER_SELECT_CLASS}>
              <option value="all">All</option>
              <option value="mind-only">Mind-only</option>
              <option value="mcp">MCP</option>
            </select>
          </label>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-gray-500">
          <span>{formatCount(filteredTools.length)} matching tools</span>
          {filtersActive && <ClearFiltersButton onClick={clearFilters} />}
        </div>
      </div>
      {filteredTools.map((tool) => (
        <div key={tool.name} className="rounded-xl border border-port-border bg-port-card p-4 space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <code className="text-port-accent">{tool.name}</code>
            <span className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-xs ${tool.granted ? 'bg-port-success/10 text-port-success' : 'bg-port-bg text-gray-500'}`}>
              {tool.granted && <CheckCircle2 size={11} />}Mind: {tool.granted ? 'granted' : 'disabled'}
            </span>
            {agentToolsByName.has(tool.name) ? (
              <span className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-xs ${agentToolsByName.get(tool.name).granted ? 'bg-port-success/10 text-port-success' : 'bg-port-bg text-gray-500'}`}>
                {agentToolsByName.get(tool.name).granted && <CheckCircle2 size={11} />}Agent Tools: {agentToolsByName.get(tool.name).granted ? 'granted' : 'disabled'}
              </span>
            ) : <span className="rounded bg-port-bg px-2 py-0.5 text-xs text-gray-500">Mind-only</span>}
            <span className="rounded bg-port-bg px-2 py-0.5 text-xs text-gray-500">{tool.policy.sideEffect}</span>
            <span className="rounded bg-port-bg px-2 py-0.5 text-xs text-gray-500">{tool.providerName}</span>
          </div>
          <p className="text-sm text-gray-400">{tool.description}</p>
          {tool.recipe && (
            <div className="rounded border border-port-border bg-port-bg p-2 text-xs text-gray-400">
              <p>Saved recipe · Persistent Mind library · revision {tool.recipe.revision}</p>
              <p className="mt-1">Read actions: {tool.recipe.underlyingTools?.join(', ') || 'unavailable'}</p>
              {!tool.granted && tool.recipe.disabledReason && <p className="mt-1 text-port-warning">Mind: {tool.recipe.disabledReason}</p>}
              {agentToolsByName.get(tool.name)?.granted === false && agentToolsByName.get(tool.name)?.recipe?.disabledReason && (
                <p className="mt-1 text-port-warning">Agent Tools: {agentToolsByName.get(tool.name).recipe.disabledReason}</p>
              )}
            </div>
          )}
          <details className="text-xs text-gray-500">
            <summary className="cursor-pointer">Input contract</summary>
            <pre className="mt-2 overflow-x-auto rounded border border-port-border bg-port-bg p-3 text-[11px] text-gray-300">{JSON.stringify(tool.input_schema, null, 2)}</pre>
          </details>
        </div>
      ))}
      {filteredTools.length === 0 && (
        <div className="rounded-xl border border-port-border bg-port-card p-8 text-center text-sm text-gray-500">
          <p>No tools match these filters.</p>
          {filtersActive && <div className="mt-3 flex justify-center"><ClearFiltersButton onClick={clearFilters} /></div>}
        </div>
      )}
      <div className="rounded-xl border border-port-warning/30 bg-port-warning/5 p-4">
        <h3 className="text-sm font-medium text-port-warning">Hard boundaries</h3>
        <ul className="mt-2 list-disc pl-5 text-xs text-gray-400 space-y-1">
          {authority.boundaries.map((boundary) => <li key={boundary}>{boundary}</li>)}
        </ul>
      </div>
      <Link to="/cos/mind?panel=tools" className="inline-flex items-center gap-1 text-sm text-port-accent hover:underline">Configure Mind Tools <ExternalLink size={13} /></Link>
    </div>
  );
}

export default function ApiExplorer() {
  const { tab = 'catalog' } = useParams();
  const [apiCatalog, setApiCatalog] = useState(null);
  const [apiCatalogError, setApiCatalogError] = useState('');
  const [apiCatalogRetrying, setApiCatalogRetrying] = useState(false);
  const [catalogRetryCount, setCatalogRetryCount] = useState(0);
  const apiCatalogRequestedRef = useRef(false);
  const catalogRequestIdRef = useRef(0);
  const mountedRef = useMounted();
  const needsCatalog = tab === 'catalog' || tab === 'rest';
  const needsCatalogRef = useRef(needsCatalog);
  needsCatalogRef.current = needsCatalog;

  useEffect(() => {
    if (!needsCatalog) {
      setApiCatalogError('');
      setApiCatalogRetrying(false);
      return;
    }
    if (apiCatalogRequestedRef.current) return;
    const requestId = ++catalogRequestIdRef.current;
    apiCatalogRequestedRef.current = true;
    getApiCatalog({ silent: true })
      .then((value) => {
        if (!mountedRef.current || requestId !== catalogRequestIdRef.current) return;
        setApiCatalog(value);
        setApiCatalogError('');
        setApiCatalogRetrying(false);
      })
      .catch((err) => {
        if (requestId === catalogRequestIdRef.current) apiCatalogRequestedRef.current = false;
        if (!mountedRef.current || requestId !== catalogRequestIdRef.current) return;
        if (needsCatalogRef.current) {
          setApiCatalogError(err?.message || 'Could not load API catalog.');
        }
        setApiCatalogRetrying(false);
      });
  }, [needsCatalog, catalogRetryCount]);

  const retryCatalog = () => {
    if (apiCatalogRetrying) return;
    apiCatalogRequestedRef.current = false;
    setApiCatalogRetrying(true);
    setCatalogRetryCount((count) => count + 1);
  };

  if (!VALID_TABS.has(tab)) return <Navigate to="/api-reference/catalog" replace />;

  // RouteTabsHeader passes no `controlsIdPrefix` (route tabs navigate, they
  // don't reveal a sibling panel already in the DOM — see its own comment), so
  // the panel names itself with its own heading rather than an `aria-labelledby`
  // borrowed from a tab id that doesn't exist (#7420).
  const activeTabLabel = TABS.find((t) => t.id === tab)?.label;

  return (
    <div className="h-full min-h-0 flex flex-col bg-port-bg">
      <PageHeader
        icon={Braces}
        title="API Explorer"
        subtitle="PortOS HTTP, event, and semantic agent contracts"
        actions={<Link to="/settings/api-access" className="inline-flex min-h-[44px] pointer-coarse:min-h-11 sm:min-h-0 items-center text-xs text-port-accent hover:underline">API access settings</Link>}
      />
      <RouteTabsHeader tabs={TABS} activeTab={tab} ariaLabel="API Explorer sections" />
      <TabPanel tabId={tab} isolate={false} aria-labelledby="api-explorer-panel-heading" className="min-h-0 flex-1 overflow-auto">
        <h2 id="api-explorer-panel-heading" className="sr-only">{activeTabLabel}</h2>
        <TabbedSectionOutlet label={activeTabLabel || tab} resetKey={tab}>
          {tab === 'catalog' && (
            <CatalogView
              catalog={apiCatalog}
              error={apiCatalogError}
              onRetry={retryCatalog}
              retrying={apiCatalogRetrying}
            />
          )}
          {tab === 'rest' && (
            <RestReferenceView
              catalog={apiCatalog}
              catalogError={apiCatalogError}
              onRetryCatalog={retryCatalog}
              retryingCatalog={apiCatalogRetrying}
            />
          )}
          {tab === 'events' && <EventCatalogView />}
          {tab === 'tools' && <AgentToolsView />}
        </TabbedSectionOutlet>
      </TabPanel>
    </div>
  );
}
