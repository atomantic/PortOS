/**
 * Turn one LEGACY quota-burn step (a copied prompt plus a quota-only `jobType`) into a scheduled-task
 * reference. Read only by migration 359. Three conservative outcomes:
 *
 *   - a RECOGNIZED, unmodified shipped audit preset maps onto its scheduled counterpart, issues-only;
 *   - the two PROGRAMMATIC types map onto the scheduled handler of the same name, params intact;
 *   - anything else becomes a CUSTOM scheduled job holding the user's exact text and settings.
 *
 * When in doubt the custom lane wins: a preserved prompt is recoverable, a discarded one is not.
 */

import { ON_DEMAND_INTERVAL } from '../../server/lib/autonomousJobIntervals.js';
import { isPlainObject, POLLUTING_KEYS } from '../../server/lib/objects.js';
import { auditDomainFor, currentTaskTypeName } from '../../server/lib/scheduledTaskTypes.js';
import { trimTo } from '../../server/lib/textUtils.js';
import { matchStoredAuditPreset } from './_quotaBurnPresets.js';

const MAX_ID = 64;
const MAX_LABEL = 120;
const MAX_PARAM = 16000;

const PROGRAMMATIC_JOB_TYPES = ['universe-bible-describe', 'universe-bible-images'];
const LEGACY_JOB_TYPES = ['agent-prompt', ...PROGRAMMATIC_JOB_TYPES];

export const AUDIT_TASK_TYPE_BY_PRESET_ID = Object.freeze({
  'security-audit': 'security',
  'a11y-audit': 'accessibility',
  'api-contract-audit': 'api-contract',
  'test-gap-audit': 'test-quality-coverage',
  'perf-audit': 'performance-efficiency',
  'docs-audit': 'documentation-content',
  'mobile-audit': 'design-usability',
  'resilience-audit': 'reliability-error-handling',
  'ux-audit': 'design-usability',
  'data-safety-audit': 'data-integrity-safety',
  'simplify-audit': 'code-simplification',
  'ui-lifecycle-audit': 'ui-runtime-bugs',
  'observability-audit': 'reliability-error-handling',
  'copy-audit': 'documentation-content',
});

/** Workflow params a recognized preset step may have diverged on; only these cross as overrides. */
const MATERIAL_PRESET_PARAMS = ['useWorktree', 'openPR', 'simplify', 'discardWorktree'];

const nullable = (value, max) => trimTo(value, max) || null;

/** Scalars only, so a hand-edited plan cannot carry a nested blob or a prototype key across. */
function scalarParams(raw) {
  if (!isPlainObject(raw)) return {};
  const clean = {};
  for (const [key, value] of Object.entries(raw)) {
    if (POLLUTING_KEYS.has(key)) continue;
    if (typeof value === 'string') clean[key] = value.slice(0, MAX_PARAM);
    else if (typeof value === 'number' && Number.isFinite(value)) clean[key] = value;
    else if (typeof value === 'boolean' || value === null) clean[key] = value;
  }
  return clean;
}

/** Whether a stored reference names work; a step that has one was already converted. */
function hasTaskRef(raw) {
  if (!isPlainObject(raw)) return false;
  if (raw.kind === 'builtin') return Boolean(auditDomainFor(currentTaskTypeName(trimTo(raw.taskType, MAX_ID))));
  return raw.kind === 'custom' && Boolean(trimTo(raw.jobId, MAX_ID));
}

/**
 * The parts of a stored step the conversion reads, or `null` when it names no known work. A field at
 * the top level wins over the overrides bag even when cleared to null. `index` seeds a missing id.
 */
export function readLegacyStep(raw, index = 0) {
  if (!isPlainObject(raw)) return null;
  const taskRef = hasTaskRef(raw.taskRef) ? raw.taskRef : null;
  if (!taskRef && !LEGACY_JOB_TYPES.includes(raw.jobType)) return null;
  const stored = isPlainObject(raw.overrides) ? raw.overrides : {};
  const pick = (key) => nullable((Object.hasOwn(raw, key) ? raw : stored)[key], MAX_LABEL);
  return {
    id: trimTo(raw.id, MAX_ID) || `job-${index + 1}`,
    label: trimTo(raw.label, MAX_LABEL),
    taskRef,
    jobType: raw.jobType,
    pins: { providerId: pick('providerId'), model: pick('model'), effort: pick('effort') },
    params: scalarParams((Object.hasOwn(raw, 'params') ? raw : stored).params),
  };
}

const idSafe = (value) => String(value || '').replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');

/** Deterministic, so a resumed run finds the job it created instead of minting a duplicate. */
const customJobId = (familyId, stepId) => `job-burn-${idSafe(familyId)}-${idSafe(stepId)}`.slice(0, MAX_ID);

/**
 * The task posture the retired executor derived at dispatch. Work that lands no code forces
 * `openPR`/`simplify` off, so a clean tree is a success and not a `pr-missing` retry.
 */
function legacyTaskMetadata(params) {
  const flag = (key) => (typeof params[key] === 'boolean' ? params[key] : true);
  const discardWorktree = params.discardWorktree === true;
  const landsNoCode = params.noCodeOutput === true || discardWorktree;
  return {
    useWorktree: flag('useWorktree'),
    openPR: !landsNoCode && flag('openPR'),
    simplify: !landsNoCode && flag('simplify'),
    discardWorktree,
    noCodeOutput: landsNoCode,
    worktreeChangesExpected: !landsNoCode,
  };
}

/**
 * The full custom-job record, as `createJob` writes one. `on-demand` keeps it off the clock. A step
 * with no target app or prompt could never run, so its job ships disabled.
 */
function customJob({ id, familyId, stepId, label, appId, prompt, params }) {
  const timestamp = new Date().toISOString();
  return {
    id,
    name: label || `Quota burn — ${familyId} ${stepId}`,
    description: `Converted from the legacy quota-burn step ${familyId}/${stepId}.`,
    category: 'custom',
    appId,
    taskMetadata: legacyTaskMetadata(params),
    cronExpression: null,
    cronSchedule: null,
    type: 'agent',
    interval: ON_DEMAND_INTERVAL,
    intervalMs: null,
    scheduledTime: null,
    weekdaysOnly: false,
    scheduleAnchor: null,
    enabled: Boolean(appId && prompt),
    priority: 'MEDIUM',
    autonomyLevel: 'yolo',
    promptTemplate: prompt,
    dataInputs: [],
    formFields: [],
    formValues: {},
    providerId: null,
    model: null,
    effort: null,
    command: null,
    triggerAction: null,
    config: null,
    lastRun: null,
    runCount: 0,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

/**
 * What one step from `readLegacyStep` becomes: `{ taskRef, overrides, customJob }`, where a non-null
 * `customJob` must exist before the reference resolves. `null` when it already carries a reference.
 */
export function planLegacyStepConversion(step, { familyId }) {
  if (step.taskRef) return null;
  const { params } = step;
  const outcome = (taskRef, overrideParams, job = null) =>
    ({ taskRef, overrides: { ...step.pins, params: overrideParams }, customJob: job });

  if (PROGRAMMATIC_JOB_TYPES.includes(step.jobType)) {
    return outcome({ kind: 'builtin', taskType: step.jobType, appId: null }, params);
  }

  const appId = typeof params.appId === 'string' ? params.appId.trim() || null : null;
  const prompt = typeof params.prompt === 'string' ? params.prompt : '';
  const preset = matchStoredAuditPreset(prompt);
  // A preset with no app takes the custom lane: an app-less request would run different work.
  if (preset && appId) {
    const diverged = MATERIAL_PRESET_PARAMS.filter((key) => key in params && params[key] !== (preset.params[key] ?? false));
    return outcome({ kind: 'builtin', taskType: AUDIT_TASK_TYPE_BY_PRESET_ID[preset.id], appId }, {
      // Explicit: every preset was an issues-only audit, whatever the scheduled default is.
      fileIssues: true,
      ...Object.fromEntries(diverged.map((key) => [key, params[key]])),
    });
  }

  const jobId = customJobId(familyId, step.id);
  return outcome({ kind: 'custom', jobId }, {}, customJob({
    id: jobId, familyId, stepId: step.id, label: step.label || (preset ? preset.label : ''), appId, prompt, params,
  }));
}
