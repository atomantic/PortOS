import { useEffect, useState, useLayoutEffect, useMemo, useRef } from 'react';
import { useNavigate, useParams } from '../lib/router/index.js';
import {
  ClipboardList,
  Plus,
  Clock3,
  Inbox,
  CalendarDays,
  ListTodo,
  Hourglass,
  Sparkles,
  History as HistoryIcon
} from '../components/icons';
import PageHeader from '../components/PageHeader';
import RuntimeInstallModal from '../components/install/RuntimeInstallModal';
import ActionQueueRow, { safeExternalHttpUrl } from '../components/review/ActionQueueRow';
import ActionDetailDrawer from '../components/review/ActionDetailDrawer';
import Banner from '../components/ui/Banner';
import CollapsibleListItem from '../components/ui/CollapsibleListItem';
import TabPills, { TabPanel } from '../components/ui/TabPills';
import TabbedSectionOutlet from '../components/TabbedSectionOutlet';
import useUrlParams from '../hooks/useUrlParams';
import { formatCount } from '../lib/formatters';
import { appendPostReturnPath } from '../lib/returnPath.js';
import { safeReadStorage, safeWriteStorage } from '../lib/safeStorage';
import { useActionQueue } from '../hooks/useActionQueue';
import {
  resolveReviewQueueItem,
  triageReviewQueueItem,
  promoteAskReviewQueueItem,
} from '../services/apiReview.js';
import { createThread } from '../services/apiBrainThreads.js';
import { normalizeBrainScanReportPath } from '../services/apiBrain.js';
import toast from '../components/ui/Toast';
import { updateNodeRuntime } from '../services/apiSystem.js';
import { usePortosRestartWatch } from '../hooks/usePortosRestartWatch';
import { useSingleFlight } from '../hooks/useSingleFlight';

const HARNESS_WARNING_KEY = 'portos-harness-release-warning-days';
const WARNING_DAYS = [0, 1, 3, 7];

const ACTION_VIEWS = [
  { id: 'today', label: 'Today', icon: CalendarDays },
  { id: 'all', label: 'All', icon: ListTodo },
  { id: 'waiting', label: 'Waiting', icon: Hourglass },
  { id: 'someday', label: 'Someday', icon: Sparkles },
  { id: 'snoozed', label: 'Snoozed', icon: Clock3 },
  { id: 'history', label: 'History', icon: HistoryIcon },
];
const ACTION_VIEW_IDS = new Set(ACTION_VIEWS.map(({ id }) => id));

const queueItemKey = (item) => JSON.stringify([item.id || '', item.occurrence ?? '', item.revision ?? '']);

// Past-tense outcome per queue operation, spoken after the user's own action clears a row.
const QUEUE_OUTCOME = {
  resolve: 'cleared', approve: 'approved', reject: 'rejected', complete: 'completed', dismiss: 'dismissed', reopen: 'reopened',
  snooze: 'snoozed', unsnooze: 'unsnoozed', 'mark-done': 'marked done', promote: 'promoted',
};
const queueOutcomeText = (item, operation) => `${item.title || 'Action'} ${QUEUE_OUTCOME[operation] || 'cleared'}`;

export default function Review() {
  const navigate = useNavigate();
  const { actionId } = useParams();
  const [searchParams, updateParams] = useUrlParams();
  const requestedActionView = searchParams.get('view');
  const actionView = ACTION_VIEW_IDS.has(requestedActionView) ? requestedActionView : 'today';
  const currentActionRoute = useRef(null);
  useLayoutEffect(() => {
    currentActionRoute.current = { actionId, actionView };
    return () => { currentActionRoute.current = null; };
  }, [actionId, actionView]);
  // A page the user has since opened or moved to is not replaced by an operation that started earlier.
  const routeStillShows = (route) => Boolean(currentActionRoute.current)
    && currentActionRoute.current.actionId === route.actionId
    && currentActionRoute.current.actionView === route.actionView;
  const [newTodo, setNewTodo] = useState('');

  // Cross-domain live queue (M42 P5). Source payloads remain live projections;
  // presentation decisions are durable server-side markers keyed by the row's
  // canonical action identity, occurrence, and revision.
  const { data: queue, error: queueError, loading: queueLoading, refetch: fetchQueue } = useActionQueue(actionView);
  const [dismissedQueueIds, setDismissedQueueIds] = useState(() => new Set());
  // Removed rows stay rendered (inert) until their collapse finishes, so focus can move on
  // to a neighbor even when the refreshed snapshot already dropped them. Keyed by id like
  // the rendered rows, so a new revision arriving mid-exit cannot strand an entry.
  const [removingQueueRows, setRemovingQueueRows] = useState(() => new Map());
  // The list stays mounted in a view after its last row leaves; it is the focus fallback.
  const [emptiedView, setEmptiedView] = useState(null);
  const [resolvingQueueIds, setResolvingQueueIds] = useState(() => new Set());
  // Set only by the user's own action once its refresh has landed; the effect below reads the
  // summary from that render, so the count is the one the screen shows after the row is gone.
  const [pendingOutcome, setPendingOutcome] = useState(null);
  // Alternating a trailing no-break space makes an identical repeat a DOM change, so it is read again.
  const [announcement, setAnnouncement] = useState({ text: '', flip: false });
  const [pendingHarnessUpdate, setPendingHarnessUpdate] = useState(null);
  const [updatingNode, setUpdatingNode] = useState(false);
  const { polling: nodeRestarting, captureBaseline } = usePortosRestartWatch({
    enabled: updatingNode,
    active: updatingNode,
    onRestart: () => setUpdatingNode(false),
    onFailure: ({ message }) => {
      setUpdatingNode(false);
      if (message) toast.error(message);
    },
  });
  const runNodeUpdate = useSingleFlight(async (version) => {
    setUpdatingNode(true);
    await captureBaseline();
    const result = await updateNodeRuntime(version).catch(() => null);
    if (!result || result.restart === false) setUpdatingNode(false);
  });
  const [harnessWarningDays, setHarnessWarningDays] = useState(() => {
    const stored = Number(safeReadStorage(HARNESS_WARNING_KEY));
    return WARNING_DAYS.includes(stored) ? stored : 0;
  });
  const saveHarnessWarningDays = (days) => {
    if (!WARNING_DAYS.includes(days)) return;
    setHarnessWarningDays(days);
    safeWriteStorage(HARNESS_WARNING_KEY, String(days));
  };

  const queueItems = useMemo(
    () => (queue?.items || []).filter(i => !dismissedQueueIds.has(queueItemKey(i))),
    [queue, dismissedQueueIds]);
  const queueRows = useMemo(() => {
    const rows = [...queueItems];
    for (const { item, index, view } of [...removingQueueRows.values()].sort((a, b) => a.index - b.index)) {
      if (view === actionView && !rows.some(row => row.id === item.id)) rows.splice(index, 0, item);
    }
    return rows;
  }, [queueItems, removingQueueRows, actionView]);
  const showQueueList = queueRows.length > 0 || emptiedView === actionView;
  const queueSourceErrors = useMemo(
    () => Object.entries(queue?.sources || {}).filter(([, s]) => s.error),
    [queue]);
  const queueSourceIncomplete = useMemo(
    () => Object.entries(queue?.sources || {}).filter(([, s]) => s.incomplete),
    [queue]);
  const liveAction = useMemo(
    () => (queue?.items || []).find((item) => item.id === actionId) || null,
    [queue, actionId]);
  // The drawer's item while it has unsaved edits or is saving, so a refresh cannot unmount the draft.
  const [heldAction, setHeldAction] = useState(null);
  const selectedAction = liveAction || (heldAction?.id === actionId ? heldAction : null);

  const handleCreateTodo = useSingleFlight(async (e) => {
    e.preventDefault();
    if (!newTodo.trim()) return;
    // Failure toasts via the shared request wrapper; keep the typed text so it can be retried.
    const thread = await createThread({ title: newTodo.trim() }).catch(() => null);
    if (!thread) return;
    setNewTodo('');
    await fetchQueue();
    if (thread.id) {
      const threadView = actionView === 'all' || actionView === 'today' ? actionView : 'today';
      navigate(`/review/${encodeURIComponent(`threads:${thread.id}`)}?view=${threadView}`);
    }
  }, () => newTodo.trim());

  // Counts drop the item at once; the row itself leaves in finishQueueExit.
  const handleQueueDismiss = (item) => {
    const index = queueRows.findIndex(row => row.id === item.id);
    if (index >= 0) {
      setRemovingQueueRows(prev => new Map(prev).set(item.id, { item, index, view: actionView }));
      setEmptiedView(actionView);
    }
    setDismissedQueueIds(prev => new Set(prev).add(queueItemKey(item)));
  };

  const finishQueueExit = (id) => {
    setRemovingQueueRows(prev => {
      const next = new Map(prev);
      next.delete(id);
      return next;
    });
  };

  // A local dismissal only bridges the refresh. The server's snapshot then decides,
  // so an unsnoozed or reopened item with the same key shows again. `outcome` is set
  // only for the user's own action and is announced once the refreshed queue renders.
  const refetchAfterDismiss = async (item, outcome) => {
    await fetchQueue();
    const key = queueItemKey(item);
    setDismissedQueueIds(prev => {
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
    if (outcome) setPendingOutcome(outcome);
  };

  const reviewReturnTo = actionId
    ? `/review/${encodeURIComponent(actionId)}?view=${actionView}`
    : `/review?view=${actionView}`;

  const handleQueueDrill = (item) => {
    if (!item.drillTo) return;
    const externalUrl = safeExternalHttpUrl(item.drillTo);
    if (externalUrl) window.open(externalUrl, '_blank', 'noopener,noreferrer');
    else {
      navigate(appendPostReturnPath(normalizeBrainScanReportPath(item.drillTo), reviewReturnTo));
    }
  };

  const handleQueueSelect = (item) => {
    navigate(`/review/${encodeURIComponent(item.id)}?view=${actionView}`);
  };

  const handleGitHubUpdated = (item, notification) => {
    const handled = notification.state !== 'open' || !notification.unread || notification.readOnGithub;
    // A muted alert leaves the queue too, so it exits the same way.
    const leaving = handled || notification.mutedInPortOS;
    if (leaving) handleQueueDismiss(item);
    if (leaving && actionId === item.id) {
      navigate(`/review?view=${actionView}`, { replace: true });
    }
    void (leaving ? refetchAfterDismiss(item, queueOutcomeText(item, 'resolve')) : fetchQueue());
  };

  const reconcileQueueOperation = async (item, outcome) => {
    // Dismiss immediately, then re-read the canonical source for status views.
    handleQueueDismiss(item);
    await refetchAfterDismiss(item, outcome);
    // The refresh can remove the drawer while its action is still in the URL.
    if (actionId === item.id && routeStillShows({ actionId, actionView })) {
      navigate(`/review?view=${actionView}`, { replace: true });
    }
  };

  // Saving a commitment in the drawer. When the refreshed view no longer holds it, return to the list.
  // A failed read or an unreadable source keeps the page, so a stale link still shows its warning.
  const handleCommitmentSaved = async () => {
    const route = { actionId, actionView };
    const saved = selectedAction;
    toast.success('Commitment saved');
    const refreshed = await fetchQueue();
    if (!saved || refreshed.error || !refreshed.data) return;
    if (refreshed.data.sources?.[saved.source]?.error) return;
    const stillInView = refreshed.data.items.some(row => row.id === saved.id);
    if (!stillInView && routeStillShows(route)) navigate(`/review?view=${actionView}`, { replace: true });
  };

  const runQueueOperation = useSingleFlight(async (item, perform, outcome) => {
    setResolvingQueueIds(prev => new Set(prev).add(item.id));
    try {
      // The API helpers toast failures. Keep the lock through reconciliation.
      const ok = await perform().then(() => true, () => false);
      if (ok) await reconcileQueueOperation(item, outcome);
      return ok;
    } finally {
      setResolvingQueueIds(prev => {
        const next = new Set(prev);
        next.delete(item.id);
        return next;
      });
    }
  }, item => item.id);

  const handleQueueResolve = (item, operation) => runQueueOperation(item, () =>
    resolveReviewQueueItem(item.id, operation ? { operation } : {}), queueOutcomeText(item, operation || 'resolve'));

  const handleQueueTriage = (item, operation, input = {}) => runQueueOperation(item, () =>
    triageReviewQueueItem(item.id, { operation, ...input }), queueOutcomeText(item, operation));

  const handleQueuePromoteAsk = (item, target, goalId) => runQueueOperation(item, () =>
    promoteAskReviewQueueItem(item.id, target, goalId ? { goalId } : {}), queueOutcomeText(item, 'promote'));

  const backToActions = () => navigate(`/review?view=${actionView}`, { replace: true });

  // Edits saved or discarded on a row that is gone: nothing is left to show, and the link is not stale.
  // An unreadable source proves no departure, so that page keeps its warning.
  const closeSettledAction = () => {
    if (liveAction || !queue || queue.sources?.[selectedAction?.source]?.error) return;
    backToActions();
  };

  const setActionView = (view) => {
    setDismissedQueueIds(new Set());
    setRemovingQueueRows(new Map());
    setEmptiedView(null);
    updateParams({ view });
  };

  const requiredCount = queueItems.filter(item => item.required === true).length;
  const lowerBound = queue?.partial || Boolean(queueError);
  const checksIncomplete = lowerBound && requiredCount === 0;
  const emptyQueue = queue && !lowerBound && queueItems.length === 0 && queueSourceErrors.length === 0;
  const emptyToday = emptyQueue && actionView === 'today';
  const pendingCount = queue && actionView !== 'history' ? queueItems.length : null;
  // Shown in the triage line and announced, so the two never disagree.
  const summaryText = emptyToday ? 'Nothing needs you today'
    : checksIncomplete ? 'Checks incomplete'
    : `${lowerBound ? 'At least ' : ''}${formatCount(requiredCount)} required`;

  useEffect(() => {
    if (!pendingOutcome) return;
    setAnnouncement(prev => ({ text: `${pendingOutcome}. ${summaryText}.`, flip: !prev.flip }));
    setPendingOutcome(null);
  }, [pendingOutcome, summaryText]);

  return (
    <div className="flex flex-col h-full min-h-0">
      <p role="status" className="sr-only">{announcement.text}{announcement.flip ? '\u00A0' : ''}</p>
      {(updatingNode || nodeRestarting) && <p role="status" className="rounded border border-port-warning/30 bg-port-warning/10 px-3 py-2 text-sm text-port-warning">Updating Node.js. This page reloads when PortOS is back.</p>}
      <PageHeader
        icon={ClipboardList}
        iconColor="text-white"
        title="Review Hub"
      />
      <div className="flex-1 min-h-0 overflow-auto p-4 md:p-6 space-y-3">
        <TabPills
          tabs={ACTION_VIEWS}
          activeTab={actionView}
          onChange={setActionView}
          ariaLabel="Actions views"
          controlsIdPrefix="actions-view"
        />
        <TabPanel prefix="actions-view" tabId={actionView} isolate={false} className="space-y-3">
          <TabbedSectionOutlet
            label={ACTION_VIEWS.find((view) => view.id === actionView)?.label || actionView}
            resetKey={actionView}
          >
          {actionId && !selectedAction && queue && !queueLoading && !queueError && !resolvingQueueIds.has(actionId) && (
            <Banner align="center" title="Action unavailable in this view" actions={
              <button type="button" onClick={backToActions} className="rounded border border-port-warning/30 px-3 py-2 hover:bg-port-warning/10">
                Back to Actions
              </button>
            } />
          )}

          {/* Triage summary */}
          <section className="flex flex-wrap gap-2">
            {emptyToday && (
              <span className="text-sm text-port-text">
                <span className="font-medium text-port-success">{summaryText}</span>
                {' · '}0 required
              </span>
            )}
            {queue && !emptyToday && <span className={`text-sm ${checksIncomplete ? 'text-port-text-muted' : 'text-port-text'}`}>{summaryText}</span>}
            {queueLoading && !queue && <span role="status">Loading actions…</span>}
            {queueError && <span role="alert">Actions unavailable{queue ? ' — showing last known actions' : ''}. <button type="button" onClick={fetchQueue} className="inline-flex items-center rounded border border-port-border px-2 py-1 text-xs text-gray-300 hover:text-white pointer-coarse:min-h-11">Retry</button></span>}
          </section>

          {/* Canonical Actions queue — live-pulled from Brain commitments, manual
              todos, Ask, CoS, GitHub, Messages, Health, and Backups. Shown whenever there
              are items OR a source failed to load (so the degraded-source notice
              isn't hidden behind an otherwise-empty queue). */}
          {(showQueueList || queueSourceErrors.length > 0 || queue?.partial) && (
            <section className="@container/page bg-port-card border border-port-border rounded-xl p-4 space-y-3">
              <div className="flex items-center justify-between gap-3">
                <h2 className="text-sm font-semibold text-white flex items-center gap-2">
                  <Inbox size={16} className="text-port-accent" />
                  Actions
                </h2>
                {queueItems.length > 0 && (
                  <span className="text-xs rounded-full px-2 py-0.5 bg-port-accent/10 text-port-accent border border-port-accent/20">
                    {formatCount(queueItems.length)} across domains
                  </span>
                )}
              </div>
              {showQueueList && (
                <div tabIndex={-1} role="group" aria-label="Action list">
                  {queueRows.map(item => (
                    <CollapsibleListItem
                      key={item.id}
                      removing={removingQueueRows.has(item.id)}
                      onExited={() => finishQueueExit(item.id)}
                      spacing="0.5rem"
                    >
                      <ActionQueueRow
                        item={item}
                        onSelect={handleQueueSelect}
                        onDrill={handleQueueDrill}
                        onResolve={handleQueueResolve}
                        onPromoteAsk={handleQueuePromoteAsk}
                        onTriage={handleQueueTriage}
                        onGitHubUpdated={handleGitHubUpdated}
                        onNodeUpdate={runNodeUpdate}
                        nodeUpdatePending={updatingNode || nodeRestarting || Boolean(pendingHarnessUpdate)}
                        onHarnessUpdate={setPendingHarnessUpdate}
                        harnessUpdatePending={Boolean(pendingHarnessUpdate) || updatingNode || nodeRestarting}
                        harnessWarningDays={harnessWarningDays}
                        onHarnessWarningDays={saveHarnessWarningDays}
                        actionLink={`/review/${encodeURIComponent(item.id)}?view=${actionView}`}
                        returnTo={reviewReturnTo}
                        detailOpen={item.id === actionId}
                        resolving={resolvingQueueIds.has(item.id)}
                      />
                    </CollapsibleListItem>
                  ))}
                </div>
              )}
              {queueSourceErrors.length > 0 && (
                <p role="status" className="text-xs text-gray-600">
                  Couldn&apos;t load: {queueSourceErrors.map(([, s]) => s.label).join(', ')}.
                </p>
              )}
              {queueSourceIncomplete.length > 0 && (
                <p role="status" className="text-xs text-gray-500">
                  Some checks for {queueSourceIncomplete.map(([, s]) => s.label).join(', ')} are unverified; automatic checks will retry.
                </p>
              )}
              {queue?.partial && (queueSourceIncomplete.length === 0 || Object.values(queue.sources || {}).some(source => source.truncation)) && (
                <p role="status" className="text-xs text-gray-500">
                  This bounded view may omit additional actions; open a source to see its complete list.
                </p>
              )}
            </section>
          )}

          {/* Quick Add */}
          <form onSubmit={handleCreateTodo} className="flex gap-2">
            <input
              type="text"
              value={newTodo}
              onChange={(e) => setNewTodo(e.target.value)}
              aria-label="Quick add action"
              placeholder="Quick add action..."
              className="flex-1 bg-port-card border border-port-border rounded-lg px-3 py-2 text-sm text-white placeholder-gray-500 focus:outline-hidden focus:border-port-accent"
            />
            <button
              type="submit"
              disabled={!newTodo.trim()}
              className="port-btn port-btn-primary flex gap-1.5"
            >
              <Plus size={16} />
              Add
            </button>
          </form>

          {emptyQueue && !emptyToday && <p className="text-sm text-port-text-muted">No actions in this view</p>}
          {pendingCount != null && (
            <p className="text-xs text-port-text-muted">{lowerBound ? 'At least ' : ''}{formatCount(pendingCount)} pending</p>
          )}
          </TabbedSectionOutlet>
        </TabPanel>
      </div>
      <ActionDetailDrawer
        key={selectedAction?.id || 'closed'}
        item={selectedAction}
        onClose={backToActions}
        onResolve={handleQueueResolve}
        onPromoteAsk={handleQueuePromoteAsk}
        onTriage={handleQueueTriage}
        triagePending={Boolean(actionId && resolvingQueueIds.has(actionId))}
        onSaved={handleCommitmentSaved}
        onRefresh={fetchQueue}
        onGitHubUpdated={handleGitHubUpdated}
        onDrill={handleQueueDrill}
        departed={Boolean(selectedAction) && !liveAction}
        onHold={setHeldAction}
        onSettled={closeSettledAction}
      />
      <RuntimeInstallModal
        open={Boolean(pendingHarnessUpdate)}
        runtime={pendingHarnessUpdate?.id}
        label={pendingHarnessUpdate?.label}
        title={`Updating ${pendingHarnessUpdate?.label || 'harness'}`}
        description="Running the harness updater."
        doneText="The updater finished."
        installUrlBase="/api/harnesses/review-update"
        params={pendingHarnessUpdate ? {
          expectedVersion: pendingHarnessUpdate.installedVersion,
          candidateVersion: pendingHarnessUpdate.candidateVersion,
          ticket: pendingHarnessUpdate.ticket,
        } : undefined}
        streamMethod="POST"
        onClose={() => setPendingHarnessUpdate(null)}
        onComplete={() => { void fetchQueue(); }}
      />
    </div>
  );
}
