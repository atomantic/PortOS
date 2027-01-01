import { useState, useEffect } from 'react';
import useTaskPrompt from '../../../../hooks/useTaskPrompt';
import useFieldDraft, { refuseFailed } from '../../../../hooks/useFieldDraft';
import { useSaveQueue } from '../../../../hooks/useSaveQueue';
import { AGENT_OPTIONS, BRANCHES_PER_AGENT_TASK_TYPES, DEPFREE_MODE_TASK_TYPES, LOG_TRIAGE_CAPS, LOG_TRIAGE_TASK_TYPES, RELEASE_OPTIONS, RELEASE_OPTIONS_TASK_TYPES, ISSUE_AUTHOR_FILTER_TASK_TYPES, SWARM_TASK_TYPES } from '../../constants';
import { ACTIVE_AUDIT_DOMAIN_IDS, QUALITY_HEALTHY_THRESHOLD } from '../../../../../../server/lib/auditDomains.js';
import { AUDIT_DEFINITIONS } from '../../../../../../server/lib/auditCatalog.js';
import { choosesOwnModel } from '../../../../../../server/lib/taskTargetScope.js';
import { PORTOS_APP_ID } from '../../../../../../server/lib/appIdentity.js';
import { enabledProcessProviderFilter } from '../../../../lib/providers/providerTypes';
import { FormField } from '../../../ui/FormField';
import { formatDateTime } from '../../../../lib/formatters';
import useTaskModelPins from '../../../../hooks/useTaskModelPins';
import PromptEditor from './PromptEditor';
import TaskDependencyPicker from './TaskDependencyPicker';
import TaskModelQuickControls from './TaskModelQuickControls';
import RunTaskButton from './RunTaskButton';
import TaskDataInputs from '../../TaskDataInputs';
import PerpetualStatusSummary from './PerpetualStatusSummary';
import TaskCadenceFields from './TaskCadenceFields';
import TaskEnabledToggle from './TaskEnabledToggle';
import TaskPerpetualFields from './TaskPerpetualFields';
import useTaskScheduleEdit from './useTaskScheduleEdit';
import IssueFilterSection from './IssueFilterSection';
import ReviewerPolicySection from './ReviewerPolicySection';
import SwarmAndAgentOptionsSection from './SwarmAndAgentOptionsSection';
import TaskOverrides from './TaskOverrides';
import TaskSettingSelect from './TaskSettingSelect';
import BibleTaskSettings from './BibleTaskSettings';
import BenchmarkTaskSettings from './BenchmarkTaskSettings';
import { pipelineStages, IMPROVEMENT_DISABLED_TITLE, SAVING_TITLE, MODEL_CHOICE_TITLE, MODEL_CHOICE_SCHEDULE_HINT, OWN_MODEL_NOTES, managedAgentOptionsFor } from './scheduleConstants';

export default function GlobalConfigControls({ taskType, config: savedConfig, onUpdate, onTrigger, category: _category, providers, providersLoaded = true, activeProviderId, apps, appsStatus, setUpdating, allTaskTypes, improvementDisabled, dataInputCatalog, onDirtyChange }) {
  // One queue for the whole form: the tap that leaves a text field also reaches the next control, and
  // `taskMetadata`, which the server replaces whole, starts from the save before it. A refused or
  // rejected `onUpdate` has already shown its error.
  const { value: config, save, saving } = useSaveQueue(savedConfig, async (patch, current) => {
    const saved = await onUpdate(taskType, patch).then((ok) => ok !== false, () => false);
    return saved ? { ...current, ...patch } : null;
  });
  const runUpdate = (patch) => save(() => patch);
  const editMetadata = (edit) => save((current) => ({ taskMetadata: edit(current.taskMetadata || {}) }));
  const writeMetadataField = (field, value) => editMetadata((metadata) => ({ ...metadata, [field]: value }));

  const [editingPrompt, setEditingPrompt] = useState(false);
  const [savingPrompt, setSavingPrompt] = useState(false);
  const [ownSettingsDirty, setOwnSettingsDirty] = useState(false);
  // The list payload omits prompt bodies; they load when the drawer opens.
  // `null` = not loaded yet (distinct from a loaded, empty prompt).
  const { detail: promptDetail, error: promptError, setPrompt: setLoadedPrompt } = useTaskPrompt(taskType, config.hasCustomPrompt);
  const loadedPrompt = promptDetail?.prompt || '';
  const [promptValue, setPromptValue] = useState('');
  const labelsDraft = useFieldDraft((config.labels || []).join(', '), (next) =>
    refuseFailed(runUpdate({ labels: next.split(',').map(label => label.trim()).filter(Boolean) })));
  const descriptionDraft = useFieldDraft(config.description || '', (next) => refuseFailed(runUpdate({ description: next.trim() || null })));
  const qualityBatch = taskType === 'quality-audit-batch';
  const taskProviders = qualityBatch ? (providers || []).filter(enabledProcessProviderFilter) : providers;
  const pins = useTaskModelPins({ taskType, config, providers: taskProviders, activeProviderId, onUpdate: (_type, patch) => runUpdate(patch) });

  // Run waits for every save (client/src/AGENTS.md: gate on in-flight saves), and the drawer does not close during one.
  const busy = saving || pins.saving;
  useEffect(() => {
    if (!busy) return undefined;
    setUpdating(true);
    return () => setUpdating(false);
  }, [busy, setUpdating]);

  useEffect(() => {
    if (!editingPrompt) setPromptValue(loadedPrompt);
  }, [loadedPrompt, editingPrompt]);

  const activeApps = apps?.filter(app => !app.archived) || [];

  // The cron editors hold a draft that a failed save keeps, so they follow the stored schedule: a waiting
  // value that goes back after the failure would wipe the draft.
  const scheduleConfig = { ...config, type: savedConfig.type, cronExpression: savedConfig.cronExpression, recheckCron: savedConfig.recheckCron };
  const edit = useTaskScheduleEdit({ taskType, config: scheduleConfig, runUpdate });

  const handleSavePrompt = async () => {
    const prompt = promptValue.trim() === '' ? null : promptValue;
    setSavingPrompt(true);
    const ok = await runUpdate({ prompt });
    setSavingPrompt(false);
    if (ok) {
      setLoadedPrompt(prompt);
      setEditingPrompt(false);
    }
  };

  const status = config.status || {};
  const userInvokable = config.invocation?.userInvokable !== false;
  const invocationDescription = config.invocation?.description || 'Runs as part of another automation and is not directly invokable.';

  const hasUnsavedPrompt = editingPrompt && promptValue !== loadedPrompt;
  const dirty = Boolean(hasUnsavedPrompt || edit.hasUnsavedSchedule || labelsDraft.isDirty || descriptionDraft.isDirty || ownSettingsDirty);
  // Report unsaved drafts to the drawer; clear on unmount so the flag can't stick.
  useEffect(() => {
    onDirtyChange?.(dirty);
    return () => onDirtyChange?.(false);
  }, [dirty, onDirtyChange]);
  const runDisabledReason = improvementDisabled ? IMPROVEMENT_DISABLED_TITLE
    : busy ? SAVING_TITLE
    : edit.hasUnsavedSchedule || hasUnsavedPrompt ? 'Save or discard task changes before running.'
    : pins.choiceMissing ? MODEL_CHOICE_TITLE : '';

  const activeFields = new Set(config.globalOverrideFields || []);
  const countOverrides = (...fields) => fields.filter((field) => activeFields.has(field)).length;
  const countMetadata = (...fields) => countOverrides(...fields.map((field) => `taskMetadata.${field}`));
  const dispatchFields = [
    ...(SWARM_TASK_TYPES.has(taskType) ? ['swarmCount', 'swarmSinglePr'] : []),
    ...(BRANCHES_PER_AGENT_TASK_TYPES.has(taskType) ? ['branchesPerAgent'] : []),
    ...(LOG_TRIAGE_TASK_TYPES.has(taskType) ? LOG_TRIAGE_CAPS.map(({ field }) => field) : []),
    ...(DEPFREE_MODE_TASK_TYPES.has(taskType) ? ['depfreeMode'] : []),
    ...(RELEASE_OPTIONS_TASK_TYPES.has(taskType) ? RELEASE_OPTIONS.map(({ field }) => field) : []),
  ];
  const agentFields = AGENT_OPTIONS.filter(({ field }) => !managedAgentOptionsFor(config).includes(field)).map(({ field }) => field);

  return (
    <div className="space-y-4">
      <TaskEnabledToggle edit={edit} />

      {edit.rechecksOnDemand && <PerpetualStatusSummary config={config} status={status} />}

      <TaskCadenceFields config={scheduleConfig} edit={edit} />
      {pins.choiceMissing && savedConfig.type === 'cron' && (
        <p className="text-xs text-port-warning">{MODEL_CHOICE_SCHEDULE_HINT}</p>
      )}

      {choosesOwnModel(taskType) ? <p className="text-xs text-port-text-muted">{OWN_MODEL_NOTES[taskType]}</p>
        : pipelineStages(config).length === 0 && <TaskModelQuickControls pins={pins} providers={taskProviders} loading={!providersLoaded} />}

      {qualityBatch && <QualityBatchSettings
        settings={config.taskMetadata?.qualityAuditBatch} apps={activeApps}
        onChange={(field, value) => editMetadata((metadata) => ({
          ...metadata, qualityAuditBatch: { ...QUALITY_BATCH_DEFAULTS, ...metadata.qualityAuditBatch, [field]: value },
        }))} />}
      {BIBLE_TASK_TYPES.has(taskType) && <BibleTaskSettings taskType={taskType} metadata={config.taskMetadata}
        onChange={writeMetadataField} onDirtyChange={setOwnSettingsDirty} />}
      {taskType === 'code-animation-benchmark' && <BenchmarkTaskSettings
        settings={config.taskMetadata?.codeAnimationBenchmark} providerId={config.providerId}
        onChange={(edit) => editMetadata((metadata) => ({ ...metadata, codeAnimationBenchmark: edit(metadata.codeAnimationBenchmark || {}) }))} />}
      <div className="flex gap-2">
        {userInvokable ? (
          <RunTaskButton
            taskType={taskType}
            apps={apps}
            appsStatus={appsStatus}
            onTrigger={onTrigger}
            installWide={config.installWide}
            programmatic={config.programmatic}
            disabledReason={runDisabledReason}
          />
        ) : (
          <div className="text-xs text-port-warning/80" title={invocationDescription}>
            {config.invocation?.label || 'Automation-only'} — runs from its parent automation
          </div>
        )}
      </div>

      {/* PortOS runs a programmatic task itself, on its clock time or on Run Now: no drain and no agent. A drain saved before stays visible, to be turned off. */}
      {(!config.programmatic || config.perpetual) && <TaskOverrides label="Schedule & execution options"
        activeCount={countOverrides('perpetual', 'autoStart', 'recheckCron')}>
        <TaskPerpetualFields config={scheduleConfig} edit={edit} />
      </TaskOverrides>}

      {ISSUE_AUTHOR_FILTER_TASK_TYPES.has(taskType) && (
        <IssueFilterSection taskType={taskType} config={config}
          activeCount={countMetadata('issueAuthorFilter', 'issueExcludeLabels', 'issueMinAgeMinutes')} onMetadataChange={writeMetadataField} onDirtyChange={setOwnSettingsDirty} />
      )}

      {!config.programmatic && <SwarmAndAgentOptionsSection taskType={taskType} config={config}
        activeCount={countMetadata(...dispatchFields, ...agentFields, 'stallNudge', 'parallelClaimBatches', ...(config.fileIssuesCapable ? ['fileIssues'] : []))}
        onMetadataChange={writeMetadataField} editMetadata={editMetadata} />}

      <ReviewerPolicySection taskType={taskType} config={config} editMetadata={editMetadata} />


      <TaskOverrides label="Prompt & dependencies"
        activeCount={countOverrides('labels', 'description', 'dataInputs', 'suggestedAfter', 'runAfter') + Number(Boolean(config.promptCustomized))}>
        <FormField label="Custom labels" labelClassName="text-sm text-gray-400 block mb-2">
          <input id={`schedule-labels-${taskType}`} value={labelsDraft.value}
            onChange={labelsDraft.onChange} onBlur={labelsDraft.onBlur}
            placeholder="maintenance, frontend" className="w-full bg-port-card border border-port-border rounded px-3 py-2 text-white text-sm" />
          <p className="text-xs text-gray-500 mt-1">Comma-separated; up to 20 labels, 40 characters each. Shipped labels remain available. Saves on blur.</p>
        </FormField>

        <FormField label="Summary / byline" labelClassName="text-sm text-gray-400 block mb-2">
          <input
            id={`schedule-description-${taskType}`}
            type="text"
            maxLength={240}
            value={descriptionDraft.value}
            onChange={descriptionDraft.onChange}
            onBlur={descriptionDraft.onBlur}
            placeholder={config.description || 'Explain what this scheduled task does'}
            className="w-full bg-port-card border border-port-border rounded px-3 py-2 text-white text-sm"
          />
          <p className="text-xs text-gray-500 mt-1">Shown on scheduled-task cards and upcoming-task lists. It does not change the prompt.</p>
        </FormField>

        <PromptEditor
          config={config}
          stagePrompts={promptDetail?.stagePrompts ?? null}
          promptLoaded={promptDetail !== null}
          promptError={promptError}
          promptValue={promptValue}
          setPromptValue={setPromptValue}
          editingPrompt={editingPrompt}
          setEditingPrompt={setEditingPrompt}
          handleSavePrompt={handleSavePrompt}
          updating={savingPrompt}
          activeApps={activeApps}
        />

        {!config.programmatic && <TaskDataInputs
          catalog={dataInputCatalog}
          value={config.dataInputs || []}
          onChange={(dataInputs) => runUpdate({ dataInputs })}
        />}

        {allTaskTypes?.length > 1 && (
          <>
            {/* Advisory first: it answers "which of these do I run first?", which
                is the question most users open this panel with. The enforced gate
                below it is the rarer, heavier choice. */}
            <TaskDependencyPicker
              label="Suggested order (advisory)"
              hint="Tasks worth running before this one. Advisory only — nothing is blocked, and this task still runs whether or not they have. Use Run After below for a hard gate."
              taskType={taskType}
              options={allTaskTypes}
              value={config.suggestedAfter || []}
              // Sent as-is: an emptied list saves `[]`, which the server reads
              // back as a deliberate clear rather than re-inheriting the
              // shipped order (see normalizeSuggestedAfter).
              onChange={(next) => runUpdate({ suggestedAfter: next })}
            />
            <TaskDependencyPicker
              label="Run After (enforced dependencies)"
              hint="This task waits while a selected task is queued, running or due. A run that a selected task missed or could not start does not hold this one."
              taskType={taskType}
              options={allTaskTypes}
              value={config.runAfter || []}
              onChange={(next) => runUpdate({ runAfter: next.length > 0 ? next : null })}
            />
          </>
        )}

      </TaskOverrides>

      {status.completedAt && (
        <div className="text-xs text-gray-500">
          Completed: {formatDateTime(status.completedAt)}
        </div>
      )}
    </div>
  );
}

const BIBLE_TASK_TYPES = new Set(['universe-bible-describe', 'universe-bible-images']);
const QUALITY_BATCH_DEFAULTS = { appId: PORTOS_APP_ID, selection: 'all', mode: 'file-issues', auditDepth: 'deep', prCompletion: 'inherit' };

function QualityBatchSettings({ settings, apps, onChange }) {
  const values = { ...QUALITY_BATCH_DEFAULTS, ...settings };
  const select = (label, field, options, missingText) => (
    <TaskSettingSelect id={`quality-batch-${field}`} label={label} value={values[field]} options={options}
      missingText={missingText} onChange={(value) => onChange(field, value)} />
  );
  const targets = apps.filter(app => app.repoPath).map(app => [app.id, app.name]);
  return <section aria-label="Quality batch settings" className="space-y-3">
    {select('Repository', 'appId', [['all', 'All active repositories'], ...targets], 'Saved repository (unavailable)')}
    {select('Checks', 'selection', [
      ['all', 'All applicable categories'],
      ['missing', 'Missing or outdated evidence'],
      ['below-composite', `Below composite and target (< ${QUALITY_HEALTHY_THRESHOLD})`],
      ...ACTIVE_AUDIT_DOMAIN_IDS.map(id => [id, AUDIT_DEFINITIONS[id].label]),
    ])}
    {select('Mode', 'mode', [['file-issues', 'File issues'], ['fix', 'Audit and fix']])}
    {select('Audit depth', 'auditDepth', [['quick', 'Quick — broad scan, focused review'], ['deep', 'Deep — extended investigation']])}
    {values.mode === 'fix' && select('Pull requests', 'prCompletion', [
      ['inherit', 'Follow saved policy — may merge automatically'], ['draft', 'Drafts for review — never merge'],
    ])}
    <p className="text-xs text-gray-400">Checks are selected from current quality evidence at each run and execute sequentially for each repository. View progress on its Quality tab. A repository with an active batch is skipped.</p>
  </section>;
}
