import PageHeader from '../components/PageHeader';
import PageLayout from '../components/PageLayout';
import { useEffect, useRef, Suspense } from 'react';
import { lazyWithReload } from '../lib/lazyWithReload';
import { useLocation, useParams, useNavigate, useSearchParams } from '../lib/router/index.js';
import { useLocalStorageBool } from '../hooks/useLocalStorageBool';
import { useValidTab } from '../hooks/useValidTab';
import { useInstanceFeatures } from '../hooks/useInstanceFeatures.js';
import { filterNavByFeatures } from '../lib/navFeatures.js';
import { useAvatarCapabilities } from '../hooks/useAvatarCapabilities';
import { Crown, PanelLeftOpen } from '../components/icons';
import { TABS as GLOSSARY_TABS, WORKSPACES } from '../../../server/lib/ui/copyGlossary.js';
import TabPills, { tabButtonId } from '../components/ui/TabPills';
import PageSkeleton from '../components/ui/PageSkeleton';
import SectionErrorBoundary from '../components/SectionErrorBoundary';
import { TABS } from '../components/cos/constants';
import StateLabel from '../components/cos/StateLabel';
import StatusIndicator from '../components/cos/StatusIndicator';
import ActionableInsightsBanner from '../components/cos/ActionableInsightsBanner';
import CosAgentPanel, { CosStatusPlaceholder } from '../components/cos/CosAgentPanel';
import CosStatsCards from '../components/cos/CosStatsCards';
import useCosPageData from '../components/cos/useCosPageData';

const TAB_LOADERS = {
  dashboard: () => {
    import('../components/cos/dashboard/CallRail').catch(() => {});
    return import('../components/cos/tabs/DashboardTab');
  },
  agents: () => import('../components/cos/tabs/AgentsTab'),
  tasks: () => import('../components/cos/tabs/TasksTab'),
  runs: () => import('../components/cos/tabs/RunsTab'),
  'run-events': () => import('../components/cos/tabs/RunEventsTab'),
  mind: () => import('../components/cos/tabs/MindTab'),
  jobs: () => import('../components/cos/tabs/JobsTab'),
  schedule: () => import('../components/cos/tabs/ScheduleTab'),
  workflow: () => import('../components/cos/tabs/WorkflowTab'),
  digest: () => import('../components/cos/tabs/DigestTab'),
  gsd: () => import('../components/cos/tabs/GsdTab'),
  learning: () => import('../components/cos/tabs/LearningTab'),
  memory: () => import('../components/cos/tabs/MemoryTab'),
  config: () => import('../components/cos/tabs/ConfigTab'),
  briefing: () => import('../components/cos/tabs/BriefingTab'),
};

// The landing view: every panel reuses the tabs' own cards and the page's
// shared snapshot, so it adds layout rather than another data owner.
const DashboardTab = lazyWithReload(TAB_LOADERS.dashboard);
const CallRail = lazyWithReload(() => import('../components/cos/dashboard/CallRail'));
const AgentsTab = lazyWithReload(TAB_LOADERS.agents);

// Task editing is not needed to view agents, so keep its forms and drag/drop
// dependencies out of the agents page's initial download.
const TasksTab = lazyWithReload(TAB_LOADERS.tasks);

// The Runs tab (full AI run history + its log modal) is lazy-loaded so its weight
// stays out of the eager CoS chunk every /cos/* visit pays for — same reason the
// avatars in `CosAgentPanel` are not re-exported from the components/cos barrel.
const RunsTab = lazyWithReload(TAB_LOADERS.runs);
// The run-event diagnostic is lazy for the same reason as Runs: it is a
// post-mortem surface nobody opens on a normal day, and it pulls the whole
// ledger read path with it.
const RunEventsTab = lazyWithReload(TAB_LOADERS['run-events']);
const MindTab = lazyWithReload(TAB_LOADERS.mind);
// Collection views and editors load only on their selected tab.
// Every other tab is loaded only when selected so the common queue view does
// not pay for charts, memory graphs, briefing readers, or configuration forms.
const JobsTab = lazyWithReload(TAB_LOADERS.jobs);
const ScheduleTab = lazyWithReload(TAB_LOADERS.schedule);
const WorkflowTab = lazyWithReload(TAB_LOADERS.workflow);
const DigestTab = lazyWithReload(TAB_LOADERS.digest);
const GsdTab = lazyWithReload(TAB_LOADERS.gsd);
const LearningTab = lazyWithReload(TAB_LOADERS.learning);
const MemoryTab = lazyWithReload(TAB_LOADERS.memory);
const ConfigTab = lazyWithReload(TAB_LOADERS.config);
const BriefingTab = lazyWithReload(TAB_LOADERS.briefing);

function TabLoadFallback({ label }) {
  return <PageSkeleton header="none" label={`Loading ${label}`} cards={3} sidebar={false} />;
}

export default function ChiefOfStaff() {
  const { tab } = useParams();
  const { pathname } = useLocation();
  const [searchParams] = useSearchParams();
  const selectedTask = searchParams.get('task') || undefined;
  const navigate = useNavigate();
  const routeTab = useValidTab(TABS, 'dashboard');
  // Nested views (for example /cos/schedule/timeline) have their own
  // manifest destinations; detail routes still select their owning tab.
  const activeTab = TABS.find(({ to }) => to === pathname.replace(/\/$/, ''))?.id ?? routeTab;
  const { isFeatureEnabled } = useInstanceFeatures();
  const visibleTabs = filterNavByFeatures(TABS, isFeatureEnabled);
  const visibleActiveTab = visibleTabs.find(({ id }) => id === activeTab);
  // Preload the active tab chunk while the initial CoS snapshot is in flight
  // instead of waiting until `loading` clears to start fetching the tab bundle.
  useEffect(() => {
    TAB_LOADERS[activeTab]?.().catch(() => {});
  }, [activeTab]);
  const cos = useCosPageData({ activeTab, selectedTask });
  const {
    status, statusReadFailed, loading, agentState, insights, tasks, tasksError, agents, agentsLoaded, agentsError, liveOutputs,
    providers, providersLoaded, activeProviderId, apps, appsStatus, readApps, learningDurations,
    completedRevision, taskHistoryRevision, configAvatarStyle, avatarStyle, fetchData, fetchQueue,
    setAvatarStyle, handleForceEvaluate, handleTaskUnblocked, handleTaskDeleted, handleUserTaskAdded,
  } = cos;
  const [desktopPanelCollapsed, setDesktopPanelCollapsed] = useLocalStorageBool(
    'cos-panel-collapsed',
    false,
    { format: 'true' },
  );
  const desktopPanelToggleRef = useRef(null);
  const restoreDesktopPanelFocus = useRef(false);
  const toggleDesktopPanel = () => {
    restoreDesktopPanelFocus.current = true;
    setDesktopPanelCollapsed((prev) => !prev);
  };
  useEffect(() => {
    if (!restoreDesktopPanelFocus.current) return;
    restoreDesktopPanelFocus.current = false;
    desktopPanelToggleRef.current?.focus();
  }, [desktopPanelCollapsed]);

  // Verified animated records for the avatar selector and rigged playback (#5894).
  const { records: riggedAvatars } = useAvatarCapabilities();

  // Redirect unknown tab IDs to the default tab — `routeTab !== tab` only
  // when the param failed validation and fell back.
  useEffect(() => {
    if (tab && tab !== routeTab) {
      navigate('/cos/dashboard', { replace: true });
    }
  }, [tab, routeTab, navigate]);

  const navigation = (
    <TabPills
      tabs={visibleTabs}
      activeTab={activeTab}
      onChange={(id) => {
        const destination = visibleTabs.find((entry) => entry.id === id);
        if (destination) navigate(destination.to);
      }}
      mobileCompact
      ariaLabel="Chief of Staff sections"
      controlsIdPrefix={loading ? undefined : 'tabpanel'}
      className="w-full min-w-0 shrink-0"
    />
  );

  if (loading) {
    // Reserve the loaded two-pane shell (#4144) — `/cos` is an `isFullWidth`
    // route, so a centered spinner reserved nothing and the whole page jumped
    // into place on first paint. `desktopPanelCollapsed` comes from
    // localStorage, so the skeleton already knows which rail width to hold.
    return (
      <PageLayout className="@container/cos" bodyClassName="overflow-hidden"
        header={<PageHeader icon={Crown} title={WORKSPACES.chiefOfStaff.label} />}
        navigation={navigation}
      >
        <PageSkeleton
          layout="split"
          label="Loading Chief of Staff"
          padded
          fullHeight
          bodyClassName="p-3 lg:p-4"
          sideCollapsed={desktopPanelCollapsed}
          splitContainer
          splitColsClass={desktopPanelCollapsed ? 'cos-wide:grid-cols-[0px_1fr]' : 'cos-wide:grid-cols-[320px_1fr]'}
          sideClassName="flex flex-col gap-3 border-b cos-wide:border-b-0 cos-wide:border-r border-port-accent-2/20 bg-gradient-to-b from-port-card/80 to-port-card/40 p-3 cos-wide:px-4 cos-wide:py-6 cos-wide:h-full cos-wide:overflow-hidden"
          sideHero
          sideBlocks={4}
          sideBlockColsClass="grid-cols-2"
        />
      </PageLayout>
    );
  }

  const statusKnown = typeof status?.running === 'boolean';
  // The dashboard puts the call where the avatar panel sits on every other tab,
  // and carries the CoS status and controls in its own stats row.
  const dashboard = activeTab === 'dashboard';
  const railCols = dashboard
    ? 'cos-wide:grid-cols-[24rem_1fr]'
    : desktopPanelCollapsed ? 'cos-wide:grid-cols-[0px_1fr]' : 'cos-wide:grid-cols-[320px_1fr]';

  return (
    <PageLayout className="@container/cos" bodyClassName="overflow-hidden"
      header={<PageHeader icon={Crown} title={WORKSPACES.chiefOfStaff.label} />}
      navigation={navigation}
    >
    <div className={`relative flex flex-col cos-wide:grid ${railCols} h-full overflow-hidden transition-[grid-template-columns] duration-200`}>
      {dashboard ? (
        <Suspense fallback={null}>
          <CallRail />
        </Suspense>
      ) : (
        <CosAgentPanel
          cos={cos}
          activeTab={activeTab}
          riggedAvatars={riggedAvatars}
          desktopCollapsed={desktopPanelCollapsed}
          onToggleDesktop={toggleDesktopPanel}
          desktopToggleRef={desktopPanelToggleRef}
        />
      )}

      {/* Content Panel. Flex column so the Mind tab can fill leftover height
          on desktop (its chat pane owns the internal scroll); other tabs still
          grow this region and scroll here as before. */}
      <div className="flex flex-1 min-h-0 min-w-0 flex-col overflow-hidden">
        {desktopPanelCollapsed && !dashboard && (
          <div className="hidden cos-wide:flex shrink-0 bg-port-bg items-center flex-wrap gap-3 px-3 lg:px-4 border-b border-port-border">
            <button ref={desktopPanelToggleRef} type="button" onClick={toggleDesktopPanel} aria-label="Expand Chief of Staff panel"
              className="min-h-[44px] flex items-center gap-2 px-2 text-sm text-port-text">
              <PanelLeftOpen size={16} aria-hidden="true" /> {WORKSPACES.chiefOfStaff.label}
            </button>
            {statusKnown ? <>
              <StatusIndicator running={status.running} paused={status.paused} />
              <StateLabel state={agentState} compact />
            </> : activeTab !== 'config' && <CosStatusPlaceholder failed={statusReadFailed} onRetry={fetchData} />}
          </div>
        )}
        <div className={`flex flex-1 min-h-0 min-w-0 flex-col overflow-y-auto overflow-x-hidden p-3 lg:p-4 ${activeTab === 'mind' ? '@container/cos' : ''}`}>
        {/* Stats Bar - hidden for SVG/canvas modes (now integrated into CoS sidebar);
            ascii/terminal mode keeps it because TerminalCoSPanel doesn't host the cards. */}
        <div className={`grid shrink-0 grid-cols-3 gap-1.5 sm:grid-cols-5 sm:gap-2 lg:gap-3 mb-3 sm:mb-4 lg:mb-6 ${avatarStyle !== 'ascii' || dashboard ? 'hidden' : ''}`}>
          <CosStatsCards cos={cos} variant="bar" />
        </div>

        <div
          role="tabpanel"
          id={`tabpanel-${activeTab}`}
          aria-labelledby={visibleActiveTab ? tabButtonId('tabpanel', activeTab) : undefined}
          aria-label={visibleActiveTab ? undefined : TABS.find(({ id }) => id === activeTab)?.label}
          className={activeTab === 'mind' ? 'flex min-h-0 flex-col cos-wide:flex-1' : undefined}
        >
          <SectionErrorBoundary
            variant="panel"
            label={TABS.find(({ id }) => id === activeTab)?.label || activeTab}
            resetKey={activeTab}
          >
          {activeTab === 'dashboard' && (
            <Suspense fallback={<TabLoadFallback label="dashboard" />}>
              <DashboardTab cos={cos} />
            </Suspense>
          )}
          {activeTab === 'briefing' && (
            <Suspense fallback={<TabLoadFallback label="briefing" />}>
              <BriefingTab />
            </Suspense>
          )}
          {activeTab === 'tasks' && (
            <>
              <ActionableInsightsBanner insights={insights} onTaskUnblocked={handleTaskUnblocked} onRefresh={fetchData} />
              <Suspense fallback={<TabLoadFallback label="tasks" />}>
                <TasksTab completedRevision={taskHistoryRevision} tasks={tasks} tasksError={tasksError} onRetryTasks={fetchQueue} agents={agents} agentsLoaded={agentsLoaded} agentsError={agentsError} liveOutputs={liveOutputs} onRefresh={fetchData} onTaskAdded={handleUserTaskAdded} onTaskUnblocked={handleTaskUnblocked} onTaskDeleted={handleTaskDeleted} providers={providers} providersLoaded={providersLoaded} apps={apps} durations={learningDurations} />
              </Suspense>
            </>
          )}
          {activeTab === 'agents' && (
            <Suspense fallback={<TabLoadFallback label="agents" />}>
              <AgentsTab agentsLoaded={agentsLoaded} agentsError={agentsError} onRetryAgents={fetchQueue} completedRevision={completedRevision} agents={agents} onRefresh={fetchData} liveOutputs={liveOutputs} providers={providers} providersLoaded={providersLoaded} apps={apps} durations={learningDurations} />
            </Suspense>
          )}
          {activeTab === 'jobs' && (
            <Suspense fallback={<TabLoadFallback label="jobs" />}>
              <JobsTab />
            </Suspense>
          )}
          {activeTab === 'runs' && (
            <Suspense fallback={<TabLoadFallback label="runs" />}>
              <RunsTab />
            </Suspense>
          )}
          {activeTab === 'run-events' && (
            <Suspense fallback={<TabLoadFallback label="run events" />}>
              <RunEventsTab />
            </Suspense>
          )}
          {activeTab === 'mind' && (
            <Suspense fallback={<TabLoadFallback label="mind" />}>
              <MindTab />
            </Suspense>
          )}
          {activeTab === 'schedule' && (
            <Suspense fallback={<TabLoadFallback label="schedule" />}>
              <ScheduleTab apps={apps} appsStatus={appsStatus} onReadApps={readApps} providers={providers} activeProviderId={activeProviderId} providersLoaded={providersLoaded} daemonRunning={status?.running} />
            </Suspense>
          )}
          {activeTab === 'workflow' && (
            <Suspense fallback={<TabLoadFallback label="workflow" />}>
              <WorkflowTab apps={apps} providers={providers} providersLoaded={providersLoaded} />
            </Suspense>
          )}
          {activeTab === 'digest' && (
            <Suspense fallback={<TabLoadFallback label="digest" />}>
              <DigestTab />
            </Suspense>
          )}
          {activeTab === 'gsd' && (
            <Suspense fallback={<TabLoadFallback label={GLOSSARY_TABS.cosGsd.toLowerCase()} />}>
              <GsdTab />
            </Suspense>
          )}
          {activeTab === 'learning' && (
            <Suspense fallback={<TabLoadFallback label="learning" />}>
              <LearningTab />
            </Suspense>
          )}
          {activeTab === 'memory' && (
            <Suspense fallback={<TabLoadFallback label="memory" />}>
              <MemoryTab apps={apps} />
            </Suspense>
          )}
          {activeTab === 'config' && (
            <>
              {(statusReadFailed || !status?.config) && <CosStatusPlaceholder failed={statusReadFailed} onRetry={fetchData} />}
              {status?.config && (
                <Suspense fallback={<TabLoadFallback label="configuration" />}>
                  <ConfigTab config={status.config} onUpdate={fetchData} onEvaluate={handleForceEvaluate} avatarStyle={configAvatarStyle} setAvatarStyle={setAvatarStyle} riggedAvatars={riggedAvatars} />
                </Suspense>
              )}
            </>
          )}
          </SectionErrorBoundary>
        </div>
        </div>
      </div>
    </div>
    </PageLayout>
  );
}
