import { openExternalUrl } from '../../lib/openExternalUrl.js';
import { Suspense, useId, useState, useEffect, useCallback, useMemo } from 'react';
import { Link, useParams, useNavigate, useSearchParams, useLocation } from '../../lib/router/index.js';
import {
  ArrowLeft, ExternalLink, Gamepad2, Hammer, RefreshCw,
  Pencil, AlertTriangle, Sparkles, LayoutDashboard, Zap, Dog, FileText, GitBranch,
  CircleDot, GitPullRequest, Ticket, Cpu, ShieldCheck, BookOpen, Boxes,
  ListChecks, Clapperboard, Loader2, Workflow,
} from '../icons';
import DeployControls from './DeployControls';
import AddToThreadButton from '../threads/AddToThreadButton';
import toast from '../ui/Toast';
import AppLifecycleControls, { AppStopConfirm } from './AppLifecycleControls';
import { useAppLifecycleActions } from './useAppLifecycleActions';
import PageSkeleton from '../ui/PageSkeleton';
import { SkeletonBlock, SkeletonLines, SkeletonRegion } from '../ui/Skeleton';
import { StackedCardsSkeleton } from '../ui/TabSkeleton';
import StatusBadge from '../StatusBadge';
import {
  getApp,
  launchNativeApp,
  buildApp,
  getAppViteHostStatus,
  fixAppViteHosts,
} from '../../services/apiApps.js';
import { PORTOS_APP_ID } from '../../services/apiCore.js';
import { getLaunchUrls } from '../../services/appUrls';
import { useSocketResource } from '../../hooks/useSocketResource';
import { APP_DETAIL_TABS, getAppTypeLabel, isAppFeatureEnabled, isNonPm2App, resolveLaunchPanelProcess } from './constants';
import { createAppStatusFrameFilter } from './appStatusFrames';
import { useProcessSnapshot } from '../../hooks/useProcessSnapshot.js';
import { useInstanceFeatures } from '../../hooks/useInstanceFeatures.js';
import DesktopLaunchProgress from './DesktopLaunchProgress';
import OverviewTab from './tabs/OverviewTab';
import GroupedRouteTabsHeader from '../ui/GroupedRouteTabsHeader';
import TabbedSectionOutlet from '../TabbedSectionOutlet';
import { buildPageNavGroups } from '../../lib/pageNavTabs.js';
import { lazyWithReload } from '../../lib/lazyWithReload';
import useRecordTitle from '../../hooks/useRecordTitle.js';

const EditAppDrawer = lazyWithReload(() => import('./EditAppDrawer'));

// OverviewTab stays static as the default tab; every other tab is fetched on first visit so the route chunk carries only the tab being shown.
const TasksTab = lazyWithReload(() => import('./tabs/TasksTab'));
const AutomationTab = lazyWithReload(() => import('./tabs/AutomationTab'));
const DocumentsTab = lazyWithReload(() => import('./tabs/DocumentsTab'));
const GitTab = lazyWithReload(() => import('./tabs/GitTab'));
const IssuesTab = lazyWithReload(() => import('./tabs/IssuesTab'));
const PullRequestsTab = lazyWithReload(() => import('./tabs/PullRequestsTab'));
const UpstreamContributions = lazyWithReload(() => import('./tabs/UpstreamContributions'));
const UpstreamScreenPanel = lazyWithReload(() => import('./tabs/UpstreamScreenPanel'));
const JiraTab = lazyWithReload(() => import('./tabs/JiraTab'));
const ProcessesTab = lazyWithReload(() => import('./tabs/ProcessesTab'));
const QualityTab = lazyWithReload(() => import('./tabs/QualityTab'));
const ReferencesTab = lazyWithReload(() => import('./tabs/ReferencesTab'));
const StitchAutomation = lazyWithReload(() => import('./StitchAutomation'));
const SubmodulesTab = lazyWithReload(() => import('./tabs/SubmodulesTab'));
const DatadogTab = lazyWithReload(() => import('./tabs/DatadogTab'));
const UpdateTab = lazyWithReload(() => import('./tabs/UpdateTab'));
const LaunchVideoPanel = lazyWithReload(() => import('./LaunchVideoPanel'));

// Icons live here rather than on `APP_DETAIL_TABS` so `constants.js` stays
// importable from node-env server tests (no icon/React imports from `server/`).
export const APP_DETAIL_TAB_ICONS = {
  overview: LayoutDashboard,
  automation: Zap,
  datadog: Dog,
  documents: FileText,
  git: GitBranch,
  issues: CircleDot,
  'pull-requests': GitPullRequest,
  jira: Ticket,
  'launch-video': Clapperboard,
  processes: Cpu,
  quality: ShieldCheck,
  references: BookOpen,
  stitch: Workflow,
  submodules: Boxes,
  tasks: ListChecks,
  update: RefreshCw,
};

const APP_EVENTS = ['apps:changed', 'processes:changed'];


function RepositoryGroups({ upstream, fork }) {
  const [scope, setScope] = useState('both');
  const id = useId();
  const showUpstream = scope !== 'origin';
  const showFork = scope !== 'upstream';
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor={id} className="text-sm font-medium">Repositories</label>
        <select id={id} value={scope} onChange={event => setScope(event.target.value)}
          className="rounded-lg border border-port-border bg-port-bg px-3 py-2 text-sm">
          <option value="both">Both repositories</option>
          <option value="upstream">Upstream only</option>
          <option value="origin">Fork only</option>
        </select>
      </div>
      <section
        aria-label="Upstream repository"
        hidden={!showUpstream}
        aria-hidden={!showUpstream || undefined}
        inert={!showUpstream}
        className={showUpstream ? 'space-y-3' : 'hidden'}
      >
        <h2 className="text-lg font-semibold text-port-text">Upstream repository</h2>
        {upstream}
      </section>
      <section
        aria-label="Fork repository"
        hidden={!showFork}
        aria-hidden={!showFork || undefined}
        inert={!showFork}
        className={showFork ? 'space-y-3' : 'hidden'}
      >
        <h2 className="text-lg font-semibold text-port-text">Your fork</h2>
        {fork}
      </section>
    </div>
  );
}

export default function AppDetailView() {
  const { appId } = useParams();
  // Route identity owns all detail state, including child tabs and async actions.
  return <AppDetail key={appId} />;
}

function AppDetail() {
  const { appId, tab } = useParams();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const location = useLocation();
  const activeTab = tab || 'overview';

  // PM2 process whose live output the desktop launch panel is tailing (null = hidden).
  const [launchProcess, setLaunchProcess] = useState(null);
  const [nativeLaunchLoading, setNativeLaunchLoading] = useState(false);
  const [nativeLaunchOnline, setNativeLaunchOnline] = useState(false);
  const [buildLoading, setBuildLoading] = useState(false);
  // A reload on `?appTab=…` (the drawer's own deep link) re-opens the drawer on that tab.
  const [editing, setEditing] = useState(() => searchParams.has('edit') || searchParams.has('appTab'));
  // Vite Dev-UI host guard: when an online app exposes a Vite dev server, check
  // whether its config allows the Tailscale/IP host PortOS is served under
  // (Vite ≥5 blocks unknown hosts). `null` = not yet checked.
  const [viteHostStatus, setViteHostStatus] = useState(null);
  const [viteFixing, setViteFixing] = useState(null); // 'allow-all' | 'ai' while a fix is in flight
  const { features: instanceFeatures, error: instanceFeaturesError } = useInstanceFeatures();

  // The route key remounts per app, so appId is stable for this resource. A 404
  // is "no such app" (null), distinct from a failed read (error).
  const readApp = useCallback(() => getApp(appId, { silent: true })
    .catch(error => { if (error.status === 404) return null; throw error; }), [appId]);
  const [changesStatus] = useState(createAppStatusFrameFilter);
  const matchesAppEvent = (change, event) => {
    // A crash, or a stop from a terminal, reaches the page only as a process frame.
    if (event === 'processes:changed') {
      return change?.appIds?.includes(appId) && changesStatus(change, app && [app]);
    }
    // Unscoped events invalidate the fleet; scoped events affect only one app.
    if (change?.appId != null && change.appId !== appId) return false;
    // The delete event reaches this mounted detail view before the DELETE
    // response can navigate it away. Avoid refetching the known-deleted app,
    // which would turn the expected 404 into an error toast beside success.
    if (change?.action === 'delete' && change.appId === appId) {
      navigate('/apps');
      return false;
    }
    return true;
  };
  const { data: app, loading, error: loadError, refetch } = useSocketResource(readApp, {
    namespace: 'processes', events: APP_EVENTS, matchesEvent: matchesAppEvent, resourceKey: appId,
  });
  const notFound = !loading && !loadError && !app;
  useRecordTitle(app?.name);

  // Deep-link into the Edit App drawer (`?edit=1&appTab=<tab>`).
  // The `edit` trigger is consumed immediately so closing the drawer doesn't
  // re-open it; `appTab` is preserved for the drawer's own useDrawerTab to read.
  useEffect(() => {
    if (searchParams.get('edit') == null) return;
    setEditing(true);
    const next = new URLSearchParams(searchParams);
    next.delete('edit');
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams]);

  // Closing drops the drawer's `appTab` so a later reload doesn't re-open it.
  const closeEditor = () => {
    setEditing(false);
    setSearchParams((prev) => {
      if (!prev.has('appTab')) return prev;
      const next = new URLSearchParams(prev);
      next.delete('appTab');
      return next;
    }, { replace: true });
  };

  const lifecycle = useAppLifecycleActions({
    // A desktop app's start command builds and imports assets before a window
    // appears, so the POST returning tells the user almost nothing. Open the live
    // log panel so the slow launch is visibly progressing rather than hung — but
    // only for a process that actually started (see resolveLaunchPanelProcess).
    onStarted: (startedApp, result) => {
      const launchTarget = resolveLaunchPanelProcess(startedApp, result);
      if (launchTarget) setLaunchProcess(launchTarget);
    },
    // The stream would keep tailing a dead process; drop the panel with the app.
    onStopped: () => setLaunchProcess(null),
  });

  const handleNativeLaunch = async () => {
    setNativeLaunchLoading(true);
    const result = await launchNativeApp(appId).catch(() => null);
    setNativeLaunchLoading(false);
    if (!result?.processName) return;
    setLaunchProcess(result.processName);
    setNativeLaunchOnline(true);
  };

  // Native targets share their app's PM2 home, but not its web-process status.
  const { data: nativeProcesses } = useProcessSnapshot(appId, {
    enabled: Boolean(launchProcess) && launchProcess === app?.nativeLaunch?.processName,
  });
  useEffect(() => {
    if (!nativeProcesses) return; // Failed probes preserve the last good state.
    const status = nativeProcesses.find(proc => proc.name === launchProcess)?.status ?? 'not_found';
    if (['online', 'launching'].includes(status)) setNativeLaunchOnline(true);
    else if (['stopped', 'errored', 'not_found', 'not_started'].includes(status)) setNativeLaunchOnline(false);
  }, [nativeProcesses, launchProcess]);

  const handleBuild = async () => {
    setBuildLoading(true);
    const isSelfBuild = appId === PORTOS_APP_ID;
    const result = await buildApp(appId, { silent: true }).catch(err => {
      // Self-build may cause a socket hangup as the server restarts — that's
      // expected, so treat it as "triggered" rather than a failure. Narrow to
      // transport failures only: request() stamps `status` on an HTTP error but
      // throws a bare "Server unreachable" Error for a hangup. Without that
      // check a real 500 (BUILD_FAILED with the compiler output) on the self
      // app would be reported as a green "build triggered" and never surface.
      if (isSelfBuild && !err.status) return { selfBuildTriggered: true };
      toast.error(`Build failed: ${err.message}`);
      return null;
    });
    setBuildLoading(false);
    if (result?.success) {
      toast.success(`${app.name} production build complete`);
    } else if (result?.selfBuildTriggered) {
      toast.success(`${app.name} build triggered — server may restart`);
    }
  };

  // Re-check the Vite host guard whenever the app, its dev port, or its online
  // status changes. Skip the self-app (PortOS already allow-lists `.ts.net`).
  const devUiPort = app?.devUiPort;
  const isOnline = app?.overallStatus === 'online';
  useEffect(() => {
    if (!devUiPort || !isOnline || appId === PORTOS_APP_ID) {
      setViteHostStatus(null);
      return;
    }
    let cancelled = false;
    getAppViteHostStatus(appId, window.location.hostname)
      .then((status) => { if (!cancelled) setViteHostStatus(status); })
      .catch(() => { if (!cancelled) setViteHostStatus(null); });
    return () => { cancelled = true; };
  }, [appId, devUiPort, isOnline]);

  const handleFixViteHosts = async (mode) => {
    setViteFixing(mode);
    const result = await fixAppViteHosts(appId, { mode, host: window.location.hostname })
      .catch((err) => { toast.error(`Host fix failed: ${err.message}`); return null; });
    setViteFixing(null);
    if (!result) return;
    if (mode === 'ai') {
      toast.success(`AI remediation task queued for ${app.name} — review it in Chief of Staff → Tasks`);
      return;
    }
    toast.success(`${app.name}: ${result.filename} now allows this host — restart the dev server`);
    // Optimistically clear the warning; a restart picks up the change.
    setViteHostStatus((prev) => prev ? { ...prev, hostAllowed: true } : prev);
  };

  const availableTabs = useMemo(() => APP_DETAIL_TABS.filter((entry) => (
    !entry.visibleWhen || entry.visibleWhen(app)
  )), [app]);

  const visibleTabs = useMemo(() => availableTabs.filter((entry) => {
    if (!entry.feature) return true;
    // A feature read is ancillary to the app detail request. Keep tabs visible
    // during loading or a failed read so a transient settings outage cannot
    // strand the user; a loaded false is the only affirmative hide signal.
    const globalFeature = instanceFeatures?.find(feature => feature?.id === entry.feature);
    const globalEnabled = instanceFeaturesError || instanceFeatures === null
      ? undefined
      : globalFeature?.enabled;
    return isAppFeatureEnabled(app, entry.feature, globalEnabled);
  }), [app, availableTabs, instanceFeatures, instanceFeaturesError]);

  const navGroups = buildPageNavGroups(visibleTabs.map(entry => ({
    ...entry, icon: APP_DETAIL_TAB_ICONS[entry.id], to: `/apps/${appId}/${entry.id}`,
  })));

  // Normalize a bogus/structurally unavailable /apps/:id/:tab segment; feature-gated tabs stay in availableTabs so bookmarks survive.
  useEffect(() => {
    if (app && tab && !availableTabs.some(entry => entry.id === tab)) {
      navigate(`/apps/${appId}/overview${location.search}`, { replace: true });
    }
  }, [app, tab, availableTabs, appId, navigate, location.search]);

  if (loading) {
    return (
      <PageSkeleton
        header="bar"
        label="Loading app"
        titleWidthClass="w-56"
        tabs={6}
        tabsInBar
        cards={3}
        sidebar={false}
        padded
        fullHeight
        barClassName="px-4 sm:px-6 py-3 sm:py-4 bg-port-card"
        bodyClassName="p-4 sm:p-6"
      />
    );
  }

  // A failed refresh keeps the loaded app mounted, so unsaved edits survive it.
  if (loadError && !app) {
    return (
      <div className="p-4 sm:p-6">
        <div role="alert" className="mx-auto max-w-2xl rounded-xl border border-port-error/40 bg-port-card p-6">
          <div className="flex items-start gap-3">
            <AlertTriangle size={20} aria-hidden="true" className="mt-0.5 shrink-0 text-port-error" />
            <div className="min-w-0">
              <h1 className="text-xl font-semibold text-port-text">App unavailable</h1>
              <p className="mt-2 text-sm text-port-text-muted">
                This app could not be loaded. {loadError.message || 'Check the connection and try again.'}
              </p>
              <div className="mt-4 flex flex-wrap items-center gap-3">
                <button
                  onClick={refetch}
                  className="port-btn port-btn-primary min-h-[40px] gap-2"
                >
                  <RefreshCw size={16} aria-hidden="true" />
                  Retry
                </button>
                <Link to="/apps" className="text-sm text-port-accent hover:underline">Back to Apps</Link>
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (notFound) {
    return (
      <div role="status" className="p-6 text-center">
        <h1 className="text-lg font-semibold text-port-text-muted mb-4">App not found</h1>
        <Link to="/apps" className="text-port-accent hover:underline">Back to Apps</Link>
      </div>
    );
  }

  // Feature flags gate the tab bar, not routes. Keep an explicitly requested
  // feature tab renderable for bookmarked/direct URLs even when it is hidden
  // from browse navigation; structural availability still rejects stale tabs.
  const effectiveTab = availableTabs.some(t => t.id === activeTab) ? activeTab : 'overview';

  const renderTab = () => {
    switch (effectiveTab) {
      case 'overview':
        return <OverviewTab app={app} onRefresh={refetch} />;
      case 'tasks':
        return <TasksTab appId={appId} />;
      case 'automation':
        return <AutomationTab app={app} />;
      case 'datadog':
        return <DatadogTab app={app} onEditApp={() => setEditing(true)} />;
      case 'documents':
        return <DocumentsTab appId={appId} repoPath={app.repoPath} />;
      case 'git':
        return <GitTab appId={appId} app={app} appName={app.name} repoPath={app.repoPath} onRefresh={refetch} />;
      case 'issues':
        return app.contributionMode === 'upstream' ? <RepositoryGroups key={`${appId}:issues`}
          upstream={<><UpstreamScreenPanel appId={appId} /><IssuesTab appId={appId} appName={app.name} repositoryScope="upstream" /></>}
          fork={<IssuesTab appId={appId} appName={app.name} repositoryScope="origin" />} /> : <IssuesTab appId={appId} appName={app.name} />;
      case 'pull-requests':
        return (
          app.contributionMode === 'upstream' ? <RepositoryGroups key={`${appId}:prs`}
            upstream={<><UpstreamContributions key={appId} appId={appId} /><PullRequestsTab appId={appId} appName={app.name} repositoryScope="upstream" /></>}
            fork={<PullRequestsTab appId={appId} appName={app.name} repositoryScope="origin" />} />
            : <PullRequestsTab appId={appId} appName={app.name} />
        );
      case 'jira':
        return <JiraTab app={app} onRefresh={refetch} />;
      case 'launch-video':
        return <LaunchVideoPanel key={app.id} app={app} />;
      case 'processes':
        return app.lifecycle
          ? <p className="text-sm text-port-text-muted">View process logs in this app’s own service manager.</p>
          : <ProcessesTab appId={app.id} pm2ProcessNames={app.pm2ProcessNames} />;
      case 'quality':
        return <QualityTab app={app} />;
      case 'references':
        return <ReferencesTab appId={appId} appName={app.name} />;
      case 'stitch':
        return <StitchAutomation app={app} />;
      case 'submodules':
        return <SubmodulesTab repoPath={app.repoPath} />;
      case 'update':
        return <UpdateTab />;
      default:
        return <OverviewTab app={app} onRefresh={refetch} />;
    }
  };

  return (
    <div className="flex min-w-0 flex-col h-full">
      {/* Header */}
      <div className="px-4 sm:px-6 py-3 sm:py-4 border-b border-port-border bg-port-card">
        <div className="flex flex-col lg:flex-row lg:items-center gap-2 lg:gap-3">
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-2">
              <Link
                to="/apps"
                aria-label="Back to Apps"
                className="flex items-center justify-center shrink-0 min-h-8 min-w-8 pointer-coarse:min-h-11 pointer-coarse:min-w-11 text-port-text-muted hover:text-port-text transition-colors rounded focus-visible:outline focus-visible:outline-2 focus-visible:outline-port-accent"
              >
                <ArrowLeft size={20} />
              </Link>
              <div className="flex flex-1 lg:flex-initial min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                <h1
                  className="min-w-0 line-clamp-2 break-words text-xl font-bold text-port-text"
                  title={app.name}
                >
                  {app.name}
                </h1>
                {isNonPm2App(app) ? (
                  <span className="px-1.5 py-0.5 bg-port-accent/20 text-port-accent text-xs rounded">
                    {getAppTypeLabel(app.type)}
                  </span>
                ) : (
                  <StatusBadge status={app.overallStatus || 'unknown'} size="sm" />
                )}
              </div>
              <button
                onClick={() => setEditing(true)}
                aria-label="Edit app"
                title="Edit app"
                className="port-studio-btn port-btn-tint shrink-0 min-h-8 min-w-8 pointer-coarse:min-h-11 pointer-coarse:min-w-11 px-2 py-1 rounded-lg flex items-center justify-center gap-1"
              >
                <Pencil size={14} />
                <span className="hidden sm:inline text-xs">Edit</span>
              </button>
              <AddToThreadButton
                refItem={{ kind: 'app', id: app.id, label: app.name || app.id }}
                size="sm"
                ariaLabel={`Add app "${app.name || app.id}" to Brain thread`}
              />
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-1 lg:max-w-[60%]">
            {/* Start/Stop/Restart - only for PM2 apps */}
            <AppLifecycleControls app={app} lifecycle={lifecycle} density="header" onRefresh={refetch} />
            {/* Launch buttons grouped together. When https is present, it's primary and http
                becomes a muted sibling. Self-app uses current origin to avoid scheme mismatch. */}
            {(() => {
              if (app.overallStatus !== 'online') return null;
              const { https, http, dev } = getLaunchUrls(app);
              const httpIsSecondary = Boolean(https);
              const launchButtons = [];
              if (https) {
                launchButtons.push(
                  <button
                    key="https"
                    onClick={() => openExternalUrl(https)}
                    className="port-studio-btn port-btn-tint px-2 py-1 pointer-coarse:min-h-11 pointer-coarse:rounded-lg pointer-coarse:border pointer-coarse:border-port-border flex items-center gap-1"
                  >
                    <ExternalLink size={14} />
                    <span className="text-xs">Launch (HTTPS)</span>
                  </button>
                );
              }
              if (http) {
                launchButtons.push(
                  <button
                    key="http"
                    onClick={() => openExternalUrl(http)}
                    className={`px-2 py-1 pointer-coarse:min-h-11 pointer-coarse:rounded-lg pointer-coarse:border pointer-coarse:border-port-border transition-colors flex items-center gap-1 ${
                      httpIsSecondary
                        ? 'bg-port-border/30 text-port-text enabled:hover:bg-port-border/50'
                        : 'bg-port-accent/20 text-port-accent enabled:hover:bg-port-accent/30'
                    }`}
                  >
                    <ExternalLink size={14} />
                    <span className="text-xs">{httpIsSecondary ? 'HTTP' : 'Launch'}</span>
                  </button>
                );
              }
              if (dev) {
                launchButtons.push(
                  <button
                    key="dev"
                    onClick={() => openExternalUrl(dev)}
                    className="px-2 py-1 pointer-coarse:min-h-11 pointer-coarse:rounded-lg pointer-coarse:border pointer-coarse:border-port-border bg-port-warning/20 text-port-warning enabled:hover:bg-port-warning/30 transition-colors flex items-center gap-1"
                  >
                    <ExternalLink size={14} />
                    <span className="text-xs">Dev UI</span>
                  </button>
                );
              }
              if (launchButtons.length === 0) return null;
              return (
                <div className="inline-flex flex-wrap rounded-lg overflow-hidden border border-port-border divide-x divide-port-border pointer-coarse:overflow-visible pointer-coarse:border-0 pointer-coarse:divide-x-0 pointer-coarse:gap-2">
                  {launchButtons}
                </div>
              );
            })()}
            {!app.lifecycle && app.nativeLaunch && (
              <button
                onClick={handleNativeLaunch}
                disabled={nativeLaunchLoading}
                className="px-2 py-1 pointer-coarse:min-h-11 bg-port-success/20 text-port-success enabled:hover:bg-port-success/30 transition-colors rounded-lg border border-port-border flex items-center gap-1 disabled:opacity-50"
                aria-label={`Launch ${app.nativeLaunch.label} for ${app.name}`}
                aria-busy={nativeLaunchLoading}
              >
                <Gamepad2 size={14} />
                <span className="text-xs">{nativeLaunchLoading ? 'Launching…' : app.nativeLaunch.label}</span>
              </button>
            )}
            {app.buildCommand && (
              <button
                onClick={handleBuild}
                disabled={buildLoading}
                aria-busy={buildLoading}
                className="px-2 py-1 pointer-coarse:min-h-11 bg-port-warning/20 text-port-warning enabled:hover:bg-port-warning/30 transition-colors rounded-lg border border-port-border flex items-center gap-1 disabled:opacity-50 disabled:cursor-not-allowed"
                aria-label={`${buildLoading ? 'Building' : 'Build'} production UI: ${app.buildCommand}`}
              >
                {buildLoading ? (
                  <Loader2 size={14} className="animate-spin" />
                ) : (
                  <Hammer size={14} />
                )}
                <span className="text-xs">{buildLoading ? 'Building…' : 'Build'}</span>
              </button>
            )}
            {app.hasDeployScript && (
              <DeployControls key={appId} appId={appId} appName={app.name} />
            )}
          </div>
        </div>

        <AppStopConfirm app={app} lifecycle={lifecycle} className="mt-3" />

        {/* Vite Dev-UI host guard — the app's dev server would block this host. */}
        {viteHostStatus && !viteHostStatus.hostAllowed && (
          <div className="mt-3 rounded-lg border border-port-warning/40 bg-port-warning/10 p-3">
            <div className="flex items-start gap-2">
              <AlertTriangle size={16} className="text-port-warning mt-0.5 shrink-0" />
              <div className="flex-1 min-w-0">
                <p role="alert" className="text-sm text-port-warning font-medium">
                  Dev UI will be blocked on <span className="font-mono">{window.location.hostname}</span>
                </p>
                <p className="text-xs text-port-text-muted mt-1">
                  {viteHostStatus.hasViteConfig
                    ? <>This app's Vite dev server ({viteHostStatus.filename}) doesn't allow this host, so opening the Dev UI shows a "Blocked request… not allowed" error.</>
                    : <>This app exposes a Vite dev server but no <span className="font-mono">vite.config</span> was found to allow this host, so the Dev UI will be blocked.</>}
                  {' '}It runs on a private Tailscale network — allowing all hosts is safe.
                </p>
                <div className="flex flex-wrap gap-2 mt-2">
                  {viteHostStatus.canAutoFix && (
                    <button
                      type="button"
                      onClick={() => handleFixViteHosts('allow-all')}
                      disabled={Boolean(viteFixing)}
                      className="port-studio-btn port-btn-tint px-2 py-1 pointer-coarse:min-h-11 rounded flex items-center gap-1 disabled:opacity-50 text-xs"
                    >
                      {viteFixing === 'allow-all' ? 'Allowing…' : 'Allow all hosts (auto)'}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => handleFixViteHosts('ai')}
                    disabled={Boolean(viteFixing)}
                    className="px-2 py-1 pointer-coarse:min-h-11 bg-port-border/40 text-port-text enabled:hover:bg-port-border/60 transition-colors rounded flex items-center gap-1 disabled:opacity-50 text-xs"
                  >
                    <Sparkles size={12} />
                    {viteFixing === 'ai' ? 'Queuing…' : 'Fix with AI'}
                  </button>
                </div>
                <div role="status" className="sr-only">
                  {viteFixing === 'allow-all' ? 'Updating the Vite host configuration…' : viteFixing === 'ai' ? 'Queuing an AI fix for the Vite host configuration…' : ''}
                </div>
                {!viteHostStatus.canAutoFix && viteHostStatus.hasViteConfig && (
                  <p className="text-[11px] text-port-text-muted mt-1.5">
                    Auto-fix can't safely edit this config shape — use AI remediation.
                  </p>
                )}
              </div>
            </div>
          </div>
        )}

        <GroupedRouteTabsHeader
          groups={navGroups}
          activeTab={effectiveTab}
          activeLabel={availableTabs.find(entry => entry.id === effectiveTab)?.label}
          ariaLabel="App sections"
          className="mt-4 -mb-3 sm:-mb-4"
        />
      </div>

      {/* Tab Content */}
      <section
        aria-label={availableTabs.find(entry => entry.id === effectiveTab)?.label}
        className="flex-1 min-w-0 overflow-auto p-4 sm:p-6"
      >
        <TabbedSectionOutlet
          label={availableTabs.find(entry => entry.id === effectiveTab)?.label}
          resetKey={effectiveTab}
        >
          <div className="space-y-4">
            {loadError && (
              <div role="alert" className="flex flex-wrap items-center gap-3 rounded-lg border border-port-warning/40 bg-port-warning/10 p-3 text-sm">
                <AlertTriangle size={16} aria-hidden="true" className="shrink-0 text-port-warning" />
                <span className="min-w-0 flex-1 basis-48 text-port-text">Could not refresh this app — showing the last loaded details.</span>
                <button
                  type="button"
                  onClick={refetch}
                  className="inline-flex min-h-[40px] pointer-coarse:min-h-11 items-center gap-2 rounded-lg bg-port-border px-3 py-1.5 text-xs text-port-text hover:bg-port-border/80"
                >
                  <RefreshCw size={14} aria-hidden="true" />
                  Retry
                </button>
              </div>
            )}
            {launchProcess && (
              <DesktopLaunchProgress
                appId={appId}
                processName={launchProcess}
                online={launchProcess === app.nativeLaunch?.processName
                  ? nativeLaunchOnline
                  : app.overallStatus === 'online'}
                relaunchLabel={launchProcess === app.nativeLaunch?.processName
                  ? app.nativeLaunch.label
                  : 'Start'}
                onDismiss={() => setLaunchProcess(null)}
              />
            )}
            <Suspense fallback={<StackedCardsSkeleton label="Loading app tab" cards={3} />}>
              {renderTab()}
            </Suspense>
          </div>
        </TabbedSectionOutlet>
      </section>

      {editing && app && (
        <Suspense
          fallback={(
            <SkeletonRegion
              label="Loading app editor"
              className="fixed right-0 top-0 bottom-0 z-50 w-full max-w-xl bg-port-card border-l border-port-border p-6 space-y-4 shadow-xl"
            >
              <SkeletonBlock tone="border" className="h-6 w-48" />
              <SkeletonLines tone="border" widths={['w-full', 'w-5/6', 'w-full', 'w-3/4']} gapClass="space-y-3" />
            </SkeletonRegion>
          )}
        >
          <EditAppDrawer
            app={app}
            onClose={closeEditor}
            onSave={() => { closeEditor(); refetch(); }}
          />
        </Suspense>
      )}
    </div>
  );
}
