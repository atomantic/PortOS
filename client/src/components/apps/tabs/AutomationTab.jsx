import { useState, useEffect, useCallback } from 'react';
import { useSearchParams } from '../../../lib/router/index.js';
import { RefreshCw, Play, PauseCircle, AlertTriangle, Search, Check } from '../../icons';
import toast from '../../ui/Toast';
import { StackedCardsSkeleton } from '../../ui/TabSkeleton';
import ListLoadError from '../../ui/ListLoadError';
import InlineConfirmRow from '../../ui/InlineConfirmRow';
import Banner from '../../ui/Banner';
import useListResource from '../../../hooks/useListResource.js';
import { describeAppCadence, FILE_ISSUES_DESCRIPTION, setMetadataOverride } from '../../cos/tabs/schedule/scheduleConstants.js';
import { useSocketResource } from '../../../hooks/useSocketResource';
import CronInput from '../../CronInput';
import ToggleSwitch from '../../ToggleSwitch';
import AppProviderPin from '../../cos/AppProviderPin';
import { getAppTaskTypes, updateAppTaskTypeOverride, toggleAllAppTaskTypes } from '../../../services/apiApps.js';
import { getCosSchedule, getCosStatus, resumeCos, startCos, triggerCosOnDemandTask } from '../../../services/apiAgents.js';
import { getProviders } from '../../../services/apiProviders.js';
import { AGENT_OPTIONS, hasProviderPin, providerPinDivergesFromSchedule, agentOptionButtonClass } from '../../cos/constants';
import { requiresInstallWideTarget } from '../../../../../server/lib/taskTargetScope.js';
import { appTaskOptions, readOnlyManagedNote, toggleAppFileIssues, toggleAppTaskOption } from '../../cos/appTaskOptions';
import { isCronExpression, describeCron } from '../../../lib/cronHelpers';
import { PROVIDER_TYPES } from '../../../lib/providers/providerTypes';
import { providerDisplayName } from '../../../lib/providers/providerAssignments';
import AppTaskCard from '../../cos/tabs/schedule/AppTaskCard';
import CustomTasksSection from './CustomTasksSection';

const RUNNABLE_PROVIDER_TYPES = Object.values(PROVIDER_TYPES);

const COS_STATUS_EVENTS = ['cos:status', 'cos:status:paused', 'cos:status:resumed'];

const INTERVAL_OPTIONS = [
  { value: null, label: 'Inherit Global' },
  { value: 'on-demand', label: 'On Demand' },
  { value: 'cron', label: 'Scheduled' }
];

// Order the catalogue with this app's switched-on tasks first, then alphabetical.
const orderTaskTypes = (taskTypes, overrides) => [...taskTypes].sort((a, b) => {
  const onA = overrides[a]?.enabled === true;
  const onB = overrides[b]?.enabled === true;
  return onA === onB ? a.localeCompare(b) : onA ? -1 : 1;
});

function CosActionButton({ onClick, busy, label, busyLabel }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={busy}
      className="px-3 py-1.5 pointer-coarse:min-h-11 bg-port-warning/20 text-port-warning hover:bg-port-warning/30 rounded-lg text-xs font-medium flex items-center gap-1 disabled:opacity-50"
    >
      <Play size={14} />
      {busy ? busyLabel : label}
    </button>
  );
}

export default function AutomationTab({ app }) {
  const { id: appId, name: appName } = app;
  const [searchParams, setSearchParams] = useSearchParams();
  const showParam = searchParams.get('show');
  const query = searchParams.get('q') || '';
  const updateParam = (key, value, defaultValue = '') => {
    const params = new URLSearchParams(searchParams);
    if (!value || value === defaultValue) params.delete(key);
    else params.set(key, value);
    setSearchParams(params, { replace: true });
  };
  const [providers, setProviders] = useState([]);
  const [providersError, setProvidersError] = useState(null);
  const [providerCatalog, setProviderCatalog] = useState([]);
  const [activeProviderId, setActiveProviderId] = useState('');
  const { data: cosStatus, error: cosStatusError, refetch: fetchCosStatus, updateData: updateCosStatus } = useSocketResource(
    ({ signal }) => getCosStatus({ signal, silent: true }),
    { namespace: 'cos', events: COS_STATUS_EVENTS },
  );
  const cosStopped = cosStatus?.running === false;
  const [starting, setStarting] = useState(false);
  const [resuming, setResuming] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [pendingBulkEnabled, setPendingBulkEnabled] = useState(null);
  const [cronEditing, setCronEditing] = useState({});
  // Only one Configure panel open at a time — a per-task disclosure holding the
  // per-app provider/model override.
  const [expandedTaskType, setExpandedTaskType] = useState(null);

  // The overrides and the schedule are separate resources: a failed overrides
  // read must never render as every switch off, and a failed schedule read must
  // not render as an empty catalogue. Each is a one-element list so the shared
  // useListResource state machine (loading/ready/error + retry) applies.
  const fetchOverrides = useCallback(
    () => getAppTaskTypes(appId, { silent: true }).then(d => [d?.taskTypeOverrides || {}]),
    [appId],
  );
  const fetchSchedule = useCallback(() => getCosSchedule({ silent: true }).then(d => [d || {}]), []);
  const overridesResource = useListResource(fetchOverrides);
  const scheduleResource = useListResource(fetchSchedule);
  const overrides = overridesResource.items[0] || {};
  const schedule = scheduleResource.items[0] || null;
  const setOverrides = (update) => overridesResource.setItems(prev => [update(prev[0] || {})]);
  const overridesReady = overridesResource.state === 'ready';
  const scheduleReady = scheduleResource.state === 'ready';

  const fetchProviders = useCallback(async () => {
    const providersData = await getProviders({ silent: true }).catch((error) => ({ error }));
    // A failed provider read keeps the last good catalogue and shows a retry row.
    setProvidersError(providersData?.error || null);
    if (providersData?.error) { setLoading(false); return; }
    // Every ENABLED provider of a runnable type (cli/tui/api) — handler-backed
    // tasks dispatch on provider.type, so any of them is a valid override.
    setProviderCatalog(providersData?.providers || []);
    setActiveProviderId(providersData?.activeProvider || '');
    setProviders((providersData?.providers || []).filter(
      p => RUNNABLE_PROVIDER_TYPES.includes(p.type) && p.enabled !== false
    ));
    setLoading(false);
  }, [appId]);

  useEffect(() => {
    fetchProviders();
  }, [fetchProviders]);

  const handleResume = async () => {
    setResuming(true);
    const result = await resumeCos({ silent: true }).catch(err => {
      toast.error(err.message);
      return null;
    });
    setResuming(false);
    if (result?.success) {
      updateCosStatus(status => ({ ...status, paused: false }));
      toast.success('Scheduled automation resumed');
    }
  };

  const handleStart = async () => {
    setStarting(true);
    const result = await startCos({ silent: true }).catch(err => {
      toast.error(err.message);
      return null;
    });
    setStarting(false);
    if (result?.success) {
      updateCosStatus(status => ({ ...status, running: true }));
      toast.success('Chief of Staff started');
    }
  };

  const saveOverride = async (taskType, patch) => {
    setSaving(true);
    const result = await updateAppTaskTypeOverride(appId, taskType, patch, { silent: true }).catch(err => {
      toast.error(err.message);
      return null;
    });
    setSaving(false);
    if (!result) return false;
    setOverrides(prev => ({ ...prev, [taskType]: { ...prev[taskType], ...patch } }));
    return true;
  };

  const handleToggle = async (taskType, isEnabled) => {
    const newEnabled = !isEnabled;
    await saveOverride(taskType, { enabled: newEnabled });
  };

  const handleIntervalChange = async (taskType, interval) => {
    if (interval === 'cron') {
      // Open cron editor — don't save until user enters expression
      const existing = overrides[taskType]?.interval;
      setCronEditing(prev => ({ ...prev, [taskType]: isCronExpression(existing) ? existing : '0 7 * * *' }));
      return;
    }
    setCronEditing(prev => { const n = { ...prev }; delete n[taskType]; return n; });
    const value = interval === 'null' ? null : interval;
    await saveOverride(taskType, { interval: value });
  };

  const handleCronSave = async (taskType, expr) => {
    const saved = await saveOverride(taskType, { interval: expr });
    if (saved) setCronEditing(prev => { const n = { ...prev }; delete n[taskType]; return n; });
  };

  const handleMetaToggle = async (taskType, field) => {
    const globalConfig = schedule.tasks[taskType];
    const own = overrides[taskType]?.taskMetadata;
    await saveOverride(taskType, {
      taskMetadata: field === 'fileIssues'
        ? toggleAppFileIssues(globalConfig, own)
        : toggleAppTaskOption(globalConfig, own, app, field),
    });
  };

  // One mutation for the whole pin — AppProviderPin hands back an already
  // normalized { providerId, model }, so the clear rule lives in the control
  // rather than being re-derived here (#4783).
  const handlePinChange = async (taskType, patch) => {
    await saveOverride(taskType, patch);
  };

  const handleTrigger = async (taskType) => {
    const toastId = toast.loading(`Sending ${taskType} request for ${appName}…`);
    const result = await triggerCosOnDemandTask(taskType, appId, { silent: true }).catch(err => {
      toast.error(err.message);
      return null;
    }).finally(() => toast.dismiss(toastId));
    if (result?.success) {
      const queued = `Queued ${taskType} request for ${appName}`;
      if (cosStopped) toast.error(`${queued} — but Chief of Staff is stopped, so it will not run until you start it`);
      else toast.success(`${queued} — checks and available capacity determine when an agent appears`);
    }
    return result?.success ? result : null;
  };

  const refreshAll = () => {
    overridesResource.retry();
    scheduleResource.retry();
    fetchCosStatus();
    fetchProviders();
  };

  if (loading) {
    return <StackedCardsSkeleton label="Loading automation settings" cards={3} />;
  }

  // The scheduler refuses an app for the types left out here.
  const taskTypes = Object.keys(schedule?.tasks ?? {}).filter(type => !requiresInstallWideTarget(type)).sort();
  const enabledCount = taskTypes.filter(t => overrides[t]?.enabled === true).length;
  // A configured app opens on its live automation; an unconfigured one on the full catalogue.
  const defaultShow = enabledCount > 0 ? 'on' : 'all';
  const show = showParam === 'on' || showParam === 'all' ? showParam : defaultShow;
  const needle = query.trim().toLowerCase();
  const visibleTaskTypes = orderTaskTypes(taskTypes, overrides).filter(t => {
    if (show === 'on' && overrides[t]?.enabled !== true) return false;
    if (!needle) return true;
    return `${t} ${schedule.tasks[t]?.description || ''}`.toLowerCase().includes(needle);
  });
  const clearFilters = () => {
    const params = new URLSearchParams(searchParams);
    params.delete('q');
    params.set('show', 'all');
    if (defaultShow === 'all') params.delete('show');
    setSearchParams(params, { replace: true });
  };
  const allEnabled = taskTypes.length > 0 && taskTypes.every(t => (overrides[t] || {}).enabled === true);

  const handleToggleAll = async () => {
    setSaving(true);
    const newEnabled = pendingBulkEnabled;
    const result = await toggleAllAppTaskTypes(appId, newEnabled, { silent: true }).catch(err => {
      toast.error(err.message);
      return null;
    });
    setSaving(false);
    if (!result) return;
    setPendingBulkEnabled(null);
    setOverrides(prev => {
      const updated = { ...prev };
      for (const t of taskTypes) {
        updated[t] = { ...updated[t], enabled: newEnabled };
      }
      return updated;
    });
    toast.success(`${newEnabled ? 'Enabled' : 'Disabled'} all ${taskTypes.length} scheduled task${taskTypes.length === 1 ? '' : 's'} for ${appName}`);
  };

  return (
    <div className="space-y-4">
      <div className="border-b border-port-border pb-4">
        <CustomTasksSection
          appId={appId}
          appName={appName}
          providerCatalog={providerCatalog}
          activeProviderId={activeProviderId}
        />
      </div>
      {cosStatusError && (
        <ListLoadError what="the Chief of Staff status" error={cosStatusError} onRetry={fetchCosStatus} />
      )}
      {cosStopped ? (
        <Banner tone="warning" size="md" icon={AlertTriangle} title="Chief of Staff is stopped"
          actions={<CosActionButton onClick={handleStart} busy={starting} label="Start" busyLabel="Starting…" />}>
          <p className="text-xs text-gray-400">No task will run until it is started.</p>
        </Banner>
      ) : cosStatus?.paused && (
        <Banner tone="warning" size="md" icon={PauseCircle} title="Scheduled automation is globally paused"
          actions={<CosActionButton onClick={handleResume} busy={resuming} label="Resume" busyLabel="Resuming…" />}>
          <p className="text-xs text-gray-400">
            Scheduled and autonomous tasks won&apos;t run until resumed. Any task can still be run once with <span className="text-gray-300">Run Now</span>.
          </p>
        </Banner>
      )}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 min-w-0 sm:flex-nowrap">
          <div className="min-w-0">
            <h2 className="text-lg font-semibold text-white">Scheduled Task Options</h2>
            <p className="text-sm text-gray-500 max-w-3xl">
              Each toggle turns that scheduled task on or off for this app. The controls beside it are optional —
              leave one on <em>Inherit</em> and it follows the global schedule defaults.
            </p>
          </div>
          {overridesReady && scheduleReady && (
            <div role="group" aria-label="All tasks" className="flex items-center gap-2 shrink-0 text-xs text-gray-300">
              <span>All tasks</span>
              <ToggleSwitch
                enabled={allEnabled}
                onChange={() => setPendingBulkEnabled(!allEnabled)}
                size="sm"
                activeColor="bg-port-success"
                disabled={saving || taskTypes.length === 0}
                ariaLabel="Enable every scheduled task for this app"
              />
            </div>
          )}
        </div>
        <button
          onClick={refreshAll}
          disabled={saving}
          className="px-3 py-1.5 bg-port-border hover:bg-port-border/80 text-white rounded-lg text-xs flex items-center gap-1"
        >
          <RefreshCw size={14} /> Refresh
        </button>
      </div>

      {pendingBulkEnabled !== null && (
        <InlineConfirmRow
          tone="warning"
          question={`${pendingBulkEnabled ? 'Enable' : 'Disable'} all ${taskTypes.length} scheduled task${taskTypes.length === 1 ? '' : 's'} for ${appName}?`}
          confirmText={pendingBulkEnabled ? 'Enable all' : 'Disable all'}
          confirmDisabled={saving}
          onConfirm={handleToggleAll}
          onCancel={() => setPendingBulkEnabled(null)}
        />
      )}

      {providersError && (
        <ListLoadError what="the provider list" error={providersError} onRetry={fetchProviders} />
      )}
      {overridesResource.state === 'error' && (
        <ListLoadError what="this app's automation settings" error={overridesResource.error} onRetry={overridesResource.retry} />
      )}
      {scheduleResource.state === 'error' && (
        <ListLoadError what="the task schedule" error={scheduleResource.error} onRetry={scheduleResource.retry} />
      )}
      {(overridesResource.state === 'loading' || scheduleResource.state === 'loading') && (
        <StackedCardsSkeleton label="Loading automation settings" cards={2} />
      )}

      {!overridesReady || !scheduleReady ? null : taskTypes.length === 0 ? (
        <div className="bg-port-card border border-port-border rounded-lg p-6 text-center text-gray-500">
          No task types configured in the schedule
        </div>
      ) : (
        <>
        <div className="flex flex-wrap items-center gap-3">
          <div role="group" aria-label="Task visibility" className="inline-flex rounded-lg border border-port-border overflow-hidden">
            {[['on', `On for this app (${enabledCount})`], ['all', `All (${taskTypes.length})`]].map(([value, label]) => (
              <button
                key={value}
                type="button"
                aria-pressed={show === value}
                onClick={() => updateParam('show', value, defaultShow)}
                className={`px-3 py-1.5 text-xs font-medium ${show === value ? 'bg-port-accent/20 text-port-accent' : 'text-gray-400 hover:text-white'}`}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="relative flex-1 min-w-[12rem] max-w-md">
            <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-500" aria-hidden="true" />
            <input
              type="search"
              aria-label="Search tasks"
              value={query}
              onChange={e => updateParam('q', e.target.value)}
              placeholder="Search task id or description…"
              className="w-full pl-8 pr-3 py-1.5 bg-port-bg border border-port-border rounded-lg text-xs text-white focus:border-port-accent focus:outline-hidden"
            />
          </div>
        </div>
        {visibleTaskTypes.length === 0 && (
          <div className="bg-port-card border border-port-border rounded-lg p-6 text-center text-gray-500 space-y-2">
            <p>
              No tasks match {show === 'on' ? '“On for this app”' : 'all tasks'}{needle ? ` and “${query.trim()}”` : ''}.
            </p>
            <button type="button" onClick={clearFilters} className="px-3 py-1.5 bg-port-border hover:bg-port-border/80 text-white rounded-lg text-xs">
              Show all tasks
            </button>
          </div>
        )}
        <div className="grid grid-cols-1 lg:grid-cols-2 2xl:grid-cols-3 gap-4 items-start">
          {visibleTaskTypes.map(taskType => {
            const override = overrides[taskType] || {};
            const globalConfig = schedule.tasks[taskType] || {};
            const options = appTaskOptions(globalConfig, override.taskMetadata, app);
            const managedNote = readOnlyManagedNote(globalConfig, options);
            const managedNoteId = `managed-note-${taskType}`;
            const isEnabled = override.enabled === true;
            const overrideInterval = override.interval || null;
            const cadence = describeAppCadence(globalConfig, overrideInterval);
            const isExpanded = expandedTaskType === taskType;
            // The per-app pin outranks the task's Schedule pin at spawn for EVERY
            // task type (#4783), so it always counts toward "effective".
            const hasProviderOverride = hasProviderPin(override);
            const taskProviderName = globalConfig.providerId
              ? providerDisplayName(providers, globalConfig.providerId)
              : 'default (active provider)';
            const effectiveProviderName = override.providerId
              ? providerDisplayName(providers, override.providerId)
              : taskProviderName;
            // Surfaced collapsed (not just inside Configure): an app-level pin
            // silently wins over the Schedule pin at spawn (#4783), so a task
            // schedule showing one provider while this app's override names a
            // DIFFERENT one is exactly the "why did it run somewhere else"
            // confusion a user hits with only the Schedule page open.
            const providerDivergesFromSchedule = providerPinDivergesFromSchedule(override, globalConfig);

            return (
              <AppTaskCard
                key={`${appId}:${taskType}`}
                taskType={taskType}
                config={globalConfig}
                providers={providers}
                activeProviderId={activeProviderId}
                onConfigure={() => setExpandedTaskType(prev => prev === taskType ? null : taskType)}
                onTrigger={handleTrigger}
                appContext={{
                  enabled: isEnabled,
                  onToggle: () => handleToggle(taskType, isEnabled),
                  saving,
                  expanded: isExpanded,
                  interval: overrideInterval,
                  cadence: cadence.text,
                  manualOnly: cadence.manualOnly,
                  taskMetadata: override.taskMetadata,
                }}
              >
                {providerDivergesFromSchedule && (
                  <span className="inline-flex items-center gap-1 text-port-warning" title={`Runs on ${effectiveProviderName} — the schedule default is ${taskProviderName}`}>
                    <AlertTriangle size={11} />
                    <span className="text-[10px] uppercase tracking-wide">Provider override</span>
                  </span>
                )}
                {/* Row 2: interval + cron + agent options */}
                <div className="flex flex-wrap items-center gap-2">
                  <select
                    aria-label="Override interval"
                    value={cronEditing[taskType] !== undefined || isCronExpression(overrideInterval) ? 'cron' : (overrideInterval ?? 'null')}
                    onChange={e => handleIntervalChange(taskType, e.target.value)}
                    className="px-2 py-1 pointer-coarse:min-h-11 bg-port-bg border border-port-border rounded text-xs text-white focus:border-port-accent focus:outline-hidden"
                  >
                    {INTERVAL_OPTIONS.map(opt => (
                      <option key={String(opt.value)} value={String(opt.value)}>{opt.label}</option>
                    ))}
                  </select>
                  {cronEditing[taskType] !== undefined ? (
                    <CronInput
                      value={cronEditing[taskType]}
                      onSave={expr => handleCronSave(taskType, expr)}
                      onCancel={() => setCronEditing(prev => { const n = { ...prev }; delete n[taskType]; return n; })}
                    />
                  ) : isCronExpression(overrideInterval) ? (
                    <button
                      onClick={() => setCronEditing(prev => ({ ...prev, [taskType]: overrideInterval }))}
                      className="px-2 py-1 pointer-coarse:min-h-11 text-xs text-gray-400 font-mono bg-port-bg border border-port-border rounded hover:border-port-accent cursor-pointer"
                      title={describeCron(overrideInterval)}
                    >
                      {overrideInterval}
                    </button>
                  ) : null}
                  <div className="flex flex-wrap items-center gap-1 pointer-coarse:gap-2">
                    {globalConfig.fileIssuesCapable && <label className="text-xs" htmlFor={`audit-depth-${taskType}`}>Depth
                      <select id={`audit-depth-${taskType}`} title="Deep spends more time investigating and fixing worthwhile issues in one run" disabled={saving} className="ml-1 pointer-coarse:min-h-11 bg-port-bg border border-port-border rounded"
                        value={override.taskMetadata?.auditDepth ?? globalConfig.taskMetadata?.auditDepth ?? 'quick'}
                        onChange={event => saveOverride(taskType, { taskMetadata: { ...override.taskMetadata, auditDepth: event.target.value } })}>
                        <option value="quick">Quick</option><option value="deep">Deep</option>
                      </select>
                    </label>}
                    {(globalConfig.fileIssuesCapable || options.fileIssues.managed) && (
                      <button
                        onClick={() => handleMetaToggle(taskType, 'fileIssues')}
                        disabled={options.fileIssues.managed}
                        aria-pressed={options.fileIssues.on}
                        aria-label={`File issues only: ${options.fileIssues.state}`}
                        aria-describedby={options.fileIssues.managed && managedNote ? managedNoteId : undefined}
                        className={`inline-flex items-center gap-1 text-xs px-1.5 py-0.5 pointer-coarse:min-h-11 pointer-coarse:px-3 rounded transition-colors border ${agentOptionButtonClass(options.fileIssues.on, options.fileIssues.own)} ${options.fileIssues.managed ? 'opacity-50 cursor-not-allowed' : ''}`}
                        title={`File issues only: ${options.fileIssues.state}`}
                      >
                        {options.fileIssues.on && <Check size={12} aria-hidden="true" />}
                        Issues only
                      </button>
                    )}
                    {AGENT_OPTIONS.map(({ field, label }) => {
                      const { on, own, managed, state } = options[field];
                      return (
                        <button
                          key={field}
                          onClick={() => handleMetaToggle(taskType, field)}
                          disabled={managed}
                          aria-pressed={on}
                          aria-label={`${label}: ${state}`}
                          aria-describedby={managed && managedNote ? managedNoteId : undefined}
                          className={`inline-flex items-center gap-1 text-xs px-1.5 py-0.5 pointer-coarse:min-h-11 pointer-coarse:px-3 rounded transition-colors border ${agentOptionButtonClass(on, own)} ${managed ? 'opacity-50 cursor-not-allowed' : ''}`}
                          title={`${label}: ${state}`}
                        >
                          {on && <Check size={12} aria-hidden="true" />}
                          {label}
                        </button>
                      );
                    })}
                  </div>
                  {managedNote && <p id={managedNoteId} className="w-full text-xs text-gray-500">{managedNote}</p>}
                </div>
                {/* Expanded config: per-app provider/model override */}
                {isExpanded && (
                  <div className="border-t border-port-border pt-3 space-y-3">
                    <dl className="space-y-2 text-xs" aria-label={`What the agent options do for ${taskType}`}>
                      {(globalConfig.fileIssuesCapable || options.fileIssues.managed) && (
                        <div>
                          <dt className="text-port-text">Issues only</dt>
                          <dd className="text-port-text-muted">{FILE_ISSUES_DESCRIPTION}</dd>
                        </div>
                      )}
                      {AGENT_OPTIONS.map(({ field, label, description }) => (
                        <div key={field}>
                          <dt className="text-port-text">{label}</dt>
                          <dd className="text-port-text-muted">{description}</dd>
                        </div>
                      ))}
                    </dl>
                    <AppProviderPin
                      providers={providers}
                      providerId={override.providerId}
                      model={override.model}
                      onChange={patch => handlePinChange(taskType, patch)}
                      label="Provider override"
                      inheritLabel={`Inherit (${taskProviderName})`}
                      layout="stacked"
                    />
                    {['claim-issue', 'claim-work'].includes(taskType) && (
                      <AppClaimExcludeLabels
                        taskType={taskType}
                        override={override}
                        globalList={globalConfig.taskMetadata?.issueExcludeLabels || []}
                        saving={saving}
                        onSave={(value) => saveOverride(taskType, {
                          taskMetadata: setMetadataOverride(override.taskMetadata, 'issueExcludeLabels', value),
                        })}
                      />
                    )}
                    <p className="text-xs text-gray-500">
                      Effective provider: <span className="text-gray-300">{effectiveProviderName}</span>
                      {hasProviderOverride ? ' (app override, wins over the task default)' : globalConfig.providerId ? ' (task default)' : ''}
                    </p>
                  </div>
                )}
              </AppTaskCard>
            );
          })}
        </div>
        </>
      )}


    </div>
  );
}

// Per-app claim exclude list. `value` is '' to inherit the global default,
// [] for a custom list that skips only the locked `in-progress` marker, or a
// custom array. The draft is controlled so switching to inherit clears the box
// and a later blur cannot re-save the old custom list.
function AppClaimExcludeLabels({ taskType, override, globalList, saving, onSave }) {
  const own = override.taskMetadata?.issueExcludeLabels;
  const custom = Array.isArray(own);
  const stored = custom ? own.join(', ') : '';
  const [draft, setDraft] = useState(stored);
  useEffect(() => { setDraft(stored); }, [stored]);
  const commit = () => {
    const text = draft.trim();
    // An untouched blur must not change state: a persisted explicit-empty
    // override ([]) shows a blank box, same as inheriting.
    if (text === stored) return;
    if (text === '') {
      if (custom) onSave('');
      return;
    }
    const list = text.split(',').map(x => x.trim()).filter(Boolean);
    if (!custom || list.join(', ') !== stored) onSave(list);
  };
  return (
    <div className="space-y-1">
      <label htmlFor={`app-exclude-labels-${taskType}`} className="text-xs text-gray-400 block">
        Labels to skip when claiming
        <span className="ml-2 text-[10px] uppercase tracking-wide text-gray-500">{custom ? 'Custom' : 'Inherit from default'}</span>
      </label>
      <input
        id={`app-exclude-labels-${taskType}`}
        type="text"
        value={draft}
        placeholder={`Inherit from default (${globalList.join(', ') || 'none'})`}
        disabled={saving}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        className="w-full bg-port-bg border border-port-border rounded px-2 py-1.5 text-xs text-white"
      />
      <div className="flex items-center gap-3 text-[10px] text-gray-500">
        <span title="Always skipped: the claim marker that prevents double claims">in-progress (fixed)</span>
        <label className="flex items-center gap-1">
          <input
            type="checkbox"
            checked={custom && own.length === 0}
            onChange={(e) => onSave(e.target.checked ? [] : '')}
          />
          Custom: skip only in-progress
        </label>
        {custom && (
          <button type="button" className="underline" onClick={() => { setDraft(''); onSave(''); }}>Inherit from default</button>
        )}
      </div>
    </div>
  );
}
