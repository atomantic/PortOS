import { memo, useState, useEffect, useCallback, useMemo, useRef, Suspense } from 'react';
import { Link } from '../lib/router/index.js';
import { CardGridSkeleton } from '../components/ui/TabSkeleton';
import DashboardViewMenu from '../components/dashboard/DashboardViewMenu';
import LayoutPicker from '../components/dashboard/LayoutPicker';
import DashboardGrid, { readingOrderIds, reconcileGrid, synthesizeGrid } from '../components/dashboard/DashboardGrid.jsx';
import { lazyWithReload } from '../lib/lazyWithReload';
import useSwapFocus from '../hooks/useSwapFocus.js';

// Keep the layout editor modal and dock workspace out of the default grid
// dashboard chunk until the user opens layout editing or switches to dock view.
const LayoutEditor = lazyWithReload(() => import('../components/dashboard/LayoutEditor'));
const DashboardDockView = lazyWithReload(() => import('../components/dashboard/DashboardDockView.jsx'));
import { WIDGETS_BY_ID, FALLBACK_LAYOUT } from '../components/dashboard/widgetRegistry.jsx';
import { readLayoutCache, streamsForWidgets, writeLayoutCache } from '../components/dashboard/dashboardBoot.js';
import WidgetSkeleton from '../components/dashboard/WidgetSkeleton';
import SectionErrorBoundary from '../components/SectionErrorBoundary';
import FirstRunCard from '../components/onboarding/FirstRunCard.jsx';
import { DASHBOARD_LAYOUT_CHANGED } from '../constants/events.js';
import PageHeader from '../components/PageHeader';
import PageLayout from '../components/PageLayout';
import { ChevronsDownUp, GripHorizontal, Move, Save, X } from '../components/icons';
import { safeReadStorage, safeWriteStorage } from '../lib/safeStorage.js';
import { getApps } from '../services/apiApps.js';
import { getBrainOnThisDay } from '../services/apiBrain.js';
import { getCalendarAgenda } from '../services/apiCalendar.js';
import { deleteDashboardLayout, getDashboardLayouts, saveDashboardLayout, setActiveDashboardLayout } from '../services/apiDashboard.js';
import { getMeatspaceLoggingStats } from '../services/apiMeatspace.js';
import { getFeedStats } from '../services/apiMessages.js';
import { getSystemHealth } from '../services/apiSystem.js';
import { updateNavDomains } from '../services/apiAppShell.js';
import { getTribeCareSummary } from '../services/apiTribe.js';
import { useSocketResource } from '../hooks/useSocketResource';
import toast from '../components/ui/Toast';
import { FIRST_RUN_MISSIONS, allNavDomainsEnabledMap, getActiveMissionId } from '../lib/firstRunMissions.js';
import { pickActiveLayoutId, recordManualLayoutPick } from '../lib/timeWindow.js';
import { createLayoutSwitcher } from '../lib/layoutSwitch.js';
import UnsavedChangesConfirm from '../components/ui/UnsavedChangesConfirm';
import InlineConfirmRow from '../components/ui/InlineConfirmRow';
import useUnsavedChangesGuard from '../hooks/useUnsavedChangesGuard';
import useContainerWidth from '../hooks/useContainerWidth.js';
import { publishInstanceFeatures, useInstanceFeatures } from '../hooks/useInstanceFeatures.js';

const HEALTH_EVENTS = ['system:health:changed'];
const APP_EVENTS = ['apps:changed'];
const DASHBOARD_VIEW_MODE_KEY = 'portos.dashboard.viewMode';
const HEALTH_CHECK_DELAY_MS = 2500;

// Optional dashboardState streams, fetched only when a visible widget `needs`
// one.
const OPTIONAL_STREAMS = {
  tribeCare: () => getTribeCareSummary({ silent: true }),
  // Feeds are an operator read: a refused stream hides the widget without a toast on each dashboard load (#27449).
  feeds: () => getFeedStats({ silent: true, hostControlOptional: true }),
  meatspaceLogging: () => getMeatspaceLoggingStats({ silent: true }),
  calendarAgenda: () => getCalendarAgenda({ silent: true }),
  brainOnThisDay: () => getBrainOnThisDay({ silent: true }),
};

// Renders one widget body. Memoized so a widget that declares no `needs`
// (and so receives no dashboardState) skips the re-render each stream's
// arrival triggers in the page.
const WidgetBody = memo(function WidgetBody({ Component, dashboardState }) {
  return dashboardState ? <Component dashboardState={dashboardState} /> : <Component />;
});

export default function Dashboard() {
  // Read once: the cached copy of the last confirmed layouts paints the grid
  // before the layouts GET returns (see dashboardBoot.js).
  const [layoutCache] = useState(readLayoutCache);
  // null means the first apps read has not completed. Keep that distinct from
  // a successful empty response so the Apps tile cannot flash its empty-state
  // CTA while an existing installation is still being read.
  const [streams, setStreams] = useState({});
  const [layoutsError, setLayoutsError] = useState(null);

  const [layouts, setLayouts] = useState(() => layoutCache?.layouts ?? []);
  const [layoutsLoading, setLayoutsLoading] = useState(true);
  // True once the server has answered a layouts read this mount. Until then a
  // cached layout is display-only: layout edits stay hidden so nothing saves
  // a grid the server may have moved past.
  const [layoutsConfirmed, setLayoutsConfirmed] = useState(false);
  const [layoutLimits, setLayoutLimits] = useState(null);
  const [activeLayoutId, setActiveLayoutId] = useState(() => (
    layoutCache ? pickActiveLayoutId(layoutCache.activeLayoutId, layoutCache.layouts, false) : null
  ));
  // Optimistic active-layout switching with the server-confirmed baseline and
  // the latest-generation revert gate (see lib/layoutSwitch.js). Held in state
  // only so the factory runs once; it never changes and never re-renders.
  const [layoutSwitcher] = useState(() => createLayoutSwitcher({ setDisplayed: setActiveLayoutId }));
  const [editorOpen, setEditorOpen] = useState(false);
  // Grid edit mode is local — entered via the "Arrange" button. Holds an
  // in-flight grid snapshot the user can Save/Cancel without touching the
  // server until they commit.
  const [editingGrid, setEditingGrid] = useState(false);
  const arrangeRef = useSwapFocus(editingGrid);
  const [draftGrid, setDraftGrid] = useState(null);
  const [savingGrid, setSavingGrid] = useState(false);
  // Grid as it stood when Arrange began, so a drag that lands back where it
  // started doesn't count as unsaved work.
  const [gridBaseline, setGridBaseline] = useState(null);
  const [confirmingCancel, setConfirmingCancel] = useState(false);
  // Which affordance the grid is actually offering. Reported by DashboardGrid
  // rather than derived from a Tailwind `sm:` breakpoint, because the grid
  // measures its own CONTAINER — page padding makes that narrower than the
  // viewport, so the two disagree in a ~30px band and the hint would describe
  // handles that aren't on screen.
  const [gridIsMobile, setGridIsMobile] = useState(false);
  const [viewMode, setViewMode] = useState(() => (safeReadStorage(DASHBOARD_VIEW_MODE_KEY) === 'dock' ? 'dock' : 'grid'));
  const [bodyRef, dashboardWidth] = useContainerWidth();
  const [dockMenuHost, setDockMenuHost] = useState(null);
  const canDock = dashboardWidth >= 1000;
  const showDock = canDock && !editingGrid && viewMode === 'dock';
  const toggleViewMode = () => {
    const next = viewMode === 'dock' ? 'grid' : 'dock';
    safeWriteStorage(DASHBOARD_VIEW_MODE_KEY, next);
    setViewMode(next);
  };
  const [restoringDomains, setRestoringDomains] = useState(false);
  const { features, domains, error: featuresError, isDomainEnabled, reload: reloadFeatures } = useInstanceFeatures();
  const featuresReady = features !== null || Boolean(featuresError);
  const domainGate = Array.isArray(domains) ? isDomainEnabled : undefined;

  const fetchStreams = useCallback((names) => Promise.all(names
    .filter((name) => Object.hasOwn(OPTIONAL_STREAMS, name))
    .map((name) => OPTIONAL_STREAMS[name]()
      .catch(() => null)
      .then((value) => setStreams((prev) => ({ ...prev, [name]: value }))))), []);

  // One-shot per mount — guards against re-evaluation stomping manual picks.
  // Serialization across concurrent writers (auto-window + manual pick +
  // palette pick) lives server-side in dashboardLayouts.js's `layoutsWriteTail`;
  // no client-side queue needed.
  const autoSwitchedRef = useRef(false);
  const fetchLayoutsRef = useRef(null);

  useEffect(() => {
    let cancelled = false;
    let latestRead = 0;
    const fetchLayouts = () => {
      const read = ++latestRead;
      const isStale = () => cancelled || read !== latestRead;
      setLayoutsLoading(true);
      return getDashboardLayouts({ silent: true })
        .then((data) => {
          if (isStale()) return;
          setLayouts(data.layouts);
          // The server's stored active id is the confirmed baseline until/unless
          // the auto-switch PUT below lands.
          layoutSwitcher.confirm(data.activeLayoutId);
          const desiredActiveId = pickActiveLayoutId(data.activeLayoutId, data.layouts, autoSwitchedRef.current);
          setActiveLayoutId(desiredActiveId);
          if (desiredActiveId === data.activeLayoutId) {
            autoSwitchedRef.current = true;
          } else {
            // Server's layoutsWriteTail serializes against concurrent manual
            // picks, so this fire-and-forget can't clobber a later click. Only
            // mark "auto-switched" after the PUT settles so a failing server
            // gets retried on the next mount.
            layoutSwitcher.switchTo(
              desiredActiveId,
              setActiveDashboardLayout(desiredActiveId).then(() => { autoSwitchedRef.current = true; }),
              { isCancelled: () => cancelled },
            );
          }
          if (data.limits) setLayoutLimits(data.limits);
          setLayoutsConfirmed(true);
          setLayoutsError(null);
        })
        .catch((err) => { if (!isStale()) setLayoutsError(err.message || 'Could not load layouts'); })
        .finally(() => { if (!isStale()) setLayoutsLoading(false); });
    };

    fetchLayoutsRef.current = fetchLayouts;
    fetchLayouts();

    // External switchers (the ⌘K palette) fire this event after writing
    // to the server so the Dashboard re-syncs even when already on `/`
    // (where navigate('/') would be a no-op and no remount happens).
    window.addEventListener(DASHBOARD_LAYOUT_CHANGED, fetchLayouts);
    return () => {
      cancelled = true;
      fetchLayoutsRef.current = null;
      window.removeEventListener(DASHBOARD_LAYOUT_CHANGED, fetchLayouts);
    };
  }, [layoutSwitcher]);

  // Falls back to a local minimal layout only AFTER the initial fetch has
  // settled so the spinner isn't rendered alongside a flash of fallback
  // widgets. A failed refresh preserves the prior `layouts` (the .catch()
  // branch doesn't reset them); a failed/empty initial load then shows
  // the fallback so the dashboard stays usable until recovery.
  const activeLayout = useMemo(() => {
    const found = layouts.find((l) => l.id === activeLayoutId) || layouts[0];
    if (found) return found;
    return layoutsLoading ? undefined : FALLBACK_LAYOUT;
  }, [layouts, activeLayoutId, layoutsLoading]);

  const layoutKnown = !!activeLayout;
  const enabledWidgetIds = useMemo(() => {
    // Require a confirmed enablement before mounting or fetching a feature's widgets.
    const enabledFeatures = new Set((features ?? []).filter((feature) => feature.enabled === true).map((feature) => feature.id));
    return (activeLayout?.widgets ?? []).filter((id) => {
      const widget = WIDGETS_BY_ID[id];
      return widget
        && (!widget.feature || enabledFeatures.has(widget.feature))
        && (!widget.domain || isDomainEnabled(widget.domain));
    });
  }, [activeLayout, features, isDomainEnabled]);

  const hiddenByDomainWidgets = useMemo(() => {
    if (!Array.isArray(domains) || !activeLayout) return [];
    const enabledFeatures = new Set((features ?? []).filter((feature) => feature.enabled === true).map((feature) => feature.id));
    return (activeLayout.widgets ?? []).filter((id) => {
      const widget = WIDGETS_BY_ID[id];
      return widget
        && (!widget.feature || enabledFeatures.has(widget.feature))
        && widget.domain
        && !isDomainEnabled(widget.domain);
    });
  }, [activeLayout, features, domains, isDomainEnabled]);

  const activeMission = useMemo(() => {
    const id = getActiveMissionId(domains);
    return id ? FIRST_RUN_MISSIONS.find((mission) => mission.id === id) || null : null;
  }, [domains]);

  const showAllSections = useCallback(async () => {
    if (restoringDomains) return;
    setRestoringDomains(true);
    try {
      const result = await updateNavDomains(allNavDomainsEnabledMap(), { silent: true });
      if (result?.features) {
        publishInstanceFeatures(result.features, { groups: result.groups, domains: result.domains });
      } else {
        await reloadFeatures().catch(() => null);
      }
      toast.success('Showing all sections');
    } catch (err) {
      toast.error(err?.message || 'Could not show all sections');
    } finally {
      setRestoringDomains(false);
    }
  }, [restoringDomains, reloadFeatures]);
  const neededStreams = useMemo(() => streamsForWidgets(enabledWidgetIds), [enabledWidgetIds]);
  const neededKey = neededStreams.join(',');
  const neededRef = useRef(neededStreams);
  neededRef.current = neededStreams;
  const fetchedStreamsRef = useRef(new Set());

  const needsHealth = neededStreams.includes('health');
  const { data: health, loading: healthLoading, refetch: refreshHealth } = useSocketResource(
    ({ signal }) => getSystemHealth({ silent: true, signal }),
    { namespace: 'readiness', events: HEALTH_EVENTS, enabled: needsHealth, resourceKey: needsHealth }
  );
  const [healthCheckDelayed, setHealthCheckDelayed] = useState(false);
  const shouldShowHealthBadge = !layoutKnown || needsHealth;

  // Local-only UI timer: transition out of "Checking server" if the initial
  // health probe is slow so the header never appears stalled.
  useEffect(() => {
    if (!shouldShowHealthBadge || health || !healthLoading) {
      setHealthCheckDelayed(false);
      return undefined;
    }
    const timer = setTimeout(() => setHealthCheckDelayed(true), HEALTH_CHECK_DELAY_MS);
    return () => clearTimeout(timer);
  }, [shouldShowHealthBadge, health, healthLoading]);

  const { data: apps, loading: appsLoading, error: appsFailure, refetch: fetchApps } = useSocketResource(
    () => getApps({ silent: true }), { events: APP_EVENTS, enabled: neededStreams.includes('apps') }
  );
  const dataError = appsFailure && (appsFailure.message || 'Could not load apps');

  const appList = useMemo(() => (Array.isArray(apps) ? apps : []), [apps]);
  // Failed FIRST read (no data ever landed): widgets show Retry instead of an
  // empty/zero view. After a successful read, failures keep the loaded data
  // and surface only through the page banner below.
  const appsError = apps === null && dataError ? dataError : null;
  const sortedApps = useMemo(() =>
    [...appList].sort((a, b) => {
      const archiveDiff = (a.archived ? 1 : 0) - (b.archived ? 1 : 0);
      if (archiveDiff !== 0) return archiveDiff;
      return a.name.localeCompare(b.name);
    }),
    [appList]
  );

  const activeApps = useMemo(() => appList.filter((a) => !a.archived), [appList]);
  const appStats = useMemo(() => ({
    total: activeApps.length,
    online: activeApps.filter((a) => a.overallStatus === 'online').length,
    stopped: activeApps.filter((a) => a.overallStatus === 'stopped').length,
    notStarted: activeApps.filter((a) => a.overallStatus === 'not_started' || a.overallStatus === 'not_found').length,
    // Crashed PM2 process (`errored`): needs a Restart, not "offline".
    error: activeApps.filter((a) => a.overallStatus === 'error').length,
    // PM2 read failed for these — status unavailable, NOT confidently stopped.
    // Non-PM2 (`n/a`) apps fall in no bucket, so the buckets do not always sum to `total`.
    unknown: activeApps.filter((a) => a.degraded).length,
  }), [activeApps]);

  // Refresh the first-paint copy whenever the server-confirmed view changes.
  useEffect(() => {
    if (layoutsConfirmed) writeLayoutCache(layouts, activeLayoutId);
  }, [layoutsConfirmed, layouts, activeLayoutId]);

  // Data reads start only once a layout is known (instantly from the cache) and
  // only for streams its widgets need, so the layouts read is never queued
  // behind them on a phone's handful of connections.
  const fetchData = useCallback(async (includeApps = true) => {
    const needed = neededRef.current;
    needed.forEach((name) => fetchedStreamsRef.current.add(name));
    await Promise.all([
      includeApps && needed.includes('health') ? refreshHealth() : null,
      includeApps && needed.includes('apps') ? fetchApps() : null,
      fetchStreams(needed),
    ]);
  }, [fetchApps, fetchStreams, refreshHealth]);

  const initialFetchDoneRef = useRef(false);
  useEffect(() => {
    if (!layoutKnown) return;
    if (!initialFetchDoneRef.current) {
      initialFetchDoneRef.current = true;
      fetchData(false);
      return;
    }
    // A layout switch that adds a widget fetches just the streams it brings.
    const added = neededRef.current.filter((name) => !fetchedStreamsRef.current.has(name));
    if (added.length === 0) return;
    added.forEach((name) => fetchedStreamsRef.current.add(name));
    fetchStreams(added);
  }, [layoutKnown, neededKey, fetchData, fetchStreams]);

  const { tribeCare = null, feeds = null, meatspaceLogging = null, calendarAgenda = null, brainOnThisDay = null } = streams;
  const dashboardState = useMemo(
    () => ({ apps: appList, appsLoading, appsError, refetchApps: fetchApps, sortedApps, activeApps, appStats, health: health ?? null, tribeCare, feeds, meatspaceLogging, calendarAgenda, brainOnThisDay, refetch: fetchData, refetchHealth: refreshHealth }),
    [appList, appsLoading, appsError, fetchApps, sortedApps, activeApps, appStats, health, tribeCare, feeds, meatspaceLogging, calendarAgenda, brainOnThisDay, fetchData, refreshHealth]
  );

  const visibleWidgets = useMemo(
    () => enabledWidgetIds.map((id) => WIDGETS_BY_ID[id]).filter((w) => !w.gate || w.gate(dashboardState)),
    [enabledWidgetIds, dashboardState]
  );

  // Build the grid the renderer actually uses:
  //   - If the user is mid-edit, prefer the local draft and hide newly disabled features.
  //   - Else, if the layout has a saved grid, reconcile it against the
  //     visible-widget list (fills in gaps, drops gated/missing widgets).
  //   - Else (legacy / unmigrated layouts), synthesize a row-flow grid from
  //     the widget order so the layout opens looking like it always has.
  const visibleIds = useMemo(() => visibleWidgets.map((w) => w.id), [visibleWidgets]);
  const renderGrid = useMemo(() => {
    if (editingGrid && draftGrid) return draftGrid.filter(({ id }) => enabledWidgetIds.includes(id));
    if (!activeLayout) return [];
    if (Array.isArray(activeLayout.grid) && activeLayout.grid.length > 0) {
      return reconcileGrid(activeLayout.grid, visibleIds);
    }
    return synthesizeGrid(visibleIds);
  }, [editingGrid, draftGrid, activeLayout, enabledWidgetIds, visibleIds]);

  // Cancel grid edit mode whenever the user switches layouts so unsaved
  // positional edits don't bleed across layouts.
  useEffect(() => {
    setEditingGrid(false);
    setDraftGrid(null);
    setGridBaseline(null);
    setConfirmingCancel(false);
  }, [activeLayoutId]);

  // Stable identity so DashboardGrid's memoized cells actually bail out — a
  // fresh closure here would re-render every widget on each drag tick.
  const renderWidget = useCallback((item) => {
    const meta = WIDGETS_BY_ID[item.id];
    if (!meta) return null;
    // Per-cell ErrorBoundary + Suspense so a crashing or slow widget can't take down sibling cells.
    return (
      <SectionErrorBoundary
        variant="card"
        label={meta.label}
        resetKey={`${activeLayoutId ?? 'default'}:${item.id}`}
      >
        <Suspense fallback={<WidgetSkeleton label={meta.label} />}>
          <WidgetBody Component={meta.Component} dashboardState={meta.needs ? dashboardState : undefined} />
        </Suspense>
      </SectionErrorBoundary>
    );
  }, [dashboardState, activeLayoutId]);

  const startGridEdit = () => {
    setDraftGrid(renderGrid);
    setGridBaseline(renderGrid);
    setEditingGrid(true);
  };

  const exitGridEdit = () => {
    setEditingGrid(false);
    setDraftGrid(null);
    setGridBaseline(null);
    setConfirmingCancel(false);
  };

  const gridDirty = editingGrid && Boolean(draftGrid) && JSON.stringify(draftGrid) !== JSON.stringify(gridBaseline);
  const gridGuard = useUnsavedChangesGuard(gridDirty && !savingGrid);

  const cancelGridEdit = () => {
    if (gridDirty) { setConfirmingCancel(true); return; }
    exitGridEdit();
  };

  const saveGridEdit = async () => {
    if (!activeLayout || !draftGrid) return;
    setSavingGrid(true);
    // Rewrite `widgets` in the grid's reading order too. The grid is what the
    // renderer reads, so leaving the widget list in its old order would make
    // LayoutEditor list widgets in an order the dashboard doesn't show —
    // widgets hidden by a gate keep their relative position at the end.
    const orderedIds = readingOrderIds(draftGrid);
    const orderedSet = new Set(orderedIds);
    const widgets = [
      ...orderedIds,
      ...activeLayout.widgets.filter((id) => !orderedSet.has(id)),
    ];
    const preservedHiddenGrid = (activeLayout.grid ?? [])
      .filter((item) => !orderedSet.has(item.id) && activeLayout.widgets.includes(item.id))
      .map((item, idx) => ({ ...item, order: draftGrid.length + idx }));
    const nextGrid = [...draftGrid, ...preservedHiddenGrid];
    const ok = await saveDashboardLayout(activeLayout.id, { name: activeLayout.name, widgets, grid: nextGrid })
      .then((result) => { setLayouts(result.layouts); return true; }, () => false);
    setSavingGrid(false);
    if (!ok) return;
    exitGridEdit();
    toast.success('Layout saved');
  };

  const selectLayout = async (id) => {
    recordManualLayoutPick(id);
    await layoutSwitcher.switchTo(id, setActiveDashboardLayout(id));
  };

  // Preserve the existing grid on widget add/remove so positional edits
  // don't get wiped when the user toggles a widget in the LayoutEditor.
  // reconcileGrid drops removed widgets and appends any new ones at the
  // bottom, mirroring what the renderer does at view time.
  //
  // The renderer reads the grid, not `widgets` — so a Move up/down in the
  // editor is invisible unless the grid is re-flowed to the new order. The
  // editor tells us when that's what the save is (`reordered`) rather than us
  // inferring it from the two orders disagreeing; see reconcileGrid (#4132).
  const saveLayout = async ({ id, name, widgets, activateWindow, reordered }) => {
    const existing = layouts.find((l) => l.id === id);
    const baseGrid = (existing?.grid && existing.grid.length > 0)
      ? existing.grid
      : synthesizeGrid(existing?.widgets ?? widgets);
    const nextGrid = reconcileGrid(baseGrid, widgets, { reorder: reordered });
    const result = await saveDashboardLayout(id, { name, widgets, grid: nextGrid, activateWindow });
    setLayouts(result.layouts);
  };

  const duplicateLayout = async ({ id, name, widgets, activateWindow, reordered }) => {
    // New layouts inherit the current renderGrid so "Save as new…" from a
    // visually-arranged dashboard captures what the user actually sees.
    const sourceGrid = renderGrid && renderGrid.length > 0 ? renderGrid : synthesizeGrid(widgets);
    const grid = reconcileGrid(sourceGrid, widgets, { reorder: reordered });
    const result = await saveDashboardLayout(id, { name, widgets, grid, activateWindow });
    setLayouts(result.layouts);
    // switchTo bumps the switch generation only now — AFTER the save resolved.
    // Bumping at function entry would let a still-in-flight save prematurely
    // supersede (and suppress the failure revert of) an unrelated in-flight
    // selectLayout, and a rejected save must not switch at all.
    // Lock in for the day so a window-driven auto-switch on the next mount
    // doesn't bump the user off the brand-new layout they just created.
    recordManualLayoutPick(id);
    await layoutSwitcher.switchTo(id, setActiveDashboardLayout(id));
  };

  const deleteLayoutById = async (id) => {
    const result = await deleteDashboardLayout(id);
    setLayouts(result.layouts);
    setActiveLayoutId(result.activeLayoutId);
    // The server chose the post-delete active layout — it's now the
    // confirmed baseline a later failed switch should revert to.
    layoutSwitcher.confirm(result.activeLayoutId);
    toast.success('Layout deleted');
  };

  const hasConfirmedDashboardRead = layoutsConfirmed
    || apps !== null
    || Object.values(streams).some((value) => value !== null);

  // Muted while the first health read is pending, so a slow read on a phone
  // doesn't flash "offline" red at a server that is up. Once another Dashboard
  // read confirms the server is answering (or after a short local threshold),
  // transition cleanly out of "Checking server" so the header never stalls.
  const healthLabel = health
    ? 'Server online'
    : !healthLoading
      ? 'Server offline'
      : hasConfirmedDashboardRead
        ? 'Server connected'
        : healthCheckDelayed
          ? 'Health check delayed'
          : 'Checking server';
  const healthClass = health ? 'text-port-success' : healthLoading ? 'text-port-text-muted' : 'text-port-error';

  return (
    <PageLayout
      bodyProps={{ ref: bodyRef }}
      bodyClassName={showDock ? 'flex flex-col overflow-hidden' : 'overflow-auto space-y-3 p-4 md:p-6'}
      header={(
        /* The shared PageHeader owns the page <h1> (#7245) — it must precede
            FirstRunCard so the rendered outline opens at level 1 and the card's
            own heading sits one level under it. The server-health status rides in
            the actions slot, PageHeader's documented place for status badges. */
        <PageHeader
          title="Dashboard"
          actions={(
            <>
              {shouldShowHealthBadge && <span
                role="status"
                className={`text-xs ${healthClass}`}
              >
                {healthLabel}
              </span>}
              {layoutsConfirmed && layouts.length > 0 && !editingGrid && (
                <LayoutPicker
                  layouts={layouts}
                  activeLayoutId={activeLayoutId}
                  isDomainEnabled={domainGate}
                  onSelect={selectLayout}
                  onEdit={() => setEditorOpen(true)}
                />
              )}
              {showDock && visibleWidgets.length > 0 && <div ref={setDockMenuHost} />}
              {layoutsConfirmed && !editingGrid && !showDock && activeLayout && visibleWidgets.length > 0 && (
                <button
                  ref={arrangeRef}
                  type="button"
                  onClick={startGridEdit}
                  className="port-studio-btn"
                  title="Reorder, move and resize widgets"
                >
                  <Move size={13} aria-hidden="true" />
                  <span className="max-sm:sr-only">Arrange</span>
                </button>
              )}
              {editingGrid && (
                <>
                  <button
                    ref={arrangeRef}
                    type="button"
                    onClick={cancelGridEdit}
                    disabled={savingGrid}
                    className="port-studio-btn"
                  >
                    <X size={13} aria-hidden="true" />
                    <span className="max-sm:sr-only">Cancel</span>
                  </button>
                  <button
                    type="button"
                    onClick={saveGridEdit}
                    disabled={savingGrid}
                    className="port-studio-btn port-studio-btn-primary"
                  >
                    <Save size={13} aria-hidden="true" />
                    <span className="max-sm:sr-only">{savingGrid ? 'Saving…' : 'Save layout'}</span>
                  </button>
                </>
              )}
              <DashboardViewMenu
                canToggleDock={canDock && layoutsConfirmed && !editingGrid && visibleWidgets.length > 0}
                viewMode={viewMode}
                onToggleViewMode={toggleViewMode}
              />
            </>
          )}
        />
      )}>
      <FirstRunCard />

      <UnsavedChangesConfirm
        guard={gridGuard}
        when={!savingGrid}
        question="Discard your unsaved widget arrangement?"
        label="Discard unsaved widget arrangement"
        onDiscard={() => { exitGridEdit(); gridGuard.proceed(); }}
      />
      {confirmingCancel && gridDirty && !gridGuard.blocked && (
        <InlineConfirmRow
          variant="separator"
          tone="warning"
          question="Discard your unsaved widget arrangement?"
          confirmText="Discard"
          cancelText="Keep editing"
          onConfirm={exitGridEdit}
          onCancel={() => setConfirmingCancel(false)}
          aria-label="Discard unsaved widget arrangement"
        />
      )}

      {dataError && !appsError && (
        <div role="status" className="flex items-center justify-between gap-3 p-4 bg-port-error/20 border border-port-error rounded-lg text-port-error">
          <span>{dataError}</span>
          <button type="button" onClick={fetchApps} className="shrink-0 px-3 py-1.5 min-h-10 rounded-lg border border-port-error hover:bg-port-error/20 text-sm">
            Retry
          </button>
        </div>
      )}
      {layoutsError && (
        <div className="flex items-center justify-between gap-3 p-4 bg-port-error/20 border border-port-error rounded-lg text-port-error">
          <span role="status" className="min-w-0 break-words">Layouts: {layoutsError}</span>
          <button type="button" onClick={() => fetchLayoutsRef.current?.()} disabled={layoutsLoading} className="shrink-0 px-3 py-1.5 min-h-10 rounded-lg border border-port-error hover:bg-port-error/20 text-sm disabled:opacity-50">
            Retry
          </button>
        </div>
      )}

      {hiddenByDomainWidgets.length > 0 && visibleWidgets.length > 0 && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-port-accent/30 bg-port-card px-4 py-2.5 text-xs"
        >
          <p className="text-port-text-muted">
            {activeMission ? (
              <>
                Dashboard filtered to <span className="font-medium text-port-accent">{activeMission.label}</span>
                {' · '}
                {hiddenByDomainWidgets.length} {hiddenByDomainWidgets.length === 1 ? 'widget' : 'widgets'} from hidden sections {hiddenByDomainWidgets.length === 1 ? 'is' : 'are'} hidden
              </>
            ) : (
              <>
                {hiddenByDomainWidgets.length} {hiddenByDomainWidgets.length === 1 ? 'widget' : 'widgets'} from hidden sidebar sections {hiddenByDomainWidgets.length === 1 ? 'is' : 'are'} hidden
              </>
            )}
          </p>
          <div className="flex flex-wrap items-center gap-4">
            <button
              type="button"
              onClick={showAllSections}
              disabled={restoringDomains}
              className="font-medium text-port-accent hover:underline disabled:opacity-50"
            >
              {restoringDomains ? 'Showing all…' : 'Show all sections'}
            </button>
            <Link
              to="/settings/features"
              className="text-port-text-muted transition-colors hover:text-port-text"
            >
              Settings → Features
            </Link>
          </div>
        </div>
      )}

      {layoutsLoading && !layoutsError && !activeLayout && (
        <CardGridSkeleton label="Loading dashboard layout" cards={4} gridColsClass="sm:grid-cols-2 xl:grid-cols-3" />
      )}

      {!layoutsLoading && featuresReady && activeLayout && visibleWidgets.length === 0 && (
        hiddenByDomainWidgets.length > 0 ? (
          <div className="rounded-xl border border-port-border bg-port-card p-8 text-center">
            <p className="text-sm text-port-text">
              {hiddenByDomainWidgets.length === 1
                ? 'This layout’s widget is hidden because its sidebar section is hidden.'
                : `All ${hiddenByDomainWidgets.length} widgets in this layout are hidden because their sidebar sections are hidden.`}
            </p>
            <p className="mt-1 text-xs text-port-text-muted">
              Show all sections to restore filtered widgets, or edit this layout to add core widgets.
            </p>
            <div className="mt-4 flex flex-wrap items-center justify-center gap-3">
              <button
                type="button"
                onClick={showAllSections}
                disabled={restoringDomains}
                className="port-btn port-btn-primary text-xs"
              >
                {restoringDomains ? 'Showing all…' : 'Show all sections'}
              </button>
              {layoutsConfirmed && (
                <button
                  type="button"
                  onClick={() => setEditorOpen(true)}
                  className="port-btn port-btn-secondary text-xs"
                >
                  Edit layouts…
                </button>
              )}
              <Link
                to="/settings/features"
                className="text-xs text-port-text-muted transition-colors hover:text-port-text"
              >
                Settings → Features
              </Link>
            </div>
          </div>
        ) : (
          <div className="bg-port-card border border-port-border rounded-xl p-8 text-center text-port-text-muted">
            This layout has no widgets. Click the layout picker and choose &ldquo;Edit layouts…&rdquo; to add some.
          </div>
        )
      )}

      {visibleWidgets.length > 0 && (
        showDock ? (
          <Suspense fallback={<CardGridSkeleton label="Loading dashboard dock" cards={4} gridColsClass="sm:grid-cols-2 xl:grid-cols-3" />}>
            <DashboardDockView
              key={activeLayout?.id}
              layoutId={activeLayout?.id}
              grid={renderGrid}
              layoutName={activeLayout?.name}
              menuHost={dockMenuHost}
              visibleWidgets={visibleWidgets}
              isFiltered={hiddenByDomainWidgets.length > 0}
              renderWidget={renderWidget}
            />
          </Suspense>
        ) : (
          <>
            {editingGrid && (
              <div className="rounded-lg border border-port-accent/40 bg-port-accent/5 px-3 py-2 text-sm text-gray-300">
                {gridIsMobile ? (
                  <>
                    Drag the <GripHorizontal size={12} className="inline mx-0.5" /> handle up or down
                    to reorder widgets — or focus it and press space, then the arrow keys. Reordering
                    re-packs the wide-screen arrangement to match; widths and heights are unchanged.
                  </>
                ) : (
                  <>
                    Drag the <Move size={12} className="inline mx-0.5" /> handle to move widgets, or
                    the <span className="inline-block px-1">↘</span> handle to resize — or focus
                    either one and press space, then the arrow keys, then enter (escape cancels).
                    Widgets size themselves to their content and float up into the space above —
                    setting a widget&apos;s height pins it, and the{' '}
                    <ChevronsDownUp size={12} className="inline mx-0.5" /> handle hands it back.
                  </>
                )}
                {' '}Click <strong className="text-white">Save layout</strong> when you&apos;re done.
              </div>
            )}
            <DashboardGrid
              items={renderGrid}
              editable={editingGrid}
              onChange={setDraftGrid}
              onLayoutModeChange={setGridIsMobile}
              renderItem={renderWidget}
            />
          </>
        )
      )}

      {editorOpen && layoutsConfirmed && layouts.length > 0 && (
        <Suspense fallback={null}>
          <LayoutEditor
            layouts={layouts}
            activeLayoutId={activeLayoutId}
            limits={layoutLimits}
            domains={domains}
            isDomainEnabled={domainGate}
            onClose={() => setEditorOpen(false)}
            onSave={saveLayout}
            onDelete={deleteLayoutById}
            onDuplicate={duplicateLayout}
          />
        </Suspense>
      )}
    </PageLayout>
  );
}
