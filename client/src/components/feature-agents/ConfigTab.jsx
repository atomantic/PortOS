import { useState, useEffect, useCallback, useMemo } from 'react';
import { Save } from '../icons';
import { AUTONOMY_OPTIONS, PRIORITY_OPTIONS } from './constants';
import toast from '../ui/Toast';
import { FormField } from '../ui/FormField';
import FormAlert from '../ui/FormAlert';
import DraftNumber from '../ui/DraftNumber';
import { createFeatureAgent, updateFeatureAgent } from '../../services/apiAgents.js';
import useMounted from '../../hooks/useMounted';
import useProviderModels from '../../hooks/useProviderModels';
import useSettingsForm from '../../hooks/useSettingsForm';
import useSingleFlight from '../../hooks/useSingleFlight';
import { sameJsonShape } from '../../lib/sameJsonShape';
import AgentJobProviderFields from '../cos/AgentJobProviderFields';
import CronSchedulePicker from '../CronSchedulePicker';
import { DEFAULT_CRON, findCronExpressionError } from '../../lib/cronHelpers';
import ReviewerPolicySection from '../cos/tabs/schedule/ReviewerPolicySection';
import QuietHoursFields, { quietWindowError } from './QuietHoursFields';

const DEFAULT_SCHEDULE = { mode: 'cron', cronExpression: DEFAULT_CRON };
const LEGACY_SCHEDULE = { mode: 'continuous', intervalMs: 3600000, pauseBetweenRunsMs: 60000 };

function configValues(agent) {
  const { pauseBetweenRunsMs, ...schedule } = agent ? agent.schedule || LEGACY_SCHEDULE : DEFAULT_SCHEDULE;
  const mode = schedule.mode || 'continuous';
  const keepPause = mode === 'continuous' && pauseBetweenRunsMs !== undefined;
  return {
    name: agent?.name || '',
    description: agent?.description || '',
    persona: agent?.persona || '',
    appId: agent?.appId || '',
    schedule: {
      ...schedule,
      mode,
      ...(keepPause ? { pauseBetweenRunsMs } : {}),
      quietHours: schedule.quietHours?.map((window, id) => ({ ...window, id })),
    },
    goals: agent?.goals || [],
    constraints: agent?.constraints || [],
    providerId: agent?.providerId || '',
    model: agent?.model || '',
    effort: agent?.effort || '',
    executionOptions: agent?.executionOptions || {},
    review: agent?.review || {},
    autonomyLevel: agent?.autonomyLevel || 'assistant',
    priority: agent?.priority || 'MEDIUM',
  };
}

// Preserve API-authored entries until the user edits the corresponding text.
const toItems = value => Array.isArray(value) ? value : value.split('\n').map(item => item.trim()).filter(Boolean);

function ArrayInput({ label, value, onChange, placeholder }) {
  return (
    <FormField label={label}>
      <textarea
        value={Array.isArray(value) ? value.join('\n') : value}
        onChange={e => onChange(e.target.value)}
        placeholder={placeholder}
        rows={3}
        className="w-full bg-port-bg border border-port-border rounded px-3 py-2 text-sm text-port-text placeholder:text-port-text-subtle focus:outline-hidden focus:border-port-accent resize-y"
      />
      <p className="text-xs text-port-text-subtle mt-0.5">One per line</p>
    </FormField>
  );
}

export default function ConfigTab(props) {
  return <ConfigForm key={props.isCreate ? 'create' : props.agent?.id} {...props} />;
}

function ConfigForm({ agent, isCreate, apps, onSave }) {
  const { providers, activeProviderId } = useProviderModels({
    allowDefault: true,
    silent: true,
    withEffort: true
  });
  const remote = useMemo(() => configValues(isCreate ? null : agent), [agent, isCreate]);
  const { values: form, saved, isDirty, set, load, markSaved } = useSettingsForm(remote);
  const [saving, setSaving] = useState(false);
  const mounted = useMounted();
  const [startOnCreate, setStartOnCreate] = useState(true);
  const scheduled = form.autonomyLevel !== 'standby';
  const willStart = startOnCreate && scheduled;
  const usingCron = form.schedule.mode === 'cron';
  const usingContinuous = form.schedule.mode === 'continuous';
  const canKeepInterval = !isCreate && saved.schedule.mode === 'interval';
  const pauseMs = form.schedule.pauseBetweenRunsMs ?? 60000;
  const hasSubMinuteDelay = pauseMs % 60000 !== 0;
  const continuousDelayMinutes = hasSubMinuteDelay ? undefined : pauseMs / 60000;
  const scheduleError = usingCron ? findCronExpressionError(form.schedule.cronExpression) : null;
  const invalidQuietHours = form.schedule.quietHours?.some(quietWindowError);
  const remoteChanged = !sameJsonShape(remote, saved);
  // The apps list omits archived apps and is empty when it fails to load, so a
  // saved app can be missing from it. Keep that saved id as an option so the
  // required select stays valid for unrelated edits.
  const savedAppUnavailable = !isCreate && !!saved.appId && !(apps || []).some(app => app.id === saved.appId);

  useEffect(() => {
    if (!isDirty && !saving && remoteChanged) load(remote);
  }, [isDirty, load, remote, remoteChanged, saving]);

  const setAiProvider = useCallback(patch => {
    for (const [field, value] of Object.entries(patch)) set(field, value);
  }, [set]);

  // The shared reviewer controls edit a task's `taskMetadata`. Feature Agent
  // runs always open a PR when their app does, so `openPR` is fixed here and
  // never stored; everything else is the agent's own `review` override.
  const reviewConfig = useMemo(() => ({ taskMetadata: { ...form.review, openPR: true } }), [form.review]);
  const editReview = useCallback((edit) => {
    const { openPR: _openPR, ...review } = edit(reviewConfig.taskMetadata);
    set('review', review);
  }, [reviewConfig, set]);

  const announceCreated = (created) => {
    if (created.startError) toast.error(`Saved as a draft. ${created.startError}`);
    else toast.success(created.status === 'active' ? 'Feature agent started' : 'Feature agent created');
  };

  const handleSubmit = useSingleFlight(async () => {
    if (scheduleError || invalidQuietHours) return;
    setSaving(true);

    const { mode, cronExpression, quietHours, timezone: _timezone, ...timing } = form.schedule;
    const quietSchedule = quietHours === undefined ? {} : {
      quietHours: quietHours.map(({ start, end, daysOfWeek }) => (
        daysOfWeek && daysOfWeek.length < 7 ? { start, end, daysOfWeek } : { start, end }
      )),
    };
    const payload = {
      ...form,
      autonomyLevel: form.autonomyLevel === 'standby'
        ? 'standby'
        : (!isCreate && ['assistant', 'manager', 'yolo'].includes(saved.autonomyLevel)
          ? saved.autonomyLevel
          : 'assistant'),
      schedule: usingCron
        ? { mode, cronExpression: cronExpression.trim(), ...quietSchedule }
        : usingContinuous
          ? {
            mode,
            ...(timing.pauseBetweenRunsMs !== undefined ? { pauseBetweenRunsMs: timing.pauseBetweenRunsMs } : {}),
            ...quietSchedule,
          }
          : { mode, ...timing, ...quietSchedule },
      goals: toItems(form.goals),
      constraints: toItems(form.constraints),
      providerId: form.providerId || null,
      model: form.model || null,
      effort: form.effort || null
    };

    try {
      if (isCreate) {
        const created = await createFeatureAgent({ ...payload, startOnCreate: willStart }).catch(() => null);
        if (created) {
          announceCreated(created);
          // onSave opens the new agent. Do not pull back a user who already left this form.
          if (mounted.current) onSave?.(created);
        }
      } else {
        const updated = await updateFeatureAgent(agent.id, payload).catch(() => null);
        if (updated) {
          markSaved(configValues({ ...agent, ...payload, ...updated }), form);
          toast.success('Config saved');
          onSave?.(updated);
        }
      }
    } finally {
      setSaving(false);
    }
  });

  const inputCls = 'w-full bg-port-bg border border-port-border rounded px-3 py-2 text-sm text-port-text placeholder:text-port-text-subtle focus:outline-hidden focus:border-port-accent';
  const selectCls = 'w-full min-w-0 bg-port-bg border border-port-border rounded px-3 py-2 text-sm text-port-text focus:outline-hidden focus:border-port-accent';

  return (
    <form onSubmit={handleSubmit} aria-describedby={scheduleError ? 'feature-agent-schedule-error' : undefined} className="space-y-6 max-w-3xl">
      {isDirty && remoteChanged && (
        <p role="status" className="text-sm text-port-warning">
          The saved configuration changed while you were editing. Review your edits before saving.
        </p>
      )}
      {/* Basic Info */}
      <div className="bg-port-card border border-port-border rounded-xl p-5 space-y-4">
        <h2 className="text-sm font-medium text-port-text-muted uppercase tracking-wider">Basic Info</h2>
        <FormField label="Name">
          <input value={form.name} onChange={e => set('name', e.target.value)} className={inputCls} placeholder="Audio Generator Guardian" required />
        </FormField>
        <FormField label="Description">
          <textarea value={form.description} onChange={e => set('description', e.target.value)} className={`${inputCls} resize-y`} rows={2} placeholder="What this agent owns and iterates on" required />
        </FormField>
        <FormField label="Persona (system prompt)">
          <textarea value={form.persona} onChange={e => set('persona', e.target.value)} className={`${inputCls} resize-y`} rows={4} placeholder="You are a meticulous developer who..." />
        </FormField>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <FormField label="App">
            <select value={form.appId} onChange={e => set('appId', e.target.value)} className={selectCls} required>
              <option value="">Select app...</option>
              {savedAppUnavailable && <option value={saved.appId}>{saved.appId} (archived or unavailable)</option>}
              {(apps || []).map(app => (
                <option key={app.id} value={app.id}>{app.name}</option>
              ))}
            </select>
          </FormField>
          <FormField label="Priority">
            <select value={form.priority} onChange={e => set('priority', e.target.value)} className={selectCls}>
              {PRIORITY_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          </FormField>
        </div>
        <FormField label="Run mode">
          <select value={scheduled ? 'scheduled' : 'standby'} onChange={e => set('autonomyLevel', e.target.value === 'standby' ? 'standby' : 'assistant')} className={selectCls}>
            {AUTONOMY_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
        </FormField>
      </div>

      {/* Schedule */}
      <div className="bg-port-card border border-port-border rounded-xl p-5 space-y-4">
        <h2 className="text-sm font-medium text-port-text-muted uppercase tracking-wider">Schedule</h2>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <FormField label="Mode">
            <select
              value={form.schedule.mode}
              onChange={e => {
                const mode = e.target.value;
                set('schedule', {
                  ...form.schedule,
                  mode,
                  ...(mode === 'cron' ? { cronExpression: form.schedule.cronExpression ?? DEFAULT_CRON } : {}),
                  ...(mode === 'continuous' ? { pauseBetweenRunsMs: form.schedule.pauseBetweenRunsMs ?? 0 } : {}),
                });
              }}
              className={selectCls}
            >
              <option value="cron">Calendar schedule</option>
              <option value="continuous">Continuous (with delay)</option>
              {canKeepInterval && <option value="interval">Interval (legacy)</option>}
            </select>
          </FormField>
          {form.schedule.mode === 'interval' && (
            <FormField label="Interval (minutes)">
              <DraftNumber integer min={1} value={Math.round((form.schedule.intervalMs || 3600000) / 60000)} onCommit={v => set('schedule', { ...form.schedule, intervalMs: v * 60000 })}>
                {(field) => <input type="number" aria-label="Interval (minutes)" {...field} className={inputCls} />}
              </DraftNumber>
            </FormField>
          )}
          {usingContinuous && (
            <FormField label="Delay after completion (minutes)">
              <DraftNumber integer min={0} value={continuousDelayMinutes} onCommit={v => set('schedule', { ...form.schedule, pauseBetweenRunsMs: v * 60000 })}>
                {(field) => <input type="number" aria-label="Delay after completion (minutes)" placeholder={hasSubMinuteDelay ? `${Math.round(pauseMs / 1000)}s` : undefined} {...field} className={inputCls} />}
              </DraftNumber>
            </FormField>
          )}
        </div>
        {usingContinuous && (
          <p className="text-xs text-port-text-muted">
            {hasSubMinuteDelay
              ? `Currently waits ${Math.round(pauseMs / 1000)} seconds after each run finishes. Enter whole minutes to update. Runs don’t overlap.`
              : continuousDelayMinutes === 0
                ? 'Starts the next run as soon as the current run finishes. Runs don’t overlap.'
                : `Waits ${continuousDelayMinutes} minute${continuousDelayMinutes === 1 ? '' : 's'} after each run finishes before starting the next. Runs don’t overlap.`}
          </p>
        )}
        {usingCron && (
          <div>
            <CronSchedulePicker value={form.schedule.cronExpression} onChange={value => set('schedule.cronExpression', value)} />
            <FormAlert id="feature-agent-schedule-error" as="p" className="mt-2 text-xs text-port-error">{scheduleError}</FormAlert>
            <p className="mt-2 text-xs text-port-text-muted">
              {form.schedule.timezone ? `Schedule timezone: ${form.schedule.timezone}.` : 'Uses this instance’s timezone when saved.'}
              {' '}Runs don’t overlap.
            </p>
          </div>
        )}
        <QuietHoursFields windows={form.schedule.quietHours ?? []} timezone={form.schedule.timezone}
          inputClass={inputCls} onChange={windows => set('schedule.quietHours', windows)} />
      </div>

      {/* Goals & Constraints */}
      <div className="bg-port-card border border-port-border rounded-xl p-5 space-y-4">
        <h2 className="text-sm font-medium text-port-text-muted uppercase tracking-wider">Goals & Constraints</h2>
        <ArrayInput label="Goals (success criteria)" value={form.goals} onChange={value => set('goals', value)} placeholder="All audio tests pass&#10;Generate at least 3 sample formats" />
        <ArrayInput label="Constraints (things NOT to do)" value={form.constraints} onChange={value => set('constraints', value)} placeholder="Don't modify the API contract&#10;Don't add new dependencies without approval" />
      </div>

      {/* AI Provider Override */}
      <div className="bg-port-card border border-port-border rounded-xl p-5 space-y-4">
        <h2 className="text-sm font-medium text-port-text-muted uppercase tracking-wider">AI Provider Override</h2>
        <AgentJobProviderFields
          data={{ providerId: form.providerId, model: form.model, effort: form.effort, executionOptions: form.executionOptions }}
          providers={providers}
          activeProviderId={activeProviderId}
          onChange={setAiProvider}
        />
        <p className="text-xs text-port-text-muted">Leave the provider at the active default unless this agent should always use a specific coding provider, model, or reasoning effort.</p>
      </div>

      <div className="bg-port-card border border-port-border rounded-xl p-5">
        <h2 className="text-sm font-medium text-port-text-muted uppercase tracking-wider">Code Review</h2>
        <p className="text-xs text-port-text-muted mt-1">Choose "Merge without review" to skip review, or pick which reviewers check this agent's PRs. Unset fields use the app's default and the Code Review Defaults.</p>
        <ReviewerPolicySection taskType="feature-agent" config={reviewConfig} updating={saving} editMetadata={editReview} />
      </div>

      {isCreate && form.autonomyLevel !== 'standby' && (
        <label className="flex items-start gap-2 text-sm text-port-text-muted">
          <input type="checkbox" checked={startOnCreate} onChange={event => setStartOnCreate(event.target.checked)} className="mt-1 accent-port-accent" />
          <span>Start after creating. {usingCron ? 'The first run waits for the next scheduled time.' : 'The first run will start as soon as Chief of Staff can admit it.'}</span>
        </label>
      )}

      <div className="flex justify-end">
        <button
          type="submit"
          disabled={saving || !!scheduleError || invalidQuietHours}
          className="port-btn port-btn-primary flex gap-2"
        >
          <Save size={16} />
          {saving ? 'Saving...' : isCreate ? (willStart ? 'Create & start agent' : 'Create Agent') : 'Save Config'}
        </button>
      </div>
    </form>
  );
}
