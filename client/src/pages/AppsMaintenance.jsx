import { useMemo, useState } from 'react';
import { Link, useLocation } from '../lib/router/index.js';
import {
  AlertTriangle, CircleDot, ExternalLink, GitPullRequest, RefreshCw, Search, Wrench,
} from '../components/icons';
import PageHeader from '../components/PageHeader';
import PageLayout from '../components/PageLayout';
import EmptyState from '../components/EmptyState';
import ListLoadError from '../components/ui/ListLoadError';
import RouteTabsHeader from '../components/ui/RouteTabsHeader';
import Pill from '../components/ui/Pill';
import ProgressBar from '../components/ui/ProgressBar';
import { LabelChip } from '../components/apps/tabs/IssueRow';
import { checkSummary, reviewSummary } from '../components/apps/tabs/pullRequestStatus';
import useAppsForgeLists, { FORGE_LIST_KINDS } from '../components/apps/maintenance/useAppsForgeLists';
import { useSidebarAppsState } from '../hooks/useSidebarApps';
import { formatCount, timeAgo } from '../utils/formatters';

// Every open forge issue and PR/MR across the managed apps, one tab each. Rows
// link out to the forge; each app's header opens that app's own tab, which is
// where claim, review and merge live, so this page stays a read-only overview.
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
  const haystack = [item.title, item.author, `#${item.number}`, ...(item.labels || []).map(l => l.name)]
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
      failed.push({ app, message: [data.headline || `Couldn't reach the forge (${data.reason})`, data.remedy].filter(Boolean).join(' — ') });
      continue;
    }
    if (NO_FORGE_REASONS[data.reason]) { noForge.push({ app, reason: NO_FORGE_REASONS[data.reason] }); continue; }
    const items = Array.isArray(data[field]) ? data[field] : [];
    total += items.length;
    const visible = items.filter(item => matchesQuery(item, query)).sort(byNewest);
    if (visible.length) groups.push({ app, forge: data.forge, fullName: data.fullName, items: visible, refreshing: entry.status === 'loading' });
  }
  return { groups, failed, noForge, pending, total };
}

function ItemPills({ kind, item }) {
  if (kind === 'issues') {
    return (item.labels || []).map(label => <LabelChip key={label.name} label={label} />);
  }
  const checks = checkSummary(item);
  const review = reviewSummary(item);
  return (
    <>
      {item.isDraft && <Pill tone="warning" size="xs">Draft</Pill>}
      <Pill tone={review.tone} size="xs">{review.label}</Pill>
      <Pill tone={checks.tone} size="xs" icon={checks.icon}>{checks.label}</Pill>
    </>
  );
}

function ItemRow({ kind, item, Icon }) {
  const title = item.title || '(untitled)';
  return (
    <li className="bg-port-card px-3 py-2.5">
      <div className="flex items-start gap-2 min-w-0">
        <Icon size={14} className="text-port-success shrink-0 mt-1" />
        <div className="flex-1 min-w-0">
          <div className="flex items-baseline gap-2 min-w-0">
            <span className="text-xs font-mono text-gray-500 shrink-0">#{item.number}</span>
            {item.url ? (
              <a href={item.url} target="_blank" rel="noreferrer" className="text-sm text-white hover:text-port-accent break-words min-w-0">
                {title}
                <ExternalLink size={11} className="inline ml-1 text-gray-500" aria-hidden="true" />
              </a>
            ) : (
              <span className="text-sm text-white break-words min-w-0">{title}</span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-1.5 mt-1.5 text-xs text-gray-500">
            <ItemPills kind={kind} item={item} />
            {item.author && <span>{item.author}</span>}
            {item.updatedAt && <span>{timeAgo(item.updatedAt)}</span>}
          </div>
        </div>
      </div>
    </li>
  );
}

export default function AppsMaintenance() {
  const { pathname } = useLocation();
  const activeTab = tabForPath(pathname);
  const { apps, loaded: appsLoaded, error: appsError, refetch: refetchApps } = useSidebarAppsState();
  const { lists, refresh, retryApp } = useAppsForgeLists(apps, { firstKind: activeTab.kind });
  const [query, setQuery] = useState('');
  const normalizedQuery = query.trim().toLowerCase();

  const grouped = useMemo(() => Object.fromEntries(Object.entries(FORGE_LIST_KINDS).map(([kind, { field }]) => (
    [kind, groupApps(apps, lists[kind], field, normalizedQuery)]
  ))), [apps, lists, normalizedQuery]);

  const view = grouped[activeTab.kind];
  const loadedCount = apps.length - view.pending;
  const loading = !appsLoaded || view.pending > 0;
  const tabs = TABS.map(tab => ({ ...tab, count: grouped[tab.kind].total }));
  const anyLoading = Object.values(lists).some(entries => Object.values(entries).some(entry => entry.status === 'loading'));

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
              className="flex items-center gap-1.5 px-3 py-1.5 min-h-9 rounded-lg border border-port-border text-sm text-gray-300 hover:text-white hover:bg-port-border/60 disabled:opacity-50"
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
            <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-500" aria-hidden="true" />
            <input
              id="apps-maintenance-search"
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={`Search ${activeTab.noun}`}
              className="w-full pl-8 pr-3 py-1.5 rounded-lg bg-port-bg border border-port-border text-sm text-white placeholder:text-gray-500"
            />
          </div>
          {loading && !appsError && (
            <div className="flex items-center gap-2 text-xs text-gray-500">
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

        {appsError && !appsLoaded && <ListLoadError what="apps" error={appsError} onRetry={refetchApps} />}

        {view.failed.map(({ app, message }) => (
          <div key={app.id} className="flex items-center gap-2 px-3 py-2 rounded-lg border border-port-warning/30 bg-port-warning/10 text-sm">
            <AlertTriangle size={14} className="text-port-warning shrink-0" />
            <span className="flex-1 min-w-0 break-words">
              <span className="text-white">{app.name}</span>
              <span className="text-gray-400"> · {message}</span>
            </span>
            <button
              type="button"
              onClick={() => retryApp(app.id)}
              className="px-2.5 py-1 min-h-7 pointer-coarse:min-h-9 rounded-md border border-port-border text-xs text-gray-300 hover:text-white hover:bg-port-border/60"
            >
              Retry
            </button>
          </div>
        ))}

        {view.groups.map(({ app, items, fullName, refreshing }) => (
          <section key={app.id} aria-label={app.name} className={`border border-port-border rounded-lg overflow-hidden ${refreshing ? 'opacity-70' : ''}`}>
            <Link
              to={`/apps/${app.id}/${activeTab.appTab}`}
              className="flex items-center gap-2 px-3 py-2 min-h-11 bg-port-bg hover:bg-port-border/40"
            >
              <span className="text-sm font-semibold text-white truncate">{app.name}</span>
              <Pill tone="muted" size="xs">{formatCount(items.length)}</Pill>
              {fullName && <span className="text-xs text-gray-500 font-mono truncate hidden sm:inline">{fullName}</span>}
            </Link>
            <ul className="divide-y divide-port-border border-t border-port-border">
              {items.map(item => <ItemRow key={item.number} kind={activeTab.kind} item={item} Icon={activeTab.icon} />)}
            </ul>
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
          <p className="text-xs text-gray-500">
            Not listed: {view.noForge.map(({ app, reason }) => `${app.name} (${reason})`).join(', ')}
          </p>
        )}
      </div>
    </PageLayout>
  );
}
