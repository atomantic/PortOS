/**
 * The persistent mind's decision journal — store and extraction.
 *
 * Storage: `file-primary` — machine-local, never federated: the journal quotes
 * one human's private conversation, so the machine-local privacy ADR keeps it off
 * the federation layer (no `PORTOS_SCHEMA_VERSIONS` entry, sync cursor or
 * tombstone). An absent file is the correct empty state, so no seed or migration.
 * Bounded at 500 entries, shedding settled history first; retirement is a status
 * transition, never a deletion. The `history` cleanup scope clears it.
 *
 * `extractedThrough` (optional) holds one extraction cursor per mind, naming
 * the trajectory event the journal has been extracted through. It is
 * independent of the rollup's sealed range, so a failed extraction is retried
 * on a later wake instead of being skipped once the summary seals past it.
 * `before: true` marks a cursor that stops just BEFORE its event: the range
 * starting there failed before anything earlier was ever tracked.
 *
 * A corrupt or unreadable store fails CLOSED rather than becoming `[]`: the
 * journal is the only record of what the mind still owes the user once the raw
 * events behind it have left retention, and a silent reset would quietly
 * discharge every outstanding commitment.
 */

import { selectPersistentMindContextEvents } from '../../lib/persistent/persistentMindContextEvents.js';

import { join } from 'path';
import { isRuntimeBudgetError } from '../../lib/aiToolkit/errorDetection.js';
import { PATHS, atomicWrite, readJSONFileStrict } from '../../lib/fileUtils.js';
import { createFileWriteQueue } from '../../lib/fileWriteQueue.js';
import { parseLLMJSON } from '../../lib/llmText.js';
import { PERSISTENT_MIND_ID } from '../../lib/persistent/persistentMindTrajectory.js';
import {
  PERSISTENT_MIND_JOURNAL_PROMPT_VERSION,
  applyPersistentMindJournalOperations,
  buildPersistentMindJournalPrompt,
  buildPersistentMindJournalRepairPrompt,
  isStoredPersistentMindJournalEvent,
  nextPersistentMindJournalChunk,
  persistentMindJournalEventSchema,
  persistentMindJournalOperationsSchema,
  selectPersistentMindJournal,
} from '../../lib/persistent/persistentMindJournal.js';

const JOURNAL_PATH = join(PATHS.cos, 'persistent-mind-journal.json');
const JOURNAL_STORE_SCHEMA_VERSION = 1;
const queueJournalWrite = createFileWriteQueue();

/** Live file restore fence: drains in-flight journal writes and holds new ones until the restore settles. */
export const withLiveRestore = (restore) => queueJournalWrite(() => restore());

const emptyStore = () => ({ schemaVersion: JOURNAL_STORE_SCHEMA_VERSION, events: [] });

async function loadJournalStore() {
  const { ok, value } = await readJSONFileStrict(JOURNAL_PATH, emptyStore());
  if (!ok) throw new Error('Persistent mind journal store is unreadable');
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || value.schemaVersion !== JOURNAL_STORE_SCHEMA_VERSION || !Array.isArray(value.events)
      || (value.extractedThrough !== undefined && (!Array.isArray(value.extractedThrough)
        || value.extractedThrough.some(item => typeof item?.mindId !== 'string'
          || !Number.isSafeInteger(item.sequence) || item.sequence < 0 || typeof item.eventId !== 'string'
          || (item.before !== undefined && item.before !== true))))
      || value.events.some((event) => !isStoredPersistentMindJournalEvent(event))) {
    throw new Error('Persistent mind journal store has an invalid shape');
  }
  return value;
}

/** This mind's extraction cursor (`{ sequence, eventId, before? }`), or null when not tracked yet. */
export async function readPersistentMindJournalCursor(mindId = PERSISTENT_MIND_ID) {
  const store = await loadJournalStore();
  const cursor = store.extractedThrough?.find(item => item.mindId === mindId);
  return cursor ? { sequence: cursor.sequence, eventId: cursor.eventId, ...(cursor.before ? { before: true } : {}) } : null;
}

export async function readPersistentMindJournal(mindId = PERSISTENT_MIND_ID, filters = {}) {
  const store = await loadJournalStore();
  return selectPersistentMindJournal(store.events, { mindId, ...filters });
}

/** Drop one mind's journal. Used by the `history` cleanup scope, which removes the source it cites. */
export function clearPersistentMindJournal(mindId = PERSISTENT_MIND_ID) {
  return queueJournalWrite(async () => {
    const store = await loadJournalStore();
    const events = store.events.filter((event) => event.mindId !== mindId);
    const cleared = store.events.length - events.length;
    // Nothing to clear means nothing to write: a cleanup on an install that has
    // never recorded an entry must not create the file it is trying to empty.
    const extractedThrough = store.extractedThrough?.filter(item => item.mindId !== mindId);
    if (cleared > 0 || extractedThrough?.length !== store.extractedThrough?.length) {
      await atomicWrite(JOURNAL_PATH, { ...store, events, extractedThrough }, { mode: 0o600, dirMode: 0o700 });
    }
    return { cleared };
  });
}

/**
 * Apply one batch of already-validated operations. Every write goes through
 * here — the mind's extraction and the user's correction alike — so the
 * status-transition rules cannot be bypassed by a second write path.
 */
export function recordPersistentMindJournalOperations({
  mindId = PERSISTENT_MIND_ID,
  operations = [],
  range = null,
  allowedSourceSequences = null,
  actor = 'mind',
  extractedEvent = null,
  providerId = null,
  model = null,
  promptVersion = PERSISTENT_MIND_JOURNAL_PROMPT_VERSION,
} = {}) {
  return queueJournalWrite(async () => {
    const store = await loadJournalStore();
    const others = store.events.filter((event) => event.mindId !== mindId);
    const mine = store.events.filter((event) => event.mindId === mindId);
    const result = applyPersistentMindJournalOperations({
      events: mine, operations, mindId, range, allowedSourceSequences, actor, providerId, model, promptVersion,
    });
    // Commit progress with the operations, even when a successful extraction
    // found nothing. A denied summary must not cause another paid extraction.
    if (extractedEvent) {
      const { sequence, eventId, before } = extractedEvent;
      store.extractedThrough = [
        ...(store.extractedThrough ?? []).filter(item => item.mindId !== mindId),
        { mindId, sequence, eventId, ...(before ? { before: true } : {}) },
      ];
    }
    if (extractedEvent || result.applied.some((entry) => entry.effect !== 'unchanged')) {
      await atomicWrite(JOURNAL_PATH, { ...store, events: [...others, ...result.events] }, { mode: 0o600, dirMode: 0o700 });
    }
    return { applied: result.applied, rejected: result.rejected, events: result.events };
  });
}

/**
 * The user's correction verb: retire or settle an entry the mind got wrong.
 *
 * `retire` is a supersession with no replacement — the statement stops being
 * quoted as current and stays readable as history, the same transition the mind
 * performs when it replaces one. Neither verb deletes a record.
 */
export function correctPersistentMindJournalEvent({
  mindId = PERSISTENT_MIND_ID,
  eventId,
  action,
  resolution = null,
} = {}) {
  return queueJournalWrite(async () => {
    const store = await loadJournalStore();
    const target = store.events.find((event) => event.id === eventId && event.mindId === mindId);
    if (!target) return { success: false, error: 'Journal entry not found', status: 404, code: 'NOT_FOUND' };
    if (action === 'resolve' && target.status === 'resolved') return { success: true, event: target, changed: false };
    if (action === 'retire' && target.status === 'superseded') return { success: true, event: target, changed: false };
    if (target.status !== 'active') {
      return { success: false, error: 'Only an active journal entry can be corrected', status: 409, code: 'INVALID_STATE' };
    }
    const at = new Date().toISOString();
    const updated = action === 'resolve'
      ? { ...target, status: 'resolved', resolution: resolution?.trim() || null, retiredBy: 'user' }
      : { ...target, status: 'superseded', supersededBy: null, retiredBy: 'user' };
    const next = persistentMindJournalEventSchema.parse({ ...updated, provenance: { ...target.provenance, updatedAt: at } });
    await atomicWrite(JOURNAL_PATH, {
      ...store,
      events: store.events.map((event) => (event.id === next.id && event.mindId === mindId ? next : event)),
    }, { mode: 0o600, dirMode: 0o700 });
    return { success: true, event: next, changed: true };
  });
}

// A model answer that is not valid for the closed contract gets ONE narrow
// repair attempt and then gives up without writing. Storing a half-understood
// batch is worse than storing nothing: the range stays unextracted and a later
// turn can try again, but a wrong supersession retires a live commitment.
const parseOperations = (text) => Promise.resolve()
  .then(() => persistentMindJournalOperationsSchema.parse(parseLLMJSON(text)))
  .then(
    (value) => ({ ok: true, value }),
    (error) => ({ ok: false, error: String(error?.message || error || 'invalid journal response').slice(0, 300) })
  );

const failureText = (error) => String(error?.message || error).slice(0, 300);

/**
 * One chunk's prompt: the first answer, then at most one repair. Resolves
 * `{ denied }`, `{ error }` or `{ operations }`; a runtime hold propagates.
 */
async function extractChunk({ prompt, extract, isCallDenial }) {
  const first = await Promise.resolve()
    .then(() => extract({ prompt }))
    .then((text) => ({ text }), (error) => ({ error }));
  if (isRuntimeBudgetError(first.error)) throw first.error;
  if (first.error) return isCallDenial(first.error) ? { denied: true } : { error: failureText(first.error) };
  let parsed = await parseOperations(first.text);
  if (parsed.ok) return { operations: parsed.value.operations };
  const repair = await Promise.resolve()
    .then(() => extract({ prompt: buildPersistentMindJournalRepairPrompt({ prompt, response: first.text, error: parsed.error }) }))
    .then((text) => ({ text }), (error) => ({ error }));
  if (isRuntimeBudgetError(repair.error)) throw repair.error;
  if (repair.error) return { error: failureText(repair.error) };
  parsed = await parseOperations(repair.text);
  return parsed.ok ? { operations: parsed.value.operations } : { error: parsed.error, repaired: true };
}

/**
 * Extract journal operations for one range and write what survives
 * validation.
 *
 * On a bounded local window (`maxPromptChars`) the range is extracted in
 * chunks that each fit, repair included; without one it is a single prompt.
 *
 * With `trackProgress`, the cursor moves with each chunk's operations, and any
 * stop short of the range's end (failure, refusal, call denial) leaves it at
 * the last completed chunk — or just before the first event when nothing was
 * completed — so a later wake retries the rest even after the summary sealed
 * past it. The caller starts `events` just after the current cursor.
 *
 * `extract` is the provider transport the caller already resolved — this
 * introduces no new provider path and no cold-bootstrap call. `attempted:
 * false` means no chunk reached a provider.
 */
export async function extractPersistentMindJournal({
  mindId = PERSISTENT_MIND_ID,
  events = [],
  range,
  extract,
  trackProgress = false,
  providerId = null,
  model = null,
  promptVersion = PERSISTENT_MIND_JOURNAL_PROMPT_VERSION,
  isCallDenial = () => false,
  maxPromptChars = null,
} = {}) {
  const applied = [];
  const rejected = [];
  const oversized = [];
  let remaining = selectPersistentMindContextEvents(events, mindId);
  if (typeof extract !== 'function' || remaining.length === 0) return { attempted: false, ok: false, applied, rejected, oversized };
  let attempted = false;
  let completed = false;
  let fromSequence = range.fromSequence;
  const stop = async (outcome) => {
    if (trackProgress && !completed) {
      await recordPersistentMindJournalOperations({ mindId, extractedEvent: { ...remaining[0], before: true } });
    }
    return { attempted, ok: false, applied, rejected, oversized, ...outcome };
  };

  while (remaining.length > 0) {
    const journal = await readPersistentMindJournal(mindId);
    const chunk = nextPersistentMindJournalChunk({ events: remaining, journal, mindId, range, maxPromptChars });
    oversized.push(...chunk.oversized.map((event) => event.sequence));
    if (chunk.refused) {
      return stop({ refused: `journal prompt needs ${chunk.refused.promptChars} chars but the local prompt budget is ${chunk.refused.maxPromptChars}` });
    }
    // Only oversized events were left: they are counted, never truncated, and
    // the cursor moves past them because no chunk on this window can hold them.
    if (chunk.events.length === 0) {
      if (trackProgress) await recordPersistentMindJournalOperations({ mindId, extractedEvent: remaining.at(-1) });
      break;
    }
    const last = chunk.remaining.length === 0;
    const chunkRange = { fromSequence, toSequence: last ? range.toSequence : chunk.events.at(-1).sequence };
    const prompt = buildPersistentMindJournalPrompt({ events: chunk.events, journal, mindId, range: chunkRange });
    const outcome = await extractChunk({ prompt, extract, isCallDenial });
    if (outcome.denied) return stop({});
    attempted = true;
    if (outcome.error) return stop({ error: outcome.error, ...(outcome.repaired ? { repaired: true } : {}) });
    const result = await recordPersistentMindJournalOperations({
      mindId,
      operations: outcome.operations,
      range: chunkRange,
      allowedSourceSequences: chunk.events.map(event => event.sequence),
      actor: 'mind',
      providerId,
      model,
      promptVersion,
      // Commit progress even when a successful extraction found nothing:
      // a denied summary must not cause another paid extraction.
      extractedEvent: trackProgress ? (last ? remaining.at(-1) : chunk.events.at(-1)) : null,
    });
    completed = true;
    applied.push(...result.applied);
    rejected.push(...result.rejected);
    remaining = chunk.remaining;
    fromSequence = chunkRange.toSequence + 1;
  }
  return { attempted, ok: true, applied, rejected, oversized };
}
