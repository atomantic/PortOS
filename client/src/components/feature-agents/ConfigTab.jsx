import { useState, useEffect, useCallback, useMemo } from 'react';
import { Save } from '../icons';
import { AUTONOMY_OPTIONS, PRIORITY_OPTIONS } from './constants';
import toast from '../ui/Toast';
import { FormField } from '../ui/FormField';
import { createFeatureAgent, updateFeatureAgent } from '../../services/apiAgents.js';
import useProviderModels from '../../hooks/useProviderModels';
import AgentJobProviderFields from '../cos/AgentJobProviderFields';
import CronSchedulePicker from '../CronSchedulePicker';
import { DEFAULT_CRON, findCronExpressionError } from '../../lib/cronHelpers';
import ReviewerPolicySection from '../cos/tabs/schedule/ReviewerPolicySection';

const DEFAULT_SCHEDULE = { mode: 'cron', cronExpression: DEFAULT_CRON };
const LEGACY_SCHEDULE = { mode: 'continuous', intervalMs: 3600000, pauseBetweenRunsMs: 60000 };

function ArrayInput({ label, value, onChange, placeholder }) {
  const [text, setText] = useState((value || []).join('\n'));

  useEffect(() => {
    setText((value || []).join('\n'));
  }, [value]);

  const handleBlur = () => {
    const items = text.split('\n').map(s => s.trim()).filter(Boolean);
    onChange(items);
  };

  return (
    <FormField label={label}>
      <textarea
        value={text}
        onChange={e => setText(e.target.value)}
        onBlur={handleBlur}
        placeholder={placeholder}
        rows={3}
        className="w-full bg-port-bg border border-port-border rounded px-3 py-2 text-sm text-white placeholder-gray-600 focus:outline-hidden focus:border-port-accent resize-y"
      />
      <p className="text-xs text-gray-600 mt-0.5">One per line</p>
    </FormField>
  );
}

export default function ConfigTab({ agent, isCreate, apps, onSave }) {
  const { providers, activeProviderId } = useProviderModels({
    allowDefault: true,
    silent: true,
    withEffort: true
  });
  const [form, setForm] = useState({
    name: '',
    description: '',
    persona: '',
    appId: '',
    schedule: DEFAULT_SCHEDULE,
    goals: [],
    constraints: [],
    providerId: '',
    model: '',
    effort: '',
    review: {},
    autonomyLevel: 'assistant',
    priority: 'MEDIUM'
  });
  const [saving, setSaving] = useState(false);
  const [startOnCreate, setStartOnCreate] = useState(true);
  const scheduled = form.autonomyLevel !== 'standby';
  const willStart = startOnCreate && scheduled;
  const usingCron = form.schedule.mode === 'cron';
  const canKeepLegacy = !isCreate && agent && agent.schedule?.mode !== 'cron';
  const scheduleError = usingCron ? findCronExpressionError(form.schedule.cronExpression) : null;

  useEffect(() => {
    if (agent && !isCreate) {
      setForm({
        name: agent.name || '',
        description: agent.description || '',
        persona: agent.persona || '',
        appId: agent.appId || '',
        schedule: agent.schedule || LEGACY_SCHEDULE,
        goals: agent.goals || [],
        constraints: agent.constraints || [],
        providerId: agent.providerId || '',
        model: agent.model || '',
        effort: agent.effort || '',
        review: agent.review || {},
        autonomyLevel: agent.autonomyLevel || 'assistant',
        priority: agent.priority || 'MEDIUM'
      });
    }
  }, [agent, isCreate]);

  const set = useCallback((path, value) => {
    setForm(prev => {
      const parts = path.split('.');
      if (parts.length === 1) return { ...prev, [path]: value };
      const [parent, child] = parts;
      return { ...prev, [parent]: { ...prev[parent], [child]: value } };
    });
  }, []);

  const setAiProvider = useCallback((patch) => {
    setForm(prev => ({ ...prev, ...patch }));
  }, []);

  // The shared reviewer controls edit a task's `taskMetadata`. Feature Agent
  // runs always open a PR when their app does, so `openPR` is fixed here and
  // never stored; everything else is the agent's own `review` override.
  const reviewConfig = useMemo(() => ({ taskMetadata: { ...form.review, openPR: true } }), [form.review]);
  const setReview = useCallback(({ taskMetadata: { openPR: _openPR, ...review } }) => {
    setForm(prev => ({ ...prev, review }));
  }, []);

  const announceCreated = (created) => {
    if (created.startError) toast.error(`Saved as a draft. ${created.startError}`);
    else toast.success(created.status === 'active' ? 'Feature agent started' : 'Feature agent created');
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (scheduleError) return;
    setSaving(true);

    const { mode, cronExpression, ...legacyTiming } = form.schedule;
    const payload = {
      ...form,
      autonomyLevel: form.autonomyLevel === 'standby'
        ? 'standby'
        : (!isCreate && ['assistant', 'manager', 'yolo'].includes(agent?.autonomyLevel)
          ? agent.autonomyLevel
          : 'assistant'),
      schedule: usingCron
        ? { mode, cronExpression: cronExpression.trim() }
        : { mode, ...legacyTiming },
      providerId: form.providerId || null,
      model: form.model || null,
      effort: form.effort || null
    };

    if (isCreate) {
      const created = await createFeatureAgent({ ...payload, startOnCreate: willStart }).catch(() => null);
      setSaving(false);
      if (created) {
        announceCreated(created);
        onSave?.(created);
      }
    } else {
      const updated = await updateFeatureAgent(agent.id, payload).catch(() => null);
      setSaving(false);
      if (updated) {
        toast.success('Config saved');
        onSave?.(updated);
      }
    }
  };

  const inputCls = 'w-full bg-port-bg border border-port-border rounded px-3 py-2 text-sm text-white placeholder-gray-600 focus:outline-hidden focus:border-port-accent';
  const selectCls = 'w-full min-w-0 bg-port-bg border border-port-border rounded px-3 py-2 text-sm text-white focus:outline-hidden focus:border-port-accent';

  return (
    <form onSubmit={handleSubmit} className="space-y-6 max-w-3xl">
      {/* Basic Info */}
      <div className="bg-port-card border border-port-border rounded-xl p-5 space-y-4">
        <h2 className="text-sm font-medium text-gray-400 uppercase tracking-wider">Basic Info</h2>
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
        <h2 className="text-sm font-medium text-gray-400 uppercase tracking-wider">Schedule</h2>
        {canKeepLegacy && (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <FormField label="Mode">
              <select value={form.schedule.mode} onChange={e => set('schedule', {
                ...form.schedule, mode: e.target.value,
                cronExpression: form.schedule.cronExpression ?? DEFAULT_CRON,
              })} className={selectCls}>
                <option value="cron">Calendar schedule</option>
                <option value="continuous">Continuous (legacy)</option>
                <option value="interval">Interval (legacy)</option>
              </select>
            </FormField>
            {form.schedule.mode === 'interval' && (
              <FormField label="Interval (minutes)">
                <input type="number" value={Math.round((form.schedule.intervalMs || 3600000) / 60000)} onChange={e => { const v = parseInt(e.target.value); if (!Number.isNaN(v) && v > 0) set('schedule', { ...form.schedule, intervalMs: v * 60000 }); }} className={inputCls} min={1} />
              </FormField>
            )}
            {form.schedule.mode === 'continuous' && (
              <FormField label="Pause Between Runs (seconds)">
                <input type="number" value={Math.round((form.schedule.pauseBetweenRunsMs || 60000) / 1000)} onChange={e => { const v = parseInt(e.target.value); if (!Number.isNaN(v) && v >= 0) set('schedule', { ...form.schedule, pauseBetweenRunsMs: v * 1000 }); }} className={inputCls} min={0} />
              </FormField>
            )}
          </div>
        )}
        {usingCron && (
          <div>
            <CronSchedulePicker value={form.schedule.cronExpression} onChange={value => set('schedule.cronExpression', value)} />
            {scheduleError && <p className="mt-2 text-xs text-port-error" role="alert">{scheduleError}</p>}
            <p className="mt-2 text-xs text-gray-500">
              {form.schedule.timezone ? `Schedule timezone: ${form.schedule.timezone}.` : 'Uses this instance’s timezone when saved.'}
              {' '}Runs don’t overlap.
            </p>
          </div>
        )}
      </div>

      {/* Goals & Constraints */}
      <div className="bg-port-card border border-port-border rounded-xl p-5 space-y-4">
        <h2 className="text-sm font-medium text-gray-400 uppercase tracking-wider">Goals & Constraints</h2>
        <ArrayInput label="Goals (success criteria)" value={form.goals} onChange={v => setForm(prev => ({ ...prev, goals: v }))} placeholder="All audio tests pass&#10;Generate at least 3 sample formats" />
        <ArrayInput label="Constraints (things NOT to do)" value={form.constraints} onChange={v => setForm(prev => ({ ...prev, constraints: v }))} placeholder="Don't modify the API contract&#10;Don't add new dependencies without approval" />
      </div>

      {/* AI Provider Override */}
      <div className="bg-port-card border border-port-border rounded-xl p-5 space-y-4">
        <h2 className="text-sm font-medium text-gray-400 uppercase tracking-wider">AI Provider Override</h2>
        <AgentJobProviderFields
          data={{ providerId: form.providerId, model: form.model, effort: form.effort }}
          providers={providers}
          activeProviderId={activeProviderId}
          onChange={setAiProvider}
        />
        <p className="text-xs text-gray-500">Leave the provider at the active default unless this agent should always use a specific coding provider, model, or reasoning effort.</p>
      </div>

      <div className="bg-port-card border border-port-border rounded-xl p-5">
        <h2 className="text-sm font-medium text-gray-400 uppercase tracking-wider">Code Review</h2>
        <p className="text-xs text-gray-500 mt-1">Choose "Merge on green CI" to skip review, or pick which reviewers check this agent's PRs. Unset fields use the app's default and the Code Review Defaults.</p>
        <ReviewerPolicySection taskType="feature-agent" config={reviewConfig} updating={saving} runUpdate={setReview} />
      </div>

      {isCreate && form.autonomyLevel !== 'standby' && (
        <label className="flex items-start gap-2 text-sm text-gray-400">
          <input type="checkbox" checked={startOnCreate} onChange={event => setStartOnCreate(event.target.checked)} className="mt-1 accent-port-accent" />
          <span>Start after creating. {usingCron ? 'The first run waits for the next scheduled time.' : 'The first run will start as soon as CoS can admit it.'}</span>
        </label>
      )}

      <div className="flex justify-end">
        <button
          type="submit"
          disabled={saving || !!scheduleError}
          className="flex items-center gap-2 px-4 py-2 bg-port-accent text-white rounded-lg text-sm font-medium hover:bg-port-accent/80 transition-colors disabled:opacity-50"
        >
          <Save size={16} />
          {saving ? 'Saving...' : isCreate ? (willStart ? 'Create & start agent' : 'Create Agent') : 'Save Config'}
        </button>
      </div>
    </form>
  );
}
