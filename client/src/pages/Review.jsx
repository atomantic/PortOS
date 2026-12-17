import { useState, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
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
import ReviewHistoryDisclosure from '../components/review/ReviewHistoryDisclosure';
import Banner from '../components/ui/Banner';
import CollapsibleListItem from '../components/ui/CollapsibleListItem';
import TabPills, { tabButtonId } from '../components/ui/TabPills';
import useUrlParams from '../hooks/useUrlParams';
import { formatCount } from '../lib/formatters';
import { safeReadStorage, safeWriteStorage } from '../lib/safeStorage';
import { useActionQueue } from '../hooks/useActionQueue';
import { getCosLatestBriefing } from '../services/apiAgents.js';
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

const queueItemKey = (itemOrId) => {
  if (itemOrId && typeof itemOrId === 'object') {
    return JSON.stringify([itemOrId.id || '', itemOrId.occurrence ?? '', itemOrId.revision ?? '']);
  }
  return JSON.stringify([itemOrId || '', '', '']);
};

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
  const [briefing, setBriefing] = useState(null);
  const [newTodo, setNewTodo] = useState('');

  // Cross-domain live queue (M42 P5). Source payloads remain live projections;
  // presentation decisions are durable server-side markers keyed by the row's
  // canonical action identity, occurrence, and revision.
  const { data: queue, error: queueError, loading: queueLoading, refetch: fetchQueue } = useActionQueue(actionView);
  const [dismissedQueueIds, setDismissedQueueIds] = useState(() => new Set());
  // Removed rows stay rendered (inert) until their collapse finishes, so focus can move on
  // to a neighbor even when the refreshed snapshot already dropped them.
  const [removingQueueRows, setRemovingQueueRows] = useState(() => new Map());
  // The list stays mounted in a view after its last row leaves; it is the focus fallback.
  const [emptiedView, setEmptiedView] = useState(null);
  const [resolvingQueueIds, setResolvingQueueIds] = useState(() => new Set());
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
  const queueSourceErrors = useMemo(
    () => Object.entries(queue?.sources || {}).filter(([, s]) => s.error),
    [queue]);
  const queueSourceIncomplete = useMemo(
    () => Object.entries(queue?.sources || {}).filter(([, s]) => s.incomplete),
    [queue]);
  const selectedAction = useMemo(
    () => (queue?.items || []).find((item) => item.id === actionId) || null,
    [queue, actionId]);
  useEffect(() => {
    // A null answer (no report yet) means no briefing; the history disclosure reads `generatedAt`.
    getCosLatestBriefing({ silent: true })
      .catch(() => null)
      .then((latest) => setBriefing(latest ? { source: 'cos', content: latest.content, generatedAt: latest.date } : null));
  }, []);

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
    const key = queueItemKey(item);
    const index = queueRows.findIndex(row => row.id === item.id);
    if (index >= 0) {
      setRemovingQueueRows(prev => new Map(prev).set(key, { item, index, view: actionView }));
      setEmptiedView(actionView);
    }
    setDismissedQueueIds(prev => {
      const next = new Set(prev);
      next.add(key);
      return next;
    });
  };

  const finishQueueExit = (key) => {
    setRemovingQueueRows(prev => {
      const next = new Map(prev);
      next.delete(key);
      return next;
    });
  };

  // A local dismissal only bridges the refresh. The server's snapshot then decides,
  // so an unsnoozed or reopened item with the same key shows again.
  const refetchAfterDismiss = async (item) => {
    await fetchQueue();
    const key = queueItemKey(item);
    setDismissedQueueIds(prev => {
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
  };

  const handleQueueDrill = (item) => {
    if (!item.drillTo) return;
    const externalUrl = safeExternalHttpUrl(item.drillTo);
    if (externalUrl) window.open(externalUrl, '_blank', 'noopener,noreferrer');
    else navigate(normalizeBrainScanReportPath(item.drillTo));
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
    void (leaving ? refetchAfterDismiss(item) : fetchQueue());
  };

  const reconcileQueueOperation = async (item) => {
    // Dismiss immediately, then re-read the canonical source for status views.
    handleQueueDismiss(item);
    await refetchAfterDismiss(item);
    // The refresh can remove the drawer while its action is still in the URL.
    const route = currentActionRoute.current;
    if (actionId === item.id && route?.actionId === actionId && route.actionView === actionView) {
      navigate(`/review?view=${actionView}`, { replace: true });
    }
  };

  const runQueueOperation = useSingleFlight(async (item, perform) => {
    setResolvingQueueIds(prev => new Set(prev).add(item.id));
    try {
      // The API helpers toast failures. Keep the lock through reconciliation.
      const ok = await perform().then(() => true, () => false);
      if (ok) await reconcileQueueOperation(item);
      return ok;
    } finally {
      setResolvingQueueIds(prev => {
        const next = new Set(prev);
        next.delete(item.id);
        return next;
      });
    }
  }, item => item.id);

  const handleQueueResolve = (item, operation, input = {}) => runQueueOperation(item, () =>
    resolveReviewQueueItem(item.id, operation ? { operation, ...input } : {}));

  const handleQueueTriage = (item, operation, input = {}) => runQueueOperation(item, () =>
    triageReviewQueueItem(item.id, { operation, ...input }));

  const handleQueuePromoteAsk = (item, target, goalId) => runQueueOperation(item, () =>
    promoteAskReviewQueueItem(item.id, target, goalId ? { goalId } : {}));

  const backToActions = () => navigate(`/review?view=${actionView}`, { replace: true });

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

  return (
    <div className="flex flex-col h-full min-h-0">
      {(updatingNode || nodeRestarting) && <p role="status" className="rounded border border-port-warning/30 bg-port-warning/10 px-3 py-2 text-sm text-port-warning">Updating Node.js. This page reloads when PortOS is back.</p>}
      <PageHeader
        icon={ClipboardList}
        iconColor="text-white"
        title="Actions"
      />
      <div className="flex-1 min-h-0 overflow-auto p-4 md:p-6 space-y-3">
        <TabPills
          tabs={ACTION_VIEWS}
          activeTab={actionView}
          onChange={setActionView}
          ariaLabel="Actions views"
          mobileCompact
          mobileSelectId="actions-view-select"
          controlsIdPrefix="actions-view"
        />
        <div role="tabpanel" id={`actions-view-${actionView}`} aria-labelledby={tabButtonId('actions-view', actionView)} className="space-y-3">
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
                <span className="font-medium text-port-success">Nothing needs you today</span>
                {' · '}0 required
              </span>
            )}
            {queue && !emptyToday && (checksIncomplete
              ? <span className="text-sm text-port-text-muted">Checks incomplete</span>
              : <span className="text-sm text-port-text">{lowerBound ? 'At least ' : ''}{formatCount(requiredCount)} required</span>)}
            {queueLoading && !queue && <span role="status">Loading actions…</span>}
            {queueError && <span role="alert">Actions unavailable{queue ? ' — showing last known actions' : ''}. <button type="button" onClick={fetchQueue} className="inline-flex items-center rounded border border-port-border px-2 py-1 text-xs text-gray-300 hover:text-white pointer-coarse:min-h-11">Retry</button></span>}
          </section>

          {/* Canonical Actions queue — live-pulled from Brain commitments, manual
              todos, Ask, CoS, GitHub, Messages, Health, and Backups. Shown whenever there
              are items OR a source failed to load (so the degraded-source notice
              isn't hidden behind an otherwise-empty queue). */}
          {(queueRows.length > 0 || emptiedView === actionView || queueSourceErrors.length > 0 || queue?.partial) && (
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
              {(queueRows.length > 0 || emptiedView === actionView) && (
                <div tabIndex={-1} role="group" aria-label="Action list">
                  {queueRows.map(item => {
                    const key = queueItemKey(item);
                    return (
                      <CollapsibleListItem
                        key={item.id}
                        removing={removingQueueRows.has(key)}
                        onExited={() => finishQueueExit(key)}
                        spacing="0.5rem"
                      >
                        <ActionQueueRow
                          item={item}
                          onSelect={handleQueueSelect}
                          onDrill={handleQueueDrill}
                          onResolve={handleQueueResolve}
                          onPromoteAsk={handleQueuePromoteAsk}
                          onTriage={handleQueueTriage}
                          onFeedbackSaved={fetchQueue}
                          onGitHubUpdated={handleGitHubUpdated}
                          onNodeUpdate={runNodeUpdate}
                          nodeUpdatePending={updatingNode || nodeRestarting || Boolean(pendingHarnessUpdate)}
                          onHarnessUpdate={setPendingHarnessUpdate}
                          harnessUpdatePending={Boolean(pendingHarnessUpdate) || updatingNode || nodeRestarting}
                          harnessWarningDays={harnessWarningDays}
                          onHarnessWarningDays={saveHarnessWarningDays}
                          actionLink={`/review/${encodeURIComponent(item.id)}?view=${actionView}`}
                          detailOpen={item.id === actionId}
                          resolving={resolvingQueueIds.has(item.id)}
                        />
                      </CollapsibleListItem>
                    );
                  })}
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
              className="flex-1 bg-port-card border border-port-border rounded-lg px-3 py-2 text-sm text-white placeholder-gray-500 focus:outline-none focus:border-port-accent"
            />
            <button
              type="submit"
              disabled={!newTodo.trim()}
              className="px-3 py-2 bg-port-accent hover:bg-port-accent/80 disabled:opacity-40 disabled:cursor-not-allowed rounded-lg text-white text-sm font-medium transition-colors flex items-center gap-1.5"
            >
              <Plus size={16} />
              Add
            </button>
          </form>

          {emptyQueue && !emptyToday && <p className="text-sm text-port-text-muted">No actions in this view</p>}
          {(briefing || pendingCount != null) && (
            <ReviewHistoryDisclosure briefing={briefing} pendingCount={pendingCount} partial={lowerBound} />
          )}
        </div>
      </div>
      <ActionDetailDrawer
        key={selectedAction?.id || 'closed'}
        item={selectedAction}
        onClose={backToActions}
        onResolve={handleQueueResolve}
        onPromoteAsk={handleQueuePromoteAsk}
        onTriage={handleQueueTriage}
        triagePending={Boolean(actionId && resolvingQueueIds.has(actionId))}
        onSaved={fetchQueue}
        onGitHubUpdated={handleGitHubUpdated}
        onDrill={handleQueueDrill}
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
