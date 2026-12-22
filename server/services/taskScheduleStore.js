/**
 * Persisted task schedule state and prompt-default compatibility upgrades.
 *
 * Storage: `file-primary` (`branchReconcileOutcome.retired` in `data/cos/task-schedule.json`) —
 * machine-local, never federated. Bounded display history (≤20 rows) that never authorizes cleanup or
 * gates completion; legacy receipt maps and obligations are normalized away under the schedule queue
 * while their inventory observations are kept.
 */

import { dashboardEvents } from './dashboardEvents.js';
import { reviewEvents } from './reviewEvents.js';
import { existsSync } from 'fs';
import { join } from 'path';
import { atomicWrite, ensureDir, readJSONFile, PATHS } from '../lib/fileUtils.js';
import { createFileWriteQueue } from '../lib/fileWriteQueue.js';
import { isPlainObject } from '../lib/objects.js';
import { foldAuditSchedule } from '../lib/auditScheduleCompatibility.js';
import { isAuditTaskType } from '../lib/auditCatalog.js';
import { currentTaskTypeName, taskExecutionKey as executionKey } from '../lib/scheduledTaskTypes.js';
import { emitLog } from './cos/cosEvents.js';
import { LEGACY_INTERVAL_TYPES, normalizeIntervalConfig } from './taskScheduleConstants.js';
import {
  DEFAULT_TASK_INTERVALS,
  createPrReviewerDefaultStages,
  enforceBranchReconcileBatch,
  enforceManagedAgentOptions
} from './taskScheduleRegistry.js';
import {
  DEFAULT_TASK_PROMPTS,
  promptMatchesShippedDefault,
  reconcileStoredPrompt
} from './taskPromptDefaults.js';

const DATA_DIR = PATHS.cos;
const SCHEDULE_FILE = join(DATA_DIR, 'task-schedule.json');
const queueScheduleWrite = createFileWriteQueue();

/**
 * Default schedule data structure (v2 - unified)
 */
const DEFAULT_SCHEDULE = {
  version: 2,
  retirementPolicyVersion: 2,
  auditDataInputsVersion: 1,
  lastUpdated: null,

  // Unified task intervals (applies to all apps including PortOS)
  tasks: {
    ...DEFAULT_TASK_INTERVALS
  },

  // Track last execution times
  // Format: 'task:security': { lastRun: timestamp, count: number, perApp: {} }
  executions: {},

  // On-demand task templates that can be triggered manually
  templates: []
};

async function ensureDataDir() {
  if (!existsSync(DATA_DIR)) {
    await ensureDir(DATA_DIR);
  }
}
/**
 * Migrate v1 schedule (selfImprovement + appImprovement) to v2 (unified tasks)
 */
function migrateScheduleV1toV2(schedule) {
  emitLog('info', 'Migrating task schedule from v1 to v2 (unified)', {}, '📅 TaskSchedule');

  const migrated = {
    version: 2,
    retirementPolicyVersion: schedule.retirementPolicyVersion ?? 1,
    auditDataInputsVersion: 1,
    lastUpdated: new Date().toISOString(),
    tasks: structuredClone(DEFAULT_TASK_INTERVALS),
    executions: {},
    templates: schedule.templates || [],
    onDemandRequests: schedule.onDemandRequests || [],
    ...(schedule.retiredAuditConfigs && { retiredAuditConfigs: schedule.retiredAuditConfigs })
  };

  // Merge selfImprovement settings into tasks (excluding cos-enhancement)
  if (schedule.selfImprovement) {
    for (const [storedType, config] of Object.entries(schedule.selfImprovement)) {
      if (storedType === 'cos-enhancement') continue; // Removed
      // A v1 schedule predates later renames (TASK_TYPE_RENAMES) — map them too,
      // or the defaults below have no key to merge the operator's config into.
      const taskType = currentTaskTypeName(storedType);
      // security stays as 'security' (was already named this in selfImprovement)
      if (migrated.tasks[taskType]) {
        migrated.tasks[taskType] = { ...migrated.tasks[taskType], ...config };
      }
    }
  }

  // Merge appImprovement settings into tasks
  if (schedule.appImprovement) {
    for (const [taskType, config] of Object.entries(schedule.appImprovement)) {
      // Rename security-audit → security
      const unifiedType = taskType === 'security-audit' ? 'security' : currentTaskTypeName(taskType);
      if (migrated.tasks[unifiedType]) {
        // If selfImprovement already set a non-default config, prefer it for overlapping types
        // unless appImprovement has a different non-default config
        const existing = migrated.tasks[unifiedType];
        const isExistingDefault = existing.type === DEFAULT_TASK_INTERVALS[unifiedType]?.type;
        const isNewDifferent = config.type !== (taskType === 'security-audit'
          ? LEGACY_INTERVAL_TYPES.WEEKLY : DEFAULT_TASK_INTERVALS[unifiedType]?.type);
        if (isExistingDefault || isNewDifferent) {
          migrated.tasks[unifiedType] = { ...existing, ...config };
        }
      }
    }
  }

  // Migrate execution keys: self-improve:X → task:X, app-improve:X → task:X
  if (schedule.executions) {
    for (const [key, data] of Object.entries(schedule.executions)) {
      let newKey = key;
      if (key.startsWith('self-improve:')) {
        const taskType = key.replace('self-improve:', '');
        if (taskType === 'cos-enhancement') continue; // Removed
        newKey = `task:${currentTaskTypeName(taskType)}`;
      } else if (key.startsWith('app-improve:')) {
        let taskType = key.replace('app-improve:', '');
        if (taskType === 'security-audit') taskType = 'security';
        newKey = `task:${currentTaskTypeName(taskType)}`;
      }

      if (migrated.executions[newKey]) {
        // Merge: combine counts, keep latest lastRun, merge perApp
        const existing = migrated.executions[newKey];
        existing.count = (existing.count || 0) + (data.count || 0);
        if (data.lastRun && (!existing.lastRun || new Date(data.lastRun) > new Date(existing.lastRun))) {
          existing.lastRun = data.lastRun;
        }
        if (data.perApp) {
          existing.perApp = { ...existing.perApp, ...data.perApp };
        }
      } else {
        migrated.executions[newKey] = { ...data };
      }
    }
  }

  // Populate prompts from defaults if missing
  for (const [taskType, config] of Object.entries(migrated.tasks)) {
    if (!config.prompt && DEFAULT_TASK_PROMPTS[taskType]) {
      config.prompt = DEFAULT_TASK_PROMPTS[taskType];
    }
  }

  // v1 schedules predate the v2 merge loop below, so apply the narrow
  // pr-reviewer pipeline migration here as well. Otherwise an install that
  // jumps directly from v1 would keep the old two-stage shape on disk even
  // though the runtime can only safely dispatch the new eligibility boundary.
  migrateLegacyPrReviewerPipeline(migrated.tasks?.['pr-reviewer']);

  return migrated;
}

/**
 * Add the eligibility boundary to the former two-stage pr-reviewer default.
 * This is deliberately narrow: a user-customized pipeline is left alone for
 * the schedule UI to preserve, while the exact shipped security → review shape
 * is upgraded in place. The runtime generator still enforces the gate for a
 * hand-edited/legacy shape that reaches dispatch without this save.
 */
function migrateLegacyPrReviewerPipeline(config) {
  const stages = config?.taskMetadata?.pipeline?.stages;
  if (!Array.isArray(stages) || stages.length !== 2) return false;
  const [security, review] = stages;
  if (security?.promptKey !== 'pr-reviewer-security' || review?.promptKey !== 'pr-reviewer-review') return false;
  if (security.role || review.role || (review.executionProfile && review.executionProfile !== 'public-review')) return false;

  const [defaultSecurity, defaultEligibility, defaultActions] = createPrReviewerDefaultStages();
  config.taskMetadata = {
    ...config.taskMetadata,
    pipeline: {
      ...config.taskMetadata.pipeline,
      stages: [
        { ...defaultSecurity, ...security, role: 'security' },
        { ...defaultEligibility },
        { ...defaultActions, ...review, role: 'actions', executionProfile: defaultActions.executionProfile },
      ],
    },
  };
  return true;
}

/** Retire the former receipt ledger during the existing serialized read repair.
 * Current inventory is checked separately against Git; history is display only. */
function normalizeRetirementRecords(schedule) {
  let changed = false;
  const records = schedule.executions?.['task:branch-reconcile'];
  for (const record of [records, ...Object.values(records?.perApp || {})]) {
    const outcome = record?.branchReconcileOutcome;
    if (!outcome) continue;
    const obsolete = ['retirementObligations', 'retirementReceiptIdentities', 'retirementReceiptEvidence',
      'initializedRetirements', 'legacyRetirementTransition', 'recoveredPreservations'];
    // Preserve observations as inventory until fresh path/ref inspection. No
    // historical proof is needed to discard a vanished ephemeral checkout.
    if (Array.isArray(outcome.retirementObligations)) {
      const rows = outcome.remaining || [];
      for (const row of outcome.retirementObligations) {
        if (!rows.some(current => current.path === row.path && current.branch === row.branch && current.head === row.head)) rows.push(row);
      }
      outcome.remaining = rows;
    }
    for (const key of obsolete) if (Object.hasOwn(outcome, key)) { delete outcome[key]; changed = true; }
    if (Array.isArray(outcome.retired)) {
      if (outcome.retired.length > 20) { outcome.retired = outcome.retired.slice(0, 20); changed = true; }
      for (const row of outcome.retired) if (Object.hasOwn(row, 'settledObservations')) { delete row.settledObservations; changed = true; }
    }
    if (['retirement-provenance-unverified', 'legacy-retirement-records-pending', 'historical-preservation-unresolved'].includes(outcome.reason)) {
      Object.assign(outcome, { status: 'incomplete', reason: 'inventory-refresh-required',
        nextAction: 'Refresh branch reconciliation to inspect current local paths and refs.' });
      changed = true;
    }
  }
  return changed;
}

/**
 * Read and normalize schedule data without deciding whether the normalized
 * result should be persisted. Callers that mutate the result must do so inside
 * `queueScheduleWrite`, otherwise two stale snapshots can still overwrite each
 * other even when the final atomic writes are individually serialized.
 */
async function readSchedule({ ensureDirectory = true } = {}) {
  if (ensureDirectory) await ensureDataDir();

  const loaded = await readJSONFile(SCHEDULE_FILE, null, { strict: true });
  if (!loaded) {
    return { schedule: structuredClone(DEFAULT_SCHEDULE), needsSave: false };
  }

  let executionStateNormalized = foldAuditSchedule(loaded, promptMatchesShippedDefault);
  if (normalizeRetirementRecords(loaded)) executionStateNormalized = true;
  // Older global execution records can predate per-app history. Normalize before
  // the v1/v2 split so status, readiness and the first app write share the shape.
  for (const record of Object.values(loaded.executions || {})) {
    if (isPlainObject(record) && record.perApp == null) {
      record.perApp = {};
      executionStateNormalized = true;
    }
  }

  // Auto-migrate v1 → v2
  if (!loaded.version || loaded.version === 1) {
    const migrated = migrateScheduleV1toV2(loaded);
    return { schedule: migrated, needsSave: true };
  }

  // v2: merge each task config with its default to backfill new fields
  // Deep-merge taskMetadata so new default keys are inherited unless explicitly overridden
  const mergedTasks = {};
  for (const taskType of Object.keys(DEFAULT_TASK_INTERVALS)) {
    const defaultTask = DEFAULT_TASK_INTERVALS[taskType];
    const loadedTask = loaded.tasks?.[taskType] || {};
    const merged = { ...defaultTask, ...loadedTask };
    // A shipped task's feature association is code-owned, like its identity.
    // Do not let a stale persisted snapshot retain, replace, or remove the gate
    // when a later PortOS version changes the registry.
    if (defaultTask.feature) merged.feature = defaultTask.feature;
    else delete merged.feature;
    // Deep-merge taskMetadata: preserve explicit null (clears metadata), otherwise merge defaults with stored
    // Only spread if loadedTask.taskMetadata is a plain object to avoid corrupting config
    if (defaultTask.taskMetadata && loadedTask.taskMetadata !== null) {
      const storedMeta = loadedTask.taskMetadata;
      merged.taskMetadata = { ...defaultTask.taskMetadata, ...(isPlainObject(storedMeta) ? storedMeta : {}) };
    }
    if (taskType === 'pr-reviewer' && migrateLegacyPrReviewerPipeline(merged)) {
      // The migration is applied below while the normal schedule read is still
      // deciding whether this normalized snapshot needs persistence.
      // `needsSave` is declared after this merge loop, so mark it on the task
      // and detect it in the pass that enforces managed settings.
      merged.__prReviewerPipelineMigrated = true;
    }
    mergedTasks[taskType] = merged;
  }
  // Preserve any extra task types from loaded that aren't in defaults
  for (const taskType of Object.keys(loaded.tasks || {})) {
    if (!mergedTasks[taskType]) {
      mergedTasks[taskType] = loaded.tasks[taskType];
    }
  }

  // One-time backfill for persisted v2 schedules that predate audit-slice-history
  // and lane-health defaults (#12088, #12090): `{ ...defaultTask, ...loadedTask }`
  // above let stale persisted `dataInputs` hide both inputs, preventing re-verification.
  let auditDataInputsUpgraded = false;
  if ((loaded.auditDataInputsVersion ?? 0) < 1) {
    for (const [taskType, config] of Object.entries(mergedTasks)) {
      if (!isAuditTaskType(taskType)) continue;
      const current = Array.isArray(config.dataInputs) ? config.dataInputs : [];
      const upgraded = [...new Set([...current, 'audit-slice-history', 'lane-health'])];
      if (upgraded.length !== current.length) config.dataInputs = upgraded;
    }
    auditDataInputsUpgraded = true;
  }

  const schedule = {
    ...DEFAULT_SCHEDULE,
    // Pre-transition stores retain their compatibility semantics until migration
    // 443 freezes their historical observations. Fresh installs start at v2.
    retirementPolicyVersion: loaded.retirementPolicyVersion ?? 1,
    ...loaded,
    auditDataInputsVersion: 1,
    tasks: mergedTasks,
    executions: loaded.executions || {},
    templates: loaded.templates || []
  };

  // Populate prompts from defaults if missing, and auto-upgrade stale defaults
  let needsSave = executionStateNormalized || auditDataInputsUpgraded;
  for (const [taskType, config] of Object.entries(schedule.tasks)) {
    if (config.__prReviewerPipelineMigrated) {
      delete config.__prReviewerPipelineMigrated;
      needsSave = true;
    }
    if (enforceManagedAgentOptions(taskType, config)) needsSave = true;
    if (enforceBranchReconcileBatch(taskType, config)) needsSave = true;
    // Collapse a retired cadence type (rotation/daily/weekly/once/custom/
    // perpetual) onto the two-variant model + orthogonal `perpetual` flag, so an
    // un-migrated schedule file — or one written by an older peer — is valid in
    // memory and rewritten on the next save.
    if (normalizeIntervalConfig(config)) needsSave = true;
    // Stamp a creation timestamp the first time we see a task so the cron
    // catch-up bound (shouldRunTask) never replays a slot that predates the
    // task. Backfilling to "now" is conservative: it only suppresses catch-up
    // for slots already in the past — future slots fire on their real cadence.
    if (!config.createdAt) {
      config.createdAt = new Date().toISOString();
      needsSave = true;
    }
    const { changed, ...promptFields } = reconcileStoredPrompt(config, taskType);
    if (changed) {
      if (config.prompt && config.prompt !== promptFields.prompt) {
        emitLog('info', `Upgrading ${taskType} prompt to v${promptFields.promptVersion}`, { taskType }, '📅 TaskSchedule');
      }
      Object.assign(config, promptFields);
      needsSave = true;
    }
  }

  return { schedule, needsSave };
}

/** Normalize an observation without creating directories or saving compatibility repairs. */
export async function readScheduleSnapshot() {
  return (await readSchedule({ ensureDirectory: false })).schedule;
}

/**
 * Load schedule data (auto-migrates from v1 if needed).
 *
 * Normal reads stay off the queue unless compatibility repair is needed. When
 * repair is needed, discard the pre-queue snapshot and read it again inside a
 * queued turn so a concurrent mutation cannot be overwritten by stale repair
 * data.
 */
export async function loadSchedule() {
  const initial = await readSchedule();
  if (!initial.needsSave) return initial.schedule;

  return queueScheduleWrite(async () => {
    const current = await readSchedule();
    if (current.needsSave) await saveScheduleNow(current.schedule);
    return current.schedule;
  });
}

/**
 * Serialize a complete schedule read-modify-write cycle.
 *
 * `mutate` receives the freshest normalized schedule and must return
 * `{ result, changed }`. `changed: false` preserves no-op callers' no-write
 * behavior, while compatibility repairs discovered during the read still save.
 */
export async function updateSchedule(mutate) {
  return queueScheduleWrite(async () => {
    const { schedule, needsSave } = await readSchedule();
    const { result, changed } = await mutate(schedule);
    if (needsSave || changed) await saveScheduleNow(schedule);
    return result;
  });
}

/**
 * Reset execution history for a task type
 */
export async function resetExecutionHistory(taskType, appId = null) {
  const { wasParked, ...result } = await updateSchedule(async (schedule) => {
    const key = executionKey(taskType);
    const execution = schedule.executions[key];

    if (!execution) {
      return { result: { error: 'No execution history found' }, changed: false };
    }

    const wasParked = appId
      ? Boolean(execution.perApp?.[appId]?.failureParkedAt)
      : Boolean(execution.failureParkedAt || Object.values(execution.perApp || {}).some(record => record?.failureParkedAt));
    if (appId) {
      if (execution.perApp?.[appId]) delete execution.perApp[appId];
    } else {
      delete schedule.executions[key];
    }

    return { result: { success: true, taskType, appId, wasParked }, changed: true };
  });

  if (result.error) return result;
  if (wasParked) reviewEvents.emit('queue:changed');
  emitLog('info', `Reset execution history for ${taskType}`, { appId }, '📅 TaskSchedule');

  return result;
}

/**
 * The park record lives ALONGSIDE the execution record (global or per-app), so a
 * perpetual task's "parked until" survives restarts the same way `lastRun` does.
 * Returns the execution sub-record that holds the park fields, creating the
 * skeleton if absent.
 */
export function ensureExecutionRecord(schedule, taskType, appId) {
  const key = executionKey(taskType);
  if (!schedule.executions[key]) {
    schedule.executions[key] = { lastRun: null, count: 0, perApp: {} };
  }
  const top = schedule.executions[key];
  if (appId) {
    if (!top.perApp) top.perApp = {};
    if (!top.perApp[appId]) top.perApp[appId] = { lastRun: null, count: 0 };
    return top.perApp[appId];
  }
  return top;
}

/**
 * Resolve the EXISTING execution sub-record (global or per-app) without creating
 * it — the read-only counterpart to ensureExecutionRecord. Returns null when the
 * task (or that app) has no record yet.
 */
export function resolveExecutionRecord(schedule, taskType, appId = null) {
  const top = schedule.executions[executionKey(taskType)];
  if (!top) return null;
  return (appId ? top.perApp?.[appId] : top) || null;
}

/** Drop the blocked clock slots of a task type, in every scope, inside a schedule write. */
export function dropHeldSlots(schedule, taskType) {
  const top = schedule.executions[executionKey(taskType)];
  for (const record of top ? [top, ...Object.values(top.perApp || {})] : []) delete record.heldSlotAt;
}

/** Drop the blocked clock slots of `{ taskType, appId }` scopes whose app-level schedule was edited. */
export async function clearHeldSlots(scopes) {
  return updateSchedule(async (schedule) => {
    let changed = false;
    for (const { taskType, appId } of scopes) {
      const record = resolveExecutionRecord(schedule, taskType, appId);
      if (!record?.heldSlotAt) continue;
      delete record.heldSlotAt;
      changed = true;
    }
    return { result: changed, changed };
  });
}

async function saveScheduleNow(schedule) {
  await ensureDataDir();
  schedule.lastUpdated = new Date().toISOString();
  await atomicWrite(SCHEDULE_FILE, schedule);
  dashboardEvents.emit('cos:schedule:changed');
}

export function saveSchedule(schedule) {
  return queueScheduleWrite(() => saveScheduleNow(schedule));
}

/**
 * Own the schedule queue through an out-of-band restore and compatibility repair.
 * Acquire after the snapshot cut, but before settings/CoS locks: a schedule
 * mutation may consult CoS state. Never call queued schedule APIs in `transfer`.
 */
export function withLiveTaskScheduleRestore(transfer) {
  return queueScheduleWrite(async () => {
    const [result] = await Promise.allSettled([Promise.resolve().then(transfer)]);
    const [reload] = await Promise.allSettled([(async () => {
      const { schedule, needsSave } = await readSchedule();
      if (needsSave) await saveScheduleNow(schedule);
      else dashboardEvents.emit('cos:schedule:changed');
    })()]);
    if (reload.status === 'rejected') {
      const message = `Task schedule reconciliation failed: ${reload.reason.message}`;
      const error = new Error(result.status === 'rejected'
        ? `${result.reason.message}. ${message}` : message,
      { cause: result.status === 'rejected' ? result.reason : reload.reason });
      if (result.status === 'rejected' && result.reason.code) error.code = result.reason.code;
      throw error;
    }
    if (result.status === 'rejected') throw result.reason;
    return result.value;
  });
}
