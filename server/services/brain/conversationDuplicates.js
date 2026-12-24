/**
 * Keeps one memory per imported ChatGPT conversation, and moves this machine's references to the one that stays.
 *
 * Copies with different ids reach a machine by sync: from imports made before the id followed from the conversation,
 * or from a PortOS that still gives it a random one. Migration 535 folds the pairs that are on disk; this does the
 * same for the ones that arrive later (conversationCopies.js holds the rules of both). Which ids were replaced is
 * read from the surviving record, so a stopped run is finished by the next one.
 */

import { conversationKey, planConversationMerges } from '../../lib/brain/conversationCopies.js';
import { isFileBackend } from '../../lib/pgFileFacade.js';
import { canonicalThreadRefKind } from '../../lib/threadRefKinds.js';
import { adoptBrainMemories } from './brainMemoryBridge.js';
import { applyRemoteRecord, brainEvents, getById, getRawRecords, getThreadListRows } from './brainStorage.js';
import * as brainSyncLog from './brainSyncLog.js';
import { whileImporting } from './conversationErasure.js';
import { repointThreads } from './threadLinks.js';

/** Stores one side of a merge as a peer's change would be, and logs it for the other machines. */
async function store(id, record, op) {
  const result = await applyRemoteRecord('memories', id, record, op);
  if (result.applied) {
    await brainSyncLog.appendLocalChanges([{ op, type: 'memories', id, record: result.record ?? record, originInstanceId: record.originInstanceId }]);
  }
}

// `[oldId, survivorId]` for every replaced id that is not a live memory (again).
function replacedIds(records) {
  return Object.entries(records).filter(([, record]) => conversationKey(record)).flatMap(([id, record]) =>
    (record.conversationMerge?.ids ?? [])
      .filter((oldId) => !records[oldId] || records[oldId]._deleted)
      .map((oldId) => [oldId, id]));
}

async function moveReferences(aliases) {
  if (!aliases.size) return;
  const ref = (id) => ({ kind: 'brain.memory', id });
  const referenced = new Set((await getThreadListRows()).flatMap(({ refs }) => (Array.isArray(refs) ? refs : []))
    .filter((r) => canonicalThreadRefKind(r?.kind) === 'brain.memory').map((r) => r.id));
  for (const [oldId, id] of aliases) {
    if (referenced.has(oldId)) await repointThreads(ref(oldId), ref(id));
  }
  await adoptBrainMemories(aliases);
  if (!isFileBackend()) await (await import('../catalogDB/scraps.js')).repointBrainMemoryScraps(aliases);
}

async function settle() {
  const records = await getRawRecords('memories');
  const plans = planConversationMerges(records);
  for (const { id, record, losers } of plans) {
    await store(id, record, 'update');
    records[id] = record;
    for (const loser of losers) records[loser.id] = { _deleted: true };
  }
  // References move before the deletes: a purge of an old memory would take its links with it.
  await moveReferences(new Map(replacedIds(records)));
  for (const { losers } of plans) {
    for (const { id, tombstone } of losers) await store(id, tombstone, 'delete');
  }
  if (plans.length) console.log(`🧠 Merged the copies of ${plans.length} imported conversation(s)`);
  return { merged: plans.length };
}

/** Never rejects. Waits for a running import, which reads the memories it writes. */
export const settleConversationDuplicates = () => whileImporting(settle).catch((err) => {
  // No title or text: an error message can hold a path.
  console.error(`❌ Copies of imported conversations were not merged: ${err.code || err.name}`);
  return { merged: 0 };
});

async function settleSynced(records = []) {
  const arrived = await Promise.all(records.filter(({ type }) => type === 'memories').map(({ id }) => getById('memories', id)));
  if (arrived.some(conversationKey)) await settleConversationDuplicates();
}

/** Follows the copies that arrive from other machines, and finishes what an earlier run of PortOS left. */
export function initConversationDuplicates() {
  brainEvents.on('sync:applied', ({ records }) => settleSynced(records).catch((err) => {
    console.error(`❌ Synced conversations were not checked for copies: ${err.code || err.name}`);
  }));
  return settleConversationDuplicates();
}
