import ProgressBar from '../components/ui/ProgressBar.jsx';
import PageHeader from '../components/PageHeader';
import PageLayout from '../components/PageLayout';
import { TabPanel } from '../components/ui/TabPills';
import { useEffect, useState, useRef } from 'react';
import { Link, Navigate, useParams } from '../lib/router/index.js';
import { Activity, AlertTriangle, ChevronDown, HardDrive, Cpu, Database, ListOrdered, RefreshCw, ServerCog, X, Zap } from '../components/icons';
import { getSystemHealth, updateHealthThresholds } from '../services/apiSystem.js';
import toast from '../components/ui/Toast';
import { formatCount, formatPercent } from '../lib/formatters';
import PageSkeleton from '../components/ui/PageSkeleton';
import { useSocketResource } from '../hooks/useSocketResource';

import { useHealthWarningDismiss } from '../hooks/useHealthWarningDismiss.jsx';
import { useSystemResourceReport } from '../hooks/useSystemResourceReport.js';
import SpaceRecoveryPanel from '../components/system-resources/SpaceRecoveryPanel.jsx';
import FreeUpSpacePanel from '../components/system-resources/FreeUpSpacePanel.jsx';
import StoragePanel from '../components/system-resources/StoragePanel.jsx';
import QueuesPanel from '../components/system-resources/QueuesPanel.jsx';
import MediaCapacityPanel from '../components/system-resources/MediaCapacityPanel.jsx';
import BuildStampPanel from '../components/system-resources/BuildStampPanel.jsx';
import FileDescriptorPressurePanel from '../components/system-resources/FileDescriptorPressurePanel.jsx';
import SupervisorPanel from '../components/system-resources/SupervisorPanel.jsx';
import SpotlightPanel from '../components/system-resources/SpotlightPanel.jsx';
import TimeMachinePanel from '../components/system-resources/TimeMachinePanel.jsx';
import FeaturePrioritiesSection from '../components/settings/FeaturePrioritiesSection.jsx';
import { getPageNavTabs } from '../../../server/lib/navManifest.js';
import { PROCESS_COPY } from '../../../server/lib/ui/copyGlossary.js';
import { buildPageNavTabs } from '../lib/pageNavTabs.js';
import RouteTabsHeader from '../components/ui/RouteTabsHeader';
import { HEALTH_STYLE, pctTone, healthMeterTone, resolveHealthThresholds } from '../lib/healthStyle.js';
import { GreebleGauge, GreeblePressureBank } from '../components/greebles';

const READINESS_EVENTS = ['system:health:changed'];

// Every alert names its own next step. The server tags each warning with a
// `type` (server/routes/systemHealth.js), so the banner can carry the link that
// actually resolves it instead of leaving the user to hunt for the right page.
// `forge` is intentionally absent — its message already embeds gh's own remedy
// text and there is no in-app page that fixes it.
const REMEDIATION = {
  'data-disk': { to: '/system-resources/storage', label: 'Runtime data disk usage breakdown' },
  disk: { to: '/system-resources/storage', label: 'Disk usage breakdown' },
  memory: { to: '/devtools/processes', label: 'All processes' },
  'file-descriptors': { to: '/system-resources/overview#file-descriptor-pressure', label: 'Descriptor pressure history' },
  cpu: { to: '/devtools/processes', label: 'All processes' },
  process: { to: '/devtools/processes', label: 'All processes' },
  restarts: { to: '/devtools/processes', label: 'All processes' },
  apps: { to: '/apps', label: 'Apps' },
  database: { to: '/settings/database', label: 'Database settings' },
};

// Short summary labels for the collapsed alert strip so multiple active issues
// fit on one compact row above the metric cards.
function shortWarningLabel(warning) {
  if (warning.type === 'probe-unavailable') {
    if (warning.source === 'pm2') return warning.action?.to === '/apps' ? 'Processes & Apps unavailable' : 'Processes unavailable';
    if (warning.source === 'apps') return 'Apps unavailable';
    if (warning.source === 'disk') return 'Root disk unavailable';
    if (warning.source === 'data-disk') return 'Data disk unavailable';
    if (warning.source === 'cos') return 'Chief of Staff unavailable';
    if (warning.source === 'cos-queue') return 'Chief of Staff queue unavailable';
    if (warning.source === 'cos-agents') return 'Chief of Staff agents unavailable';
  }
  if (warning.type === 'database') {
    return warning.message?.toLowerCase().includes('schema') ? 'PostgreSQL schema issue' : 'PostgreSQL disconnected';
  }
  if (warning.type === 'forge') return 'GitHub CLI unusable';
  if (warning.type === 'disk') return 'Root disk pressure';
  if (warning.type === 'data-disk') return 'Runtime data disk pressure';
  if (warning.type === 'apps') return 'App status unavailable';
  if (warning.type === 'process') return 'Process errors';
  if (warning.type === 'restarts') return 'Process crash-loop';
  if (warning.type === 'file-descriptors') return 'File descriptor pressure';
  if (warning.type === 'health-settings') return 'Health settings unavailable';
  if (warning.type === 'code-review') return 'Code review config';
  if (warning.type === 'folder-access') return 'Folder access blocked';
  return warning.message;
}

// Drill-in links shown directly under the alerts so at least one next step is
// above the fold at phone widths (375px), where the metric cards alone push
// every control off-screen. Derived from REMEDIATION so a link's label and
// destination can't drift between the banner and the nav.
const DRILL_INS = ['disk', 'process', 'apps'].map(type => REMEDIATION[type]);


// Icon per tab id. The manifest (`tabGroup: 'system-resources'`) owns
// id/label/order — this page owns only how each tab looks; the short page-local
// labels (vs the manifest's "System Resources"/"Storage Report"/
// "Active Queues", which need the qualifier to be unambiguous in ⌘K) come from
// the manifest's `tabLabel`. The downloaded-model inventory used to be a fourth
// tab here. It answered the same question Models → Status answers, in a
// different section, so it folded into that page (#4728);
// /system-resources/models redirects there. Throws at import time on drift.
const TAB_PRESENTATION = {
  overview: { icon: Activity },
  storage: { icon: HardDrive },
  queues: { icon: ListOrdered },
};

export const RESOURCE_TABS = buildPageNavTabs(getPageNavTabs('system-resources'), TAB_PRESENTATION, 'System Resources');

export default function SystemResourcesPage() {
  const { tab = 'overview' } = useParams();
  // The scan + cleanup lifecycle is shared with Models → Status, which renders
  // the same server report from a different section.
  const { report, setReport, loading: reportLoading, runReport, cleanup } = useSystemResourceReport();

  const validTab = RESOURCE_TABS.some((item) => item.id === tab);
  if (!validTab) return <Navigate to="/system-resources/overview" replace />;

  // RouteTabsHeader passes no `controlsIdPrefix` (route tabs navigate, they
  // don't reveal a sibling panel already in the DOM), so the panel names
  // itself with its own heading rather than an `aria-labelledby` borrowed
  // from a tab id that doesn't exist (#7420).
  const activeTabLabel = RESOURCE_TABS.find((item) => item.id === tab)?.label;

  return (
    <PageLayout
      header={<PageHeader icon={ServerCog} title="System Resources" subtitle="Health, disk intelligence, and active work queues in one control center." />}
      navigation={<RouteTabsHeader tabs={RESOURCE_TABS} activeTab={tab} ariaLabel="System resources sections" />}
    >
      <TabPanel tabId={tab} isolate={false} className="mx-auto max-w-7xl" aria-labelledby="system-resources-panel-heading">
        <h2 id="system-resources-panel-heading" className="sr-only">{activeTabLabel}</h2>
        {tab === 'overview' && <SystemHealthOverview />}
        {tab === 'storage' && (
          <div className="space-y-4">
            <FreeUpSpacePanel id="storage-free-up-space" autoScan />
            <SpaceRecoveryPanel />
            <StoragePanel
              report={report}
              loading={reportLoading}
              onRunReport={runReport}
              onReport={setReport}
              cleanup={cleanup}
            />
            <SpotlightPanel />
            <TimeMachinePanel />
          </div>
        )}
        {tab === 'queues' && <QueuesPanel />}
      </TabPanel>
    </PageLayout>
  );
}

function SystemHealthOverview() {
  const [draft, setDraft] = useState(null);
  const [saving, setSaving] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [alertsExpanded, setAlertsExpanded] = useState(false);
  // Tracks whether the user has acquired an editable draft. Cleared after a
  // successful save so the next refetch re-seeds with the persisted thresholds.
  const draftSeededRef = useRef(false);

  const { data: health, loading, error, refetch } = useSocketResource(
    () => getSystemHealth({ silent: true }),
    { namespace: 'readiness', events: READINESS_EVENTS },
  );
  const { dismissingType, handleDismissWarning } = useHealthWarningDismiss(refetch);
  // Counts requests to open Free up space, so pressing the control again re-scrolls to it.
  const [freeUpRequests, setFreeUpRequests] = useState(0);
  const openFreeUpSpace = () => setFreeUpRequests((count) => count + 1);

  const handleRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    await refetch();
    setRefreshing(false);
  };

  // Seed the editable draft from server state on first load and after each save.
  useEffect(() => {
    if (health?.thresholdsAvailable === false) {
      setDraft(null);
      draftSeededRef.current = false;
      return;
    }
    if (health?.thresholds && !draftSeededRef.current) {
      setDraft(health.thresholds);
      draftSeededRef.current = true;
    }
  }, [health]);

  const handleSaveThresholds = async () => {
    if (!draft) return;
    setSaving(true);
    const result = await updateHealthThresholds(draft, { silent: true }).catch(err => {
      toast.error(err?.message || 'Failed to save thresholds');
      return null;
    });
    setSaving(false);
    if (result) {
      toast.success('Thresholds saved');
      draftSeededRef.current = false;
      await handleRefresh();
    }
  };

  const handleResetThresholds = () => {
    setDraft({ memoryWarn: 85, memoryCritical: 95, diskWarn: 90, diskCritical: 98 });
  };

  if (loading) {
    return (
      <div className="max-w-5xl mx-auto">
        <PageSkeleton
          label="Loading system health"
          headerRowClass="flex items-center justify-between gap-3"
          titleWidthClass="w-48"
          layout="grid"
          gridColsClass="md:grid-cols-3"
          cards={3}
        />
      </div>
    );
  }

  if (!health) {
    return <div className="p-6 text-gray-400">System health unavailable.</div>;
  }

  const style = HEALTH_STYLE[health.overallHealth] || HEALTH_STYLE.healthy;
  const StatusIcon = style.icon;
  const t = resolveHealthThresholds(health.thresholds);
  const draftValid =
    draft &&
    draft.diskWarn < draft.diskCritical;
  const draftDirty =
    draft &&
    (draft.diskWarn !== t.diskWarn ||
      draft.diskCritical !== t.diskCritical);

  return (
    <div className="max-w-5xl mx-auto space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-xl font-bold text-white flex items-center gap-2">
            <ServerCog size={20} />
            Live health
          </h2>
          <div className="flex flex-wrap items-center justify-end gap-2">
            <button
              type="button"
              onClick={handleRefresh}
              disabled={refreshing}
              className="inline-flex min-h-[40px] items-center gap-1.5 rounded-lg border border-port-border bg-port-card px-3 py-1.5 text-sm text-gray-300 transition-colors hover:border-gray-600 hover:text-white disabled:cursor-not-allowed disabled:opacity-50"
              title="Refresh system health"
              aria-label={refreshing ? 'Refreshing system health' : 'Refresh system health'}
            >
              <RefreshCw size={14} className={refreshing ? 'animate-spin' : ''} aria-hidden="true" />
              {refreshing ? 'Refreshing…' : 'Refresh'}
            </button>
            <div className={`flex items-center gap-2 px-3 py-1.5 rounded-lg border border-current/20 ${style.color} ${style.bg}`}>
              <StatusIcon size={16} />
              <span className="font-semibold">{style.label}</span>
              <span className="text-gray-500">·</span>
              <span className="text-gray-400 text-sm">{health.system.uptimeFormatted}</span>
            </div>
          </div>
        </div>

        {health.warnings.length > 0 && (
          <HealthAlertsStrip
            warnings={health.warnings}
            expanded={alertsExpanded}
            onToggle={() => setAlertsExpanded((open) => !open)}
            onRetry={handleRefresh}
            retrying={refreshing}
            dismissingType={dismissingType}
            onDismiss={handleDismissWarning}
            onFreeUpSpace={openFreeUpSpace}
          />
        )}

        <nav aria-label="System drill-downs" className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
          {DRILL_INS.map(link => (
            <Link key={link.to} to={link.to} className="text-port-accent hover:text-port-accent/80">{link.label} →</Link>
          ))}
        </nav>

        <section className="grid grid-cols-1 md:grid-cols-3 gap-3">
          <ResourceCard
            icon={HardDrive}
            label="Memory"
            pct={health.system.memory.usagePercent}
            sub={`${health.system.memory.usedFormatted} / ${health.system.memory.totalFormatted}`}
          />
          <ResourceCard
            icon={Cpu}
            label="CPU Load (1m)"
            pct={Math.min(100, health.system.cpu.usagePercent)}
            sub={`${health.system.cpu.cores} cores · ${health.system.cpu.loadAvg1m.toFixed(2)} load`}
          />
          {[{ disk: health.system.disk, label: 'Root disk', unavailable: health.warnings?.some(warning => warning.type === 'probe-unavailable' && warning.source === 'disk') },
            ...(Object.hasOwn(health.system, 'dataDisk') ? [{ disk: health.system.dataDisk, label: 'Runtime data disk', unavailable: true }] : [])
          ].map(({ disk, label, unavailable }) => (disk ? (
            <ResourceCard
              key={label}
              icon={Database}
              label={label}
              pct={disk.usagePercent}
              warn={t.diskWarn}
              critical={t.diskCritical}
              sub={disk.capacityKind === 'macos-important'
                ? `${disk.freeFormatted} available incl. reclaimable · ${disk.immediateFreeFormatted} immediately free`
                : `${disk.usedFormatted} / ${disk.totalFormatted}`}
              action={<FreeUpSpaceButton onClick={openFreeUpSpace} label={label.toLowerCase()} />}
            />
          ) : unavailable ? (
            <div className="bg-port-card border border-port-border rounded-xl p-4" key={label} aria-label={label === 'Root disk' ? 'Disk status unavailable' : `${label} status unavailable`}>
              <div className="text-xs uppercase tracking-wide text-gray-500 mb-2">{label}</div>
              <div className="text-3xl font-bold text-port-warning">Unavailable</div>
            </div>
          ) : null))}
        </section>

        {error && <p role="status" className="text-port-warning">Health refresh failed. Showing the last available reading.</p>}

        <FileDescriptorPressurePanel sample={health.system.fileDescriptors} />

        <FreeUpSpacePanel onChanged={refetch} focusSignal={freeUpRequests} />

        <MediaCapacityPanel media={health.media} />

        <BuildStampPanel uptimeFormatted={health.system.uptimeFormatted} />

        <section className="bg-port-card border border-port-border rounded-xl p-4">
          <h3 className="text-sm font-semibold text-white mb-3 flex items-center gap-2">
            <Activity size={16} />
            Top processes by memory
          </h3>
          {health.topProcesses === null ? (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-port-border bg-port-bg/50 px-3 py-2.5">
              <p role="status" className="text-port-text-muted text-sm">
                Background process status unavailable.
              </p>
              <button
                type="button"
                onClick={handleRefresh}
                disabled={refreshing}
                className="port-btn port-btn-secondary min-h-[32px] pointer-coarse:min-h-11 text-xs"
              >
                {refreshing ? 'Retrying…' : 'Retry'}
              </button>
            </div>
          ) : health.topProcesses && health.topProcesses.length > 0 ? (
            <>
              <div className="mb-3 overflow-hidden rounded-lg">
                <GreeblePressureBank
                  title="Process memory pressure"
                  channels={(() => {
                    const maxMem = Math.max(1, ...health.topProcesses.map((p) => p.memory ?? 0));
                    return health.topProcesses.slice(0, 5).map((p) => ({
                      label: p.name,
                      ratio: p.memory != null ? p.memory / maxMem : Math.min(1, (p.cpu ?? 0) / 100),
                      tone: p.status === 'errored' ? 'error' : p.status !== 'online' ? 'warning' : 'accent',
                      active: p.status === 'online' && (p.cpu ?? 0) > 1,
                    }));
                  })()}
                  animate={health.topProcesses.some((p) => p.status === 'online' && (p.cpu ?? 0) > 1)}
                  height={Math.min(96, 20 + Math.min(5, health.topProcesses.length) * 14)}
                  tooltip={PROCESS_COPY.memoryTooltip}
                  decorative
                />
              </div>
              <div className="space-y-1">
              {health.topProcesses.map((p) => (
                <div key={p.name} className="flex items-center gap-3 px-3 py-2 rounded-lg bg-port-bg/40 hover:bg-port-bg/60 text-sm">
                  <span className={`w-2 h-2 rounded-full ${p.status === 'online' ? 'bg-port-success' : p.status === 'errored' ? 'bg-port-error' : 'bg-gray-500'}`} />
                  <span className="flex-1 text-gray-200 font-mono text-xs truncate">{p.name}</span>
                  <span className="text-gray-400 tabular-nums">{formatPercent(p.cpu, { decimals: 0 })} CPU</span>
                  <span className="text-gray-100 tabular-nums w-24 text-right">{p.memoryFormatted}</span>
                  {p.unstableRestarts > 0 && (
                    <span className="text-gray-400 text-xs">{formatCount(p.unstableRestarts)} unstable {p.unstableRestarts === 1 ? 'restart' : 'restarts'}</span>
                  )}
                </div>
              ))}
            </div>
            </>
          ) : (
            <p className="text-gray-500 text-sm">{PROCESS_COPY.emptyState}</p>
          )}
          <div className="mt-3 text-xs">
            <Link to="/devtools/processes" className="text-port-accent hover:text-port-accent/80">All processes →</Link>
          </div>
        </section>

        <SupervisorPanel />

        <section className="bg-port-card border border-port-border rounded-xl p-4">
          <div className="flex items-center justify-between mb-3 gap-3">
            <h3 className="text-sm font-semibold text-white flex items-center gap-2">
              <Zap size={16} />
              Alert thresholds
            </h3>
            <span className="text-xs text-gray-500">
              {health.thresholdsAvailable === false ? 'Configured thresholds unavailable' : 'Disk capacity alerts. Defaults: 90/98%.'}
            </span>
          </div>
          {health.thresholdsAvailable === false ? (
            <p role="status" className="text-sm text-port-warning">
              Default thresholds are being used for health checks. Repair the settings file before changing thresholds.
            </p>
          ) : (
            <>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <ThresholdField id="system-health-disk-warn" label="Disk warn %" value={draft?.diskWarn} onChange={(v) => setDraft(d => ({ ...d, diskWarn: v }))} />
                <ThresholdField id="system-health-disk-critical" label="Disk critical %" value={draft?.diskCritical} onChange={(v) => setDraft(d => ({ ...d, diskCritical: v }))} />
              </div>
              {!draftValid && (
                <p role="alert" className="mt-2 text-xs text-port-error">Warn thresholds must be lower than critical thresholds.</p>
              )}
              <div className="mt-3 flex gap-2">
                <button
                  onClick={handleSaveThresholds}
                  disabled={!draftDirty || !draftValid || saving}
                  className="port-btn port-btn-primary"
                >
                  {saving ? 'Saving…' : 'Save thresholds'}
                </button>
                <button
                  onClick={handleResetThresholds}
                  className="px-3 py-2 text-sm bg-port-border/50 hover:bg-port-border rounded-lg text-gray-300 transition-colors"
                >
                  Reset to defaults
                </button>
              </div>
            </>
          )}
        </section>

        <FeaturePrioritiesSection />
    </div>
  );
}

function HealthAlertsStrip({
  warnings,
  expanded,
  onToggle,
  onRetry,
  retrying,
  dismissingType,
  onDismiss,
  onFreeUpSpace,
}) {
  const count = warnings.length;
  const summaryLabels = warnings.map(shortWarningLabel).join(' · ');

  return (
    <section
      aria-label="Active health warnings"
      className="rounded-xl border border-port-warning/40 bg-port-card px-4 py-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="flex min-w-0 flex-1 items-center gap-2.5" role="status">
          <AlertTriangle size={16} className="shrink-0 text-port-warning" aria-hidden="true" />
          <span className="shrink-0 text-sm font-semibold text-port-warning">
            {count} active {count === 1 ? 'warning' : 'warnings'}
          </span>
          <span className="hidden text-port-border sm:inline" aria-hidden="true">|</span>
          <span className="min-w-0 truncate text-xs text-port-text-muted" title={summaryLabels}>
            {summaryLabels}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            onClick={onRetry}
            disabled={retrying}
            className="inline-flex min-h-[32px] pointer-coarse:min-h-11 items-center gap-1.5 rounded-lg border border-port-warning/40 bg-port-warning/10 px-2.5 py-1 text-xs font-medium text-port-warning transition-colors hover:border-port-warning/70 hover:bg-port-warning/20 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <RefreshCw size={12} className={retrying ? 'animate-spin' : ''} aria-hidden="true" />
            {retrying ? 'Retrying…' : 'Retry'}
          </button>
          <button
            type="button"
            onClick={onToggle}
            aria-expanded={expanded}
            aria-controls={expanded ? 'system-health-alert-details' : undefined}
            className="inline-flex min-h-[32px] pointer-coarse:min-h-11 items-center gap-1 rounded-lg border border-port-border px-2.5 py-1 text-xs font-medium text-port-text-muted transition-colors hover:border-port-accent/50 hover:text-port-text"
          >
            <span>{expanded ? 'Hide details' : 'Show details'}</span>
            <ChevronDown
              size={14}
              className={`transition-transform duration-150 ${expanded ? 'rotate-180' : ''}`}
              aria-hidden="true"
            />
          </button>
        </div>
      </div>

      {expanded && (
        <ul
          id="system-health-alert-details"
          className="mt-2.5 divide-y divide-port-border/60 border-t border-port-border/60 pt-2"
        >
          {warnings.map((w, i) => {
            const remedy = w.action ?? REMEDIATION[w.type];
            const diskWarning = w.type === 'disk' || w.type === 'data-disk';
            return (
              <li
                key={`${w.type || 'warning'}-${w.source || i}`}
                className="flex items-start justify-between gap-3 py-2 first:pt-1 last:pb-0.5 text-sm"
              >
                <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                  <div className="text-port-text">{w.message}</div>
                  {(remedy || diskWarning) && (
                    <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-2 text-xs">
                      {diskWarning && (
                        <button
                          type="button"
                          onClick={onFreeUpSpace}
                          className="port-btn port-btn-secondary min-h-[32px] pointer-coarse:min-h-11 text-xs"
                        >
                          Free up space
                        </button>
                      )}
                      {remedy && (
                        <Link to={remedy.to} className="inline-block font-medium text-port-warning underline underline-offset-2 hover:no-underline">
                          {remedy.label} →
                        </Link>
                      )}
                    </div>
                  )}
                </div>
                <div className="shrink-0">
                  {w.dismissible === false ? (
                    <button
                      type="button"
                      onClick={onRetry}
                      disabled={retrying}
                      className="port-btn port-btn-secondary min-h-[32px] pointer-coarse:min-h-11 text-xs"
                      aria-label={`Retry check for: ${w.message}`}
                    >
                      {retrying ? 'Retrying…' : 'Retry'}
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => onDismiss(w)}
                      disabled={dismissingType === w.type}
                      className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 inline-flex min-h-[28px] min-w-[28px] items-center justify-center rounded text-port-warning/70 transition-colors hover:bg-port-warning/20 hover:text-port-warning disabled:cursor-not-allowed disabled:opacity-50"
                      title="Dismiss as resolved"
                      aria-label={`Dismiss warning: ${w.message}`}
                    >
                      <X size={14} aria-hidden="true" />
                    </button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function ResourceCard({ icon: Icon, label, pct, warn, critical, sub, action = null }) {
  const gaugeTone = warn == null ? 'accent' : healthMeterTone(pct, warn, critical);
  return (
    <div className="bg-port-card border border-port-border rounded-xl p-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 text-xs uppercase tracking-wide text-gray-500 mb-2">
            <Icon size={14} />
            {label}
          </div>
          <div className={`text-3xl font-bold ${warn == null ? 'text-port-accent' : pctTone(pct, warn, critical)}`}>{Math.round(pct)}%</div>
          <div className="text-xs text-gray-500 mt-1">{sub}</div>
        </div>
        <GreebleGauge
          value={pct}
          warn={warn}
          critical={critical}
          tone={gaugeTone}
          width={68}
          height={68}
          className="rounded-lg"
          title={`${label}: ${Math.round(pct)}%`}
          decorative
        />
      </div>
      <ProgressBar
        percent={pct}
        label={label}
        role="meter"
        valueText={`${Math.round(pct)}%`}
        tone={gaugeTone}
        track="border"
        className="mt-3"
      />
      <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[11px] text-gray-600">
        <span>{warn == null ? 'Usage telemetry — does not affect health' : `warn ${warn}% · critical ${critical}%`}</span>
        {action}
      </div>
    </div>
  );
}

function FreeUpSpaceButton({ onClick, label }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={`Free up space on the ${label}`}
      className="port-btn port-btn-secondary min-h-[32px] pointer-coarse:min-h-11 text-xs"
    >
      Free up space
    </button>
  );
}

function ThresholdField({ id, label, value, onChange }) {
  return (
    <label htmlFor={id} className="flex flex-col gap-1 text-xs text-gray-400">
      <span>{label}</span>
      <input
        id={id}
        type="number"
        min={50}
        max={99}
        value={value ?? ''}
        onChange={(e) => onChange(Number(e.target.value))}
        className="bg-port-bg border border-port-border rounded px-2 py-1 text-sm text-white focus:outline-none focus:border-port-accent"
      />
    </label>
  );
}
