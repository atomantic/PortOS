/**
 * Newsletter unsubscribe requests: one durable record per list with what was sent and how it ended.
 *
 * Storage: `file-primary` — `data/messages/unsubscribes.json`, never federated; covered by the existing
 * backup. It stays beside the mail accounts and drafts its records name, so one restore covers all three.
 *
 * A record is written before the network call and never retried by PortOS. One that is still `sending` with
 * no live request behind it (crash, failed final write) reads as `unknown`. A request sent by email follows its
 * draft, so recording the outcome of an unconfirmed send in Drafts settles it here too.
 */
import { join } from 'node:path';
import { z } from '../lib/schema/index.js';
import { ServerError } from '../lib/errorHandler.js';
import { createFileWriteQueue } from '../lib/fileWriteQueue.js';
import { atomicWrite, PATHS, readJSONFileStrict } from '../lib/fileUtils.js';
import { v4 as uuidv4 } from '../lib/uuid.js';
import { listDrafts } from './messageDrafts.js';

const RECORDS_FILE = join(PATHS.messages, 'unsubscribes.json');
const MISSING_STORE = Symbol('missing unsubscribe records');
const STILL_SENDING_AFTER_MS = 10 * 24 * 60 * 60 * 1000;
const DRAFT_OUTCOME = { sent: 'requested', delivery_unknown: 'unknown', sending: 'sending' };

const recordsSchema = z.array(z.object({
  id: z.string().min(1),
  accountId: z.string().min(1),
  listKey: z.string().min(1),
  name: z.string(),
  method: z.enum(['one-click', 'email']),
  destination: z.string(),
  status: z.enum(['sending', 'requested', 'failed', 'unknown']),
  requestedAt: z.string().min(1),
  finishedAt: z.string().optional(),
  detail: z.string().optional(),
  draftId: z.string().min(1).optional(),
}).passthrough());

const queueWrite = createFileWriteQueue();
const activeRequests = new Set();

async function loadRecords() {
  const { ok, value } = await readJSONFileStrict(RECORDS_FILE, MISSING_STORE, { logError: false });
  if (ok && value === MISSING_STORE) return [];
  if (!ok || !recordsSchema.safeParse(value).success) {
    throw new ServerError('Unsubscribe request storage is unavailable or invalid; original data preserved', {
      status: 503, code: 'UNSUBSCRIBE_RECORDS_UNAVAILABLE',
    });
  }
  return value;
}

const saveRecords = records => atomicWrite(RECORDS_FILE, records, { mode: 0o600, dirMode: 0o700 });

function settle(record, drafts) {
  if (activeRequests.has(record.id)) return record;
  const draft = drafts.get(record.draftId);
  let { status } = record;
  if (draft) status = DRAFT_OUTCOME[draft.status] ?? 'failed';
  else if (status === 'sending') status = 'unknown';
  // The stored detail explains the stored outcome only.
  return status === record.status ? record : { ...record, status, detail: undefined };
}

async function settleAll(records) {
  const drafts = records.some(record => record.draftId) ? await listDrafts() : [];
  const byId = new Map(drafts.map(draft => [draft.id, draft]));
  return records.map(record => settle(record, byId));
}

/** Mail that keeps arriving 10 days after a request shows the request did not work. */
export const isStillSending = (record, latestMailMs) => ['requested', 'unknown'].includes(record?.status)
  && latestMailMs > Date.parse(record.requestedAt) + STILL_SENDING_AFTER_MS;

/**
 * Whether the user may send (another) request. An email with an unknown outcome is settled in Drafts first,
 * because Drafts never lets an unconfirmed message go out twice.
 */
export function mayRequest(record, latestMailMs) {
  if (!record || record.status === 'failed') return true;
  if (record.status === 'unknown') return !record.draftId;
  return record.status === 'requested' && isStillSending(record, latestMailMs);
}

export async function listUnsubscribeRecords() {
  return settleAll(await queueWrite(loadRecords));
}

/**
 * Reserve the one request a click may send, on disk, before any network call. `previousRequestId` is the
 * attempt the user saw: a second click or a second tab names an older one and is refused.
 */
export function claimUnsubscribe({ accountId, listKey, name, method, destination, previousRequestId, latestMailMs }) {
  return queueWrite(async () => {
    const records = await loadRecords();
    const index = records.findIndex(record => record.accountId === accountId && record.listKey === listKey);
    const [previous] = index === -1 ? [] : await settleAll([records[index]]);
    if ((previous?.id ?? null) !== (previousRequestId ?? null) || !mayRequest(previous, latestMailMs)) {
      throw new ServerError('An unsubscribe request for this list already exists. Nothing more was sent.', {
        status: 409, code: 'UNSUBSCRIBE_ALREADY_REQUESTED',
      });
    }
    const record = {
      id: uuidv4(), accountId, listKey, name, method, destination,
      status: 'sending', requestedAt: new Date().toISOString(),
      // A failed email is sent again from the same draft, which keeps its attempt history together.
      ...(method === 'email' && previous?.status === 'failed' && previous.draftId && { draftId: previous.draftId }),
    };
    await saveRecords(index === -1 ? [...records, record] : records.with(index, record));
    activeRequests.add(record.id);
    return record;
  });
}

/** Merge `changes` into a claimed record. Null when its account was deleted meanwhile. */
export function updateUnsubscribe(id, changes) {
  return queueWrite(async () => {
    const records = await loadRecords();
    const record = records.find(entry => entry.id === id);
    if (!record) return null;
    Object.assign(record, changes);
    await saveRecords(records);
    return record;
  });
}

/** Only the sender of a request releases it, after its network call has ended. */
export const releaseUnsubscribe = id => activeRequests.delete(id);

const isProtectedRecord = (settled) =>
  settled.status === 'sending' || (settled.status === 'unknown' && Boolean(settled.draftId));

function dismissConflictError(settled) {
  const message = settled.status === 'sending'
    ? 'This unsubscribe request is still sending and cannot be dismissed yet.'
    : 'This unsubscribe email has an unconfirmed send. Record its outcome in Drafts before dismissing.';
  return new ServerError(message, { status: 409, code: 'UNSUBSCRIBE_DISMISS_CONFLICT' });
}

export function dismissUnsubscribeRecords(targets, { activeKeys, strict = false } = {}) {
  return queueWrite(async () => {
    const records = await loadRecords();
    const settled = await settleAll(records);
    const byKey = new Map(records.map((record, index) => [`${record.accountId}:${record.listKey}`, { index, record, settled: settled[index] }]));
    const seenTargets = new Set();
    const removedIndices = new Set();
    const dismissedRecords = [];
    let skipped = 0;
    let firstConflict = null;
    const failOrSkip = (error) => {
      if (strict) throw error;
      skipped++;
      if (!firstConflict) firstConflict = error;
    };

    for (const { accountId, listKey, requestId } of targets) {
      const key = `${accountId}:${listKey}`;
      if (seenTargets.has(key)) continue;
      seenTargets.add(key);

      if (activeKeys?.has(key)) {
        failOrSkip(new ServerError('Clear the remaining messages in this list before dismissing its unsubscribe record.', {
          status: 409, code: 'UNSUBSCRIBE_DISMISS_CONFLICT',
        }));
        continue;
      }
      const entry = byKey.get(key);
      if (!entry) continue;
      if (!requestId || entry.record.id !== requestId) {
        failOrSkip(new ServerError('This unsubscribe record changed. Refresh before dismissing.', {
          status: 409, code: 'UNSUBSCRIBE_DISMISS_CONFLICT',
        }));
        continue;
      }
      if (isProtectedRecord(entry.settled)) {
        failOrSkip(dismissConflictError(entry.settled));
        continue;
      }
      removedIndices.add(entry.index);
      dismissedRecords.push({ accountId, listKey, requestId: entry.record.id });
    }

    if (dismissedRecords.length === 0 && skipped > 0) throw firstConflict;
    if (dismissedRecords.length > 0) await saveRecords(records.filter((_, i) => !removedIndices.has(i)));
    return { dismissed: dismissedRecords.length, skipped, dismissedRecords };
  });
}

export function dismissUnsubscribeRecord(accountId, listKey, { requestId, activeKeys } = {}) {
  return dismissUnsubscribeRecords([{ accountId, listKey, requestId }], { activeKeys, strict: true });
}

export function deleteUnsubscribeRecords(accountId) {
  return queueWrite(async () => {
    const records = await loadRecords();
    const remaining = records.filter(record => record.accountId !== accountId);
    if (remaining.length !== records.length) await saveRecords(remaining);
  });
}
