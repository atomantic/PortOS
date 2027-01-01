import { useMemo, useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { Bot, CheckCircle2, ExternalLink } from '../icons';
import LoadFailedState from '../ui/LoadFailedState';
import { StackedCardsSkeleton } from '../ui/TabSkeleton';
import { getSettings } from '../../services/apiSystem.js';
import { getCosToolCatalog, getPersistentMindTools } from '../../services/apiAgents.js';
import CatalogListShell from './CatalogListShell';
import useCatalogFetch from './useCatalogFetch';
import { PAGE_SIZE, usePagedList } from './apiExplorerUtils';

const GRANT_OPTIONS = [
  { value: 'all', label: 'All' },
  { value: 'granted', label: 'Granted' },
  { value: 'disabled', label: 'Disabled' },
];

const SCOPE_OPTIONS = [
  { value: 'all', label: 'All' },
  { value: 'mind-only', label: 'Mind-only' },
  { value: 'mcp', label: 'MCP' },
];

function fetchAgentTools() {
  return Promise.all([
    getCosToolCatalog({ scope: 'mind', silent: true }),
    getCosToolCatalog({ scope: 'agent', silent: true }),
    getPersistentMindTools({ silent: true }),
    getSettings({ silent: true }),
  ]).then(([catalog, agentCatalog, authority, settings]) => ({
    catalog,
    agentCatalog,
    authority,
    agentContext: settings.agentContext || {},
  }));
}

export default function AgentToolsView() {
  const { data, error, retrying, retry } = useCatalogFetch(fetchAgentTools, {
    fallbackError: 'Could not load agent tools.',
  });

  const [query, setQuery] = useState('');
  const [grant, setGrant] = useState('all');
  const [scope, setScope] = useState('all');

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

  const { visible: visibleTools, remaining: remainingTools, showMore: showMoreTools } = usePagedList(
    filteredTools,
    PAGE_SIZE,
    `${grant}|${scope}|${query}`,
  );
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
  const filters = [
    { label: 'Grant', value: grant, onChange: setGrant, options: GRANT_OPTIONS },
    { label: 'Scope', value: scope, onChange: setScope, options: SCOPE_OPTIONS },
  ];

  return (
    <div className="p-3 sm:p-4 space-y-4 max-w-5xl mx-auto">
      <div className="rounded-xl border border-port-border bg-port-card p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="flex items-center gap-2 text-port-text"><Bot size={18} /><h2 className="font-semibold">Semantic tool catalog</h2></div>
            <p className="mt-1 text-sm text-port-text-muted">{catalog.stats.total} governed actions adapt PortOS services without exposing a raw HTTP proxy.</p>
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
          <h3 className="text-sm font-medium text-port-text">Persistent Mind adapter</h3>
          <p className="mt-1 text-xs text-port-text-muted">Process-local multi-round tool loop. {catalog.stats.granted} of {catalog.stats.total} actions granted.</p>
          <Link to="/cos/mind?panel=tools" className="mt-2 inline-flex items-center gap-1 text-xs text-port-accent hover:underline">Configure Mind grants <ExternalLink size={11} /></Link>
        </div>
        <div className="rounded-xl border border-port-border bg-port-card p-4">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-medium text-port-text">Agent Tools (MCP)</h3>
            <span className={`rounded px-1.5 py-0.5 text-[10px] ${agentContext.enabled ? 'bg-port-success/10 text-port-success' : 'bg-port-bg text-port-text-muted'}`}>{agentContext.enabled ? 'enabled' : 'disabled'}</span>
          </div>
          <p className="mt-1 text-xs text-port-text-muted">Loopback-only Streamable HTTP. {agentCatalog.stats.granted} of {agentCatalog.stats.total} semantic actions granted, plus bounded context tools.</p>
          <div className="mt-2 flex flex-wrap gap-3 text-xs">
            <Link to="/settings/api-access" className="text-port-accent hover:underline">Configure MCP grants</Link>
            <a href="/api/agent-context/manifest" target="_blank" rel="noreferrer" className="text-port-accent hover:underline">Open manifest</a>
          </div>
        </div>
      </div>

      <CatalogListShell
        searchLabel="Search agent tools"
        searchPlaceholder="Search name, provider, or description"
        query={query}
        onQueryChange={setQuery}
        filters={filters}
        totalCount={filteredTools.length}
        countLabel="matching tools"
        filtersActive={filtersActive}
        onClearFilters={clearFilters}
        emptyMessage="No tools match these filters."
        unfilteredEmptyMessage="No agent tools are available."
        remaining={remainingTools}
        onShowMore={showMoreTools}
        layout="cards"
      >
        {visibleTools.map((tool) => (
          <div key={tool.name} className="rounded-xl border border-port-border bg-port-card p-4 space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <code className="text-port-accent">{tool.name}</code>
              <span className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-xs ${tool.granted ? 'bg-port-success/10 text-port-success' : 'bg-port-bg text-port-text-muted'}`}>
                {tool.granted && <CheckCircle2 size={11} />}Mind: {tool.granted ? 'granted' : 'disabled'}
              </span>
              {agentToolsByName.has(tool.name) ? (
                <span className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-xs ${agentToolsByName.get(tool.name).granted ? 'bg-port-success/10 text-port-success' : 'bg-port-bg text-port-text-muted'}`}>
                  {agentToolsByName.get(tool.name).granted && <CheckCircle2 size={11} />}Agent Tools: {agentToolsByName.get(tool.name).granted ? 'granted' : 'disabled'}
                </span>
              ) : <span className="rounded bg-port-bg px-2 py-0.5 text-xs text-port-text-muted">Mind-only</span>}
              <span className="rounded bg-port-bg px-2 py-0.5 text-xs text-port-text-muted">{tool.policy.sideEffect}</span>
              <span className="rounded bg-port-bg px-2 py-0.5 text-xs text-port-text-muted">{tool.providerName}</span>
            </div>
            <p className="text-sm text-port-text-muted">{tool.description}</p>
            {tool.recipe && (
              <div className="rounded border border-port-border bg-port-bg p-2 text-xs text-port-text-muted">
                <p>Saved recipe · Persistent Mind library · revision {tool.recipe.revision}</p>
                <p className="mt-1">Read actions: {tool.recipe.underlyingTools?.join(', ') || 'unavailable'}</p>
                {!tool.granted && tool.recipe.disabledReason && <p className="mt-1 text-port-warning">Mind: {tool.recipe.disabledReason}</p>}
                {agentToolsByName.get(tool.name)?.granted === false && agentToolsByName.get(tool.name)?.recipe?.disabledReason && (
                  <p className="mt-1 text-port-warning">Agent Tools: {agentToolsByName.get(tool.name).recipe.disabledReason}</p>
                )}
              </div>
            )}
            <details className="text-xs text-port-text-muted">
              <summary className="cursor-pointer">Input contract</summary>
              <pre className="mt-2 overflow-x-auto rounded border border-port-border bg-port-bg p-3 text-[11px] text-port-text">{JSON.stringify(tool.input_schema, null, 2)}</pre>
            </details>
          </div>
        ))}
      </CatalogListShell>

      <div className="rounded-xl border border-port-warning/30 bg-port-warning/5 p-4">
        <h3 className="text-sm font-medium text-port-warning">Hard boundaries</h3>
        <ul className="mt-2 list-disc pl-5 text-xs text-port-text-muted space-y-1">
          {authority.boundaries.map((boundary) => <li key={boundary}>{boundary}</li>)}
        </ul>
      </div>
      <Link to="/cos/mind?panel=tools" className="inline-flex items-center gap-1 text-sm text-port-accent hover:underline">Configure Mind Tools <ExternalLink size={13} /></Link>
    </div>
  );
}
