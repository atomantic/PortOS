import { useState, useEffect, useCallback, useRef } from 'react';
import { Navigate, useLocation, useNavigate, useParams, useSearchParams } from '../lib/router/index.js';
import PageHeader from '../components/PageHeader';
import PageLayout from '../components/PageLayout';
import { History, ScrollText, Terminal, Trash2 } from '../components/icons';
import {
  getHistoryActions,
  getHistory,
  getHistoryStats,
  clearHistory,
  deleteHistoryEntry,
} from '../services/apiRuns.js';
import { formatTime, formatRuntime, formatDateTime } from '../lib/formatters';
import { getPageNavTabs } from '../../../server/lib/navManifest.js';
import { buildPageNavTabs } from '../lib/pageNavTabs.js';
import PageSkeleton from '../components/ui/PageSkeleton';
import LoadFailedState from '../components/ui/LoadFailedState';
import Banner from '../components/ui/Banner';
import ListLoadError from '../components/ui/ListLoadError';
import TabPills, { tabButtonId } from '../components/ui/TabPills';
import useListResource from '../hooks/useListResource.js';
import { usePagedCollection } from '../hooks/usePagedCollection.js';
import OperatorLedger from './OperatorLedger.jsx';
import useSwapFocus from '../hooks/useSwapFocus.js';

const HISTORY_TAB_PRESENTATION = {
  'operator-ledger': { icon: ScrollText },
  'process-history': { icon: Terminal },
};

const HISTORY_TABS = Object.freeze(buildPageNavTabs(getPageNavTabs('devtools-history'), HISTORY_TAB_PRESENTATION, 'History'));
const VALID_TAB_IDS = new Set(HISTORY_TABS.map((entry) => entry.id));
const PAGE_SIZE = 100;

// Ends both row buttons' names: target and full time, so repeats on one target differ.
const entryContext = (entry) =>
  `${entry.targetName ? ` for ${entry.targetName}` : ''} at ${formatDateTime(entry.timestamp)}`;

export function HistoryPage() {
  const { tab: routeTab } = useParams();
  const { hash, state } = useLocation();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();

  // Preserve legacy `?tab=operator-ledger` (and `?tab=process-history`) bookmarks
  // by redirecting cleanly onto the canonical `/devtools/history/:tab` route.
  if (!routeTab) {
    const legacyTab = searchParams.get('tab');
    if (legacyTab && VALID_TAB_IDS.has(legacyTab)) {
      const next = new URLSearchParams(searchParams);
      next.delete('tab');
      const qs = next.toString();
      return <Navigate to={`/devtools/history/${legacyTab}${qs ? `?${qs}` : ''}${hash}`} state={state} replace />;
    }
  }

  const activeTab = VALID_TAB_IDS.has(routeTab) ? routeTab : 'process-history';
  const changeTab = (nextTab) => {
    if (nextTab === activeTab) return;
    const next = new URLSearchParams(searchParams);
    next.delete('tab');
    const qs = next.toString();
    navigate(`/devtools/history/${nextTab}${qs ? `?${qs}` : ''}${hash}`);
  };

  return (
    <PageLayout
      header={<PageHeader icon={History} title="Action History" />}
      navigation={(
        <TabPills
          tabs={HISTORY_TABS}
          activeTab={activeTab}
          onChange={changeTab}
          ariaLabel="Action History"
          controlsIdPrefix="history-panel"
          className="shrink-0 px-3 sm:px-4"
        />
      )}
      bodyKey={activeTab}
      bodyProps={{
        role: 'tabpanel',
        id: `history-panel-${activeTab}`,
        'aria-labelledby': tabButtonId('history-panel', activeTab),
      }}
    >
      {activeTab === 'operator-ledger' ? <OperatorLedger /> : <ProcessHistory />}
    </PageLayout>
  );
}

function ProcessHistory() {
  const [stats, setStats] = useState(null);
  const [filter, setFilter] = useState({ action: '', success: '' });
  const [confirmingClear, setConfirmingClear] = useState(false);
  const clearRef = useSwapFocus(confirmingClear);
  const [expandedId, setExpandedId] = useState(null);
  const [deletingIds, setDeletingIds] = useState(() => new Set());
  const deletingIdsRef = useRef(new Set());
  const historyFiltered = Boolean(filter.action || filter.success);

  const fetchActions = useCallback(async () => {
    const list = await getHistoryActions({ silent: true });
    return Array.isArray(list) ? list : [];
  }, []);
  const actionsResource = useListResource(fetchActions);
  const { items: actions, state: actionsState, error: actionsError, retry: retryActions } = actionsResource;

  // Entries deleted since the next cursor was minted shift the server's
  // newest-first window down, so the next page starts that many rows earlier.
  const removedSinceCursorRef = useRef(0);
  // A filter change rebuilds fetchPage, which makes usePagedCollection restart at the first page.
  const fetchPage = useCallback(async ({ cursor, signal }) => {
    const offset = cursor ? Math.max(0, cursor.offset - removedSinceCursorRef.current) : 0;
    removedSinceCursorRef.current = 0;
    const response = await getHistory({
      limit: PAGE_SIZE,
      offset,
      action: filter.action || undefined,
      success: filter.success !== '' ? filter.success === 'true' : undefined,
      signal,
      silent: true,
    });
    if (!Array.isArray(response?.entries) || !Number.isInteger(response.total)) {
      throw new Error('Invalid history response.');
    }
    const loadedCount = offset + response.entries.length;
    return {
      items: response.entries,
      total: response.total,
      nextCursor: response.entries.length > 0 && loadedCount < response.total ? { offset: loadedCount } : null,
    };
  }, [filter]);
  const paged = usePagedCollection(fetchPage);

  const loadStats = useCallback(() => {
    getHistoryStats({ silent: true }).then(setStats).catch(() => setStats(null));
  }, []);

  useEffect(() => {
    loadStats();
  }, [loadStats]);

  const handleClear = async () => {
    const result = await clearHistory().catch(() => null);
    if (result === null) return;
    setConfirmingClear(false);
    paged.reload();
    loadStats();
  };

  const handleDelete = async (id) => {
    if (deletingIdsRef.current.has(id)) return;
    deletingIdsRef.current.add(id);
    setDeletingIds(new Set(deletingIdsRef.current));
    try {
      const result = await deleteHistoryEntry(id).catch(() => null);
      if (result === null) return;
      if (paged.items.some(entry => entry.id === id)) removedSinceCursorRef.current += 1;
      paged.setItems(items => items.filter(entry => entry.id !== id), {
        updateTotal: (total, items) => (items.some(entry => entry.id === id) ? total - 1 : total),
      });
      if (expandedId === id) setExpandedId(null);
      loadStats();
    } finally {
      deletingIdsRef.current.delete(id);
      setDeletingIds(new Set(deletingIdsRef.current));
    }
  };

  const getActionIcon = (action) => {
    const icons = {
      start: '▶️',
      stop: '⏹️',
      restart: '🔄',
      command: '💻',
      scaffold: '🏗️',
      'ai-run': '🤖'
    };
    return icons[action] || '📋';
  };

  const toggleExpand = (id) => {
    setExpandedId(prev => prev === id ? null : id);
  };

  if (!paged.loaded && !paged.error) {
    return (
      <PageSkeleton
        header="none"
        label="Loading history"
        layout="grid"
        gridColsClass="grid-cols-2 sm:grid-cols-4"
        cards={4}
      />
    );
  }

  return (
    <div className="space-y-6">

      {/* Stats */}
      {stats && (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
          <div className="bg-port-card border border-port-border rounded-lg p-4 text-center">
            <div className="text-2xl font-bold text-white">{stats.total}</div>
            <div className="text-sm text-gray-400">Total Actions</div>
          </div>
          <div className="bg-port-card border border-port-border rounded-lg p-4 text-center">
            <div className="text-2xl font-bold text-port-success">{stats.successRate}%</div>
            <div className="text-sm text-gray-400">Success Rate</div>
          </div>
          <div className="bg-port-card border border-port-border rounded-lg p-4 text-center">
            <div className="text-2xl font-bold text-white">{stats.last24h}</div>
            <div className="text-sm text-gray-400">Last 24h</div>
          </div>
          <div className="bg-port-card border border-port-border rounded-lg p-4 text-center">
            <div className="text-2xl font-bold text-white">{Object.keys(stats.byAction).length}</div>
            <div className="text-sm text-gray-400">Action Types</div>
          </div>
        </div>
      )}

      {/* Filters */}
      <div className="space-y-2">
        {actionsState === 'error' && (
          <ListLoadError what="history actions" error={actionsError} onRetry={retryActions} />
        )}
        <div className="flex flex-col sm:flex-row gap-3 sm:gap-4 sm:items-center">
          <div className="flex flex-wrap gap-2 sm:gap-4">
            <select
              value={filter.action}
              onChange={(e) => setFilter(prev => ({ ...prev, action: e.target.value }))}
              className="px-3 py-2 bg-port-bg border border-port-border rounded-lg text-white focus:outline-hidden focus:ring-2 focus:ring-port-accent"
              aria-label="Filter by action type"
            >
              <option value="">{actionsState === 'ready' && actions.length === 0 ? 'No actions available' : 'All Actions'}</option>
              {actions.map(action => (
                <option key={action} value={action}>{action}</option>
              ))}
            </select>

          <select
            value={filter.success}
            onChange={(e) => setFilter(prev => ({ ...prev, success: e.target.value }))}
            className="px-3 py-2 bg-port-bg border border-port-border rounded-lg text-white focus:outline-hidden focus:ring-2 focus:ring-port-accent"
            aria-label="Filter by result status"
          >
            <option value="">All Results</option>
            <option value="true">Success</option>
            <option value="false">Failed</option>
          </select>
        </div>

        <div className="flex-1" />

        {confirmingClear ? (
          <div className="flex items-center gap-2">
            <span className="text-sm text-gray-400">Clear all?</span>
            <button
              onClick={handleClear}
              className="px-3 py-1.5 bg-port-error/20 text-port-error hover:bg-port-error/30 rounded-lg transition-colors"
            >
              Yes
            </button>
            <button
              ref={clearRef}
              onClick={() => setConfirmingClear(false)}
              className="px-3 py-1.5 text-gray-400 hover:text-white"
            >
              No
            </button>
          </div>
        ) : (
          <button
            ref={clearRef}
            onClick={() => setConfirmingClear(true)}
            className="px-4 py-2 bg-port-error/20 text-port-error hover:bg-port-error/30 rounded-lg transition-colors"
          >
            Clear History
          </button>
        )}
        </div>
      </div>

      {/* History List */}
      {paged.loaded && paged.items.length > 0 && (
        <p className="text-sm text-gray-400">{`Showing ${paged.items.length} of ${paged.total}`}</p>
      )}
      <div className="bg-port-card border border-port-border rounded-xl overflow-hidden">
        {!paged.loaded ? (
          <LoadFailedState title="Could not load history." hint="Retry." onRetry={paged.loadMore} />
        ) : paged.items.length === 0 ? (
          historyFiltered ? (
            <div className="py-12 text-center text-gray-500">
              <p>No history entries match these filters.</p>
              <button
                type="button"
                onClick={() => setFilter({ action: '', success: '' })}
                className="port-btn port-btn-secondary mt-4"
              >
                Clear filters
              </button>
            </div>
          ) : (
            <div className="text-center py-12 text-gray-500">No history entries</div>
          )
        ) : (
          <div className="divide-y divide-port-border">
            {paged.items.map(entry => (
              <div key={entry.id}>
                <div className="relative isolate p-3 sm:p-4 hover:bg-port-border/20 group">
                  <button
                    type="button"
                    className="absolute inset-0 z-0 h-full w-full rounded focus-visible:-outline-offset-2!"
                    onClick={() => toggleExpand(entry.id)}
                    aria-expanded={expandedId === entry.id}
                    aria-label={`${expandedId === entry.id ? 'Collapse' : 'Expand'} ${entry.action} details${entryContext(entry)}`}
                  />
                  <div className="flex flex-col sm:flex-row sm:items-center gap-2 sm:gap-4">
                    <div className="flex items-center gap-3 flex-1 min-w-0">
                      <span className="inline-flex items-center justify-center min-w-[44px] min-h-[44px] pointer-fine:lg:min-w-0 pointer-fine:lg:min-h-0 text-gray-400 group-hover:text-white shrink-0" aria-hidden="true">
                        <span className={`inline-block transition-transform ${expandedId === entry.id ? 'rotate-90' : ''}`}>▶</span>
                      </span>
                      <span className="text-xl shrink-0">{getActionIcon(entry.action)}</span>
                      <div className="flex-1 min-w-0">
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                          <span className="font-medium text-white">{entry.action}</span>
                          {entry.targetName && (
                            <span className="text-gray-400 text-sm sm:text-base">→ {entry.targetName}</span>
                          )}
                          {entry.details?.runtime && (
                            <span className="text-xs text-port-accent font-mono">{formatRuntime(entry.details.runtime)}</span>
                          )}
                        </div>
                        {entry.details?.command && (
                          <code className="text-xs text-gray-500 font-mono truncate block mt-1">{entry.details.command}</code>
                        )}
                      </div>
                    </div>
                    <div className="flex items-center gap-3 pl-8 sm:pl-0">
                      <span
                        className={`w-2 h-2 rounded-full shrink-0 ${entry.success ? 'bg-port-success' : 'bg-port-error'}`}
                        role="img"
                        aria-label={entry.success ? 'Success' : 'Failed'}
                      />
                      <span className="text-sm text-gray-500 shrink-0">{formatTime(entry.timestamp)}</span>
                      <button
                        type="button"
                        onClick={() => handleDelete(entry.id)}
                        disabled={deletingIds.has(entry.id)}
                        className="relative z-10 min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 text-gray-500 hover:text-port-error transition-colors [@media(hover:hover)]:sm:opacity-0 sm:group-hover:opacity-100 focus:opacity-100 focus:outline-hidden focus:ring-2 focus:ring-port-accent rounded disabled:opacity-50"
                        title="Delete entry"
                        aria-label={`Delete ${entry.action} entry${entryContext(entry)}`}
                      >
                        <Trash2 size={14} aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                </div>

                {/* Expanded Details */}
                {expandedId === entry.id && (
                  <div className="px-4 pb-4 bg-port-bg border-t border-port-border">
                    <div className="pt-4 space-y-4">
                      {/* Metadata Grid */}
                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 text-sm">
                        <div>
                          <div className="text-xs text-gray-500 uppercase tracking-wide mb-1">Timestamp</div>
                          <div className="text-gray-300">{formatDateTime(entry.timestamp)}</div>
                        </div>
                        <div>
                          <div className="text-xs text-gray-500 uppercase tracking-wide mb-1">Status</div>
                          <div className={entry.success ? 'text-port-success' : 'text-port-error'}>
                            {entry.success ? 'Success' : 'Failed'}
                          </div>
                        </div>
                        {entry.details?.runtime && (
                          <div>
                            <div className="text-xs text-gray-500 uppercase tracking-wide mb-1">Runtime</div>
                            <div className="text-port-accent font-mono">{formatRuntime(entry.details.runtime)}</div>
                          </div>
                        )}
                        {entry.details?.exitCode !== undefined && (
                          <div>
                            <div className="text-xs text-gray-500 uppercase tracking-wide mb-1">Exit Code</div>
                            <div className={`font-mono ${entry.details.exitCode === 0 ? 'text-port-success' : 'text-port-error'}`}>
                              {entry.details.exitCode}
                            </div>
                          </div>
                        )}
                      </div>

                      {/* Command */}
                      {entry.details?.command && (
                        <div>
                          <div className="text-xs text-gray-500 uppercase tracking-wide mb-2">Command</div>
                          <div className="bg-port-card border border-port-border rounded-lg p-3">
                            <code className="text-sm text-port-accent/90 font-mono whitespace-pre-wrap break-all">
                              {entry.details.command}
                            </code>
                          </div>
                        </div>
                      )}

                      {/* Output */}
                      {entry.details?.output && (
                        <div>
                          <div className="text-xs text-gray-500 uppercase tracking-wide mb-2">Output</div>
                          <div className="bg-port-card border border-port-border rounded-lg p-3 max-h-64 overflow-auto">
                            <pre className="text-xs text-gray-300 font-mono whitespace-pre-wrap break-all">
                              {entry.details.output}
                            </pre>
                          </div>
                        </div>
                      )}

                      {/* Error */}
                      {entry.error && (
                        <div>
                          <div className="text-xs text-gray-500 uppercase tracking-wide mb-2">Error</div>
                          <Banner tone="error" size="md">
                            <pre className="text-sm font-mono whitespace-pre-wrap break-all">
                              {entry.error}
                            </pre>
                          </Banner>
                        </div>
                      )}

                      {/* Other Details */}
                      {entry.details && Object.keys(entry.details).filter(k => !['command', 'output', 'runtime', 'exitCode'].includes(k)).length > 0 && (
                        <div>
                          <div className="text-xs text-gray-500 uppercase tracking-wide mb-2">Additional Details</div>
                          <div className="bg-port-card border border-port-border rounded-lg p-3">
                            <pre className="text-xs text-gray-400 font-mono whitespace-pre-wrap break-all">
                              {JSON.stringify(
                                Object.fromEntries(
                                  Object.entries(entry.details).filter(([k]) => !['command', 'output', 'runtime', 'exitCode'].includes(k))
                                ),
                                null,
                                2
                              )}
                            </pre>
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
      {paged.loaded && paged.error && (
        <ListLoadError what="more history entries" error={paged.error} onRetry={paged.loadMore} />
      )}
      {paged.loaded && paged.hasMore && !paged.error && (
        <button
          type="button"
          onClick={paged.loadMore}
          disabled={paged.loading}
          className="px-4 py-2 bg-port-card border border-port-border hover:bg-port-border/30 rounded-lg transition-colors disabled:opacity-50"
        >
          {paged.loading ? 'Loading more…' : 'Load more'}
        </button>
      )}
    </div>
  );
}

export default HistoryPage;
