import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useParams } from '../../lib/router/index.js';
import { Bot, CheckCheck, CheckCircle2, Inbox, Layers, RefreshCw, ShieldAlert } from '../icons';
import GitHubThreadDrawer from './GitHubThreadDrawer';
import GitHubNotificationCard from './GitHubNotificationCard';
import GitHubNotificationMutes from './GitHubNotificationMutes';
import { usePagedCollection } from '../../hooks/usePagedCollection';
import { useSocketEvent } from '../../hooks/useSocketEvent';
import InfiniteScrollFooter from '../ui/InfiniteScrollFooter';
import toast from '../ui/Toast';
import LoadFailedState from '../ui/LoadFailedState';
import PageSkeleton from '../ui/PageSkeleton';
import CollapsibleListItem from '../ui/CollapsibleListItem';
import { formatCount, timeAgo } from '../../lib/formatters';
import {
  clearFinishedGitHubNotifications,
  getGitHubAccounts,
  getGitHubNotification,
  getGitHubNotifications,
  syncGitHubNotifications,
} from '../../services/apiGithub.js';

// Whether a row still belongs in the view after an action moved it. Mirrors
// VIEW_FILTERS in server/services/github/githubNotifications.js: the inbox holds
// unread open threads, whatever their decision.
const VIEW_MATCHERS = {
  'needs-you': (row) => row.state === 'open' && row.unread && !row.readOnGithub && !row.suspect,
  suspect: (row) => row.state === 'open' && row.unread && !row.readOnGithub && row.suspect,
  handled: (row) => row.state !== 'open' || !row.unread || row.readOnGithub,
  all: () => true,
};
const belongsInView = (row, view) => (view === 'all' || !row.mutedInPortOS) && VIEW_MATCHERS[view](row);

// Summary tiles double as the view picker. Counts come from the server for
// every view at once; tone follows meaning, and every tile also has a label.
const TILES = [
  { id: 'needs-you', label: 'Inbox', icon: Inbox, iconClass: 'text-port-accent' },
  { id: 'suspect', label: 'Suspect', icon: ShieldAlert, iconClass: 'text-port-warning' },
  { id: 'handled', label: 'Handled', icon: CheckCircle2, iconClass: 'text-port-success' },
  { id: 'all', label: 'All', icon: Layers, iconClass: 'text-gray-400' },
];

function SummaryTiles({ view, counts, onSelect }) {
  return (
    <div className="grid grid-cols-2 gap-2 @3xl/page:grid-cols-4" role="group" aria-label="Inbox view">
      {TILES.map((tile) => {
        const active = view === tile.id;
        const count = counts?.[tile.id];
        return (
          <button
            key={tile.id}
            type="button"
            aria-pressed={active}
            onClick={() => onSelect(tile.id)}
            className={`min-w-0 rounded-xl border p-3 text-left transition-colors ${active
              ? 'border-port-accent/60 bg-port-accent/10'
              : 'border-port-border bg-port-card hover:border-port-accent/30'}`}
          >
            <span className="flex items-center gap-1.5 text-xs text-gray-400">
              <tile.icon size={14} className={tile.iconClass} aria-hidden="true" />
              {tile.label}
            </span>
            <span className="mt-1 block text-2xl font-semibold tabular-nums text-white">{formatCount(count)}</span>
          </button>
        );
      })}
    </div>
  );
}

function RepoFilter({ repos, repo, onSelect, total }) {
  const item = (value, label, count) => {
    const active = repo === value;
    return (
      <li key={value ?? '*'}>
        <button
          type="button"
          aria-pressed={active}
          onClick={() => onSelect(value)}
          className={`flex w-full min-w-0 items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs ${active ? 'bg-port-accent/15 text-port-text' : 'text-gray-400 hover:bg-port-card hover:text-gray-200'}`}
        >
          <span className={`min-w-0 flex-1 truncate ${value ? 'font-mono' : ''}`}>{label}</span>
          <span className="shrink-0 tabular-nums text-gray-500">{formatCount(count)}</span>
        </button>
      </li>
    );
  };
  return (
    <nav aria-label="Repositories" className="min-w-0">
      <h2 className="mb-1 px-2.5 text-xs font-semibold uppercase tracking-wide text-gray-500">Repositories</h2>
      <ul className="space-y-0.5">
        {item(null, 'All repositories', total)}
        {repos.map(([name, count]) => item(name, name || 'Advisories', count))}
      </ul>
    </nav>
  );
}

// Only enabled accounts in a mode other than Disabled are checked; anything else is paused.
const isActiveAccount = (account) => account.enabled && account.mode !== 'disabled';

// Shown when every account is paused or none exists, so "Check now" would check nothing.
function NoActiveAccounts({ hasAccounts }) {
  return (
    <p className="p-6 text-center text-sm text-gray-400">
      {hasAccounts ? 'All GitHub accounts are paused, so nothing is checked.' : 'No GitHub accounts yet.'}{' '}
      <Link to="/devtools/github/accounts" className="text-port-accent">{hasAccounts ? 'Open Accounts' : 'Add one'}</Link>
    </p>
  );
}

const rowKey = (row) => `${row.accountId}/${row.threadId}`;
// Server list order: updated time, account id, thread id, all descending. Negative when `a` is listed before `b`.
const byListOrder = (a, b) => {
  for (const field of ['updatedAt', 'accountId', 'threadId']) {
    if (a[field] !== b[field]) return a[field] > b[field] ? -1 : 1;
  }
  return 0;
};

export default function GitHubInboxTab() {
  const { accountId: routeAccountId, threadId } = useParams();
  const [accounts, setAccounts] = useState(null);
  const [accountsFailed, setAccountsFailed] = useState(false);
  const [accountId, setAccountId] = useState(null);
  const [view, setView] = useState('needs-you');
  const [repo, setRepo] = useState(null);
  const [syncing, setSyncing] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [removing, setRemoving] = useState(() => new Set());
  const syncRequestRef = useRef(0);

  const keyOf = rowKey;

  // Bounded keyset pages. The first page also carries the view's counts, sync
  // state, mutes and per-repository facets (`meta`); later pages add rows only.
  // Changing the account, view or repository restarts from the first page.
  const fetchPage = useCallback(async ({ cursor, signal }) => {
    const result = await getGitHubNotifications({ accountId, view, repo, cursor }, { silent: true, signal });
    return {
      items: result.notifications.map((row) => ({ ...row, id: rowKey(row) })),
      nextCursor: result.nextCursor ?? null,
      meta: cursor ? undefined : result,
    };
  }, [accountId, view, repo]);
  const { items: pagedRows, meta: data, loading: pageLoading, error: loadError, hasMore, loadMore, reload, replaceFirst, syncFirst, setItems } = usePagedCollection(fetchPage, { compare: byListOrder });
  // Stored rows show at once; each finished sync and every server-side change
  // (a scheduled check, an action from another tab) syncs a fresh first page
  // into the loaded ones: new rows appear and rows that left the view go, while
  // rows on later loaded pages stay until that page is read again.
  useSocketEvent('github:notifications:changed', syncFirst);
  // Rows still collapsing keep collapsing across a refresh; only rows that are gone are forgotten.
  useEffect(() => {
    setRemoving((prev) => {
      const present = new Set(pagedRows.map((row) => row.id));
      const next = new Set([...prev].filter((key) => present.has(key)));
      return next.size === prev.size ? prev : next;
    });
  }, [pagedRows]);
  // A restart (repository, view or account change) empties `data` while it loads; keep
  // the last shell on screen so the page does not collapse to a skeleton on every filter.
  const shellRef = useRef(null);
  if (data) shellRef.current = data;
  const shell = data ?? shellRef.current;
  // A repository whose last row left the view (handled, muted) is no longer a choice.
  useEffect(() => {
    if (repo !== null && data?.facets && !data.facets.some((facet) => facet.repoFullName === repo)) setRepo(null);
  }, [data, repo]);

  const refresh = useCallback(async (silent = false) => {
    const request = ++syncRequestRef.current;
    setSyncing(true);
    // Per-account failures are shown from stored sync state. Keep the
    // automatic sync quiet and surface request failures from Check now.
    await syncGitHubNotifications(accountId, { silent }).catch(() => null);
    // A newer sync (account switched mid-check) owns the spinner and the reload.
    if (request !== syncRequestRef.current) return;
    setSyncing(false);
    syncFirst();
  }, [accountId, syncFirst]);

  useEffect(() => {
    // Accounts only label rows and add a filter; without them the inbox still works.
    getGitHubAccounts({ silent: true }).then(setAccounts).catch(() => setAccountsFailed(true));
  }, []);

  // Accounts decide whether a check can find anything, so the automatic check waits for them.
  // A failed account read keeps the old behaviour: the state is unknown, so check anyway.
  const accountsSettled = accounts !== null || accountsFailed;
  const noActiveAccounts = accounts !== null && !accounts.some(isActiveAccount);
  useEffect(() => {
    if (accountsSettled && !noActiveAccounts) refresh(true);
  }, [refresh, accountsSettled, noActiveAccounts]);

  const applyUpdate = (row, updated) => {
    if (Boolean(row.mutedInPortOS) !== Boolean(updated.mutedInPortOS)) replaceFirst();
    const key = keyOf(row);
    if (belongsInView(updated, view)) {
      setItems((prev) => prev.map((entry) => (entry.id === key ? { ...updated, id: key } : entry)));
    } else {
      setRemoving((prev) => new Set(prev).add(key));
    }
  };

  // A failed action on a row (possibly one on a loaded later page that left the view on the
  // server) re-reads that one row, so it is corrected or removed instead of left stuck.
  const reconcileRow = async (row) => {
    const fresh = await getGitHubNotification(row.accountId, row.threadId, { silent: true }).catch(() => null);
    if (fresh) applyUpdate(row, fresh);
  };

  // The server's changed event re-reads the list once the batch is done.
  const clearFinished = async () => {
    setClearing(true);
    // A clear where every thread failed is a 502 that request() already toasts with the server's text.
    const result = await clearFinishedGitHubNotifications(accountId).catch(() => null);
    setClearing(false);
    if (result?.failed > 0) {
      toast.warning(`Marked ${formatCount(result.cleared)} done; ${formatCount(result.failed)} failed${result.firstError ? `: ${result.firstError}` : ''}`);
    }
  };

  const dropRow = (key) => {
    setItems((prev) => prev.filter((entry) => entry.id !== key));
    setRemoving((prev) => {
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
  };

  const enabledAccounts = (accounts || []).filter(isActiveAccount);
  const labelFor = (id) => (enabledAccounts.length > 1 ? accounts.find((account) => account.id === id)?.label : null);
  const syncErrors = Object.entries(shell?.sync || {}).filter(([id, state]) => state.lastError && (!accountId || id === accountId));
  const lastSyncAt = Object.values(shell?.sync || {}).map((state) => state.lastSyncAt).filter(Boolean).sort().at(-1);

  if (loadError && !shell) return <LoadFailedState title="Could not load GitHub notifications." hint="Retry the local inbox read." onRetry={reload} />;
  if (!shell) return <PageSkeleton label="Loading GitHub notifications" titleWidthClass="w-40" showAction={false} cards={3} />;

  const rows = pagedRows;
  // Repository facets come from one server GROUP BY over the whole view, so a repository
  // whose rows are all beyond the loaded pages is still selectable. The selected one
  // stays in the list while its facets reload.
  const repoCounts = (shell.facets || []).map(({ repoFullName, count }) => [repoFullName, count]);
  const totalInView = repoCounts.reduce((sum, [, count]) => sum + count, 0);
  const activeRepo = repo;
  const inScope = activeRepo === null ? totalInView : repoCounts.find(([name]) => name === activeRepo)?.[1] ?? rows.length;
  const repoSelectId = 'github-inbox-repo';
  const isEmpty = rows.length === 0 && !hasMore;
  // Without a completed sync an empty list means "never looked", not "looked and found nothing".
  const emptyText = isEmpty && !noActiveAccounts && lastSyncAt
    ? { 'needs-you': 'Your inbox is clear.', suspect: 'Nothing suspicious.' }[view] || 'No notifications here.'
    : '';

  return (
    <div className="min-w-0 space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        {enabledAccounts.length > 1 && (
          <>
            <label htmlFor="github-inbox-account" className="sr-only">Account</label>
            <select
              id="github-inbox-account"
              value={accountId || ''}
              onChange={(event) => setAccountId(event.target.value || null)}
              className="rounded-lg border border-port-border bg-port-card px-2.5 py-1.5 text-xs text-white"
            >
              <option value="">All accounts</option>
              {enabledAccounts.map((account) => <option key={account.id} value={account.id}>{account.label}</option>)}
            </select>
          </>
        )}
        <span className="text-xs text-gray-500">{lastSyncAt ? `Checked ${timeAgo(lastSyncAt)}` : 'Not checked yet'}</span>
        <button
          type="button"
          onClick={() => refresh()}
          disabled={syncing || noActiveAccounts}
          className="ml-auto inline-flex min-h-[36px] shrink-0 items-center gap-1.5 rounded-lg border border-port-border bg-port-card px-3 py-1.5 text-xs text-gray-200 disabled:opacity-60"
        >
          <RefreshCw size={12} className={syncing ? 'animate-spin' : ''} aria-hidden="true" />
          {syncing ? 'Checking…' : 'Refresh'}
        </button>
      </div>

      <SummaryTiles view={view} counts={shell.counts} onSelect={setView} />
      {shell.mutes?.length > 0 && <GitHubNotificationMutes mutes={shell.mutes} onChanged={replaceFirst} />}
      {(shell.counts?.['with-agents'] > 0 || (view === 'needs-you' && shell.counts?.clearable > 0)) && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          {shell.counts['with-agents'] > 0 && (
            <p className="flex items-center gap-1.5 text-xs text-gray-400">
              <Bot size={13} className="text-port-accent" aria-hidden="true" />
              {formatCount(shell.counts['with-agents'])} with an agent now
            </p>
          )}
          {view === 'needs-you' && shell.counts.clearable > 0 && (
            <button
              type="button"
              onClick={clearFinished}
              disabled={clearing}
              className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-port-border bg-port-card px-3 py-1.5 text-xs text-gray-200 hover:border-gray-500 disabled:opacity-60"
            >
              <CheckCheck size={13} aria-hidden="true" />
              {clearing ? 'Marking done…' : `Mark ${formatCount(shell.counts.clearable)} finished or read done`}
            </button>
          )}
        </div>
      )}

      {syncErrors.map(([id, state]) => (
        <p key={id} role="alert" className="rounded-lg border border-port-error/40 bg-port-error/10 p-2 text-xs text-port-error break-words">
          {accounts?.find((account) => account.id === id)?.label || id}: {state.lastError}
        </p>
      ))}

      <div className="grid min-w-0 grid-cols-1 gap-4 @5xl/page:grid-cols-[15rem_minmax(0,1fr)]">
        {(repoCounts.length > 1 || activeRepo !== null) && (
          <>
            <div className="hidden @5xl/page:block">
              <RepoFilter repos={repoCounts} repo={activeRepo} onSelect={setRepo} total={totalInView} />
            </div>
            <div className="@5xl/page:hidden">
              <label htmlFor={repoSelectId} className="sr-only">Repository</label>
              <select
                id={repoSelectId}
                value={activeRepo ?? '*'}
                onChange={(event) => setRepo(event.target.value === '*' ? null : event.target.value)}
                className="w-full rounded-lg border border-port-border bg-port-card px-2.5 py-2 text-sm text-white"
              >
                <option value="*">All repositories ({formatCount(totalInView)})</option>
                {repoCounts.map(([name, count]) => <option key={name} value={name}>{name || 'Advisories'} ({formatCount(count)})</option>)}
              </select>
            </div>
          </>
        )}
        <section
          aria-label="Notifications"
          className={`min-w-0 overflow-hidden rounded-xl border border-port-border bg-port-card ${repoCounts.length > 1 || activeRepo !== null ? '' : '@5xl/page:col-span-2'}`}
        >
          {/* Always mounted, so a screen reader hears the text when the last row leaves. */}
          <p role="status" className={emptyText ? 'p-6 text-center text-sm text-port-text-muted' : 'sr-only'}>{emptyText}</p>
          {isEmpty ? (
            noActiveAccounts ? (
              <NoActiveAccounts hasAccounts={accounts.length > 0} />
            ) : !lastSyncAt && (
              <div className="flex flex-col items-center gap-3 p-6 text-center text-sm text-gray-400">
                <p>GitHub has not been checked yet.</p>
                <button
                  type="button"
                  onClick={() => refresh()}
                  disabled={syncing}
                  className="port-btn port-btn-secondary inline-flex min-h-[36px] items-center gap-1.5 px-3 py-1.5 text-xs disabled:opacity-60"
                >
                  <RefreshCw size={12} className={syncing ? 'animate-spin' : ''} aria-hidden="true" />
                  Check now
                </button>
              </div>
            )
          ) : (
            <div className="min-w-0 divide-y divide-port-border">
              {rows.map((notification) => {
                const key = keyOf(notification);
                return (
                  <CollapsibleListItem key={key} removing={removing.has(key)} onExited={() => dropRow(key)}>
                    <GitHubNotificationCard
                      notification={notification}
                      accountLabel={labelFor(notification.accountId)}
                      busy={removing.has(key)}
                      onUpdated={applyUpdate}
                      onActionFailed={reconcileRow}
                    />
                  </CollapsibleListItem>
                );
              })}
            </div>
          )}
          {(hasMore || loadError || rows.length > 0) && (
            <InfiniteScrollFooter
              hasMore={hasMore}
              loading={pageLoading}
              error={loadError}
              onLoadMore={loadMore}
              label={`Load more (${formatCount(Math.max(inScope - rows.length, 0))} not shown)`}
              endLabel={`All ${formatCount(rows.length)} loaded`}
            />
          )}
        </section>
      </div>

      {threadId && routeAccountId && (
        <GitHubThreadDrawer accountId={routeAccountId} threadId={threadId} />
      )}
    </div>
  );
}
