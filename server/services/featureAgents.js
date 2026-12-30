/**
 * Feature Agents Service
 *
 * Manages persistent AI developer personas that own and iterate on
 * specific features of managed apps. Each agent works in a dedicated
 * git worktree/branch and runs on a schedule.
 */

import { withBackupAssetPublication } from '../lib/backupSnapshotBoundary.js';

import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { v4 as uuidv4 } from '../lib/uuid.js';
import { pathWithin } from '../../lib/pathWithin.js';
import { cosEvents } from './cos/cosEvents.js';
import { ensureDir, expandHome, PATHS, readJSONFile, atomicWrite, rmGuarded } from '../lib/fileUtils.js';
import { createMutex } from '../lib/asyncMutex.js';
import { isPlainObject } from '../lib/objects.js';
import { isTruthyMeta } from '../lib/metadataFlags.js';
import { sanitizeTaskMetadata } from '../lib/cos/cosTaskMetadata.js';
import { REVIEWER_OVERRIDE_KEYS } from '../lib/reviewerVocabulary.js';
import { resolveManualTaskRunShape } from '../lib/prDisposition.js';
import { ServerError } from '../lib/errorHandler.js';
import { WORKSPACES } from '../lib/ui/copyGlossary.js';
import { isQueuedContinuation } from '../lib/agent/agentOutcome.js';
import { isInQuietHours, nextQuietHoursEnd, quietHoursCoverWeek } from '../lib/agent/featureAgentQuietHours.js';
import { getAppById } from './apps.js';
import { isRepo } from './git/status.js';
import { parseCronToNextRun } from './eventScheduler.js';
import { getUserTimezone } from './userTimezone.js';
const DATA_DIR = PATHS.cos;
const FA_FILE = join(DATA_DIR, 'feature-agents.json');
const FA_DIR = join(DATA_DIR, 'feature-agents');
const withStoreLock = createMutex();
const agentLocks = new Map();
const pendingTaskToAgentId = new Map();

// Run history for one agent. `id` can arrive from a URL param, so the join
// throws instead of letting a `..` segment reach a directory outside FA_DIR.
const featureAgentRunDir = (id) => pathWithin(FA_DIR, id, 'runs');

/**
 * Serialize lifecycle operations targeting the same feature agent without
 * blocking unrelated agents. Idle entries are removed once all waiters settle.
 *
 * Lock ordering invariant: always acquire `withAgentLock` -> `withBackupAssetPublication` -> `withStoreLock`.
 * Never acquire `withAgentLock` inside `withStoreLock`.
 */
async function withAgentLock(id, fn) {
  let entry = agentLocks.get(id);
  if (!entry) {
    entry = { mutex: createMutex(), pending: 0 };
    agentLocks.set(id, entry);
  }
  entry.pending += 1;
  try {
    return await entry.mutex(fn);
  } finally {
    entry.pending -= 1;
    if (entry.pending === 0 && agentLocks.get(id) === entry) {
      agentLocks.delete(id);
    }
  }
}

const withStoreMutation = (fn) => withBackupAssetPublication(() => withStoreLock(fn));

function clearPendingTaskIndexForAgent(agentId, taskId) {
  if (taskId && pendingTaskToAgentId.get(taskId) === agentId) {
    pendingTaskToAgentId.delete(taskId);
    return;
  }
  for (const [key, mappedAgentId] of pendingTaskToAgentId.entries()) {
    if (mappedAgentId === agentId) pendingTaskToAgentId.delete(key);
  }
}

export function _getFeatureAgentLockCountForTests() {
  return agentLocks.size;
}

// Event name prefix
const EVT = 'feature-agent';

// Clients match on `id` and refetch. Every `currentAgentId` write announces itself
// here, except a finished run, which announces `run-complete`.
const emitStatus = ({ id, status, name }) => cosEvents.emit(`${EVT}:status`, { id, status, name });

/**
 * Read the feature agents data file
 */
async function readData() {
  const data = await readJSONFile(FA_FILE, { version: 1, lastUpdated: new Date().toISOString(), agents: [] }, { strict: true });
  return data;
}

/**
 * Write the feature agents data file (atomic temp+rename)
 */
async function writeData(data) {
  await ensureDir(DATA_DIR);
  data.lastUpdated = new Date().toISOString();
  await atomicWrite(FA_FILE, data);
  for (const id of nextCronByAgent.keys()) {
    if (!data.agents.some(agent => agent.id === id && agent.schedule?.mode === 'cron')) nextCronByAgent.delete(id);
  }
  await rearmFeatureAgentWake(data.agents);
}

/**
 * Get all feature agents
 */
export async function getAllFeatureAgents() {
  const data = await readData();
  return data.agents;
}

/**
 * Get a single feature agent by ID
 */
export async function getFeatureAgent(id) {
  const data = await readData();
  return data.agents.find(a => a.id === id) || null;
}

// A Feature Agent's PR policy and reviewer override use the same keys and
// normalizers as a scheduled task's `taskMetadata`, so its runs and the shared
// reviewer controls speak one vocabulary. Absent keys inherit the app's
// "After opening PR" default and the Code Review Defaults.
const REVIEW_KEYS = ['prCompletion', ...REVIEWER_OVERRIDE_KEYS];

function sanitizeFeatureAgentReview(raw) {
  const clean = sanitizeTaskMetadata(raw) || {};
  return Object.fromEntries(REVIEW_KEYS.filter(key => key in clean).map(key => [key, clean[key]]));
}

const withSanitizedReview = (input) => ('review' in input ? { ...input, review: sanitizeFeatureAgentReview(input.review) } : input);

async function scheduleWithTimezone(schedule) {
  if (!schedule.timezone && (schedule.mode === 'cron' || schedule.quietHours?.length)) {
    return { ...schedule, timezone: await getUserTimezone() };
  }
  return schedule;
}

/**
 * Create a new feature agent
 */
export async function createFeatureAgent({ startOnCreate, ...rawInput }) {
  const input = withSanitizedReview(rawInput);
  const schedule = input.schedule ? await scheduleWithTimezone(input.schedule) : undefined;
  const created = await withStoreMutation(async () => {
    const data = await readData();
    const id = `fa-${uuidv4().slice(0, 8)}`;
    const now = new Date().toISOString();
    const agent = {
      id,
      ...input,
      ...(schedule && { schedule }),
      status: 'draft',
      lastRunAt: null,
      runCount: 0,
      currentAgentId: null,
      createdAt: now,
      updatedAt: now
    };

    data.agents.push(agent);
    await writeData(data);
    console.log(`🤖 Feature agent created (${id})`);
    cosEvents.emit(`${EVT}:status`, { id, status: 'draft', name: agent.name });
    return agent;
  });
  if (!startOnCreate || created.autonomyLevel === 'standby') return created;

  // Keep the saved draft if checking the workflow prerequisites fails, so Start can retry
  // on the same agent rather than a second Create producing a duplicate.
  return activateFeatureAgent(created.id).catch(err => ({
    ...created, startError: err.message
  }));
}

/**
 * Update a feature agent's config
 */
export async function updateFeatureAgent(id, rawUpdates) {
  const updates = withSanitizedReview(rawUpdates);
  return withAgentLock(id, () => withStoreMutation(async () => {
    const data = await readData();
    const idx = data.agents.findIndex(a => a.id === id);
    if (idx === -1) return null;

    // Deep merge for nested objects
    const existing = data.agents[idx];
    const merged = { ...existing };

    for (const [key, value] of Object.entries(updates)) {
      // `review` and `executionOptions` are complete overrides: a key the user reset must disappear.
      if (key !== 'review' && key !== 'executionOptions' && isPlainObject(value) && existing[key] && typeof existing[key] === 'object') {
        merged[key] = { ...existing[key], ...value };
      } else {
        merged[key] = value;
      }
    }

    merged.updatedAt = new Date().toISOString();
    if (merged.schedule) merged.schedule = await scheduleWithTimezone(merged.schedule);
    if (merged.schedule?.mode === 'cron') {
      const enteringCron = existing.schedule?.mode !== 'cron';
      // Editing quiet hours must not replay cron slots skipped under the old configuration.
      const quietHoursChanged = JSON.stringify(merged.schedule.quietHours ?? []) !== JSON.stringify(existing.schedule?.quietHours ?? []);
      if (enteringCron || quietHoursChanged || merged.schedule.cronExpression !== existing.schedule?.cronExpression
        || (existing.autonomyLevel === 'standby' && merged.autonomyLevel !== 'standby')) {
        merged.cronStartAt = merged.updatedAt;
      }
    }
    data.agents[idx] = merged;
    await writeData(data);
    console.log(`🤖 Feature agent updated (${id})`);
    cosEvents.emit(`${EVT}:status`, { id, status: merged.status, name: merged.name });
    if ((updates.schedule || updates.autonomyLevel) && merged.status === 'active') requestFeatureAgentDequeue(merged);
    return merged;
  }));
}

/**
 * Delete a feature agent and clean up resources
 */
export async function deleteFeatureAgent(id) {
  return withAgentLock(id, async () => {
    const agent = await withStoreLock(async () => {
      const data = await readData();
      return data.agents.find(a => a.id === id) || null;
    });
    if (!agent) return false;

    await terminateActiveFeatureAgentRun(agent);

    const removed = await withStoreMutation(async () => {
      const data = await readData();
      const idx = data.agents.findIndex(a => a.id === id);
      if (idx === -1) return null;
      const [target] = data.agents.splice(idx, 1);
      await writeData(data);
      clearPendingTaskIndexForAgent(id, target.currentAgentId);
      return target;
    });
    if (!removed) return false;

    // Clean up worktree and data directory outside the store lock and backup lease
    const agentDir = join(FA_DIR, id);
    const worktreeDir = join(agentDir, 'worktree');
    if (removed.git?.branchName && existsSync(worktreeDir)) {
      const app = await getAppById(removed.appId).catch(() => null);
      if (app?.repoPath) {
        const { removePersistentWorktree } = await import('./worktreeManager.js');
        await removePersistentWorktree(id, app.repoPath, removed.git.branchName).catch(err => {
          console.log(`⚠️ Feature agent worktree cleanup failed: ${err.message}`);
        });
      }
    }
    // Remove the entire data directory (runs, etc.)
    if (existsSync(agentDir)) {
      await rmGuarded(agentDir, { recursive: true, force: true }).catch(err => {
        console.log(`⚠️ Feature agent data cleanup failed: ${err.message}`);
      });
    }

    console.log(`🤖 Feature agent deleted (${id})`);
    cosEvents.emit(`${EVT}:status`, { id, status: 'deleted', name: removed.name });
    return true;
  });
}

async function featureAgentRunShape(appId) {
  const app = await getAppById(appId);
  const repoPath = typeof app?.repoPath === 'string' ? expandHome(app.repoPath.trim()) : null;
  if (!repoPath || app.isGitRepo === false || !(await isRepo(repoPath))) {
    throw new ServerError('The selected app has no local Git repository. Configure it in Apps, then try Start again.', { status: 409, code: 'FEATURE_AGENT_REPOSITORY_REQUIRED' });
  }
  const policy = resolveManualTaskRunShape(app);
  if (!policy.useWorktree) {
    throw new ServerError('Feature Agents need isolated worktrees. Enable the worktree default in the app’s Workflow settings, then try again.', { status: 409, code: 'FEATURE_AGENT_WORKTREE_REQUIRED' });
  }
  return policy;
}

/**
 * Activate scheduling. The normal task runner creates a new worktree per run.
 */
export async function activateFeatureAgent(id, { wake = true } = {}) {
  return withAgentLock(id, async () => {
    const existing = await withStoreLock(async () => {
      const data = await readData();
      return data.agents.find(a => a.id === id) || null;
    });
    if (!existing) return null;

    await featureAgentRunShape(existing.appId);
    if (existing.status === 'active') {
      if (wake) requestFeatureAgentDequeue(existing);
      return existing;
    }

    return withStoreMutation(async () => {
      const data = await readData();
      const idx = data.agents.findIndex(a => a.id === id);
      if (idx === -1) return null;

      const agent = data.agents[idx];
      if (agent.status === 'active') {
        if (wake) requestFeatureAgentDequeue(agent);
        return agent;
      }

      agent.status = 'active';
      agent.updatedAt = new Date().toISOString();
      if (agent.schedule?.mode === 'cron') agent.cronStartAt = agent.updatedAt;
      data.agents[idx] = agent;
      await writeData(data);

      console.log(`🤖 Feature agent activated (${id})`);
      cosEvents.emit(`${EVT}:status`, { id, status: 'active', name: agent.name });
      if (wake) requestFeatureAgentDequeue(agent);
      return agent;
    });
  });
}

// Wake the same admission path used by scheduled runs. Unlike Trigger, this
// still honors autonomy, cadence, pending user work and available slots.
function requestFeatureAgentDequeue(agent) {
  if (agent.autonomyLevel !== 'standby' && !agent.currentAgentId) {
    cosEvents.emit('cos:dequeue-requested');
  }
}

/**
 * Pause a feature agent
 */
export async function pauseFeatureAgent(id) {
  return withAgentLock(id, () => withStoreMutation(async () => {
    const data = await readData();
    const idx = data.agents.findIndex(a => a.id === id);
    if (idx === -1) return null;

    data.agents[idx].status = 'paused';
    data.agents[idx].updatedAt = new Date().toISOString();
    await writeData(data);

    console.log(`🤖 Feature agent paused (${id})`);
    cosEvents.emit(`${EVT}:status`, { id, status: 'paused', name: data.agents[idx].name });
    return data.agents[idx];
  }));
}

/**
 * Resume a paused feature agent
 */
export async function resumeFeatureAgent(id) {
  return withAgentLock(id, () => withStoreMutation(async () => {
    const data = await readData();
    const idx = data.agents.findIndex(a => a.id === id);
    if (idx === -1) return null;

    if (data.agents[idx].status !== 'paused') return data.agents[idx];

    const agent = data.agents[idx];
    agent.status = 'active';
    agent.updatedAt = new Date().toISOString();
    if (agent.schedule?.mode === 'cron') agent.cronStartAt = agent.updatedAt;
    await writeData(data);

    console.log(`🤖 Feature agent resumed (${id})`);
    cosEvents.emit(`${EVT}:status`, { id, status: 'active', name: data.agents[idx].name });
    requestFeatureAgentDequeue(data.agents[idx]);
    return data.agents[idx];
  }));
}

/**
 * Stop a feature agent fully
 */
export async function stopFeatureAgent(id) {
  return withAgentLock(id, async () => {
    const agent = await withStoreLock(async () => {
      const data = await readData();
      return data.agents.find(a => a.id === id) || null;
    });
    if (!agent) return null;

    await terminateActiveFeatureAgentRun(agent);

    return withStoreMutation(async () => {
      const data = await readData();
      const idx = data.agents.findIndex(a => a.id === id);
      if (idx === -1) return null;

      clearPendingTaskIndexForAgent(id, data.agents[idx].currentAgentId);
      data.agents[idx].status = 'draft';
      data.agents[idx].currentAgentId = null;
      data.agents[idx].updatedAt = new Date().toISOString();
      await writeData(data);

      console.log(`🤖 Feature agent stopped (${id})`);
      cosEvents.emit(`${EVT}:status`, { id, status: 'draft', name: data.agents[idx].name });
      return data.agents[idx];
    });
  });
}

/**
 * Force-trigger an immediate run for a feature agent
 */
export async function triggerFeatureAgent(id) {
  let agent = await getFeatureAgent(id);
  if (!agent) return null;

  // Activation enables scheduling, while Trigger is an explicit Run now. Draft
  // and paused agents therefore become active first, then all states use the
  // same immediate-dispatch path below.
  if (agent.status === 'draft' || agent.status === 'paused') {
    agent = await activateFeatureAgent(id, { wake: false });
    if (!agent) return null;
  }

  const queued = await queueFeatureAgentTask(generateTaskFromFeatureAgent(agent), { force: true });
  if (!queued) return null;
  if (queued.reason) return { triggered: false, ...queued };

  const { task, agent: queuedAgent } = queued;
  console.log(`🤖 Feature agent force-triggered (${id})`);
  return { triggered: true, started: true, agent: queuedAgent, taskId: task.id };
}

// Persist both the queued task and its pointer before dispatch can start.
// Stop and Delete take the same per-agent lock, including while CoS is starting a process.
export async function queueFeatureAgentTask(task, { force = false } = {}) {
  const featureAgentId = task.metadata?.featureAgentId;
  if (!featureAgentId) return null;
  return withAgentLock(featureAgentId, async () => {
    const agent = await withStoreLock(async () => {
      const data = await readData();
      return data.agents.find(candidate => candidate.id === featureAgentId) || null;
    });
    if (!agent || agent.status !== 'active') return null;
    if (agent.currentAgentId) {
      return { reason: 'Feature agent already has a run in progress', agent, taskId: agent.currentAgentId };
    }

    const fallbackTimezone = force ? undefined : await quietHoursFallbackTimezone([agent]);
    const reason = force ? null : scheduledDispatchRefusal(agent, Date.now(), fallbackTimezone);
    if (reason) {
      await withStoreLock(async () => rearmFeatureAgentWake((await readData()).agents));
      return { reason, agent, deferred: true };
    }
    const runShape = await featureAgentRunShape(agent.appId).catch(err => {
      if (!['FEATURE_AGENT_REPOSITORY_REQUIRED', 'FEATURE_AGENT_WORKTREE_REQUIRED'].includes(err.code)) throw err;
      return { reason: err.message };
    });
    if (runShape.reason) return { reason: runShape.reason, agent };
    const queuedTask = {
      ...task,
      metadata: { ...task.metadata, ...runShape, ...sanitizeFeatureAgentReview(agent.review), app: agent.appId, featureAgentWorkspace: 'task', noChangeSuccess: true }
    };
    const { addTask } = await import('./cos/cosTaskStore.js');
    // Worktree checks may cross a quiet-hours boundary while this lock is held.
    const latestReason = !force && scheduledDispatchRefusal(agent, Date.now(), fallbackTimezone);
    if (latestReason) {
      await withStoreLock(async () => rearmFeatureAgentWake((await readData()).agents));
      return { reason: latestReason, agent, deferred: true };
    }

    const queued = await withBackupAssetPublication(async () => {
      let persisted = await addTask(queuedTask, 'internal', { raw: true, suppressDequeue: true });
      if (!persisted?.id) return { reason: 'Feature agent run was not queued', agent };
      if (persisted.duplicate && persisted.metadata?.featureAgentId !== agent.id) {
        return { reason: 'An equivalent task already belongs to another workflow', agent };
      }
      // A blocked run keeps its dedup slot. Run now retries it; the schedule does
      // not, so a failing run cannot spend again without a person asking.
      if (force && persisted.duplicate && persisted.status === 'blocked') {
        const { reviveBlockedTask } = await import('./cos/cosTaskStore.js');
        const revived = await reviveBlockedTask(persisted.id, { metadata: queuedTask.metadata }, 'internal', { suppressDequeue: true, expectedStatus: 'blocked' });
        if (revived?.error || revived?.statusChanged) {
          return { reason: revived.error || 'Feature agent run changed while it was being retried', agent, taskId: persisted.id };
        }
        persisted = revived;
      }
      if (persisted.duplicate && persisted.status !== 'pending') {
        return { reason: `Feature agent run is already ${persisted.status}`, agent, taskId: persisted.id };
      }

      const updatedAgent = await withStoreLock(async () => {
        const data = await readData();
        const target = data.agents.find(candidate => candidate.id === featureAgentId);
        if (!target) return null;
        target.currentAgentId = persisted.id;
        target.updatedAt = new Date().toISOString();
        await writeData(data);
        pendingTaskToAgentId.set(persisted.id, featureAgentId);
        emitStatus(target);
        return target;
      });
      if (!updatedAgent) return null;
      return { persisted, agent: updatedAgent };
    });
    if (!queued || queued.reason) return queued;

    const { persisted, agent: updatedAgent } = queued;
    if (force) {
      const { forceSpawnTask } = await import('./cos/cos.js');
      const result = await forceSpawnTask(persisted.id);
      if (result?.error) {
        const clearedAgent = await withBackupAssetPublication(async () => {
          await deleteFeatureAgentTask(persisted.id);
          return withStoreLock(async () => {
            const data = await readData();
            const target = data.agents.find(candidate => candidate.id === featureAgentId);
            if (!target) return updatedAgent;
            target.currentAgentId = null;
            target.updatedAt = new Date().toISOString();
            await writeData(data);
            clearPendingTaskIndexForAgent(featureAgentId, persisted.id);
            emitStatus(target);
            return target;
          });
        });
        return { reason: result.error, agent: clearedAgent, taskId: persisted.id };
      }
    }
    return { task: { ...persisted, taskType: 'internal' }, agent: updatedAgent };
  });
}

// Bind the replacement under the same per-agent lock as Stop, Delete and dispatch.
// The previous run's completion listener only hands off a pointer it still owns.
export async function queueFeatureAgentReplacement(task, pausedRun) {
  const { featureAgentId, featureAgentRun } = pausedRun.metadata;
  if (!featureAgentId || !isTruthyMeta(featureAgentRun)) {
    throw new ServerError('Resume blocked: the Feature Agent no longer owns this paused run. Open Feature Agents to manage the current run or start a new one.', {
      status: 409, code: 'AGENT_RESUME_FEATURE_RUN_UNAVAILABLE'
    });
  }
  return withAgentLock(featureAgentId, async () => {
    const agent = await withStoreLock(async () => {
      const data = await readData();
      return data.agents.find(candidate => candidate.id === featureAgentId) || null;
    });
    const originalTaskId = pausedRun.taskId || pausedRun.metadata.taskId;
    if (!agent || agent.status === 'draft'
      || !agent.currentAgentId || (agent.currentAgentId !== pausedRun.id && agent.currentAgentId !== originalTaskId)) {
      throw new ServerError('Resume blocked: the Feature Agent no longer owns this paused run. Open Feature Agents to manage the current run or start a new one.', {
        status: 409, code: 'AGENT_RESUME_FEATURE_RUN_UNAVAILABLE'
      });
    }

    const taskWorkspace = pausedRun.metadata.featureAgentWorkspace === 'task';
    // Reviewer overrides travel in the paused run's metadata; only the PR
    // policy is re-derived here, so the agent's own pin must beat the app's.
    const policy = taskWorkspace ? await featureAgentRunShape(agent.appId) : {};
    const pinnedPrCompletion = sanitizeFeatureAgentReview(agent.review).prCompletion;
    if (taskWorkspace && pinnedPrCompletion) policy.prCompletion = pinnedPrCompletion;
    if (taskWorkspace && typeof pausedRun.metadata.configOpenPR === 'boolean') {
      policy.openPR = pausedRun.metadata.configOpenPR;
      if (pausedRun.metadata.prCompletionPolicy) policy.prCompletion = pausedRun.metadata.prCompletionPolicy;
    }
    const { addTask } = await import('./cos/cosTaskStore.js');
    return withBackupAssetPublication(async () => {
      const replacement = await addTask({
        ...task,
        ...(taskWorkspace ? { app: agent.appId, ...policy } : {}),
        metadata: {
          ...task.metadata, featureAgentId, featureAgentRun: true,
          ...(taskWorkspace ? { ...policy, app: agent.appId, featureAgentWorkspace: 'task', noChangeSuccess: true } : {})
        }
      }, 'internal', { suppressDequeue: true });
      // A previous write can queue the task before the feature pointer is saved.
      // Only that exact continuation is safe to adopt when the request retries.
      if (replacement?.duplicate && (replacement.status !== 'pending'
        || replacement.metadata?.resumedFromAgentId !== pausedRun.id
        || replacement.metadata?.featureAgentId !== featureAgentId
        || !isTruthyMeta(replacement.metadata?.featureAgentRun))) {
        throw new ServerError(`Resume blocked: an equivalent task already exists. Resolve that task in the ${WORKSPACES.chiefOfStaff.label} queue, then retry.`, {
          status: 409, code: 'AGENT_RESUME_FEATURE_TASK_CONFLICT'
        });
      }
      if (!replacement?.id) return { error: replacement?.error || 'Feature Agent replacement was not queued' };
      await withStoreLock(async () => {
        const data = await readData();
        const target = data.agents.find(candidate => candidate.id === featureAgentId);
        if (!target) return;
        target.currentAgentId = replacement.id;
        target.updatedAt = new Date().toISOString();
        await writeData(data);
        pendingTaskToAgentId.set(replacement.id, featureAgentId);
        emitStatus(target);
      });
      return replacement;
    });
  });
}

// A sparse cron search can be expensive. Cache the result for this agent's
// exact rule and anchor so the CoS admission loop doesn't keep recomputing it.
const nextCronByAgent = new Map();

function quietHoursFallbackTimezone(agents) {
  if (agents.some(({ schedule }) => schedule?.quietHours?.length && !schedule.timezone)) return getUserTimezone();
  return undefined;
}

function scheduledDispatchRefusal(agent, now, fallbackTimezone) {
  const { quietHours, timezone = fallbackTimezone } = agent.schedule ?? {};
  if (isInQuietHours(quietHours, now, timezone)) return 'Feature Agent is in quiet hours';
  // A config edit between discovery and queuing can change the eligible time or run mode.
  const due = nextFeatureAgentRunAt(agent, now, fallbackTimezone);
  if (due === null || due > now) return 'Feature Agent is not due';
  return null;
}

function nextEligibleCronSlot(cronExpression, anchor, timezone, quietHours) {
  if (quietHoursCoverWeek(quietHours)) return null;
  // Keep the scheduler's normal search horizon and DST handling even when
  // many consecutive occurrences are quiet.
  const isEligible = quietHours?.length ? instant => !isInQuietHours(quietHours, instant, timezone) : undefined;
  return parseCronToNextRun(cronExpression, new Date(anchor), timezone, null, isEligible)?.getTime() ?? null;
}

function nextFeatureAgentRunAt(agent, now, fallbackTimezone) {
  if (agent.status !== 'active' || agent.autonomyLevel === 'standby' || agent.currentAgentId) return null;
  const { mode: scheduledMode, quietHours, timezone = fallbackTimezone } = agent.schedule ?? {};
  const mode = scheduledMode || 'continuous';
  if (mode === 'cron') {
    const start = Date.parse(agent.cronStartAt);
    if (!Number.isFinite(start)) return null;
    // A cron agent waits for its first slot, coalesces missed eligible slots into
    // one run, and skips slots that pass while it is busy or in quiet hours.
    const anchor = Math.max(start, Date.parse(agent.lastRunAt) || 0);
    const { cronExpression } = agent.schedule;
    const quietSignature = JSON.stringify(quietHours);
    const cached = nextCronByAgent.get(agent.id);
    const matches = cached?.anchor === anchor && cached.cronExpression === cronExpression
      && cached.timezone === timezone && cached.quietSignature === quietSignature;
    let next = matches ? cached.next : nextEligibleCronSlot(cronExpression, anchor, timezone, quietHours);
    if (next !== null && next <= now && isInQuietHours(quietHours, now, timezone)) {
      const end = nextQuietHoursEnd(quietHours, now, timezone);
      // The cron cursor is exclusive. Keep a slot right at the end of quiet hours.
      next = end === null ? null : nextEligibleCronSlot(cronExpression, end - 1, timezone, quietHours);
    }
    nextCronByAgent.set(agent.id, { anchor, cronExpression, timezone, quietSignature, next });
    return next;
  }
  const delay = mode === 'continuous' ? (agent.schedule?.pauseBetweenRunsMs ?? 60000)
    : mode === 'interval' ? (agent.schedule?.intervalMs || 3600000) : null;
  if (delay === null) return null;
  const due = agent.lastRunAt ? Date.parse(agent.lastRunAt) + delay : 0;
  if (!Number.isFinite(due)) return null;
  const candidate = Math.max(due, now);
  return isInQuietHours(quietHours, candidate, timezone) ? nextQuietHoursEnd(quietHours, candidate, timezone) : due;
}

let scheduleRunning = false;
let nextRunTimer = null;
let nextRunDeadline = null;

export async function startFeatureAgentSchedule() {
  scheduleRunning = true;
  return withStoreLock(async () => rearmFeatureAgentWake((await readData()).agents));
}

export function stopFeatureAgentSchedule() {
  scheduleRunning = false;
  clearTimeout(nextRunTimer);
  nextRunTimer = null;
  nextRunDeadline = null;
}

async function rearmFeatureAgentWake(agents) {
  if (!scheduleRunning) return;
  const fallbackTimezone = await quietHoursFallbackTimezone(agents);
  const now = Date.now();
  armFeatureAgentWake(agents.map(agent => nextFeatureAgentRunAt(agent, now, fallbackTimezone)), now);
}

function armFeatureAgentWake(deadlines, now) {
  if (!scheduleRunning) return;
  // Keep an expired timer until its callback gets a chance to wake CoS.
  if (nextRunTimer && nextRunDeadline <= now) return;
  const deadline = deadlines.reduce((earliest, due) => (
    due !== null && due > now ? Math.min(earliest, due) : earliest
  ), Infinity);
  if (nextRunTimer && nextRunDeadline === deadline) return;
  clearTimeout(nextRunTimer);
  nextRunTimer = null;
  nextRunDeadline = null;
  if (!Number.isFinite(deadline)) return;

  nextRunDeadline = deadline;
  nextRunTimer = setTimeout(() => {
    nextRunTimer = null;
    nextRunDeadline = null;
    if (Date.now() >= deadline) cosEvents.emit('cos:dequeue-requested');
    // Do not rearm for an already-due agent when blocked by capacity or pause.
    // The existing CoS capacity/resume events will pick it up.
    withStoreLock(async () => rearmFeatureAgentWake((await readData()).agents))
      .catch(err => console.warn(`⚠️ Could not rearm the Feature Agent schedule: ${err.message}`));
  }, Math.min(deadline - now, 2 ** 31 - 1));
  nextRunTimer.unref?.();
}

/**
 * Get feature agents that are due for their next run based on schedule
 */
export async function getDueFeatureAgents() {
  return withStoreLock(async () => {
    const { agents } = await readData();
    const fallbackTimezone = await quietHoursFallbackTimezone(agents);
    const now = Date.now();
    const deadlines = agents.map(agent => nextFeatureAgentRunAt(agent, now, fallbackTimezone));
    const dueAgents = agents.filter((_, index) => deadlines[index] !== null && deadlines[index] <= now);
    // A capacity wake may reach an overdue agent only after quiet hours begin.
    // Re-arm its next eligible time even if its earlier timer already fired.
    if (agents.some(({ schedule }) => schedule?.quietHours?.length)) armFeatureAgentWake(deadlines, now);
    return dueAgents;
  });
}

/**
 * Generate a CoS task from a feature agent
 */
export function generateTaskFromFeatureAgent(agent) {
  return {
    id: `fa-run-${agent.id}-${Date.now()}`,
    description: `[Feature Agent] ${agent.name}: ${agent.description}`,
    priority: agent.priority || 'MEDIUM',
    status: 'pending',
    taskType: 'internal',
    approvalRequired: false,
    metadata: {
      featureAgentId: agent.id,
      featureAgentRun: true,
      app: agent.appId,
      provider: agent.providerId || undefined,
      model: agent.model || undefined,
      effort: agent.effort || undefined,
      // Undefined when unset, so the orchestration role default still applies at spawn.
      executionOptions: Object.keys(agent.executionOptions || {}).length ? agent.executionOptions : undefined
    }
  };
}

/**
 * Record run completion and update agent state
 */
async function recordRunCompletion(id, runData, { id: agentId, taskId, metadata }) {
  return withAgentLock(id, async () => {
    const completed = await withStoreMutation(async () => {
      const data = await readData();
      const idx = data.agents.findIndex(a => a.id === id);
      if (idx === -1) return null;

      const agent = data.agents[idx];
      if (!agent.currentAgentId || (agent.currentAgentId !== agentId && agent.currentAgentId !== taskId)) return null;
      clearPendingTaskIndexForAgent(id, taskId || agent.currentAgentId);
      agent.lastRunAt = new Date().toISOString();
      agent.runCount = (agent.runCount || 0) + 1;
      agent.currentAgentId = null;
      agent.updatedAt = new Date().toISOString();

      data.agents[idx] = agent;
      await writeData(data);

      // Save run history
      const runDir = featureAgentRunDir(id);
      await ensureDir(runDir);
      const runId = `run-${Date.now()}`;
      await atomicWrite(
        join(runDir, `${runId}.json`),
        { id: runId, ...runData, ...(metadata?.worktreeBranch ? { branchName: metadata.worktreeBranch } : {}), completedAt: new Date().toISOString() }
      );
      return { agent, runId };
    });
    if (!completed) return null;

    const { agent, runId } = completed;
    cosEvents.emit(`${EVT}:run-complete`, { id, runId, name: agent.name, status: runData.status });
    const fallbackTimezone = await quietHoursFallbackTimezone([agent]);
    const now = Date.now();
    const due = nextFeatureAgentRunAt(agent, now, fallbackTimezone);
    if (due !== null && due <= now) requestFeatureAgentDequeue(agent);
    return agent;
  });
}

/**
 * Get run history for a feature agent
 */
export async function getFeatureAgentRuns(id, limit = 20) {
  const runDir = featureAgentRunDir(id);
  if (!existsSync(runDir)) return [];

  const files = await readdir(runDir);
  const runFiles = files
    .filter(f => f.endsWith('.json'))
    .sort((a, b) => b.localeCompare(a)) // newest first
    .slice(0, limit);

  // Read the (already limit-capped) run files in parallel — these are
  // independent small JSON reads, so a sequential loop needlessly serializes
  // disk latency on the run-history endpoint.
  const loaded = await Promise.all(
    // Read-only run history: unreadable entries are filtered, never rewritten.
    runFiles.map(file => readJSONFile(join(runDir, file), null))
  );

  return loaded.filter(Boolean).map(run => run.status === 'working' && run.completedAt
    ? { ...run, status: 'completed' } : run);
}

/**
 * Get live output for a currently running feature agent
 */
export async function getFeatureAgentOutput(id) {
  const agent = await getFeatureAgent(id);
  if (!agent) return null;

  // Idle: keep the newest run's transcript visible. Runs recorded before agentId was stored have none.
  const agentId = agent.currentAgentId || (await getFeatureAgentRuns(id, 1))[0]?.agentId;
  if (!agentId) return null;
  const { getAgentDir, loadAgentIndex } = await import('./cos/cosAgentIndex.js');
  const { readAgentTranscriptTail } = await import('./cos/cosAgentLifecycle.js');
  const options = { limit: 500 };
  let tail = await readAgentTranscriptTail(join(getAgentDir(agentId), 'output.txt'), options);
  if (!tail) {
    const date = (await loadAgentIndex()).get(agentId);
    if (date) tail = await readAgentTranscriptTail(join(getAgentDir(agentId, date), 'output.txt'), options);
  }
  return tail ? { agentId, output: tail.lines.join('\n') } : null;
}

/**
 * Build the full prompt for a feature agent run
 */
export async function buildFeatureAgentPrompt(agent, { taskWorkspace = false } = {}) {
  const app = await getAppById(agent.appId).catch(() => null);
  const recentRuns = await getFeatureAgentRuns(agent.id, 3);

  const runSummaries = recentRuns.length > 0
    ? recentRuns.map(r => `- ${r.completedAt}: ${r.status} - ${r.summary || 'No summary'}`).join('\n')
    : 'No previous runs.';

  const worktreeDir = join(FA_DIR, agent.id, 'worktree');

  // Load skill template if exists
  const skillPath = join(PATHS.promptSkills, 'feature-agent.md');
  // Older templates instruct the agent to use the long-lived PR branch, and
  // are intentionally retained on disk for legacy continuations only.
  const skillTemplate = !taskWorkspace && agent.git?.branchName && existsSync(skillPath)
    ? await readFile(skillPath, 'utf-8').catch(() => '')
    : '';

  return `# Feature Agent Briefing

${agent.persona ? `## Persona\n${agent.persona}\n` : ''}

## Identity
- **Name**: ${agent.name}
- **Feature**: ${agent.description}
- **App**: ${app?.name || agent.appId} (${app?.repoPath || 'unknown path'})

## Goals
${agent.goals?.length ? agent.goals.map(g => `- ${g}`).join('\n') : '- No specific goals defined'}

## Constraints
${agent.constraints?.length ? agent.constraints.map(c => `- ${c}`).join('\n') : '- No specific constraints'}

${taskWorkspace || !agent.git?.branchName ? `## Run Workflow
Use the isolated checkout supplied for this run. Check previous run summaries and any open work for the same objective before starting, so you do not duplicate a change that is awaiting review. Follow the task’s standard completion workflow for committing, publishing, review, merge, and cleanup. If the objective needs no code changes, explain why rather than opening an empty PR.` : `## Git Context
- **Branch**: \`${agent.git.branchName}\`
- **Base branch**: \`${agent.git.baseBranch}\`
- **Worktree**: \`${worktreeDir}\`
- **Auto PR**: ${agent.git.autoPR ? 'yes' : 'no'}

**Important**: You are working in a persistent worktree on branch \`${agent.git.branchName}\`. Commit your changes to this branch. When you have completed meaningful work, create or update a PR using \`gh pr create\` or \`gh pr edit\`.`}

## Previous Runs
${runSummaries}

## Verification
Verify the changed behavior at its public entry point and report the checks you ran and what they showed.
- For backend-only changes, run a focused check through the affected API, CLI, or other public entry point. Browser verification is optional for backend-only work.
- For UI changes, exercise the affected workflow using Playwright MCP or the repository's browser tests. The repository's browser tests can provide evidence without MCP.
- If neither browser option is available, run focused checks for the changed behavior and explicitly report what remains visually unverified. Claim visual verification only for behavior you actually inspected in the browser.

${skillTemplate ? `## Skill Guidelines\n${skillTemplate}\n` : ''}

## Instructions
1. Review the current state of your checkout
2. Identify what needs to be done based on your goals
3. Make targeted changes within your feature scope
4. Verify the change using the guidance above
5. Commit with clear messages prefixed with the feature name
6. If nothing actionable remains, say so briefly and stop
`;
}

async function deleteFeatureAgentTask(taskId) {
  const { deleteTask } = await import('./cos/cosTaskStore.js');
  const result = await deleteTask(taskId, 'internal');
  if (result.error && result.error !== 'Task not found') throw new Error(result.error);
}

async function terminateActiveFeatureAgentRun(agent) {
  const pointer = agent.currentAgentId;
  if (!pointer) return;

  const { getAgents, getAgentRecord, isLiveAgentRecord } = await import('./cos/cosAgentLifecycle.js');
  const record = await getAgentRecord(pointer);
  const continuation = isQueuedContinuation(record) ? record.result.resumedTaskId : null;
  const taskId = continuation ?? record?.taskId ?? pointer;
  // The task can already own a process while its agent:spawned listener waits
  // to take this lock. Match only this feature's run before using that agent id.
  const owner = isLiveAgentRecord(record) ? record : (await getAgents()).find(run =>
    isLiveAgentRecord(run) && run.taskId === taskId && run.metadata?.featureAgentId === agent.id);
  if (owner) {
    const { killAgent } = await import('./agent/agentManagement.js');
    try {
      await killAgent(owner.id);
    } catch (error) {
      if (error.status !== 404 || error.code !== 'NOT_FOUND') throw error;
      const retired = await getAgentRecord(owner.id);
      if (isQueuedContinuation(retired)) {
        await deleteFeatureAgentTask(retired.result.resumedTaskId);
        return;
      }
      if (retired?.status === 'completed') return;
    }
    // killAgent blocks the task for manual retry. A feature run being stopped
    // here must release that task's dedup slot so the feature can run again.
    if (owner.taskId) await deleteFeatureAgentTask(owner.taskId);
    return;
  }
  if (!record || continuation) await deleteFeatureAgentTask(taskId);
}

export async function withFeatureAgentDispatch(task, spawn) {
  const featureAgentId = task.metadata?.featureAgentId;
  if (!featureAgentId) return null;
  return withAgentLock(featureAgentId, async () => {
    const agent = await withStoreLock(() => getFeatureAgent(featureAgentId));
    if (!agent?.currentAgentId) return null;
    if (agent.currentAgentId !== task.id) {
      // The continuation can reach dequeue before the completion listener has
      // moved the pointer from the retired agent back to the queued task.
      const { getAgentRecord } = await import('./cos/cosAgentLifecycle.js');
      const previous = await getAgentRecord(agent.currentAgentId);
      if (!isQueuedContinuation(previous) || previous.result.resumedTaskId !== task.id) return null;
    }
    return spawn();
  });
}

// Move a feature agent's pointer from the run that just handed off to the task its
// continuation will spawn from — but ONLY while it still names that retired run.
// See the `agent:completed` handler for the race this guards.
async function handOffCurrentAgent(id, retiredAgentId, continuationTaskId) {
  return withAgentLock(id, () => withStoreMutation(async () => {
    const data = await readData();
    const idx = data.agents.findIndex(a => a.id === id);
    if (idx === -1 || data.agents[idx].currentAgentId !== retiredAgentId) return;
    data.agents[idx].currentAgentId = continuationTaskId;
    data.agents[idx].updatedAt = new Date().toISOString();
    await writeData(data);
    pendingTaskToAgentId.set(continuationTaskId, id);
    emitStatus(data.agents[idx]);
  }));
}

// Listen for agent:spawned events to update currentAgentId from the
// temporary task ID to the real CoS agent ID (needed for output streaming).
cosEvents.on('agent:spawned', async (agentData) => {
  const featureAgentId = agentData?.metadata?.featureAgentId;
  if (!agentData?.taskId || !agentData.metadata?.featureAgentRun || !featureAgentId) return;
  await withAgentLock(featureAgentId, () => withStoreMutation(async () => {
    const data = await readData();
    const fa = data.agents.find(a => a.id === featureAgentId && a.currentAgentId === agentData.taskId);
    if (!fa) return;
    fa.currentAgentId = agentData.id;
    fa.updatedAt = new Date().toISOString();
    await writeData(data);
    clearPendingTaskIndexForAgent(featureAgentId, agentData.taskId);
    emitStatus(fa);
  })).catch(err => {
    console.log(`⚠️ Failed to update feature agent currentAgentId: ${err.message}`);
  });
});

// Feature-agent tasks are ordinary CoS agents at runtime. Keep the persistent
// feature-agent record in sync with that shared lifecycle so a completed run
// does not permanently block the next scheduled or manual run.
cosEvents.on('agent:completed', async (agentData) => {
  const featureAgentId = agentData?.metadata?.featureAgentId;
  if (!agentData?.metadata?.featureAgentRun || !featureAgentId) return;
  // A relaunch retires this record and requeues the SAME task on a new provider,
  // so the run is still in flight. Recording it would flip the feature agent to
  // `error`, bump its run count, and write a run-history entry reading
  // "Relaunched by user" — for work that has not finished. Instead, follow the
  // task: `currentAgentId` holds the RETIRED agent's id, and the `agent:spawned`
  // listener above re-binds only a feature agent still pointing at the TASK, so
  // without this hand-back the pointer stays on a dead agent and the
  // continuation's output never reaches the feature-agent view.
  //
  // Gated on `isQueuedContinuation`, which is what proves a continuation was
  // actually QUEUED. The bare `isAgentHandoff` (`resumed: true`) alone does not:
  // `retireStrandedPausedAgents` stamps it on a pause whose task is gone or has
  // moved on, with no `resumedTaskId` and nothing requeued. Handing back there
  // — to `agentData.taskId`, a task that no longer exists — parks a pointer no
  // `agent:spawned` can ever clear, and both `triggerFeatureAgent` and
  // `getDueFeatureAgents` refuse to run a feature agent that holds one. The
  // agent would never run again, by schedule or by hand, recoverable only by
  // Stop and re-activate. Those retirements fall through to
  // `recordRunCompletion` below, which clears the pointer as it always did.
  const continuationTaskId = isQueuedContinuation(agentData) ? agentData.result?.resumedTaskId : null;
  if (continuationTaskId) {
    // Compare-and-set against the retired agent's id, because this races the
    // spawn of the very continuation it points at: `requeuePausedTask` runs
    // BEFORE `completeAgent`, and the `tasks:changed` it emits schedules the
    // dequeue on a `setImmediate` while `completeAgent` is still writing state and
    // archiving. If that spawn won and `agent:spawned` already bound the live
    // agent, overwriting it with the task id would blank the output view for the
    // whole run; losing the race merely leaves the pointer on the task until the
    // continuation completes and clears it.
    await handOffCurrentAgent(featureAgentId, agentData.id, continuationTaskId).catch(err => {
      console.log(`⚠️ Failed to hand feature agent ${featureAgentId} back to its relaunched task: ${err.message}`);
    });
    return;
  }
  const success = agentData.result?.success === true;
  const outcome = agentData.result?.taskOutcome;
  await recordRunCompletion(featureAgentId, {
    status: success ? 'completed' : 'error',
    agentId: agentData.id,
    ...(agentData.taskId ? { taskId: agentData.taskId } : {}),
    ...(outcome?.status ? { outcome: outcome.status } : {}),
    summary: outcome?.reason || agentData.result?.error
      || (success ? 'Feature agent run completed' : 'Feature agent run failed')
  }, agentData).catch(err => {
    console.log(`⚠️ Failed to record feature agent completion: ${err.message}`);
  });
});

// A task in one of these statuses will not spawn as it stands.
const SETTLED_TASK_STATUSES = ['blocked', 'completed'];

async function releasePendingTaskForAgent(featureAgentId, taskId, { retainQueued = true, settledOnly = false } = {}) {
  return withAgentLock(featureAgentId, async () => {
    const owned = await withStoreLock(async () => {
      const data = await readData();
      return data.agents.some(candidate => candidate.id === featureAgentId && candidate.currentAgentId === taskId);
    });
    if (!owned) {
      clearPendingTaskIndexForAgent(featureAgentId, taskId);
      return;
    }
    if (retainQueued) {
      const { getTaskById } = await import('./cos/cosTaskStore.js');
      const task = await getTaskById(taskId);
      if (settledOnly ? !SETTLED_TASK_STATUSES.includes(task?.status) : task?.status === 'pending') return;
    }
    await withStoreMutation(async () => {
      const data = await readData();
      const agent = data.agents.find(candidate => candidate.id === featureAgentId && candidate.currentAgentId === taskId);
      if (!agent) return;
      agent.currentAgentId = null;
      agent.updatedAt = new Date().toISOString();
      await writeData(data);
      clearPendingTaskIndexForAgent(featureAgentId, taskId);
      emitStatus(agent);
    });
  });
}

const warnReleaseFailure = (err) => {
  console.log(`⚠️ Failed to clear feature agent pending task: ${err.message}`);
};

async function releasePendingTask(taskId, { retainQueued = true } = {}) {
  if (!taskId) return;
  const knownAgentId = pendingTaskToAgentId.get(taskId);
  const work = knownAgentId
    ? releasePendingTaskForAgent(knownAgentId, taskId, { retainQueued })
    : withStoreLock(async () => {
      const data = await readData();
      return data.agents.find(candidate => candidate.currentAgentId === taskId)?.id || null;
    }).then(featureAgentId => (featureAgentId ? releasePendingTaskForAgent(featureAgentId, taskId, { retainQueued }) : undefined));
  return work.catch(warnReleaseFailure);
}

async function releaseSettledTask(featureAgentId, taskId) {
  // Dispatch blocks a task before it retires the run it registered, all under this
  // lock. Queue a second time, behind that run's `agent:completed`, so the run is
  // recorded before the pointer it owns can be released.
  await withAgentLock(featureAgentId, async () => {});
  await releasePendingTaskForAgent(featureAgentId, taskId, { settledOnly: true });
}

// Dispatch refuses a task its agent does not point at, so a revived run (unblocked
// by hand or after a cooldown) needs the pointer that blocking it released.
async function adoptRevivedTask(featureAgentId, taskId) {
  await withAgentLock(featureAgentId, async () => {
    const { getTaskById } = await import('./cos/cosTaskStore.js');
    if ((await getTaskById(taskId))?.status !== 'pending') return;
    await withStoreMutation(async () => {
      const data = await readData();
      const agent = data.agents.find(candidate => candidate.id === featureAgentId);
      if (agent?.status !== 'active' || agent.currentAgentId) return;
      agent.currentAgentId = taskId;
      agent.updatedAt = new Date().toISOString();
      await writeData(data);
      pendingTaskToAgentId.set(taskId, featureAgentId);
      emitStatus(agent);
    });
  });
}

// A peer merge names no task, so check every pointer. A live run's `agent-*`
// pointer matches no task and is kept.
async function releaseSettledPointers() {
  const agents = await getAllFeatureAgents();
  await Promise.all(agents.filter(agent => agent.currentAgentId)
    .map(agent => releaseSettledTask(agent.id, agent.currentAgentId)));
}

// A held or failed dispatch may be retried while its task is still pending.
// Release legacy unpersisted pointers and terminal setup failures so their
// feature agent can be scheduled again.
cosEvents.on('agent:error', (agentData) => releasePendingTask(agentData?.taskId));
cosEvents.on('task:held', (held) => releasePendingTask(held?.taskId));
cosEvents.on('tasks:changed', (change) => {
  if (change?.type !== 'internal') return;
  if (change.action === 'deleted') return releasePendingTask(change.taskId, { retainQueued: false });
  if (change.action === 'peer-merged') return releaseSettledPointers().catch(warnReleaseFailure);
  const { featureAgentId, featureAgentRun } = change.task?.metadata ?? {};
  if (!featureAgentId || !isTruthyMeta(featureAgentRun)) return;
  if (SETTLED_TASK_STATUSES.includes(change.task.status)) {
    return releaseSettledTask(featureAgentId, change.task.id).catch(warnReleaseFailure);
  }
  if (change.action === 'unblocked') {
    return adoptRevivedTask(featureAgentId, change.task.id).catch(err => {
      console.log(`⚠️ Failed to rebind a revived feature agent task: ${err.message}`);
    });
  }
});
