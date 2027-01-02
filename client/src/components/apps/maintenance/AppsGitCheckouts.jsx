/**
 * Aggregated cross-app git checkout view showing every managed app as a compact card.
 */

import { useMemo, useState } from 'react';
import { AlertTriangle, GitBranch, Search } from '../../icons';
import EmptyState from '../../EmptyState';
import ListLoadError from '../../ui/ListLoadError';
import ProgressBar from '../../ui/ProgressBar';
import { useAppOperation } from '../../../hooks/useAppOperation';
import { formatCount } from '../../../lib/formatters';
import AppGitCheckoutCard from './AppGitCheckoutCard';
import {
  CHECKOUT_FILTERS,
  matchesCheckoutFilter,
  matchesCheckoutQuery,
  sortCheckouts,
  summarizeCheckout,
} from './gitCheckoutState.js';

const NO_REPO_REASONS = {
  'no-repo-path': 'no repo',
  'not-a-git-repo': 'not a git repo',
};

export default function AppsGitCheckouts({
  apps,
  appsLoaded,
  appsError,
  onRetryApps,
  entries,
  onRefreshAll,
  onRefreshApp,
}) {
  const [query, setQuery] = useState('');
  const [filterId, setFilterId] = useState('all');
  const [sortMode, setSortMode] = useState('attention');
  const normalizedQuery = query.trim().toLowerCase();

  const { operations, restarting, startUpdate, dismiss } = useAppOperation({
    onComplete: (appId) => (appId ? onRefreshApp(appId) : onRefreshAll()),
  });

  const operationByApp = useMemo(
    () => new Map(operations.map((op) => [op.appId, op])),
    [operations],
  );

  const grouped = useMemo(() => {
    const checkouts = [];
    const failed = [];
    const notListed = [];
    let pending = 0;

    for (const app of apps) {
      const entry = entries[app.id];
      if (!entry || (entry.status === 'loading' && !entry.data)) {
        pending += 1;
        continue;
      }
      if (entry.status === 'error' && !entry.data) {
        failed.push({ app, message: entry.error });
        continue;
      }
      const data = entry.data;
      if (NO_REPO_REASONS[data.reason] || !data.isRepo) {
        notListed.push({ app, reason: NO_REPO_REASONS[data.reason] || 'not a git repo' });
        continue;
      }
      checkouts.push({
        app,
        data,
        summary: summarizeCheckout(data),
        refreshing: entry.status === 'loading',
      });
    }

    return { checkouts, failed, notListed, pending };
  }, [apps, entries]);

  const filterCounts = useMemo(() => Object.fromEntries(
    CHECKOUT_FILTERS.map((filter) => [
      filter.id,
      grouped.checkouts.filter((item) => matchesCheckoutFilter(item.summary, filter.id)).length,
    ]),
  ), [grouped.checkouts]);

  const visibleCheckouts = useMemo(() => sortCheckouts(
    grouped.checkouts.filter((item) => (
      matchesCheckoutFilter(item.summary, filterId)
      && matchesCheckoutQuery(item.app, item.data, item.summary, normalizedQuery)
    )),
    sortMode,
  ), [grouped.checkouts, filterId, normalizedQuery, sortMode]);

  const loadedCount = apps.length - grouped.pending;
  const loading = !appsLoaded || grouped.pending > 0;
  const filteredEmpty = grouped.checkouts.length > 0 && visibleCheckouts.length === 0 && (Boolean(normalizedQuery) || filterId !== 'all');

  const resetFilters = () => {
    setQuery('');
    setFilterId('all');
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-3">
        <label htmlFor="apps-git-search" className="sr-only">Search git checkouts</label>
        <div className="relative flex-1 min-w-48">
          <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-port-text-muted" aria-hidden="true" />
          <input
            id="apps-git-search"
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search apps, branches, or repos"
            className="w-full pl-8 pr-3 py-1.5 rounded-lg bg-port-bg border border-port-border text-sm text-port-text placeholder:text-port-text-muted"
          />
        </div>

        <div className="flex items-center gap-1.5">
          <span className="text-xs text-port-text-muted">Sort</span>
          <select
            aria-label="Sort git checkouts"
            value={sortMode}
            onChange={(event) => setSortMode(event.target.value)}
            className="rounded-lg border border-port-border bg-port-bg px-2.5 py-1.5 text-xs text-port-text"
          >
            <option value="attention">Attention first</option>
            <option value="name">A–Z</option>
          </select>
        </div>

        {loading && !appsError && (
          <div className="flex items-center gap-2 text-xs text-port-text-muted">
            <ProgressBar
              percent={appsLoaded ? (loadedCount / Math.max(apps.length, 1)) * 100 : null}
              label="Apps loaded"
              valueText={appsLoaded ? `${formatCount(loadedCount)} of ${formatCount(apps.length)} apps` : 'Loading apps'}
              track="border"
              className="w-24"
            />
            {appsLoaded ? `${formatCount(loadedCount)}/${formatCount(apps.length)} apps` : 'Loading apps'}
          </div>
        )}
      </div>

      {grouped.checkouts.length > 0 && (
        <div role="group" aria-label="Checkout status filters" className="flex flex-wrap items-center gap-1.5">
          {CHECKOUT_FILTERS.map((filter) => {
            const active = filterId === filter.id;
            return (
              <button
                key={filter.id}
                type="button"
                aria-pressed={active}
                onClick={() => setFilterId(filter.id)}
                className={`px-2.5 py-1 min-h-7 pointer-coarse:min-h-9 rounded-full border text-xs transition-colors ${
                  active
                    ? 'border-port-accent bg-port-accent/15 text-port-accent font-medium'
                    : 'border-port-border bg-port-bg text-port-text-muted hover:text-port-text'
                }`}
              >
                {filter.label} ({formatCount(filterCounts[filter.id] ?? 0)})
              </button>
            );
          })}
        </div>
      )}

      {appsError && !appsLoaded && <ListLoadError what="apps" error={appsError} onRetry={onRetryApps} />}

      {grouped.failed.map(({ app, message }) => (
        <div key={app.id} className="flex items-center gap-2 px-3 py-2 rounded-lg border border-port-warning/30 bg-port-warning/10 text-sm">
          <AlertTriangle size={14} className="text-port-warning shrink-0" aria-hidden="true" />
          <span className="flex-1 min-w-0 break-words">
            <span className="text-port-text">{app.name}</span>
            <span className="text-port-text-muted"> · {message}</span>
          </span>
          <button
            type="button"
            onClick={() => onRefreshApp(app.id)}
            className="px-2.5 py-1 min-h-7 pointer-coarse:min-h-9 rounded-md border border-port-border text-xs text-port-text-muted hover:text-port-text hover:bg-port-border/60"
          >
            Retry
          </button>
        </div>
      ))}

      {visibleCheckouts.length > 0 && (
        <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
          {visibleCheckouts.map(({ app, data, summary, refreshing }) => (
            <AppGitCheckoutCard
              key={app.id}
              app={app}
              data={data}
              summary={summary}
              refreshing={refreshing}
              operation={operationByApp.get(app.id) || null}
              restarting={restarting}
              onRefreshApp={onRefreshApp}
              onStartUpdate={startUpdate}
              onDismissOperation={dismiss}
            />
          ))}
        </div>
      )}

      {!loading && !appsError && filteredEmpty && (
        <EmptyState
          icon={GitBranch}
          title={normalizedQuery ? `No git checkouts match “${query.trim()}”` : 'No git checkouts match this filter'}
          actionLabel="Reset filters"
          onAction={resetFilters}
        />
      )}

      {!loading && !appsError && !filteredEmpty && visibleCheckouts.length === 0 && grouped.failed.length === 0 && (
        <EmptyState
          icon={GitBranch}
          title="No git repositories found"
          message={apps.length === 0 ? 'No managed apps yet.' : undefined}
          actionTo={apps.length === 0 ? '/apps/create' : undefined}
          actionLabel={apps.length === 0 ? 'Add an app' : undefined}
        />
      )}

      {grouped.notListed.length > 0 && (
        <p className="text-xs text-port-text-muted">
          Not listed: {grouped.notListed.map(({ app, reason }) => `${app.name} (${reason})`).join(', ')}
        </p>
      )}
    </div>
  );
}
