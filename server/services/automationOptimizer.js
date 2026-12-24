/**
 * Automation optimizer: owner settings, the inventory the optimizer agent reads, and the
 * reviewable change log of the per-app schedule plans it submits (with apply and revert).
 *
 * Storage: `file-primary` (`data/cos/automation-optimizer.json`) — machine-local, never federated.
 * Settings (maintainer flag, app scope, run window, apply mode) are this machine's choices; the run
 * log is bounded display history (≤ MAX_RUNS) holding each change's before/after so a run can be
 * reverted. Losing the file resets settings to defaults and drops the history; no schedule state
 * lives here (the overrides themselves are written through `updateAppTaskTypeOverrides`).
 */

import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { atomicWrite, ensureDir, readJSONFile, PATHS } from '../lib/fileUtils.js';
import { createFileWriteQueue } from '../lib/fileWriteQueue.js';
import { ServerError } from '../lib/errorHandler.js';
import { PORTOS_APP_ID } from '../lib/appIdentity.js';
import { auditDomainFor } from '../lib/auditDomains.js';
import {
  DEFAULT_OPTIMIZER_SETTINGS,
  normalizeOptimizerSettings,
  resolveAppScope,
  validatePlanChange,
} from '../lib/automationOptimizerPolicy.js';
import { dashboardEvents } from './dashboardEvents.js';
import { getActiveApps, getAppTaskTypeOverrides, updateAppTaskTypeOverrides } from './apps.js';
import { loadSchedule } from './taskScheduleStore.js';
import { quietStartMinutes } from '../lib/cos/quietStart.js';
import { SELF_IMPROVEMENT_TASK_TYPES } from '../lib/scheduledTaskTypes.js';
import { getUserTimezone } from './userTimezone.js';

const STORE_FILE = join(PATHS.cos, 'automation-optimizer.json');
const MAX_RUNS = 30;
const CHANGED_EVENT = 'cos:automation-optimizer:changed';
// Upcoming launches the inventory lists per timeline track: enough to see a week's rhythm
// without handing the agent thousands of 15-minute markers.
const INVENTORY_OCCURRENCES_PER_NODE = 12;
const optimizerGraphOptions = (settings) => ({
  horizonHours: 168,
  collisionGapMinutes: settings.avoidOverlap ? settings.minGapMinutes : 0,
});
const queueWrite = createFileWriteQueue();

async function loadStore() {
  // Strict: an unreadable store refuses rather than reading as defaults and overwriting the log.
  const raw = await readJSONFile(STORE_FILE, null, { strict: true });
  return {
    version: 1,
    settings: normalizeOptimizerSettings(raw?.settings),
    runs: Array.isArray(raw?.runs) ? raw.runs.filter(run => run && typeof run.id === 'string') : [],
  };
}

async function saveStore(store) {
  await ensureDir(PATHS.cos);
  await atomicWrite(STORE_FILE, { ...store, runs: store.runs.slice(0, MAX_RUNS) });
  dashboardEvents.emit(CHANGED_EVENT);
}

/** Serialize every read-modify-write of the store (one tail per file). */
const mutateStore = (mutate) => queueWrite(async () => {
  const store = await loadStore();
  const result = await mutate(store);
  await saveStore(store);
  return result;
});

const newRunId = () => `aor-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;

async function readOverridesByApp(apps) {
  const entries = await Promise.all(apps.map(async app => [app.id, await getAppTaskTypeOverrides(app.id).catch(() => ({}))]));
  return new Map(entries);
}

/** The cadence a task's GLOBAL row gives an app that does not override it. */
function globalCadence(interval = {}) {
  if (interval.type === 'cron' && interval.cronExpression) return interval.cronExpression;
  return 'on-demand';
}

/** An inherited on-demand row starts at any hour when it drains on its own or waits for the agents to be done. */
const startsItself = (task) => task?.type === 'on-demand'
  && ((task.perpetual === true && task.autoStart !== false) || quietStartMinutes(task) !== null);

async function readScope() {
  const [store, apps] = await Promise.all([loadStore(), getActiveApps()]);
  const overridesByApp = await readOverridesByApp(apps);
  const maintainer = { effective: store.settings.portosMaintainer };
  const scope = resolveAppScope(apps, store.settings, { portosAppId: PORTOS_APP_ID, maintainer: maintainer.effective });
  return { store, apps, overridesByApp, maintainer, scope };
}

/** Settings, maintainer state, app scope and the recent run log for the settings panel. */
export async function getOptimizerState() {
  const { store, maintainer, scope } = await readScope();
  return { settings: store.settings, defaults: DEFAULT_OPTIMIZER_SETTINGS, maintainer, apps: scope, runs: store.runs.map(presentRun) };
}

/** Owner settings patch; unknown keys never reach here (route schema). */
export async function updateOptimizerSettings(patch = {}) {
  await mutateStore(store => {
    store.settings = normalizeOptimizerSettings({ ...store.settings, ...patch });
  });
  console.log(`🗓️ Automation optimizer settings updated (${Object.keys(patch).join(', ') || 'no fields'})`);
  return getOptimizerState();
}

/**
 * What the optimizer agent reasons over: every in-scope app's automations (global cadence,
 * per-app override, effective cadence, last run), the owner's preferences, and the upcoming
 * timeline across ALL automations so new slots avoid existing launches. Pure reads, no process
 * spawns: the agent gathers repository activity (PR/issue/commit rates) itself.
 */
export async function buildOptimizerInventory() {
  const [{ store, apps, overridesByApp, maintainer, scope }, schedule, timezone, { getWorkflowGraph }] = await Promise.all([
    readScope(),
    loadSchedule(),
    getUserTimezone(),
    import('./workflow.js'),
  ]);
  const taskTypes = SELF_IMPROVEMENT_TASK_TYPES.filter(type => schedule.tasks?.[type]);
  const scopeById = new Map(scope.map(entry => [entry.id, entry]));

  const inventoryApps = apps.map(app => {
    const entry = scopeById.get(app.id);
    if (!entry.included) return { id: app.id, name: entry.name, included: false, reason: entry.reason };
    const overrides = overridesByApp.get(app.id) || {};
    const automations = Object.entries(overrides)
      .filter(([taskType]) => schedule.tasks?.[taskType])
      .map(([taskType, override]) => {
        const global = schedule.tasks[taskType];
        const perApp = schedule.executions?.[`task:${auditDomainFor(taskType)}`]?.perApp?.[app.id] || null;
        return {
          taskType,
          appEnabled: override.enabled === true,
          appInterval: override.interval ?? null,
          effectiveInterval: override.interval || globalCadence(global),
          globalEnabled: global.enabled !== false,
          perpetual: global.perpetual === true,
          lastRun: perApp?.lastRun ?? null,
          runCount: perApp?.count ?? 0,
        };
      });
    return { id: app.id, name: entry.name, included: true, isPortos: entry.isPortos, repoPath: app.repoPath || null, automations };
  });

  const graph = await getWorkflowGraph(optimizerGraphOptions(store.settings));
  const occurrencesByNode = new Map();
  for (const occurrence of graph.timeline.occurrences) {
    const list = occurrencesByNode.get(occurrence.nodeId) || [];
    if (list.length < INVENTORY_OCCURRENCES_PER_NODE) list.push({ at: occurrence.at, apps: occurrence.apps || null, collision: occurrence.collision === true });
    occurrencesByNode.set(occurrence.nodeId, list);
  }
  const timeline = graph.nodes
    .filter(node => node.enabled && occurrencesByNode.has(node.id))
    .map(node => ({ id: node.id, kind: node.kind, label: node.label, spawnsAgents: node.spawnsAgents === true, next: occurrencesByNode.get(node.id) }));

  return {
    generatedAt: new Date().toISOString(),
    timezone,
    settings: store.settings,
    maintainer,
    taskTypes: taskTypes.map(type => ({
      taskType: type,
      globalEnabled: schedule.tasks[type].enabled !== false,
      globalCadence: globalCadence(schedule.tasks[type]),
      perpetual: schedule.tasks[type].perpetual === true,
      selfStarting: startsItself(schedule.tasks[type]),
    })),
    apps: inventoryApps,
    timeline,
    collisionCount: graph.timeline.occurrences.filter(item => item.collision).length,
  };
}

const overrideFor = (overridesByApp, appId, taskType) => overridesByApp.get(appId)?.[auditDomainFor(taskType)];
const describeOverride = (override) => ({ enabled: override?.enabled === true, interval: override?.interval ?? null });

async function applyChanges(changes) {
  const byApp = new Map();
  for (const change of changes) {
    if (!byApp.has(change.appId)) byApp.set(change.appId, {});
    byApp.get(change.appId)[change.taskType] = change.patch;
  }
  const failed = new Set();
  for (const [appId, patches] of byApp) {
    const result = await updateAppTaskTypeOverrides(appId, patches).catch(err => {
      console.error(`❌ Automation optimizer: writing ${appId} overrides failed: ${err.message}`);
      return null;
    });
    if (!result) failed.add(appId);
  }
  return failed;
}

/**
 * Record (and in `auto` mode apply) a plan the optimizer agent submitted. Each change is
 * validated on its own: a refused change is logged with its reason and the rest still land.
 */
export async function submitOptimizerPlan({ summary, changes = [], notes = [], dryRun = false }, { source = 'agent', agentId = null, taskId = null } = {}) {
  const { store, scope, overridesByApp, apps } = await readScope();
  const schedule = await loadSchedule();
  const scopeMap = new Map(scope.map(entry => [entry.id, entry]));
  const taskTypes = new Set(SELF_IMPROVEMENT_TASK_TYPES.filter(type => schedule.tasks?.[type]));
  const globalInterval = (taskType) => globalCadence(schedule.tasks?.[taskType]);
  const appInterval = (appId, taskType) => overrideFor(overridesByApp, appId, taskType)?.interval || null;
  const selfStarting = (taskType) => startsItself(schedule.tasks?.[taskType]);
  const appNames = new Map(apps.map(app => [app.id, app.name || app.id]));

  const seen = new Set();
  const reviewed = changes.map(change => {
    const changeKey = `${change.appId}:${auditDomainFor(change.taskType)}`;
    const verdict = seen.has(changeKey)
      ? { ok: false, reason: 'duplicate change for the same automation in this plan', patch: null }
      : validatePlanChange(change, { scope: scopeMap, taskTypes, settings: store.settings, appInterval, globalInterval, selfStarting });
    seen.add(changeKey);
    const before = describeOverride(overrideFor(overridesByApp, change.appId, change.taskType));
    const after = verdict.ok ? { ...before, ...verdict.patch } : null;
    const unchanged = verdict.ok && after.enabled === before.enabled && after.interval === before.interval;
    return {
      appId: change.appId,
      appName: appNames.get(change.appId) || change.appId,
      taskType: change.taskType,
      reason: change.reason,
      before,
      after,
      patch: verdict.ok ? verdict.patch : null,
      status: !verdict.ok ? 'rejected' : unchanged ? 'unchanged' : 'proposed',
      rejection: verdict.reason,
    };
  });

  if (dryRun) return { dryRun: true, changes: reviewed.map(stripPatch) };

  const apply = store.settings.applyMode === 'auto';
  const pending = reviewed.filter(change => change.status === 'proposed');
  const failed = apply ? await applyChanges(pending) : new Set();
  const now = new Date().toISOString();
  for (const change of pending) {
    if (!apply) continue;
    change.status = failed.has(change.appId) ? 'failed' : 'applied';
  }
  const run = {
    id: newRunId(),
    createdAt: now,
    source,
    agentId,
    taskId,
    summary,
    notes,
    applyMode: store.settings.applyMode,
    appliedAt: apply && pending.length > 0 ? now : null,
    revertedAt: null,
    changes: reviewed,
  };
  run.status = runStatus(run);
  await mutateStore(fresh => { fresh.runs.unshift(run); });
  const counts = countByStatus(reviewed);
  console.log(`🗓️ Automation optimizer plan ${run.id}: ${counts.applied || 0} applied, ${counts.proposed || 0} proposed, ${counts.rejected || 0} rejected`);
  return { run: presentRun(run), collisionCount: apply ? await currentCollisionCount(store.settings) : null };
}

function countByStatus(changes) {
  return changes.reduce((acc, change) => ({ ...acc, [change.status]: (acc[change.status] || 0) + 1 }), {});
}

function runStatus(run) {
  const counts = countByStatus(run.changes);
  if (counts.proposed) return 'proposed';
  if (counts.applied && (counts.reverted || counts.failed)) return 'partial';
  if (counts.applied) return 'applied';
  if (counts.reverted || counts.superseded) return 'reverted';
  if (counts.failed) return 'failed';
  if (counts.dismissed) return 'dismissed';
  return 'no-change';
}

const stripPatch = ({ patch: _patch, ...change }) => change;
const presentRun = (run) => ({ ...run, changes: run.changes.map(stripPatch) });

async function currentCollisionCount(settings) {
  const { getWorkflowGraph } = await import('./workflow.js');
  const graph = await getWorkflowGraph(optimizerGraphOptions(settings)).catch(() => null);
  return graph ? graph.timeline.occurrences.filter(item => item.collision).length : null;
}

async function findRun(runId) {
  const store = await loadStore();
  const run = store.runs.find(entry => entry.id === runId);
  if (!run) throw new ServerError('Optimizer run not found', { status: 404, code: 'NOT_FOUND' });
  return run;
}

async function updateRun(runId, update) {
  await mutateStore(store => {
    const index = store.runs.findIndex(entry => entry.id === runId);
    if (index >= 0) store.runs[index] = update(store.runs[index]);
  });
}

/** Owner applies a run recorded in review mode (only its still-proposed changes). */
export async function applyOptimizerRun(runId) {
  const run = await findRun(runId);
  const pending = run.changes.filter(change => change.status === 'proposed' && change.patch);
  if (pending.length === 0) throw new ServerError('This run has no proposed changes left to apply', { status: 409, code: 'NOTHING_TO_APPLY' });
  const failed = await applyChanges(pending);
  const now = new Date().toISOString();
  const applied = new Map(pending.map(change => [`${change.appId}:${change.taskType}`, failed.has(change.appId) ? 'failed' : 'applied']));
  await updateRun(runId, current => {
    const next = { ...current, appliedAt: now, changes: current.changes.map(change => ({ ...change, status: applied.get(`${change.appId}:${change.taskType}`) || change.status })) };
    return { ...next, status: runStatus(next) };
  });
  console.log(`🗓️ Automation optimizer run ${runId} applied by owner (${pending.length - failed.size} app writes ok)`);
  return presentRun(await findRun(runId));
}

/**
 * Restore every applied change of a run to its recorded `before` values. A change the owner (or a
 * later run) has edited since is kept as it is now: revert undoes this run, never newer choices.
 */
export async function revertOptimizerRun(runId) {
  const run = await findRun(runId);
  const applied = run.changes.filter(change => change.status === 'applied');
  if (applied.length === 0) throw new ServerError('This run has no applied changes to revert', { status: 409, code: 'NOTHING_TO_REVERT' });
  const apps = await getActiveApps();
  const overridesByApp = await readOverridesByApp(apps.filter(app => applied.some(change => change.appId === app.id)));
  const key = change => `${change.appId}:${change.taskType}`;
  const superseded = new Set(applied.filter(change => {
    const current = describeOverride(overrideFor(overridesByApp, change.appId, change.taskType));
    return current.enabled !== change.after.enabled || current.interval !== change.after.interval;
  }).map(key));
  const restores = applied
    .filter(change => !superseded.has(key(change)))
    .map(change => ({ ...change, patch: { enabled: change.before.enabled, interval: change.before.interval } }));
  const failed = await applyChanges(restores);
  const now = new Date().toISOString();
  await updateRun(runId, current => {
    const next = {
      ...current,
      revertedAt: now,
      changes: current.changes.map(change => {
        if (change.status !== 'applied') return change;
        if (superseded.has(key(change))) return { ...change, status: 'superseded' };
        return failed.has(change.appId) ? change : { ...change, status: 'reverted' };
      }),
    };
    return { ...next, status: runStatus(next) };
  });
  console.log(`↩️ Automation optimizer run ${runId} reverted (${restores.length} restored, ${superseded.size} edited since and kept)`);
  return presentRun(await findRun(runId));
}

/** Owner dismisses a review-mode run without applying it. */
export async function dismissOptimizerRun(runId) {
  await findRun(runId);
  await updateRun(runId, current => {
    const next = { ...current, changes: current.changes.map(change => (change.status === 'proposed' ? { ...change, status: 'dismissed' } : change)) };
    return { ...next, status: runStatus(next) };
  });
  return presentRun(await findRun(runId));
}

