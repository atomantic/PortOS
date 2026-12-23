import { useEffect, useRef, useState } from 'react';
import { Check, Plus, Save, X } from '../icons';
import { providerModelList } from '../../lib/providers/providerModels.js';
import ProviderModelSelector from '../ProviderModelSelector.jsx';
import { sortByLabel } from '../../lib/sortByLabel.js';
import { useSingleFlight } from '../../hooks/useSingleFlight';
import toast from '../ui/Toast';
import FormField from '../ui/FormField';
import JobPromptOverrideBanner from './JobPromptOverrideBanner';
import { ScheduleFields } from './JobScheduleFields';
import AgentJobProviderFields from './AgentJobProviderFields';
import { AGENT_OPTIONS, agentOptionButtonClass } from './constants';
import TaskDataInputs from './TaskDataInputs';
import { JobFormFieldsEditor, JobFormValueInputs } from './JobFormFields';
import { blankJobForm, jobToFormValues, jobFormPayload, validateJobForm } from './jobForm';
import { BRIEFING_CONFIG_OPTIONS, JOB_TYPE_OPTIONS, isAgentJobType } from './jobCardConfig';

function BriefingConfig({ config, onChange }) {
  return (
    <div className="space-y-2">
      <span className="text-xs text-gray-400">Briefing Enrichments</span>
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
        {BRIEFING_CONFIG_OPTIONS.map(opt => (
          <button
            key={opt.key}
            type="button"
            onClick={() => onChange(opt.key, !config[opt.key])}
            aria-pressed={Boolean(config[opt.key])}
            className={`flex items-center gap-2 px-3 py-2 rounded-lg border text-left text-sm transition-colors ${
              config[opt.key]
                ? 'border-port-accent/50 bg-port-accent/10 text-port-text'
                : 'border-port-border bg-port-bg text-gray-500 hover:text-gray-300'
            }`}
          >
            <span className={`w-3 h-3 rounded-sm border shrink-0 ${
              config[opt.key] ? 'bg-port-accent border-port-accent' : 'border-gray-600'
            }`} />
            <div>
              <div className="font-medium">{opt.label}</div>
              <div className="text-xs text-port-text-muted">{opt.desc}</div>
            </div>
          </button>
        ))}
      </div>
    </div>
  );
}

export function TaskMetadataFields({ data, onChange }) {
  const toggle = (field) => {
    const metadata = { ...data.taskMetadata, [field]: !data.taskMetadata?.[field] };
    if (field === 'openPR' && metadata.openPR) metadata.useWorktree = true;
    if (field === 'useWorktree' && !metadata.useWorktree) metadata.openPR = false;
    onChange({ taskMetadata: metadata });
  };
  const fields = AGENT_OPTIONS.filter(option => ['useWorktree', 'openPR', 'simplify'].includes(option.field));

  return (
    <div className="flex items-center gap-2 flex-wrap">
      <span className="text-xs text-gray-400">Options:</span>
      {fields.map(({ field, shortLabel, label }) => {
        const effective = !!data.taskMetadata?.[field];
        return (
          <button
            key={field}
            type="button"
            onClick={() => toggle(field)}
            aria-pressed={effective}
            aria-label={`${label}: ${effective ? 'on' : 'off'}`}
            title={`${label}: ${effective ? 'on' : 'off'}`}
            className={`text-xs px-1.5 py-0.5 rounded transition-colors border ${agentOptionButtonClass(effective, true)}`}
          >
            {effective && <Check size={12} aria-hidden="true" />}
            {shortLabel}
          </button>
        );
      })}
    </div>
  );
}

/**
 * The form for a scheduled job: `mode="edit"` edits `job`, `mode="create"` starts from blank defaults.
 * `initialValues` overlays a surface's defaults; `lockedFields` names form keys (e.g. `appId`, `type`) the
 * surface fixes, so their value is taken from `initialValues` and never from the form. `draft` reopens a create form with values it reported before. `onSubmit(payload)`
 * resolves truthy on success (`onDraftChange(values)` reports every edit so a surface can keep a draft, `onDirtyChange(dirty)` whether any is unsaved); the form owns validation, the duplicate-submit guard and the error toast.
 * `focusOnMount` moves focus to the name field when an in-place edit opens, since the control that opened it is disabled.
 */
export default function JobEditForm({
  mode = 'edit', job = null, initialValues, lockedFields = [], apps = [], providers, activeProviderId, timezone,
  showTaskMetadata = false, showCategory = false, appPickerDisabled = false, dataInputCatalog, draft,
  submitLabel, onSubmit, onCancel, onSaved, onDraftChange, onDirtyChange, focusOnMount = false
}) {
  const isCreate = mode === 'create';
  const [initial] = useState(() => (job
    ? { ...jobToFormValues(job, { showTaskMetadata }), ...initialValues }
    : blankJobForm(initialValues)));
  const [editData, setEditData] = useState(draft || initial);
  const [saving, setSaving] = useState(false);
  const nameInputRef = useRef(null);
  useEffect(() => { if (focusOnMount) nameInputRef.current?.focus(); }, []);
  // Lets a create surface keep the draft across closing and reopening the form.
  useEffect(() => { onDraftChange?.(editData); }, [editData]);
  const dirty = JSON.stringify(editData) !== JSON.stringify(initial);
  useEffect(() => { onDirtyChange?.(dirty); }, [dirty]);
  useEffect(() => () => onDirtyChange?.(false), []);
  const isAgent = isAgentJobType(editData.type);
  const isScript = job?.type === 'script';
  const usesProvider = isScript && job.usesProvider === true;
  const effectiveProviderId = editData.providerId || activeProviderId;
  const scriptProvider = usesProvider ? providers?.find(provider => provider.id === effectiveProviderId) : undefined;
  const typeLocked = lockedFields.includes('type');
  const appLocked = lockedFields.includes('appId');

  const handleSave = useSingleFlight(async () => {
    const error = validateJobForm(editData, { providers, activeProviderId });
    if (error) {
      toast.error(error);
      return;
    }
    const locked = Object.fromEntries(lockedFields.map(key => [key, initial[key]]));
    setSaving(true);
    const result = await onSubmit(jobFormPayload(editData, locked, { usesProvider }))
      .catch(err => { toast.error(err.message); return null; })
      .finally(() => setSaving(false));
    if (result) onSaved?.(result);
  });

  return (
    <fieldset disabled={saving} className="min-w-0 space-y-3">
      <FormField label={isCreate ? 'Job name *' : 'Job name'} labelClassName="block text-xs text-gray-400 mb-1">
        <input
          ref={nameInputRef}
          type="text"
          value={editData.name}
          onChange={e => setEditData(d => ({ ...d, name: e.target.value }))}
          className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-white text-sm"
        />
      </FormField>
      <FormField
        label="Card summary"
        hint="Shown beneath the task name on its card."
        labelClassName="block text-xs text-gray-400 mb-1"
      >
        <input
          type="text"
          placeholder="One-line summary (optional)"
          value={editData.description}
          onChange={e => setEditData(d => ({ ...d, description: e.target.value }))}
          className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-white text-sm"
        />
      </FormField>
      <div className="flex flex-wrap gap-3">
        {typeLocked ? (
          <span className="px-3 py-2 bg-port-bg border border-port-border rounded-lg text-gray-400 text-sm" data-testid="locked-job-type">{JOB_TYPE_OPTIONS.find(opt => opt.value === editData.type)?.label ?? editData.type}</span>
        ) : (
          <select
            aria-label="Job type"
            value={editData.type}
            onChange={e => setEditData(d => ({ ...d, type: e.target.value }))}
            className="px-3 py-2 bg-port-bg border border-port-border rounded-lg text-white text-sm"
            disabled={isScript}
          >
            {JOB_TYPE_OPTIONS.map(opt => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
            {isScript && <option value="script">Script Handler</option>}
          </select>
        )}
        {showCategory && (
          <FormField label="Category" className="min-w-0 flex-1 sm:flex-none" labelClassName="block text-xs text-gray-400 mb-1">
            <input
              type="text"
              value={editData.category}
              onChange={e => setEditData(d => ({ ...d, category: e.target.value }))}
              className="w-full sm:w-40 px-3 py-2 bg-port-bg border border-port-border rounded-lg text-white text-sm"
            />
          </FormField>
        )}
      </div>
      <ScheduleFields data={editData} timezone={timezone} onChange={(key, val) => setEditData(d => ({ ...d, [key]: val }))} />
      {isAgent && !appLocked && (
        <div className="flex items-center gap-2">
          <span className="text-xs text-gray-400">App scope:</span>
          <select
            aria-label="App scope"
            value={editData.appId || ''}
            onChange={e => setEditData(d => ({ ...d, appId: e.target.value }))}
            disabled={appPickerDisabled}
            className="px-3 py-2 bg-port-bg border border-port-border rounded-lg text-white text-sm"
          >
            <option value="">Global (PortOS)</option>
            {sortByLabel(apps).map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
        </div>
      )}
      {isAgent && (
        <AgentJobProviderFields
          data={editData}
          providers={providers}
          activeProviderId={activeProviderId}
          onChange={patch => setEditData(d => ({ ...d, ...patch }))}
        />
      )}
      {usesProvider && (
        <ProviderModelSelector
          providers={providers}
          selectedProviderId={editData.providerId}
          effectiveProviderId={effectiveProviderId}
          selectedModel={editData.model}
          availableModels={providerModelList(scriptProvider).filter(Boolean)}
          onProviderChange={providerId => setEditData(d => ({ ...d, providerId, model: '' }))}
          onModelChange={model => setEditData(d => ({
            ...d,
            model,
            providerId: d.providerId || (model && activeProviderId) || ''
          }))}
          emptyProviderOption="Default (active provider)"
          emptyModelOption="Default model"
          alwaysShowModel
          showExecutionOptions={false}
        />
      )}
      {isAgent && (
        <TaskDataInputs
          catalog={dataInputCatalog}
          value={editData.dataInputs}
          onChange={dataInputs => setEditData(d => ({ ...d, dataInputs }))}
        />
      )}
      {isAgent && !job?.portosOnly && (
        <JobFormFieldsEditor
          fields={editData.formFields}
          onChange={formFields => setEditData(d => ({ ...d, formFields }))}
        />
      )}
      {isAgent && (
        <JobFormValueInputs
          fields={editData.formFields}
          values={editData.formValues}
          onChange={formValues => setEditData(d => ({ ...d, formValues }))}
        />
      )}
      {showTaskMetadata && isAgent && <TaskMetadataFields data={editData} onChange={patch => setEditData(d => ({ ...d, ...patch }))} />}
      {editData.config && (
        <BriefingConfig
          config={editData.config}
          onChange={(key, val) => setEditData(d => ({ ...d, config: { ...d.config, [key]: val } }))}
        />
      )}
      {editData.type === 'shell' ? (
        <>
          <textarea
            aria-label="Shell command"
            value={editData.command}
            onChange={e => setEditData(d => ({ ...d, command: e.target.value }))}
            className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-white text-sm font-mono h-20"
            placeholder="Shell command"
          />
          <span className="text-xs text-gray-500">Output and exit code are logged on the job card.</span>
        </>
      ) : editData.type === 'script' ? (
        <div className="space-y-1">
          <span className="text-xs text-gray-400">Legacy script command (read-only)</span>
          <pre className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-gray-400 text-sm font-mono whitespace-pre-wrap break-all">{editData.command || 'No command'}</pre>
        </div>
      ) : (
        <>
          <JobPromptOverrideBanner job={job} />
          <textarea
            aria-label="Prompt template"
            value={editData.promptTemplate}
            onChange={e => setEditData(d => ({ ...d, promptTemplate: e.target.value }))}
            className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-white text-sm font-mono h-40"
            placeholder="Prompt template for the agent *"
          />
        </>
      )}
      <div className="flex justify-end gap-2">
        <button
          type="button"
          onClick={onCancel}
          className="flex items-center gap-1 px-3 py-1.5 text-sm text-gray-400 hover:text-white transition-colors disabled:opacity-50"
        >
          <X size={14} /> Cancel
        </button>
        <button
          type="button"
          onClick={handleSave}
          className="flex items-center gap-1 px-3 py-1.5 bg-port-accent/20 hover:bg-port-accent/30 text-port-accent rounded-lg text-sm transition-colors disabled:opacity-50"
        >
          {isCreate ? <Plus size={14} /> : <Save size={14} />} {submitLabel || (isCreate ? 'Create' : 'Save')}
        </button>
      </div>
    </fieldset>
  );
}
