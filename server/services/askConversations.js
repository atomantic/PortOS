/**
 * Ask Conversations
 *
 * Persistent storage for "Ask Yourself" conversations — the chat transcript
 * the user has with their digital twin, with sources cited per turn.
 *
 * Each conversation is one JSON file under data/ask-conversations/<id>.json.
 * Files older than 30 days are auto-pruned on list, unless the user has
 * pinned them via setPromoted().
 *
 * Conversation shape:
 *   { id, title, mode, createdAt, updatedAt, promoted, reportId?, turns[] }
 * `reportId` is the research report the user attached when the conversation started.
 * Turn shape:
 *   { id, role: 'user'|'assistant', content, sources?, context?, mode?, providerId?, model?, promotions?, createdAt }
 *
 * Conversation ids are sortable: `ask_<base36-ms-padded>_<hex>`. Lexically
 * sorting filenames descending returns newest-first without reading any
 * file, which lets `listConversations` JSON-parse only the head of the
 * list with bounded concurrency to fill summaries. Remaining tail files
 * are swept asynchronously off the request path (single-flight with a
 * cooldown window): we `stat()` each tail file (mtime fast path) and only
 * open the JSON for files whose mtime is older than the 30-day expiry —
 * those need a JSON read to honour the `promoted` flag. Request-path cost
 * stays O(limit) JSON reads regardless of total history size.
 */

import { join } from 'node:path';
import { readdir, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { PATHS, atomicWrite, ensureDir, readJSONFile, safeDate, unlinkGuarded } from '../lib/fileUtils.js';
import { createKeyCachedQueue } from '../lib/createKeyCachedQueue.js';
import { mapWithConcurrency } from '../lib/mapWithConcurrency.js';
import { VALID_MODES, ID_RE, formatAskId } from '../lib/askConversationIds.js';
export { VALID_MODES, ID_RE } from '../lib/askConversationIds.js';

const ASK_DIR = join(PATHS.data, 'ask-conversations');
const EXPIRY_DAYS = 30;
export const TITLE_MAX_LENGTH = 120;

const HEAD_READ_CONCURRENCY = 16;
const TAIL_PRUNE_CONCURRENCY = 16;
const TAIL_PRUNE_COOLDOWN_MS = 60_000;

let tailPruneInFlight = null;
let lastTailPruneAt = 0;

const generateId = () => formatAskId(Date.now(), randomUUID());

export function isValidId(id) {
  return typeof id === 'string' && ID_RE.test(id);
}

function pathFor(id) {
  if (!isValidId(id)) throw new Error(`Invalid conversation id: ${id}`);
  return join(ASK_DIR, `${id}.json`);
}

// Every read-modify-write of one conversation (turn append, pin, delete, and the
// sweep's re-check) runs on that conversation's queue, so an assistant answer
// landing during a pin cannot be lost, and a pin cannot be lost to an append.
const queueConversationWrite = createKeyCachedQueue();

function truncateTitle(text) {
  if (typeof text !== 'string') return '';
  const trimmed = text.trim().replace(/\s+/g, ' ');
  if (trimmed.length <= TITLE_MAX_LENGTH) return trimmed;
  return trimmed.slice(0, TITLE_MAX_LENGTH - 1) + '…';
}

async function readConversation(id, { strict = true } = {}) {
  const data = await readJSONFile(pathFor(id), null, { logError: false, strict });
  if (!data || typeof data !== 'object' || data.id !== id) return null;
  return data;
}

export async function getConversation(id) {
  if (!isValidId(id)) return null;
  return readConversation(id);
}

// Fall back to file mtime when the JSON's own timestamps are missing or
// unparseable — a corrupted record with no usable updatedAt would otherwise
// live forever because `safeDate(undefined) === 0` made the expiry comparison
// vacuously false.
async function isExpiredUnpinned(id, conv, now, expiryMs) {
  if (conv.promoted) return false;
  let effectiveTs = safeDate(conv.updatedAt) || safeDate(conv.createdAt);
  if (!effectiveTs) effectiveTs = await stat(pathFor(id)).then((s) => s.mtimeMs, () => null);
  return !!effectiveTs && (now - effectiveTs) > expiryMs;
}

// Runs inside the conversation's queue: a turn or pin that landed after the
// listing's first read must win over that stale snapshot. Returns the fresh
// record to list, or null when the row must be left out (pruned, or unreadable).
async function pruneIfStillExpired(id, expiryMs) {
  const fresh = await readConversation(id, { strict: false });
  if (!fresh) return null;
  if (!(await isExpiredUnpinned(id, fresh, Date.now(), expiryMs))) return fresh;
  await unlinkGuarded(pathFor(id)).catch(() => {});
  return null;
}

function toSummary(conv) {
  return {
    id: conv.id,
    title: conv.title || '(untitled)',
    mode: conv.mode,
    createdAt: conv.createdAt,
    updatedAt: conv.updatedAt,
    turnCount: Array.isArray(conv.turns) ? conv.turns.length : 0,
    // Count promotable assistant answers separately: a conversation can have
    // turns (turnCount > 0) with no promotable answer when an Ask stream
    // errors or the client disconnects — either before any assistant text is
    // persisted (user turn only) OR after only whitespace deltas (a blank
    // assistant turn). Promotion gates on a NON-EMPTY assistant turn (see
    // latestAssistantTurn in askPromote.js, which `.trim()`s content), so this
    // count must apply the same predicate or it would advertise a dead-end row.
    assistantTurnCount: Array.isArray(conv.turns)
      ? conv.turns.filter((t) => t?.role === 'assistant' && (t.content || '').trim()).length
      : 0,
    promoted: !!conv.promoted,
  };
}

async function pruneExpiredTail(tailIds, now, expiryMs) {
  await mapWithConcurrency(tailIds, TAIL_PRUNE_CONCURRENCY, async (id) => {
    // Cheap check first — only open the JSON if mtime indicates the file
    // could be expired. atomicWrite touches mtime on every update.
    const mtime = await stat(pathFor(id)).then((s) => s.mtimeMs, () => null);
    if (mtime === null || (now - mtime) <= expiryMs) return;
    // A failed read returns null and therefore cannot enter the prune path;
    // preserve that file while the sweep continues over independent records.
    const conv = await readConversation(id, { strict: false });
    if (!conv) return;
    if (await isExpiredUnpinned(id, conv, now, expiryMs)) {
      await queueConversationWrite(id, () => pruneIfStillExpired(id, expiryMs));
    }
  });
}

function scheduleTailPrune(tailIds, now, expiryMs) {
  if (tailIds.length === 0) return;
  if (tailPruneInFlight) return;
  if (lastTailPruneAt > 0 && (now - lastTailPruneAt) < TAIL_PRUNE_COOLDOWN_MS) return;

  lastTailPruneAt = now;
  const sweep = pruneExpiredTail(tailIds, now, expiryMs)
    .catch((err) => {
      console.error(`❌ Ask tail expiry prune failed: ${err?.code || err?.message || err}`);
    })
    .finally(() => {
      if (tailPruneInFlight === sweep) {
        tailPruneInFlight = null;
      }
    });
  tailPruneInFlight = sweep;
}

export async function listConversations({ limit = 50 } = {}) {
  await ensureDir(ASK_DIR);
  const entries = await readdir(ASK_DIR).catch((err) => {
    if (err.code === 'ENOENT') return [];
    throw err;
  });

  // Filenames carry a sortable timestamp prefix (`ask_<base36-ms-padded>_…`)
  // so a descending lexical sort gives newest-first ordering without
  // reading any file. We read only the head page in bounded-concurrency
  // batches to fill `summaries`, and decouple tail expiry pruning into a
  // single-flight background sweep so request latency stays O(limit).
  const ids = entries
    .filter((f) => f.endsWith('.json'))
    .map((f) => f.slice(0, -5))
    .filter(isValidId)
    .sort((a, b) => b.localeCompare(a));

  const summaries = [];
  const now = Date.now();
  const expiryMs = EXPIRY_DAYS * 24 * 60 * 60 * 1000;
  const effectiveLimit = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : (limit > 0 ? ids.length : 0);
  let cursor = 0;

  while (summaries.length < effectiveLimit && cursor < ids.length) {
    const batchSize = effectiveLimit - summaries.length;
    const batch = ids.slice(cursor, cursor + batchSize);
    cursor += batch.length;

    const batchSummaries = await mapWithConcurrency(batch, HEAD_READ_CONCURRENCY, async (id) => {
      // Listing aggregates independent files and never rewrites a skipped
      // record, so one unreadable conversation must not hide every healthy one.
      let conv = await readConversation(id, { strict: false });
      if (!conv) return null;

      if (await isExpiredUnpinned(id, conv, now, expiryMs)) {
        conv = await queueConversationWrite(id, () => pruneIfStillExpired(id, expiryMs));
        if (!conv) return null;
      }

      return toSummary(conv);
    });

    for (const summary of batchSummaries) {
      if (summary) summaries.push(summary);
    }
  }

  if (cursor < ids.length) {
    scheduleTailPrune(ids.slice(cursor), now, expiryMs);
  }

  return summaries;
}

export function createConversation({ mode = 'ask', title = '', requestedId, reportId } = {}) {
  if (!VALID_MODES.has(mode)) return Promise.reject(new Error(`Invalid mode: ${mode}`));
  const id = requestedId ?? generateId();
  return queueConversationWrite(id, async () => {
    // A client's preallocated ID is also its cancellation handle. Never
    // overwrite a conversation if the client repeats or collides with one.
    if (requestedId) {
      const exists = await stat(pathFor(id)).then(() => true, (err) => {
        if (err.code === 'ENOENT') return false;
        throw err;
      });
      if (exists) return null;
    }
    const now = new Date().toISOString();
    const conv = {
      id,
      title: truncateTitle(title) || '(new conversation)',
      mode,
      createdAt: now,
      updatedAt: now,
      promoted: false,
      ...(reportId ? { reportId } : {}),
      turns: [],
    };
    await atomicWrite(pathFor(id), conv, { mode: 0o600, dirMode: 0o700 });
    return conv;
  });
}

/** Removes one turn (a refused question) under the same lock as `appendTurn`; returns the conversation, or null when it is gone. */
export function removeTurn(conversationId, turnId) {
  return queueConversationWrite(conversationId, async () => {
    const conv = await readConversation(conversationId);
    if (!conv) return null;
    conv.turns = (conv.turns || []).filter((t) => t.id !== turnId);
    await atomicWrite(pathFor(conversationId), conv, { mode: 0o600, dirMode: 0o700 });
    return conv;
  });
}

export function appendTurn(conversationId, turn) {
  return queueConversationWrite(conversationId, () => appendTurnUnlocked(conversationId, turn));
}

async function appendTurnUnlocked(conversationId, turn) {
  const conv = await readConversation(conversationId);
  if (!conv) throw new Error(`Conversation not found: ${conversationId}`);
  if (!turn || (turn.role !== 'user' && turn.role !== 'assistant')) {
    throw new Error('Turn must include role of "user" or "assistant"');
  }
  // Storage owns the persistence schema, so an invalid `turn.mode` shouldn't
  // be written to disk just because a future caller bypassed the route's
  // zod validation. Mirror the gate `createConversation` already enforces.
  if (turn.mode != null && !VALID_MODES.has(turn.mode)) {
    throw new Error(`Invalid mode: ${turn.mode}`);
  }
  const stamped = {
    id: turn.id || randomUUID(),
    role: turn.role,
    content: typeof turn.content === 'string' ? turn.content : '',
    createdAt: turn.createdAt || new Date().toISOString(),
    ...(turn.sources ? { sources: turn.sources } : {}),
    ...(turn.context ? { context: turn.context } : {}),
    ...(turn.mode ? { mode: turn.mode } : {}),
    ...(turn.providerId ? { providerId: turn.providerId } : {}),
    ...(turn.model ? { model: turn.model } : {}),
  };
  conv.turns = [...(conv.turns || []), stamped];
  // First user turn becomes the conversation title — give the listing a
  // useful label without a separate naming step. Title from `stamped.content`
  // (the normalised, persisted value) so a non-string `turn.content` can't
  // produce a title that disagrees with the stored turn body.
  if (turn.role === 'user' && (!conv.title || conv.title === '(new conversation)')) {
    conv.title = truncateTitle(stamped.content);
  }
  conv.updatedAt = stamped.createdAt;
  await atomicWrite(pathFor(conversationId), conv, { mode: 0o600, dirMode: 0o700 });
  return { conversation: conv, turn: stamped };
}

export function deleteConversation(id) {
  if (!isValidId(id)) return Promise.resolve(false);
  return queueConversationWrite(id, () => unlinkGuarded(pathFor(id)).then(() => true, (err) => {
    if (err.code === 'ENOENT') return false;
    throw err;
  }));
}

export function setPromoted(id, promoted) {
  if (!isValidId(id)) return Promise.resolve(null);
  return queueConversationWrite(id, async () => {
    const conv = await readConversation(id);
    if (!conv) return null;
    conv.promoted = !!promoted;
    conv.updatedAt = new Date().toISOString();
    await atomicWrite(pathFor(id), conv, { mode: 0o600, dirMode: 0o700 });
    return conv;
  });
}

// Pin and record the promotion in the same write so stream appends and
// concurrent promotions cannot overwrite one another.
export function recordTurnPromotion(id, turnId, promotion) {
  return queueConversationWrite(id, async () => {
    const conv = await readConversation(id);
    const turn = conv?.turns?.find((entry) => entry.id === turnId && entry.role === 'assistant');
    if (!turn) return null;
    const promotedAt = new Date().toISOString();
    turn.promotions = [...(turn.promotions || []), { ...promotion, promotedAt }];
    conv.promoted = true;
    conv.updatedAt = promotedAt;
    await atomicWrite(pathFor(id), conv, { mode: 0o600, dirMode: 0o700 });
    return conv;
  });
}

/**
 * Blank every saved source for which `matches(source)` is true, so a permanent
 * delete of the underlying record also removes its title and snippet from Ask
 * history (pinned conversations included). The source keeps its slot so
 * `[n]` citations in the answer still line up; the answer text is left alone.
 * Each rewrite runs on the conversation's queue and keeps `updatedAt`.
 * A conversation that cannot be rewritten does not stop the others; the first
 * failure is rethrown after the sweep. Returns the number of sources erased.
 */
export async function eraseSources(matches) {
  const entries = await readdir(ASK_DIR).catch((err) => {
    if (err.code === 'ENOENT') return [];
    throw err;
  });
  let erased = 0;
  let failure = null;
  for (const id of entries.filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)).filter(isValidId)) {
    erased += await queueConversationWrite(id, async () => {
      const conv = await readConversation(id);
      if (!conv) return 0;
      let count = 0;
      for (const turn of Array.isArray(conv.turns) ? conv.turns : []) {
        if (!Array.isArray(turn?.sources)) continue;
        turn.sources = turn.sources.map((source) => {
          if (!source || source.erased || !matches(source)) return source;
          count++;
          const { id: sourceId, kind, relevance } = source;
          return { id: sourceId, kind, ...(relevance !== undefined ? { relevance } : {}), title: '', snippet: '', erased: true };
        });
      }
      if (count > 0) await atomicWrite(pathFor(id), conv, { mode: 0o600, dirMode: 0o700 });
      return count;
    }).catch((err) => {
      failure ??= err;
      return 0;
    });
  }
  if (erased > 0) console.log(`🧹 Erased ${erased} deleted-record source(s) from Ask conversations`);
  if (failure) throw failure;
  return erased;
}

/**
 * `eraseSources` by exact source id, for callers whose delete has already
 * committed: a failure is logged and never thrown. Only the error code is
 * logged — a parse error message can quote conversation text.
 */
export async function eraseSourceIds(sourceIds) {
  const ids = new Set(sourceIds);
  if (ids.size === 0) return 0;
  return eraseSources((source) => ids.has(source.id)).catch((err) => {
    console.error(`❌ Ask source erase failed for ${ids.size} record(s): ${err.code || err.name}`);
    return 0;
  });
}

async function flushTailPrune() {
  if (tailPruneInFlight) await tailPruneInFlight;
}

async function resetTailPrune() {
  await flushTailPrune();
  lastTailPruneAt = 0;
}

// Test helper — exposed so tests can introspect/clean state without
// duplicating path math. Not part of the public API.
export const __test = {
  pathFor,
  generateId,
  ASK_DIR,
  TAIL_PRUNE_COOLDOWN_MS,
  flushTailPrune,
  resetTailPrune,
};
