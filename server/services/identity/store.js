/**
 * Identity goal and longevity store — normalization and serialized file writes.
 *
 * PortOS-only planning data is file-primary (`data/digital-twin/goals.json`) and
 * federated through the dataSync `goals` category. Shared fields use MortalLoom
 * when enabled, for local edits and accepted peer changes. Progress entries may carry an optional daily-review `sourceKey`; mutations replace only matching entries, and
 * legacy entries get no backfill because their provenance cannot be assigned safely.
 */
import { meatspaceEvents } from '../meatspace/meatspaceEvents.js';
import { dashboardEvents } from '../dashboardEvents.js';
import { join } from 'node:path';
import { atomicWrite, PATHS, ensureDir, readJSONFileStrict, readJSONFile } from '../../lib/fileUtils.js';
import { isMortalLoomEnabled, mlArrayIfEnabled, mlApplyGoalChanges, mlApplyPeerGoalChanges, mlStorePath } from '../mortalLoomStore.js';
import { nativeGoalId, overlayMortalLoomGoals } from '../mortalLoomGoals.js';
import { stampGoalEntries } from './goalEntries.js';
import { uniteGoalIds } from './goalIds.js';
import { applyAppGoalChanges, forgetDeletedGoals } from './goalDeletion.js';
import { forgetAppEntries, notePeerPush, readAppEntries, rememberAppEntries, stampAppEdits, stampAppEntries } from './goalAppEntries.js';
import { createKeyCachedQueue } from '../../lib/createKeyCachedQueue.js';
import { getInstanceId, UNKNOWN_INSTANCE_ID } from '../instanceIdentity.js';

// === Goal normalization defaults ===

export const PORTOS_GOAL_DEFAULTS = {
  parentId: null,
  tags: [],
  linkedActivities: [],
  linkedCalendars: [],
  progress: 0,
  progressHistory: [],
  todos: [],
  targetDate: null,
  timeBlockConfig: null,
  scheduledEvents: [],
  checkIns: [],
  milestones: [],
  goalType: 'standard',
  // A PortOS-created goal always gets `status: 'active'` (`createGoal` in goals.js), but a
  // MortalLoom-synced one may carry no status at all — and this is the ONLY normalization it
  // passes through. Without a default the codebase splits on what that means: the voice tools
  // and the Character card treat a status-less goal as active, while check-in scheduling,
  // Telegram digests, insights, jobGates, and getGoalsTree's own urgency enrichment all test
  // `status === 'active'` and silently skip it. Same goal, listed in one place and invisible in
  // the other. Defaulting here makes both readings agree at the sync boundary (#4123).
  status: 'active'
};

// A falsy status — absent, null, or '' — is never a legitimate value (there is no "no status"
// goal state), so it collapses to the default rather than surviving the spread. That is what
// makes the strict `status === 'active'` consumers agree with the lenient
// `status === 'active' || !status` ones for every normalized goal: the set of goals the lenient
// predicate calls active is exactly the set this stamps 'active'. A plain `{ ...defaults, ...g }`
// would let an explicit `status: null` from MortalLoom re-open the split.
export const normalizeGoal = g => {
  const merged = { ...PORTOS_GOAL_DEFAULTS, ...g };
  return merged.status ? merged : { ...merged, status: PORTOS_GOAL_DEFAULTS.status };
};

// === File paths ===

export const IDENTITY_DIR = PATHS.digitalTwin;
export const IDENTITY_FILE = join(IDENTITY_DIR, 'identity.json');
export const CHRONOTYPE_FILE = join(IDENTITY_DIR, 'chronotype.json');
export const LONGEVITY_FILE = join(IDENTITY_DIR, 'longevity.json');
export const GOALS_FILE = join(IDENTITY_DIR, 'goals.json');

// === Default Data Structures ===

// US Social Security Administration actuarial baseline by decade (average M/F)
export const SSA_BASELINE_LIFE_EXPECTANCY = 78.5;

export const DEFAULT_IDENTITY = {
  sections: {
    genome: { status: 'unavailable', label: 'Genome', updatedAt: null },
    chronotype: { status: 'unavailable', label: 'Chronotype', updatedAt: null },
    longevity: { status: 'unavailable', label: 'Longevity', updatedAt: null },
    aesthetics: { status: 'unavailable', label: 'Aesthetics', updatedAt: null },
    goals: { status: 'unavailable', label: 'Goals', updatedAt: null }
  },
  updatedAt: null
};

export const DEFAULT_CHRONOTYPE = {
  type: 'intermediate',
  confidence: 0,
  geneticMarkers: {},
  caffeineMarkers: {},
  behavioralData: null,
  recommendations: null,
  derivedAt: null
};

export const DEFAULT_LONGEVITY = {
  longevityMarkers: {},
  cardiovascularMarkers: {},
  longevityScore: 0,
  cardiovascularRisk: 0,
  lifeExpectancy: {
    baseline: SSA_BASELINE_LIFE_EXPECTANCY,
    adjusted: null,
    longevityAdjustment: 0,
    cardiovascularAdjustment: 0
  },
  confidence: 0,
  derivedAt: null
};

export const DEFAULT_GOALS = {
  birthDate: null,
  lifeExpectancy: null,
  timeHorizons: null,
  goals: [],
  updatedAt: null
};

// === File I/O ===

export async function ensureIdentityDir() {
  await ensureDir(IDENTITY_DIR, { mode: 0o700 });
}

/**
 * @param {string} filePath
 * @param {*} defaultVal
 * @param {{ strict?: boolean }} [options] - `strict: true` throws when `filePath`
 *   exists but can't be read or parsed, instead of silently returning `defaultVal`.
 *   Off by default so every existing caller keeps the fallback. Callers that COUNT
 *   what they load opt in, so an unreadable file can't report as an empty one
 *   (#2726). A genuinely absent file (never written) still returns `defaultVal`
 *   under strict — that IS a trustworthy empty.
 */
export async function loadJSON(filePath, defaultVal, options) {
  return (await loadWithAppGoals(filePath, defaultVal, options)).data;
}

/** `appGoals` is the companion app's own list, or `null` when it did not supply one. */
async function loadWithAppGoals(filePath, defaultVal, { strict = false } = {}) {
  // `readJSONFileStrict` rather than tryReadFile+safeJSONParse: both of those
  // swallow, so together they can't tell "no goals yet" from "goals.json is
  // corrupt" — and this is the read the Strategist skill counts. Passing `null` as
  // its default (rather than `defaultVal`) keeps "the file gave us nothing" legible
  // here: a parsed file can never BE null (bare `null` fails validation), so `value`
  // is null exactly when the file was absent, unreadable, or corrupt.
  const { ok, value } = await readJSONFileStrict(filePath, null);
  const data = value ?? structuredClone(defaultVal);
  // When MortalLoom iCloud sync is enabled, the goals array is sourced from
  // MortalLoom.json; birthDate and lifeExpectancy metadata stay in local PortOS.
  let mlGoals = null;
  if (filePath === GOALS_FILE) {
    // Forward strict into the ML probe so an enabled-but-unreadable MortalLoom
    // store throws here rather than returning null and falling through to a local
    // file that may be a genuine ENOENT and score a fake 0 (#2742). A readable
    // store with no `goals` key returns null (not a throw) and falls through to
    // the local mirror below — see mlArrayIfEnabled's semantic note.
    mlGoals = await mlArrayIfEnabled('goals', { strict });
    if (mlGoals) data.goals = overlayMortalLoomGoals(mlGoals, uniteGoalIds(data.goals)).map(normalizeGoal);
  }
  // Strictness gates on the source that actually supplies the counted array, which
  // is why this sits AFTER the MortalLoom probe. On an ML-backed install the local
  // file contributes only birthDate/lifeExpectancy metadata — failing to read it
  // costs no goals, so reporting Strategist "unavailable" off it would be a lie in
  // the opposite direction: the goals were right there and readable.
  if (strict && !ok && !mlGoals) {
    throw Object.assign(new Error(`Unreadable identity file: ${filePath}`), {
      code: 'UNREADABLE_STORE',
      // Host path stays in server logs; the HTTP envelope uses this message.
      responseMessage: 'Durable data store is unreadable',
    });
  }
  return { data, appGoals: mlGoals };
}

export async function saveJSON(filePath, data) {
  await ensureIdentityDir();
  await atomicWrite(filePath, data, { mode: 0o600, dirMode: 0o700 });
  if (filePath === LONGEVITY_FILE) meatspaceEvents.emit('death-clock:changed', {});
  if (filePath === GOALS_FILE) dashboardEvents.emit('goals:changed');
}

function retainedLocalGoals(localGoals, before, next) {
  // Native deletes must not be resurrected just because a local planning
  // overlay survives, but avoid erasing unrelated locally-created/federated
  // work when refreshing the overlay for the matching cloud records.
  const shared = new Set([...before.goals, ...next.goals].map(goal => nativeGoalId(goal.id) ?? goal.id));
  const kept = (localGoals ?? []).filter(goal => !shared.has(nativeGoalId(goal.id) ?? goal.id));
  return { ...next, goals: [...kept, ...next.goals] };
}

// Shared by local derivations and peer sync, including the reads that inform their writes.
export const queueDerivedIdentityWrite = createKeyCachedQueue();

// Serializes goals.json read-modify-write across every caller that must run slow
// work (an LLM call per goal, Google Calendar round-trips) BEFORE the write.
// Doing the slow work first, then re-reading goals.json inside `fn` right before
// saving, is what keeps a concurrent edit (a new progress entry, a goal edit or
// create) from being clobbered by a stale snapshot captured before the slow work
// started (#8755). The single shared queue key ('goals') also protects two
// concurrent mutators (e.g. check-in + calendar scheduler) from interleaving
// their own reads/writes.
const goalsQueue = createKeyCachedQueue();

const goalDates = goal => JSON.stringify([
  goal?.targetDate ?? null, (goal?.milestones ?? []).filter(m => m.targetDate).map(m => [m.id, m.targetDate]),
]);

/** Remember on each goal whose dates changed that they were set here: that machine alerts on the day (goalDateAlerts.js). */
async function stampDateInstance(before, next) {
  const prior = new Map((before ?? []).map(goal => [goal.id, goal]));
  const moved = (next ?? []).filter(goal => goalDates(goal) !== goalDates(prior.get(goal.id)));
  if (moved.length === 0) return;
  const instanceId = await getInstanceId();
  if (instanceId === UNKNOWN_INSTANCE_ID) return;
  for (const goal of moved) goal.dateInstanceId = instanceId;
}

/**
 * @param {(goals: object) => (object | Promise<object>)} fn - receives a freshly
 *   loaded goals document (post any earlier slow work in the caller) and returns
 *   the document to persist. Run serialized against every other `mutateGoals`
 *   call so two in-flight mutations can't race a load/save pair.
 * Unchanged documents are not written. `localOnly` is for imports and derived
 * metadata, which own no native iCloud edit. Peer sync uses `mergePeerGoals`.
 * With MortalLoom sync on, a write also records what the app edited, deleted or brought back since the last one.
 * @returns {Promise<object>} the saved goals document.
 */
export function mutateGoals(fn, { localOnly = false } = {}) {
  return goalsQueue('goals', async () => {
    const local = await readJSONFile(GOALS_FILE, structuredClone(DEFAULT_GOALS), { strict: true });
    const enabled = await isMortalLoomEnabled();
    // Edits made with sync off never reach the app's store, so what it held is stale afterwards.
    if (!enabled) await forgetAppEntries();
    const synced = !localOnly && enabled;
    if (synced) local.goals = uniteGoalIds(local.goals);
    const { data: goals, appGoals } = synced
      ? await loadWithAppGoals(GOALS_FILE, DEFAULT_GOALS, { strict: true })
      : { data: local, appGoals: null };
    const storePath = appGoals && await mlStorePath();
    const remembered = appGoals && await readAppEntries(storePath);
    const before = structuredClone(goals);
    // After the copy: the app's view already lacks a deleted goal, so only this makes the write save it.
    const appChanges = appGoals && await applyAppGoalChanges(goals, { remembered, storePath, appGoals, local });
    const next = await fn(goals);
    if (!localOnly) {
      stampGoalEntries(before.goals, next.goals);
      await stampDateInstance(before.goals, next.goals);
    }
    if (appGoals) {
      stampAppEntries(remembered, appGoals, local.goals, next.goals);
      stampAppEdits(appGoals, local.goals, next.goals);
    }
    let pushed = false;
    if (JSON.stringify(next) !== JSON.stringify(before)) {
      const goalsChanged = JSON.stringify(before.goals) !== JSON.stringify(next.goals);
      if (synced && goalsChanged) pushed = await mlApplyGoalChanges(before.goals, next.goals);
      await saveJSON(GOALS_FILE, synced ? retainedLocalGoals(appChanges?.localGoals ?? local.goals, before, next) : next);
      // Not awaited: a caller can hold a queue that the cleanup waits for, as the Telegram check-in log does.
      forgetDeletedGoals(appChanges?.deletedIds ?? [])
        .catch((err) => console.error(`❌ Cleanup after goals deleted in MortalLoom failed: ${err.code || err.name}`));
    }
    // Only after the goals write: a crash in between leaves the older memory, which repeats the check.
    if (appGoals) {
      await rememberAppEntries(storePath, remembered, { read: appGoals, pushed: pushed || appGoals, saved: next.goals, keptIds: appChanges.keptIds });
    }
    return next;
  });
}

/**
 * Merge a peer's goals into goals.json. `merge` edits the document in place and its result is returned.
 * With MortalLoom sync on, the app's store takes the same changes first (#28251): goal reads show the
 * store, so without them the next write here would undo the peer's change. When the store refuses,
 * this throws and saves nothing, and the next sync tries again.
 */
export function mergePeerGoals(merge) {
  return goalsQueue('goals', async () => {
    const stored = await readJSONFile(GOALS_FILE, structuredClone(DEFAULT_GOALS), { strict: true });
    const enabled = await isMortalLoomEnabled();
    if (!enabled) await forgetAppEntries();
    // Two copies of a goal become one before the comparison, so that their merge is no peer change.
    const goals = { ...stored, goals: uniteGoalIds(stored.goals) };
    const before = structuredClone(goals.goals);
    const result = await merge(goals);
    if (JSON.stringify(goals) === JSON.stringify(stored)) return result;
    const storePath = enabled && await mlStorePath();
    const pushed = enabled && await mlApplyPeerGoalChanges(before, goals.goals);
    await saveJSON(GOALS_FILE, goals);
    if (pushed) await notePeerPush(storePath, pushed);
    return result;
  });
}

/** Edit the fresh document in place while returning a caller-specific result. */
export async function editGoals(fn, options) {
  let result;
  await mutateGoals(async goals => {
    result = await fn(goals);
    return goals;
  }, options);
  return result;
}
