import { selectPersistentMindContextEvents } from '../../lib/persistent/persistentMindContextEvents.js';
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
 * `extractedThrough` (optional, per mind) is the last trajectory sequence the
 * journal has been extracted through. It is independent of the rollup's sealed
 * range, so a failed extraction is retried on a later wake instead of being
 * skipped once the summary seals past it. Absent means "not tracked yet" and the
 * caller falls back to the sealed range, which is what every earlier version did.
 *
 * A corrupt or unreadable store fails CLOSED rather than becoming `[]`: the
 * journal is the only record of what the mind still owes the user once the raw
 * events behind it have left retention, and a silent reset would quietly
 * discharge every outstanding commitment.
 */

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

const emptyStore = () => ({ schemaVersion: JOURNAL_STORE_SCHEMA_VERSION, events: [] });

const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
// -1 is "nothing extracted yet": the first trajectory sequence is 0.
const isWatermark = (value) => Number.isSafeInteger(value) && value >= -1;

async function loadJournalStore() {
  const { ok, value } = await readJSONFileStrict(JOURNAL_PATH, emptyStore());
  if (!ok) throw new Error('Persistent mind journal store is unreadable');
  if (!isPlainObject(value)
      || value.schemaVersion !== JOURNAL_STORE_SCHEMA_VERSION || !Array.isArray(value.events)
      || value.events.some((event) => !isStoredPersistentMindJournalEvent(event))
      || (value.extractedThrough !== undefined
        && (!isPlainObject(value.extractedThrough) || !Object.values(value.extractedThrough).every(isWatermark)))) {
    throw new Error('Persistent mind journal store has an invalid shape');
  }
  return value;
}

// Every write goes through here so no path drops another mind's watermark.
const writeJournalStore = ({ events, extractedThrough = {} }) => atomicWrite(JOURNAL_PATH, {
  schemaVersion: JOURNAL_STORE_SCHEMA_VERSION,
  events,
  ...(Object.keys(extractedThrough).length > 0 ? { extractedThrough } : {}),
});

/** The last sequence this mind's journal was extracted through, or null when not tracked yet. */
export async function readPersistentMindJournalExtractedThrough(mindId = PERSISTENT_MIND_ID) {
  const store = await loadJournalStore();
  return Object.hasOwn(store.extractedThrough ?? {}, mindId) ? store.extractedThrough[mindId] : null;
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
    // The watermark goes with the history it points into.
    const { [mindId]: dropped, ...extractedThrough } = store.extractedThrough ?? {};
    // Nothing to clear means nothing to write: a cleanup on an install that has
    // never recorded an entry must not create the file it is trying to empty.
    if (cleared > 0 || dropped !== undefined) await writeJournalStore({ events, extractedThrough });
    return { cleared };
  });
}

/**
 * Apply one batch of already-validated operations. Every write goes through
 * here — the mind's extraction and the user's correction alike — so the
 * status-transition rules cannot be bypassed by a second write path.
 *
 * `extractedThrough`, when given, moves this mind's watermark in the same
 * write, so an extraction's operations and its progress land together.
 */
export function recordPersistentMindJournalOperations({
  mindId = PERSISTENT_MIND_ID,
  operations = [],
  range = null,
  allowedSourceSequences = null,
  actor = 'mind',
  providerId = null,
  model = null,
  promptVersion = PERSISTENT_MIND_JOURNAL_PROMPT_VERSION,
  extractedThrough = null,
} = {}) {
  return queueJournalWrite(async () => {
    const store = await loadJournalStore();
    const others = store.events.filter((event) => event.mindId !== mindId);
    const mine = store.events.filter((event) => event.mindId === mindId);
    const result = applyPersistentMindJournalOperations({
      events: mine, operations, mindId, range, allowedSourceSequences, actor, providerId, model, promptVersion,
    });
    const watermarks = store.extractedThrough ?? {};
    const moveWatermark = isWatermark(extractedThrough) && watermarks[mindId] !== extractedThrough;
    // Zero operations is the normal outcome, and an idempotent re-resolve
    // changes nothing. Neither rewrites the store unless the watermark moved —
    // an absent journal is the correct empty state.
    if (moveWatermark || result.applied.some((entry) => entry.effect !== 'unchanged')) {
      await writeJournalStore({
        events: [...others, ...result.events],
        extractedThrough: moveWatermark ? { ...watermarks, [mindId]: extractedThrough } : watermarks,
      });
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
    await writeJournalStore({
      events: store.events.map((event) => (event.id === next.id && event.mindId === mindId ? next : event)),
      extractedThrough: store.extractedThrough,
    });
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
 * Extract and record journal operations for one chunk's prompt: the first
 * answer, then at most one repair. Resolves `{ denied }`, `{ error }` or
 * `{ operations }`; a runtime hold propagates.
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
 * validation, moving this mind's `extractedThrough` watermark only as far as
 * extraction actually succeeded.
 *
 * `range` must start just after the current watermark. On a bounded local
 * window (`maxPromptChars`) the range is extracted in chunks that each fit,
 * repair included; without one it is a single prompt, as before.
 *
 * `extract` is the provider transport the caller already resolved — this
 * introduces no new provider path and no cold-bootstrap call. `attempted:
 * false` means no chunk reached a provider. Any stop short of the range's end
 * (failure, refusal, call denial) records the watermark where it stopped, so a
 * later wake retries the rest even after the summary has sealed past it.
 */
export async function extractPersistentMindJournal({
  mindId = PERSISTENT_MIND_ID,
  events = [],
  range,
  extract,
  providerId = null,
  model = null,
  promptVersion = PERSISTENT_MIND_JOURNAL_PROMPT_VERSION,
  isCallDenial = () => false,
  maxPromptChars = null,
} = {}) {
  const applied = [];
  const rejected = [];
  const oversized = [];
  if (typeof extract !== 'function') return { attempted: false, ok: false, applied, rejected, oversized };
  let remaining = selectPersistentMindContextEvents(events, mindId);
  let attempted = false;
  let extractedThrough = range.fromSequence - 1;
  const stop = async (outcome) => {
    await recordPersistentMindJournalOperations({ mindId, extractedThrough });
    return { attempted, ok: false, applied, rejected, oversized, ...outcome };
  };

  while (remaining.length > 0) {
    const journal = await readPersistentMindJournal(mindId);
    const chunk = nextPersistentMindJournalChunk({ events: remaining, journal, mindId, range, maxPromptChars });
    oversized.push(...chunk.oversized.map((event) => event.sequence));
    if (chunk.refused) {
      return stop({ refused: `journal prompt needs ${chunk.refused.promptChars} chars but the local prompt budget is ${chunk.refused.maxPromptChars}` });
    }
    remaining = chunk.remaining;
    // Only oversized events were left.
    if (chunk.events.length === 0) break;
    const chunkRange = {
      fromSequence: extractedThrough + 1,
      toSequence: remaining.length > 0 ? chunk.events.at(-1).sequence : range.toSequence,
    };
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
      extractedThrough: chunkRange.toSequence,
    });
    extractedThrough = chunkRange.toSequence;
    applied.push(...result.applied);
    rejected.push(...result.rejected);
  }
  // Nothing extractable (or only oversized events) still completes the range.
  if (extractedThrough < range.toSequence) {
    await recordPersistentMindJournalOperations({ mindId, extractedThrough: range.toSequence });
  }
  return { attempted, ok: true, applied, rejected, oversized };
}
