import { useEffect, useMemo, useState } from 'react';
import { Link, useLocation } from '../lib/router/index.js';
import {
  AlertTriangle, Bot, CircleDot, GitPullRequest, RefreshCw, Search, Wrench,
} from '../components/icons';
import PageHeader from '../components/PageHeader';
import PageLayout from '../components/PageLayout';
import EmptyState from '../components/EmptyState';
import ListLoadError from '../components/ui/ListLoadError';
import RouteTabsHeader from '../components/ui/RouteTabsHeader';
import Pill from '../components/ui/Pill';
import ProgressBar from '../components/ui/ProgressBar';
import ProviderModelSelector from '../components/ProviderModelSelector';
import { IssueRows } from '../components/apps/tabs/IssuesTab';
import PullRequestsTab from '../components/apps/tabs/PullRequestsTab';
import useAppsForgeLists, { FORGE_LIST_KINDS } from '../components/apps/maintenance/useAppsForgeLists';
import useRunWithPicker from '../hooks/useRunWithPicker';
import { useSidebarAppsState } from '../hooks/useSidebarApps';
import { useForgeRetry } from '../components/apps/maintenance/useForgeRetry.js';
import { formatCount } from '../lib/formatters';

// Each group uses the app tab’s actions, with the aggregate owning fetches and search.
const TABS = [
  { id: 'issues', kind: 'issues', label: 'Issues', icon: CircleDot, to: '/apps/issues', appTab: 'issues', noun: 'issues' },
  { id: 'pull-requests', kind: 'pullRequests', label: 'Pull Requests', icon: GitPullRequest, to: '/apps/pull-requests', appTab: 'pull-requests', noun: 'pull requests' },
];
const tabForPath = (pathname) => TABS.find(tab => pathname === tab.to || pathname.startsWith(`${tab.to}/`)) ?? TABS[0];

// Answers that mean "this app has nothing on a forge to list", as opposed to a
// failed read. They collapse to one quiet line instead of a warning per app.
const NO_FORGE_REASONS = {
  'no-repo-path': 'no repo',
  'unsupported-forge': 'not GitHub/GitLab',
  'tracker-not-a-forge': 'tracker isn’t a forge',
  'tracker-forge-mismatch': 'tracker mismatch',
};

const byNewest = (a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));

function matchesQuery(item, query) {
  if (!query) return true;
  const haystack = [item.title, item.author, `#${item.number}`, item.headBranch, item.baseBranch,
    ...(item.labels || []).map(l => typeof l === "string" ? l : l.name)]
    .filter(Boolean).join(' ').toLowerCase();
  return haystack.includes(query);
}

// Splits each app's answer into the buckets the page renders.
function groupApps(apps, entries, field, query) {
  const groups = [];
  const failed = [];
  const noForge = [];
  let pending = 0;
  let total = 0;
  for (const app of apps) {
    const entry = entries[app.id];
    if (!entry || (entry.status === 'loading' && !entry.data)) { pending += 1; continue; }
    if (entry.status === 'error' && !entry.data) { failed.push({ app, message: entry.error }); continue; }
    const data = entry.data;
    if (data.transient) {
      const serviceName = data.forge === 'github' ? 'GitHub' : data.forge === 'gitlab' ? 'GitLab' : 'the repository host';
      const message = data.headline
        ? [data.headline, data.remedy].filter(Boolean).join(' — ')
        : (data.remedy || `Could not reach ${serviceName}. Check your connection and try again.`);
      failed.push({ app, data, message });
      continue;
    }
    if (NO_FORGE_REASONS[data.reason]) { noForge.push({ app, reason: NO_FORGE_REASONS[data.reason] }); continue; }
    const items = Array.isArray(data[field]) ? data[field] : [];
    total += items.length;
    const visible = items.filter(item => matchesQuery(item, query)).sort(byNewest);
    if (visible.length) groups.push({ app, data, items: visible, refreshing: entry.status === 'loading' });
  }
  return { groups, failed, noForge, pending, total };
}

function ForgeFailureRow({ app, data, message, retryApp }) {
  const retry = useForgeRetry(data);
  return (
    <div className="flex items-center gap-2 px-3 py-2 rounded-lg border border-port-warning/30 bg-port-warning/10 text-sm">
      <AlertTriangle size={14} className="text-port-warning shrink-0" />
      <span className="flex-1 min-w-0 break-words">
        <span className="text-port-text">{app.name}</span>
        <span className="text-port-text-muted"> · {retry.message || message}</span>
      </span>
      <button
        type="button"
        onClick={() => retryApp(app.id)}
        disabled={retry.waiting}
        className="px-2.5 py-1 min-h-7 pointer-coarse:min-h-9 rounded-md border border-port-border text-xs text-port-text-muted hover:text-port-text hover:bg-port-border/60 disabled:opacity-50"
      >
        Retry
      </button>
    </div>
  );
}

export default function AppsMaintenance() {
  const { pathname } = useLocation();
  const activeTab = tabForPath(pathname);
  const isIssuesTab = activeTab.kind === 'issues';
  const { apps, loaded: appsLoaded, error: appsError, refetch: refetchApps } = useSidebarAppsState();
  const { lists, refresh, retryApp, refreshPullRequests, onPullRequestMerged } = useAppsForgeLists(apps, { activeKind: activeTab.kind });
  const [query, setQuery] = useState('');
  const normalizedQuery = query.trim().toLowerCase();

  // Load the provider catalog once the Issues tab is opened, and keep it warm
  // across tab switches so toggling to Pull Requests and back preserves the pin
  // without refetching providers.
  const [issuePickerEnabled, setIssuePickerEnabled] = useState(isIssuesTab);
  useEffect(() => {
    if (isIssuesTab) setIssuePickerEnabled(true);
  }, [isIssuesTab]);
  const issuePicker = useRunWithPicker({ enabled: issuePickerEnabled });
  const { provider, model, effort } = issuePicker.pin;
  const issueSettings = useMemo(
    () => ({ pin: { provider, model, effort }, overrideContext: '' }),
    [provider, model, effort],
  );

  const grouped = useMemo(() => Object.fromEntries(Object.entries(FORGE_LIST_KINDS).map(([kind, { field }]) => (
    [kind, groupApps(apps, lists[kind], field, normalizedQuery)]
  ))), [apps, lists, normalizedQuery]);

  const view = grouped[activeTab.kind];
  const loadedCount = apps.length - view.pending;
  const loading = !appsLoaded || view.pending > 0;
  const tabs = TABS.map(tab => ({ ...tab, count: Object.keys(lists[tab.kind]).length ? grouped[tab.kind].total : undefined }));
  const anyLoading = Object.values(lists[activeTab.kind]).some(entry => entry.status === 'loading');

  return (
    <PageLayout
      header={(
        <PageHeader
          icon={Wrench}
          title="App Maintenance"
          subtitle="Open issues and pull requests across every managed app."
          actions={(
            <button
              type="button"
              onClick={refresh}
              disabled={anyLoading || apps.length === 0}
              className="flex items-center gap-1.5 px-3 py-1.5 min-h-9 rounded-lg border border-port-border text-sm text-port-text-muted hover:text-port-text hover:bg-port-border/60 disabled:opacity-50"
            >
              <RefreshCw size={14} className={anyLoading ? 'animate-spin' : ''} /> Refresh
            </button>
          )}
        />
      )}
      navigation={<RouteTabsHeader tabs={tabs} activeTab={activeTab.id} ariaLabel="App maintenance sections" />}
    >
      <div className="mx-auto max-w-5xl space-y-3">
        <div className="flex flex-wrap items-center gap-3">
          <label htmlFor="apps-maintenance-search" className="sr-only">Search {activeTab.noun}</label>
          <div className="relative flex-1 min-w-48">
            <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-port-text-muted" aria-hidden="true" />
            <input
              id="apps-maintenance-search"
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={`Search ${activeTab.noun}`}
              className="w-full pl-8 pr-3 py-1.5 rounded-lg bg-port-bg border border-port-border text-sm text-port-text placeholder:text-port-text-muted"
            />
          </div>
          {loading && !appsError && (
            <div className="flex items-center gap-2 text-xs text-port-text-muted">
              <ProgressBar
                percent={appsLoaded ? (loadedCount / apps.length) * 100 : null}
                label="Apps loaded"
                valueText={appsLoaded ? `${formatCount(loadedCount)} of ${formatCount(apps.length)} apps` : 'Loading apps'}
                track="border"
                className="w-24"
              />
              {appsLoaded ? `${formatCount(loadedCount)}/${formatCount(apps.length)} apps` : 'Loading apps'}
            </div>
          )}
        </div>

        {isIssuesTab && (
          <div className="px-3 py-2 bg-port-card border border-port-border rounded-lg">
            <div className="flex flex-col sm:flex-row sm:items-center gap-2">
              <span className="flex items-center gap-1.5 text-xs text-port-text-muted uppercase tracking-wide shrink-0">
                <Bot size={14} aria-hidden="true" /> Run with
              </span>
              <div className="flex-1">
                <ProviderModelSelector
                  {...issuePicker.selectorProps}
                  compact
                />
              </div>
            </div>
          </div>
        )}

        {appsError && !appsLoaded && <ListLoadError what="apps" error={appsError} onRetry={refetchApps} />}

        {view.failed.map(({ app, data, message }) => (
          <ForgeFailureRow key={app.id} app={app} data={data} message={message} retryApp={retryApp} />
        ))}

        {view.groups.map(({ app, items, data, refreshing }) => (
          <section key={app.id} aria-label={app.name} className={`border border-port-border rounded-lg overflow-hidden ${refreshing ? 'opacity-70' : ''}`}>
            <Link
              to={`/apps/${app.id}/${activeTab.appTab}`}
              className="flex items-center gap-2 px-3 py-2 min-h-11 bg-port-bg hover:bg-port-border/40"
            >
              <span className="text-sm font-semibold text-port-text truncate">{app.name}</span>
              <Pill tone="muted" size="xs">{formatCount(items.length)}</Pill>
              {data.fullName && <span className="text-xs text-port-text-muted font-mono truncate hidden sm:inline">{data.fullName}</span>}
            </Link>
            {activeTab.kind === 'issues' ? (
              <IssueRows appId={app.id} appName={app.name} forge={data.forge} issues={items} settings={issueSettings} embedded />
            ) : (
              <PullRequestsTab appId={app.id} appName={app.name} aggregateData={data} visiblePullRequests={items}
                onAggregateRefresh={() => refreshPullRequests(app.id)}
                onAggregateMerge={number => onPullRequestMerged(app.id, number)} />
            )}
          </section>
        ))}

        {!loading && !appsError && view.groups.length === 0 && view.failed.length === 0 && (
          <EmptyState
            icon={activeTab.icon}
            title={normalizedQuery && view.total > 0 ? `No ${activeTab.noun} match “${query.trim()}”` : `No open ${activeTab.noun}`}
            message={apps.length === 0 ? 'No managed apps yet.' : undefined}
            actionTo={apps.length === 0 ? '/apps/create' : undefined}
            actionLabel={apps.length === 0 ? 'Add an app' : undefined}
          />
        )}

        {view.noForge.length > 0 && (
          <p className="text-xs text-port-text-muted">
            Not listed: {view.noForge.map(({ app, reason }) => `${app.name} (${reason})`).join(', ')}
          </p>
        )}
      </div>
    </PageLayout>
  );
}
