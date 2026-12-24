/**
 * CoS Job Scheduler Module
 *
 * The autonomous-job + improvement-check timer machinery extracted from cos.js.
 * Owns:
 *  - `computeNextJobFireTime` — cron/interval next-fire computation for a job.
 *  - `registerSingleJobSchedule` / `registerJobSchedules` / `unregisterJobSchedules`
 *    — per-job one-shot timers via the event scheduler.
 *  - `executeScheduledJob` — fires a due job (script/shell inline, or emits
 *    `task:ready` for an AI agent) with the spawning-guard machinery
 *    (`spawningJobIds` / `addSpawningJob` / `clearSpawningJob`) that prevents
 *    duplicate spawns when timers overlap.
 *  - `scheduleNextImprovementCheck` — the improvement-check cadence timer that
 *    queues eligible improvement tasks and asks the scheduler to dequeue. Owns
 *    a short retry (`IMPROVEMENT_CHECK_RETRY_MS`) when getUpcomingTasks' inputs
 *    are unavailable, instead of falling back to the 1h default (#7527).
 *
 * Self-contained — imports only sibling services (no import back to cos.js).
 * The paused check reads loadState() directly (cos.js's isPaused lived there),
 * and the improvement-check timer asks for a dequeue via the `cos:dequeue-requested`
 * event instead of calling cos.js's dequeueNextTask, so the spawn-side scheduler
 * stays in cos.js. cos.js's init() wires that event and the job lifecycle
 * (job:spawned/job:spawn-failed → clearSpawningJob + re-register) back to these.
 */

import { releaseClaimWorkflowAuditReservation } from '../autonomousJobs/claimWorkflowAudit.js';
import { maintenance, isMaintenanceHold } from '../../lib/maintenanceAdmission.js';

import { schedule as scheduleEvent, cancel as cancelEvent, getEvent as getScheduledEvent } from '../eventScheduler.js';
import { getUserTimezone } from '../userTimezone.js';
import { formatDuration } from '../../lib/fileUtils.js';
import { loadState, isDaemonRunning, canQueueImprovementTasks } from './cosState.js';
import { getDomainMode } from '../../lib/domainAutonomy.js';
import { isOnDemandJob } from '../../lib/autonomousJobIntervals.js';
import { remainingActionBudget } from '../../lib/domainBudgets.js';
import { getDomainBudgetStatus, recordDomainUsage } from '../domainUsage.js';
import { cosEvents, emitLog } from './cosEvents.js';
import { getCosTasks } from './cosTaskStore.js';
import { improvementTaskType } from './cosImprovementQueuePolicy.js';
import { generateTaskFromJob, recordJobGateSkip, recordJobBlockedConfig, clearJobBlockedConfig, setJobUnreachableRetryStep, isScriptJob, executeScriptJob, isShellJob, executeShellJob, getJob, getEnabledJobs, getAllJobs } from '../autonomousJobs.js';

// Preflight, the incident ledger and the retry-ladder rules are only needed when a job fires or fails, so they load
// at use instead of widening every boot's static import closure (server/AGENTS.md "Import scoping").
const loadPreflight = () => import('../autonomousJobs/preflight.js');
const loadIncidents = () => import('../autonomousJobs/incidents.js');
const loadIncidentRules = () => import('../../lib/autonomousJobIncidents.js');
import { classifyScriptRecovery } from '../autonomousJobs/scriptRecovery.js';
import { checkJobGate, hasGate } from '../jobGates.js';
import { clockCronExpression, computeNextJobRun } from '../autonomousJobs/scheduler.js';
import {
  acquireCosActionReservation,
  pendingCosActionReservations,
} from './cosAdmissionReservations.js';

/**
 * Compute the next fire time for an autonomous job.
 * Supports two scheduling modes:
 * 1. Cron mode: job.cronExpression defines the full schedule
 * 2. Interval mode: job.intervalMs + optional job.scheduledTime (HH:MM in user timezone)
 *
 * 3. On-demand: no cadence at all — returns null so no timer is armed.
 *
 * @param {Object} job - The job object
 * @param {string} timezone - IANA timezone string for interpreting scheduledTime/cron
 * @returns {number|null} Timestamp (ms) of next fire time, or null when the job never fires on a clock
 */
function computeNextJobFireTime(job, timezone) {
  const next = computeNextJobRun(job, timezone);
  if (next !== null) return next;
  // null is legitimate only for on-demand jobs; an explicit schedule that
  // yields no occurrence (malformed or outside the search window) is an error.
  if (!job.cronSchedule && !job.cronExpression && isOnDemandJob(job)) return null;
  const explicit = job.cronSchedule || clockCronExpression(job);
  if (explicit) {
    throw new Error(
      `Invalid schedule for autonomous job${job.id ? ` "${job.id}"` : ''}: ${explicit}`
    );
  }
  return null;
}

const JOB_DEFER_MS = 60 * 1000;

/** Arm a job's one-shot timer. A one-shot is gone once it fires, so a handler that throws must leave a replacement behind. */
function armJobTimer(jobId, delayMs, description, handler = () => executeScheduledJob(jobId)) {
  scheduleEvent({
    id: `job:${jobId}`,
    type: 'once',
    delayMs,
    handler: async () => {
      try {
        await handler();
      } catch (err) {
        // Recompute from the stored lastRun instead of re-running: the throw may have come after the job's work.
        if (isDaemonRunning()) armJobTimer(jobId, JOB_DEFER_MS, 'Autonomous job: schedule recovery', () => registerSingleJobSchedule(jobId));
        throw err;
      }
    },
    metadata: { description, jobId }
  });
}

/**
 * Whether an enabled maintenance job is more than one interval overdue (or has
 * never run). Used when toggling a maintenance job on so its first run fires
 * promptly on the scheduler's next tick instead of waiting a full interval
 * (for example, a daily 05:00 job with `lastRun: null` enabled at 06:00).
 */
export function isOverdueMaintenanceJob(job, now = Date.now()) {
  if (!job?.maintenance || !job.enabled) return false;
  if (!Number.isFinite(job.intervalMs) || job.intervalMs <= 0) return false;
  if (!job.lastRun) return true;
  const lastRunMs = Date.parse(job.lastRun);
  if (!Number.isFinite(lastRunMs)) return true;
  return now - lastRunMs > job.intervalMs;
}

/**
 * Register a single autonomous job as a one-shot scheduled event.
 * After execution, re-registers for the next fire time.
 */
export async function registerSingleJobSchedule(jobId, { onEnable = false } = {}) {
  if (!isDaemonRunning()) return;
  const job = await getJob(jobId);
  if (!job || !job.enabled) {
    cancelEvent(`job:${jobId}`);
    return;
  }

  const timezone = await getUserTimezone();
  const nextFire = computeNextJobFireTime(job, timezone);
  // An on-demand job stays enabled (so POST /jobs/:id/trigger still runs it)
  // but arms no timer. Cancel any timer left over from a previous cadence.
  if (nextFire == null) {
    cancelEvent(`job:${jobId}`);
    return;
  }
  const delayMs = onEnable && isOverdueMaintenanceJob(job)
    ? 1000
    : Math.max(nextFire - Date.now(), 1000);

  armJobTimer(jobId, delayMs, `Autonomous job: ${job.name}`);
}

// Track jobs currently being spawned (between task:ready emit and agent registration)
// to prevent duplicate spawns when timers overlap or fire during spawn
const spawningJobIds = new Set();
const spawningJobTimeouts = new Map();

// Shared synchronous daily-action reservations (#984). The budget gate in
// executeScheduledJob reads recorded usage + spawningJobIds + running autonomous
// agents — but there are awaits between a job passing that gate and being
// counted by spawningJobIds (agent jobs) or recordDomainUsage (script/shell
// jobs). Two jobs coming due in the SAME event-loop tick could therefore both
// clear a `maxActionsPerDay == 1` gate before either was counted, nudging a soft
// daily cap by one. This counter is incremented the instant a job is admitted to
// fire — synchronously, before any further await — and included in the gate's
// in-flight term, so a same-tick sibling sees the reservation and is withheld.
// It's released the moment the job is handed off to spawningJobIds /
// recordDomainUsage or hits any exit path (a `finally` plus the agent handoff
// cover every path, so the two counters never double-count the same job).
// Test-only observability: lets the concurrency test assert the reservation
// counter settles back to zero after a tick (no leak across any exit path).
export function getScheduledActionReservations() {
  return pendingCosActionReservations();
}

function addSpawningJob(jobId) {
  spawningJobIds.add(jobId);
  // Auto-clear after 5 minutes if spawn never completes, and re-register the timer
  if (spawningJobTimeouts.has(jobId)) clearTimeout(spawningJobTimeouts.get(jobId));
  spawningJobTimeouts.set(jobId, setTimeout(() => {
    spawningJobIds.delete(jobId);
    spawningJobTimeouts.delete(jobId);
    emitLog('warn', `Job ${jobId} spawning timed out after 5m, re-registering schedule`, { jobId });
    registerSingleJobSchedule(jobId).catch(err =>
      console.error(`❌ Failed to re-register job schedule after spawn timeout for ${jobId}: ${err.message}`)
    );
  }, 5 * 60 * 1000).unref?.());
}

/**
 * Whether this custom job already has a fire in flight — an agent registered and
 * running, or one handed to `spawningJobIds` whose agent has not registered yet.
 *
 * Exported because a scheduled step asks the same question before queuing a job
 * (`scheduledStepInvoke.js`), and asking only the running-agent half of it — which
 * is all a caller outside this module can see, since `spawningJobIds` is
 * process-local — leaves the whole spawn window open to a double-queue.
 */
export function isJobFireInFlight(jobId, state) {
  if (spawningJobIds.has(jobId)) return true;
  return Object.values(state?.agents || {})
    .some((agent) => agent?.status === 'running' && agent?.metadata?.jobId === jobId);
}

export function clearSpawningJob(jobId, { spawned = false } = {}) {
  if (spawned) releaseClaimWorkflowAuditReservation(jobId);
  spawningJobIds.delete(jobId);
  const timeout = spawningJobTimeouts.get(jobId);
  if (timeout) {
    clearTimeout(timeout);
    spawningJobTimeouts.delete(jobId);
  }
}

/**
 * Re-arm a job whose task:ready dispatch did not produce an agent. lastRun is
 * only advanced by job:spawned, so re-registering here would compute a past-due
 * fire time and re-fire every second.
 *  - 'held': a transient dispatch hold (runner down, capacity, maintenance...);
 *    keep the occurrence and retry on the 60s defer.
 *  - a real spawn error that names a transient network/DNS failure: no agent ever
 *    started, so no model was reached or billed. Retry on the 5m → 15m → 30m ladder
 *    (never past the job's own next natural fire) with the failure alert withheld
 *    until the ladder is exhausted.
 *  - anything else: record an incident and a skip so the job re-arms at its
 *    next real period, like a generation failure.
 */
export async function handleJobSpawnFailed(jobId, reason, error = null) {
  clearSpawningJob(jobId);
  if (reason === 'held') {
    emitLog('debug', `Job spawn held, retrying in 60s: ${jobId}`, { jobId });
    armJobTimer(jobId, JOB_DEFER_MS, 'Autonomous job (dispatch held)');
    return;
  }
  if (await scheduleUnreachableRetry(jobId, error)) return;
  emitLog('warn', `Job spawn failed, re-arming at next period: ${jobId}`, { jobId });
  await reportJobFailure(jobId, error || 'Agent spawn failed');
  await setJobUnreachableRetryStep(jobId, 0).catch(err =>
    console.error(`❌ Failed to reset unreachable retry step for ${jobId}: ${err.message}`)
  );
  await recordJobGateSkip(jobId).catch(err =>
    console.error(`❌ Failed to record failure-skip for ${jobId}: ${err.message}`)
  );
  await registerSingleJobSchedule(jobId);
}

/** Record a deduplicated incident; never lets an incident-store failure break the scheduler. */
async function reportJobFailure(jobId, error, { remedy = null, link = null } = {}) {
  const job = await getJob(jobId).catch(() => null);
  const { recordJobFailureIncident } = await loadIncidents();
  await recordJobFailureIncident(jobId, error, { job, remedy, link }).catch(err =>
    console.error(`❌ Failed to record incident for ${jobId}: ${err.message}`)
  );
}

/** A green run closes the job's open incidents; an incident-store failure never breaks the scheduler. */
async function resolveJobIncidentsSafely(jobId) {
  const { resolveJobIncidents } = await loadIncidents();
  await resolveJobIncidents(jobId).catch(err =>
    console.error(`❌ Failed to resolve incidents for ${jobId}: ${err.message}`)
  );
}

/**
 * Arm the next rung of the zero-spend unreachable ladder. Returns true when a retry was scheduled
 * (the caller must then record nothing: the interim failure is suppressed), false when this failure
 * is not eligible, the ladder is exhausted, or the retry would reach the next natural occurrence.
 */
async function scheduleUnreachableRetry(jobId, error, { verifiedUnreachable = false } = {}) {
  const { isUnreachableError, nextUnreachableRetryDelayMs } = await loadIncidentRules();
  if (!verifiedUnreachable && !isUnreachableError(error)) return false;
  const job = await getJob(jobId);
  if (!job?.enabled) return false;
  const now = Date.now();
  const timezone = await getUserTimezone();
  // lastRun only advances on a spawn, so project the next occurrence from now, exactly where a skip would put it.
  const nextNaturalFireAt = computeNextJobFireTime({ ...job, lastRun: new Date(now).toISOString() }, timezone);
  // On-demand jobs have no recurrence to protect, and no retry is owed for them.
  if (nextNaturalFireAt == null) return false;
  const step = Number.isInteger(job.unreachableRetryStep) ? job.unreachableRetryStep : 0;
  const delayMs = nextUnreachableRetryDelayMs(step, { now, nextNaturalFireAt });
  if (delayMs == null) return false;
  await setJobUnreachableRetryStep(jobId, step + 1);
  emitLog('info', `Job ${job.name} unreachable before any model call, retry ${step + 1}/3 in ${formatDuration(delayMs)}`, { jobId, retryStep: step + 1 });
  armJobTimer(jobId, delayMs, `Autonomous job (unreachable retry ${step + 1}/3)`);
  return true;
}

// True only when the read succeeded and found no briefing: an unreadable reports
// directory is unknown, not "nothing saved", so it never records a failure.
async function briefingMissingToday(agent) {
  const { getTodaysBriefing } = await import('./cosReports.js');
  return getTodaysBriefing({ startedAt: agent.startedAt }).then(briefing => !briefing, err => {
    console.log(`📋 Daily briefing check skipped: ${err.message}`);
    return false;
  });
}

/** A finished agent run for a scheduled job feeds the incident ledger: failure dedupes, success resolves. */
export async function handleJobAgentCompleted(agent) {
  const jobId = agent?.metadata?.jobId;
  if (!jobId || !agent?.metadata?.autonomousJob) return;
  if (agent.result?.success === true) {
    // A green Daily Briefing run that saved nothing is a failed run for the user.
    if (jobId === 'job-daily-briefing' && await briefingMissingToday(agent)) {
      await reportJobFailure(jobId, 'Daily Briefing finished without saving a briefing');
      return;
    }
    await resolveJobIncidentsSafely(jobId);
    return;
  }
  const error = agent.result?.error || agent.result?.errorAnalysis?.message;
  if (error) await reportJobFailure(jobId, error);
}

/**
 * Execute a scheduled autonomous job and re-register its timer.
 */
export async function executeScheduledJob(jobId) {
  if (maintenance.held()) {
    armJobTimer(jobId, JOB_DEFER_MS, 'Maintenance hold');
    return;
  }
  if (!isDaemonRunning()) return;

  const paused = (await loadState()).paused || false;
  if (paused) {
    // Keep the due occurrence for resume. Re-registering from a past-due lastRun would re-fire every second.
    armJobTimer(jobId, JOB_DEFER_MS, 'Autonomous job (CoS paused)');
    return;
  }

  const job = await getJob(jobId);
  if (!job || !job.enabled) return;

  let state = await loadState();
  if (!state.config.autonomousJobsEnabled) {
    // Check again so it fires when re-enabled; same past-due reason as the pause above.
    armJobTimer(jobId, JOB_DEFER_MS, 'Autonomous job (scheduled jobs off)');
    return;
  }

  // Per-domain CoS auto-run gate: a SCHEDULED job firing automatically is an
  // autonomous action, so off/dry-run withhold it (dry-run logs what it would
  // have run). Manual triggers run through POST /jobs/:id/trigger (which calls
  // the spawn/execute helpers directly), not this scheduled path, so explicit
  // user intent is unaffected. Record a skip first (advances
  // lastRun without incrementing runCount, exactly like the gate-skip path) so
  // re-registration computes a FUTURE fire time — re-registering a past-due job
  // with stale lastRun would refire every second (the same 1s-loop the spawn
  // branch's comment warns about).
  let cosAutonomyMode = getDomainMode(state.config, 'cos');

  // Daily CoS budget (#711): a scheduled job firing is one autonomous action, so
  // once today's actions/minutes cap is hit, withhold it like `off` (and skip the
  // dry-run "would fire" log — over budget means stop, not narrate). The action
  // check counts in-flight autonomous runs too (recorded usage lags behind spawn),
  // so concurrent scheduled jobs can't slip past a small cap. Same gate-skip
  // bookkeeping below advances lastRun so re-registration is future-dated.
  let cosBudget = await getDomainBudgetStatus('cos');
  if (cosAutonomyMode !== 'off') {
    let overBudget = false;
    if (cosBudget.exceeded === 'minutes') {
      overBudget = true;
    } else if (cosBudget.budget?.maxActionsPerDay != null) {
      // In-flight = autonomous agents already running PLUS jobs admitted this
      // tick whose agent hasn't registered yet (`spawningJobIds`) PLUS jobs
      // admitted-to-fire this tick but not yet handed off to `spawningJobIds`
      // or recorded usage (the shared action reservations, #984). The reservation
      // term closes the same-tick window: two jobs coming due in one event-loop
      // tick used to each clear this gate before either was counted, because an
      // agent job reserves `spawningJobIds` only after later awaits and an inline
      // script/shell job records usage only post-execution. The reservation is
      // bumped synchronously the instant a job is admitted (below), so a same-tick
      // sibling reading this gate sees it and is correctly withheld.
      const runningAutonomous = Object.values(state.agents).filter(
        (a) => a.status === 'running' && a.metadata?.taskType && a.metadata.taskType !== 'user'
      ).length;
      const inFlight = runningAutonomous + spawningJobIds.size + pendingCosActionReservations();
      if (remainingActionBudget(cosBudget.budget, cosBudget.usage, inFlight) < 1) overBudget = true;
    }
    if (overBudget) {
      emitLog('info', `CoS auto-run paused — daily ${cosBudget.exceeded || 'actions'} budget reached, withholding scheduled job: ${job.name}`, { jobId, domainBudget: 'cos', exceeded: cosBudget.exceeded || 'actions' });
      cosAutonomyMode = 'off';
    }
  }

  if (cosAutonomyMode !== 'execute') {
    if (cosAutonomyMode === 'dry-run') {
      emitLog('info', `[dry-run] CoS auto-run would fire scheduled job: ${job.name}`, { jobId, domainAutonomy: 'cos' });
    }
    await recordJobGateSkip(jobId).catch(err =>
      console.error(`❌ Failed to record autonomy-skip for ${jobId}: ${err.message}`)
    );
    await registerSingleJobSchedule(jobId);
    return;
  }

  // Pre-dispatch validation: a job whose pinned provider, app repo or command is
  // unusable would otherwise build a task, take a slot and fail in spawn every period.
  // Advance like a gate skip and raise one deduplicated incident instead.
  const { runJobPreflight } = await loadPreflight();
  const preflight = await runJobPreflight(job);
  if (!preflight.ok) {
    if (job.lastStatus !== 'blocked_config' || job.lastStatusReason !== preflight.reason) {
      emitLog('warn', `Job ${job.name} blocked by configuration: ${preflight.reason}`, { jobId, blocked: 'config' });
    }
    const configArgs = preflight.code ? [preflight.code] : [];
    await recordJobBlockedConfig(jobId, preflight.reason, ...configArgs).catch(err =>
      console.error(`❌ Failed to record blocked_config for ${jobId}: ${err.message}`)
    );
    await reportJobFailure(jobId, preflight.code ? preflight.reason : `Configuration blocked: ${preflight.reason}`, {
      remedy: preflight.remedy || preflight.reason, link: preflight.link,
    });
    await registerSingleJobSchedule(jobId);
    return;
  }
  // Ordinary preflight blocks clear at preflight. A typed runtime block is
  // not cleared merely because the setting is present; the job must succeed.
  if (job.lastStatus === 'blocked_config' && !job.lastStatusCode) {
    await clearJobBlockedConfig(jobId).catch(err =>
      console.error(`❌ Failed to clear blocked_config for ${jobId}: ${err.message}`)
    );
  }

  // Admitted to fire: reserve one daily action SYNCHRONOUSLY, before any further
  // await (#984). The budget gate above read the shared reservation count, and
  // there is no `await` between that read and this increment — so "read gate →
  // reserve" is an atomic critical section. Two jobs coming due in the same tick
  // serialize on it: the first reads remaining≥1 and reserves; the second reads
  // the reservation and is withheld. The reservation is handed off to
  // `spawningJobIds` (agent jobs) or recorded usage (script/shell jobs) the
  // moment either takes over the in-flight accounting, and the `finally`
  // releases it on every non-firing exit path (already-spawning, already-running,
  // capacity-defer, gate-skip, spawn failure). `releaseReservation` is idempotent
  // so the explicit handoff release and the `finally` can both fire harmlessly.
  //
  // Preflight and clearJobBlockedConfig awaited since `state`/`cosBudget` were read, so a sibling
  // may have spawned or recorded usage meanwhile: re-read both with no await before the reserve.
  if (!isDaemonRunning()) return;
  state = await loadState();
  cosBudget = await getDomainBudgetStatus('cos');
  const actionReservation = acquireCosActionReservation({
    budget: cosBudget.budget,
    usage: cosBudget.usage,
    inFlight: Object.values(state.agents).filter(
      (agent) => agent.status === 'running' && agent.metadata?.taskType && agent.metadata.taskType !== 'user'
    ).length + spawningJobIds.size,
    reservationId: `scheduled-job:${jobId}`,
  });
  if (!actionReservation.ok) {
    await recordJobGateSkip(jobId).catch((err) =>
      console.error(`❌ Failed to record budget-skip for ${jobId}: ${err.message}`)
    );
    await registerSingleJobSchedule(jobId);
    return;
  }
  const releaseReservation = actionReservation.release;

  try {
    // Script jobs and shell jobs execute directly without spawning an AI agent —
    // so they never reach completeAgent's budget tally. Record them against the CoS
    // daily budget (#711) here on success, since a fired scheduled job is exactly
    // the autonomous action the gate above withholds when over budget.
    if (isScriptJob(job)) {
      const startedAt = Date.now();
      let scriptError = null;
      const scriptOk = await executeScriptJob(job).then(() => true, err => {
        if (isMaintenanceHold(err)) return null;
        emitLog('error', `Script job failed: ${job.name} - ${err.message}`, { jobId: job.id });
        scriptError = err;
        return false;
      });
      if (scriptOk === null) {
        armJobTimer(jobId, JOB_DEFER_MS, 'Maintenance hold');
        return;
      }
      // Count the fired attempt against the budget whether it succeeded or failed —
      // a failing/looping scheduled job still consumes autonomous work + wall-clock,
      // and must not be able to bypass the daily cap.
      await recordDomainUsage('cos', { actions: 1, ms: Date.now() - startedAt })
        .catch(err => console.error(`❌ Failed to record CoS budget usage for script job ${job.id}: ${err.message}`));
      releaseReservation(); // recorded usage now owns the in-flight count for this action
      if (scriptOk) {
        emitLog('info', `Script job executed: ${job.name}`, { jobId: job.id });
        await resolveJobIncidentsSafely(jobId);
      } else {
        const recovery = classifyScriptRecovery(job, scriptError);
        if (recovery.block) {
          const { reason, code } = recovery.block;
          await recordJobBlockedConfig(jobId, reason, code).catch(err =>
            console.error(`❌ Failed to record script config hold for ${jobId}: ${err.message}`)
          );
          await reportJobFailure(jobId, reason, recovery.block);
          await registerSingleJobSchedule(jobId);
          return;
        }
        if (recovery.retryable
          && await scheduleUnreachableRetry(jobId, scriptError.message, { verifiedUnreachable: true })) return;
        if (job.unreachableRetryStep) {
          await setJobUnreachableRetryStep(jobId, 0).catch(err =>
            console.error(`❌ Failed to reset unreachable retry step for ${jobId}: ${err.message}`)
          );
        }
        await reportJobFailure(jobId, scriptError?.message || 'Script job failed');
        await recordJobGateSkip(jobId).catch(err =>
          console.error(`❌ Failed to record failure-skip for ${jobId}: ${err.message}`)
        );
      }
    } else if (isShellJob(job)) {
      const startedAt = Date.now();
      let shellError = null;
      const shellOk = await executeShellJob(job).then(() => true, err => {
        if (isMaintenanceHold(err)) return null;
        emitLog('error', `Shell job failed: ${job.name} - ${err.message}`, { jobId: job.id });
        shellError = err.message;
        return false;
      });
      if (shellOk === null) {
        armJobTimer(jobId, JOB_DEFER_MS, 'Maintenance hold');
        return;
      }
      await recordDomainUsage('cos', { actions: 1, ms: Date.now() - startedAt })
        .catch(err => console.error(`❌ Failed to record CoS budget usage for shell job ${job.id}: ${err.message}`));
      releaseReservation(); // recorded usage now owns the in-flight count for this action
      if (shellOk) {
        emitLog('info', `Shell job executed: ${job.name}`, { jobId: job.id });
        await resolveJobIncidentsSafely(jobId);
      } else {
        await reportJobFailure(jobId, shellError || 'Shell job failed');
        await recordJobGateSkip(jobId).catch(err =>
          console.error(`❌ Failed to record failure-skip for ${jobId}: ${err.message}`)
        );
      }
    } else {
      if (isJobFireInFlight(jobId, state)) {
        emitLog('debug', `Job ${job.name} skipped - a fire is already in flight`, { jobId });
        // A fire still spawning re-arms itself from job:spawned / job:spawn-failed once it settles, and re-arming
        // here with its stale lastRun would loop every second. A running agent re-armed when it spawned, and this
        // timer is that arm: skip the overlapped occurrence and arm the next one, or the schedule ends here.
        if (!spawningJobIds.has(jobId)) {
          await recordJobGateSkip(jobId);
          await registerSingleJobSchedule(jobId);
        }
        return;
      }

      // Check capacity before spawning an agent
      const runningAgents = Object.values(state.agents).filter(a => a.status === 'running').length + spawningJobIds.size;
      if (runningAgents >= state.config.maxConcurrentAgents) {
        emitLog('debug', `Job ${job.name} deferred - no agent slots`, { jobId });
        // Retry in 60s
        armJobTimer(jobId, JOB_DEFER_MS, `Autonomous job: ${job.name} (retry)`);
        return;
      }

      // Run gate check — skip LLM if precondition not met
      // Gate errors fail-open (run the job) to avoid silently dropping scheduled work
      let gateResult;
      try {
        gateResult = await checkJobGate(jobId);
      } catch (gateErr) {
        emitLog('warn', `Job ${job.name} gate error, failing open: ${gateErr?.message || gateErr}`, { jobId });
        gateResult = { shouldRun: true, reason: 'Gate error — failing open' };
      }
      if (!gateResult.shouldRun) {
        emitLog('debug', `Job ${job.name} gate skipped: ${gateResult.reason}`, { jobId, gate: gateResult });
        // Update lastRun so the job reschedules at its normal interval, but don't increment runCount
        await recordJobGateSkip(jobId).catch(err =>
          console.error(`❌ Failed to record gate-skip for ${jobId}: ${err.message}`)
        );
        await registerSingleJobSchedule(jobId);
        return;
      }
      if (hasGate(jobId)) {
        emitLog('info', `Job ${job.name} gate passed: ${gateResult.reason}`, { jobId, gate: gateResult });
      }

      // Mark as spawning before emitting task:ready to prevent races
      addSpawningJob(jobId);
      releaseReservation(); // spawningJobIds now owns the in-flight count for this action
      try {
        const task = await generateTaskFromJob(job);
        emitLog('info', `Autonomous job firing: ${job.name}`, { jobId, category: job.category });
        cosEvents.emit('task:ready', task);
        // Don't re-register timer here — lastRun hasn't been updated yet, so
        // computeNextJobFireTime would return a past-due time and the timer would
        // fire in 1s, creating a rapid re-fire loop. The job:spawned handler
        // re-registers after recordJobExecution updates lastRun.
        return;
      } catch (err) {
        clearSpawningJob(jobId);
        // Configuration/refusal holds are expected, not incidents for the
        // error-driven investigator. Keep the next normal occurrence armed.
        if (err?.status === 400 || err?.status === 409) {
          emitLog('info', `Autonomous job withheld: ${job.name} - ${err.message}`, { jobId, category: job.category });
        } else {
          emitLog('error', `Failed to fire autonomous job: ${job.name} - ${err?.message || err}`, { jobId, category: job.category });
          await reportJobFailure(jobId, err?.message || 'Failed to generate job task');
        }
        await recordJobGateSkip(jobId).catch(skipErr =>
          console.error(`❌ Failed to record failure-skip for ${jobId}: ${skipErr.message}`)
        );
      }
    }

    // Re-register for next fire time (script/shell jobs, early returns, and error paths)
    await registerSingleJobSchedule(jobId);
  } finally {
    // Catch-all: release on every exit path that didn't hand the reservation off
    // (already-spawning / already-running / capacity-defer / gate-skip /
    // generation+spawn failure). Idempotent, so a path that already handed off is
    // a no-op here.
    releaseReservation();
  }
}

/**
 * Register all enabled autonomous jobs as individual one-shot scheduled events.
 */
export async function registerJobSchedules() {
  const jobs = await getEnabledJobs();

  for (const job of jobs) {
    // One bad job must not abort the rest or CoS daemon startup.
    try {
      await registerSingleJobSchedule(job.id);
    } catch (err) {
      emitLog('warn', `⚠️ Failed to register schedule for job ${job.id}: ${err.message}`);
    }
  }

  if (jobs.length > 0) {
    emitLog('info', `📅 Registered ${jobs.length} autonomous job schedule(s)`);
  }
}

/**
 * Cancel all autonomous job scheduled events.
 */
export async function unregisterJobSchedules() {
  const jobs = await getAllJobs();

  for (const job of jobs) {
    cancelEvent(`job:${job.id}`);
  }
  // Stopped daemon: a pending spawn-timeout must not re-arm schedules later.
  for (const timeout of spawningJobTimeouts.values()) clearTimeout(timeout);
  spawningJobTimeouts.clear();
  spawningJobIds.clear();
}

// Cap for the "nothing scheduled" fallback delay.
const MAX_CHECK_INTERVAL = 60 * 60 * 1000;
// Retry cadence when getUpcomingTasks' inputs (app inventory/override/
// readiness reads) are unavailable — short enough that a transient outage
// self-heals well inside a cron minute, per #7527.
const IMPROVEMENT_CHECK_RETRY_MS = 15 * 1000;

// Transition-based logging: log once when the input read starts failing and
// once when it recovers, not on every 15s retry — a persistent outage would
// otherwise flood the log every 15s.
let improvementCheckInputUnavailable = false;

/**
 * The improvement-check one-shot handler — shared by every arm of the
 * 'cos-improvement-check' event, whether the delay came from a normal
 * calculation or the input-unavailable retry below. Queues eligible
 * improvement work, then re-arms via scheduleNextImprovementCheck().
 *
 * This is a 'once' event — the eventScheduler does NOT auto-reschedule it,
 * so the handler must re-arm itself. Re-arm in `finally` so a throw in the
 * body (loadState / getCosTasks / queueEligibleImprovementTasks) can't
 * permanently halt the improvement cadence until a process restart.
 * scheduleNextImprovementCheck() never throws (its own getUpcomingTasks call
 * is caught internally) — a naive throw from here would otherwise leave this
 * fired 'once' event deactivated with no replacement registered.
 */
async function runImprovementCheckOnce() {
  if (!isDaemonRunning()) return;
  try {
    await queueDueImprovements();
  } finally {
    await scheduleNextImprovementCheck();
  }
}

async function queueDueImprovements() {
  const state = await loadState();
  // Gate on the CoS auto-run domain (see canQueueImprovementTasks): off/
  // dry-run are planning postures that withhold the COS-TASKS.md mutation.
  if (state.paused || !canQueueImprovementTasks(state)) return;
  const cosTaskData = await getCosTasks();
  const { queueEligibleImprovementTasks } = await import('./cosImprovementTasks.js');
  await queueEligibleImprovementTasks(state, cosTaskData);
  cosEvents.emit('cos:dequeue-requested');
}

/**
 * Start tasks that were waiting for a finished task, instead of leaving them to
 * the hourly check. Does nothing unless an enabled task names the finished
 * task's type in `runAfter`. The armed improvement check keeps its deadline.
 */
export async function queueDependentsOfFinishedTask(task) {
  const taskType = improvementTaskType(task);
  if (!taskType) return;
  const { loadSchedule } = await import('../taskSchedule.js');
  const { tasks } = await loadSchedule();
  if (!Object.values(tasks).some(config => config.enabled && config.runAfter?.includes(taskType))) return;
  await queueDueImprovements();
}

/**
 * Schedule a one-shot timer for the next due improvement task.
 * When it fires, queues eligible improvement tasks and re-schedules.
 *
 * Called from three places (cos.js boot, the 'schedule:changed' handler, and
 * this same re-arm from runImprovementCheckOnce's `finally`) — every one of
 * them must end up with exactly one 'cos-improvement-check' timer armed, so
 * this function never throws. When getUpcomingTasks' inputs are unavailable
 * it arms a short retry instead of propagating (#7527).
 */
export async function scheduleNextImprovementCheck() {
  if (!isDaemonRunning()) return;

  const taskSchedule = await import('../taskSchedule.js');
  const now = Date.now();
  let delayMs;
  let description;
  let upcoming;

  try {
    // Pull a wider list so a perpetually-"ready" weekly task can't mask an upcoming
    // cron boundary. We sort by status (ready first), so 1-element peeks always miss
    // the cron slot when anything else is ready.
    upcoming = await taskSchedule.getUpcomingTasks(50);
  } catch (err) {
    // An app inventory/override/readiness read failed — the calculation is
    // UNAVAILABLE, not "nothing scheduled". Falling back to the 1h default
    // here could sleep through a cron minute a healthy read would have
    // caught, so arm a short retry and let the next attempt recompute the
    // real deadline once the input recovers.
    if (!improvementCheckInputUnavailable) {
      improvementCheckInputUnavailable = true;
      console.error(`❌ Upcoming-tasks calculation unavailable, retrying in 15s: ${err?.message || err}`);
    }

    // Don't let the retry push out an earlier deadline this same event is
    // already armed for (e.g. a cron boundary a prior successful calculation
    // found) — arm the sooner of "now + retry delay" and that deadline.
    const existing = getScheduledEvent('cos-improvement-check');
    const existingDelay = existing?.active && Number.isFinite(existing.nextRunAt)
      ? existing.nextRunAt - now
      : null;
    delayMs = existingDelay !== null && existingDelay > 0
      ? Math.min(existingDelay, IMPROVEMENT_CHECK_RETRY_MS)
      : IMPROVEMENT_CHECK_RETRY_MS;

    scheduleEvent({
      id: 'cos-improvement-check',
      type: 'once',
      delayMs: Math.max(delayMs, 1000),
      handler: runImprovementCheckOnce,
      metadata: { description: 'Improvement check retry (upcoming-tasks unavailable)' }
    });
    return;
  }

  if (improvementCheckInputUnavailable) {
    improvementCheckInputUnavailable = false;
    console.log('✅ Upcoming-tasks calculation recovered');
  }

  // Default: check again in 1 hour if nothing scheduled
  // Cap at 1 hour as a fallback for work whose next boundary is not known;
  // getUpcomingTasks also includes per-app cron overrides.
  delayMs = MAX_CHECK_INTERVAL;
  description = 'Periodic improvement check (1h)';

  // Keep future app deadlines even when another app makes the same task ready.
  // Ready tasks don't gate the delay — they'll be queued on whatever the next check
  // ends up being. Cron tasks DO gate the delay, because their firing window is a
  // single minute; missing it pushes the next attempt out by a full period.
  const nextScheduled = upcoming
    .map(t => ({ ...t, eligibleIn: t.nextScheduledAt > now
      ? t.nextScheduledAt - now
      : t.status === 'scheduled' ? t.eligibleIn : 0 }))
    .filter(t => t.eligibleIn > 0)
    .sort((a, b) => a.eligibleIn - b.eligibleIn)[0];

  if (nextScheduled && nextScheduled.eligibleIn < MAX_CHECK_INTERVAL) {
    delayMs = nextScheduled.eligibleIn;
    description = `Next improvement: ${nextScheduled.taskType} in ${formatDuration(delayMs)}`;
  } else if (nextScheduled) {
    description = `Next improvement: ${nextScheduled.taskType} in ${nextScheduled.eligibleInFormatted} (capped at 1h)`;
  }

  scheduleEvent({
    id: 'cos-improvement-check',
    type: 'once',
    delayMs: Math.max(delayMs, 1000),
    handler: runImprovementCheckOnce,
    metadata: { description }
  });
}
