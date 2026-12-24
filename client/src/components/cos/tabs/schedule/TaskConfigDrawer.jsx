import { useState } from 'react';
import { choosesOwnModel, requiresInstallWideTarget } from '../../../../../../server/lib/taskTargetScope.js';
import Drawer from '../../../Drawer';
import InlineConfirmRow from '../../../ui/InlineConfirmRow';
import UnsavedChangesConfirm from '../../../ui/UnsavedChangesConfirm';
import useUnsavedChangesGuard from '../../../../hooks/useUnsavedChangesGuard.js';
import GuidedSteps from '../../../setup/GuidedSteps.jsx';
import { formatDateTime } from '../../../../lib/formatters.js';
import useDrawerTab from '../../../../hooks/useDrawerTab';
import TaskHeader from './TaskHeader';
import useLiveNextRun from '../../../../hooks/useLiveNextRun.js';
import { OWN_MODEL_NOTES, describeNextRun, getTaskStatusGroup, pipelineStages } from './scheduleConstants';
import PipelineStageConfig from './PipelineStageConfig';
import GlobalConfigControls from './GlobalConfigControls';
import PerAppOverrideList from './PerAppOverrideList';
import MusicVideoAutopilotSettings from './MusicVideoAutopilotSettings';
import { BookOpen, Film, GitBranch, Globe, Layers } from '../../../icons';

// Slide-over panel holding the full configuration for a single task.
// Receives the live config object so it re-renders against the freshest
// schedule after each onUpdate refetch.
//
// The (formerly page-length) config is split into deep-linkable tabs so no
// single section runs off the bottom of the drawer:
//   - Setup guide       — read-only overview and shortcuts into the editors
//   - Stage config      — per-stage provider/model (only when the task has a
//                         pipeline; count = number of stages)
//   - Video settings    — the music-video-autopilot task's run settings
//                         (only for that task type)
//   - Global defaults   — schedule/provider/prompt controls (always present)
//   - Per-app options   — turns the task on/off per app, plus that app's
//                         optional per-app settings (only when there are
//                         active apps; count = number of active apps)
// The active tab lives in the `taskTab` URL param so it survives reload and is
// shareable. TaskHeader (identity + badges) stays at the top of every tab.
export default function TaskConfigDrawer({
  open,
  taskType,
  config,
  onClose,
  onUpdate,
  onTrigger,
  providers,
  providersLoaded,
  activeProviderId,
  apps,
  appsStatus,
  onUpdateOverride,
  onBulkToggleOverride,
  allTaskTypes,
  orderStep,
  improvementDisabled,
  dataInputCatalog,
}) {
  const [updating, setUpdating] = useState(false);
  // Mirrors the mounted editor's unsaved drafts (reset on its unmount).
  // pendingAction holds the close/tab switch awaiting confirmation.
  const [dirty, setDirty] = useState(false);
  const [pendingAction, setPendingAction] = useState(null);

  const stages = pipelineStages(config);
  const hasStages = stages.length > 0;
  const activeApps = apps?.filter(app => !app.archived) || [];
  const hasOverrides = activeApps.length > 0 && !requiresInstallWideTarget(taskType);

  // Tabs are dynamic: a task without a pipeline hides Stage config, and a task that
  // never runs for an app, or an install with no active apps, hides Per-app options.
  const hasVideoSettings = taskType === 'music-video-autopilot';
  const tabs = [
    { id: 'guide', label: 'Setup guide', icon: BookOpen },
    hasVideoSettings && { id: 'video', label: 'Video settings', icon: Film },
    hasStages && { id: 'stages', label: 'Stage config', count: stages.length, icon: GitBranch },
    { id: 'global', label: 'Global defaults', icon: Globe },
    hasOverrides && { id: 'overrides', label: 'Per-app options', count: activeApps.length, icon: Layers },
  ].filter(Boolean);
  const tabIds = tabs.map(t => t.id);
  const defaultTab = 'guide';
  const [activeTab, setActiveTab] = useDrawerTab('taskTab', defaultTab, tabIds);

  // Closing and tab switches only change search params, which this ignores; they
  // go through `guard` below.
  const routeGuard = useUnsavedChangesGuard(open && !!config && dirty);
  // Focusing a confirm button would blur a focused field, and blur-buffered
  // fields save on blur: keep focus put so Discard really discards.
  const takeFocus = !document.activeElement?.matches('input, textarea');

  // A save in flight blocks every exit; unsaved drafts ask before being dropped.
  const guard = (action) => {
    if (updating) return;
    if (dirty) setPendingAction(action);
    else runAction(action);
  };
  const runAction = (action) => {
    setPendingAction(null);
    if (action.type === 'close') onClose();
    else setActiveTab(action.tab);
  };
  const confirmDiscard = () => {
    // Leaving the Global tab unmounts the editor (resetting dirty); a close
    // keeps this component mounted, so clear the flag explicitly.
    setDirty(false);
    runAction(pendingAction);
  };

  return (
    <Drawer
      open={open && !!config}
      onClose={() => guard({ type: 'close' })}
      title={config?.displayName || taskType || 'Task'}
      size="md"
      tabs={tabs}
      activeTab={activeTab}
      onTabChange={(tab) => guard({ type: 'tab', tab })}
      // Esc and backdrop clicks must not discard a change mid-save or unsaved
      // drafts; they fall through to the confirmation via a plain close request.
      closeOnEsc={!updating}
      closeOnBackdrop={!updating}
      beforeBody={(
        <div className="shrink-0" onMouseDown={(e) => e.preventDefault()}>
          {pendingAction && !routeGuard.blocked && (
            <InlineConfirmRow
              variant="separator"
              question="Discard unsaved task changes?"
              confirmText="Discard"
              cancelText="Keep editing"
              onConfirm={confirmDiscard}
              onCancel={() => setPendingAction(null)}
              autoFocus={takeFocus}
            />
          )}
          <UnsavedChangesConfirm
            guard={routeGuard}
            when={!updating}
            autoFocus={takeFocus}
            question="Discard unsaved task changes and leave?"
            onDiscard={() => { setPendingAction(null); setDirty(false); routeGuard.proceed(); }}
          />
        </div>
      )}
    >
      {config && (
        <div className="space-y-6">
          <TaskHeader taskType={taskType} config={config} orderStep={orderStep} />

          {activeTab === 'guide' && <ScheduleSetupGuide {...{ taskType, config, hasOverrides, hasStages, hasVideoSettings, improvementDisabled }}
            onOpen={(tab) => guard({ type: 'tab', tab })} />}

          {activeTab === 'stages' && hasStages && (
            <PipelineStageConfig
              taskType={taskType}
              config={config}
              providers={providers}
              providersLoaded={providersLoaded}
              onUpdate={onUpdate}
              updating={updating}
              setUpdating={setUpdating}
            />
          )}

          {activeTab === 'video' && hasVideoSettings && (
            <MusicVideoAutopilotSettings
              key={taskType}
              taskType={taskType}
              config={config}
              onUpdate={onUpdate}
              updating={updating}
              setUpdating={setUpdating}
              onDirtyChange={setDirty}
            />
          )}

          {activeTab === 'global' && (
            <GlobalConfigControls
              key={taskType}
              taskType={taskType}
              config={config}
              onUpdate={onUpdate}
              onDirtyChange={setDirty}
              onTrigger={onTrigger}
              category="appImprovement"
              providers={providers}
              providersLoaded={providersLoaded}
              activeProviderId={activeProviderId}
              apps={apps}
              appsStatus={appsStatus}
              setUpdating={setUpdating}
              allTaskTypes={allTaskTypes}
              improvementDisabled={improvementDisabled}
              dataInputCatalog={dataInputCatalog}
            />
          )}

          {activeTab === 'overrides' && hasOverrides && (
            <PerAppOverrideList
              taskType={taskType}
              config={config}
              apps={apps}
              providers={providers}
              providersLoaded={providersLoaded}
              onUpdateOverride={onUpdateOverride}
              onBulkToggleOverride={onBulkToggleOverride}
            />
          )}
        </div>
      )}
    </Drawer>
  );
}

// Configuration preview only. The scheduler owns timings, policy and execution.
function ScheduleSetupGuide({ taskType, config, hasOverrides, hasStages, hasVideoSettings, improvementDisabled, onOpen }) {
  const next = describeNextRun(improvementDisabled ? null : config);
  useLiveNextRun(next.deadline);
  const nextAt = getTaskStatusGroup(config) === 'active' && !config.perpetual ? config.status?.nextRunAt : null;
  const instanceOnly = requiresInstallWideTarget(taskType);
  const scope = instanceOnly ? 'This PortOS instance. This task doesn’t take a managed app target.'
    : config.installWide ? 'This task runs across the instance.'
    : Number.isInteger(config.enabledAppCount) && Number.isInteger(config.totalAppCount)
      ? `${config.enabledAppCount} of ${config.totalAppCount} apps enabled`
      : 'App scope not verified';
  const runState = improvementDisabled ? 'App improvement is off for this instance.' : next.text;
  const overridesNote = instanceOnly ? '' : ' Check per-app overrides for exceptions.';
  const model = hasStages ? 'Provider and model are set per stage.'
    : choosesOwnModel(taskType) ? OWN_MODEL_NOTES[taskType]
    : config.model ? `Global model: ${config.model}.${overridesNote}`
    : `No global model pin. Check inherited settings.${overridesNote}`;
  const steps = [
    { id: 'scope', title: 'Choose where it runs', detail: scope, status: 'todo', statusLabel: 'Scope', tab: hasOverrides ? 'overrides' : 'global' },
    { id: 'settings', title: 'Review how it runs', detail: model, status: 'todo', statusLabel: 'Configuration', tab: hasStages ? 'stages' : hasVideoSettings ? 'video' : 'global' },
    { id: 'activate', title: 'Review cadence and activation', detail: nextAt && !improvementDisabled ? `${runState} · Global next eligible time: ${formatDateTime(nextAt)} (local)` : runState, status: 'todo', statusLabel: 'Schedule', tab: 'global' },
  ];
  return <div className="space-y-3">
    <p className="text-sm text-port-text-muted">This is a preview of saved settings. It doesn’t enable, schedule, or run the task.</p>
    <GuidedSteps label="Configure this automation" steps={steps}
      renderAction={step => <button type="button" onClick={() => onOpen(step.tab)}
        className="min-h-11 shrink-0 rounded-lg border border-port-border px-3 text-sm text-port-text">
        {step.id === 'scope' ? 'Review scope' : step.id === 'settings' ? 'Review settings' : 'Open schedule controls'}
      </button>} />
  </div>;
}
