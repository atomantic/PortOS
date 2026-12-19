/**
 * API client for running-agent process management, CoS run-event diagnostics, task schedule, and
 * maintenance runs (`getMaintenanceRuns`, `startMaintenanceRun`).
 *
 * Running-agent process management, CoS run-event diagnostics, the CoS task schedule (intervals,
 * on-demand triggers, manual maintenance runs via
 * `getMaintenanceRuns`/`startMaintenanceRun`/`stopMaintenanceRun`), and persistent-mind conversation,
 * lifecycle, context, runtime-telemetry calls, and versioned tool recipe library CRUD, validation,
 * archive, and restore calls.
 */

import { request } from './apiCore.js';
import { getCosAgent } from './apiAppShell.js';

const enc = encodeURIComponent;

export { getCosAgent };
export { submitCosAgentFeedback } from './apiAppShell.js';

// Running Agents (Process Management)
const getRunningAgents = (options) => request('/agents', options);
const killRunningAgent = (pid, options = {}) => request(`/agents/${enc(pid)}`, { method: 'DELETE', ...options });
// Legacy aliases
export const getAgents = getRunningAgents;
export const killAgent = killRunningAgent;

// CoS run event ledger (#4540) — diagnostics over the append-only lifecycle
// stream. All reads except `repairRunRecords`, which is the one write: it closes
// the run records the ledger proves are finished, and it is a POST because
// rewriting a run record is a mutation a user has to ask for.
const runEventQuery = (filters = {}) => {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    if (value !== undefined && value !== null && value !== '') params.set(key, value);
  }
  const query = params.toString();
  return query ? `?${query}` : '';
};
export const getRunEventStats = (options = {}) =>
  request('/agents/activity/run-events/stats', options);
export const getRunEventProjections = (filters = {}, options = {}) =>
  request(`/agents/activity/run-events/projections${runEventQuery(filters)}`, options);
export const getRunEventDiagnostic = (id, options = {}) =>
  request(`/agents/activity/run-events/run/${encodeURIComponent(id)}`, options);
export const getRunReconciliation = (filters = {}, options = {}) =>
  request(`/agents/activity/run-events/reconcile${runEventQuery(filters)}`, options);
export const repairRunRecords = (body = {}, options = {}) =>
  request('/agents/activity/run-events/reconcile', { method: 'POST', body: JSON.stringify(body), ...options });

// Persistent CoS mind — the cursor read is both the initial bounded snapshot
// and the reconnect backfill path. Writes carry caller-minted ids so retrying a
// timed-out request cannot duplicate a message or annotation.
export const getPersistentMind = (filters = {}, options = {}) =>
  request(`/cos/mind${runEventQuery(filters)}`, options);
export const cancelPersistentMindThinkingRequest = (options = {}) =>
  request('/cos/mind/thinking-request', { method: 'DELETE', ...options });
export const getPersistentMindMaintainer = (options = {}) => request('/cos/mind/maintainer', options);
export const previewPersistentMindMaintenance = (options = {}) => request('/cos/mind/maintainer/watchdog', {
  ...options, method: 'POST', body: JSON.stringify({ dryRun: true }),
});
export const getPersistentMindReflection = (options = {}) => request('/cos/mind/reflection', options);
export const rehearseMindResponsibilities = (options = {}) => request('/cos/mind/responsibilities/rehearsal', options);
export const getPersistentMindContext = (options = {}) => request('/cos/mind/context', options);
export const getPersistentMindTools = (options = {}) => request('/cos/mind/tools', options);
export const getPersistentMindSignals = (options = {}) => request('/cos/mind/signals', options);
export const previewMindGrokVideoRule = (options = {}) =>
  request('/cos/mind/grok-video-rule/preview', { ...options, method: 'POST', body: '{}' });
export const getPersistentMindJournal = ({ kind, status, ...options } = {}) => {
  const params = new URLSearchParams();
  if (kind) params.set('kind', kind);
  if (status) params.set('status', status);
  const query = params.toString();
  return request(`/cos/mind/journal${query ? `?${query}` : ''}`, options);
};
// Retire or settle one entry. The server never deletes it: both verbs are
// status transitions that keep the statement readable as history.
export const correctPersistentMindJournalEvent = (journalEventId, body, options = {}) =>
  request(`/cos/mind/journal/${encodeURIComponent(journalEventId)}/correct`, {
    method: 'POST', body: JSON.stringify(body), ...options,
  });
export const getMindRecipes = (options = {}) => request('/cos/mind/recipes', options);
export const getMindRecipe = (id, options = {}) => request(`/cos/mind/recipes/${encodeURIComponent(id)}`, options);
export const createMindRecipe = (definition, options = {}) => request('/cos/mind/recipes', {
  method: 'POST', body: JSON.stringify({ definition }), ...options,
});
export const updateMindRecipe = (id, body, options = {}) => request(`/cos/mind/recipes/${encodeURIComponent(id)}`, {
  method: 'PUT', body: JSON.stringify(body), ...options,
});
export const validateMindRecipe = (definition, options = {}) => request('/cos/mind/recipes/validate', {
  method: 'POST', body: JSON.stringify({ definition }), ...options,
});
export const archiveMindRecipe = (id, expectedRevision, options = {}) => request(`/cos/mind/recipes/${encodeURIComponent(id)}/archive`, {
  method: 'POST', body: JSON.stringify({ expectedRevision }), ...options,
});
export const restoreMindRecipe = (id, body, options = {}) => request(`/cos/mind/recipes/${encodeURIComponent(id)}/restore`, {
  method: 'POST', body: JSON.stringify(body), ...options,
});
export const getCosToolCatalog = ({ scope = 'all', format = 'portos', intent, ...options } = {}) => {
  const params = new URLSearchParams({ scope, format });
  if (intent) params.set('intent', intent);
  return request(`/cos/tools?${params}`, options);
};
export const getPersistentMindRuntime = (options = {}) => request('/cos/mind/runtime', options);
export const getPersistentMindVisibility = (options = {}) => {
  const { refresh, ...requestOptions } = options;
  return request(`/cos/mind/visibility${refresh ? '?refresh=true' : ''}`, requestOptions);
};
export const sendPersistentMindMessage = (body, options = {}) =>
  request('/cos/mind/messages', { method: 'POST', body: JSON.stringify(body), ...options });
export const uploadPersistentMindAttachment = (body, options = {}) =>
  request('/cos/mind/attachments', { method: 'POST', body: JSON.stringify(body), ...options });
export const deletePersistentMindAttachment = (attachmentId, options = {}) =>
  request(`/cos/mind/attachments/${encodeURIComponent(attachmentId)}`, { method: 'DELETE', ...options });
export const addPersistentMindAnnotation = (body, options = {}) =>
  request('/cos/mind/annotations', { method: 'POST', body: JSON.stringify(body), ...options });
export const wakePersistentMind = (options = {}) => request('/cos/mind/wake', { method: 'POST', ...options });
export const startPersistentMind = (options = {}) => request('/cos/mind/start', { method: 'POST', ...options });
export const pausePersistentMind = (reason, options = {}) => request('/cos/mind/pause', {
  method: 'POST', body: JSON.stringify({ reason }), ...options,
});
export const resumePersistentMind = (options = {}) => request('/cos/mind/resume', { method: 'POST', ...options });
export const stopPersistentMind = (options = {}) => request('/cos/mind/stop', { method: 'POST', ...options });
export const acknowledgePersistentMindEvent = (eventId, id, options = {}) =>
  request(`/cos/mind/events/${encodeURIComponent(eventId)}/acknowledge`, {
    method: 'POST', body: JSON.stringify({ id }), ...options,
  });
export const promotePersistentMindEvent = (eventId, body, options = {}) =>
  request(`/cos/mind/events/${encodeURIComponent(eventId)}/promote`, {
    method: 'POST', body: JSON.stringify(body), ...options,
  });
export const createPersistentMindMemory = (body, options = {}) => request('/cos/mind/memories', {
  method: 'POST', body: JSON.stringify(body), ...options,
});
export const cleanupPersistentMind = (body, options = {}) => request('/cos/mind/cleanup', {
  method: 'POST', body: JSON.stringify(body), ...options,
});
// Seal the Mind into a portable bundle (#7621). The response is the sealed file
// itself, not JSON — `responseType: 'text'` hands the caller the bytes to save.
// `silent` because the panel renders its own inline refusal: the server's
// "could not read <scope>" reason is the whole point of the failure.
export const exportPersistentMindBundle = (body, options = {}) => request('/cos/mind/bundle/export', {
  method: 'POST', body: JSON.stringify(body), responseType: 'text', silent: true, ...options,
});

// Open a bundle and see what it carries (#7622). Read-only on the server: this
// never writes, so the panel can call it as soon as a file and passphrase exist.
// `silent` because the refusal reason IS the result the user needs to read.
export const previewPersistentMindBundle = (body, options = {}) => request('/cos/mind/bundle/preview', {
  method: 'POST', body: JSON.stringify(body), silent: true, ...options,
});
// Apply a bundle under the user's per-group choices (#7622) — the single write.
export const applyPersistentMindBundle = (body, options = {}) => request('/cos/mind/bundle/apply', {
  method: 'POST', body: JSON.stringify(body), silent: true, ...options,
});

// Chief of Staff
export const getCosStatus = (options) => request('/cos', options);
export const startCos = (options = {}) => request('/cos/start', { method: 'POST', ...options });
export const stopCos = (options = {}) => request('/cos/stop', { method: 'POST', ...options });
export const pauseCos = (reason, options = {}) => request('/cos/pause', {
  method: 'POST',
  body: JSON.stringify({ reason }),
  ...options,
});
export const resumeCos = (options = {}) => request('/cos/resume', { method: 'POST', ...options });
export const getCosConfig = (options) => request('/cos/config', options);
export const updateCosConfig = (config, options = {}) => request('/cos/config', {
  method: 'PUT',
  body: JSON.stringify(config),
  ...options
});
// Today's per-domain autonomy usage (#711) for the Domain Budgets panel.
export const getCosBudgetUsage = (options = {}) => request('/cos/budget-usage', options);
// One task plus its queue (`{ task, source }`), for a selection outside the lists a page holds.
export const getCosTask = (id, options = {}) => request(`/cos/tasks/${encodeURIComponent(id)}`, options);
export const getCosTasks = ({ view, source, cursor, limit, offset, selected, ...options } = {}) => request(`/cos/tasks${runEventQuery({ view, source, cursor, limit, offset, selected })}`, options);
export const addCosTask = (task, options = {}) => request('/cos/tasks', {
  method: 'POST',
  body: JSON.stringify(task),
  ...options
});
// Queue a `/do:*` agent task for an app. `settings` carries the run options the
// Agent Operations drawer collects — provider/model/effort/simplify for every
// command, plus the `/do:next`-only target work item, issue author filter,
// reviewer list, and optional override context. Omit it for a bare "run with
// the app's configured defaults".
export const createSlashdoTask = (command, app, settings = {}, options = {}) => request('/cos/tasks/slashdo', {
  method: 'POST',
  body: JSON.stringify({ command, app, ...settings }),
  ...options
});
// Queue a CoS task to implement one specific JIRA ticket (sprint-board play button).
export const createJiraTicketTask = (app, ticketKey, options = {}) => request('/cos/tasks/jira-ticket', {
  method: 'POST',
  body: JSON.stringify({ app, ticketKey }),
  ...options
});
export const enhanceCosTaskPrompt = (data, options = {}) => request('/cos/tasks/enhance', {
  method: 'POST',
  body: JSON.stringify(data),
  ...options
});
export const updateCosTask = (id, updates, options = {}) => request(`/cos/tasks/${enc(id)}`, {
  method: 'PUT',
  body: JSON.stringify(updates),
  ...options
});
export const deleteCosTask = (id, taskType = 'user', options = {}) => request(`/cos/tasks/${enc(id)}?type=${enc(taskType)}`, { method: 'DELETE', ...options });
export const reorderCosTasks = (taskIds, options = {}) => request('/cos/tasks/reorder', {
  method: 'POST',
  body: JSON.stringify({ taskIds }),
  ...options
});
export const approveCosTask = (id, options = {}) => request(`/cos/tasks/${enc(id)}/approve`, { method: 'POST', ...options });
// Resolve a parked challenge (#2441, #2471). `body` carries the manual verdict
// (`{ outcome: 'upheld' | 'escalated', note?, resolvedBy? }`) — `upheld` overturns
// the rejection (task → pending), `escalated` surfaces it for arbitration (→ blocked).
export const resolveCosTaskChallenge = (id, body, options = {}) => request(`/cos/tasks/${enc(id)}/challenge/resolve`, {
  method: 'POST',
  body: JSON.stringify(body),
  ...options
});
export const forceCosEvaluate = (options = {}) => request('/cos/evaluate', { method: 'POST', ...options });
export const forceSpawnTask = (taskId, options = {}) => request(`/cos/tasks/${enc(taskId)}/spawn`, { method: 'POST', ...options });
export const resetSpawnBudgetAndRun = (taskId, options = {}) => request(`/cos/tasks/${enc(taskId)}/spawn`, {
  method: 'POST', body: JSON.stringify({ resetSpawnBudget: true }), ...options
});
export const getOrchestrationProfiles = (options) => request('/settings/orchestration-profiles', options);
export const saveOrchestrationProfile = (profile, options = {}) => request('/settings/orchestration-profiles', {
  method: 'POST',
  body: JSON.stringify(profile),
  ...options,
});
export const updateOrchestrationProfile = (id, updates, options = {}) => request(`/settings/orchestration-profiles/${encodeURIComponent(id)}`, {
  method: 'PUT',
  body: JSON.stringify(updates),
  ...options,
});
export const deleteOrchestrationProfile = (id, options = {}) => request(`/settings/orchestration-profiles/${encodeURIComponent(id)}`, {
  method: 'DELETE',
  ...options,
});
export const getCosHealth = (options = {}) => request('/cos/health', options);
export const forceHealthCheck = (options = {}) => request('/cos/health/check', { method: 'POST', ...options });
export const getCosAgents = ({ active = false, ...options } = {}) => request(`/cos/agents${active ? '?active=1' : ''}`, options);
export const recheckCosAgentCleanup = (agentId, taskId, options = {}) => request(`/cos/agents/${encodeURIComponent(agentId)}/recheck-cleanup`, {
  method: 'POST', body: JSON.stringify({ taskId }), ...options,
});
export const getCosCompletedAgents = ({ cursor, limit = 25, feedback = false, q, ...options } = {}) =>
  request(`/cos/agents/${feedback ? 'feedback/pending' : 'completed'}${runEventQuery({ limit, cursor, q })}`, options);
export const getCosPendingAgentFeedback = ({ countOnly, ...options } = {}) => request(`/cos/agents/feedback/pending${countOnly ? '?countOnly=1' : ''}`, options);

// Agent LIST responses bound `metadata.taskDescription` (see
// `server/lib/cos/cosAgentListProjection.js`), which is fine for a clamped card but
// NOT for anything that reuses the text — Resume and Relaunch build a new task
// prompt out of it, so a clipped copy would silently ship a truncated task.
// Callers in those paths hydrate first; the record comes back unchanged when it
// was never clipped (the common case) or when the read fails, so this is safe to
// call unconditionally and never blocks the action on a network blip.
export const hydrateCosAgentDescription = async (agent) => {
  if (!agent?.id || !agent.metadata?.taskDescriptionTruncated) return agent;
  // `lines: 1` because this read wants ONE metadata field: the default hydrates a
  // 1000-line / 512 KB transcript tail, which would cost far more than the
  // description it came for. The card's Show-output path asks for the real tail
  // separately, when the reader opens it.
  const full = await getCosAgent(agent.id, { lines: 1, silent: true }).catch(() => null);
  const taskDescription = full?.metadata?.taskDescription;
  if (typeof taskDescription !== 'string') return agent;
  return {
    ...agent,
    metadata: { ...agent.metadata, taskDescription, taskDescriptionTruncated: false }
  };
};
export const pauseCosAgent = (id, reason, options = {}) => request(`/cos/agents/${enc(id)}/pause`, {
  method: 'POST',
  body: JSON.stringify({ reason }),
  ...options
});
// Resume a PAUSED agent: the server requeues that agent's own task on the branch
// and worktree its run left behind. `overrides` are the resume dialog's edits
// (extra context, provider/model/effort/app) — omit a field to keep the paused
// run's value.
export const resumeCosAgent = (id, overrides = {}, options = {}) => request(`/cos/agents/${enc(id)}/resume`, {
  method: 'POST',
  body: JSON.stringify(overrides),
  ...options
});
// Relaunch a RUNNING agent: the server pauses it (process stopped, worktree kept)
// and requeues its own task with the overrides. Omit a field to keep the stalled
// run's value. Returns the same mode enum as resumeCosAgent.
export const relaunchCosAgent = (id, overrides = {}, options = {}) => request(`/cos/agents/${enc(id)}/relaunch`, {
  method: 'POST',
  body: JSON.stringify(overrides),
  ...options
});
export const killCosAgent = (id, options = {}) => request(`/cos/agents/${enc(id)}/kill`, { method: 'POST', ...options });
export const getCosAgentStats = (id, options) => request(`/cos/agents/${enc(id)}/stats`, options);
export const getCosAgentPrompt = (id, options = {}) => request(`/cos/agents/${enc(id)}/prompt`, options);
export const deleteCosAgent = (id, options = {}) => request(`/cos/agents/${enc(id)}`, { method: 'DELETE', ...options });
export const clearCompletedCosAgents = (options = {}) => request('/cos/agents/completed', { method: 'DELETE', ...options });
export const sendCosAgentBtw = (id, message, options = {}) => request(`/cos/agents/${enc(id)}/btw`, {
  method: 'POST',
  body: JSON.stringify({ message }),
  ...options
});

// CoS Briefings
export const getCosBriefings = (options = {}) => request('/cos/briefings', options);
export const getCosLatestBriefing = (options = {}) => request('/cos/briefings/latest', options);
export const getCosBriefing = (date, options = {}) => request(`/cos/briefings/${enc(date)}`, options);

// CoS Activity
export const getCosTodayActivity = (options) => request('/cos/activity/today', options);
// "While you were away" — agent runs since the client's last-visit marker.
// `since` is an ISO-8601 string; omit it to let the server fall back to 24h.
export const getCosWhileAwayActivity = (since, options) =>
  request(`/cos/activity/while-away${since ? `?since=${encodeURIComponent(since)}` : ''}`, options);

// CoS Learning
export const getCosLearningDashboard = (options = {}) => request('/cos/learning/dashboard', options);
export const getCosLearningDurations = (options = {}) => request('/cos/learning/durations', options);
export const getCosLearningSummary = (options) => request('/cos/learning/summary', options);
export const backfillCosLearning = () => request('/cos/learning/backfill', { method: 'POST' });
export const resetCosTaskTypeLearning = (taskType, options = {}) => request(`/cos/learning/reset/${encodeURIComponent(taskType)}`, { method: 'POST', ...options });
export const dismissCosRecommendation = (id, snapshot) => request('/cos/learning/recommendations/dismiss', {
  method: 'POST',
  body: JSON.stringify({ id, snapshot })
});
export const restoreCosRecommendation = (id) => request('/cos/learning/recommendations/restore', {
  method: 'POST',
  body: JSON.stringify({ id })
});
export const clearDismissedCosRecommendations = () => request('/cos/learning/recommendations/clear-dismissed', { method: 'POST' });
export const getCosPopularTemplates = (limit = 5, options) => request(`/cos/templates/popular?${new URLSearchParams({ limit })}`, options);
export const createCosTaskTemplate = (data, options = {}) => request('/cos/templates', {
  method: 'POST',
  body: JSON.stringify(data),
  ...options
});
export const applyCosTaskTemplate = (id, options = {}) => request(`/cos/templates/${enc(id)}/use`, {
  method: 'POST',
  ...options
});
export const deleteCosTaskTemplate = (id, options = {}) => request(`/cos/templates/${enc(id)}`, { method: 'DELETE', ...options });

// Weekly Digest
export const getCosWeeklyDigest = (weekId = null, options = {}) => {
  if (weekId) return request(`/cos/digest/${enc(weekId)}`, options);
  return request('/cos/digest', options);
};
export const listCosWeeklyDigests = (options = {}) => request('/cos/digest/list', options);
export const getCosWeekProgress = (options = {}) => request('/cos/digest/progress', options);
export const generateCosDigest = (weekId = null) => request('/cos/digest/generate', {
  method: 'POST',
  body: JSON.stringify(weekId ? { weekId } : {})
});

// Activity
export const getCosActivityCalendar = (weeks = 12, options) => request(`/cos/activity-calendar?${new URLSearchParams({ weeks })}`, options);
export const getCosQuickSummary = (options) => request('/cos/quick-summary', options);
export const getCosRecentTasks = (limit = 10, options) => request(`/cos/recent-tasks?${new URLSearchParams({ limit })}`, options);
export const getCosActionableInsights = ({ cachedHealth = false, ...options } = {}) => request(`/cos/actionable-insights${cachedHealth ? '?cachedHealth=1' : ''}`, options);
export const getCosGoalProgressSummary = (options) => request('/cos/goal-progress/summary', options);

// Auto-Fix Telemetry (issue #2328) — aggregated from persisted metadata.diagnostics
export const getAutoFixMetrics = (options) => request('/autofix/metrics', options);
export const getCosDecisionSummary = (options) => request('/cos/decisions/summary', options);

// Task Schedule (Configurable Intervals)
export const getCosUpcomingTasks = (limit = 10, options) => request(`/cos/upcoming?${new URLSearchParams({ limit })}`, options);
export const getCosSchedule = (options) => request('/cos/schedule', options);
export const getCosTaskPrompt = (taskType, options) => request(`/cos/schedule/task/${encodeURIComponent(taskType)}/prompt`, options);
export const getBranchReconcileOutcomes = (appId, options) => request(`/cos/schedule/branch-reconcile${appId ? `?appId=${encodeURIComponent(appId)}` : ''}`, options);
// Unified task interval update
export const updateCosTaskInterval = (taskType, settings, options = {}) => {
  const autopilot = settings?.taskMetadata?.musicVideoAutopilot;
  // Metadata edits can spread a schedule response. Send choices without the
  // server-issued grant provenance attached to that response.
  if (autopilot?.standingGrant !== undefined) {
    const { standingGrant: _standingGrant, ...choices } = autopilot;
    settings = { ...settings, taskMetadata: { ...settings.taskMetadata, musicVideoAutopilot: choices } };
  }
  return request(`/cos/schedule/task/${enc(taskType)}`, {
    method: 'PUT',
    body: JSON.stringify(settings),
    ...options
  });
};

// Manual maintenance runs — the Schedule tab's "Run maintenance now" (server:
// services/maintenanceRun.js).
export const getMaintenanceRuns = (options) => request('/cos/schedule/maintenance-runs', options);
export const startMaintenanceRun = ({ appId, providerId, model, effort = null, mode = 'file-issues', prCompletion, claimBetweenAudits = true, claimHandler, taskTypes, explicitCheck, auditDepth, executionOptions }, options = {}) => request('/cos/schedule/maintenance-runs', {
  method: 'POST',
  body: JSON.stringify({ appId, providerId, model, effort, mode, prCompletion, claimBetweenAudits, claimHandler, taskTypes, explicitCheck, auditDepth, executionOptions }),
  ...options
});
export const stopMaintenanceRun = (id, options = {}) => request(`/cos/schedule/maintenance-runs/${enc(id)}/stop`, { method: 'POST', ...options });

export const triggerCosOnDemandTask = (taskType, appId = null, options = {}) => {
  const { silent, headers, signal, ...bodyOverrides } = options;
  return request('/cos/schedule/trigger', {
    method: 'POST',
    body: JSON.stringify({ taskType, appId, ...bodyOverrides }),
    ...(silent !== undefined ? { silent } : {}),
    ...(headers ? { headers } : {}),
    ...(signal ? { signal } : {}),
  });
};
// Clear one failure park (an app's, or the global one when appId is null) without running the task.
export const unparkCosScheduledTask = (taskType, appId = null, options = {}) => request(`/cos/schedule/task/${enc(taskType)}/unpark`, {
  method: 'POST', body: JSON.stringify({ appId }), ...options
});
export const refreshBranchReconcileInventory = (appId, options = {}) => request('/cos/schedule/branch-reconcile/refresh', {
  method: 'POST', body: JSON.stringify({ appId }), ...options
});

// Retire one merged, clean held checkout in place named exactly as the last branch-reconcile inventory reported it.
export const retireBranchReconcileCheckout = ({ appId, path, head, branch = null, locked, lockReason = null }, options = {}) => request('/cos/schedule/branch-reconcile/checkouts/retire', {
  method: 'POST',
  body: JSON.stringify({ appId, path, head, branch, locked, lockReason }),
  ...options
});

// Back up, then retire, a dirty held checkout whose uncommitted edits a SUPERSEDED verdict covers.
export const retireSupersededBranchReconcileCheckout = ({ appId, path, head, branch = null, locked, lockReason = null }, options = {}) => request('/cos/schedule/branch-reconcile/checkouts/retire-superseded', {
  method: 'POST',
  body: JSON.stringify({ appId, path, head, branch, locked, lockReason }),
  ...options
});

// Autonomous Jobs
// `view: 'summary'` omits prompts, incident investigations and editor catalogs for list-only readers.
export const getCosJobs = ({ view, ...options } = {}) => request(view ? `/cos/jobs?view=${enc(view)}` : '/cos/jobs', options);
export const getCosJob = (id, options = {}) => request(`/cos/jobs/${enc(id)}`, options);
export const createCosJob = (data, options = {}) => request('/cos/jobs', {
  method: 'POST',
  body: JSON.stringify(data),
  ...options
});
export const updateCosJob = (id, data, options = {}) => request(`/cos/jobs/${enc(id)}`, {
  method: 'PUT',
  body: JSON.stringify(data),
  ...options
});
export const toggleCosJob = (id, options = {}) => request(`/cos/jobs/${enc(id)}/toggle`, { method: 'POST', ...options });
// `formValues` re-aims this ONE run (the server merges them over the job's
// stored values and writes nothing back); omit it to run the job as saved.
export const triggerCosJob = (id, { formValues = null, ...options } = {}) => request(`/cos/jobs/${enc(id)}/trigger`, {
  method: 'POST',
  ...(formValues ? { body: JSON.stringify({ formValues }) } : {}),
  ...options
});
export const acknowledgeCosJobIncident = (id, options = {}) => request(`/cos/jobs/incidents/${enc(id)}/ack`, { method: 'POST', ...options });
export const deleteCosJob = (id, options = {}) => request(`/cos/jobs/${enc(id)}`, { method: 'DELETE', ...options });

// Per-job durable KV notepad (machine-local). Every response is the full notepad:
// `{ notes: [{ key, value, updatedAt }], usedBytes, maxBytes, remainingBytes }`.
const notepadPath = (id, key) => `/cos/jobs/${encodeURIComponent(id)}/notepad${key === undefined ? '' : `/${encodeURIComponent(key)}`}`;
export const getCosJobNotepad = (id, options = {}) => request(notepadPath(id), options);
export const setCosJobNote = (id, key, value, options = {}) => request(notepadPath(id, key), {
  method: 'PUT',
  body: JSON.stringify({ value }),
  ...options
});
export const deleteCosJobNote = (id, key, options = {}) => request(notepadPath(id, key), { method: 'DELETE', ...options });
export const clearCosJobNotepad = (id, options = {}) => request(notepadPath(id), { method: 'DELETE', ...options });

// Workflow visualizer — canonical scheduled-task ordering across tasks + jobs
export const getCosWorkflow = (hours = 168, options) => request(`/cos/workflow?${new URLSearchParams({ hours })}`, options);

// Automation optimizer: owner settings, the agent's inventory and the reviewable change log.
export const getAutomationOptimizer = (options = {}) => request('/cos/automation-optimizer', options);
export const updateAutomationOptimizerSettings = (patch, options = {}) => request('/cos/automation-optimizer/settings', {
  method: 'PUT',
  body: JSON.stringify(patch),
  ...options
});
export const applyAutomationOptimizerRun = (runId, options = {}) => request(`/cos/automation-optimizer/runs/${enc(runId)}/apply`, { method: 'POST', ...options });
export const revertAutomationOptimizerRun = (runId, options = {}) => request(`/cos/automation-optimizer/runs/${enc(runId)}/revert`, { method: 'POST', ...options });
export const dismissAutomationOptimizerRun = (runId, options = {}) => request(`/cos/automation-optimizer/runs/${enc(runId)}/dismiss`, { method: 'POST', ...options });

// Feature Agents
export const getFeatureAgents = (options) => request('/feature-agents', options);
export const getFeatureAgent = (id, options) => request(`/feature-agents/${enc(id)}`, options);
export const createFeatureAgent = (data, options = {}) => request('/feature-agents', {
  method: 'POST',
  body: JSON.stringify(data),
  ...options
});
export const updateFeatureAgent = (id, data, options = {}) => request(`/feature-agents/${enc(id)}`, {
  method: 'PUT',
  body: JSON.stringify(data),
  ...options
});
export const deleteFeatureAgent = (id, options = {}) => request(`/feature-agents/${enc(id)}`, { method: 'DELETE', ...options });
export const startFeatureAgent = (id, options = {}) => request(`/feature-agents/${enc(id)}/start`, { method: 'POST', ...options });
export const pauseFeatureAgent = (id, options = {}) => request(`/feature-agents/${enc(id)}/pause`, { method: 'POST', ...options });
export const resumeFeatureAgent = (id, options = {}) => request(`/feature-agents/${enc(id)}/resume`, { method: 'POST', ...options });
export const triggerFeatureAgent = (id, options = {}) => request(`/feature-agents/${enc(id)}/trigger`, { method: 'POST', ...options });
export const stopFeatureAgent = (id, options = {}) => request(`/feature-agents/${enc(id)}/stop`, { method: 'POST', ...options });
export const getFeatureAgentRuns = (id, limit, options) => request(`/feature-agents/${enc(id)}/runs${limit ? `?${new URLSearchParams({ limit })}` : ''}`, options);
export const getFeatureAgentOutput = (id, options) => request(`/feature-agents/${enc(id)}/output`, options);

export const setMaintenanceRunArchived = (id, appId, archived, options = {}) => request(`/cos/schedule/maintenance-runs/${enc(id)}/archive`, {
  method: 'PATCH', body: JSON.stringify({ appId, archived }), ...options
});
