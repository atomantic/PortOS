/**
 * Persistent-mind context rollups and explicit Brain promotion.
 *
 * Raw events remain in the bounded machine-local run-event ledger. Older
 * sealed ranges are represented by provenance-tagged rollups in a separate
 * machine-local cache, so assembling one turn never requires an unbounded JSONL
 * read. A corrupt/unreadable cache fails closed rather than becoming `[]` and
 * overwriting the only summaries of history that has left raw retention.
 *
 * Storage: `file-primary` — `data/cos/persistent-mind-rollups.json`, machine-local,
 * never federated: it quotes one human's private conversation (machine-local
 * privacy ADR). Not regenerable once raw events leave retention, hence fail-closed.
 * Bounded at 100 rollups, backed up with `data/cos/`; absent is empty, no seed.
 */

import { selectPersistentMindContextEvents } from '../../lib/persistent/persistentMindContextEvents.js';

import { join } from 'path';
import { isRuntimeBudgetError } from '../../lib/aiToolkit/errorDetection.js';
import {
  PATHS,
  atomicWrite,
  readJSONFileStrict,
  sha256Text,
} from '../../lib/fileUtils.js';
import { createFileWriteQueue } from '../../lib/fileWriteQueue.js';
import {
  PERSISTENT_MIND_ID,
  PERSISTENT_MIND_ROLLUP_PROMPT_VERSION,
  PERSISTENT_MIND_TRAJECTORY_LIMITS,
  assemblePersistentMindContext,
  buildPersistentMindRollup,
  isPersistentMindCallDenial,
  isStoredPersistentMindRollup,
} from '../../lib/persistent/persistentMindTrajectory.js';
import {
  MAX_ACTIVE_MIND_EVENTS,
  appendMindEvent,
  readPersistentMindHistory,
} from '../agent/agentRunEventLog.js';
import {
  extractPersistentMindJournal,
  readPersistentMindJournal,
  readPersistentMindJournalCursor,
} from './persistentMindJournal.js';
import { persistentMindJournalDigest } from '../../lib/persistent/persistentMindJournal.js';
import { PERSISTENT_MIND_CHOSEN_NAME_TAG, persistentMindChooseNameSchema, resolvePersistentMindChosenName } from '../../lib/persistent/persistentMindChosenName.js';
import { PERSISTENT_MIND_RECALL_LIMITS, persistentMindRecallTerms, selectPersistentMindRecall } from '../../lib/persistent/persistentMindRecall.js';
import * as memoryBackend from '../memory/memoryBackend.js';
import {
  MIND_MEMORY_AUTHORITY,
  PERSISTENT_MIND_CONTINUATION_TAG,
  PERSISTENT_MIND_MEMORY_PROTECTION_TAGS,
  comparePersistentMindMemories,
  isPersistentMindContinuationNote,
  persistentMindContinuationNoteTags,
  hasPrivateMindMemoryTag,
  persistentMindMemoryProtection,
  persistentMindMemoryTags,
  persistentMindChosenNameTags,
  isPersistentMindChosenNameRecord,
  persistentMindProtectMemorySchema,
  validatePersistentMindReview,
  projectPersistentMindMemory,
} from '../../lib/persistent/persistentMindMemory.js';

const ROLLUP_PATH = join(PATHS.cos, 'persistent-mind-rollups.json');
const ROLLUP_STORE_SCHEMA_VERSION = 1;
const queueRollupWrite = createFileWriteQueue();

/** Live file restore fence for the rollup cache: drains in-flight writes and holds new ones until the restore settles. */
export const withLiveRollupsRestore = (restore) => queueRollupWrite(() => restore());
const queueMemoryWrite = createFileWriteQueue();
const memoryCreationRuns = new Map();

const emptyStore = () => ({ schemaVersion: ROLLUP_STORE_SCHEMA_VERSION, rollups: [] });

async function loadRollupStore() {
  const { ok, value } = await readJSONFileStrict(ROLLUP_PATH, emptyStore());
  if (!ok) throw new Error('Persistent mind rollup cache is unreadable');
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || value.schemaVersion !== ROLLUP_STORE_SCHEMA_VERSION || !Array.isArray(value.rollups)
      || value.rollups.some((rollup) => !isStoredPersistentMindRollup(rollup))) {
    throw new Error('Persistent mind rollup cache has an invalid shape');
  }
  return value;
}

export async function readPersistentMindRollups(mindId = PERSISTENT_MIND_ID) {
  const store = await loadRollupStore();
  return store.rollups
    .filter((rollup) => rollup.mindId === mindId)
    .sort((a, b) => a.source.fromSequence - b.source.fromSequence);
}

/** Drop derived summaries for one mind so the next wake rebuilds from retained history. */
export function clearPersistentMindRollups(mindId = PERSISTENT_MIND_ID) {
  return queueRollupWrite(async () => {
    const store = await loadRollupStore();
    const rollups = store.rollups.filter((rollup) => rollup.mindId !== mindId);
    const cleared = store.rollups.length - rollups.length;
    await atomicWrite(ROLLUP_PATH, { schemaVersion: ROLLUP_STORE_SCHEMA_VERSION, rollups });
    return { cleared };
  });
}

/** Protected memories take precedence over ordinary importance-ranked context. */
export async function readPersistentMindMemories(mindId = PERSISTENT_MIND_ID) {
  const options = { status: 'active', sourceAgentId: mindId, sortBy: 'importance', sortOrder: 'desc', limit: 100, includeCount: false };
  // Query each protection tier separately so a low-score identity cannot fall
  // outside the first page of ordinary memories before we get to sort it.
  const pages = await Promise.all([
    memoryBackend.getMemories(options),
    memoryBackend.getMemories({ ...options, tags: [PERSISTENT_MIND_CHOSEN_NAME_TAG] }),
    ...Object.values(PERSISTENT_MIND_MEMORY_PROTECTION_TAGS).map((tag) => memoryBackend.getMemories({ ...options, tags: [tag] })),
  ]);
  const candidates = [...new Map(pages.flatMap((page) => page.memories || []).map((memory) => [memory.id, memory])).values()];
  const details = candidates.length ? await memoryBackend.peekMemories(candidates.map((memory) => memory.id)) : [];
  return details.filter((memory) => memory?.status === 'active' && memory.sourceAgentId === mindId
    && !isPersistentMindContinuationNote(memory))
    .sort(comparePersistentMindMemories).slice(0, 100).map(projectPersistentMindMemory);
}

/**
 * Every active protected memory (chosen name plus each protection tier), paged
 * past the 100-row context cap of `readPersistentMindMemories`. Bundle export and
 * import dedup need the complete set: a truncated view makes re-imports duplicate.
 */
export async function readAllProtectedPersistentMindMemories(mindId = PERSISTENT_MIND_ID) {
  const PAGE = 100;
  const base = { status: 'active', sourceAgentId: mindId, sortBy: 'createdAt', sortOrder: 'asc', limit: PAGE, includeCount: false };
  const tags = [PERSISTENT_MIND_CHOSEN_NAME_TAG, ...Object.values(PERSISTENT_MIND_MEMORY_PROTECTION_TAGS)];
  const ids = new Set();
  for (const tag of tags) {
    for (let offset = 0; ; offset += PAGE) {
      const { memories = [] } = await memoryBackend.getMemories({ ...base, tags: [tag], offset });
      memories.forEach((memory) => ids.add(memory.id));
      if (memories.length < PAGE) break;
    }
  }
  const details = ids.size ? await memoryBackend.peekMemories([...ids]) : [];
  return details.filter((memory) => memory?.status === 'active' && memory.sourceAgentId === mindId
    && !isPersistentMindContinuationNote(memory))
    .sort(comparePersistentMindMemories).map(projectPersistentMindMemory);
}

/**
 * The one current continuation note, read independently of the ordinary memory
 * page. Attribution comes only from a runtime event matching this exact wording,
 * so an edited or legacy record reads as unattributed rather than mind-authored.
 */
async function readPersistentMindContinuationNote(mindId = PERSISTENT_MIND_ID, history = null) {
  const { memories = [] } = await memoryBackend.getMemories({
    status: 'active', sourceAgentId: mindId, tags: [PERSISTENT_MIND_CONTINUATION_TAG],
    sortBy: 'updatedAt', sortOrder: 'desc', limit: 1, includeCount: false,
  });
  const memory = memories[0] ? await memoryBackend.peekMemory(memories[0].id) : null;
  if (memory?.sourceAgentId !== mindId || memory.status !== 'active'
    || !isPersistentMindContinuationNote(memory) || typeof memory.content !== 'string') return null;
  const events = history ?? await readPersistentMindHistory(mindId);
  const contentSha = sha256Text(memory.content);
  const written = events.findLast((event) => event.kind === 'mind.continuation.updated'
    && event.data?.memoryId === memory.id && event.data?.contentSha === contentSha);
  return {
    memoryId: memory.id,
    version: memory.version ?? 1,
    content: memory.content,
    updatedAt: memory.updatedAt ?? null,
    provenance: written
      ? { turnId: written.turnId ?? null, providerId: written.data.providerId ?? null, model: written.data.model ?? null, at: written.at }
      : null,
  };
}

/**
 * Apply one successful turn's note: replace through the versioned update path,
 * or archive on an explicit clear so the prior wording stays in history.
 * `expected` is the record this wake was shown; a change since then is refused.
 */
export function applyPersistentMindContinuationNote({
  mindId = PERSISTENT_MIND_ID, turnId, note, providerId = null, model = null, expected,
}) {
  return queueMemoryWrite(async () => {
    const history = await readPersistentMindHistory(mindId);
    const replayed = history.find((event) => event.turnId === turnId
      && ['mind.continuation.updated', 'mind.continuation.cleared'].includes(event.kind));
    if (replayed) return { action: 'replayed', memoryId: replayed.data?.memoryId ?? null };
    const current = await readPersistentMindContinuationNote(mindId, history);
    if (expected !== undefined && ((current?.memoryId ?? null) !== (expected.memoryId ?? null)
      || (current?.version ?? null) !== (expected.version ?? null))) return { action: 'stale' };
    if (note === '' && !current) return { action: 'none' };
    if (note === current?.content) return { action: 'unchanged', memoryId: current.memoryId };

    const change = { changedBy: 'persistent-mind', expectedVersion: current?.version };
    const memory = await (note === ''
      ? memoryBackend.updateMemory(current.memoryId, { ...change, status: 'archived', changeReason: `Cleared by the mind in turn ${turnId}` }, MIND_MEMORY_AUTHORITY)
      : current
        ? memoryBackend.updateMemory(current.memoryId, { ...change, content: note, summary: 'Current continuation note', changeReason: `Replaced by the mind in turn ${turnId}` }, MIND_MEMORY_AUTHORITY)
        : memoryBackend.createMemory({
          type: 'context', content: note, summary: 'Current continuation note', category: 'other',
          tags: persistentMindContinuationNoteTags(), importance: 1,
          sourceTaskId: turnId, sourceAgentId: mindId, status: 'active',
        })).catch((error) => {
      if (error?.code === 'MEMORY_VERSION_CONFLICT') return null;
      throw error;
    });
    if (!memory) return { action: 'stale' };
    const action = note === '' ? 'cleared' : current ? 'updated' : 'created';
    await appendMindEvent({
      kind: note === '' ? 'mind.continuation.cleared' : 'mind.continuation.updated',
      mindId,
      turnId,
      eventId: `mind-continuation-note:${turnId}`,
      data: {
        displayText: note === '' ? 'Cleared the continuation note' : 'Updated the continuation note',
        memoryId: memory.id,
        version: memory.version ?? 1,
        contentSha: sha256Text(note === '' ? current.content : note),
        providerId,
        model,
      },
    });
    return { action, memoryId: memory.id, version: memory.version ?? 1 };
  });
}

/**
 * Records relevant to a human message, searched with its unchanged text. Lexical
 * only: no setting yet authorizes sending message text to the embedding route.
 * Peeks only, so a record that never reaches a prompt keeps its access stats.
 */
export async function readPersistentMindRecall(wake, mindId = PERSISTENT_MIND_ID) {
  const message = wake?.kind === 'message' ? wake.message?.text : null;
  if (persistentMindRecallTerms(message).length === 0) return { state: 'none', memories: [] };
  try {
    const { memories: hits = [] } = await memoryBackend.hybridSearchMemories(message, null, {
      sourceAgentId: mindId,
      lexicalMatch: 'any',
      limit: PERSISTENT_MIND_RECALL_LIMITS.candidates,
    });
    const candidates = hits.length ? await memoryBackend.peekMemories(hits.map((hit) => hit.id)) : [];
    // The continuation note has its own context section and budget.
    const recallable = candidates.filter((memory) => !isPersistentMindContinuationNote(memory));
    const memories = selectPersistentMindRecall({ message, candidates: recallable, mindId }).map(projectPersistentMindMemory);
    return { state: memories.length ? 'matched' : 'no-match', memories };
  } catch (error) {
    console.error(`❌ Persistent mind memory recall unavailable: ${error.message}`);
    return { state: 'unavailable', memories: [] };
  }
}

/** Counts as access only records that were in a prompt a turn actually sent. */
export async function recordPersistentMindRecallAccess(memoryIds = []) {
  try {
    await memoryBackend.recordMemoryAccess(memoryIds);
  } catch (error) {
    console.error(`❌ Failed to record access for recalled persistent mind memories: ${error.message}`);
  }
}

/** Named installs need only one record for frequent page/turn identity refreshes. */
export async function readPersistentMindName(mindId = PERSISTENT_MIND_ID) {
  const { memories = [] } = await memoryBackend.getMemories({
    status: 'active', sourceAgentId: mindId, tags: [PERSISTENT_MIND_CHOSEN_NAME_TAG],
    sortBy: 'updatedAt', sortOrder: 'desc', limit: 1, includeCount: false,
  });
  const memory = memories[0] ? await memoryBackend.peekMemory(memories[0].id) : null;
  if (memory?.sourceAgentId === mindId && memory.status === 'active') {
    const name = resolvePersistentMindChosenName([memory]);
    if (name) return name;
  }
  // Naming without the manageMind grant used a core-identity prose record.
  // Scope the compatibility read to tagged candidates so an unnamed mind
  // never has to load its ordinary context memories just to answer this.
  const tags = [PERSISTENT_MIND_MEMORY_PROTECTION_TAGS['core-identity'], 'name'];
  const { memories: candidates = [] } = await memoryBackend.getMemories({
    status: 'active', sourceAgentId: mindId, tags,
    sortBy: 'importance', sortOrder: 'desc', limit: 12, includeCount: false,
  });
  if (candidates.length === 0) return null;
  const legacyMemories = await memoryBackend.peekMemories(candidates.map((candidate) => candidate.id));
  return resolvePersistentMindChosenName(legacyMemories.filter((candidate) => (
    candidate?.sourceAgentId === mindId && candidate.status === 'active'
    && !isPersistentMindContinuationNote(candidate)
    && candidate.tags?.some((tag) => tags.includes(tag))
  )).sort(comparePersistentMindMemories));
}

/** Bulk cleanup never archives protected memories, regardless of its caller. */
export function archivePersistentMindMemories(mindId = PERSISTENT_MIND_ID) {
  return queueMemoryWrite(async () => {
    let archived = 0;
    let preserved = 0;
    let offset = 0;
    while (true) {
      const result = await memoryBackend.getMemories({
        status: 'active', sourceAgentId: mindId,
        sortBy: 'createdAt', sortOrder: 'asc', limit: 100, offset,
      });
      const candidates = result.memories || [];
      if (candidates.length === 0) break;
      let batchArchived = 0;
      for (const candidate of candidates) {
        // getMemories already returns tags, status and sourceAgentId. Protection
        // is tag-only, so a second full-row peek would only repeat that metadata.
        if (candidate?.status !== 'active' || candidate.sourceAgentId !== mindId) continue;
        if (hasPrivateMindMemoryTag(candidate)) {
          preserved += 1;
          continue;
        }
        await memoryBackend.archiveMemory(candidate.id, { authority: MIND_MEMORY_AUTHORITY });
        archived += 1;
        batchArchived += 1;
      }
      // Archived rows leave the active result set; protected rows remain. Move
      // past those retained rows even when an entire page is protected.
      offset += candidates.length - batchArchived;
    }
    return { archived, preserved };
  });
}

export function recordPersistentMindRollup(input) {
  const rollup = buildPersistentMindRollup(input);
  return queueRollupWrite(async () => {
    const store = await loadRollupStore();
    const ordered = [...store.rollups.filter((item) => item.id !== rollup.id), rollup]
      .sort((a, b) => a.source.fromSequence - b.source.fromSequence || a.source.toSequence - b.source.toSequence);
    const latestReadyByMind = new Map();
    for (const item of ordered.filter((candidate) => candidate.status === 'ready')) {
      const previous = latestReadyByMind.get(item.mindId);
      if (!previous || item.source.toSequence > previous.source.toSequence) {
        latestReadyByMind.set(item.mindId, item);
      }
    }
    const latestReadyIds = new Set([...latestReadyByMind.values()].map((item) => item.id));
    const tail = ordered
      .filter((item) => !latestReadyIds.has(item.id))
      .slice(-Math.max(0, PERSISTENT_MIND_TRAJECTORY_LIMITS.maxStoredRollups - latestReadyIds.size));
    const keptIds = new Set([...latestReadyIds, ...tail.map((item) => item.id)]);
    const rollups = ordered.filter((item) => keptIds.has(item.id));
    await atomicWrite(ROLLUP_PATH, { schemaVersion: ROLLUP_STORE_SCHEMA_VERSION, rollups });
    return rollup;
  });
}

const latestReadyRollup = (rollups, promptVersion) => rollups
  .filter((rollup) => rollup.status === 'ready' && rollup.provenance.promptVersion === promptVersion)
  .sort((a, b) => a.source.toSequence - b.source.toSequence)
  .at(-1) || null;

// `attempted: false` means the summarizer never reached a provider — the
// per-call boundary refused it (budget, authorization, lifecycle). Sealing a
// FAILED rollup for that range would be a lie AND permanent: the range id is
// deterministic, so `alreadyAttempted` would stop every later turn from
// retrying, and a transient refusal would silently cost the mind that stretch
// of its life forever.
const summaryOutcome = (summarize, input) => Promise.resolve()
  .then(() => summarize(input))
  .then(
    (summary) => typeof summary === 'string' && summary.trim()
      ? { ok: true, attempted: true, summary }
      : { ok: false, attempted: true, error: 'Persistent mind summarizer returned no summary text' },
    (error) => {
      if (isRuntimeBudgetError(error)) throw error;
      return {
        ok: false,
        attempted: !isPersistentMindCallDenial(error),
        error: String(error?.message || error || 'Persistent mind summary failed').slice(0, 500),
      };
    }
  );

/**
 * Assemble context and, when a summarizer is available, incrementally seal the
 * older range that just fell outside the recent verbatim window.
 */
export async function preparePersistentMindContext({
  mindId = PERSISTENT_MIND_ID,
  identity = '',
  instructions = '',
  memories = [],
  memoryRecall = null,
  reflection = null,
  maxChars,
  recentEventLimit = PERSISTENT_MIND_TRAJECTORY_LIMITS.recentContextEvents,
  minRollupBatchEvents = PERSISTENT_MIND_TRAJECTORY_LIMITS.minRollupBatchEvents,
  promptVersion = PERSISTENT_MIND_ROLLUP_PROMPT_VERSION,
  providerId = null,
  model = null,
  summarize = null,
  extractJournal = null,
  // A bounded local window's prompt room; journal extraction is chunked to fit.
  journalMaxPromptChars = null,
  forceSummary = false,
  requireCompleteInput = false,
} = {}) {
  const [history, initialRollups, initialJournal] = await Promise.all([
    readPersistentMindHistory(mindId),
    readPersistentMindRollups(mindId),
    readPersistentMindJournal(mindId),
  ]);
  let rollups = initialRollups;
  let journal = initialJournal;
  const projectedEvents = selectPersistentMindContextEvents(history, mindId);
  const recent = projectedEvents.slice(-Math.max(1, recentEventLimit));
  const older = recent.length ? history.filter(event => event.sequence < recent[0].sequence) : [];
  let coverageGap = null;
  let preflight;
  const chosenName = resolvePersistentMindChosenName(memories);
  const assemble = (continuationNote, windowSize = recentEventLimit) => assemblePersistentMindContext({
    mindId,
    identity: [chosenName
      ? `Current chosen display name: ${JSON.stringify(chosenName)}. This supersedes older name memories; mindId and trajectory remain unchanged.`
      : 'No chosen display name yet.', identity].filter(Boolean).join('\n'),
    instructions,
    memories,
    continuationNote,
    memoryRecall,
    reflection,
    events: history,
    rollups,
    journalDigest: persistentMindJournalDigest(journal, mindId),
    maxChars,
    recentEventLimit: windowSize,
    promptVersion,
    coverageGap,
  });

  if (older.length > 0) {
    const previous = latestReadyRollup(rollups, promptVersion);
    const coveredThrough = previous?.source.toSequence ?? -1;
    const rangeEvents = older.filter((event) => event.sequence > coveredThrough);
    if (rangeEvents.length > 0) {
      const expectedPredecessor = previous?.source.toSequence ?? null;
      const brokenLinkIndex = rangeEvents.findIndex((event, index) => {
        const expected = index === 0 ? expectedPredecessor : rangeEvents[index - 1].sequence;
        return event.data?.previousSequence !== expected;
      });
      if (brokenLinkIndex >= 0) {
        const brokenEvent = rangeEvents[brokenLinkIndex];
        const expected = brokenLinkIndex === 0
          ? expectedPredecessor
          : rangeEvents[brokenLinkIndex - 1].sequence;
        const actualPredecessor = brokenEvent.data?.previousSequence;
        coverageGap = {
          expectedAfterSequence: expected,
          retainedFromSequence: brokenEvent.sequence,
          recordedPredecessorSequence: Number.isSafeInteger(actualPredecessor) ? actualPredecessor : null,
        };
      }
      const source = {
        fromSequence: previous?.source.fromSequence ?? rangeEvents[0].sequence,
        toSequence: rangeEvents.at(-1).sequence,
        fromEventId: previous?.source.fromEventId ?? rangeEvents[0].eventId,
        toEventId: rangeEvents.at(-1).eventId,
      };
      const rollupId = `${mindId}:${source.fromSequence}-${source.toSequence}:v${promptVersion}`;
      const alreadyAttempted = rollups.some((rollup) => rollup.id === rollupId);
      const canCompact = !coverageGap && (forceSummary || !alreadyAttempted);
      // Validate coverage against the complete ledger, then project prompt evidence.
      // Filtering never edits retained history or its provenance chain.
      const contextEvents = projectedEvents
        .filter(event => event.sequence > coveredThrough && event.sequence <= source.toSequence);
      // Rotation can discard an archive at once. Count raw events since the
      // seal (including diagnostics), so a full, already sealed ledger is cheap.
      const unsealedCount = rangeEvents.length + history.length - older.length;
      if (!coverageGap && !forceSummary && contextEvents.length < minRollupBatchEvents
          && unsealedCount < MAX_ACTIVE_MIND_EVENTS * 0.9) {
        // Use the real allocator: journal, notes and memories all compete for
        // space. Never defer by silently clipping the unsealed tail.
        const windowSize = recent.length + contextEvents.length;
        const buffered = assemble(await readPersistentMindContinuationNote(mindId, history), windowSize);
        if (!contextEvents.length || buffered.recentEventCount === windowSize) return buffered;
      }
      // Check the mandatory input before either optional provider call.
      if (requireCompleteInput && canCompact
          && (typeof summarize === 'function' || typeof extractJournal === 'function')) {
        preflight = assemble(await readPersistentMindContinuationNote(mindId, history));
        if (preflight.inputOverflows.length) return preflight;
      }
      // The journal is extracted BEFORE the range is sealed, so the summary
      // compacts from typed events — what is still decided, owed, open and
      // risky — instead of re-compressing the transcript. A failed extraction
      // never blocks the seal: the rollup is still strictly better than losing
      // the range. The journal keeps its own cursor, so a later wake
      // re-extracts from where the last extraction stopped, not from the seal.
      if (canCompact && typeof extractJournal === 'function') {
        const cursor = await readPersistentMindJournalCursor(mindId);
        // Match both fields so a replaced trajectory cannot inherit a stale
        // cursor. Untracked (an older install) or stale starts at the seal.
        const anchored = cursor && cursor.sequence <= source.toSequence
          && history.some(event => event.sequence === cursor.sequence && event.eventId === cursor.eventId);
        const extractedThrough = anchored ? cursor.sequence - (cursor.before ? 1 : 0) : coveredThrough;
        const pending = older.filter((event) => event.sequence > extractedThrough && event.sequence <= source.toSequence);
        const extraction = pending.length === 0 ? null : await extractPersistentMindJournal({
          mindId,
          events: projectedEvents.filter(event => event.sequence > extractedThrough && event.sequence <= source.toSequence),
          trackProgress: true,
          range: { fromSequence: pending[0].sequence, toSequence: source.toSequence },
          extract: extractJournal,
          providerId,
          model,
          isCallDenial: isPersistentMindCallDenial,
          maxPromptChars: journalMaxPromptChars,
        });
        if (extraction?.attempted) journal = await readPersistentMindJournal(mindId);
        if (extraction?.rejected.length) console.log(`⚠️ Persistent mind journal rejected ${extraction.rejected.length} operation(s): ${extraction.rejected.map((r) => `#${r.index} ${r.op} ${r.reason}`).join(', ')}`);
        if (extraction?.oversized.length) console.log(`⚠️ Persistent mind journal skipped ${extraction.oversized.length} event(s) larger than the local prompt budget: ${extraction.oversized.map((sequence) => `#${sequence}`).join(', ')}`);
        if (extraction?.refused) console.log(`⏸️ Persistent mind journal extraction deferred: ${extraction.refused}`);
        if (extraction?.error) console.error(`❌ Persistent mind journal extraction failed; range kept for retry: ${extraction.error}`);
      }
      if (canCompact && typeof summarize === 'function') {
        const outcome = await summaryOutcome(summarize, {
          mindId,
          source,
          events: contextEvents,
          journal,
          previousSummary: previous?.summary ?? null,
          previousProvenance: previous?.provenance ?? null,
          promptVersion,
        });
        // A refused call never reached a provider, so the range stays
        // unattempted and a later turn can still seal it.
        if (outcome.attempted) {
          const rollup = await recordPersistentMindRollup({
            id: rollupId,
            mindId,
            status: outcome.ok ? 'ready' : 'failed',
            summary: outcome.ok ? outcome.summary : null,
            error: outcome.ok ? null : outcome.error,
            source,
            providerId,
            model,
            promptVersion,
          });
          await appendMindEvent({
            kind: 'mind.summary',
            mindId,
            // Keyed on the rollup's own createdAt (unique per attempt), not just
            // rollup.id: a forceSummary retry reuses the same rollup id, and the
            // shared ledger dedupes mind events by eventId regardless of age — an
            // id derived from rollup.id alone would make a successful retry's
            // event silently drop, leaving the replayed trajectory stuck showing
            // the earlier failed attempt forever.
            eventId: `mind-summary-${sha256Text(`${rollup.id}:${rollup.provenance.createdAt}`).slice(0, 32)}`,
            data: {
              rollupId: rollup.id,
              status: rollup.status,
              fromSequence: source.fromSequence,
              toSequence: source.toSequence,
              providerId,
              model,
              promptVersion,
              summaryText: rollup.summary,
              error: rollup.error,
            },
          });
          rollups = await readPersistentMindRollups(mindId);
        }
      }
    }
  }

  const context = assemble(await readPersistentMindContinuationNote(mindId, history));
  // A changed rollup status line can use slightly more space. Keep the
  // preflight context if maintenance would otherwise displace mandatory input.
  return preflight && context.inputOverflows.length ? preflight : context;
}

/** One protected record is the current name; older identity prose remains history. */
export function choosePersistentMindName(input, mindId = PERSISTENT_MIND_ID) {
  const { name } = persistentMindChooseNameSchema.parse(input);
  return queueMemoryWrite(async () => {
    const memories = await readPersistentMindMemories(mindId);
    const previousName = resolvePersistentMindChosenName(memories);
    const existing = memories.find((memory) => memory.tags?.includes(PERSISTENT_MIND_CHOSEN_NAME_TAG));
    const fields = {
      content: name,
      summary: `Current chosen display name: ${name}`,
      tags: persistentMindChosenNameTags(),
      importance: 1,
    };
    const memory = existing
      ? await memoryBackend.updateMemory(existing.id, fields, MIND_MEMORY_AUTHORITY)
      : await memoryBackend.createMemory({ ...fields, type: 'fact', category: 'preferences', sourceAgentId: mindId, status: 'active' });
    if (!memory) throw new Error('Chosen name could not be saved');
    return { ok: true, success: true, name, previousName, mindId, memoryId: memory.id };
  });
}

export function createPersistentMindMemory({ mindId = PERSISTENT_MIND_ID, protection = 'standard', ...input } = {}) {
  return queueMemoryWrite(async () => projectPersistentMindMemory(await memoryBackend.createMemory({
    ...input,
    tags: persistentMindMemoryTags(input.tags, protection),
    sourceAgentId: mindId,
    status: 'active',
  })));
}

async function findExistingAutomaticMemory({ memoryApi, mindId, turnId, content, matches = () => true }) {
  const result = await memoryApi.getMemories({
    status: 'active',
    sourceAgentId: mindId,
    sourceTaskId: turnId,
    limit: 1000,
    includeCount: false,
  });
  const ids = (result.memories || []).map((candidate) => candidate.id);
  if (ids.length === 0) return null;
  const hydrated = await memoryApi.peekMemories(ids);
  return hydrated.find((memory) => memory?.content === content && matches(memory)) ?? null;
}

async function performAutomaticMemoryCreation({
  candidateId,
  mindId = PERSISTENT_MIND_ID,
  turnId = null,
  content,
  summary,
  type = 'observation',
  category = 'other',
  tags = [],
  protection = 'standard',
  memoryApi = memoryBackend,
} = {}) {
  if (typeof candidateId !== 'string' || !candidateId.trim()) {
    throw new Error('Persistent mind memory candidate id is required');
  }
  if (typeof content !== 'string' || !content.trim()) {
    throw new Error('Persistent mind memory content is required');
  }
  const id = candidateId.trim();
  const normalizedContent = content.trim().slice(0, 10_240);
  const history = await readPersistentMindHistory(mindId);
  const previous = history.find((event) => (
    event.kind === 'mind.memory.created' && event.data?.candidateId === id
  ));
  if (previous?.data?.memoryId) {
    return { success: true, duplicate: true, memory: { id: previous.data.memoryId } };
  }

  const existing = await findExistingAutomaticMemory({ memoryApi, mindId, turnId, content: normalizedContent });
  const memory = existing || await memoryApi.createMemory({
    type,
    content: normalizedContent,
    summary: typeof summary === 'string' ? summary.trim().slice(0, 500) : undefined,
    category,
    tags: persistentMindMemoryTags(tags, protection),
    sourceTaskId: turnId,
    sourceAgentId: mindId,
    status: 'active',
  });
  return { success: true, duplicate: Boolean(existing), memory };
}

/** Persist a structured memory emitted by the mind without a human approval step. */
export function createPersistentMindMemoryFromCandidate(input = {}) {
  const key = `${input.mindId || PERSISTENT_MIND_ID}:${input.candidateId || ''}`;
  if (memoryCreationRuns.has(key)) return memoryCreationRuns.get(key);
  const run = queueMemoryWrite(() => performAutomaticMemoryCreation(input)).finally(() => memoryCreationRuns.delete(key));
  memoryCreationRuns.set(key, run);
  return run;
}

export function protectPersistentMindMemory(input, mindId = PERSISTENT_MIND_ID) {
  const { memoryId, protection } = persistentMindProtectMemorySchema.parse(input);
  return queueMemoryWrite(async () => {
    const existing = await memoryBackend.peekMemory(memoryId);
    if (!existing || existing.sourceAgentId !== mindId || existing.status !== 'active') {
      return { ok: false, success: false, error: 'Active mind-owned memory not found' };
    }
    if (isPersistentMindContinuationNote(existing)) {
      return { ok: false, success: false, error: 'The continuation note already has its fixed protection' };
    }
    if (isPersistentMindChosenNameRecord(existing)) {
      return { ok: false, success: false, error: 'The chosen name already has its fixed protection' };
    }
    const level = persistentMindMemoryProtection(existing) === 'core-identity' ? 'core-identity' : protection;
    await memoryBackend.updateMemory(memoryId, { tags: persistentMindMemoryTags(existing.tags, level) }, MIND_MEMORY_AUTHORITY);
    return { ok: true, success: true, memoryId, protection: level };
  });
}

/** Add an attributable comment/idea to the trajectory. */
export function appendPersistentMindAnnotation({
  id,
  mindId = PERSISTENT_MIND_ID,
  turnId = null,
  targetEventId = null,
  text,
  outputFeedback = null,
  at,
} = {}) {
  if (typeof id !== 'string' || !id.trim() || typeof text !== 'string' || !text.trim()) {
    return Promise.resolve({ appended: false, error: 'Annotation id and text are required' });
  }
  return appendMindEvent({
    kind: 'mind.annotation.accepted',
    mindId,
    turnId,
    at,
    eventId: `mind-annotation:${id.trim()}`,
    data: {
      annotationId: id.trim(),
      targetEventId: typeof targetEventId === 'string' ? targetEventId : null,
      displayText: text.trim(),
      textChars: text.trim().length,
      ...(outputFeedback && { outputFeedback }),
    },
  });
}

/**
 * Promote one user-approved fact into the existing Brain backend. Absence of an
 * explicit `approved: true` is a refusal, not a pending or empty memory.
 */
async function performPersistentMindPromotion({
  id,
  approved,
  mindId = PERSISTENT_MIND_ID,
  turnId = null,
  sourceEventId = null,
  content,
  summary,
  type = 'fact',
  category = 'other',
  tags = [],
  memoryApi = memoryBackend,
} = {}) {
  if (approved !== true) return { success: false, error: 'Explicit user approval is required' };
  if (typeof id !== 'string' || !id.trim()) return { success: false, error: 'Promotion id is required' };
  if (typeof content !== 'string' || !content.trim()) return { success: false, error: 'Memory content is required' };
  const promotionId = id.trim();
  const previous = (await readPersistentMindHistory(mindId)).find(
    (event) => event.kind === 'mind.memory.promoted' && event.data?.promotionId === promotionId
  );
  if (previous) {
    return { success: true, duplicate: true, auditRecorded: true, memory: { id: previous.data.memoryId } };
  }
  const normalizedContent = content.trim().slice(0, 10_240);
  const normalizedSummary = typeof summary === 'string' && summary.trim() ? summary.trim().slice(0, 500) : undefined;
  const normalizedTags = persistentMindMemoryTags(tags, 'standard');
  const expectedTags = [...normalizedTags].sort();
  const existing = await findExistingAutomaticMemory({
    memoryApi,
    mindId,
    turnId,
    content: normalizedContent,
    matches: (memory) => !isPersistentMindContinuationNote(memory)
      && !isPersistentMindChosenNameRecord(memory)
      && memory.type === type
      && memory.category === category
      && (normalizedSummary === undefined || memory.summary === normalizedSummary)
      && Array.isArray(memory.tags)
      && memory.tags.length === expectedTags.length
      && [...memory.tags].sort().every((tag, index) => tag === expectedTags[index]),
  });
  const memory = existing || await memoryApi.createMemory({
    type,
    content: normalizedContent,
    summary: normalizedSummary,
    category,
    tags: normalizedTags,
    sourceTaskId: turnId,
    sourceAgentId: mindId,
    status: 'active',
  });
  const event = await appendMindEvent({
    kind: 'mind.memory.promoted',
    mindId,
    turnId,
    eventId: `mind-memory-promotion:${sha256Text(`${mindId}:${promotionId}`).slice(0, 32)}`,
    data: {
      promotionId,
      memoryId: memory.id,
      sourceEventId,
      type,
      category,
      approved: true,
    },
  });
  return { success: true, duplicate: Boolean(existing), auditRecorded: Boolean(event?.appended || event?.duplicate), memory };
}

export function promotePersistentMindMemory(input = {}) {
  return queueMemoryWrite(() => performPersistentMindPromotion(input));
}

/** Review only the resident mind's own records; caller context is runtime-owned. */
export function reviewPersistentMindMemory(input, context) {
  const parsed = validatePersistentMindReview(input);
  if (![context?.turnId, context?.providerId, context?.model].every(value => typeof value === 'string' && value.length > 0)) {
    throw new Error('Memory review requires verified turn and provider context');
  }
  return queueMemoryWrite(() => memoryBackend.reviewMindMemory(parsed, {
    mindId: PERSISTENT_MIND_ID, turnId: context.turnId,
    providerId: context.providerId, model: context.model,
  }));
}

/** Inspect-only reflection projection. An unavailable store is never an empty one. */
export async function readPersistentMindReflection({ enabled = false, mindId = PERSISTENT_MIND_ID } = {}) {
  if (!enabled) return { state: 'disabled', source: null, inspected: null };
  return Promise.all([
    memoryBackend.selectMindMemoryForReview(mindId),
    (async () => {
      const latestId = (await readPersistentMindHistory(mindId))
        .findLast(event => event.data?.memoryReview?.memoryId)?.data.memoryReview.memoryId;
      return latestId ? memoryBackend.peekMemory(latestId) : null;
    })(),
  ]).then(([source, inspected]) => ({
    state: source ? 'pending' : 'empty',
    source: projectPersistentMindMemory(source),
    inspected: inspected?.sourceAgentId === mindId ? projectPersistentMindMemory(inspected) : null,
  })).catch(() => ({ state: 'unavailable', source: null, inspected: null }));
}

/** Recheck just before transport; changed/settled/protected sources are no invitation. */
export async function revalidatePersistentMindReflection(reflection, enabled) {
  if (!enabled) return 'disabled';
  const previous = reflection?.source;
  if (!previous) return reflection?.state || 'empty';
  return memoryBackend.peekMemory(previous.id).then(source => (
    source?.sourceAgentId === PERSISTENT_MIND_ID && source.status === 'active'
      && (source.version ?? 1) === (previous.version ?? 1) && persistentMindMemoryProtection(source) === 'standard'
      && !(source.lastReview?.expectedVersion === (source.version ?? 1) && source.lastReview?.latestVerdict)
      ? 'pending' : 'changed'
  )).catch(() => 'unavailable');
}
