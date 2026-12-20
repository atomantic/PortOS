/**
 * Autonomous Jobs — CRUD and accessors.
 *
 * Reads (`getAllJobs`, `getJob`, `getEnabledJobs`, `getJobStats`) and the
 * lock-guarded mutators (`createJob`, `updateJob`, `deleteJob`, `toggleJob`,
 * `recordJobExecution`, `recordJobGateSkip`). Mutators serialize through the
 * shared `withLock` mutex and emit `cosEvents` so the UI updates reactively.
 */

import { v4 as uuidv4 } from '../../lib/uuid.js'
import { ServerError } from '../../lib/http/serverError.js'
import { cosEvents } from '../cos/cosEvents.js'
import { withLock, resolveIntervalMs } from './constants.js'
import { isBuiltInJob, getBuiltInJob, pinStructuralFields } from './defaults.js'
import { loadJobs, saveJobs } from './store.js'
import { getNextDueJob } from './scheduler.js'
import { assertValidJob } from './validation.js'
import { getUserTimezone } from '../userTimezone.js'
import { deriveScheduleAnchor, isValidScheduleAnchor, needsScheduleAnchor, scheduleAnchorKind } from '../../lib/scheduleAnchor.js'

export const JOB_UPDATABLE_FIELDS = [
  'name', 'description', 'category', 'type', 'interval', 'intervalMs',
  'scheduledTime', 'scheduleAnchor', 'cronExpression', 'cronSchedule', 'weekdaysOnly', 'enabled', 'maintenance', 'whenDisabled', 'priority', 'autonomyLevel', 'promptTemplate', 'dataInputs',
  'command', 'triggerAction', 'config', 'appId', 'taskMetadata', 'providerId', 'model', 'effort', 'executionOptions',
  // Separately updatable on purpose: re-aiming a job sends `formValues`
  // alone, which must not have to restate the whole field design to do it.
  'formFields', 'formValues'
];

/**
 * Settle `job.scheduleAnchor`: null when the job cannot carry one, the user's
 * pick when it fits the cadence, otherwise derived from the current lastRun
 * (or now) so an existing schedule's next fire time does not move.
 * An explicit pick that cannot fit the cadence is a 400, not silently replaced.
 */
async function settleScheduleAnchor(job, { picked } = {}) {
  const kind = scheduleAnchorKind(job)
  if (!kind) {
    job.scheduleAnchor = null
    return
  }
  if (typeof picked === 'number' && !isValidScheduleAnchor(kind, picked)) {
    throw new ServerError(
      `scheduleAnchor ${picked} is not a valid ${kind === 'weekday' ? 'weekday (0-6)' : 'day of month (1-31)'} for a ${job.interval} job`,
      { status: 400, code: 'VALIDATION_ERROR' }
    )
  }
  if (!needsScheduleAnchor(job)) return
  job.scheduleAnchor = deriveScheduleAnchor(job, await getUserTimezone())
}

/**
 * Get all jobs
 * @returns {Promise<Array>} All jobs
 */
async function getAllJobs() {
  const data = await loadJobs()
  return data.jobs
}

/**
 * Get a single job by ID
 * @param {string} jobId
 * @returns {Promise<Object|null>}
 */
async function getJob(jobId) {
  const data = await loadJobs()
  return data.jobs.find(j => j.id === jobId) || null
}

/**
 * Get enabled jobs
 * @returns {Promise<Array>} Enabled jobs
 */
async function getEnabledJobs() {
  const data = await loadJobs()
  return data.jobs.filter(j => j.enabled)
}

/**
 * Create a new job
 * @param {Object} jobData
 * @returns {Promise<Object>} Created job
 */
async function createJob(jobData) {
  return withLock(async () => {
    const data = await loadJobs()
    const now = new Date().toISOString()

    assertValidJob(jobData, { creating: true })

    const jobType = jobData.type || 'agent'

    // resolveIntervalMs returns null — the no-interval sentinel — for the
    // on-demand cadence, so the schedulers arm nothing and a time-of-day has no
    // recurrence to align to.
    const interval = jobData.interval || 'weekly'
    const intervalMs = resolveIntervalMs(interval, jobData.intervalMs)

    // Strip agent-specific triggerAction values from shell jobs
    const agentOnlyActions = ['spawn-agent', 'create-task']
    const triggerAction = (jobType === 'shell' && agentOnlyActions.includes(jobData.triggerAction))
      ? 'log-only'
      : (jobData.triggerAction || null)

    const job = {
      id: jobData.id || `job-${uuidv4().slice(0, 8)}`,
      name: jobData.name,
      description: jobData.description || '',
      category: jobData.category || 'custom',
      // Optional managed-app scope. When set, the spawned agent targets the
      // app's repoPath (via task.metadata.app → prepareAgentWorkspace) instead
      // of the PortOS root. Absent/null = global job (historical behavior).
      appId: jobData.appId || null,
      // Optional git-workflow options forwarded into the generated task's
      // metadata (useWorktree/openPR/simplify) so an app-scoped custom task can
      // do isolated work and open a PR like the built-in task types.
      taskMetadata: jobData.taskMetadata || null,
      cronExpression: jobData.cronExpression || null,
      cronSchedule: jobData.cronSchedule || null,
      type: jobType,
      interval,
      intervalMs,
      scheduledTime: intervalMs == null ? null : (jobData.scheduledTime || null),
      weekdaysOnly: jobData.weekdaysOnly || false,
      // Local weekday / day of month a weekly-or-longer clock job stays on; settled below.
      scheduleAnchor: Number.isInteger(jobData.scheduleAnchor) ? jobData.scheduleAnchor : null,
      enabled: jobData.enabled !== undefined ? jobData.enabled : false,
      ...(jobData.maintenance !== undefined ? { maintenance: jobData.maintenance === true } : {}),
      ...(jobData.whenDisabled !== undefined ? { whenDisabled: jobData.whenDisabled || null } : {}),
      priority: jobData.priority || 'MEDIUM',
      autonomyLevel: jobData.autonomyLevel || 'manager',
      promptTemplate: jobData.promptTemplate || '',
      // Selected deterministic context sources resolved immediately before the
      // agent task is generated. Empty is a real configured selection.
      dataInputs: Array.isArray(jobData.dataInputs) ? jobData.dataInputs : [],
      // The job's own configuration form — the declared inputs and what they are
      // currently set to. `getJobEffectivePrompt` projects the pair into the run
      // configuration section of the prompt. Empty is a real configured state.
      formFields: Array.isArray(jobData.formFields) ? jobData.formFields : [],
      formValues: jobData.formValues && typeof jobData.formValues === 'object' ? jobData.formValues : {},
      // Optional per-job AI provider + model override. Null = use the active
      // provider / its default model (historical behavior). generateTaskFromJob
      // forwards these into the task metadata the agent runner resolves.
      providerId: jobData.providerId || null,
      model: jobData.model || null,
      // Optional reasoning-effort override (claude/codex). Null = provider
      // default. generateTaskFromJob forwards it into task metadata as `effort`.
      effort: jobData.effort || null,
      ...(jobData.executionOptions !== undefined ? { executionOptions: jobData.executionOptions } : {}),
      command: jobData.command || null,
      triggerAction,
      config: jobData.config || null,
      lastRun: null,
      runCount: 0,
      createdAt: now,
      updatedAt: now
    }

    await settleScheduleAnchor(job, { picked: job.scheduleAnchor ?? undefined })

    data.jobs.push(job)
    await saveJobs(data)

    console.log(`🤖 Autonomous job created: ${job.name}`)
    cosEvents.emit('jobs:created', { id: job.id, name: job.name })

    return job
  })
}

/**
 * Update an existing job
 * @param {string} jobId
 * @param {Object} updates
 * @returns {Promise<Object|null>} Updated job or null
 */
async function updateJob(jobId, updates) {
  return withLock(async () => {
    const data = await loadJobs()
    const idx = data.jobs.findIndex(j => j.id === jobId)
    if (idx === -1) return null
    const job = data.jobs[idx]
    if (updates.type !== undefined && updates.type !== job.type && (updates.type === 'script' || job.type === 'script')) {
      throw new ServerError('Script job types cannot be changed through the jobs API', {
        status: 400, code: 'VALIDATION_ERROR'
      })
    }

    // A built-in's type is a code contract that the next load snaps back to; refuse the edit
    // up front rather than persist a half-converted record (e.g. a shell job with no command).
    const builtIn = getBuiltInJob(jobId)
    if (builtIn && updates.type !== undefined && Object.hasOwn(builtIn, 'type') && updates.type !== builtIn.type) {
      throw new ServerError(`The type of built-in job ${jobId} cannot be changed`, {
        status: 400, code: 'VALIDATION_ERROR'
      })
    }

    // Build a merged copy so a validation error leaves the in-memory record untouched.
    const next = { ...job }

    // Normalize on a copy so the caller's object is never mutated. A falsy command
    // becomes '' for validation; away from shell it is cleared to null.
    updates = { ...updates }
    if (updates.command !== undefined && !updates.command) {
      updates.command = ''
    }
    const effectiveType = updates.type ?? next.type
    if (effectiveType !== 'shell' && updates.command === '') {
      updates.command = null
    }
    // Same shape createJob persists: an empty cron expression means none.
    if (updates.cronExpression === '') updates.cronExpression = null

    const previousAnchorKind = scheduleAnchorKind(next)
    for (const field of JOB_UPDATABLE_FIELDS) {
      if (updates[field] !== undefined) {
        next[field] = updates[field]
      }
    }

    if (builtIn) pinStructuralFields(next, builtIn)

    // Recalculate intervalMs whenever the cadence or its duration is sent. A duration
    // alone must not override a non-custom cadence's canonical value, and re-saving a
    // custom cadence without a duration keeps the stored one.
    if (updates.interval !== undefined || updates.intervalMs !== undefined) {
      const keptCustomMs = job.interval === 'custom' ? job.intervalMs : undefined
      next.intervalMs = resolveIntervalMs(next.interval, next.interval === 'custom' ? (updates.intervalMs ?? keptCustomMs) : undefined)
    }
    // A no-recurrence job (on-demand) has no schedule for a pinned time-of-day to align
    // to, whichever field switched it there.
    if (next.intervalMs == null) next.scheduledTime = null

    // A weekday and a day of month are not interchangeable, so moving between them
    // drops the old anchor unless the same request supplies a new one.
    if (updates.scheduleAnchor === undefined && previousAnchorKind && scheduleAnchorKind(next) !== previousAnchorKind) {
      next.scheduleAnchor = null
    }
    // A null pick on an anchorable job means "default it", not "no anchor".
    await settleScheduleAnchor(next, { picked: updates.scheduleAnchor ?? undefined })

    // Validate the merged record after all fields are applied
    assertValidJob(next, { creating: false })

    // Strip agent-specific triggerAction values from shell jobs
    const agentOnlyActions = ['spawn-agent', 'create-task']
    if (next.type === 'shell' && agentOnlyActions.includes(next.triggerAction)) {
      next.triggerAction = 'log-only'
    }

    next.updatedAt = new Date().toISOString()
    data.jobs[idx] = next
    await saveJobs(data)

    console.log(`🤖 Autonomous job updated: ${next.name}`)
    cosEvents.emit('jobs:updated', { id: next.id, updates })

    return next
  })
}

/**
 * Delete a job
 * @param {string} jobId
 * @returns {Promise<boolean>}
 */
async function deleteJob(jobId) {
  if (isBuiltInJob(jobId)) {
    throw new ServerError("Built-in jobs can't be deleted. Turn the job off instead.", {
      status: 400, code: 'BUILTIN_JOB_NOT_DELETABLE'
    })
  }

  return withLock(async () => {
    const data = await loadJobs()
    const idx = data.jobs.findIndex(j => j.id === jobId)
    if (idx === -1) return false

    const deleted = data.jobs.splice(idx, 1)[0]
    await saveJobs(data)
    cosEvents.emit('jobs:deleted', { id: jobId })
    await (await import('./notepad.js')).clearJobNotes(jobId) // loaded at use to keep the boot closure small

    console.log(`🗑️ Autonomous job deleted: ${deleted.name}`)

    return true
  })
}

/**
 * Record a job execution
 * @param {string} jobId
 * @returns {Promise<Object|null>} Updated job
 */
async function recordJobExecution(jobId, { origin } = {}) {
  return withLock(async () => {
    const data = await loadJobs()
    const job = data.jobs.find(j => j.id === jobId)
    if (!job) return null

    job.lastRun = new Date().toISOString()
    job.runCount = (job.runCount || 0) + 1
    job.updatedAt = job.lastRun
    // The run reached a model (or a direct executor): any pending unreachable
    // ladder is over, and a config block is healed.
    clearTransientJobStatus(job)

    await saveJobs(data)

    cosEvents.emit('jobs:ran', { id: jobId, origin })
    console.log(`🤖 Job executed: ${job.name} (run #${job.runCount})`)

    return job
  })
}

/**
 * Record a gate-skip: updates lastRun so the job reschedules at its normal interval,
 * but does NOT increment runCount since the job didn't actually execute.
 */
async function recordJobGateSkip(jobId) {
  return withLock(async () => {
    const data = await loadJobs()
    const job = data.jobs.find(j => j.id === jobId)
    if (!job) return null

    job.lastRun = new Date().toISOString()
    job.updatedAt = job.lastRun

    await saveJobs(data)
    return job
  })
}

/** Drop the retry-ladder step and a `blocked_config` verdict; they only describe an unhealthy streak. */
function clearTransientJobStatus(job) {
  delete job.unreachableRetryStep
  if (job.lastStatus === 'blocked_config') {
    delete job.lastStatus
    delete job.lastStatusReason
    delete job.lastStatusCode
  }
}

/**
 * Record a pre-dispatch configuration block: `lastStatus = 'blocked_config'` and, like a gate skip, advance lastRun
 * so the job re-arms at its next real period instead of re-firing every second.
 */
async function recordJobBlockedConfig(jobId, reason, code = null) {
  return withLock(async () => {
    const data = await loadJobs()
    const job = data.jobs.find(j => j.id === jobId)
    if (!job) return null

    job.lastRun = new Date().toISOString()
    job.lastStatus = 'blocked_config'
    job.lastStatusReason = reason
    if (code) job.lastStatusCode = code
    else delete job.lastStatusCode
    delete job.unreachableRetryStep
    job.updatedAt = job.lastRun

    await saveJobs(data)
    return job
  })
}

/** Clear a `blocked_config` verdict once preflight passes again. No-op for any other status. */
async function clearJobBlockedConfig(jobId) {
  return withLock(async () => {
    const data = await loadJobs()
    const job = data.jobs.find(j => j.id === jobId)
    if (!job || job.lastStatus !== 'blocked_config') return job || null

    delete job.lastStatus
    delete job.lastStatusReason
    delete job.lastStatusCode
    job.updatedAt = new Date().toISOString()

    await saveJobs(data)
    return job
  })
}

/** Persist the unreachable retry-ladder step (0 deletes it). */
async function setJobUnreachableRetryStep(jobId, step) {
  return withLock(async () => {
    const data = await loadJobs()
    const job = data.jobs.find(j => j.id === jobId)
    if (!job) return null

    if (step > 0) job.unreachableRetryStep = step
    else delete job.unreachableRetryStep
    job.updatedAt = new Date().toISOString()

    await saveJobs(data)
    return job
  })
}

/**
 * Toggle a job's enabled state
 * @param {string} jobId
 * @returns {Promise<Object|null>}
 */
async function toggleJob(jobId) {
  return withLock(async () => {
    const data = await loadJobs()
    const job = data.jobs.find(j => j.id === jobId)
    if (!job) return null

    job.enabled = !job.enabled
    job.updatedAt = new Date().toISOString()

    await saveJobs(data)

    const stateLabel = job.enabled ? 'enabled' : 'disabled'
    console.log(`🤖 Autonomous job ${stateLabel}: ${job.name}`)
    cosEvents.emit('jobs:toggled', { id: jobId, enabled: job.enabled })

    return job
  })
}

/**
 * Get job statistics
 * @returns {Promise<Object>}
 */
async function getJobStats() {
  const jobs = await getAllJobs()

  return {
    total: jobs.length,
    enabled: jobs.filter(j => j.enabled).length,
    disabled: jobs.filter(j => !j.enabled).length,
    byCategory: jobs.reduce((acc, j) => {
      acc[j.category] = (acc[j.category] || 0) + 1
      return acc
    }, {}),
    totalRuns: jobs.reduce((sum, j) => sum + (j.runCount || 0), 0),
    nextDue: await getNextDueJob()
  }
}

export {
  getAllJobs,
  getJob,
  getEnabledJobs,
  createJob,
  updateJob,
  deleteJob,
  clearTransientJobStatus,
  recordJobExecution,
  recordJobGateSkip,
  recordJobBlockedConfig,
  clearJobBlockedConfig,
  setJobUnreachableRetryStep,
  toggleJob,
  getJobStats
}
