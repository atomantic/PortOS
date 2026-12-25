/**
 * CoS run event ledger — machine-local, append-only, bounded.
 *
 * Storage: `ephemeral-file` — machine-local, never federated. The durable record of
 * a run is still `data/runs/{id}/metadata.json`; this file is the ordered trace
 * of how that record got where it is. It is **intentionally machine-local and
 * never federated** — every line describes a process on this box, so a peer's
 * copy would describe nothing that exists there. No sync cursor, no tombstone,
 * no `PORTOS_SCHEMA_VERSIONS` entry. Payloads are redacted before append, and
 * both pairs are backed up with the rest of `data/cos/`.
 *
 * On disk:
 *   data/cos/run-events.jsonl    — active generation
 *   data/cos/run-events.1.jsonl  — the one retained archive generation
 *   data/cos/mind-events.jsonl   — persistent-mind active generation
 *   data/cos/mind-events.1.jsonl — persistent-mind archive generation
 *
 * Retention is TWO bounds, and both are load-bearing.
 *
 * The primary bound is a count, not a byte size, because the useful question is
 * "how many transitions back can I look", and a count survives a payload-shape
 * change that a byte cap would not. Once the active file reaches
 * MAX_ACTIVE_EVENTS it becomes the archive and the previous archive is dropped,
 * so the ledger holds between MAX_ACTIVE_EVENTS and 2×MAX_ACTIVE_EVENTS events.
 *
 * Ordinary diagnostics additionally carry an AGE bound (MAX_EVENT_AGE_DAYS).
 * Persistent-mind events live in their own larger count-bounded pool: mind
 * chatter can neither evict ordinary diagnostics nor age out while stopped.
 *
 * Two invariants the callers depend on:
 *
 * - **Appends never reject.** These are called from agent lifecycle paths,
 *   several of them inside child-process exit handlers where a throw takes the
 *   Node process with it. Telemetry must never be able to fail a run, so the
 *   promise chain absorbs and logs instead of propagating.
 * - **Appends are serialized.** Every append goes through one module-level
 *   promise queue, so the file order matches the call order and the seen-id set
 *   can't be read between another append's check and its write.
 */

import { createFileWriteQueue } from '../../lib/fileWriteQueue.js';
import { join } from 'node:path';
import { rename, stat, unlink } from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import {
  PATHS,
  atomicWrite,
  appendJSONLine,
  readJSONFileStrict,
  readJSONLFile,
  writeJSONLines,
  pathExists
} from '../../lib/fileUtils.js';
import {
  buildRunEvent,
  isStoredRunEvent,
  projectRunStates,
  RUN_EVENT_KINDS,
  RUN_EVENT_READ_LIMITS
} from '../../lib/agent/agentRunEvents.js';
import {
  PERSISTENT_MIND_ID,
  PERSISTENT_MIND_TRAJECTORY_LIMITS,
  applyPersistentMindEvent,
  buildPersistentMindProjectionState,
  createPersistentMindProjectionState,
  isPersistentMindEventKind,
  parsePersistentMindCursor,
  persistentMindEventCursor,
  snapshotPersistentMindProjection,
} from '../../lib/persistent/persistentMindTrajectory.js';

const ACTIVE_PATH = join(PATHS.cos, 'run-events.jsonl');
const ARCHIVE_PATH = join(PATHS.cos, 'run-events.1.jsonl');
const MIND_ACTIVE_PATH = join(PATHS.cos, 'mind-events.jsonl');
const MIND_ARCHIVE_PATH = join(PATHS.cos, 'mind-events.1.jsonl');
const MIND_SEQUENCE_PATH = join(PATHS.cos, 'persistent-mind-sequences.json');
const MIND_SEQUENCE_SCHEMA_VERSION = 1;
// Every read here feeds a rewrite, an unlink or the cached dedup/count state, so
// a transient non-ENOENT failure must reject rather than read as an empty file.
const STRICT_READ = { strict: true };

// Live delivery is only a hint that a cursor-aware client should backfill from
// the durable ledger. The event itself is already redacted at construction.
export const runEventLogEvents = new EventEmitter();

/**
 * Events per generation. 5000 covers weeks of a busy install's lifecycle
 * boundaries at a few hundred bytes per line — a couple of MB per generation.
 */
export const MAX_ACTIVE_EVENTS = 5000;
export const MAX_ACTIVE_MIND_EVENTS = 10_000;

/**
 * Age bound, on TOP of the count bound.
 *
 * The two answer different failure modes and neither subsumes the other. The
 * count alone lets a quiet install keep a trace of a run from last spring —
 * stale diagnostics that describe a workspace, a provider, and a code path that
 * no longer exist. A busy install has the opposite problem the count already
 * solves. So: keep at most 2×MAX_ACTIVE_EVENTS events, AND nothing older than
 * this, whichever bites first.
 *
 * 30 days is well past the window in which an ordinary run failure is still
 * worth a post-mortem. Persistent-mind events instead use the count bound so
 * their recent unsummarized window survives a long user-initiated stop.
 */
export const MAX_EVENT_AGE_DAYS = 30;
const MAX_EVENT_AGE_MS = MAX_EVENT_AGE_DAYS * 24 * 60 * 60 * 1000;

/**
 * How often the on-disk prune actually runs. Expiry is enforced on every READ
 * by filtering (so a reader never sees an expired event even between prunes);
 * this interval only bounds how often the files are rewritten to reclaim the
 * space, because rewriting a generation on every append would turn an O(1)
 * append into an O(n) one.
 */
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;

// Default page size for the read API, and the ceiling a caller can request.
// Defined in the pure module so the route's Zod schema can share them without a
// lib → services import (see RUN_EVENT_READ_LIMITS).
export const DEFAULT_READ_LIMIT = RUN_EVENT_READ_LIMITS.default;
export const MAX_READ_LIMIT = RUN_EVENT_READ_LIMITS.max;

// Lazily hydrated on first append/read: Maps of eventId → retention metadata.
// `null` (not an empty Map) is the "never loaded" sentinel, so a genuinely
// empty ledger caches as empty instead of re-reading both files on every single
// append. The timestamp is carried so the duplicate check can apply the SAME age
// cutoff the read path applies — otherwise, in the window between prunes, a
// redelivery could be rejected as a duplicate of an event no reader can see.
let activeIds = null;
let archiveIds = null;
let activeEvents = null;
let archiveEvents = null;
let activeCount = 0;
let hasUnretainedRunLines = false;
let activeSignature = null;
let archiveSignature = null;
let mindActiveIds = null;
let mindArchiveIds = null;
let mindActiveEvents = null;
let mindArchiveEvents = null;
let mindActiveCount = 0;
let mindActiveSignature = null;
let mindArchiveSignature = null;
let mindSequenceSignature = null;
let mindCacheById = null;
// Highest sequence observed per mind. The timestamp-based floor keeps a new
// event above a fully-retained-away generation after restart; the retained max
// keeps strict monotonic order when the wall clock moves backwards.
let mindSequenceHighWater = null;
let mindSequenceCheckpointError = null;
// `null` = never pruned in this process, so the first append/read always
// prunes; a timestamp means "pruned then, skip until the interval elapses".
let lastPrunedAt = null;

// Serializes appends; also the handle callers await.
let queueLedger = createFileWriteQueue();
// A read can be the first caller after a restart, while an append arrives in
// the same event-loop turn. Keep all first-load callers on one snapshot so a
// slower read cannot overwrite the append path's in-memory sequence/index
// state with an older view of disk.
let hydrationPromise = null;

/** eventId → retention metadata, for the duplicate check. */
function indexById(events, { persistentMind = false } = {}) {
  return new Map(events.filter((e) => e?.eventId).map((e) => [e.eventId, {
    at: e.at ?? null,
    persistentMind: persistentMind || isPersistentMindEventKind(e.kind),
  }]));
}

const hasMindShape = (event) => typeof event?.mindId === 'string' && Number.isSafeInteger(event.sequence);

const isMindShapedEvent = (event) => isStoredRunEvent(event) && hasMindShape(event);

const MAX_CONSISTENT_LOAD_ATTEMPTS = 3;

/** Deep-clone plain JSON event records at public boundaries so callers cannot mutate cached state. */
function cloneEvent(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    const copy = new Array(value.length);
    for (let i = 0; i < value.length; i += 1) copy[i] = cloneEvent(value[i]);
    return copy;
  }
  const copy = {};
  for (const key of Object.keys(value)) copy[key] = cloneEvent(value[key]);
  return copy;
}

/**
 * File metadata signature used to detect external writes (restores or tests)
 * without re-reading JSONL payloads on steady-state cache hits. Rethrows
 * non-ENOENT errors (such as EACCES) so transient failures stay strict.
 */
async function readFileSignature(filePath) {
  try {
    const info = await stat(filePath, { bigint: true });
    return `${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
}

async function readSequenceSignature() {
  try {
    const info = await stat(MIND_SEQUENCE_PATH, { bigint: true });
    return `${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    // Keep sequence-checkpoint read failures non-fatal to hydration so ordinary
    // run reads/appends continue while mind appends still fail closed.
    return `error:${err?.code || 'unknown'}`;
  }
}

function readFileSignatures(paths) {
  return Promise.all(paths.map((filePath) => readFileSignature(filePath)));
}

function signaturesMatch(left, right) {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

async function loadGenerationsConsistently(paths, initialBeforeSigs = null) {
  let beforeSigs = initialBeforeSigs ?? await readFileSignatures(paths);
  for (let attempt = 0; attempt < MAX_CONSISTENT_LOAD_ATTEMPTS; attempt += 1) {
    const loaded = await Promise.all(paths.map((filePath) => readJSONLFile(filePath, STRICT_READ)));
    const afterSigs = await readFileSignatures(paths);
    if (signaturesMatch(beforeSigs, afterSigs)) {
      return { loaded, signatures: afterSigs };
    }
    beforeSigs = afterSigs;
  }
  throw new Error('Ledger files changed concurrently during reload');
}

function parseMindSequenceStore(sequenceStore) {
  const invalid = !sequenceStore.ok || !sequenceStore.value
    || typeof sequenceStore.value !== 'object' || Array.isArray(sequenceStore.value)
    || sequenceStore.value.schemaVersion !== MIND_SEQUENCE_SCHEMA_VERSION
    || !sequenceStore.value.minds || typeof sequenceStore.value.minds !== 'object'
    || Array.isArray(sequenceStore.value.minds)
    || Object.entries(sequenceStore.value.minds).some(([mindId, sequence]) => (
      !mindId || mindId.length > 128 || !Number.isSafeInteger(sequence) || sequence < 0
    ));
  return invalid
    ? { error: 'Persistent mind sequence checkpoint is unreadable or invalid', highWater: new Map() }
    : { error: null, highWater: new Map(Object.entries(sequenceStore.value.minds)) };
}

function filterValidRunEvents(rawEvents) {
  const valid = [];
  for (const event of rawEvents) {
    if (isStoredRunEvent(event) && !hasMindShape(event)) valid.push(event);
  }
  return valid;
}

function filterValidMindEvents(rawEvents) {
  const valid = [];
  for (const event of rawEvents) {
    if (isStoredRunEvent(event) && hasMindShape(event)) valid.push(event);
  }
  return valid;
}

function buildMindCacheEntry(mindId, events) {
  const sorted = [...events].sort(
    (a, b) => a.sequence - b.sequence || String(a.eventId).localeCompare(String(b.eventId))
  );
  const indexByEventId = new Map();
  for (let i = 0; i < sorted.length; i += 1) {
    const id = sorted[i].eventId;
    if (!indexByEventId.has(id)) indexByEventId.set(id, i);
  }
  return {
    events: sorted,
    indexByEventId,
    projectionState: buildPersistentMindProjectionState(sorted, mindId),
  };
}

function rebuildMindCache() {
  const grouped = new Map();
  for (const event of mindArchiveEvents) {
    let list = grouped.get(event.mindId);
    if (!list) {
      list = [];
      grouped.set(event.mindId, list);
    }
    list.push(event);
  }
  for (const event of mindActiveEvents) {
    let list = grouped.get(event.mindId);
    if (!list) {
      list = [];
      grouped.set(event.mindId, list);
    }
    list.push(event);
  }
  const next = new Map();
  for (const [mindId, events] of grouped) {
    next.set(mindId, buildMindCacheEntry(mindId, events));
  }
  mindCacheById = next;
}

function applyLoadedRunGenerations(archive, active, nextArchiveSig, nextActiveSig) {
  const validArchive = filterValidRunEvents(archive);
  const validActive = filterValidRunEvents(active);
  archiveEvents = validArchive;
  activeEvents = validActive;
  archiveIds = indexById(archive);
  activeIds = indexById(active);
  activeCount = active.length;
  hasUnretainedRunLines = validArchive.length !== archive.length || validActive.length !== active.length;
  archiveSignature = nextArchiveSig;
  activeSignature = nextActiveSig;
}

function applyLoadedMindGenerations(mindArchive, mindActive, nextArchiveSig, nextActiveSig) {
  mindArchiveEvents = filterValidMindEvents(mindArchive);
  mindActiveEvents = filterValidMindEvents(mindActive);
  mindArchiveIds = indexById(mindArchive, { persistentMind: true });
  mindActiveIds = indexById(mindActive, { persistentMind: true });
  mindActiveCount = mindActive.length;
  mindArchiveSignature = nextArchiveSig;
  mindActiveSignature = nextActiveSig;
  if (mindSequenceHighWater) {
    for (const event of mindArchiveEvents) {
      mindSequenceHighWater.set(
        event.mindId,
        Math.max(mindSequenceHighWater.get(event.mindId) ?? -1, event.sequence)
      );
    }
    for (const event of mindActiveEvents) {
      mindSequenceHighWater.set(
        event.mindId,
        Math.max(mindSequenceHighWater.get(event.mindId) ?? -1, event.sequence)
      );
    }
  }
  rebuildMindCache();
}

function appendMindEventToCache(event) {
  mindActiveEvents.push(event);
  mindActiveIds.set(event.eventId, { at: event.at, persistentMind: true });
  mindActiveCount += 1;
  let entry = mindCacheById.get(event.mindId);
  if (!entry) {
    entry = {
      events: [],
      indexByEventId: new Map(),
      projectionState: createPersistentMindProjectionState(event.mindId),
    };
    mindCacheById.set(event.mindId, entry);
  }
  const last = entry.events.at(-1);
  if (!last || event.sequence > last.sequence) {
    entry.events.push(event);
    if (!entry.indexByEventId.has(event.eventId)) {
      entry.indexByEventId.set(event.eventId, entry.events.length - 1);
    }
    applyPersistentMindEvent(entry.projectionState, event);
  } else {
    const allForMind = [...mindArchiveEvents, ...mindActiveEvents].filter((item) => item.mindId === event.mindId);
    mindCacheById.set(event.mindId, buildMindCacheEntry(event.mindId, allForMind));
  }
}

function normalizeMindGenerations(events) {
  const seen = new Set();
  const previousByMind = new Map();
  const ordered = events
    .filter(isMindShapedEvent)
    .filter((event) => !seen.has(event.eventId) && seen.add(event.eventId))
    .sort((a, b) => a.sequence - b.sequence || String(a.eventId).localeCompare(String(b.eventId)))
    .map((event) => {
      const previousSequence = previousByMind.get(event.mindId) ?? null;
      previousByMind.set(event.mindId, event.sequence);
      return Object.hasOwn(event.data, 'previousSequence')
        ? event
        : { ...event, data: { ...event.data, previousSequence } };
    });
  const active = ordered.slice(-MAX_ACTIVE_MIND_EVENTS);
  const archive = ordered.slice(
    Math.max(0, ordered.length - (MAX_ACTIVE_MIND_EVENTS * 2)),
    Math.max(0, ordered.length - MAX_ACTIVE_MIND_EVENTS)
  );
  return { archive, active };
}

const relinkMindPredecessors = (events) => {
  const previousByMind = new Map();
  return [...events]
    .sort((a, b) => a.sequence - b.sequence || String(a.eventId).localeCompare(String(b.eventId)))
    .map((event) => {
      const previousSequence = previousByMind.get(event.mindId) ?? null;
      previousByMind.set(event.mindId, event.sequence);
      return { ...event, data: { ...event.data, previousSequence } };
    });
};

/**
 * Have we already stored this event, in a copy a reader can still see?
 *
 * An id whose only copy has aged past the cutoff does NOT count: the read path
 * filters that event out, so treating a redelivery as a duplicate would leave
 * the ledger with an event nothing can read and no way to re-observe it. Same
 * reasoning as rotation — a duplicate we can no longer see is no longer a
 * duplicate — applied continuously rather than only at the moment of a prune.
 */
function isStoredDuplicate(eventId, cutoff) {
  const metadata = activeIds.has(eventId) ? activeIds.get(eventId)
    : archiveIds.has(eventId) ? archiveIds.get(eventId)
      : mindActiveIds.has(eventId) ? mindActiveIds.get(eventId)
        : mindArchiveIds.has(eventId) ? mindArchiveIds.get(eventId)
      : undefined;
  return metadata !== undefined
    && (metadata.persistentMind || (typeof metadata.at === 'string' && metadata.at > cutoff));
}

async function hydrate() {
  if (activeIds) return;
  if (hydrationPromise) return hydrationPromise;
  const pending = (async () => {
    const generationPaths = [ACTIVE_PATH, ARCHIVE_PATH, MIND_ACTIVE_PATH, MIND_ARCHIVE_PATH];
    let [beforeSigs, beforeSeqSig] = await Promise.all([
      readFileSignatures(generationPaths),
      readSequenceSignature(),
    ]);
    let active;
    let archive;
    let mindActive;
    let mindArchive;
    let sequenceStore;
    let verifiedSigs = null;
    let verifiedSeqSig = null;

    for (let attempt = 0; attempt < MAX_CONSISTENT_LOAD_ATTEMPTS; attempt += 1) {
      [active, archive, mindActive, mindArchive, sequenceStore] = await Promise.all([
        readJSONLFile(ACTIVE_PATH, STRICT_READ),
        readJSONLFile(ARCHIVE_PATH, STRICT_READ),
        readJSONLFile(MIND_ACTIVE_PATH, STRICT_READ),
        readJSONLFile(MIND_ARCHIVE_PATH, STRICT_READ),
        readJSONFileStrict(MIND_SEQUENCE_PATH, { schemaVersion: MIND_SEQUENCE_SCHEMA_VERSION, minds: {} }),
      ]);
      const [afterSigs, afterSeqSig] = await Promise.all([
        readFileSignatures(generationPaths),
        readSequenceSignature(),
      ]);
      if (signaturesMatch(beforeSigs, afterSigs) && beforeSeqSig === afterSeqSig) {
        verifiedSigs = afterSigs;
        verifiedSeqSig = afterSeqSig;
        break;
      }
      beforeSigs = afterSigs;
      beforeSeqSig = afterSeqSig;
    }

    if (!verifiedSigs) {
      throw new Error('Ledger files changed concurrently during hydration');
    }

    const legacyArchive = archive.filter((event) => isPersistentMindEventKind(event?.kind));
    const legacyActive = active.filter((event) => isPersistentMindEventKind(event?.kind));
    if (legacyArchive.length > 0 || legacyActive.length > 0) {
      const recovered = normalizeMindGenerations([
        ...mindArchive,
        ...mindActive,
        ...legacyArchive,
        ...legacyActive,
      ]);
      // Destination-first makes recovery retry-safe if a later source rewrite
      // fails. This path handles upgrade -> rollback -> upgrade installs after
      // migration 301 is already marked applied.
      await writeJSONLines(MIND_ARCHIVE_PATH, recovered.archive);
      await writeJSONLines(MIND_ACTIVE_PATH, recovered.active);
      archive = archive.filter((event) => !isPersistentMindEventKind(event?.kind));
      active = active.filter((event) => !isPersistentMindEventKind(event?.kind));
      await writeJSONLines(ARCHIVE_PATH, archive);
      await writeJSONLines(ACTIVE_PATH, active);
      mindArchive = recovered.archive;
      mindActive = recovered.active;
      verifiedSigs = await readFileSignatures(generationPaths);
      console.log(`🧠 Re-homed ${legacyArchive.length + legacyActive.length} rollback-era persistent mind event(s)`);
    }

    const parsedSequenceStore = parseMindSequenceStore(sequenceStore);
    const [nextActiveSig, nextArchiveSig, nextMindActiveSig, nextMindArchiveSig] = verifiedSigs;
    mindSequenceCheckpointError = parsedSequenceStore.error;
    mindSequenceHighWater = parsedSequenceStore.highWater;
    mindSequenceSignature = verifiedSeqSig;
    applyLoadedRunGenerations(archive, active, nextArchiveSig, nextActiveSig);
    applyLoadedMindGenerations(mindArchive, mindActive, nextMindArchiveSig, nextMindActiveSig);
  })();
  hydrationPromise = pending;
  try {
    await pending;
  } finally {
    if (hydrationPromise === pending) hydrationPromise = null;
  }
}

async function ensureRunLedgerFresh() {
  if (activeIds === null) {
    await hydrate();
    return;
  }
  const initialSigs = await readFileSignatures([ARCHIVE_PATH, ACTIVE_PATH]);
  if (initialSigs[0] === archiveSignature && initialSigs[1] === activeSignature) return;
  const {
    loaded: [archive, active],
    signatures: [nextArchiveSig, nextActiveSig],
  } = await loadGenerationsConsistently([ARCHIVE_PATH, ACTIVE_PATH], initialSigs);
  applyLoadedRunGenerations(archive, active, nextArchiveSig, nextActiveSig);
}

async function ensureMindLedgerFresh() {
  if (activeIds === null) {
    await hydrate();
    return;
  }
  const mindPaths = [MIND_ARCHIVE_PATH, MIND_ACTIVE_PATH];
  let [beforeSigs, beforeSeqSig] = await Promise.all([
    readFileSignatures(mindPaths),
    readSequenceSignature(),
  ]);
  if (
    beforeSigs[0] === mindArchiveSignature
    && beforeSigs[1] === mindActiveSignature
    && beforeSeqSig === mindSequenceSignature
  ) {
    return;
  }
  for (let attempt = 0; attempt < MAX_CONSISTENT_LOAD_ATTEMPTS; attempt += 1) {
    const [mindArchive, mindActive, sequenceStore] = await Promise.all([
      readJSONLFile(MIND_ARCHIVE_PATH, STRICT_READ),
      readJSONLFile(MIND_ACTIVE_PATH, STRICT_READ),
      readJSONFileStrict(MIND_SEQUENCE_PATH, { schemaVersion: MIND_SEQUENCE_SCHEMA_VERSION, minds: {} }),
    ]);
    const [afterSigs, afterSeqSig] = await Promise.all([
      readFileSignatures(mindPaths),
      readSequenceSignature(),
    ]);
    if (signaturesMatch(beforeSigs, afterSigs) && beforeSeqSig === afterSeqSig) {
      const parsedSequenceStore = parseMindSequenceStore(sequenceStore);
      mindSequenceCheckpointError = parsedSequenceStore.error;
      mindSequenceHighWater = parsedSequenceStore.highWater;
      mindSequenceSignature = afterSeqSig;
      applyLoadedMindGenerations(mindArchive, mindActive, afterSigs[0], afterSigs[1]);
      return;
    }
    beforeSigs = afterSigs;
    beforeSeqSig = afterSeqSig;
  }
  throw new Error('Persistent mind ledger files changed concurrently during reload');
}

function nextMindSequence(mindId) {
  const previous = mindSequenceHighWater.get(mindId) ?? -1;
  return Math.max(previous + 1, Date.now() * 1000);
}

const saveMindSequenceHighWater = () => atomicWrite(MIND_SEQUENCE_PATH, {
  schemaVersion: MIND_SEQUENCE_SCHEMA_VERSION,
  minds: Object.fromEntries(mindSequenceHighWater),
});

/**
 * Rotate when the active generation is full: active becomes the archive, the
 * previous archive is dropped. The seen-id sets move with the files, so an
 * event whose only copy just aged out of the ledger is appendable again — which
 * is correct: a duplicate we can no longer see is no longer a duplicate.
 */
async function rotateIfFull(mindEvent) {
  const count = mindEvent ? mindActiveCount : activeCount;
  const limit = mindEvent ? MAX_ACTIVE_MIND_EVENTS : MAX_ACTIVE_EVENTS;
  if (count < limit) return;
  const activePath = mindEvent ? MIND_ACTIVE_PATH : ACTIVE_PATH;
  const archivePath = mindEvent ? MIND_ARCHIVE_PATH : ARCHIVE_PATH;
  // rename replaces an existing archive atomically on POSIX and Windows; a
  // pre-unlink would destroy the retained generation if the rename then failed.
  await rename(activePath, archivePath);
  if (mindEvent) {
    mindArchiveEvents = mindActiveEvents;
    mindActiveEvents = [];
    mindArchiveIds = mindActiveIds;
    mindActiveIds = new Map();
    mindActiveCount = 0;
    rebuildMindCache();
    mindArchiveSignature = await readFileSignature(MIND_ARCHIVE_PATH);
    mindActiveSignature = null;
  } else {
    archiveEvents = activeEvents;
    activeEvents = [];
    archiveIds = activeIds;
    activeIds = new Map();
    activeCount = 0;
    archiveSignature = await readFileSignature(ARCHIVE_PATH);
    activeSignature = null;
  }
  console.log(`🔁 Rotated ${mindEvent ? 'persistent mind' : 'CoS run'} event ledger at ${limit} events`);
}

/**
 * The instant before which an event has aged out. Exported-ish only through the
 * behaviour it drives; `now` is a parameter so tests can age a ledger without
 * faking the clock.
 */
function expiryCutoff(now = Date.now()) {
  return new Date(now - MAX_EVENT_AGE_MS).toISOString();
}

/**
 * Would a reader see this line — structurally sound and either a mind event or
 * still inside the ordinary-run age window?
 *
 * One predicate, used by the read path, the stats, and the prune, so all three
 * agree by construction. A structurally invalid or undatable line counts as
 * NOT retained: the read path drops it either way, so counting it would make
 * the stats disagree with the endpoint they describe, and leaving it on disk
 * would let unreadable bytes accumulate forever under a retention policy that
 * can never date them. The prune is the only thing that ever cleans them up.
 */
const isRetained = (event, cutoff) => isStoredRunEvent(event)
  && (isPersistentMindEventKind(event.kind) || event.at > cutoff);

/**
 * Rewrite both generations without their expired events, and drop the expired
 * ids from the seen-id sets so a fresh redelivery of a long-gone event is
 * appendable again (same reasoning as rotation: a duplicate we can no longer
 * see is no longer a duplicate).
 *
 * Only runs inside the append queue or behind `flushRunEvents`, so it never
 * races an append. Throttled by PRUNE_INTERVAL_MS because it is O(ledger);
 * `force` is for the read path's first call and for tests.
 */
async function pruneExpired({ now = Date.now(), force = false } = {}) {
  if (!force && lastPrunedAt !== null && now - lastPrunedAt < PRUNE_INTERVAL_MS) return;
  const cutoff = expiryCutoff(now);

  // Fast path: when cached generations have neither expired events nor corrupt
  // lines to sweep, avoid re-reading and re-validating both JSONL files.
  const needsPrune = hasUnretainedRunLines
    || archiveEvents.some((event) => event.at <= cutoff)
    || activeEvents.some((event) => event.at <= cutoff);
  if (!needsPrune) {
    lastPrunedAt = now;
    return;
  }

  const { loaded: [archive, active] } = await loadGenerationsConsistently([ARCHIVE_PATH, ACTIVE_PATH]);

  const keptArchive = archive.filter((e) => isRetained(e, cutoff));
  const keptActive = active.filter((e) => isRetained(e, cutoff));
  const dropped = (archive.length - keptArchive.length) + (active.length - keptActive.length);
  lastPrunedAt = now;
  if (dropped === 0) {
    hasUnretainedRunLines = false;
    return;
  }

  // An archive with nothing left is unlinked rather than rewritten empty, so a
  // long-idle install ends up with no archive file at all instead of a 0-byte one.
  if (keptArchive.length === 0) {
    if (await pathExists(ARCHIVE_PATH)) await unlink(ARCHIVE_PATH);
  } else if (keptArchive.length !== archive.length) {
    await writeJSONLines(ARCHIVE_PATH, keptArchive);
  }
  if (keptActive.length !== active.length) await writeJSONLines(ACTIVE_PATH, keptActive);

  const [nextArchiveSig, nextActiveSig] = await Promise.all([
    readFileSignature(ARCHIVE_PATH),
    readFileSignature(ACTIVE_PATH),
  ]);
  archiveEvents = keptArchive.filter((event) => !hasMindShape(event));
  activeEvents = keptActive.filter((event) => !hasMindShape(event));
  archiveIds = indexById(keptArchive);
  activeIds = indexById(keptActive);
  activeCount = keptActive.length;
  hasUnretainedRunLines = archiveEvents.length !== keptArchive.length || activeEvents.length !== keptActive.length;
  archiveSignature = nextArchiveSig;
  activeSignature = nextActiveSig;
  console.log(`🧹 Pruned ${dropped} CoS run events older than ${MAX_EVENT_AGE_DAYS} days`);
}

async function appendNow(input) {
  const mindEvent = isPersistentMindEventKind(input?.kind);
  if (activeIds === null) {
    await hydrate();
  } else if (mindEvent) {
    await ensureMindLedgerFresh();
  } else {
    await ensureRunLedgerFresh();
  }
  if (mindEvent && mindSequenceCheckpointError) throw new Error(mindSequenceCheckpointError);
  // A stable explicit id lets a retry short-circuit before consuming a new
  // sequence. Every supervisor boundary supplies one; derived ids remain
  // available for one-off callers and ordinary lifecycle events.
  if (mindEvent && input?.eventId && isStoredDuplicate(input.eventId, expiryCutoff())) {
    return { appended: false, duplicate: true, event: null };
  }
  const previousSequence = mindEvent ? (mindSequenceHighWater.get(input.mindId) ?? null) : null;
  const sequence = mindEvent ? nextMindSequence(input.mindId) : undefined;
  const event = buildRunEvent(mindEvent ? {
    ...input,
    sequence,
    data: { ...(input.data && typeof input.data === 'object' ? input.data : {}), previousSequence },
  } : input);
  // Age out BEFORE the duplicate check: an event whose only copy just expired
  // must be appendable again, exactly as after a rotation.
  await pruneExpired();
  if (isStoredDuplicate(event.eventId, expiryCutoff())) {
    return { appended: false, duplicate: true, event: cloneEvent(event) };
  }
  await rotateIfFull(mindEvent);
  const activePath = mindEvent ? MIND_ACTIVE_PATH : ACTIVE_PATH;
  await appendJSONLine(activePath, event);
  if (mindEvent) {
    mindSequenceHighWater.set(event.mindId, event.sequence);
    appendMindEventToCache(event);
    // Mind generations are bounded by rotation, while rollups can live
    // indefinitely. Persist the high-water separately so a clock rollback
    // after raw retention rotates cannot reuse an old sequence range.
    await saveMindSequenceHighWater();
    [mindActiveSignature, mindSequenceSignature] = await Promise.all([
      readFileSignature(MIND_ACTIVE_PATH),
      readSequenceSignature(),
    ]);
  } else {
    activeEvents.push(event);
    activeIds.set(event.eventId, { at: event.at, persistentMind: false });
    activeCount += 1;
    activeSignature = await readFileSignature(ACTIVE_PATH);
  }
  return { appended: true, duplicate: false, event: cloneEvent(event) };
}

/**
 * Append one lifecycle event.
 *
 * Never rejects and never throws: a bad envelope or an unwritable disk is
 * logged and swallowed, because no run may fail on account of its own
 * telemetry. Returns `{ appended, duplicate, event }` on success and
 * `{ appended: false, error }` when the append was dropped, so a caller that
 * wants to know can look — none currently needs to.
 *
 * @param {object} input - see `buildRunEvent` in `lib/agent/agentRunEvents.js`
 * @returns {Promise<{appended: boolean, duplicate?: boolean, event?: object, error?: string}>}
 */
export function appendRunEvent(input) {
  return queueLedger(() => appendNow(input).catch((err) => {
    console.error(`❌ Failed to append CoS run event (${input?.kind}): ${err.message}`);
    return { appended: false, error: err.message };
  }));
}

/** Append one persistent-mind trajectory event through the shared queue. */
export async function appendMindEvent(input) {
  const result = await appendRunEvent({ ...input, mindId: input?.mindId || PERSISTENT_MIND_ID });
  if (result.appended && result.event) runEventLogEvents.emit('mind:event', cloneEvent(result.event));
  return result;
}

/** Resolve once every queued append has landed. Used by tests; reads take their own queue turn via `withLedgerTurn`. */
export function flushRunEvents() {
  return queueLedger.idle();
}

/**
 * Run `fn` as one exclusive turn on the ledger queue, shared with appends,
 * rotation, clearing and pruning.
 *
 * Every read of a two-generation snapshot goes through here: rotation renames
 * active over archive between two file reads, so a reader outside the queue can
 * pair the old archive with the new active file and silently omit the
 * generation that just rotated. Awaiting an empty queue first would not help —
 * a writer can start before the reads finish.
 *
 * `fn` runs ON the queue, so it must never call another queued operation
 * (appendRunEvent, clearPersistentMindHistory, withLedgerTurn): that would wait
 * on a tail that is itself waiting for `fn`.
 */
function withLedgerTurn(fn) {
  return queueLedger(fn);
}

/**
 * Reclaim expired generations from inside a queued turn. Absorbs its own
 * errors: a read must never fail on account of housekeeping.
 */
async function pruneWithinTurn() {
  await pruneExpired().catch((err) => {
    console.error(`❌ Failed to prune CoS run event ledger: ${err.message}`);
  });
}

/**
 * Read the ledger, oldest generation first so the result is in append order —
 * which is what `projectRunStates` folds and what a replay needs.
 *
 * Filters are applied before the limit, and the limit keeps the NEWEST events
 * (the tail), because a diagnostic asking for 50 events wants the last 50, not
 * the first 50 of an aged-out generation.
 *
 * @param {object} [options]
 * @param {string} [options.runId] - exact run id
 * @param {string} [options.agentId] - exact agent id
 * @param {string} [options.taskId] - exact task id
 * @param {string} [options.kind] - one of AGENT_RUN_EVENT_KINDS
 * @param {string} [options.since] - ISO timestamp; events strictly after it
 * @param {number} [options.limit] - newest-N cap (default DEFAULT_READ_LIMIT)
 * @returns {Promise<object[]>} validated events in append order
 */
function readRetainedEvents() {
  return withLedgerTurn(async () => {
    await ensureRunLedgerFresh();
    await pruneWithinTurn();
    // The age bound is enforced on read as well as on disk, so it holds in the
    // window between prunes — a reader must never see an event the retention
    // policy says is gone. Cached arrays are already structurally validated
    // once at load/append time and exclude mind-shaped events.
    const cutoff = expiryCutoff();
    const retained = [];
    for (const event of archiveEvents) {
      if (event.at > cutoff) retained.push(event);
    }
    for (const event of activeEvents) {
      if (event.at > cutoff) retained.push(event);
    }
    return retained;
  });
}

export async function readRunEvents({ runId, agentId, taskId, kind, since, limit } = {}) {
  let events = await readRetainedEvents();

  if (runId) events = events.filter((e) => e.runId === runId);
  if (agentId) events = events.filter((e) => e.agentId === agentId);
  if (taskId) events = events.filter((e) => e.taskId === taskId);
  if (kind) events = events.filter((e) => e.kind === kind);
  if (since) events = events.filter((e) => e.at > since);

  const cap = Math.min(Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : DEFAULT_READ_LIMIT, MAX_READ_LIMIT);
  const bounded = events.length > cap ? events.slice(events.length - cap) : events;
  return bounded.map(cloneEvent);
}

/** All retained events for one mind, ordered by durable sequence. */
export function readPersistentMindHistory(mindId = PERSISTENT_MIND_ID) {
  return withLedgerTurn(async () => {
    await ensureMindLedgerFresh();
    const entry = mindCacheById.get(mindId);
    return entry ? entry.events.map(cloneEvent) : [];
  });
}

/** O(1) lookup for one retained persistent-mind event by eventId. */
export function readPersistentMindEventById(eventId, mindId = PERSISTENT_MIND_ID) {
  return withLedgerTurn(async () => {
    await ensureMindLedgerFresh();
    const entry = mindCacheById.get(mindId);
    if (!entry || typeof eventId !== 'string') return null;
    const index = entry.indexByEventId.get(eventId);
    return index !== undefined ? cloneEvent(entry.events[index]) : null;
  });
}

/**
 * Remove one mind's retained trajectory behind the same queue as appends.
 * A cleanup requested by the mind itself may preserve its current turn and
 * originating message so the final reply still has visible provenance.
 */
export function clearPersistentMindHistory({
  mindId = PERSISTENT_MIND_ID,
  preserveTurnId = null,
  preserveMessageId = null,
} = {}) {
  const operation = queueLedger(async () => {
    await ensureMindLedgerFresh();
    const { loaded: [archive, active] } = await loadGenerationsConsistently([MIND_ARCHIVE_PATH, MIND_ACTIVE_PATH]);
    const stored = [...archive, ...active].filter(isMindShapedEvent);
    const shouldPreserve = (event) => event.mindId !== mindId
      || (preserveTurnId && event.turnId === preserveTurnId)
      || (preserveMessageId && event.data?.messageId === preserveMessageId);
    const kept = relinkMindPredecessors(stored.filter(shouldPreserve));
    const removed = stored.filter((event) => event.mindId === mindId && !shouldPreserve(event));
    const generations = normalizeMindGenerations(kept);

    if (generations.archive.length === 0) {
      if (await pathExists(MIND_ARCHIVE_PATH)) await unlink(MIND_ARCHIVE_PATH);
    } else {
      await writeJSONLines(MIND_ARCHIVE_PATH, generations.archive);
    }
    await writeJSONLines(MIND_ACTIVE_PATH, generations.active);

    const [nextArchiveSig, nextActiveSig] = await Promise.all([
      readFileSignature(MIND_ARCHIVE_PATH),
      readFileSignature(MIND_ACTIVE_PATH),
    ]);
    mindArchiveEvents = generations.archive;
    mindActiveEvents = generations.active;
    mindArchiveIds = indexById(generations.archive, { persistentMind: true });
    mindActiveIds = indexById(generations.active, { persistentMind: true });
    mindActiveCount = generations.active.length;
    mindArchiveSignature = nextArchiveSig;
    mindActiveSignature = nextActiveSig;
    rebuildMindCache();
    console.log(`🧹 Cleared ${removed.length} persistent mind history event(s)`);
    return {
      cleared: removed.length,
      preserved: generations.archive.filter((event) => event.mindId === mindId).length
        + generations.active.filter((event) => event.mindId === mindId).length,
    };
  });
  void operation.catch(
    (error) => console.error(`❌ Failed to clear persistent mind history: ${error.message}`),
  );
  return operation;
}

/**
 * Cursor-aware mind tail read. A missing predecessor is explicit `gap: true`;
 * the same response carries a fresh projection and retained tail so a client
 * can recover without treating the gap as an empty conversation.
 */
export async function readPersistentMindEvents({
  mindId = PERSISTENT_MIND_ID,
  cursor,
  limit = PERSISTENT_MIND_TRAJECTORY_LIMITS.defaultPageSize,
} = {}) {
  return withLedgerTurn(async () => {
    await ensureMindLedgerFresh();
    const entry = mindCacheById.get(mindId);
    const retained = entry ? entry.events : [];
    const cap = Math.min(
      Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : PERSISTENT_MIND_TRAJECTORY_LIMITS.defaultPageSize,
      PERSISTENT_MIND_TRAJECTORY_LIMITS.maxPageSize
    );
    const parsed = cursor ? parsePersistentMindCursor(cursor) : null;
    let cursorIndex = -1;
    if (parsed && entry) {
      const candidate = entry.indexByEventId.get(parsed.eventId);
      if (candidate !== undefined && retained[candidate].sequence === parsed.sequence) {
        cursorIndex = candidate;
      }
    }
    const gap = Boolean(cursor) && cursorIndex < 0;
    const start = cursorIndex >= 0 ? cursorIndex + 1 : Math.max(0, retained.length - cap);
    const end = cursorIndex >= 0 ? Math.min(retained.length, start + cap) : retained.length;
    const events = retained.slice(start, end).map(cloneEvent);
    const last = events.at(-1) || retained.at(-1) || null;
    return {
      mindId,
      events,
      cursor: persistentMindEventCursor(last),
      gap,
      hasMore: cursorIndex >= 0 && end < retained.length,
      truncated: cursorIndex < 0 && retained.length > events.length,
      snapshot: entry
        ? snapshotPersistentMindProjection(entry.projectionState)
        : snapshotPersistentMindProjection(createPersistentMindProjectionState(mindId)),
    };
  });
}

/**
 * Replay the ledger into per-run current state.
 *
 * This is the "how did it get here" answer the mutable run record can't give.
 * `limit` bounds the PROJECTIONS returned (newest activity first), never the
 * events folded — the fold always runs over the newest `MAX_READ_LIMIT` events,
 * so a run's spawn and finalize are read together rather than a paged read
 * lopping the head off a lifecycle. Pass `runId` to fold one run's full history
 * regardless of how much unrelated traffic followed it.
 *
 * @param {object} [options]
 * @param {string} [options.runId] - restrict the replay to one run
 * @param {string} [options.agentId] - restrict the replay to one agent
 * @param {number} [options.limit] - max projections returned
 * @returns {Promise<object[]>}
 */
export async function getRunProjections({ runId, agentId, limit } = {}) {
  const events = await readRunEvents({ runId, agentId, limit: MAX_READ_LIMIT });
  const states = projectRunStates(events);
  const cap = Math.min(Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : DEFAULT_READ_LIMIT, MAX_READ_LIMIT);
  return states.slice(0, cap);
}

/**
 * One run's projection plus the events it was folded from.
 *
 * @param {string} id - a run id, or `agent:<agentId>` for a run that never got one
 * @returns {Promise<{projection: object|null, events: object[]}>}
 */
export async function getRunDiagnostic(id) {
  const isAgentKey = typeof id === 'string' && id.startsWith('agent:');
  const events = isAgentKey
    ? (await readRunEvents({ agentId: id.slice('agent:'.length), limit: MAX_READ_LIMIT })).filter((e) => !e.runId)
    : await readRunEvents({ runId: id, limit: MAX_READ_LIMIT });
  const projection = projectRunStates(events).find((state) => state.id === id) ?? null;
  return { projection, events };
}

/**
 * Ledger health for the diagnostics route: generation sizes and the bound they
 * are held to, so "why is this run missing" has an answer that isn't a guess.
 */
export async function getRunEventLedgerStats() {
  return withLedgerTurn(async () => {
    await ensureRunLedgerFresh();
    await ensureMindLedgerFresh();
    await pruneWithinTurn();
    // Counted through the SAME age bound the read path uses, over the already
    // validated in-memory generations, so stats and reads always agree.
    const cutoff = expiryCutoff();
    let freshArchiveCount = 0;
    let freshActiveCount = 0;
    let oldest = null;
    for (const event of archiveEvents) {
      if (event.at > cutoff) {
        if (oldest === null) oldest = event.at;
        freshArchiveCount += 1;
      }
    }
    for (const event of activeEvents) {
      if (event.at > cutoff) {
        if (oldest === null) oldest = event.at;
        freshActiveCount += 1;
      }
    }
    return {
      activeEvents: freshActiveCount,
      archivedEvents: freshArchiveCount,
      maxActiveEvents: MAX_ACTIVE_EVENTS,
      maxRetainedEvents: MAX_ACTIVE_EVENTS * 2,
      maxEventAgeDays: MAX_EVENT_AGE_DAYS,
      mindActiveEvents: mindActiveEvents.length,
      mindArchivedEvents: mindArchiveEvents.length,
      maxActiveMindEvents: MAX_ACTIVE_MIND_EVENTS,
      maxRetainedMindEvents: MAX_ACTIVE_MIND_EVENTS * 2,
      persistentMindAgeBounded: false,
      oldestEventAt: oldest,
      kinds: RUN_EVENT_KINDS
    };
  });
}

function invalidateRunEventLogCache() {
  activeIds = null;
  archiveIds = null;
  activeEvents = null;
  archiveEvents = null;
  activeCount = 0;
  hasUnretainedRunLines = false;
  activeSignature = null;
  archiveSignature = null;
  mindActiveIds = null;
  mindArchiveIds = null;
  mindActiveEvents = null;
  mindArchiveEvents = null;
  mindActiveCount = 0;
  mindActiveSignature = null;
  mindArchiveSignature = null;
  mindSequenceSignature = null;
  mindCacheById = null;
  mindSequenceHighWater = null;
  mindSequenceCheckpointError = null;
  lastPrunedAt = null;
  hydrationPromise = null;
}

/** Simulate a restart after a test has finished all queued ledger work. */
export function __resetRunEventLogCache() {
  invalidateRunEventLogCache();
  queueLedger = createFileWriteQueue();
}
