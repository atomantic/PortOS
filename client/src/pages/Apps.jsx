import { openExternalUrl } from '../lib/openExternalUrl.js';
import { useMemo, useState, useRef } from 'react';
import { Link } from '../lib/router/index.js';
import { ExternalLink, Gamepad2, RefreshCw, Archive, ArchiveRestore, Trash2, AlertTriangle } from '../components/icons';
import toast from '../components/ui/Toast';
import OverflowMenu from '../components/ui/OverflowMenu';
import InfoTooltip from '../components/ui/InfoTooltip';
import AppIcon from '../components/AppIcon';
import PageHeader from '../components/PageHeader';
import PageSkeleton from '../components/ui/PageSkeleton';
import StatusBadge from '../components/StatusBadge';
import AppOperationBanner from '../components/apps/AppOperationBanner';
import AppRemovalConfirm from '../components/apps/AppRemovalConfirm';
import AppLifecycleControls, { AppStopConfirm } from '../components/apps/AppLifecycleControls';
import { useAppLifecycleActions } from '../components/apps/useAppLifecycleActions';
import { useAppOperation } from '../hooks/useAppOperation';
import useUrlParams from '../hooks/useUrlParams';
import {
  getApps,
  getAppStatuses,
  getAppQualitySummaries,
  launchNativeApp,
  archiveApp,
  unarchiveApp,
} from '../services/apiApps.js';
import { PORTOS_APP_ID } from '../services/apiCore.js';
import { useSocketResource } from '../hooks/useSocketResource';
import { getLaunchUrls } from '../services/appUrls';
import { formatCount } from '../lib/formatters';
import { createAppStatusFrameFilter } from '../components/apps/appStatusFrames';
import { getAppTypeLabel, isNonPm2App } from '../components/apps/constants';
import { PROCESS_COPY } from '../../../server/lib/ui/copyGlossary.js';

const APP_EVENTS = ['apps:changed'];
const APP_LIST_EVENTS = [...APP_EVENTS, 'processes:changed'];
const APP_LIST_REQUEST_TIMEOUT_MS = 10_000;

const fetchAppList = async ({ signal }) => {
  const data = await getApps({ view: 'metadata', signal, silent: true });
  if (!Array.isArray(data)) throw new Error('Invalid apps response');
  return data;
};

const fetchAppStatuses = async ({ signal }) => {
  const data = await getAppStatuses({ signal, silent: true });
  if (!Array.isArray(data)) throw new Error('Invalid app status response');
  return new Map(data.map((entry) => [entry.id, entry]));
};

const fetchQualitySummaries = async ({ signal }) => {
  const data = await getAppQualitySummaries({ signal, silent: true });
  if (!Array.isArray(data)) throw new Error('Invalid app quality summaries response');
  return new Map(data.map(({ id, quality }) => [id, quality]));
};

export default function Apps() {
  const [retrying, setRetrying] = useState(false);
  const [retryingQuality, setRetryingQuality] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(null);
  // The list refetches on the apps:changed socket event, so no onChanged here.
  const lifecycle = useAppLifecycleActions();
  const [nativeLaunchLoading, setNativeLaunchLoading] = useState({});
  const [archiving, setArchiving] = useState({});
  // The archived filter lives in the URL (`/apps?view=archived`) so the archived
  // list is linkable/bookmarkable and — critically — survivable: unarchiving the
  // last archived app used to strand the user on an empty card with no control
  // to get back (#3434).
  const [searchParams, updateParams] = useUrlParams();
  const showArchived = searchParams.get('view') === 'archived';
  const setShowArchived = (next) => updateParams({ view: next ? 'archived' : null });
  // Per-row "…" trigger refs, so dismissing a row's delete confirmation hands
  // focus back to the control that opened it instead of dropping it on <body>.
  const menuTriggerRefs = useRef({});
  const menuTriggerRef = (id) => (menuTriggerRefs.current[id] ||= { current: null });

  const [changesStatus] = useState(createAppStatusFrameFilter);
  const { data, loading, error: loadError, refetch: fetchApps, updateData: setApps } = useSocketResource(fetchAppList, {
    events: APP_EVENTS,
    requestTimeoutMs: APP_LIST_REQUEST_TIMEOUT_MS,
  });
  const appsRef = useRef([]);
  const { data: statusByApp, loading: statusLoading, error: statusError, refetch: refetchStatuses } = useSocketResource(fetchAppStatuses, {
    namespace: 'processes',
    events: APP_LIST_EVENTS,
    matchesEvent: (frame, event) => event !== 'processes:changed' || changesStatus(frame, appsRef.current),
    requestTimeoutMs: APP_LIST_REQUEST_TIMEOUT_MS,
  });
  const { data: qualityByApp, loading: qualityLoading, error: qualityError, refetch: refetchQuality } = useSocketResource(fetchQualitySummaries, { events: APP_EVENTS });
  const apps = useMemo(() => (data ?? []).map((app) => {
    if (isNonPm2App(app)) return app;
    if (statusError) return { ...app, overallStatus: 'unknown', degraded: true, pm2Status: {} };
    const live = statusByApp?.get(app.id);
    if (live) return { ...app, ...live };
    if (app.overallStatus) return app;
    if (statusLoading) return { ...app, overallStatus: 'pending', degraded: false };
    return { ...app, overallStatus: 'unknown', degraded: true };
  }), [data, statusByApp, statusLoading, statusError]);
  appsRef.current = apps;
  const retry = async () => {
    setRetrying(true);
    await Promise.all([fetchApps(), refetchStatuses(), refetchQuality()]);
    setRetrying(false);
  };
  const retryQuality = async () => {
    setRetryingQuality(true);
    try {
      await refetchQuality();
    } finally {
      setRetryingQuality(false);
    }
  };

  const { operations, restarting, dismiss } = useAppOperation({
    onComplete: () => Promise.all([fetchApps(), refetchStatuses()]),
  });

  const handleRemoved = (appId) => {
    setConfirmingDelete(null);
    setApps(prev => prev.filter(candidate => candidate.id !== appId));
  };

  const handleNativeLaunch = async (app) => {
    setNativeLaunchLoading(prev => ({ ...prev, [app.id]: true }));
    const result = await launchNativeApp(app.id).catch(() => null);
    setNativeLaunchLoading(prev => ({ ...prev, [app.id]: false }));
    if (result?.success) toast.success(`${app.nativeLaunch.label} is running`);
  };

  const handleWebLaunch = (url) => {
    openExternalUrl(url);
  };

  // Archive/unarchive gate their success toast on a response, the way
  // other action handlers do: `request()` already toasted the failure, and a green
  // "archived" on top of it told the user an app was excluded from CoS
  // scheduling when it was not (#3436).
  const setArchived = async (app, archived) => {
    setArchiving(prev => ({ ...prev, [app.id]: true }));
    const result = await (archived ? archiveApp(app.id) : unarchiveApp(app.id)).catch(() => null);
    setArchiving(prev => ({ ...prev, [app.id]: false }));
    if (!result) return;
    setApps(prev => prev.map(a => (a.id === app.id ? { ...a, archived } : a)));
    toast.success(archived
      ? `${app.name} archived — excluded from Chief of Staff tasks`
      : `${app.name} unarchived — included in Chief of Staff tasks`);
  };

  const handleArchive = (app) => setArchived(app, true);

  const handleUnarchive = (app) => setArchived(app, false);

  // The server names the app it is operating on (so a rehydrated operation is
  // labelled even before the list loads); fall back to the loaded list.
  const operationName = (op) => op.appName || apps.find(app => app.id === op.appId)?.name;
  // Filter apps based on archive status
  const activeApps = apps.filter(app => !app.archived);
  const archivedApps = apps.filter(app => app.archived);
  const displayedApps = (showArchived ? archivedApps : activeApps)
    .slice().sort((a, b) => a.name.localeCompare(b.name));
  const operationBanners = operations.length > 0 ? (
    <div className="sticky top-0 z-20 mb-4 space-y-2">
      {operations.map(op => (
        <AppOperationBanner
          key={op.appId}
          appName={operationName(op)}
          type={op.type}
          steps={op.steps}
          error={op.error}
          completed={op.completed}
          cancelled={op.cancelled}
          restarting={restarting && op.appId === PORTOS_APP_ID}
          onDismiss={op.error || op.completed ? () => dismiss(op.appId) : null}
        />
      ))}
    </div>
  ) : null;

  if (loading) {
    return <PageSkeleton label="Loading apps" titleWidthClass="w-24" showSubtitle cards={4} sidebar={false} />;
  }

  if (loadError && apps.length === 0) {
    return (
      <div className="h-full flex flex-col overflow-hidden">
        <PageHeader title="Apps" />
        <div className={`flex-1 overflow-auto p-4 md:p-6 ${operations.length > 0 ? '[--port-sticky-top-offset:8rem] md:[--port-sticky-top-offset:6rem]' : ''}`}>
          {operationBanners}
          <div role="alert" className="mx-auto max-w-2xl rounded-xl border border-port-error/40 bg-port-card p-6">
            <div className="flex items-start gap-3">
              <AlertTriangle size={20} aria-hidden="true" className="mt-0.5 shrink-0 text-port-error" />
              <div className="min-w-0">
                <h2 className="text-xl font-semibold text-port-text">Apps unavailable</h2>
                <p className="mt-2 text-sm text-gray-400">
                  The registered app collection could not be loaded. {loadError.message || 'Check the connection and try again.'}
                </p>
                <button
                  onClick={() => retry()}
                  disabled={retrying}
                  aria-busy={retrying}
                  className="mt-4 port-btn port-btn-primary"
                >
                  <RefreshCw size={16} aria-hidden="true" className={retrying ? 'animate-spin' : ''} />
                  {retrying ? 'Retrying…' : 'Retry'}
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader
        title="Apps"
        subtitle="Manage registered applications"
        actions={(
          <>
            {/* Archive Toggle — stays mounted while the archived view is open even
                once it empties, so the way back never disappears. */}
            {(showArchived || archivedApps.length > 0) && (
              <button
                type="button"
                aria-pressed={showArchived}
                onClick={() => setShowArchived(!showArchived)}
                className={`px-3 py-2 min-h-[44px] rounded-lg text-sm flex items-center gap-2 transition-colors ${
                  showArchived
                    ? 'bg-port-warning/20 text-port-warning border border-port-warning/30'
                    : 'bg-port-border text-gray-400 hover:text-white'
                }`}
              >
                <Archive size={16} />
                Archived ({archivedApps.length})
              </button>
            )}
            <Link
              to="/apps/create"
              className="port-btn port-btn-primary"
            >
              + Add
            </Link>
          </>
        )}
      />

      <div className={`flex-1 min-h-0 overflow-auto p-4 md:p-6 ${operations.length > 0 ? '[--port-sticky-top-offset:8rem] md:[--port-sticky-top-offset:6rem]' : ''}`}>
        {statusError && !loadError && (
          <div role="alert" className="mb-4 flex flex-wrap items-center gap-3 rounded-lg border border-port-warning/40 bg-port-warning/10 p-3 text-sm">
            <AlertTriangle size={16} aria-hidden="true" className="shrink-0 text-port-warning" />
            <span className="min-w-0 flex-1 text-port-text-muted">Live app status could not be loaded.</span>
            <button
              type="button"
              onClick={() => retry()}
              disabled={retrying}
              aria-busy={retrying}
              className="inline-flex min-h-[40px] items-center gap-2 rounded-lg bg-port-border px-3 py-1.5 text-xs text-port-text hover:bg-port-border/80 disabled:opacity-50"
            >
              <RefreshCw size={14} aria-hidden="true" className={retrying ? 'animate-spin' : ''} />
              {retrying ? 'Retrying…' : 'Retry'}
            </button>
          </div>
        )}

        {qualityError && !loadError && (
          <div role="alert" className="mb-4 flex flex-wrap items-center gap-3 rounded-lg border border-port-warning/40 bg-port-warning/10 p-3 text-sm">
            <AlertTriangle size={16} aria-hidden="true" className="shrink-0 text-port-warning" />
            <span className="min-w-0 flex-1 text-gray-300">Quality scores could not be loaded.</span>
            <button
              onClick={() => retry()}
              disabled={retrying}
              aria-busy={retrying}
              className="inline-flex min-h-[40px] items-center gap-2 rounded-lg bg-port-border px-3 py-1.5 text-xs text-white hover:bg-port-border/80 disabled:opacity-50"
            >
              <RefreshCw size={14} aria-hidden="true" className={retrying ? 'animate-spin' : ''} />
              {retrying ? 'Retrying…' : 'Retry'}
            </button>
          </div>
        )}

        {loadError && (
          <div role="alert" className="mb-4 flex flex-wrap items-center gap-3 rounded-lg border border-port-warning/40 bg-port-warning/10 p-3 text-sm">
            <AlertTriangle size={16} aria-hidden="true" className="shrink-0 text-port-warning" />
            <span className="min-w-0 flex-1 text-gray-300">
              Apps are unavailable — showing the last loaded collection. {loadError.message || 'Retry when the connection recovers.'}
            </span>
            <button
              onClick={() => retry()}
              disabled={retrying}
              aria-busy={retrying}
              className="inline-flex min-h-[40px] items-center gap-2 rounded-lg bg-port-border px-3 py-1.5 text-xs text-white hover:bg-port-border/80 disabled:opacity-50"
            >
              <RefreshCw size={14} aria-hidden="true" className={retrying ? 'animate-spin' : ''} />
              {retrying ? 'Retrying…' : 'Retry'}
            </button>
          </div>
        )}

        {/* In-flight update/standardize — page-level so it survives collapsing
            the row and remounting the page. */}
        {operationBanners}

        {/* App List */}
        {displayedApps.length === 0 ? (
          <div className="bg-port-card border border-port-border rounded-xl p-12 text-center">
            <div className="text-4xl mb-4">{showArchived ? '📦' : '🗂️'}</div>
            <h2 className="text-xl font-semibold text-white mb-2">
              {showArchived ? 'No archived apps' : 'No apps registered'}
            </h2>
            <p className="text-gray-500 mb-6">
              {showArchived ? 'Archived apps will appear here' : 'Register your first app to monitor its health, restart it, and surface it on your dashboard.'}
            </p>
            {showArchived ? (
              <button
                onClick={() => setShowArchived(false)}
                className="port-btn port-btn-primary"
              >
                Back to active apps
              </button>
            ) : (
              <Link
                to="/apps/create"
                className="port-btn port-btn-primary"
              >
                Add App
              </Link>
            )}
          </div>
        ) : (
          <div className="space-y-4">
            {displayedApps.map(app => {
              const isNonPm2 = isNonPm2App(app);
              const launchUrls = getLaunchUrls(app);
              const primaryLaunchUrl = launchUrls.https || launchUrls.http;
              return (
              <div
                key={app.id}
                className="bg-port-card border border-port-border rounded-xl overflow-hidden"
              >
                {/* Main App Row */}
                <div className="p-4">
                  <div className="flex flex-col sm:flex-row sm:items-center gap-4">
                    {/* Identity + Status */}
                    <div className="flex items-center gap-3 flex-1 min-w-0">
                      <div className={`w-8 h-8 rounded-[22%] shrink-0 overflow-hidden ${
                        app.appIconPath ? '' : `flex items-center justify-center ${app.archived ? 'bg-port-border/50 text-gray-500' : 'bg-port-border text-port-accent'}`
                      }`}>
                        <AppIcon icon={app.icon || 'package'} appId={app.id} hasAppIcon={!!app.appIconPath} size={18} ariaLabel={app.name} fillContainer />
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <Link
                            to={`/apps/${app.id}`}
                            className={`font-medium underline decoration-dotted underline-offset-4 hover:decoration-solid transition-colors ${
                              app.archived
                                ? 'text-gray-400 decoration-gray-600 hover:text-gray-200'
                                : 'text-port-accent decoration-port-accent/50 hover:text-white'
                            }`}
                          >
                            {app.name}
                          </Link>
                          {app.archived && (
                            <span className="px-1.5 py-0.5 bg-port-warning/20 text-port-warning text-xs rounded">
                              Archived
                            </span>
                          )}
                          {isNonPm2 ? (
                            <span className="px-1.5 py-0.5 bg-port-accent/20 text-port-accent text-xs rounded">
                              {getAppTypeLabel(app.type)}
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1">
                              <StatusBadge status={app.overallStatus} size="sm" />
                              {(app.overallStatus === 'unknown' || app.degraded) && (
                                <InfoTooltip label={`Why ${app.name} status is unknown`} placement="below" align="start">
                                  {PROCESS_COPY.statusUnavailableTooltip}
                                </InfoTooltip>
                              )}
                            </span>
                          )}
                        </div>
                        <AppQualityLink
                          appId={app.id}
                          appName={app.name}
                          quality={qualityByApp?.get(app.id)}
                          qualityPending={qualityLoading || retryingQuality || retrying}
                          qualityError={qualityError}
                          onRetry={retryQuality}
                        />
                        <div className="text-xs text-gray-500 flex flex-wrap gap-x-2 mt-1">
                          {app.lifecycle || isNonPm2 ? (
                            <span className="break-all">{app.repoPath}</span>
                          ) : (
                            (app.pm2ProcessNames || []).map((procName, i) => {
                              const procInfo = app.processes?.find(p => p.name === procName);
                              const ports = procInfo?.ports || {};
                              const portEntries = Object.entries(ports);
                              const portDisplay = portEntries.length > 1
                                ? ` (${portEntries.map(([label, port]) => `${label}:${port}`).join(', ')})`
                                : portEntries.length === 1
                                  ? `:${portEntries[0][1]}`
                                  : '';
                              return (
                                <span key={i}>
                                  {procName}<span className="text-port-accent">{portDisplay}</span>
                                  {i < (app.pm2ProcessNames?.length || 0) - 1 ? ',' : ''}
                                </span>
                              );
                            })
                          )}
                        </div>
                      </div>
                    </div>

                    {/* Controls */}
                    <div className="flex flex-wrap items-center gap-2">
                      {/* Start/Stop/Restart Button Group - only for PM2 apps */}
                      <AppLifecycleControls app={app} lifecycle={lifecycle} density="row" onRefresh={refetchStatuses} showPendingIndicator={false} />

                      {/* Launch buttons grouped together */}
                      {((!app.lifecycle && app.nativeLaunch) || (app.overallStatus === 'online' && (primaryLaunchUrl || launchUrls.dev))) && (
                        <div className="inline-flex rounded-lg overflow-hidden border border-port-border divide-x divide-port-border">
                          {app.overallStatus === 'online' && primaryLaunchUrl && (
                            <button
                              onClick={() => handleWebLaunch(primaryLaunchUrl)}
                              className="port-btn port-btn-tint px-3 py-1.5 min-h-[44px] flex items-center gap-1"
                              aria-label={`Launch ${app.name} UI`}
                            >
                              <ExternalLink size={14} aria-hidden="true" />
                              <span className="text-xs">Launch</span>
                            </button>
                          )}
                          {app.overallStatus === 'online' && launchUrls.dev && (
                            <button
                              onClick={() => handleWebLaunch(launchUrls.dev)}
                              className="px-3 py-1.5 min-h-[44px] bg-port-warning/20 text-port-warning enabled:hover:bg-port-warning/30 transition-colors flex items-center gap-1"
                              aria-label={`Launch ${app.name} Dev UI`}
                            >
                              <ExternalLink size={14} aria-hidden="true" />
                              <span className="text-xs">Dev UI</span>
                            </button>
                          )}
                          {!app.lifecycle && app.nativeLaunch && (
                            <button
                              onClick={() => handleNativeLaunch(app)}
                              disabled={nativeLaunchLoading[app.id]}
                              className="px-3 py-1.5 min-h-[44px] bg-port-success/20 text-port-success enabled:hover:bg-port-success/30 transition-colors flex items-center gap-1 disabled:opacity-50"
                              aria-label={`Launch ${app.nativeLaunch.label} for ${app.name}`}
                              aria-busy={nativeLaunchLoading[app.id]}
                            >
                              <Gamepad2 size={14} aria-hidden="true" />
                              <span className="text-xs">
                                {nativeLaunchLoading[app.id] ? 'Launching…' : app.nativeLaunch.label}
                              </span>
                            </button>
                          )}
                        </div>
                      )}

                      {/* Manage is the row's single primary action; the rare and
                          destructive ones (Archive/Remove) live behind the "…"
                          menu so removal isn't the loudest control on the card. */}
                      <div className="flex items-center gap-2">
                        <Link
                          to={`/apps/${app.id}/overview`}
                          className="port-btn port-btn-primary min-h-[44px] px-4 text-xs"
                          aria-label={`Manage ${app.name}`}
                        >
                          Manage
                        </Link>
                        {/* Archive + Remove are withheld for the PortOS baseline app */}
                        {app.id !== PORTOS_APP_ID && (
                          <OverflowMenu
                            label={`More actions for ${app.name}`}
                            triggerRef={menuTriggerRef(app.id)}
                            items={[
                              {
                                id: 'archive',
                                label: archiving[app.id] ? 'Working…' : app.archived ? 'Unarchive' : 'Archive',
                                icon: app.archived ? ArchiveRestore : Archive,
                                disabled: !!archiving[app.id],
                                onSelect: () => (app.archived ? handleUnarchive(app) : handleArchive(app)),
                              },
                              {
                                id: 'remove',
                                label: 'Remove from PortOS',
                                icon: Trash2,
                                tone: 'danger',
                                onSelect: () => setConfirmingDelete(app.id),
                              },
                            ]}
                          />
                        )}
                      </div>
                    </div>
                  </div>

                  <AppStopConfirm app={app} lifecycle={lifecycle} className="mt-3" />

                  {confirmingDelete === app.id && (
                    <AppRemovalConfirm
                      app={app}
                      returnFocusRef={menuTriggerRef(app.id)}
                      onRemoved={() => handleRemoved(app.id)}
                      onCancel={() => setConfirmingDelete(null)}
                    />
                  )}
                </div>

              </div>
            );
            })}
          </div>
        )}

      </div>
    </div>
  );
}

function AppQualityLink({ appId, appName, quality, qualityPending, qualityError, onRetry }) {
  const unavailable = Boolean(qualityError || quality?.unavailable);
  let label = 'Quality unavailable';
  if (qualityPending) label = 'Loading quality…';
  else if (quality && !quality.unavailable) {
    label = quality.score != null ? `Quality: ${quality.score}/100 · ${formatCount(quality.ratedCategories)} rated`
      : quality.hasAssessments ? 'Quality: no qualifying score' : 'Quality: not assessed';
  }
  const reason = qualityError?.message
    ? `Quality scores could not be loaded: ${qualityError.message}. Retry to check again.`
    : 'Quality scores could not be loaded from the server. Retry to check again.';
  return (
    <div className="inline-flex flex-wrap items-center gap-1.5">
      <Link to={`/apps/${appId}/quality`} className="text-xs text-port-accent hover:underline" title="View audit scores and coverage">
        {label}
      </Link>
      {unavailable && (
        <>
          <InfoTooltip label={`Why ${appName || appId} quality is unavailable`} placement="below" align="start">
            {reason}
          </InfoTooltip>
          {onRetry && (
            <button
              type="button"
              onClick={onRetry}
              disabled={qualityPending}
              aria-busy={qualityPending}
              aria-label={`Retry quality for ${appName || appId}`}
              className="inline-flex items-center gap-1 rounded border border-port-border bg-port-bg/60 px-2 py-0.5 pointer-coarse:min-h-11 text-xs text-port-text hover:border-port-accent disabled:opacity-50"
            >
              <RefreshCw size={12} aria-hidden="true" className={qualityPending ? 'animate-spin' : ''} />
              {qualityPending ? 'Retrying…' : 'Retry'}
            </button>
          )}
        </>
      )}
    </div>
  );
}
