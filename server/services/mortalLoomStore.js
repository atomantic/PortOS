/**
 * MortalLoom iCloud store adapter.
 *
 * When "Use MortalLoom iCloud" is enabled in PortOS Settings, this module is
 * the single source of truth for all shared reads and writes. Both this PortOS
 * server and the MortalLoom iOS/macOS app read/write the same MortalLoom.json
 * in the app's iCloud ubiquity container, so adding data on either side shows
 * up on the other after iCloud sync completes.
 *
 * Storage: `file-primary` — syncs through iCloud with the MortalLoom app, never
 * through PortOS federation. The file must stay a file to preserve that sync
 * boundary, which PortOS does not own. Goal changes that peer sync accepted are
 * written into it field by field, like an edit made here (`mlApplyPeerGoalChanges`).
 *
 * iCloud materialization + 10s watcher live in `mortalLoom/icloudWatcher.js`,
 * domain record helpers in `mortalLoom/recordHelpers.js`, and Settings status +
 * PortOS importer in `mortalLoom/importer.js`. All public exports are preserved
 * here for zero caller churn.
 */

import { dashboardEvents } from './dashboardEvents.js';
import { invalidateMortalLoomChanges } from './meatspace/meatspaceEvents.js';
import { safeJSONParse } from '../lib/fileUtils.js';
import { ICLOUD_NOT_MATERIALIZED, readIfMaterialized, requestMaterialization } from '../lib/icloudFile.js';
import { canonicalStringify } from '../lib/objects.js';
import { createFileWriteQueue } from '../lib/fileWriteQueue.js';
import { getSettings } from './settings.js';
import {
  commitMortalLoomRevision,
  inspectMortalLoomTarget,
  listMortalLoomSnapshots,
  mortalLoomRevision,
  readMortalLoomCommitReceipt,
  readMortalLoomSnapshot,
  recordMortalLoomCommit,
  storeFailure,
} from './mortalLoomCommit.js';
import {
  summarizeMortalLoomHistory,
  suspiciousMortalLoomContraction,
  verifiedMortalLoomCommitReceipt,
  verifyMortalLoomStore,
} from './mortalLoomSchema.js';
import { applyMortalLoomGoalChanges, hasMortalLoomGoalChanges, hasPeerGoalChanges, mergePeerGoalChanges } from './mortalLoomGoals.js';
import { narrowAppEntries } from './identity/goalAppEntries.js';
import {
  normalizePath,
  withTransientRetry,
  materializeNow,
  readStoreAtPath,
  resolvePath,
} from './mortalLoom/icloudWatcher.js';
import { createRecordMutators } from './mortalLoom/recordHelpers.js';
import { createGetStatus } from './mortalLoom/importer.js';

export {
  TRANSIENT_RETRY_DELAYS_MS,
  _setRetryDelaysForTest,
  MATERIALIZE_TIMEOUT_MS,
  _setMaterializeTimeoutForTest,
  _resetMortalLoomInitForTest,
  initMortalLoomStore,
  isMortalLoomEnabled,
} from './mortalLoom/icloudWatcher.js';
export {
  newMortalLoomId,
  mlGetProfileIfEnabled,
  mlIdAtDateIndex,
  mlArrayIfEnabled,
  buildDailyLogFromMortalLoom,
  readDailyLogIfEnabled,
} from './mortalLoom/recordHelpers.js';
export { MORTALLOOM_APP_STORE_URL, importToPortOS } from './mortalLoom/importer.js';

const ARRAY_KEYS = [
  'alcoholDrinks', 'alcoholPresets', 'bloodTests', 'bodyEntries',
  'epigeneticTests', 'eyeExams', 'goals', 'habits', 'healthMetrics',
  'nicotineEntries', 'nicotinePresets', 'saunaPresets', 'saunaSessions'
];

/** The file that goal reads and writes use, so a remembered read is never compared with another store. */
export { resolvePath as mlStorePath };

export async function readStore() {
  return readStoreAtPath(await resolvePath());
}

// One in-process tail plus a cross-process revision check at the storage boundary.
const queueStoreWrite = createFileWriteQueue();

async function getWritablePath() {
  const settings = await getSettings();
  const path = normalizePath(settings?.mortalloom?.path);
  if (!path) throw new Error('MortalLoom tests must configure an isolated temporary store');
  if (!settings?.mortalloom?.enabled) throw storeFailure('disabled');
  return path;
}

async function readWritableBytes(path) {
  try {
    await inspectMortalLoomTarget(path);
  } catch (error) {
    if (error.code === 'MORTALLOOM_NOT_CURRENT') requestMaterialization(path, { label: 'MortalLoom store' });
    throw error;
  }
  const load = () => withTransientRetry(() => readIfMaterialized(path, { encoding: null, label: 'MortalLoom store' }));
  let bytes;
  try { bytes = await load(); }
  catch (error) {
    if (error.code === ICLOUD_NOT_MATERIALIZED && await materializeNow(path)) {
      bytes = await load().catch(() => { throw storeFailure('notCurrent'); });
    } else {
      throw storeFailure(error.code === 'ENOENT' ? 'missing' : error.code === ICLOUD_NOT_MATERIALIZED ? 'notCurrent' : 'unavailable');
    }
  }
  return Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
}

async function getVerifiedRecoveryCopy(path, id) {
  const bytes = await readMortalLoomSnapshot(path, id);
  return { bytes, data: parseWritableStore(bytes) };
}

async function contractionComparedWithRecovery(path, candidate, revision, rows) {
  const receipt = verifiedMortalLoomCommitReceipt(await readMortalLoomCommitReceipt(path));
  const current = summarizeMortalLoomHistory(candidate);
  const copies = rows ?? await listMortalLoomSnapshots(path);
  const marker = candidate._mortalLoomSync;
  const replaces = digest => marker?.version === 1 && marker.kind === 'replace' && marker.parentSHA256 === digest;
  for (const { id, savedAt } of copies) {
    // An older preimage is not the baseline after a successful PortOS deletion.
    if (receipt && receipt.recordedAt >= Date.parse(savedAt)) break;
    try {
      const bytes = await readMortalLoomSnapshot(path, id);
      if (id === copies[0]?.id && replaces(id)) return false;
      return suspiciousMortalLoomContraction(summarizeMortalLoomHistory(parseWritableStore(bytes)), current);
    } catch { /* a corrupt preserved preimage isn't a baseline */ }
  }
  if (receipt && (receipt.revision === revision || replaces(receipt.revision))) return false;
  return receipt ? suspiciousMortalLoomContraction(receipt.history, current) : false;
}

/**
 * Whether goals that `goals`, as read from the store at `path`, lacks may count as deleted in the app:
 * the file still holds that list, and writes would not refuse it as reduced. Rejects if unverifiable.
 */
export function mlConfirmsGoalRemovals(path, goals) {
  return queueStoreWrite(async () => {
    const raw = await readWritableBytes(path);
    const store = parseWritableStore(raw);
    if (canonicalStringify(store.goals) !== canonicalStringify(goals)) return false;
    return !(await contractionComparedWithRecovery(path, store, mortalLoomRevision(raw)));
  });
}

function parseWritableStore(bytes) {
  return verifyMortalLoomStore(safeJSONParse(bytes.toString('utf8'), null));
}

async function commitStore(path, raw, base) {
  if (await getWritablePath() !== path) throw storeFailure('revisionChanged');
  const bytes = Buffer.from(`${JSON.stringify(base, null, 2)}\n`);
  await commitMortalLoomRevision(path, raw, bytes);
  await recordMortalLoomCommit(path, {
    version: 1, revision: mortalLoomRevision(bytes), recordedAt: Date.now(), history: summarizeMortalLoomHistory(base),
  });
  dashboardEvents.emit('goals:changed');
}

/** Never initialize, normalize damaged sections, or republish an unchanged canonical file. */
export function updateStore(mutator) {
  return queueStoreWrite(async () => {
    const path = await getWritablePath();
    const raw = await readWritableBytes(path);
    const base = parseWritableStore(raw);
    if (await contractionComparedWithRecovery(path, base, mortalLoomRevision(raw))) throw storeFailure('reduced');
    const before = structuredClone(base);
    for (const key of ARRAY_KEYS) {
      if (base[key] == null) base[key] = [];
    }
    const result = await mutator(base, before);
    // Native optional sections not touched by this edit stay absent/null.
    for (const key of ARRAY_KEYS) {
      if (before[key] == null && Array.isArray(base[key]) && base[key].length === 0) {
        if (Object.hasOwn(before, key)) base[key] = before[key];
        else delete base[key];
      }
    }
    if (canonicalStringify(base) === canonicalStringify(before)) return result;
    verifyMortalLoomStore(base);
    delete base._mortalLoomSync;
    await commitStore(path, raw, base);
    invalidateMortalLoomChanges(before, base);
    return result;
  });
}

/**
 * Project only changed shared fields; never copy PortOS's goal model wholesale.
 * Resolves the goals the store holds afterwards, or `false` when there was nothing to project.
 */
export async function mlApplyGoalChanges(before, after) {
  if (!hasMortalLoomGoalChanges(before, after)) return false;
  return updateStore(base => {
    applyMortalLoomGoalChanges(base.goals, before, after);
    return base.goals;
  });
}

/**
 * Take over what a peer changed: `before` and `after` are this machine's own goals.json list around
 * the merge, never the app's view, or an app edit would count as a peer change and be undone.
 * Resolves the goals the store held before and after, or `null` when there was nothing to take.
 */
export async function mlApplyPeerGoalChanges(before, after) {
  if (!hasPeerGoalChanges(before, after)) return null;
  return updateStore((base, stored) => {
    // Without a list in the store, PortOS shows goals.json. A list with one goal would hide the rest.
    if (!Array.isArray(stored.goals)) return null;
    base.goals = mergePeerGoalChanges(base.goals, before, after);
    return { previous: stored.goals, current: base.goals };
  });
}

/** An explicit user-confirmed recovery; the preview's exact revision is required. */
export function restoreMortalLoomSnapshot({ id, expectedRevision }) {
  return queueStoreWrite(async () => {
    const path = await getWritablePath();
    const raw = await readWritableBytes(path);
    if (mortalLoomRevision(raw) !== expectedRevision) throw storeFailure('revisionChanged');
    const { data: candidate } = await getVerifiedRecoveryCopy(path, id);
    candidate._mortalLoomSync = { version: 1, parentSHA256: expectedRevision, kind: 'replace' };
    // Before the commit: a crash in between can then only miss a deletion, not invent one.
    await narrowAppEntries(path, candidate.goals);
    await commitStore(path, raw, candidate);
    invalidateMortalLoomChanges(null, candidate);
    return { ok: true };
  });
}

async function readConfiguredRecoveryCopy(id) {
  const settings = await getSettings();
  const path = normalizePath(settings?.mortalloom?.path);
  if (!path) throw storeFailure('missing');
  return getVerifiedRecoveryCopy(path, id);
}

export async function exportMortalLoomRecoveryCopy(id) {
  const { bytes } = await readConfiguredRecoveryCopy(id);
  return bytes;
}

export async function previewMortalLoomRecoveryCopy(id) {
  const { data } = await readConfiguredRecoveryCopy(id);
  return { goals: data.goals?.length ?? 0, healthMetrics: data.healthMetrics?.length ?? 0 };
}

export const {
  mlPush,
  mlPatchById,
  mlRemoveById,
  mlRemoveWhere,
  mlPatchProfileIfEnabled,
  mlUpsertHealthMetricByDate,
  mlClearHealthMetricFields,
  mlMergeClinicalBloodTests,
} = createRecordMutators({ updateStore });

export const getStatus = createGetStatus({
  parseWritableStore,
  contractionComparedWithRecovery,
});
