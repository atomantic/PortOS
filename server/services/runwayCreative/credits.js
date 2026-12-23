/**
 * Runway Creative workspace credits, one entry per paid submission (#25420): the quote at
 * submit, then refunded when Runway refuses or fails it, then the assets its result was saved as.
 * Runway's billing page stays the source of truth; this is what PortOS sent and was quoted.
 *
 * Entries live in the machine-local render spend ledger under one owner key. A Film submission
 * also names its film in `owner`; any other counts in each project that uses a saved asset.
 */
import { randomUUID } from 'node:crypto';
import { createFileWriteQueue } from '../../lib/fileWriteQueue.js';
import { FILM_SPEND_PREFIX, summarizeRunwayCredits } from '../../lib/musicVideo/musicVideoSpend.js';
import { listRenderSpend, recordRenderSpend } from '../musicVideo/render/renderSpendStore.js';
import { writersRoomEvents } from '../writersRoomEvents.js';

const LEDGER = 'runway-creative';
const RECENT_LIMIT = 20;
const queueWrite = createFileWriteQueue();
const list = () => listRenderSpend(LEDGER);
const entryId = (taskId) => `${LEDGER}:${taskId}`;

async function write(entry) {
  await recordRenderSpend(entry);
  if (entry.owner?.startsWith(FILM_SPEND_PREFIX)) {
    writersRoomEvents.emit('work-changed', { workId: entry.owner.slice(FILM_SPEND_PREFIX.length), draftId: null, part: 'spend' });
  }
  return entry;
}

// Bookkeeping never fails a paid call or an import: the task ID and the file matter more.
const bestEffort = (taskId, operation) => queueWrite(operation).catch((err) => {
  console.error(`❌ Runway credit record failed for task ${taskId || '(none)'}: ${err.message}`);
  return null;
});

export const recordRunwayCreativeSubmission = ({ taskId = null, kind, model, credits = null, status, owner = null }) => bestEffort(taskId, () => write({
  id: entryId(taskId || randomUUID()), entryKind: 'credits', projectId: LEDGER, taskId, mediaKind: kind, model, credits, status, owner, assetIds: [], at: new Date().toISOString(),
}));

/**
 * Run one paid call and record what became of its quote; `outcome` reads `{ taskId, status }` from
 * the reply. The entry is written `unconfirmed` first, so a process lost mid-call still leaves it.
 */
export async function chargeRunwayCreative(details, call, outcome) {
  const held = await recordRunwayCreativeSubmission({ ...details, status: 'unconfirmed' });
  const close = (change) => held && bestEffort(change.taskId, () => write({ ...held, ...change }));
  const result = await call().catch(async (error) => {
    if (error?.refused) await close({ status: 'refunded' });
    throw error;
  });
  await close(outcome(result));
  return result;
}

const findEntry = async (taskId) => (await list()).find((entry) => entry.taskId === taskId) ?? null;

/** The recorded generation, or null when there is none or the ledger cannot be read. */
export const findRunwayCreativeJob = (taskId) => findEntry(taskId).catch((err) => {
  console.error(`❌ Runway credit lookup failed for task ${taskId}: ${err.message}`);
  return null;
});

const update = (taskId, change) => bestEffort(taskId, async () => {
  const entry = await findEntry(taskId);
  const next = entry && change(entry);
  return next ? write({ ...entry, ...next }) : entry;
});

/** `outcome` is a verified task status: `failed` refunds the quote, `ready` confirms it. */
export const settleRunwayCreativeTask = (taskId, outcome) => update(taskId, (entry) => {
  const status = outcome === 'failed' ? 'refunded' : 'succeeded';
  return entry.status === 'refunded' || entry.status === status ? null : { status };
});

/** The gallery ids and filenames a result was saved under, so projects using them count it. */
export const linkRunwayCreativeAssets = (taskId, assetIds) => update(taskId, (entry) => ({
  assetIds: [...new Set([...entry.assetIds, ...assetIds.filter(Boolean)])],
}));

/**
 * The generations that count toward one project: those submitted for it, and unowned ones whose
 * saved asset it uses. `loadAssetIds` runs only when there is something to match.
 */
export async function runwayCreditEntriesFor(owner, loadAssetIds) {
  const entries = await list();
  const assetIds = entries.some((entry) => !entry.owner && entry.assetIds.length) ? await loadAssetIds() : new Set();
  return entries.filter((entry) => (entry.owner ? entry.owner === owner : entry.assetIds.some((id) => assetIds.has(id))));
}

/**
 * This machine's total and latest generations, for the Runway Creative page. `taskId` lets the page
 * retrieve a result it lost track of; a film's own takes are retrieved in the film, so they carry none.
 */
export async function runwayCreativeCreditUsage() {
  const entries = await list();
  const recent = entries.slice(-RECENT_LIMIT).reverse().map(({ id, taskId, owner, mediaKind, model, status, credits, at }) => ({
    id, kind: mediaKind, model, status, credits: status === 'refunded' ? 0 : credits, at, ...(taskId && !owner ? { taskId } : {}),
  }));
  return { ...summarizeRunwayCredits(entries), since: entries[0]?.at ?? null, recent };
}
