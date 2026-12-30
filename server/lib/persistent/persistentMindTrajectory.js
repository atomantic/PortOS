/**
 * Pure persistent-mind trajectory helpers: vocabulary, sequence cursor parsing, replay projection,
 * rollup validation and bounded allowlisted per-provider-call execution receipts.
 *
 * Pure persistent-mind trajectory vocabulary, sequence cursor parsing, replay projection,
 * provenance-tagged rollup validation, bounded strictly-allowlisted per-provider-call execution
 * receipts (route, run id, elapsed time, outcome, usage that stays `unknown` rather than zero) with
 * their safe public projection, and hard-budget context assembly with explicit
 * empty/missing/failed/stale summary states.
 */

import { PERSISTENT_MIND_CONTINUITY_KINDS, selectPersistentMindContextEvents, renderPersistentMindContextEvent } from './persistentMindContextEvents.js';
import { adaptiveFence, fenceBlock, frameAuthoritativeContext, neutralizeFences, UNTRUSTED_REFERENCE_NOTICE } from '../promptFencing.js';
/**
 * Pure persistent-mind trajectory helpers.
 *
 * The machine-local run-event ledger owns persistence and ordering. This module
 * owns the mind-specific vocabulary, cursor shape, replay projection, rollup
 * record validation, per-provider-call execution receipts, and bounded context
 * rendering so restart replay and live reads use the same deterministic rules.
 */

import { z } from '../schema/index.js';
import { PERSISTENT_MIND_ID, comparePersistentMindMemories, isPersistentMindChosenNameRecord, persistentMindMemoryProtection } from './persistentMindMemory.js';
import { persistentMindChosenNameSchema } from './persistentMindChosenName.js';
import { PERSISTENT_MIND_PROMPT_LIMITS } from './persistentMindPrompt.js';

export { PERSISTENT_MIND_ID };
// v2 seals from the decision journal rather than from the raw range, so a v1
// rollup reads as stale and the next wake re-seals it from typed events.
export const PERSISTENT_MIND_ROLLUP_PROMPT_VERSION = 2;

export const PERSISTENT_MIND_EVENT_KINDS = Object.freeze([
  'mind.message.accepted',
  'mind.annotation.accepted',
  'mind.wake',
  'mind.model.request',
  'mind.model.progress',
  'mind.working-note',
  // One bounded receipt per PROVIDER CALL — the context summary, the turn, and
  // each tool round are separate attempts with their own run id, elapsed time,
  // outcome and usage provenance. `mind.model.result` still marks the turn's
  // overall answer. Older builds fold this kind as a no-op, so adding it is not
  // an envelope change.
  'mind.model.call',
  'mind.maintainer.reservation',
  'mind.model.result',
  'mind.thought',
  'mind.reply',
  'mind.memory.candidate',
  'mind.memory.created',
  'mind.memory.failed',
  'mind.capability.request',
  'mind.capability.result',
  'mind.summary',
  'mind.paused',
  'mind.failed',
  'mind.turn.completed',
  'mind.memory.promoted',
  'mind.maintenance.completed',
  ...PERSISTENT_MIND_CONTINUITY_KINDS,
  // Outbound FaceTime Audio calls. Every decision is written down, including
  // the ones that placed no call, so "why didn't it call me?" is answerable
  // from the trajectory alone. The dialed handle is never recorded.
  'mind.call.requested',
  'mind.call.placed',
  'mind.call.suppressed',
  // Provenance for the continuation note: who wrote which wording. The note's
  // text lives in the versioned memory record, never in the ledger or prompt
  // events, so it cannot be compacted into a rollup.
  'mind.continuation.updated',
  'mind.continuation.cleared',
  'mind.continuation.refused',
]);

const MIND_KIND_SET = new Set(PERSISTENT_MIND_EVENT_KINDS);

export const PERSISTENT_MIND_TRAJECTORY_LIMITS = Object.freeze({
  defaultPageSize: 100,
  maxPageSize: 500,
  recentContextEvents: 60,
  minRollupBatchEvents: 24,
  maxContextChars: 32_000,
  maxIdentityChars: PERSISTENT_MIND_PROMPT_LIMITS.identityChars,
  maxInstructionsChars: PERSISTENT_MIND_PROMPT_LIMITS.instructionsChars,
  maxMemoriesChars: 8_000,
  // Share of the memory budget ordinary importance-ranked records cannot crowd
  // out of a human message's recalled memories.
  recalledMemoryBudgetShare: 0.25,
  // The journal is what the mind still owes the user. It is short by design
  // (one line per live commitment), so a small slice buys the answer to "what
  // is still open?" that no amount of rollup prose could give.
  maxJournalChars: 4_000,
  maxSummaryChars: 6_000,
  maxStoredRollups: 100,
  maxProjectedTurns: 100,
  maxProjectedInputs: 200,
  // Bound the UI projection, not the number of calls a productive wake may make.
  maxProjectedCallsPerTurn: 13,
});

const persistentMindRollupSchema = z.object({
  schemaVersion: z.literal(1),
  id: z.string().min(1).max(160),
  mindId: z.string().min(1).max(128),
  status: z.enum(['ready', 'failed']),
  summary: z.string().max(PERSISTENT_MIND_TRAJECTORY_LIMITS.maxSummaryChars).nullable(),
  error: z.string().max(500).nullable(),
  source: z.object({
    fromSequence: z.number().int().nonnegative(),
    toSequence: z.number().int().nonnegative(),
    fromEventId: z.string().min(1).max(128),
    toEventId: z.string().min(1).max(128),
  }).strict(),
  provenance: z.object({
    providerId: z.string().max(200).nullable(),
    model: z.string().max(500).nullable(),
    promptVersion: z.number().int().positive(),
    createdAt: z.string().datetime(),
  }).strict(),
}).strict().superRefine((value, ctx) => {
  if (value.source.toSequence < value.source.fromSequence) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['source', 'toSequence'], message: 'must not precede fromSequence' });
  }
  if (value.status === 'ready' && value.summary === null) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['summary'], message: 'ready rollups require a summary string' });
  }
  if (value.status === 'failed' && !value.error) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['error'], message: 'failed rollups require an error' });
  }
});

export function isPersistentMindEventKind(kind) {
  return MIND_KIND_SET.has(kind);
}

const orderedMindEvents = (events, mindId = PERSISTENT_MIND_ID) => {
  const seen = new Set();
  return (Array.isArray(events) ? events : [])
    .filter((event) => event?.mindId === mindId && isPersistentMindEventKind(event.kind))
    .filter((event) => {
      if (!event.eventId || seen.has(event.eventId)) return false;
      seen.add(event.eventId);
      return true;
    })
    .sort((a, b) => {
      const sequenceDelta = (Number.isSafeInteger(a.sequence) ? a.sequence : Number.MAX_SAFE_INTEGER)
        - (Number.isSafeInteger(b.sequence) ? b.sequence : Number.MAX_SAFE_INTEGER);
      if (sequenceDelta !== 0) return sequenceDelta;
      const timeDelta = String(a.at).localeCompare(String(b.at));
      return timeDelta || String(a.eventId).localeCompare(String(b.eventId));
    });
};

export function persistentMindEventCursor(event) {
  if (!Number.isSafeInteger(event?.sequence) || event.sequence < 0 || typeof event?.eventId !== 'string') return null;
  return `${event.sequence}:${event.eventId}`;
}

export function parsePersistentMindCursor(cursor) {
  if (typeof cursor !== 'string') return null;
  // Event ids commonly contain namespace colons (`mind-message:<id>`). The
  // first colon separates the numeric sequence; the remainder is opaque.
  const match = /^(\d+):(.{1,128})$/.exec(cursor);
  if (!match) return null;
  const sequence = Number(match[1]);
  return Number.isSafeInteger(sequence) ? { sequence, eventId: match[2] } : null;
}

const displayText = (event) => (
  typeof event?.data?.displayText === 'string' ? event.data.displayText
    : typeof event?.data?.summaryText === 'string' ? event.data.summaryText
      : null
);

const emptyMindProjection = (mindId) => ({
  mindId,
  status: 'idle',
  activeTurnId: null,
  lastCompletedTurnId: null,
  lastEventAt: null,
  lastSequence: null,
  eventCount: 0,
  messages: [],
  annotations: [],
  turns: [],
});

/** Create an empty mutable projection accumulator for incremental folding. */
export function createPersistentMindProjectionState(mindId = PERSISTENT_MIND_ID) {
  return {
    ...emptyMindProjection(mindId),
    turns: new Map(),
    seenEventIds: new Set(),
  };
}

/**
 * Fold a single ordered mind event into an existing projection state in O(1)
 * without re-sorting history. Unknown kinds, other minds, and duplicate ids
 * are ignored so incremental updates match full-history replay.
 */
export function applyPersistentMindEvent(state, event) {
  if (!event || event.mindId !== state.mindId || !isPersistentMindEventKind(event.kind)) return state;
  if (!event.eventId || state.seenEventIds.has(event.eventId)) return state;
  state.seenEventIds.add(event.eventId);

  state.eventCount += 1;
  state.lastEventAt = event.at;
  state.lastSequence = event.sequence;
  if (event.turnId && !state.turns.has(event.turnId)) {
    state.turns.set(event.turnId, {
      id: event.turnId,
      status: 'queued',
      startedAt: null,
      completedAt: null,
      providerId: null,
      model: null,
      effort: null,
      thinkingPresetId: null,
      // Empty for a turn from before per-call receipts existed, and for one
      // that never reached a provider. Absent telemetry stays absent.
      calls: [],
      eventCount: 0,
    });
  }
  const turn = event.turnId ? state.turns.get(event.turnId) : null;
  if (turn) turn.eventCount += 1;

  switch (event.kind) {
    case 'mind.message.accepted':
      state.messages.push({
        eventId: event.eventId,
        messageId: event.data?.messageId || null,
        turnId: event.turnId,
        at: event.at,
        text: displayText(event),
      });
      if (state.messages.length > PERSISTENT_MIND_TRAJECTORY_LIMITS.maxProjectedInputs) {
        state.messages.shift();
      }
      break;
    case 'mind.annotation.accepted':
      state.annotations.push({
        eventId: event.eventId,
        annotationId: event.data?.annotationId || null,
        turnId: event.turnId,
        targetEventId: event.data?.targetEventId || null,
        at: event.at,
        text: displayText(event),
      });
      if (state.annotations.length > PERSISTENT_MIND_TRAJECTORY_LIMITS.maxProjectedInputs) {
        state.annotations.shift();
      }
      break;
    case 'mind.wake':
      state.status = event.data?.status || 'thinking';
      state.activeTurnId = event.turnId;
      if (turn) {
        turn.status = state.status;
        turn.startedAt = turn.startedAt || event.at;
      }
      break;
    case 'mind.model.request':
      state.status = 'thinking';
      state.activeTurnId = event.turnId;
      if (turn) {
        turn.status = 'thinking';
        turn.startedAt = turn.startedAt || event.at;
        turn.providerId = event.data?.providerId || turn.providerId;
        turn.model = event.data?.model || turn.model;
        turn.effort = event.data?.effort || turn.effort;
        turn.thinkingPresetId = event.data?.thinkingPresetId || turn.thinkingPresetId;
      }
      break;
    case 'mind.model.call':
      if (turn) {
        // The receipt names the route the call ACTUALLY ran on, so it wins
        // over the request event's announced route.
        turn.providerId = event.data?.providerId || turn.providerId;
        turn.model = event.data?.model || turn.model;
        turn.effort = event.data?.effort || turn.effort;
        turn.thinkingPresetId = event.data?.thinkingPresetId || turn.thinkingPresetId;
        turn.calls = [...turn.calls, publicPersistentMindCallReceipt(event)]
          .slice(-PERSISTENT_MIND_TRAJECTORY_LIMITS.maxProjectedCallsPerTurn);
      }
      break;
    case 'mind.paused':
      state.status = event.data?.status || 'paused';
      state.activeTurnId = null;
      if (turn) turn.status = state.status;
      break;
    case 'mind.failed':
      state.status = event.data?.status || 'failed';
      state.activeTurnId = null;
      if (turn) {
        turn.status = state.status;
        turn.completedAt = event.at;
      }
      break;
    case 'mind.turn.completed':
      state.status = event.data?.status || 'idle';
      state.activeTurnId = null;
      state.lastCompletedTurnId = event.turnId;
      if (turn) {
        turn.status = 'completed';
        turn.completedAt = event.at;
      }
      break;
    default:
      break;
  }

  return state;
}

/** Build a reusable incremental projection state from retained mind events. */
export function buildPersistentMindProjectionState(events, mindId = PERSISTENT_MIND_ID) {
  const state = createPersistentMindProjectionState(mindId);
  for (const event of orderedMindEvents(events, mindId)) {
    applyPersistentMindEvent(state, event);
  }
  return state;
}

/** Produce a bounded, shallow-copied public snapshot from an incremental projection state. */
export function snapshotPersistentMindProjection(state) {
  return {
    mindId: state.mindId,
    status: state.status,
    activeTurnId: state.activeTurnId,
    lastCompletedTurnId: state.lastCompletedTurnId,
    lastEventAt: state.lastEventAt,
    lastSequence: state.lastSequence,
    eventCount: state.eventCount,
    messages: state.messages.map((message) => ({ ...message })),
    annotations: state.annotations.map((annotation) => ({ ...annotation })),
    turns: [...state.turns.values()]
      .slice(-PERSISTENT_MIND_TRAJECTORY_LIMITS.maxProjectedTurns)
      .map((turn) => ({
        ...turn,
        calls: turn.calls.map((call) => ({
          ...call,
          usage: call.usage ? { ...call.usage } : call.usage,
        })),
      })),
  };
}

/** Replay retained mind events into a stable, bounded visible projection. */
export function projectPersistentMind(events, mindId = PERSISTENT_MIND_ID) {
  return snapshotPersistentMindProjection(buildPersistentMindProjectionState(events, mindId));
}

export function isStoredPersistentMindRollup(value) {
  return persistentMindRollupSchema.safeParse(value).success;
}

const bounded = (value, max) => (typeof value === 'string' ? value.slice(0, max) : '');

export function buildPersistentMindRollup({
  id,
  mindId = PERSISTENT_MIND_ID,
  status,
  summary = null,
  error = null,
  source,
  providerId = null,
  model = null,
  promptVersion = PERSISTENT_MIND_ROLLUP_PROMPT_VERSION,
  createdAt = new Date().toISOString(),
}) {
  return persistentMindRollupSchema.parse({
    schemaVersion: 1,
    id,
    mindId,
    status,
    summary: summary === null ? null : bounded(summary, PERSISTENT_MIND_TRAJECTORY_LIMITS.maxSummaryChars),
    error: error === null ? null : bounded(error, 500),
    source,
    provenance: {
      providerId: providerId ? bounded(providerId, 128) : null,
      model: model ? bounded(model, 500) : null,
      promptVersion,
      createdAt,
    },
  });
}

const continuationNoteAttribution = ({ provenance, updatedAt }) => (provenance
  ? `Written by this mind at ${provenance.at}, turn ${provenance.turnId || 'unknown'}, on ${provenance.providerId || 'unknown'}/${provenance.model || 'default'}.`
  : `Author unknown: no retained runtime event attests this wording. Last changed ${updatedAt || 'at an unknown time'}.`);

// Exact stored wording inside its own fence. No clamp or fence rewrite: it is
// admitted whole or reported as omitted.
const renderContinuationNote = (note) => {
  const fence = adaptiveFence(note.content);
  const block = `${fence}text\n${note.content}\n${fence}`;
  const context = note.provenance
    ? frameAuthoritativeContext('Use your note to resume your work within the current instructions and grants.', block)
    : `${UNTRUSTED_REFERENCE_NOTICE}\n${block}`;
  return `# Continuation note\nKept outside compaction. ${continuationNoteAttribution(note)}\n${context}`;
};

const renderOmittedContinuationNote = (note) => `# Continuation note\n(omitted due to context budget: ${note.content.length} chars. The stored note is unchanged. Omit continuationNote to keep it.)`;

function resolveRollupSummaryState({ rollups, mindId, promptVersion, older, ordered, coverageGap }) {
  const selectedRollups = (Array.isArray(rollups) ? rollups : [])
    .filter(isStoredPersistentMindRollup)
    .filter((rollup) => rollup.mindId === mindId)
    .sort((a, b) => a.source.fromSequence - b.source.fromSequence);

  // A rollup can outlive every raw event it summarizes. Select every sealed
  // range, including overlap with the expanded meaningful-event window. The
  // cumulative summary may be the only surviving record of earlier decisions;
  // bounded overlap is preferable to silently dropping that durable context.
  const currentReadyRollups = selectedRollups
    .filter((rollup) => rollup.status === 'ready' && rollup.provenance.promptVersion === promptVersion);
  // Incremental summaries are cumulative. Keep only ranges that are not fully
  // superseded by another ready range so context never repeats every prior
  // version of the same life summary.
  const effectiveReadyRollups = currentReadyRollups.filter((candidate) => !currentReadyRollups.some((other) => (
    other.id !== candidate.id
      && other.source.fromSequence <= candidate.source.fromSequence
      && other.source.toSequence >= candidate.source.toSequence
  )));
  const hasOmittedHistory = older.length > 0 || selectedRollups.length > 0;
  let summaryState = !hasOmittedHistory
    ? (ordered.length === 0 ? 'empty' : 'not-needed')
    : 'unavailable';
  if (coverageGap) {
    summaryState = 'gap';
  } else if (hasOmittedHistory) {
    const stale = selectedRollups.some((rollup) => rollup.provenance.promptVersion !== promptVersion);
    // A failed attempt that a later ready rollup already covers is history, not
    // the current state: incremental summaries are cumulative, so the retry
    // sealed that range. Only an uncovered failure means context is missing.
    const coveredByReady = (selected) => effectiveReadyRollups.some((rollup) => (
      selected.source.fromSequence >= rollup.source.fromSequence
        && selected.source.toSequence <= rollup.source.toSequence
    ));
    const failed = selectedRollups.some((rollup) => rollup.status === 'failed' && !coveredByReady(rollup));
    const everyOlderEventCovered = older.every((event) => effectiveReadyRollups.some((rollup) => (
      event.sequence >= rollup.source.fromSequence && event.sequence <= rollup.source.toSequence
    )));
    const everySelectedRangeCovered = selectedRollups.every(coveredByReady);
    if (effectiveReadyRollups.length > 0 && everyOlderEventCovered && everySelectedRangeCovered) summaryState = 'ready';
    else if (failed) summaryState = 'failed';
    else if (stale) summaryState = 'stale';
    // A tail awaiting the next batch is expected between seals.
    else if (effectiveReadyRollups.length > 0 && everySelectedRangeCovered) summaryState = 'pending';
  }

  const summaryLines = effectiveReadyRollups
    .map((rollup) => `[events ${rollup.source.fromSequence}-${rollup.source.toSequence}; ${rollup.provenance.providerId || 'unknown'}/${rollup.provenance.model || 'default'}; prompt v${rollup.provenance.promptVersion}]\n${rollup.summary}`);
  const omittedStarts = [selectedRollups[0]?.source.fromSequence, older[0]?.sequence].filter(Number.isSafeInteger);
  const omittedEnds = [older.at(-1)?.sequence, selectedRollups.at(-1)?.source.toSequence].filter(Number.isSafeInteger);
  const omittedStart = omittedStarts.length ? Math.min(...omittedStarts) : null;
  const omittedEnd = omittedEnds.length ? Math.max(...omittedEnds) : null;
  const statusLine = hasOmittedHistory
    ? `summary-cache=${summaryState}; omitted-events=${omittedStart}-${omittedEnd}`
    : `summary-cache=${summaryState}`;

  return {
    statusLine,
    summaryLines,
    summaryState,
    omittedRange: hasOmittedHistory ? {
      fromSequence: omittedStart,
      toSequence: omittedEnd,
      fromEventId: selectedRollups[0]?.source.fromEventId ?? older[0]?.eventId ?? null,
      toEventId: older.at(-1)?.eventId ?? selectedRollups.at(-1)?.source.toEventId ?? null,
    } : null,
  };
}

function renderMemoryLine(memory, note = '', continuity = false) {
  const content = typeof memory.content === 'string' && memory.content.trim()
    ? memory.content.trim()
    : typeof memory.summary === 'string' ? memory.summary.trim() : '';
  if (!content) return null;
  const key = content.replace(/\s+/g, ' ');
  const label = continuity ? 'memory' : [memory.type, memory.category].filter(Boolean).join('/') || 'memory';
  const protection = persistentMindMemoryProtection(memory);
  const line = `- [${label}; id=${memory.id || 'unknown'}${protection === 'standard' ? '' : `; protected=${protection}`}${note}] ${content}`;
  return { key, protection, continuity, line: neutralizeFences(line) };
}

function takeDistinctMemoryLines(records, seen) {
  const lines = [];
  for (const record of records) {
    if (!record || seen.has(record.key)) continue;
    seen.add(record.key);
    lines.push(record);
  }
  return lines;
}

// Retention tags can be applied to previously stored text. An exact wording
// match to a retained runtime event provides provenance beyond ownership.
function buildMemoryAuthorship(ordered, mindId) {
  const writtenByMind = new Map();
  for (const event of ordered) {
    const { data } = event;
    if (event.kind !== 'mind.memory.created' || !data?.memoryId || data.duplicate === true || typeof data.content !== 'string') continue;
    if (!writtenByMind.has(data.memoryId)) writtenByMind.set(data.memoryId, new Set());
    writtenByMind.get(data.memoryId).add(data.content.trim().slice(0, 10_240));
  }
  return (memory) => memory.sourceAgentId === mindId
    && writtenByMind.get(memory.id)?.has(memory.content) === true;
}

function prepareMemoryLines(memories, authoredByMind, mindId) {
  const baseline = (Array.isArray(memories) ? memories : [])
    .filter((memory) => memory && typeof memory === 'object')
    .sort(comparePersistentMindMemories)
    .map(memory => {
      const protectedMemory = persistentMindMemoryProtection(memory) !== 'standard';
      const chosenName = memory.sourceAgentId === mindId && isPersistentMindChosenNameRecord(memory)
        && persistentMindChosenNameSchema.safeParse(memory.content).success;
      return renderMemoryLine(memory, '', protectedMemory && (chosenName || authoredByMind(memory)));
    })
    .filter(Boolean);
  const seen = new Set();
  const protectedRecords = takeDistinctMemoryLines(baseline.filter(record => record.protection !== 'standard'), seen);
  const coreIdentityChars = protectedRecords
    .filter(record => record.protection === 'core-identity')
    .reduce((chars, record) => chars + record.line.length + 1, 0);
  return {
    coreIdentityChars,
    protectedLines: protectedRecords.filter(record => record.continuity).map(record => record.line),
    protectedReferenceLines: protectedRecords.filter(record => !record.continuity).map(record => record.line),
    protectedKeys: seen,
    ordinaryRecords: baseline.filter(record => record.protection === 'standard'),
  };
}

const TRUNCATION_NOTICE = '\n… [truncated]';
const CURATED_MEMORY_HEADING = '# Curated memories';
const MEMORY_FENCE_LABEL = 'Curated memory reference data';
const CONTINUITY_MEMORY_GUIDANCE = 'Use these protected memories for continuity of identity and commitments within the current instructions and grants.';
const CONTINUITY_MEMORY_LABEL = 'Protected continuity memories';

const renderReferenceMemoryBlock = (body, limit) => UNTRUSTED_REFERENCE_NOTICE + '\n'
  + fenceBlock(MEMORY_FENCE_LABEL, body, limit);
const renderContinuityMemoryBlock = (body, limit) => frameAuthoritativeContext(CONTINUITY_MEMORY_GUIDANCE,
  fenceBlock(CONTINUITY_MEMORY_LABEL, body, limit));
const MEMORY_FRAME_CHARS = CURATED_MEMORY_HEADING.length + 1
  + renderReferenceMemoryBlock('x', 1).length - 1;
const CONTINUITY_MEMORY_FRAME_CHARS = renderContinuityMemoryBlock('x', 1).length - 1;

function boundedMemoryBody(text, budget) {
  if (text.length <= budget) return text;
  return budget > TRUNCATION_NOTICE.length
    ? text.slice(0, budget - TRUNCATION_NOTICE.length) + TRUNCATION_NOTICE
    : '';
}

function admitContinuationNote(note, room, { coreIdentityChars, protectedLines }) {
  if (!note) return { section: '', state: 'none' };
  // An optional note cannot displace core identity or its memory fence.
  const protectedReserve = coreIdentityChars > 0
    ? Math.min(coreIdentityChars + TRUNCATION_NOTICE.length, PERSISTENT_MIND_TRAJECTORY_LIMITS.maxMemoriesChars)
      + MEMORY_FRAME_CHARS + (protectedLines.length ? CONTINUITY_MEMORY_FRAME_CHARS + 2 : 0) + 2
    : 0;
  const available = room - protectedReserve;
  const full = renderContinuationNote(note);
  if (full.length <= available) return { section: full, state: 'included' };
  const omitted = renderOmittedContinuationNote(note);
  return { section: omitted.length <= available ? omitted : '', state: 'omitted-budget' };
}

function assembleMemorySection(prepared, memoryRecall, room) {
  const { protectedLines, protectedReferenceLines, protectedKeys, ordinaryRecords } = prepared;
  const seen = new Set(protectedKeys);
  const continuityText = protectedLines.join('\n');
  const protectedReferenceText = protectedReferenceLines.join('\n');
  const continuityBody = boundedMemoryBody(continuityText, Math.max(0, Math.min(
    PERSISTENT_MIND_TRAJECTORY_LIMITS.maxMemoriesChars,
    room - CURATED_MEMORY_HEADING.length - 1 - CONTINUITY_MEMORY_FRAME_CHARS,
  )));
  const continuity = renderContinuityMemoryBlock(continuityBody, continuityBody.length);
  const memoryBudget = Math.max(0, Math.min(
    PERSISTENT_MIND_TRAJECTORY_LIMITS.maxMemoriesChars - continuityBody.length,
    room - MEMORY_FRAME_CHARS - optionalSectionCost(continuity),
  ));
  // Reserve the truncation marker so a reported recall always renders whole.
  const usedByProtected = protectedReferenceText ? protectedReferenceText.length + 1 : 0;
  let recallRoom = Math.min(
    Math.floor(memoryBudget * PERSISTENT_MIND_TRAJECTORY_LIMITS.recalledMemoryBudgetShare),
    memoryBudget - usedByProtected - TRUNCATION_NOTICE.length,
  );
  const recalledLines = [];
  const includedIds = [];
  const omittedIds = [];
  for (const memory of Array.isArray(memoryRecall?.memories) ? memoryRecall.memories : []) {
    const rendered = renderMemoryLine(memory, '; recalled=current-message');
    if (!rendered || rendered.protection !== 'standard' || seen.has(rendered.key)) continue;
    const needed = rendered.line.length + (recalledLines.length ? 1 : 0);
    if (needed > recallRoom) {
      omittedIds.push(memory.id);
      continue;
    }
    recallRoom -= needed;
    seen.add(rendered.key);
    recalledLines.push(rendered.line);
    includedIds.push(memory.id);
  }
  const ordinaryLines = takeDistinctMemoryLines(ordinaryRecords, seen).map(record => record.line);
  const referenceLines = [...protectedReferenceLines, ...recalledLines, ...ordinaryLines];
  const referenceText = referenceLines.join('\n');
  const recallState = memoryRecall?.state === 'matched'
    ? (includedIds.length ? 'included' : omittedIds.length ? 'omitted-budget' : 'already-in-baseline')
    : memoryRecall?.state || 'none';
  const referenceBody = boundedMemoryBody(referenceText, memoryBudget);
  const reference = referenceBody ? renderReferenceMemoryBlock(referenceBody, memoryBudget) : '';
  const blocks = [continuity, reference].filter(Boolean).join('\n\n');
  const omitted = CURATED_MEMORY_HEADING + '\n(omitted due to context budget)';
  const fallback = continuityText || referenceText ? omitted : CURATED_MEMORY_HEADING + '\n(none)';
  const section = blocks ? `${CURATED_MEMORY_HEADING}\n${blocks}`
    : fallback.length <= room ? fallback : '';
  return {
    section,
    memoryCount: protectedLines.length + referenceLines.length,
    recall: { state: recallState, includedIds, omittedIds },
    protectedChars: [...protectedLines, ...protectedReferenceLines].join('\n').length,
    recalledChars: recalledLines.join('\n').length,
    ordinaryChars: ordinaryLines.join('\n').length,
  };
}

function renderJournalSection(journalDigest, room) {
  const text = typeof journalDigest?.text === 'string' ? journalDigest.text : '';
  const heading = '# Decision journal\n';
  const limit = Math.min(PERSISTENT_MIND_TRAJECTORY_LIMITS.maxJournalChars, room - heading.length);
  if (!text && limit >= '(none)'.length) return heading + '(none)';
  if (text && text.length <= limit) return heading + text;
  // The caller's digest contains JSON-quoted entries, one per line.
  const end = text.lastIndexOf('\n', limit - TRUNCATION_NOTICE.length);
  if (end > 0) return heading + text.slice(0, end) + TRUNCATION_NOTICE;
  const omitted = heading + '(omitted due to context budget)';
  return omitted.length <= room ? omitted : '';
}

function allocateTrajectorySections({ olderHeading, recentHeading, contentBudget, summaryLines, recent, latestInput, latestLine }) {
  // Keep the latest human input whole in its chronological position. Older
  // summaries receive at most 45% of the room left after that reservation.
  const summaryBudget = Math.floor((contentBudget - latestLine.length) * 0.45);
  const keptSummaryLines = [];
  let summaryChars = 0;
  for (const line of [...summaryLines].reverse()) {
    const cost = line.length + 1;
    if (summaryChars + cost > summaryBudget) continue;
    keptSummaryLines.unshift(line);
    summaryChars += cost;
  }

  const recentBudget = contentBudget - summaryChars - latestLine.length;
  const recentLines = [];
  let recentChars = 0;
  for (const event of [...recent].reverse()) {
    if (event === latestInput && latestLine) {
      recentLines.unshift(latestLine);
      continue;
    }
    const line = renderPersistentMindContextEvent(event);
    const separator = latestLine.length || recentLines.length ? 1 : 0;
    if (recentChars + separator + line.length > recentBudget) continue;
    recentLines.unshift(line);
    recentChars += separator + line.length;
  }

  return {
    olderSection: keptSummaryLines.length ? olderHeading + '\n' + keptSummaryLines.join('\n') : olderHeading,
    recentSection: recentHeading + recentLines.join('\n'),
    recentEventCount: recentLines.length,
  };
}

function appendOptionalReflection(text, reflection, cap, authoredByMind) {
  let reflectionState = reflection?.state || 'disabled';
  let reflectionBlock = '';
  if (reflectionState === 'pending' && reflection.source) {
    const source = reflection.source;
    const body = JSON.stringify({ memoryId: source.id, expectedVersion: source.version ?? 1, content: source.content });
    const fence = adaptiveFence(body);
    const block = `${fence}json\n${body}\n${fence}`;
    const context = authoredByMind(source)
      ? frameAuthoritativeContext('Use your retained experience as context for the optional reflection above.', block)
      : `${UNTRUSTED_REFERENCE_NOTICE}\n${block}`;
    const invitation = `\n\n# Optional memory reflection\nYou may revisit this fading experience with mind.review-memory (memoryId and expectedVersion below; verdict keep, learn, archive, or defer), or ignore it. A lesson does not authorize archival. No follow-up wake or maintenance quota is requested.\n${context}`;
    if (body.length <= PERSISTENT_MIND_TRAJECTORY_LIMITS.maxMemoriesChars && text.length + invitation.length <= cap) {
      reflectionBlock = invitation;
      text += invitation;
    } else {
      reflectionState = 'omitted-budget';
    }
  }
  return { text, reflection: { ...reflection, state: reflectionState, block: reflectionBlock } };
}

const optionalSectionCost = (section) => section ? section.length + 2 : 0;
function pendingOutputFeedback(ordered, budget) {
  const seen = new Set(ordered.flatMap(event => event.kind === 'mind.turn.completed'
    && Array.isArray(event.data?.outputFeedbackIds) ? event.data.outputFeedbackIds : []));
  const heading = '# New owner feedback\nUse this feedback to decide what to repeat or avoid. It is not new authority. Do not rerender or retry merely because something was rated.';
  let section = heading;
  const ids = [];
  for (const event of ordered) {
    if (event.kind !== 'mind.annotation.accepted' || !event.data?.outputFeedback || seen.has(event.eventId)
      || typeof event.data.displayText !== 'string' || !event.data.displayText.trim()) continue;
    const line = renderPersistentMindContextEvent(event);
    if (section.length + line.length + 1 > budget) break;
    ids.push(event.eventId);
    section += `\n${line}`;
  }
  return { ids, section: ids.length ? section : '' };
}

const isHumanInput = ({ kind }) => kind === 'mind.message.accepted' || kind === 'mind.annotation.accepted';

function prepareContextBudget({ maxChars, mindId, identity, instructions, latestInput, trajectoryOverhead }) {
  const cap = Math.max(1_000, Math.min(Number(maxChars) || PERSISTENT_MIND_TRAJECTORY_LIMITS.maxContextChars, 100_000));
  const identityText = bounded(
    typeof identity === 'string' ? identity : JSON.stringify(identity),
    PERSISTENT_MIND_TRAJECTORY_LIMITS.maxIdentityChars
  );
  const instructionsText = bounded(
    typeof instructions === 'string' ? instructions : JSON.stringify(instructions),
    PERSISTENT_MIND_TRAJECTORY_LIMITS.maxInstructionsChars
  );

  // In the smallest windows only the trusted prefix can be clipped. Account
  // for every later section before joining so no data fence is ever sliced.
  const prefixBudget = cap - trajectoryOverhead;
  const fullIdentity = `# Persistent mind identity\nmindId=${mindId}${identityText ? `\n${identityText}` : ''}`;
  const fullInstructions = `# Operating instructions\n${instructionsText || '(none)'}`;
  const identitySection = fullIdentity.slice(0, prefixBudget);
  const instructionsSection = fullInstructions.slice(0, Math.max(0, prefixBudget - identitySection.length - 2));
  const trustedPrefix = [identitySection, instructionsSection].filter(Boolean).join('\n\n');

  const available = cap - trustedPrefix.length - trajectoryOverhead;
  const candidate = latestInput ? renderPersistentMindContextEvent(latestInput) : '';
  const latestInputOmitted = Boolean(latestInput) && candidate.length > available;
  const latestLine = latestInputOmitted ? '' : candidate;
  const identityClipped = identitySection.length < fullIdentity.length;
  const instructionsClipped = instructionsSection.length < fullInstructions.length;
  const inputOverflows = [];
  if (identityClipped) inputOverflows.push({ section: 'Identity', required: fullIdentity.length, limit: identitySection.length });
  if (instructionsClipped) inputOverflows.push({ section: 'Operating instructions', required: fullInstructions.length, limit: instructionsSection.length });
  if (latestInputOmitted) inputOverflows.push({ section: 'Latest input', required: candidate.length, limit: Math.max(0, available) });

  return {
    cap, identityText, instructionsText, identitySection, instructionsSection, trustedPrefix, available, latestLine,
    latestInputOmitted, instructionsClipped, inputOverflows,
  };
}

/**
 * Render stable identity + older rollups + recent verbatim events into a hard
 * character budget. Unavailable/failed/stale summary state is explicit;
 * a real empty history is `summaryState: "empty"`, never conflated with one.
 */
export function assemblePersistentMindContext({
  mindId = PERSISTENT_MIND_ID,
  identity = '',
  instructions = '',
  memories = [],
  continuationNote = null,
  memoryRecall = null,
  reflection = null,
  events = [],
  rollups = [],
  journalDigest = null,
  maxChars = PERSISTENT_MIND_TRAJECTORY_LIMITS.maxContextChars,
  recentEventLimit = PERSISTENT_MIND_TRAJECTORY_LIMITS.recentContextEvents,
  promptVersion = PERSISTENT_MIND_ROLLUP_PROMPT_VERSION,
  coverageGap = null,
} = {}) {
  const ordered = orderedMindEvents(events, mindId);
  const meaningful = selectPersistentMindContextEvents(ordered, mindId);
  // Reserve the latest marker of each kind even when a restored history fills
  // the context window or newer turns push the event out of the recent tail.
  const continuity = PERSISTENT_MIND_CONTINUITY_KINDS
    .map(kind => meaningful.findLast(event => event.kind === kind))
    .filter(Boolean).sort((a, b) => a.sequence - b.sequence);
  const continuitySection = continuity.length
    ? '# Continuity markers\n' + continuity.map(renderPersistentMindContextEvent).join('\n')
    : '';
  const recent = meaningful.slice(-Math.max(1, recentEventLimit));

  const older = recent.length ? ordered.filter(event => event.sequence < recent[0].sequence) : [];
  const { summaryState, statusLine, summaryLines, omittedRange } = resolveRollupSummaryState({
    rollups, mindId, promptVersion, older, ordered, coverageGap,
  });
  const olderHeading = `# Older context\n${statusLine}`;
  const recentHeading = '# Recent trajectory\n';
  const trajectoryOverhead = olderHeading.length + recentHeading.length + 4 + optionalSectionCost(continuitySection);
  const latestInput = recent.findLast(isHumanInput);
  const {
    cap, identityText, instructionsText, identitySection, instructionsSection, trustedPrefix, available, latestLine,
    latestInputOmitted, instructionsClipped, inputOverflows,
  } = prepareContextBudget({ maxChars, mindId, identity, instructions, latestInput, trajectoryOverhead });

  // The caller renders current and settled journal entries. Importing the
  // journal renderer here would add it to every suite that needs our constants.
  const feedback = pendingOutputFeedback(ordered, Math.min(3600, available - latestLine.length - 2));
  const afterFeedback = available - optionalSectionCost(feedback.section);
  const recentWithoutPinned = recent.filter(event => !continuity.includes(event)
    && (!feedback.ids.includes(event.eventId) || event === latestInput));
  const journalSection = renderJournalSection(journalDigest, afterFeedback - latestLine.length - 2);
  const afterJournal = afterFeedback - optionalSectionCost(journalSection);
  const authoredByMind = buildMemoryAuthorship(ordered, mindId);
  const prepared = prepareMemoryLines(memories, authoredByMind, mindId);
  const note = admitContinuationNote(continuationNote, afterJournal - latestLine.length - 2, prepared);
  const afterNote = afterJournal - optionalSectionCost(note.section);
  const memory = assembleMemorySection(prepared, memoryRecall, afterNote - latestLine.length - 2);

  const { olderSection, recentSection, recentEventCount } = allocateTrajectorySections({
    olderHeading, recentHeading, summaryLines, recent: recentWithoutPinned, latestInput, latestLine,
    contentBudget: afterNote - optionalSectionCost(memory.section),
  });
  const sections = [trustedPrefix, continuitySection, feedback.section, note.section, memory.section, journalSection, olderSection, recentSection];
  const final = appendOptionalReflection(sections.filter(Boolean).join('\n\n'), reflection, cap, authoredByMind);
  return {
    mindId,
    text: final.text,
    outputFeedbackIds: feedback.ids,
    chars: final.text.length,
    // The clamped budget this assembly enforced, so callers report the real cap.
    maxChars: cap,
    approximateTokens: Math.ceil(final.text.length / 4),
    summaryState,
    coverageGap,
    omittedRange,
    recentEventCount: recentEventCount + recent.length - recentWithoutPinned.length,
    memoryCount: memory.memoryCount,
    continuationNote: { ...continuationNote, state: note.state },
    memoryRecall: memory.recall,
    reflection: final.reflection,
    journalActiveCount: journalDigest?.activeCount ?? 0,
    identityChars: identityText.length,
    instructionsChars: instructionsText.length,
    latestInputOmitted,
    instructionsClipped,
    inputOverflows,
    // Rendered section lengths drive the context-window breakdown. Memory
    // origin counts describe the records before fencing and bounding the body.
    sectionChars: {
      identity: identitySection.length,
      instructions: instructionsSection.length,
      continuationNote: note.section.length,
      memories: memory.section.length,
      memoriesProtected: memory.protectedChars,
      memoriesRecalled: memory.recalledChars,
      memoriesOrdinary: memory.ordinaryChars,
      journalDigest: journalSection.length,
      rollups: olderSection.length,
      recentTrajectory: recentSection.length + continuitySection.length,
      reflection: final.reflection.block.length,
    },
  };
}

// ---------------------------------------------------------------------------
// Per-call execution receipts
// ---------------------------------------------------------------------------

/**
 * A turn is not one provider call: the optional context summary is one, the
 * turn itself is another, and every tool round after it is another again. These
 * are the vocabulary and SHAPE of what each of those attempts is allowed to
 * write into the machine-local trajectory — the same job `buildPersistentMindRollup`
 * does for a sealed summary range.
 *
 * A receipt is built from named fields only and parsed through a `.strict()`
 * schema, so a caller cannot widen it by handing over a provider record, a
 * prompt, a response, or a hidden reasoning trace — an unknown key throws at the
 * call site rather than reaching the ledger. That matters because the inputs are
 * the live provider object and a raw error message.
 *
 * Missing telemetry is `unknown`, never zero. A provider that reports nothing
 * and a provider that genuinely used zero tokens are different facts, and
 * collapsing them would make the ledger claim a free call.
 */
export const PERSISTENT_MIND_CALL_PURPOSES = Object.freeze(['summary', 'journal', 'turn', 'tool-round']);

const PERSISTENT_MIND_CALL_OUTCOMES = Object.freeze(['completed', 'failed', 'denied', 'interrupted']);

const PERSISTENT_MIND_CALL_USAGE_STATES = Object.freeze(['reported', 'unknown']);

const PERSISTENT_MIND_CALL_RECEIPT_LIMITS = Object.freeze({
  idChars: 128,
  modelChars: 200,
  effortChars: 32,
  labelChars: 120,
  // The ledger scrubs and bounds ordinary strings at RUN_EVENT_LIMITS.maxStringChars
  // (200). Building a longer reason would only be truncated on write, so the two
  // bounds are kept equal and the stored receipt matches the built one.
  reasonChars: 200,
  displayChars: 300,
});

// Distinct from `bounded` above, which yields '' for a missing rollup field.
// A receipt field that was never present must serialize as null: '' would read
// as an empty provider id or model rather than as absent.
const nullableBounded = (value, max) => {
  const text = typeof value === 'string' ? value.trim() : '';
  return text ? text.slice(0, max) : null;
};

// A token count or price is only real when the provider reported a finite,
// non-negative number. Anything else — absent, NaN, a string, a negative — is
// unknown, and must not be coerced into 0.
const reportedNumber = (value) => (
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
);

const firstReported = (...values) => {
  for (const value of values) {
    const reported = reportedNumber(value);
    if (reported !== null) return reported;
  }
  return null;
};

const usageSchema = z.object({
  state: z.enum(PERSISTENT_MIND_CALL_USAGE_STATES),
  source: z.enum(['provider-reported', 'unavailable']),
  inputTokens: z.number().nonnegative().nullable(),
  outputTokens: z.number().nonnegative().nullable(),
  totalTokens: z.number().nonnegative().nullable(),
  costUsd: z.number().nonnegative().nullable(),
}).strict();

const persistentMindCallReceiptSchema = z.object({
  schemaVersion: z.literal(1),
  purpose: z.enum(PERSISTENT_MIND_CALL_PURPOSES),
  round: z.number().int().nonnegative().nullable(),
  turnId: z.string().min(1).max(PERSISTENT_MIND_CALL_RECEIPT_LIMITS.idChars),
  runId: z.string().min(1).max(PERSISTENT_MIND_CALL_RECEIPT_LIMITS.idChars).nullable(),
  providerId: z.string().min(1).max(PERSISTENT_MIND_CALL_RECEIPT_LIMITS.idChars).nullable(),
  providerType: z.enum(['api', 'cli', 'tui']).nullable(),
  model: z.string().min(1).max(PERSISTENT_MIND_CALL_RECEIPT_LIMITS.modelChars).nullable(),
  effort: z.string().min(1).max(PERSISTENT_MIND_CALL_RECEIPT_LIMITS.effortChars).nullable(),
  thinkingPresetId: z.string().min(1).max(PERSISTENT_MIND_CALL_RECEIPT_LIMITS.idChars).nullable(),
  thinkingPresetLabel: z.string().min(1).max(PERSISTENT_MIND_CALL_RECEIPT_LIMITS.labelChars).nullable(),
  temporaryRoute: z.boolean(),
  elapsedMs: z.number().int().nonnegative().nullable(),
  outcome: z.enum(PERSISTENT_MIND_CALL_OUTCOMES),
  reason: z.string().min(1).max(PERSISTENT_MIND_CALL_RECEIPT_LIMITS.reasonChars).nullable(),
  usage: usageSchema,
  displayText: z.string().min(1).max(PERSISTENT_MIND_CALL_RECEIPT_LIMITS.displayChars),
}).strict();

/**
 * Normalize whatever a provider result carried into an explicit usage record.
 *
 * @param {*} raw - a provider `usage` block, or nothing at all
 * @returns {{state: string, source: string, inputTokens: number|null,
 *   outputTokens: number|null, totalTokens: number|null, costUsd: number|null}}
 */
export function normalizePersistentMindCallUsage(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const inputTokens = firstReported(source.inputTokens, source.input_tokens, source.promptTokens, source.prompt_tokens);
  const outputTokens = firstReported(source.outputTokens, source.output_tokens, source.completionTokens, source.completion_tokens);
  const reportedTotal = firstReported(source.totalTokens, source.total_tokens);
  const totalTokens = reportedTotal ?? (
    inputTokens !== null && outputTokens !== null ? inputTokens + outputTokens : null
  );
  // Only explicitly-denominated fields: a bare `cost` could be cents, and a
  // misread price is worse than an unknown one.
  const costUsd = firstReported(source.costUsd, source.cost_usd);
  const reported = [inputTokens, outputTokens, reportedTotal, costUsd].some((value) => value !== null);
  return {
    state: reported ? 'reported' : 'unknown',
    source: reported ? 'provider-reported' : 'unavailable',
    inputTokens,
    outputTokens,
    totalTokens: reported ? totalTokens : null,
    costUsd,
  };
}

/**
 * A refusal thrown by the per-call boundary — the call NEVER reached a
 * provider. It lives here rather than in the guard because several readers must
 * tell it apart from a provider failure without importing the guard's own
 * dependency graph: a refused summary must leave its range UNATTEMPTED, while a
 * summarizer that really ran and failed seals a failed rollup.
 */
export function buildPersistentMindCallDenial({ reason, status, code = 'policy', disposition = 'hold', retryAt = null, requiresResubmission = false, unavailableReason = null, localRuntime = null }) {
  return Object.assign(new Error(reason), {
    persistentMindCallDenied: true,
    deniedStatus: status,
    denialCode: code,
    retryDisposition: disposition,
    retryAt,
    requiresResubmission: requiresResubmission === true,
    unavailableReason,
    // `{ kind, label, manageUrl }` of a stopped local runtime the call waited on.
    localRuntime,
  });
}

/** Was this thrown by the boundary refusing a call, rather than by the call? */
export function isPersistentMindCallDenial(error) {
  return error?.persistentMindCallDenied === true;
}

const receiptDisplayText = ({ purpose, round, providerId, model, outcome, elapsedMs, usage }) => {
  const route = [providerId || 'unknown-provider', model || 'default-model'].join('/');
  const roundLabel = round === null ? '' : ` round ${round}`;
  const elapsed = elapsedMs === null ? 'elapsed unknown' : `${elapsedMs}ms`;
  const tokens = usage.state === 'reported' && usage.totalTokens !== null
    ? `${usage.totalTokens} tokens`
    : 'usage unknown';
  return `${purpose}${roundLabel} on ${route} — ${outcome} (${elapsed}, ${tokens})`
    .slice(0, PERSISTENT_MIND_CALL_RECEIPT_LIMITS.displayChars);
};

/**
 * Build one validated receipt for a provider call attempt.
 *
 * Every field is read by name. `route` is a plain descriptor, never the live
 * provider record — passing a provider object here would only contribute its
 * `id`/`type`, and any extra key fails the strict parse.
 *
 * @param {object} input
 * @param {string} input.turnId
 * @param {string} [input.purpose] - one of PERSISTENT_MIND_CALL_PURPOSES
 * @param {number} [input.round] - provider round within the turn, when it has one
 * @param {string} [input.runId] - the concrete run id the provider call created
 * @param {object} [input.route] - { providerId, providerType, model, effort,
 *   thinkingPresetId, thinkingPresetLabel, temporary }
 * @param {number} [input.elapsedMs] - wall time of the attempt; null when it never started
 * @param {string} input.outcome - one of PERSISTENT_MIND_CALL_OUTCOMES
 * @param {string} [input.reason] - denial/failure reason
 * @param {*} [input.usage] - raw provider usage block, if any
 * @returns {object} validated receipt payload
 */
export function buildPersistentMindCallReceipt({
  turnId,
  purpose,
  round = null,
  runId = null,
  route = {},
  elapsedMs = null,
  outcome,
  reason = null,
  usage = null,
} = {}) {
  const usageRecord = normalizePersistentMindCallUsage(usage);
  const providerType = route.providerType === 'api' || route.providerType === 'cli' || route.providerType === 'tui'
    ? route.providerType
    : null;
  const core = {
    schemaVersion: 1,
    purpose,
    round: Number.isSafeInteger(round) && round >= 0 ? round : null,
    turnId: nullableBounded(turnId, PERSISTENT_MIND_CALL_RECEIPT_LIMITS.idChars),
    runId: nullableBounded(runId, PERSISTENT_MIND_CALL_RECEIPT_LIMITS.idChars),
    providerId: nullableBounded(route.providerId, PERSISTENT_MIND_CALL_RECEIPT_LIMITS.idChars),
    providerType,
    model: nullableBounded(route.model, PERSISTENT_MIND_CALL_RECEIPT_LIMITS.modelChars),
    effort: nullableBounded(route.effort, PERSISTENT_MIND_CALL_RECEIPT_LIMITS.effortChars),
    thinkingPresetId: nullableBounded(route.thinkingPresetId, PERSISTENT_MIND_CALL_RECEIPT_LIMITS.idChars),
    thinkingPresetLabel: nullableBounded(route.thinkingPresetLabel, PERSISTENT_MIND_CALL_RECEIPT_LIMITS.labelChars),
    temporaryRoute: route.temporary === true,
    elapsedMs: Number.isFinite(elapsedMs) && elapsedMs >= 0 ? Math.round(elapsedMs) : null,
    outcome,
    reason: nullableBounded(reason, PERSISTENT_MIND_CALL_RECEIPT_LIMITS.reasonChars),
    usage: usageRecord,
  };
  return persistentMindCallReceiptSchema.parse({
    ...core,
    displayText: receiptDisplayText(core),
  });
}

/**
 * Project one stored receipt into the safe public shape the Mind history
 * endpoint serves. Reads named fields only, so a ledger line written by a newer
 * build cannot smuggle an unknown key through the projection.
 */
export function publicPersistentMindCallReceipt(event) {
  const data = event?.data && typeof event.data === 'object' ? event.data : {};
  const usage = normalizePersistentMindCallUsage(data.usage);
  return {
    eventId: typeof event?.eventId === 'string' ? event.eventId : null,
    at: typeof event?.at === 'string' ? event.at : null,
    purpose: PERSISTENT_MIND_CALL_PURPOSES.includes(data.purpose) ? data.purpose : null,
    round: Number.isSafeInteger(data.round) ? data.round : null,
    runId: nullableBounded(data.runId, PERSISTENT_MIND_CALL_RECEIPT_LIMITS.idChars),
    providerId: nullableBounded(data.providerId, PERSISTENT_MIND_CALL_RECEIPT_LIMITS.idChars),
    model: nullableBounded(data.model, PERSISTENT_MIND_CALL_RECEIPT_LIMITS.modelChars),
    effort: nullableBounded(data.effort, PERSISTENT_MIND_CALL_RECEIPT_LIMITS.effortChars),
    thinkingPresetId: nullableBounded(data.thinkingPresetId, PERSISTENT_MIND_CALL_RECEIPT_LIMITS.idChars),
    thinkingPresetLabel: nullableBounded(data.thinkingPresetLabel, PERSISTENT_MIND_CALL_RECEIPT_LIMITS.labelChars),
    temporaryRoute: data.temporaryRoute === true,
    elapsedMs: Number.isSafeInteger(data.elapsedMs) && data.elapsedMs >= 0 ? data.elapsedMs : null,
    outcome: PERSISTENT_MIND_CALL_OUTCOMES.includes(data.outcome) ? data.outcome : null,
    reason: nullableBounded(data.reason, PERSISTENT_MIND_CALL_RECEIPT_LIMITS.reasonChars),
    usage,
  };
}

/**
 * The per-turn execution summary the Mind history endpoint serves.
 *
 * Deliberately narrower than the full replay projection: turn identity, the
 * route the turn actually ran on, and its receipts. No message bodies, no
 * annotations, no free-form model text — a caller asking "what did this turn
 * spend, on what, and how did it end" gets exactly that.
 *
 * Turns with no receipts are omitted rather than served as empty rows: a turn
 * from before per-call receipts existed has unknown telemetry, and an empty
 * `calls` array would read as "it made no provider calls".
 */
export function publicPersistentMindTurnExecutions(projection, limit = 25) {
  const turns = Array.isArray(projection?.turns) ? projection.turns : [];
  return turns
    .filter((turn) => Array.isArray(turn?.calls) && turn.calls.length > 0)
    .slice(-Math.max(1, limit))
    .map((turn) => ({
      turnId: nullableBounded(turn.id, PERSISTENT_MIND_CALL_RECEIPT_LIMITS.idChars),
      status: nullableBounded(turn.status, PERSISTENT_MIND_CALL_RECEIPT_LIMITS.effortChars),
      startedAt: typeof turn.startedAt === 'string' ? turn.startedAt : null,
      completedAt: typeof turn.completedAt === 'string' ? turn.completedAt : null,
      providerId: nullableBounded(turn.providerId, PERSISTENT_MIND_CALL_RECEIPT_LIMITS.idChars),
      model: nullableBounded(turn.model, PERSISTENT_MIND_CALL_RECEIPT_LIMITS.modelChars),
      effort: nullableBounded(turn.effort, PERSISTENT_MIND_CALL_RECEIPT_LIMITS.effortChars),
      thinkingPresetId: nullableBounded(turn.thinkingPresetId, PERSISTENT_MIND_CALL_RECEIPT_LIMITS.idChars),
      calls: turn.calls,
    }));
}
