import ProgressBar from '../../../ui/ProgressBar.jsx';
import { memo } from 'react';
import { Clock, AlertTriangle, SlidersHorizontal, GitMerge, PauseCircle, PlayCircle } from '../../../icons';
import { timeAgo } from '../../../../lib/formatters';
import useTaskModelPins from '../../../../hooks/useTaskModelPins';
import { coverageTone, describeNextRun, failureParkScope, pipelineStages, IMPROVEMENT_DISABLED_TITLE, SAVING_TITLE, MODEL_CHOICE_TITLE, MODEL_CHOICE_SCHEDULE_HINT, OWN_MODEL_NOTES } from './scheduleConstants';
import { choosesOwnModel } from '../../../../../../server/lib/taskTargetScope.js';
import TaskHeader from './TaskHeader';
import RunTaskButton from './RunTaskButton';
import TaskModelQuickControls from './TaskModelQuickControls';
import ToggleSwitch from '../../../ToggleSwitch';
import { isCronExpression } from '../../../../lib/cronHelpers';
import Banner from '../../../ui/Banner';
import BranchReconcileOutcome from './BranchReconcileOutcome';
import useLiveNextRun from '../../../../hooks/useLiveNextRun.js';

// One scheduled task rendered as a status-rich card. Browsing plus the common
// "retarget the model and run it" loop happen here; the rest of the
// configuration lives in the slide-over drawer (opened via Configure).
// appContext embeds the same card on a selected app's Automation tab: the
// caller owns app-scoped saves/runs and supplies override controls as children.
// Keep global coverage/history and global pin writes out of that context.
export default memo(function AppTaskCard({ taskType, config, recordLabel = config.displayName?.trim() || taskType, apps, appsStatus, onTrigger, onUnpark, onConfigure, onUpdate, providers, providersLoaded = true, activeProviderId, improvementDisabled, orderStep, appContext, children }) {
  // Owned here, not in the controls, so Run can gate on the same `saving` flag —
  // it reads the server-side config, so a run fired mid-write uses the old pins.
  const pins = useTaskModelPins({ taskType, config, providers, activeProviderId, onUpdate });
  const enabledCount = config.enabledAppCount ?? 0;
  const totalCount = config.totalAppCount ?? 0;
  const hasApps = totalCount > 0;
  const reconcile = taskType === 'branch-reconcile';
  const coverage = coverageTone(enabledCount, totalCount);
  const coveragePct = hasApps ? Math.round((enabledCount / totalCount) * 100) : 0;
  const displayConfig = appContext ? {
    ...config,
    enabled: appContext.enabled,
    failureParks: [],
    taskMetadata: { ...config.taskMetadata, ...appContext.taskMetadata },
    ...(appContext.interval ? {
      type: isCronExpression(appContext.interval) ? 'cron' : appContext.interval,
      cronExpression: isCronExpression(appContext.interval) ? appContext.interval : undefined,
      perpetual: false,
      quietStartMinutes: null,
    } : {}),
  } : config;
  const retryParks = appContext ? [] : config.failureParks || [];
  const runDisabledReason = appContext?.saving ? SAVING_TITLE
    : improvementDisabled ? IMPROVEMENT_DISABLED_TITLE : pins.saving ? SAVING_TITLE
      : pins.choiceMissing ? MODEL_CHOICE_TITLE : '';
  const userInvokable = config.invocation?.userInvokable !== false;
  const invocationDescription = config.invocation?.description || 'Runs as part of another automation and is not directly invokable.';
  // A pipeline task resolves provider/model per stage — a single card-level pin
  // would be ignored, so point at the drawer instead of offering one.
  const stageCount = pipelineStages(config).length;

  const handleBodyClick = (e) => {
    if (e.target.closest('button, a, input, select, textarea, [role="button"]')) return;
    if (!window.getSelection()?.isCollapsed) return;
    onConfigure(taskType);
  };

  return (
    <div role="group" aria-label={recordLabel} className="flex flex-col min-w-0 border border-port-border rounded-lg bg-port-card hover:border-port-border/60 transition-colors">
      {/* Block content (paragraphs, meter, list) cannot live inside a <button>, so the body
          is a div. Pointer clicks anywhere on it open the drawer as a convenience; the task
          title inside TaskHeader is the real keyboard-focusable trigger. Clicks on nested
          controls and text selection are ignored. */}
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: pointer convenience only; the title button is the keyboard-operable equivalent */}
      <div
        onClick={handleBodyClick}
        className="flex-1 flex flex-col items-stretch gap-3 text-left p-4 rounded-t-lg cursor-pointer hover:bg-port-card/60 transition-colors"
      >
        <TaskHeader taskType={taskType} config={displayConfig} orderStep={orderStep} onTitleClick={() => onConfigure(taskType)} titleExpanded={appContext ? appContext.expanded : undefined} />

        <TaskNextRun config={config} appCadence={appContext?.cadence} appScoped={!!appContext} />
        {!appContext && pins.choiceMissing && config.type === 'cron' && (
          <p className="text-xs text-port-warning">{MODEL_CHOICE_SCHEDULE_HINT}</p>
        )}

        {/* App coverage — kept prominent with a mini bar */}
        {!appContext && !reconcile && hasApps && (
          <div className="space-y-1">
            <div className="flex items-center justify-between text-xs">
              <span className="text-port-text-muted">App coverage</span>
              <span className={coverage.text}>{enabledCount}/{totalCount} apps</span>
            </div>
            <ProgressBar
              percent={coveragePct}
              label="App coverage"
              role="meter"
              valueText={`${enabledCount} of ${totalCount} apps`}
              tone={coverage.tone}
              track="borderMuted"
            />
          </div>
        )}

        {/* Last run + dependencies */}
        {!appContext && <div className="text-xs text-port-text-muted space-y-0.5">
          <div>
            {config.globalLastRun
              ? `Last run ${timeAgo(config.globalLastRun)} · ${config.globalRunCount || 0}×`
              : 'Never run'}
          </div>
          {config.quietStart?.lastRunAt && <div>Last started by itself {timeAgo(config.quietStart.lastRunAt)}</div>}
          {/* "waits for" is the ENFORCED gate; the advisory order renders as
              "Run first:" chips in TaskHeader above. Spelling out the
              difference here keeps the two lines from reading as one. */}
          {config.runAfter?.length > 0 && (
            <div className="truncate" title={`Waits while these are queued, running or due: ${config.runAfter.join(', ')}`}>waits for: {config.runAfter.join(', ')}</div>
          )}
          {/* The code-quality lane's triage output (#12085): the ranked audits
              its last run said would find the most. */}
          {config.recommendedAudits?.items?.length > 0 && (
            <div className="pt-1" title={`From the last run${config.recommendedAudits.at ? ` ${timeAgo(config.recommendedAudits.at)}` : ''}`}>
              <div className="text-port-text-muted">Recommended next audits</div>
              <ol className="list-decimal list-inside text-port-text space-y-0.5">
                {config.recommendedAudits.items.map((item) => (
                  <li key={item} className="truncate" title={item}>{item}</li>
                ))}
              </ol>
            </div>
          )}
        </div>}
      </div>

      {reconcile && (
        <div className="mx-4 mb-3 space-y-2 text-xs">
          <p className="text-port-text-muted">Reconcile finishes local work, merges ready PRs and cleans up worktrees. Running it confirms all agents are idle, including external ones.</p>
          {!appContext && <BranchReconcileOutcome outcomes={config.reconcileOutcomes} apps={apps}
            onTrigger={userInvokable ? onTrigger : null} disabledReason={runDisabledReason} appsStatus={appsStatus} />}
        </div>
      )}

      {config.enabled === false && (
        <Banner
          tone="warning"
          icon={PauseCircle}
          title="Global pause active"
          role="status"
          className="mx-4 mb-3"
        >
          Scheduled runs are paused for this task.
        </Banner>
      )}

      {appContext && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 px-4 pb-3">
          <span className="text-xs text-port-text-muted">{appContext.manualOnly ? 'Allow automatic runs for this app' : 'Runs on schedule for this app'}</span>
          {appContext.manualOnly && <span className="text-xs text-port-text-muted">This task has no schedule. Choose Scheduled below to give it one.</span>}
          <ToggleSwitch
            enabled={appContext.enabled}
            onChange={appContext.onToggle}
            disabled={appContext.saving}
            size="sm"
            ariaLabel={`Enable ${taskType} for this app`}
          />
          <span className="text-xs text-port-text-muted">Run Now runs it once, whatever this is set to.</span>
        </div>
      )}
      {children && <fieldset disabled={appContext?.saving} className="min-w-0 px-4 pb-3 space-y-3">{children}</fieldset>}

      {/* Quick model pins — the drawer's Global defaults, inline */}
      {!appContext && userInvokable && onUpdate && (stageCount > 0 ? (
        <div className="flex items-center gap-1.5 px-4 py-2.5 text-xs text-port-text-muted border-t border-port-border">
          <GitMerge size={12} className="shrink-0" />
          Provider/model is set per stage ({stageCount})
        </div>
      ) : choosesOwnModel(taskType) ? (
        <p className="px-4 py-2.5 text-xs text-port-text-muted border-t border-port-border">{OWN_MODEL_NOTES[taskType]}</p>
      ) : (
        <TaskModelQuickControls pins={pins} providers={providers} loading={!providersLoaded} deferred />
      ))}

      {/* Footer actions */}
      <div className="flex flex-wrap items-center gap-2 px-4 py-2.5 border-t border-port-border">
        {userInvokable ? (
          <>
            <RunTaskButton
              taskType={taskType}
              apps={apps}
              appsStatus={appsStatus}
              appBound={!!appContext}
              onTrigger={onTrigger}
              installWide={!appContext && config.installWide}
              programmatic={config.programmatic}
              disabledReason={runDisabledReason}
            />
            {retryParks.map(park => (
              <RunTaskButton
                key={park.appId ?? ''}
                taskType={taskType}
                retryPark={park}
                onTrigger={onTrigger}
                disabledReason={runDisabledReason || (park.appId && appsStatus === 'ready'
                  && !apps?.some(app => app.id === park.appId && !app.archived) ? 'This app is no longer active' : '')}
              />
            ))}
            {onUnpark && retryParks.map(park => (
              <button
                key={`unpark-${park.appId ?? ''}`}
                type="button"
                onClick={() => onUnpark(taskType, park.appId)}
                title="Clear the failure park so the task resumes on its schedule, without running it now"
                className="flex items-center gap-1.5 px-3 py-1.5 pointer-coarse:min-h-11 text-sm rounded border border-port-border text-port-text hover:text-port-text hover:bg-port-border/50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-port-accent transition-colors"
              >
                <PlayCircle size={13} />
                Unpark ({failureParkScope(park)})
              </button>
            ))}
            {appContext && (
              <button
                type="button"
                onClick={() => onConfigure(taskType)}
                aria-expanded={appContext.expanded}
                aria-label={`${appContext.expanded ? 'Hide' : 'Show'} provider and model options for ${taskType}`}
                className="ml-auto flex items-center gap-1.5 px-3 py-1.5 pointer-coarse:min-h-11 text-sm rounded text-port-text hover:text-port-text hover:bg-port-border/50 transition-colors"
              >
                <SlidersHorizontal size={13} />
                Configure
              </button>
            )}
          </>
        ) : (
          <span className="text-xs text-port-warning/80" title={invocationDescription}>
            {config.invocation?.label || 'Automation-only'} — runs from its parent automation
          </span>
        )}
      </div>
    </div>
  );
});


function TaskNextRun({ config, appCadence, appScoped }) {
  const scheduled = describeNextRun(appScoped ? null : config);
  useLiveNextRun(scheduled.deadline);
  const nextRun = appScoped ? { text: appCadence, tone: 'text-port-text-muted' } : scheduled;
  return (
    <div className="flex items-center gap-1.5 text-xs min-w-0">
      <Clock size={12} className="text-port-text-muted shrink-0" />
      <span className={`${nextRun.tone} flex items-center gap-1 min-w-0`} title={nextRun.title}>
        {nextRun.warn && <AlertTriangle size={12} className="shrink-0" />}
        <span className={!appScoped && config.failureParks?.length ? 'break-words' : 'truncate'}>{nextRun.text}</span>
      </span>
    </div>
  );
}
