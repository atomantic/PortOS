/**
 * Per-author star, good/bad rating and free-text note, keyed by `<kind>:<ref>`. Each PortOS
 * instance only ever writes its own `instanceId` sub-entry; peer notes arrive
 * via sharing/annotationsSync.js and merge in per-author LWW. Decoupled from
 * media-jobs.json so annotations survive job pruning.
 */

import { join } from 'node:path';
import { PATHS, atomicWrite, readJSONFile, ensureDir } from '../lib/fileUtils.js';
import { createFileWriteQueue } from '../lib/fileWriteQueue.js';
import { isValidAnnotationKey as isValidKey } from '../lib/mediaItemKey.js';
import { getInstanceId, UNKNOWN_INSTANCE_ID } from './instanceIdentity.js';
import { resolveLocalAuthorName } from './sharing/annotationIdentity.js';
import { codedError } from '../lib/codedError.js';
import { NOTE_MAX_LENGTH, MEDIA_RATINGS, MEDIA_ANNOTATION_BULK_MAX } from '../lib/mediaAnnotationConstraints.js';
export { NOTE_MAX_LENGTH, MEDIA_RATINGS, MEDIA_ANNOTATION_BULK_MAX } from '../lib/mediaAnnotationConstraints.js';

const STATE_PATH = join(PATHS.data, 'media-annotations.json');

export const ERR_VALIDATION = 'VALIDATION_ERROR';

const DEFAULT_STATE = { annotations: {} };
const queueWrite = createFileWriteQueue();

export { isValidKey };

// Indirection avoids a circular import on sharing/annotationsSync.js.
const localChangeListeners = new Set();
export function onLocalAnnotationChange(fn) {
  localChangeListeners.add(fn);
  return () => localChangeListeners.delete(fn);
}
function emitLocalChange(key) {
  for (const fn of localChangeListeners) {
    try { fn(key); } catch (err) { console.error(`⚠️ mediaAnnotations: listener failed: ${err.message}`); }
  }
}

// Told of every like or dislike of a media item, given or taken back here or on another machine of the user:
// `{ key, rating, note, before, at }`, with a null `rating` for one taken back and the rating of the same author before.
const ratingListeners = new Set();
export function onMediaRating(fn) {
  ratingListeners.add(fn);
  return () => ratingListeners.delete(fn);
}
function emitRating(key, before, after, at) {
  const [was, rating] = [before?.rating ?? null, after?.rating ?? null];
  if (was === rating && (!rating || before.note === after.note)) return;
  for (const fn of ratingListeners) {
    Promise.resolve(fn({ key, rating, note: after?.note ?? '', before: was, at }))
      .catch((err) => console.error(`❌ The rating of ${key} was saved but did not reach the idea it belongs to: ${err.message}`));
  }
}

const isValidIsoTimestamp = (v) => typeof v === 'string' && !Number.isNaN(Date.parse(v));

function sanitizeAuthorEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const starred = raw.starred === true;
  const note = typeof raw.note === 'string' ? raw.note.slice(0, NOTE_MAX_LENGTH) : '';
  const rating = MEDIA_RATINGS.includes(raw.rating) ? raw.rating : null;
  if (!starred && !note && !rating) return null;
  // Read-path callers (legacy migration, on-disk hydration) tolerate a missing
  // updatedAt and stamp `now` so the entry is still usable. The merge path
  // pre-validates AND clamps `updatedAt` in `mergePeerAnnotations` before
  // calling here so the LWW gate sees the clamped value for both content
  // entries and tombstones.
  const updatedAt = isValidIsoTimestamp(raw.updatedAt) ? raw.updatedAt : new Date().toISOString();
  const authorName = typeof raw.authorName === 'string' && raw.authorName.trim()
    ? raw.authorName.trim().slice(0, 120)
    : '';
  return { authorName, starred, note, ...(rating ? { rating } : {}), updatedAt };
}

// Safety net for a stale install: migration 014 rewrites the file once, but a
// hand-edited or pre-014 file still parses correctly here. Identity inputs
// (`localInstanceId`, `defaultAuthorName`) are resolved ONCE per readAnnotations() and
// passed in — when the file holds N legacy entries the previous shape paid
// N awaits on getInstanceId() + N on resolveLocalAuthorName() while every
// call returned the same value.
function liftLegacyEntry(rawEntry, { localInstanceId, defaultAuthorName }) {
  const isLegacy = rawEntry
    && typeof rawEntry === 'object'
    && !rawEntry.authors
    && ('starred' in rawEntry || 'note' in rawEntry);
  if (!isLegacy) return rawEntry;
  const author = sanitizeAuthorEntry(rawEntry);
  if (!author) return null;
  const authorName = author.authorName || defaultAuthorName;
  return { authors: { [localInstanceId]: { ...author, authorName } } };
}

async function readAnnotations({ kind, keys } = {}) {
  await ensureDir(PATHS.data);
  const raw = await readJSONFile(STATE_PATH, DEFAULT_STATE, { logError: false, strict: true });
  const annotations = raw && typeof raw.annotations === 'object' && raw.annotations !== null
    ? raw.annotations
    : {};
  // Resolve identity inputs ONCE for the whole file scan — every legacy entry
  // would otherwise repeat both awaits below.
  const [localInstanceId, defaultAuthorName] = await Promise.all([
    getInstanceId().catch(() => UNKNOWN_INSTANCE_ID),
    resolveLocalAuthorName().catch(() => ''),
  ]);
  const liftCtx = { localInstanceId, defaultAuthorName };
  // Heal-on-read: migration 014 wrote UNKNOWN_INSTANCE_ID as an author key
  // when it ran before `ensureSelf()` had created the local identity. Re-key
  // those entries to the real `localInstanceId` so they project as the user's
  // own annotation and become exportable again (annotationsSync.flushAll
  // refuses to ship payloads with instanceId UNKNOWN_INSTANCE_ID). The heal is in-
  // memory only — the first subsequent `setAnnotation` for the key persists
  // the clean shape via the normal write path. Skip the heal when we still
  // don't have a real local identity, otherwise we'd just rename the phantom.
  const healUnknownAuthor = localInstanceId && localInstanceId !== UNKNOWN_INSTANCE_ID;
  const out = {};
  // `kind` is one kind or a list of them.
  const kindPrefixes = kind ? [kind].flat().map(k => `${k}:`) : null;
  const selectedKeys = keys ? new Set(keys) : Object.keys(annotations);
  for (const key of selectedKeys) {
    if (!isValidKey(key) || (kindPrefixes && !kindPrefixes.some(prefix => key.startsWith(prefix))) || !Object.hasOwn(annotations, key)) continue;
    const lifted = liftLegacyEntry(annotations[key], liftCtx);
    if (!lifted || !lifted.authors || typeof lifted.authors !== 'object') continue;
    const authors = {};
    for (const [instanceId, sub] of Object.entries(lifted.authors)) {
      if (typeof instanceId !== 'string' || !instanceId) continue;
      if (instanceId === UNKNOWN_INSTANCE_ID && healUnknownAuthor) continue; // re-keyed below
      const sane = sanitizeAuthorEntry(sub);
      if (sane) authors[instanceId] = sane;
    }
    // Heal the phantom: re-key UNKNOWN_INSTANCE_ID → real local id. Skip when a real
    // local entry already exists for this key — that's the source of truth
    // (a later setAnnotation already wrote there) and the phantom is dropped.
    if (healUnknownAuthor && lifted.authors[UNKNOWN_INSTANCE_ID] && !authors[localInstanceId]) {
      const sane = sanitizeAuthorEntry(lifted.authors[UNKNOWN_INSTANCE_ID]);
      if (sane) {
        authors[localInstanceId] = { ...sane, authorName: sane.authorName || defaultAuthorName };
      }
    }
    if (Object.keys(authors).length > 0) out[key] = { authors };
  }
  return out;
}

function projectForLocal(authorsMap, localInstanceId) {
  if (!authorsMap || typeof authorsMap !== 'object') return { own: null, others: [] };
  const own = authorsMap[localInstanceId] ?? null;
  const others = Object.entries(authorsMap)
    .filter(([id]) => id !== localInstanceId)
    .map(([instanceId, entry]) => ({ instanceId, ...entry }))
    .sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
  return { own, others };
}

function projectSummaryForLocal(authorsMap, localInstanceId) {
  const own = authorsMap?.[localInstanceId] ?? null;
  let hasNote = Boolean(own?.note);
  if (!hasNote && authorsMap && typeof authorsMap === 'object') {
    for (const [id, entry] of Object.entries(authorsMap)) {
      if (id !== localInstanceId && entry?.note) {
        hasNote = true;
        break;
      }
    }
  }
  return {
    starred: Boolean(own?.starred),
    rating: own?.rating ?? null,
    hasNote,
    updatedAt: own?.updatedAt ?? null,
  };
}

export async function listAnnotations(filters) {
  const [all, localInstanceId] = await Promise.all([
    readAnnotations(filters),
    getInstanceId().catch(() => UNKNOWN_INSTANCE_ID),
  ]);
  const summary = filters?.summary === true;
  const out = {};
  for (const [key, { authors }] of Object.entries(all)) {
    out[key] = summary
      ? projectSummaryForLocal(authors, localInstanceId)
      : projectForLocal(authors, localInstanceId);
  }
  return out;
}

/**
 * Refs of one kind that this machine's user rated `rating`, for a list that filters by rating
 * on the server. Another machine's rating stays its own, as in the gallery filters.
 */
export async function listRatedRefs(kind, rating) {
  const prefix = `${kind}:`;
  return Object.entries(await listAnnotations({ kind }))
    .filter(([, entry]) => entry.own?.rating === rating)
    .map(([key]) => key.slice(prefix.length));
}

/** Used by sharing/annotationsSync.js to project just the local-author entries for export. */
export async function listLocalAuthorAnnotations() {
  const [all, localInstanceId] = await Promise.all([
    readAnnotations(),
    getInstanceId().catch(() => UNKNOWN_INSTANCE_ID),
  ]);
  const out = {};
  for (const [key, { authors }] of Object.entries(all)) {
    const entry = authors[localInstanceId];
    if (entry) out[key] = entry;
  }
  return out;
}

/**
 * Per-author LWW: a peer payload only ever rewrites its own `instanceId`
 * sub-entry, never another author's. Returns the changed keys AND the
 * post-merge `{ own, others }` projection for each — so callers can broadcast
 * without paying for a second readAnnotations() per key.
 *
 * `payload` shape: `{ instanceId, authorName, annotations: { [key]: { starred, note, updatedAt } } }`.
 */
export async function mergePeerAnnotations(payload) {
  if (!payload || typeof payload !== 'object') return { changed: [], projections: new Map() };
  const peerInstanceId = typeof payload.instanceId === 'string' ? payload.instanceId : null;
  // Reject empty or UNKNOWN_INSTANCE_ID peer ids on import. The outgoing path
  // already guards (`annotationsSync.flushAll` early-returns on the sentinel)
  // but a hand-crafted manifest or a peer in an inconsistent state could ship
  // one — without this guard, every such peer would alias into the same
  // sentinel bucket and clobber each other on every merge.
  if (!peerInstanceId || peerInstanceId === UNKNOWN_INSTANCE_ID) return { changed: [], projections: new Map() };
  return queueWrite(async () => {
    const localInstanceId = await getInstanceId().catch(() => null);
    if (peerInstanceId === localInstanceId) return { changed: [], projections: new Map() };
    const incoming = payload.annotations && typeof payload.annotations === 'object'
      ? payload.annotations : {};
    const all = await readAnnotations();
    const changed = [];
    const ratings = [];
    const clampUpdatedAtTo = Date.now();
    for (const [key, rawEntry] of Object.entries(incoming)) {
    if (!isValidKey(key)) continue;
    // A malformed payload (missing/invalid updatedAt) must be ignored entirely
    // rather than falling through to the tombstone branch — `sanitize` returns
    // null for BOTH "empty tombstone" and "malformed", and the tombstone branch
    // would otherwise delete the prior peer entry on any garbage payload.
    if (!isValidIsoTimestamp(rawEntry?.updatedAt)) continue;
    // Clamp the incoming timestamp here so BOTH content entries AND tombstones
    // go through the same LWW gate (sanitize returns null for tombstones, so
    // we lose access to the timestamp downstream). A future-skewed peer can't
    // dominate forever — its clamped tombstone competes fairly against a
    // newer-prior peer entry.
    const incomingMs = Math.min(Date.parse(rawEntry.updatedAt), clampUpdatedAtTo);
    const incomingUpdatedAt = new Date(incomingMs).toISOString();
    const prior = all[key]?.authors?.[peerInstanceId] ?? null;
    // LWW gate applies to both content writes and tombstone deletes. Without
    // the gate, an older tombstone (or a stale replay of an old delete) would
    // erase a newer prior peer entry.
    if (prior && (prior.updatedAt || '') >= incomingUpdatedAt) continue;
    const sane = sanitizeAuthorEntry(
      { ...rawEntry, authorName: rawEntry?.authorName || payload.authorName, updatedAt: incomingUpdatedAt },
    );
    if (!sane) {
      // Tombstone wins LWW — delete the prior peer entry.
      if (prior) {
        delete all[key].authors[peerInstanceId];
        if (Object.keys(all[key].authors).length === 0) delete all[key];
        changed.push(key);
        ratings.push([key, prior, null, incomingUpdatedAt]);
      }
      continue;
    }
    if (!all[key]) all[key] = { authors: {} };
    all[key].authors[peerInstanceId] = sane;
    changed.push(key);
    ratings.push([key, prior, sane, incomingUpdatedAt]);
    }
    if (changed.length > 0) {
      await atomicWrite(STATE_PATH, { annotations: all });
    }
    for (const rating of ratings) emitRating(...rating);
    const projections = new Map();
    for (const key of changed) {
      projections.set(key, projectForLocal(all[key]?.authors, localInstanceId));
    }
    return { changed, projections };
  });
}

/**
 * Partial merge with prune-on-empty — writes the local-instance author entry.
 *
 * Patch may include `starred` (boolean), `rating` ('good' | 'bad' | null to
 * clear) and/or `note` (string). Fields not in the patch keep their prior
 * value (the local author's prior value, not any peer's). If the merged entry
 * ends up unstarred, unrated AND with an empty `note`, the local-author entry
 * is removed; if no authors remain on the key, the whole key is removed.
 *
 * Returns the post-write projection `{ own, others }` for this key.
 */
function validatePatch(patch) {
  if (!patch || typeof patch !== 'object') {
    throw codedError('patch must include starred and/or note', ERR_VALIDATION);
  }
  const hasStarred = Object.hasOwn(patch, 'starred');
  const hasNote = Object.hasOwn(patch, 'note');
  const hasRating = Object.hasOwn(patch, 'rating');
  if (!hasStarred && !hasNote && !hasRating) {
    throw codedError('patch must include starred, rating and/or note', ERR_VALIDATION);
  }
  if (hasRating && patch.rating !== null && !MEDIA_RATINGS.includes(patch.rating)) {
    throw codedError(`rating must be one of ${MEDIA_RATINGS.join(', ')} or null`, ERR_VALIDATION);
  }
  if (hasStarred && typeof patch.starred !== 'boolean') {
    throw codedError('starred must be boolean', ERR_VALIDATION);
  }
  if (hasNote && typeof patch.note !== 'string') {
    throw codedError('note must be string', ERR_VALIDATION);
  }
  if (hasNote && patch.note.length > NOTE_MAX_LENGTH) {
    throw codedError(`note exceeds max length (${NOTE_MAX_LENGTH})`, ERR_VALIDATION);
  }
  return { hasStarred, hasNote, hasRating };
}

function applyLocalPatch(all, key, patch, flags, { localInstanceId, authorName, now }) {
  const priorAuthors = all[key]?.authors ?? {};
  const priorOwn = priorAuthors[localInstanceId] ?? { starred: false, note: '', updatedAt: null };
  const rating = flags.hasRating ? patch.rating : (priorOwn.rating ?? null);
  const merged = {
    authorName: authorName || priorOwn.authorName || '',
    starred: flags.hasStarred ? patch.starred : priorOwn.starred,
    note: flags.hasNote ? patch.note : priorOwn.note,
    ...(rating ? { rating } : {}),
    updatedAt: now,
  };

  const nextAuthors = { ...priorAuthors };
  if (!merged.starred && !merged.note && !merged.rating) {
    delete nextAuthors[localInstanceId];
  } else {
    nextAuthors[localInstanceId] = merged;
  }

  if (Object.keys(nextAuthors).length === 0) delete all[key];
  else all[key] = { authors: nextAuthors };
}

/** `quiet` leaves out `onMediaRating`, for a rating that already is one of the item's sketch. */
export async function setAnnotation(key, patch, { quiet = false } = {}) {
  if (!isValidKey(key)) throw codedError(`Invalid key: ${key}`, ERR_VALIDATION);
  const flags = validatePatch(patch);

  return queueWrite(async () => {
    const [all, localInstanceId, authorName] = await Promise.all([
      readAnnotations(),
      getInstanceId(),
      resolveLocalAuthorName().catch(() => ''),
    ]);
    if (!localInstanceId || localInstanceId === UNKNOWN_INSTANCE_ID) {
      throw codedError('Local instance identity not initialized', ERR_VALIDATION);
    }

    const next = { ...all };
    const now = new Date().toISOString();
    applyLocalPatch(next, key, patch, flags, { localInstanceId, authorName, now });
    await atomicWrite(STATE_PATH, { annotations: next });
    emitLocalChange(key);
    if (!quiet) emitRating(key, all[key]?.authors[localInstanceId], next[key]?.authors[localInstanceId], now);

    return projectForLocal(next[key]?.authors, localInstanceId);
  });
}

/**
 * Apply one shared annotation patch across up to MEDIA_ANNOTATION_BULK_MAX valid keys
 * inside a single queueWrite, readAnnotations, atomicWrite, and emitLocalChange.
 *
 * Returns `{ [key]: { own, others } }` for every updated key.
 */
export async function setAnnotationsBulk(keys, patch) {
  if (!Array.isArray(keys) || keys.length === 0) {
    throw codedError('keys must be a non-empty array', ERR_VALIDATION);
  }
  if (keys.length > MEDIA_ANNOTATION_BULK_MAX) {
    throw codedError(`Too many keys (max ${MEDIA_ANNOTATION_BULK_MAX})`, ERR_VALIDATION);
  }
  const uniqueKeys = [];
  const seen = new Set();
  for (const key of keys) {
    if (!isValidKey(key)) throw codedError(`Invalid key: ${key}`, ERR_VALIDATION);
    if (!seen.has(key)) {
      seen.add(key);
      uniqueKeys.push(key);
    }
  }
  const flags = validatePatch(patch);

  return queueWrite(async () => {
    const [all, localInstanceId, authorName] = await Promise.all([
      readAnnotations(),
      getInstanceId(),
      resolveLocalAuthorName().catch(() => ''),
    ]);
    if (!localInstanceId || localInstanceId === UNKNOWN_INSTANCE_ID) {
      throw codedError('Local instance identity not initialized', ERR_VALIDATION);
    }

    const next = { ...all };
    const ctx = { localInstanceId, authorName, now: new Date().toISOString() };
    for (const key of uniqueKeys) {
      applyLocalPatch(next, key, patch, flags, ctx);
    }
    await atomicWrite(STATE_PATH, { annotations: next });
    emitLocalChange(uniqueKeys);
    for (const key of uniqueKeys) emitRating(key, all[key]?.authors[localInstanceId], next[key]?.authors[localInstanceId], ctx.now);

    const entries = {};
    for (const key of uniqueKeys) {
      entries[key] = projectForLocal(next[key]?.authors, localInstanceId);
    }
    return entries;
  });
}
