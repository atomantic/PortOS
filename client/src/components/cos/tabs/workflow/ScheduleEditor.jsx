import { useEffect, useMemo, useState } from 'react';
import { useEscLayer } from '../../../../hooks/useEscLayer';
import { Bot, Clock3, ExternalLink, GitBranch, Loader2, Save, X } from '../../../icons';
import { Link } from '../../../../lib/router/index.js';
import { formatDateTime } from '../../../../lib/formatters';
import toast from '../../../ui/Toast';
import { updateCosTaskInterval, updateCosJob } from '../../../../services/apiAgents.js';
import { findCronExpressionError, parseCronToRecurrence } from '../../../../lib/cronHelpers';
import { ScheduleFields, normalizeJobSchedule } from '../../JobScheduleFields';
import TaskCadenceFields from '../schedule/TaskCadenceFields';
import TaskDependencyPicker from '../schedule/TaskDependencyPicker';
import TaskEnabledToggle from '../schedule/TaskEnabledToggle';
import TaskPerpetualFields from '../schedule/TaskPerpetualFields';
import useTaskScheduleEdit from '../schedule/useTaskScheduleEdit';
import { MODEL_CHOICE_SCHEDULE_HINT } from '../schedule/scheduleConstants';

const TASK_NODE_PREFIX = 'task:';
const JOB_NODE_PREFIX = 'job:';

// A task node carries the same schedule fields as the Schedule drawer's `config`,
// so the drawer's field components render it unchanged.
function taskConfigFromNode(node) {
  const schedule = node.schedule || {};
  return {
    enabled: node.enabled,
    type: schedule.type,
    cronExpression: schedule.cronExpression,
    perpetual: !!schedule.perpetual,
    autoStart: schedule.autoStart,
    quietStartMinutes: schedule.quietStartMinutes,
    recheckCron: schedule.recheckCron,
    runAfter: node.runAfter || [],
  };
}

// The schedule fields a PUT /api/cos/schedule/task response echoes back.
const TASK_CONFIG_FIELDS = ['enabled', 'type', 'cronExpression', 'perpetual', 'autoStart', 'quietStartMinutes', 'recheckCron', 'runAfter'];

function jobFormFromNode(node) {
  const schedule = node.schedule || {};
  const isCron = !!(schedule.cronSchedule || schedule.cronExpression);
  return {
    scheduleMode: isCron ? 'cron' : 'interval',
    interval: schedule.type || 'daily',
    scheduledTime: schedule.scheduledTime || '',
    scheduleAnchor: schedule.scheduleAnchor ?? null,
    weekdaysOnly: !!schedule.weekdaysOnly,
    cronExpression: schedule.cronExpression || '',
    cronSchedule: schedule.cronSchedule || (schedule.cronExpression ? parseCronToRecurrence(schedule.cronExpression) : null),
  };
}

// Task schedules save one field at a time, exactly as the Schedule drawer does.
function TaskScheduleForm({ node, allNodes, onSaved }) {
  const taskType = node.id.slice(TASK_NODE_PREFIX.length);
  const [updating, setUpdating] = useState(false);
  // The graph refetch after a save is asynchronous, so the saved response is
  // applied here first: the controls reflect it at once and a failed refetch
  // cannot leave them showing the pre-save value.
  const [applied, setApplied] = useState(null);
  useEffect(() => setApplied(null), [node]);
  const config = useMemo(() => {
    const base = taskConfigFromNode(node);
    if (!applied) return base;
    const merged = { ...base };
    for (const field of TASK_CONFIG_FIELDS) {
      if (field in applied) merged[field] = applied[field];
    }
    merged.runAfter = merged.runAfter || [];
    return merged;
  }, [node, applied]);
  const allTaskTypes = useMemo(
    () => allNodes.filter(candidate => candidate.kind === 'task').map(candidate => candidate.id.slice(TASK_NODE_PREFIX.length)),
    [allNodes]
  );

  const runUpdate = async (patch) => {
    setUpdating(true);
    try {
      const result = await updateCosTaskInterval(taskType, patch, { silent: true }).catch(error => {
        toast.error(error.message);
        return null;
      });
      if (!result?.success) return false;
      toast.success(`Updated ${node.label}`);
      setApplied(current => ({ ...current, ...(result.interval || patch) }));
      onSaved();
      return true;
    } finally {
      setUpdating(false);
    }
  };
  const edit = useTaskScheduleEdit({ taskType, config, runUpdate });

  return (
    <div className="space-y-4 p-4">
      <TaskEnabledToggle edit={edit} updating={updating} />
      <TaskCadenceFields config={config} edit={edit} updating={updating} />
      {node.modelChoiceMissing && config.type === 'cron' && (
        <p className="text-xs text-port-warning">
          {MODEL_CHOICE_SCHEDULE_HINT}{' '}
          <Link className="underline" to={`/cos/schedule?task=${encodeURIComponent(taskType)}`}>Choose them on the Schedule tab</Link>
        </p>
      )}
      <TaskPerpetualFields config={config} edit={edit} updating={updating} />
      {allTaskTypes.length > 1 && (
        <TaskDependencyPicker
          label="Run After (enforced dependencies)"
          hint="This task waits while a selected task is queued, running or due. A run that a selected task missed or could not start does not hold this one."
          taskType={taskType}
          options={allTaskTypes}
          value={config.runAfter}
          disabled={updating}
          onChange={(next) => runUpdate({ runAfter: next.length > 0 ? next : null })}
        />
      )}
    </div>
  );
}

// System jobs keep an explicit Save, like the job card.
function JobScheduleForm({ node, timezone, onSaved }) {
  const [form, setForm] = useState(() => jobFormFromNode(node));
  const [enabled, setEnabled] = useState(!!node.enabled);
  const [saving, setSaving] = useState(false);

  const handleSave = async () => {
    if (form.scheduleMode === 'cron' && !form.cronSchedule) {
      const cronError = findCronExpressionError(String(form.cronExpression || '').trim());
      if (cronError) {
        toast.error(cronError);
        return;
      }
    }
    setSaving(true);
    const result = await updateCosJob(node.id.slice(JOB_NODE_PREFIX.length), { enabled, ...normalizeJobSchedule(form) }, { silent: true }).catch(error => {
      toast.error(error.message);
      return null;
    });
    setSaving(false);
    if (result?.success) {
      toast.success(`Updated ${node.label}`);
      onSaved();
    }
  };

  return (
    <div className="space-y-4 p-4">
      <label className="flex items-center justify-between gap-3 text-sm text-gray-300">
        Active
        <input type="checkbox" checked={enabled} onChange={event => setEnabled(event.target.checked)} className="h-4 w-4 accent-port-accent" />
      </label>
      <ScheduleFields data={form} timezone={timezone} onChange={(key, value) => setForm(current => ({ ...current, [key]: value }))} />
      <button type="button" onClick={handleSave} disabled={saving} className="port-btn port-btn-primary flex w-full gap-2">
        {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
        Save schedule
      </button>
    </div>
  );
}

// System automations (backups, syncs, updates, loops) keep their cadence in their own
// settings, so the timeline shows what it read and links to the page that owns the setting.
function AutomationDetails({ node }) {
  return (
    <div className="space-y-2 p-4 text-xs text-gray-400">
      {node.description && <p>{node.description}</p>}
      <dl className="grid grid-cols-[6rem_1fr] gap-x-2 gap-y-1">
        <dt className="text-gray-500">Next run</dt><dd className="text-gray-200">{node.nextRunAt ? formatDateTime(node.nextRunAt) : 'not scheduled'}</dd>
        <dt className="text-gray-500">Last run</dt><dd className="text-gray-200">{node.lastRun ? formatDateTime(node.lastRun) : 'not since this start'}</dd>
        {node.source && (<><dt className="text-gray-500">Owner</dt><dd className="font-mono text-gray-300">{node.source}</dd></>)}
      </dl>
      <p className="text-gray-500">Its schedule is set where the automation is configured{node.spawnsAgents ? '; it starts agent work, so it counts toward overlap.' : '.'}</p>
      {node.link && (
        <Link to={node.link} className="inline-flex items-center gap-1 font-medium text-port-accent hover:underline">
          Open its settings <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
        </Link>
      )}
    </div>
  );
}

export default function ScheduleEditor({ node, allNodes, timezone, onClose, onSaved }) {
  // Escape dismisses the open panel; an inner widget that consumes Escape (a select, a nested modal) wins.
  useEscLayer(Boolean(node), () => onClose?.());
  if (!node) {
    return (
      <aside aria-label="Schedule editor" className="rounded-lg border border-port-border/60 bg-port-card/40 p-5 text-center text-sm text-gray-500">
        Select a track or a launch marker to edit its schedule here.
      </aside>
    );
  }

  const isJob = node.kind === 'job';
  const isAutomation = node.kind === 'automation';
  const Icon = isJob ? Bot : isAutomation ? Clock3 : GitBranch;

  return (
    <aside aria-label={`Schedule editor for ${node.label}`} className="rounded-lg border border-port-border bg-port-card/70 shadow-xl lg:sticky lg:top-4">
      <div className="flex items-start justify-between gap-3 border-b border-port-border/60 p-4">
        <div className="min-w-0">
          <div className="flex items-center gap-2 text-xs uppercase tracking-wider text-gray-500">
            <Icon className="h-3.5 w-3.5" />
            {isJob ? 'System job' : isAutomation ? 'System automation' : 'Task type'}
          </div>
          <h3 className="mt-1 truncate font-semibold text-white" title={node.label}>{node.label}</h3>
          <p className="mt-1 text-xs text-gray-500">Times use {timezone || 'the configured timezone'}.</p>
        </div>
        <button type="button" onClick={onClose} className="rounded p-1 text-gray-500 hover:bg-port-border hover:text-white min-h-[44px] min-w-[44px] flex items-center justify-center" aria-label="Close schedule editor">
          <X className="h-4 w-4" />
        </button>
      </div>
      {/* Keyed by node (and its schedule) so a refetch re-seeds the form fields. */}
      {isAutomation
        ? <AutomationDetails node={node} />
        : isJob
        ? <JobScheduleForm key={`${node.id}:${JSON.stringify(node.schedule)}:${node.enabled}`} node={node} timezone={timezone} onSaved={onSaved} />
        : <TaskScheduleForm key={node.id} node={node} allNodes={allNodes} onSaved={onSaved} />}
    </aside>
  );
}
