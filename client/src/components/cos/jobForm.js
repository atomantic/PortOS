/**
 * The one set of rules and the one request body for a scheduled-job form.
 *
 * Use when: a surface creates or edits a job record (Jobs tab, a job card, an app's custom tasks).
 * Validation and payload shaping live here so the three surfaces cannot drift apart.
 */

import { parseCronToRecurrence } from '../../lib/cronHelpers';
import { hasRunnableAgentProvider } from './AgentJobProviderFields';
import { missingRequiredJobFormFields } from './JobFormFields';
import { isAgentJobType, normalizeJobPayload } from './jobCardConfig';

// Blank create-form state. `overrides` carries a surface's defaults (app id, cadence, task options).
export function blankJobForm(overrides = {}) {
  return {
    name: '',
    description: '',
    category: 'custom',
    type: 'agent',
    scheduleMode: 'interval',
    interval: 'daily',
    scheduledTime: '',
    scheduleAnchor: null,
    weekdaysOnly: false,
    cronExpression: '',
    cronSchedule: null,
    priority: 'MEDIUM',
    autonomyLevel: 'manager',
    promptTemplate: '',
    command: '',
    appId: '',
    providerId: '',
    model: '',
    effort: '',
    dataInputs: [],
    formFields: [],
    formValues: {},
    taskMetadata: {},
    enabled: false,
    ...overrides
  };
}

// Form state for an existing job. Shell fields are always initialised so switching the type to
// 'shell' while editing works.
export function jobToFormValues(job, { showTaskMetadata = false } = {}) {
  const values = {
    name: job.name,
    description: job.description,
    type: job.type || 'agent',
    scheduleMode: job.cronExpression || job.cronSchedule ? 'cron' : 'interval',
    interval: job.interval,
    ...(job.interval === 'custom' && job.intervalMs ? { intervalMs: job.intervalMs } : {}),
    scheduledTime: job.scheduledTime || '',
    weekdaysOnly: !!job.weekdaysOnly,
    scheduleAnchor: job.scheduleAnchor ?? null,
    cronExpression: job.cronExpression || '',
    cronSchedule: job.cronSchedule || (job.cronExpression ? parseCronToRecurrence(job.cronExpression) : null),
    priority: job.priority,
    autonomyLevel: job.autonomyLevel,
    promptTemplate: job.promptTemplate || '',
    appId: job.appId || '',
    providerId: job.providerId || '',
    model: job.model || '',
    effort: job.effort || '',
    ...(job.executionOptions !== undefined ? { executionOptions: job.executionOptions } : {}),
    dataInputs: job.dataInputs || [],
    formFields: job.formFields || [],
    formValues: job.formValues || {},
    taskMetadata: showTaskMetadata
      ? { useWorktree: false, openPR: false, simplify: false, ...(job.taskMetadata || {}) }
      : job.taskMetadata || {},
    command: job.command || ''
  };
  if (job.id === 'job-daily-briefing') {
    values.config = { dailyJoke: false, dailyQuote: false, dailyImage: false, ...job.config };
  }
  return values;
}

/**
 * First error message for the form, or null when it may be saved.
 * `providerResolutionKnown` defaults to "some provider, active provider or provider list is known" so an
 * unloaded provider list never blocks a save.
 */
export function validateJobForm(form, { providers, activeProviderId, providerResolutionKnown } = {}) {
  if (!form.name?.trim()) return 'Name is required';
  const agent = isAgentJobType(form.type);
  if (form.type === 'shell' && !form.command?.trim()) return 'Command is required for shell jobs';
  if (agent && !form.promptTemplate?.trim()) return 'Prompt template is required for AI jobs';
  const known = providerResolutionKnown ?? Boolean(form.providerId || activeProviderId || providers?.length);
  if (agent && known && !hasRunnableAgentProvider(providers, form.providerId, activeProviderId)) {
    return 'Select a CLI/TUI provider before saving an agent job';
  }
  if (form.scheduleMode === 'cron' && !form.cronSchedule
    && (!form.cronExpression?.trim() || form.cronExpression.trim().split(/\s+/).length !== 5)) {
    return 'A valid recurrence or 5-field cron expression is required for cron scheduling';
  }
  // The API schema deliberately accepts a half-filled configuration form (a job is routinely saved before
  // it is aimed), so "required" is only real if the form that collects the values enforces it.
  // Only agent jobs expose the configuration form, so a shell job cannot be blocked by a stale agent field.
  const missing = agent ? missingRequiredJobFormFields(form.formFields, form.formValues) : [];
  if (missing.length) return `Fill in ${missing.map(field => field.label || field.key).join(', ')}`;
  return null;
}

// Request body for create and update. `locked` holds the values a surface fixes (e.g. an app's id).
export function jobFormPayload(form, locked = {}, options) {
  return normalizeJobPayload({
    ...form,
    name: form.name.trim(),
    ...locked
  }, options);
}
