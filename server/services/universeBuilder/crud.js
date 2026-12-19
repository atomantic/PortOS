/**
 * Universe Builder — CRUD + runs + render-history mutation helpers.
 *
 * Owns the storage-facing lifecycle: read/list/get, create/insert/update/
 * delete, run recording, and the per-entry `imageRefs` append/lock helpers.
 * All writes go through the synchronous store facade (`store()`), which owns
 * the per-id write queue and applies `sanitizeTemplate` on read. Split out of
 * the former monolithic `universeBuilder.js` (#2529); the barrel at
 * `../universeBuilder.js` re-exports this module so existing import paths keep
 * working.
 */

import { normalizeUniverseVisualProfile } from '../../lib/universe/universeVisualProfile.js';
import { randomUUID } from 'crypto';
import { PATHS, ensureDir, resolveImageRef } from '../../lib/fileUtils.js';
import { BIBLE_KEYS, pruneStaleReferenceSheets, mergePreservedSheetPointers } from '../../lib/story/storyBible.js';
import { store } from './storeFacade.js';
import {
  sanitizeTemplate, sanitizeRun, sanitizeImageRefFilename, resolveInfluences,
  sanitizeStyleReference, sanitizeInfluences, sanitizeLocked, mergeInfluencesWithLocks, UNIVERSE_ID_RE,
  ERR_NOT_FOUND, ERR_VALIDATION, ERR_DUPLICATE, ERR_HAS_LIVE_SERIES,
  NAME_MAX_LENGTH, LOGLINE_MAX, CURRENT_SCHEMA_VERSION, ENTRY_REF_KIND, IMAGE_REFS_PER_ENTRY_MAX,
  STYLE_REFERENCES_MAX, STYLE_NOTES_MAX,
} from './sanitize.js';
import {
  emitRecordUpdated, emitRecordDeleted, emitRecordInvalidated,
  autoSubscribeRecordToAllPeers, unsubscribeAllForRecord,
} from '../sharing/recordEvents.js';
import { listCollections, renameCollectionForUniverse, unlinkCollectionsForUniverse } from '../mediaCollections.js';
import {
  clearPendingSheetSlot, clearPendingSheetSlotsForUniverse,
} from '../universeCharacterSheetSlot.js';
// Hierarchy guard: a universe can't be deleted while live series reference it.
// series.js does NOT import universeBuilder (one-directional), so this static
// import is cycle-safe — unlike canonUsage.js, which back-imports this module.
import { listSeries } from '../pipeline/series.js';
import { isNonBlankStr, isStr, trimTo } from '../../lib/textUtils.js';
import { codedError } from '../../lib/codedError.js';
import { isFileBackend } from '../../lib/pgFileFacade.js';
import { withTransaction } from '../../lib/db.js';

// Once-per-process flag for the canon-backfill log — readState() runs in both
// the queue and from un-queued readers, and the in-memory migration is cheap
// to recompute every read, but the log line should fire once.
let canonBackfillLogged = false;

async function readState() {
  await ensureDir(PATHS.data);
  const s = store();
  // Load raw records (no sanitizer) so we can detect schema-version drift
  // before the in-memory sanitization step. listRaw() is one bulk read (a
  // single SELECT on PG; parallel file reads on the escape hatch) — we
  // deliberately sanitize HERE rather than via a loadAll() that would lose the
  // pre-sanitized schemaVersion needed for the backfill log.
  const rawRecords = await s.listRaw();
  const rawById = new Map();
  for (const r of rawRecords) {
    if (r && typeof r.id === 'string') rawById.set(r.id, r);
  }
  const universes = rawRecords.map((r) => sanitizeTemplate(r)).filter(Boolean);
  const runs = (await s.loadRuns()).map(sanitizeRun).filter(Boolean);
  // The in-memory result is always at CURRENT_SCHEMA_VERSION (sanitizeTemplate
  // re-stamps it on every read). Don't persist the migration here — that
  // write would race against any concurrent per-record mutator and could
  // overwrite a freshly-patched record with the pre-patch migration baseline.
  // The next per-record write persists the migrated shape naturally.
  if (!canonBackfillLogged) {
    const migrated = universes.filter((u) => (rawById.get(u.id)?.schemaVersion || 0) < CURRENT_SCHEMA_VERSION);
    if (migrated.length > 0) {
      console.log(`🌍 Universe Builder canon backfill — migrated ${migrated.length} universe(s) in-memory to schemaVersion=${CURRENT_SCHEMA_VERSION}; persists on next write`);
      canonBackfillLogged = true;
    }
  }
  return { universes, runs };
}

export async function listUniverses({ includeDeleted = false } = {}) {
  const { universes } = await readState();
  const filtered = includeDeleted ? universes : universes.filter((u) => !u.deleted);
  // Newest first — matches user expectation for a "your universes" list.
  return [...filtered].sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
}

async function latestImagesByUniverse() {
  const latestImages = new Map();
  for (const { universeId, items } of await listCollections()) {
    if (!universeId) continue;
    for (const item of items) {
      if (item.kind !== 'image') continue;
      const timestamp = new Date(item.addedAt || 0).getTime();
      if (timestamp > (latestImages.get(universeId)?.timestamp ?? -Infinity)) {
        latestImages.set(universeId, { timestamp, ref: item.ref });
      }
    }
  }
  return latestImages;
}

/** Small index rows; the full-list API remains available to editors/export. */
export async function listUniverseSummaries({ includePremise = false, includeLatestImage = false } = {}) {
  const [rows, latestImages] = await Promise.all([
    store().listSummaries(includePremise),
    includeLatestImage ? latestImagesByUniverse() : null,
  ]);
  return rows.flatMap((row) => {
    const u = sanitizeTemplate(row.legacyRecord || row);
    if (!u || u.deleted) return [];
    return [{
      id: u.id, name: u.name, logline: u.logline,
      ...(includePremise ? { premise: u.premise } : {}),
      // Importer only needs a one-line subtitle, never the full starter treatment.
      starterPrompt: trimTo(u.starterPrompt, LOGLINE_MAX).trim(),
      origin: u.origin, createdAt: u.createdAt, updatedAt: u.updatedAt,
      // Factual/fiction axis (#7616) — the list badges a real-world universe.
      factual: u.factual === true,
      canonCount: row.legacyRecord
        ? u.characters.length + u.places.length + u.objects.length
        : row.canonCount,
      ...(latestImages ? { latestImageRef: latestImages.get(u.id)?.ref ?? null } : {}),
      styleImageRef: row.legacyRecord
        ? u.styleImageRefs.at(-1) || null
        : sanitizeImageRefFilename(row.styleImageRef) || null,
    }];
  }).sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
}

/**
 * Every live universe as `{ id, name }` — a label and nothing else.
 *
 * Backs pickers that only need to name a universe (the Quota Burn job form).
 * Same motivation as `listUniverseStyles` below: the PG backend projects in SQL,
 * so this never ships the bibles / categories / composite sheets / run history
 * that make `listUniverses()` a multi-megabyte read. Reach for this instead of
 * `(await listUniverses()).map(u => ({ id: u.id, name: u.name }))`.
 *
 * Nameless records are dropped — an unlabeled row in a picker is unselectable.
 * Newest-first, matching `listUniverses()`; ordering lives here rather than in
 * either backend so the two can't drift.
 */
export async function listUniverseNames() {
  const rows = await store().listNames();
  return rows
    .flatMap((r) => {
      const name = trimTo(r?.name, NAME_MAX_LENGTH);
      if (!isStr(r?.id) || !r.id || !name) return [];
      return [{ id: r.id, name, createdAt: r.createdAt || '' }];
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
    .map((r) => ({ id: r.id, name: r.name }));
}

/**
 * Every live universe as `{ id, name, influences: { embrace[], avoid[] } }` —
 * the style tokens and nothing else.
 *
 * Backs the ad-hoc "style this render like universe X" pickers (the Quick Image
 * dashboard widget) that need a universe's look but none of its canon. The PG
 * backend projects in SQL, so this never ships the bibles / categories /
 * composite sheets that make `listUniverses()` a multi-megabyte read — which is
 * the whole reason to reach for this instead.
 *
 * The row keeps `universe.influences`' own nesting so a caller can hand it
 * straight to `universeStylePreset(...)` like any full universe record.
 * `resolveInfluences` is the SAME derivation `sanitizeTemplate` applies, so a
 * projected record can't report different tokens than a full read — including
 * for a pre-v3 record (or one synced from an older peer) whose style still
 * lives in the legacy prose fields.
 *
 * Universes with no style tokens at all are dropped — selecting one would be a
 * no-op. Newest-first, matching `listUniverses()`; ordering lives here rather
 * than in either backend so the two can't drift.
 */
export async function listUniverseStyles() {
  const rows = await store().listStyles();
  return rows
    .flatMap((r) => {
      const name = trimTo(r?.name, NAME_MAX_LENGTH);
      if (!isStr(r?.id) || !r.id || !name) return [];
      const influences = resolveInfluences(r);
      const visualProfile = normalizeUniverseVisualProfile(r.visualProfile);
      if (!influences.embrace.length && !influences.avoid.length && !visualProfile) return [];
      return [{ id: r.id, name, influences, ...(visualProfile ? { visualProfile } : {}), createdAt: r.createdAt || '' }];
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
    .map(({ createdAt: _createdAt, ...record }) => record);
}

/**
 * How many universes listUniverses() would return — without materializing any
 * of them (#2729). A `COUNT(*)` on PG; a raw-record scan on the file backend.
 *
 * Use this for a tally (the Wordsmith skill's engagement score). It skips the
 * run-history load, the per-record sanitize, and the sort that listUniverses()
 * pays for, so `(await listUniverses()).length` should never appear again.
 * Tombstones are excluded by default, exactly as listUniverses filters them —
 * pinned by tests asserting the two agree on both backends.
 */
export async function countUniverses({ includeDeleted = false } = {}) {
  await ensureDir(PATHS.data);
  return store().countUniverses({ includeDeleted });
}

export async function getUniverse(id, { includeDeleted = false } = {}) {
  // Direct per-record load — no full collection scan needed for a by-id read.
  // The store's sanitizer (sanitizeTemplate) runs on the loaded record, so the
  // returned object is shape-equivalent to what listUniverses would surface.
  const w = await store().loadOne(id);
  if (!w) throw codedError(`Universe not found: ${id}`, ERR_NOT_FOUND);
  if (w.deleted && !includeDeleted) throw codedError(`Universe not found: ${id}`, ERR_NOT_FOUND);
  return w;
}

/**
 * One universe's render pin (`imageMode` / `imageModelId`) and nothing else.
 *
 * Same motivation as `listUniverseNames` / `listUniverseStyles` above, applied
 * to a by-id read: the two scalars a render-target ladder needs would otherwise
 * cost a `getUniverse`, whose `sanitizeTemplate` pass walks every variation,
 * composite sheet, and bible entry (minting UUIDs for id-less ones) — and that
 * runs on EVERY mode-less universe-tagged render, so an agent filling a
 * 20-entry cast pays it 20 times. Reach for this instead of
 * `recordRenderPin(await getUniverse(id))`.
 *
 * This skips the SANITIZER, not the row fetch — both backends' `readRaw` still
 * return the whole record. That's fine because the sanitize pass is the part
 * that scales with canon size; projecting the two columns in SQL would shave a
 * row read that is already a single indexed lookup, at the cost of a
 * backend-specific query pair.
 *
 * Reading raw is safe because `recordRenderPin` applies the same
 * `normalizeRenderPinValue` the sanitizer's persisted pin fields do. Raw reads
 * DO return tombstones, so deleted records are filtered here; a missing or
 * deleted universe resolves to `null` (the caller falls through the ladder)
 * rather than throwing, since a render must not fail over a stale tag.
 */
/** Photography-only raw read; stale render tags retain legacy fallthrough. */
export async function getUniverseVisualProfile(id) {
  const raw = await store().loadOneRaw(id);
  return raw && !raw.deleted ? normalizeUniverseVisualProfile(raw.visualProfile) : null;
}

export async function getUniverseRenderPin(id) {
  const raw = await store().loadOneRaw(id);
  if (!raw || raw.deleted) return null;
  return { imageMode: raw.imageMode ?? null, imageModelId: raw.imageModelId ?? null };
}

// Returns true when the raw on-disk universe carries variations or composite
// sheets that are missing a stable `id` field — i.e. sanitizeTemplate would
// mint fresh UUIDs (and those UUIDs would differ on every read until the
// migration is persisted). The render route uses this to gate a one-time
// no-op write before queueing jobs whose `entryRef.id` must match the on-disk
// record at completion time. Reads raw JSON without sanitizing, so callers
// can skip the write entirely when the universe is already fully migrated —
// avoiding unwanted `updatedAt` bumps that would otherwise interfere with
// LWW sync and trigger spurious re-export/notification emits.
export async function needsEntryIdPersist(id) {
  // Raw read (no sanitizer) so we inspect the on-disk shape, not the
  // freshly-minted ids the sanitizer would stamp in-memory.
  const rec = await store().loadOneRaw(id);
  if (!rec || rec.deleted) return false;
  const cats = rec.categories && typeof rec.categories === 'object' ? rec.categories : {};
  for (const cat of Object.values(cats)) {
    const vars = Array.isArray(cat?.variations) ? cat.variations : [];
    for (const v of vars) {
      if (!isStr(v?.id) || !v.id.trim()) return true;
    }
  }
  const sheets = Array.isArray(rec.compositeSheets) ? rec.compositeSheets : [];
  for (const s of sheets) {
    if (!isStr(s?.id) || !s.id.trim()) return true;
  }
  return false;
}

export async function createUniverse(input = {}) {
  const name = trimTo(input.name, NAME_MAX_LENGTH);
  if (!name) throw codedError(`Universe name is required (1..${NAME_MAX_LENGTH} chars)`, ERR_VALIDATION);
  const id = randomUUID();
  const created = await store().queueRecordWrite(id, async () => {
    const now = new Date().toISOString();
    const next = sanitizeTemplate({
      id,
      name,
      starterPrompt: input.starterPrompt || '',
      stylePrompt: input.stylePrompt || '',
      negativePrompt: input.negativePrompt || '',
      logline: input.logline || '',
      premise: input.premise || '',
      styleNotes: input.styleNotes || '',
      moodBoardId: input.moodBoardId || '',
      categories: input.categories || {},
      compositeSheets: input.compositeSheets || [],
      influences: input.influences || {},
      styleReferences: input.styleReferences || [],
      visualProfile: input.visualProfile,
      styleImageRefs: input.styleImageRefs || [],
      // Per-record render pin (#3231 Phase 3) — sanitizeTemplate persists the
      // pair only when actually set.
      imageMode: input.imageMode || null,
      imageModelId: input.imageModelId || null,
      locked: input.locked || {},
      // Canon registries — let callers seed a universe at creation time
      // (writers-room promote, share-bucket import). sanitizeTemplate runs
      // each through sanitizeBibleList, so per-entry shape is enforced.
      characters: input.characters || [],
      places: input.places || [],
      objects: input.objects || [],
      // Stamp the current schema so backfillCanonFromCategories takes its
      // hot-path skip on first read. Without this, the legacy categories→
      // canon backfill fires on every brand-new universe and re-pollutes
      // `characters/places/objects` with every category variation —
      // counter to Phase B's separation of canon (named entities) from
      // categories (exploratory variations). New universes are always at
      // CURRENT_SCHEMA_VERSION; the backfill exists only for legacy reads.
      schemaVersion: CURRENT_SCHEMA_VERSION,
      llm: input.llm || {},
      createdAt: now,
      updatedAt: now,
      // Optional local-only marker — when true, every sync transport
      // (snapshot loop + per-record push) skips this universe (see
      // sanitizeRecordForWire) and the auto-subscribe below short-circuits.
      ephemeral: input.ephemeral === true,
      // Importer-orphan marker (issue #727) — see sanitizeTemplate.
      importDraft: input.importDraft === true,
      // Factual/fiction axis (#7616) — see sanitizeTemplate. Persisted only
      // when true, so a fiction universe's on-disk shape is unchanged.
      factual: input.factual === true,
    });
    // Persist through the facade (backend-agnostic). We're inside the per-id
    // queue, and writeRecord does NOT re-queue, so this can't deadlock.
    await store().writeRecord(next.id, next);
    return next;
  });
  // Fire-and-forget auto-subscribe to every peer with universe-sync enabled,
  // via the recordEvents subscription adapter (peerSync registers the real
  // implementation at boot — importing peerSync from here would close a cycle).
  // Skip the auto-subscribe entirely for ephemeral universes — the push
  // would short-circuit anyway via sanitizeRecordForWire returning null, but
  // not creating the subscription in the first place keeps peer_subscriptions.json
  // free of orphan rows tied to records the user explicitly excluded.
  if (!created.ephemeral) {
    autoSubscribeRecordToAllPeers('universe', created.id).catch((err) => {
      console.log(`⚠️ universe: auto-subscribe after create failed: ${err.message}`);
    });
  }
  promoteNewCanonEntries(created);
  // UI-only: a brand-new record has no peer subscription to re-export into yet.
  emitRecordInvalidated('universe', created.id);
  return created;
}

/**
 * Insert a universe with a caller-supplied id (used by the share-bucket
 * importer so re-imports of the same universe LWW-merge onto the same local
 * row). Throws ERR_DUPLICATE / ERR_VALIDATION on contract violations.
 */
export async function insertUniverseWithId(input = {}) {
  if (!isStr(input.id) || !UNIVERSE_ID_RE.test(input.id)) {
    throw codedError(`insertUniverseWithId: invalid id "${input.id}"`, ERR_VALIDATION);
  }
  const name = trimTo(input.name, NAME_MAX_LENGTH);
  if (!name) throw codedError(`Universe name is required (1..${NAME_MAX_LENGTH} chars)`, ERR_VALIDATION);
  const s = store();
  const { next, wasResurrection } = await s.queueRecordWrite(input.id, async () => {
    // Tombstone-overwrite: a previously-deleted record with the same id is
    // overwritten (effectively undeleted) — this keeps the share-bucket
    // re-import flow idempotent (deleting then re-importing the same manifest
    // restores the universe rather than 409ing). The peer-sync resurrection
    // hazard is already prevented by `mergeUniversesFromSync`'s LWW check,
    // which is the transport the federation uses.
    const existing = await s.loadOne(input.id);
    if (existing && !existing.deleted) {
      throw codedError(`Universe id already exists: ${input.id}`, ERR_DUPLICATE);
    }
    const wasResurrection = !!existing;
    const next = sanitizeTemplate({ ...input, name });
    if (!next) throw codedError('Invalid universe payload', ERR_VALIDATION);
    if (wasResurrection) {
      console.warn(`♻️  insertUniverseWithId: overwriting tombstone for ${input.id}`);
    }
    await s.writeRecord(next.id, next);
    return { next, wasResurrection };
  });
  // Mirror createUniverse's federation side-effects on tombstone-overwrite:
  // peers that still have the deleted record need the resurrection propagated.
  emitRecordInvalidated('universe', next.id);
  if (wasResurrection && !next.ephemeral) {
    emitRecordUpdated('universe', next.id);
    autoSubscribeRecordToAllPeers('universe', next.id).catch((err) => {
      console.log(`⚠️ universe: auto-subscribe after resurrection failed: ${err.message}`);
    });
  }
  return next;
}

// Compare two canon entries for CONTENT equality, ignoring `updatedAt` (the
// field we're deciding whether to bump). A cheap stable-stringify is enough —
// entries are small plain objects and a false "changed" only costs a redundant
// projection write, never correctness.
function canonEntryContentEqual(a, b) {
  const strip = (e) => { const { updatedAt: _x, ...rest } = e || {}; return rest; };
  return JSON.stringify(strip(a)) === JSON.stringify(strip(b));
}

// Stamp `updatedAt = now` on every canon entry in `next` whose content differs
// from its same-id entry in `prev` (or that is new). Mutates `next`'s arrays in
// place. So the embedded entry's LWW clock truthfully reflects a real edit —
// the bible sanitizer otherwise preserves the prior timestamp and the
// canon→catalog projection would skip a genuine change. Untouched entries keep
// their old timestamp so this never manufactures projection churn.
function stampChangedCanonEntries(prev, next, canonProjectionGuard, canonProjectionIdentityIds) {
  const nowMs = Date.now();
  const guardedIds = new Set(canonProjectionIdentityIds);
  if (canonProjectionGuard) guardedIds.add(canonProjectionGuard);
  for (const key of BIBLE_KEYS) {
    const nextList = Array.isArray(next[key]) ? next[key] : null;
    if (!nextList) continue;
    const prevById = new Map(
      (Array.isArray(prev?.[key]) ? prev[key] : []).map((e) => [e?.id, e]),
    );
    next[key] = nextList.map((entry) => {
      // A mirrored catalog revision keeps its source clock; it is not a new edit.
      if (!entry?.id || guardedIds.has(entry.ingredientId)) return entry;
      const before = prevById.get(entry.id);
      if (before && canonEntryContentEqual(before, entry)) return entry;
      // Monotonic bump: a content change MUST advance the LWW clock past the
      // entry's prior `updatedAt`, even when the edit lands in the same
      // millisecond as the create/last-edit (Date.now() granularity). Without
      // this, a same-ms edit stamps an equal timestamp, and the canon→catalog
      // projection's `>`-based LWW merge would not treat the change as newer.
      const beforeMs = before?.updatedAt ? Date.parse(before.updatedAt) : NaN;
      const stampMs = Number.isNaN(beforeMs) ? nowMs : Math.max(nowMs, beforeMs + 1);
      return { ...entry, updatedAt: new Date(stampMs).toISOString() };
    });
  }
}

export async function updateUniverse(id, patchOrMutator = {}, options = {}) {
  // The queued section covers only the universe-builder read/modify/write
  // cycle. The cross-file media-collection rename runs *after* the queue
  // releases so a slow/stuck collection write can't block unrelated universe
  // mutators (the universe row is already persisted by then).
  //
  // `patchOrMutator` overloads:
  //   - Plain object: patch is applied directly inside the queue (legacy).
  //   - `async (latest) => patch | null`: mutator runs INSIDE the queue with
  //     the freshest persisted record so callers whose read-modify-write
  //     straddles a slow LLM call can't race a concurrent edit. Returning
  //     `null`/`undefined` short-circuits the write and resolves with the
  //     unchanged record (no `updatedAt` bump, no rename cascade, no
  //     `recordUpdated` emit).
  //
  // `options.silent: true` suppresses the post-write `emitRecordUpdated`
  // peer-sync fan-out — used by the bible→catalog backfill which would
  // otherwise emit one event per universe at boot on every install. The
  // universe is still persisted; peers learn about the change on the next
  // normal sync cycle.
  const isMutator = typeof patchOrMutator === 'function';
  // `canonProjectionGuard` is set (to an ingredientId) when this write
  // ORIGINATED from a catalog→canon projection. Threaded into projectToCatalog
  // below so the originating catalog row isn't written back a second time
  // (breaks the projectToCanon → updateUniverse → projectToCatalog loop).
  // `canonProjectionIdentityIds` carries aliases scoped to that same operation.
  // `options.replaceCategories: true` replaces the whole `categories` map with
  // the patch's instead of unioning it per-key. Used by the conflict-journal
  // "restore mine" path so a faithful restore of the archived snapshot drops a
  // category the live record gained since the conflict, rather than resurrecting
  // it under the normal additive-PATCH semantics (see `mergedCategories` below).
  // `options.touchesCanon: false` asserts this write cannot have changed the canon
  // arrays, so the (per-entry, serial) catalog projection and the removed-character
  // diff below are skipped. Needed because those are gated on `isMutator` — a
  // conservative "a mutator could have touched anything" — while projectToCatalog
  // issues one catalog SELECT per canon entry INSIDE the queued critical section, so
  // on a 50-character universe a scalar-only mutator would stall the record's write
  // queue behind 50 round-trips for no reason. Only set it from a mutator whose patch
  // provably carries no canon key (see addStyleReference / removeStyleReference); a
  // literal-object PATCH doesn't need it, its own `'characters' in patch` checks are
  // already precise.
  // `options.afterWrite(record)` keeps an idempotent catalog membership write
  // inside this same queue, including no-op retries. It must not re-enter it.
  // `options.transactional` gives the mutator and afterWrite a shared client
  // and commits their DB work with the PG universe write before projection.
  // The file backend retains compensating writes for the test/dev escape hatch.
  // `options.updatedAt` stamps that record clock instead of receipt time — only
  // the share-bucket importer's remote LWW apply passes it, so the winning
  // source revision's clock survives and the next one can still win (#10761).
  const {
    silent = false, canonProjectionGuard = null, canonProjectionIdentityIds = [], replaceCategories = false,
    touchesCanon = true, updatedAt: incomingUpdatedAt = null, afterWrite = null, transactional = false,
  } = options;
  const s = store();
  const write = async (client = null) => {
    const cur = await s.loadOne(id, { client });
    if (!cur) throw codedError(`Universe not found: ${id}`, ERR_NOT_FOUND);
    if (cur.deleted) throw codedError(`Universe not found: ${id}`, ERR_NOT_FOUND);

    let patch;
    if (isMutator) {
      patch = await patchOrMutator(cur, { client });
      if (patch === null || patch === undefined) {
        if (afterWrite) await afterWrite(cur, { client });
        return { merged: cur, nameChanged: false, skipped: true };
      }
      // `typeof === 'object'` matches arrays and null — reject both so a stray
      // `return []` can't slip through and silently no-op the categories merge.
      if (Array.isArray(patch) || typeof patch !== 'object') {
        throw codedError('updateUniverse mutator must return a plain object or null', ERR_VALIDATION);
      }
    } else {
      patch = patchOrMutator;
    }

    // Merge `categories` per-key — a partial PATCH that only includes
    // `landscapes` must NOT wipe characters/structures/etc. Whole categories
    // not present in the patch are kept as-is from the current universe.
    // EXCEPT under `replaceCategories` (conflict-journal restore), where the
    // patch's categories map replaces the current one wholesale so a faithful
    // restore can drop a category the live record gained since the conflict.
    const mergedCategories = 'categories' in patch
      ? (replaceCategories ? (patch.categories || {}) : { ...cur.categories, ...(patch.categories || {}) })
      : cur.categories;

    // Merge `llm` field-by-field — sending only `{ provider }` shouldn't
    // clear `model` and vice versa.
    const mergedLlm = 'llm' in patch
      ? { ...(cur.llm || {}), ...(patch.llm || {}) }
      : cur.llm;

    // `locked` replaces wholesale when the patch sends it (so unticking a lock
    // actually unlocks). Skipped when the patch omits it.
    const mergedLocked = 'locked' in patch ? (patch.locked || {}) : (cur.locked || {});

    // `influences` also replaces wholesale (each list is the user's full
    // intended state — partial merging would leave stale entries the user
    // thought they removed).
    const mergedInfluences = 'influences' in patch ? (patch.influences || {}) : (cur.influences || {});

    // Scalar fields: only apply what the patch actually carries, so a partial
    // PATCH never clobbers a field the caller didn't send. `categories` + `llm`
    // + `locked` are handled above (they need per-key merging or wholesale
    // replacement, not the simple scalar copy).
    const PATCHABLE_SCALARS = [
      'name', 'starterPrompt',
      'logline', 'premise', 'styleNotes', 'compositeSheets',
      // Linked mood board pointer (#4188). Key-present with ''/null clears
      // (sanitizeTemplate drops the field); key-absent preserves.
      'moodBoardId',
      // Uploaded, analyzed bible references — patched wholesale.
      'styleReferences', 'visualProfile',
      // Base style-probe render refs — patched wholesale (sanitizer re-caps).
      'styleImageRefs',
      // Per-record render pin (#3231 Phase 3). Key-present with 'auto'/null
      // clears (sanitizeTemplate drops the field); key-absent preserves.
      'imageMode', 'imageModelId',
      // Canon entity arrays — patched wholesale (the sanitizer reruns
      // sanitizeBibleList so per-entry shape is enforced on every save).
      ...BIBLE_KEYS,
      // Share-bucket origin metadata (importer sets it; user clears via wholesale null).
      'origin',
      // Local-only "don't sync" marker — see sanitizeTemplate. The safety
      // property is one-directional: ONLY a literal `true` marks the record
      // ephemeral; every other value (`false`, `'true'`, `1`, etc.) is
      // dropped at the sanitizer back to absent — i.e. sync-enabled. A
      // mutator PATCH like `{ ephemeral: 'false' }` therefore CLEARS the
      // flag (re-enabling sync), it does NOT mark the record ephemeral.
      // The asymmetry is intentional: protecting "private by default" is
      // not the goal — protecting "you can't accidentally truthy your way
      // into ephemeral and never sync again" is.
      'ephemeral',
      // Importer-orphan marker (issue #727). commitImport clears it on
      // promotion via `{ importDraft: false }`; the sanitizer drops every
      // non-`true` value back to absent, mirroring `ephemeral`.
      'importDraft',
      // Factual/fiction axis (#7616). Same one-directional sanitizer contract
      // as `ephemeral`/`importDraft`: only a literal `true` marks the universe
      // factual, and key-present-with-`false` clears it back to absent (which
      // is exactly what the settings toggle sends when it is switched off).
      'factual',
    ];
    const scalarPatch = Object.fromEntries(
      PATCHABLE_SCALARS.filter((k) => k in patch).map((k) => [k, patch[k]]),
    );
    // Server-owned operational fields on characters (see
    // SERVER_OWNED_CHARACTER_FIELDS in storyBible.js) are written only by
    // server-side render-completion mutators. A literal-object PATCH that
    // round-trips a character body the client loaded before a newer
    // render finished would otherwise clobber the freshly-stamped
    // pointer (multi-tab / parallel render race). Preserve cur's value
    // per-(id, field); new characters in the patch start fresh.
    //
    // ONLY applies to literal-object patches. The mutator path is the
    // trusted writer here — `onSheetComplete` reads `cur` itself and
    // intentionally constructs a patch with the newly stamped value, so
    // running preservation against its output would clobber the stamp
    // back to the OLD/null value and the sheet would never persist. The
    // sharing importer wraps `updateUniverse(id, () => record)` for the
    // same reason — sync's intent is LWW including operational pointers,
    // so it opts into the mutator-bypass.
    if (!isMutator
      && Array.isArray(scalarPatch.characters)
      && Array.isArray(cur.characters)) {
      const curById = new Map(cur.characters.filter((c) => c?.id).map((c) => [c.id, c]));
      // Preserve cur's server-stamped sheet pointers ONLY when they still
      // resolve on disk. Without the FS check, this guard reintroduces
      // stale pointers that the GET route's lazy `pruneStaleReferenceSheets`
      // already nulled out: GET → null (file gone) → client PATCH carries
      // null → guard overwrites null with cur's stale filename → thumbnail
      // 404s again. The map variant (`referenceSheets`) merges per-key so a
      // freshly-stamped blueprint can't be clobbered by a patch that omits
      // the field while a separately-rendered standard sheet survives.
      const checkExists = (name) => !!resolveImageRef(name, { mustExist: true });
      scalarPatch.characters = scalarPatch.characters.map((c) => {
        const prev = c?.id ? curById.get(c.id) : null;
        if (!prev) return c;
        return mergePreservedSheetPointers(prev, c, checkExists);
      });
    }

    // Server-stamped render history on variations + composite sheets. The
    // collection hook is the sole writer (via the mutator-form of
    // updateUniverse, which bypasses this guard). A literal-object PATCH that
    // round-trips the variation body the client loaded before a render
    // completed would otherwise clobber the freshly-appended filename. Match
    // by `id` and preserve cur's `imageRefs` when it has more entries than
    // the patch OR when their tails differ (the at-cap rotation case, where
    // an append drops the oldest and lengths stay equal). Same-length +
    // same-tail means the client is current and the patch survives — note
    // that as a corollary, an empty patched list against a non-empty cur is
    // treated as stale and cur's history is preserved (the current UI has
    // no explicit-clear control, so this is the safer default).
    if (!isMutator && 'categories' in patch && patch.categories && typeof patch.categories === 'object') {
      for (const [catKey, catVal] of Object.entries(mergedCategories)) {
        if (!catVal || !Array.isArray(catVal.variations)) continue;
        const curCat = cur.categories?.[catKey];
        if (!curCat || !Array.isArray(curCat.variations)) continue;
        // Only run preservation against categories the patch actually sent —
        // categories preserved verbatim from cur already have the right imageRefs.
        if (!(catKey in patch.categories)) continue;
        mergedCategories[catKey] = {
          ...catVal,
          variations: preserveImageRefsById(catVal.variations, curCat.variations),
        };
      }
    }
    if (!isMutator && Array.isArray(scalarPatch.compositeSheets) && Array.isArray(cur.compositeSheets)) {
      scalarPatch.compositeSheets = preserveImageRefsById(scalarPatch.compositeSheets, cur.compositeSheets);
    }

    // Server-stamped render history on canon entries (characters / places /
    // objects). Like the variations + composite-sheet guards above, the
    // collection hook appends to these `imageRefs[]` via the mutator form of
    // updateUniverse (which bypasses this guard). A literal whole-array PATCH
    // that round-trips a canon list the client loaded before a section-local
    // or batch render completed (#1395) would otherwise clobber the freshly-
    // appended filename. Preserve cur's imageRefs per-id when the patch is
    // stale. (The characters array was already remapped above for sheet
    // pointers — this preserves a different field and composes cleanly.)
    if (!isMutator) {
      for (const canonKey of BIBLE_KEYS) {
        if (Array.isArray(scalarPatch[canonKey]) && Array.isArray(cur[canonKey])) {
          scalarPatch[canonKey] = preserveImageRefsById(scalarPatch[canonKey], cur[canonKey]);
        }
      }
    }

    const mergedRecord = sanitizeTemplate({
      ...cur,
      ...scalarPatch,
      // sanitizeTemplate runs the v2 → v3 prose-prompt merge — see its
      // `mergeLegacyPromptsIntoInfluences` call.
      ...(patch.stylePrompt !== undefined ? { stylePrompt: patch.stylePrompt } : {}),
      ...(patch.negativePrompt !== undefined ? { negativePrompt: patch.negativePrompt } : {}),
      categories: mergedCategories,
      influences: mergedInfluences,
      locked: mergedLocked,
      llm: mergedLlm,
      updatedAt: isNonBlankStr(incomingUpdatedAt) ? incomingUpdatedAt : new Date().toISOString(),
    });
    if (!mergedRecord) throw codedError('Invalid universe payload', ERR_VALIDATION);
    // Stamp `updatedAt = now` on every canon entry whose CONTENT changed vs the
    // pre-write record. The bible sanitizer preserves a present `updatedAt`, so
    // an inline edit / AI rewrite that does `{ ...e, ...patch }` keeps the OLD
    // timestamp — which makes the canon→catalog projection's LWW clock lie (a
    // catalog row that's merely newer-by-clock would win and the canon edit
    // would never reach the catalog row, breaking lockstep). Bumping the clock
    // on genuine content changes makes the embedded entry's timestamp truthful
    // so projectToCatalog correctly carries the edit across. Unchanged entries
    // keep their old timestamp (no spurious revisions / no projection churn).
    stampChangedCanonEntries(cur, mergedRecord, canonProjectionGuard, canonProjectionIdentityIds);
    // Persist the stale-reference-sheet null at write time so the on-disk
    // record catches up with what the GET-route pruner shows. Otherwise a
    // PATCH that omits `characters` (e.g. rename) merges from `cur` and
    // returns the stale filename, and the UI re-renders the broken thumbnail.
    // Render-completion writes are unaffected — the renderer copies the file
    // BEFORE its mutator runs, so the just-stamped pointer resolves on disk
    // and the prune skips it.
    if (Array.isArray(mergedRecord.characters)) {
      mergedRecord.characters = pruneStaleReferenceSheets(mergedRecord.characters);
    }
    await s.writeRecord(id, mergedRecord, { client });
    if (afterWrite) await afterWrite(mergedRecord, { client }).catch(async (error) => {
      // Keep the compatibility cache unchanged when its association write
      // fails. A PG transaction rolls it back; the file backend needs the
      // existing compensating write. The queue is held throughout.
      if (!client || s.getBackendName() !== 'postgres') await s.writeRecord(id, cur);
      throw error;
    });
    // Diff inside the queue so we read against the freshest merged state;
    // gate on patches that could have touched characters (mutator or
    // literal-PATCH carrying `characters`) — rename/scalar PATCHes are the
    // common case and skip the Set construction entirely.
    let removedCharacterIds = null;
    if (touchesCanon && (isMutator || 'characters' in patch)) {
      const idsOf = (arr) => (Array.isArray(arr)
        ? arr.filter((c) => c?.id).map((c) => c.id) : []);
      const prevIds = new Set(idsOf(cur.characters));
      const nextIds = new Set(idsOf(mergedRecord.characters));
      removedCharacterIds = [...prevIds].filter((id) => !nextIds.has(id));
    }
    return {
      merged: mergedRecord,
      nameChanged: mergedRecord.name !== cur.name,
      skipped: false,
      removedCharacterIds,
      projectCanon: touchesCanon && (isMutator || 'characters' in patch || 'places' in patch || 'objects' in patch),
      // Surface the (prev, next) ephemeral pair so the post-queue side
      // effects can wire subscribe / unsubscribe for the transition.
      // Compare against `cur` (the pre-merge record) so transitions are
      // detected regardless of patch shape (literal-object or mutator).
      prevEphemeral: cur.ephemeral === true,
      nextEphemeral: mergedRecord.ephemeral === true,
    };
  };
  const { merged, nameChanged, skipped, removedCharacterIds, prevEphemeral, nextEphemeral } = await s.queueRecordWrite(id, async () => {
    // Backend selection can itself use the pool; finish it before checking out
    // a transaction client, then use that client for both the read and write.
    if (transactional) await s.prepare();
    const result = transactional
      ? await withTransaction(write)
      : await write();
    if (transactional && !result.skipped && s.getBackendName() === 'postgres') s.transactionCommitted();
    // Keep projection inside the universe queue, but after an optional DB
    // transaction commits so its catalog rows are visible to the projection.
    if (result.projectCanon) {
      try {
        const { projectToCatalog } = await import('../catalog/catalogCanonProjection.js');
        await projectToCatalog(id, result.merged, { guardToken: canonProjectionGuard, guardIdentityIds: canonProjectionIdentityIds });
      } catch (err) {
        console.error(`🔁 canon→catalog projection failed for ${id}: ${err.message}`);
      }
    }
    return result;
  });
  if (skipped) return merged;
  // Slot map is in-process; without this it persists past the logical delete.
  for (const removedId of removedCharacterIds ?? []) {
    clearPendingSheetSlot(id, removedId);
  }
  // Cascade rename onto the linked media collection — log but don't fail
  // the save: a stale collection name is recoverable, a failed save isn't.
  // Runs OUTSIDE the queue so the media-collections write tail can't stall
  // subsequent universe mutators.
  if (nameChanged) {
    await renameCollectionForUniverse(merged.id, merged.name).catch((err) => {
      console.error(`❌ universe-collection rename cascade failed for ${merged.id}: ${err?.message || err}`);
    });
  }
  // Ephemeral lifecycle wiring — fires AFTER the queued write so the on-disk
  // state already reflects the transition before any peer-sync work runs.
  // false→true: tear down every existing per-record sub for this universe
  //             (peers keep their last-pushed copy on disk; we just stop
  //             future pushes). Mirror of createUniverse's `if (!created.ephemeral)`
  //             auto-subscribe-skip — both ends of the lifecycle keep
  //             peer_subscriptions.json free of orphan rows.
  // true→false: fire autoSubscribeRecordToAllPeers so the now-shareable
  //             record reaches every peer with the universe category
  //             enabled via the responsive per-record push pipeline. (The 60s
  //             snapshot loop would also carry it now — the source only
  //             excludes records it ALREADY pushes per-record, so an
  //             un-subscribed record rides the snapshot — but the push path
  //             converges it immediately instead of waiting up to a cycle.)
  // Awaited (not fire-and-forget) — a .catch()-only call settles on a
  // microtask AFTER the synchronous emitRecordUpdated below, so the
  // peerSync 'updated' listener would schedule pushes against subs the
  // user just disabled. The await keeps the documented "BEFORE
  // emitRecordUpdated" contract honest.
  if (prevEphemeral && !nextEphemeral) {
    await autoSubscribeRecordToAllPeers('universe', merged.id).catch((err) => {
      console.log(`⚠️ universe: re-subscribe after un-ephemeralizing failed: ${err.message}`);
    });
  } else if (!prevEphemeral && nextEphemeral) {
    await unsubscribeAllForRecord('universe', merged.id).catch((err) => {
      console.log(`⚠️ universe: unsubscribe after ephemeralizing failed: ${err.message}`);
    });
  }
  if (!silent) {
    emitRecordUpdated('universe', merged.id);
  }
  promoteNewCanonEntries(merged);
  return merged;
}

// A save that adds a canon character/place/object gives it a catalog row (and
// stamps the ingredientId back) so Casting / Environments / Objects list it
// without a manual "Sync from Universes". Deterministic ids keep two peers that
// promote the same entry on the same row. Fire-and-forget: the save already
// succeeded, and the promotion re-reads the universe inside its own write.
// Ephemeral scratch universes and the file/test backend stay out of the catalog.
function promoteNewCanonEntries(universe) {
  if (!universe || universe.ephemeral || isFileBackend()) return;
  import('../../scripts/migrateBibleToCatalog.js')
    .then(({ hasUnpromotedCanon, promoteUniverseCanon }) => (
      hasUnpromotedCanon(universe) ? promoteUniverseCanon(universe.id) : null
    ))
    .catch((err) => {
      console.error(`❌ canon→catalog promotion failed for ${universe.id}: ${err.message}`);
    });
}

/**
 * Append one analyzed art reference to a universe's `styleReferences`, and
 * optionally adopt the style guidance the same analysis proposed — as a DELTA,
 * inside `updateUniverse`'s queued mutator.
 *
 * This exists because the wholesale-replace `{ styleReferences: [...] }` PATCH
 * forces the caller to own a base array, which means a browser doing
 * read-modify-write races every other writer: its own second mutation, a peer
 * sync, and `universeCanon.js`'s image-delete purge (which mutates
 * `styleReferences` directly and is invisible to any client-side version
 * counter). Sending just the addition moves the read half of the RMW inside the
 * record's write queue, where the freshest persisted list is the base — so
 * concurrent adds/removes/purges compose instead of clobbering (#3109).
 *
 * `adopt` writes `styleNotes` + `influences` in the SAME queued write as the
 * reference, so the pair can't half-land. Cap enforcement lives here now
 * (`STYLE_REFERENCES_MAX` against the persisted list), which is stricter than
 * a client checking its own possibly-stale cache.
 */
export async function addStyleReference(id, reference, { adopt = null } = {}) {
  const sanitized = sanitizeStyleReference(reference);
  if (!sanitized) throw codedError('Invalid style reference payload', ERR_VALIDATION);
  return updateUniverse(id, (cur) => {
    const current = Array.isArray(cur.styleReferences) ? cur.styleReferences : [];
    // Idempotent on re-send (a retried request, a double-click): an id already
    // present is a no-op rather than a duplicate or a cap-exceeded error.
    if (current.some((ref) => ref?.id === sanitized.id)) return null;
    if (current.length >= STYLE_REFERENCES_MAX) {
      throw codedError(`A universe can hold up to ${STYLE_REFERENCES_MAX} art references`, ERR_VALIDATION);
    }
    return {
      styleReferences: [...current, sanitized],
      ...(adopt ? {
        styleNotes: trimTo(adopt.styleNotes, STYLE_NOTES_MAX),
        influences: resolveInfluences(adopt),
      } : {}),
    };
    // The patch above carries no canon key, so skip the per-entry catalog
    // projection the mutator path would otherwise run.
  }, { touchesCanon: false });
}

/**
 * Adopt a proposed style guide (styleNotes + influences) as one queued write —
 * the standalone counterpart to `addStyleReference`'s `adopt` half, for flows
 * with no reference record to add (mood-board style synthesis, #4188 Phase 4).
 * Locks are enforced HERE against the freshest persisted record, not just at
 * proposal time: a field the user locked after the proposal was generated
 * keeps its current value (`mergeInfluencesWithLocks` for the lists; a locked
 * styleNotes keeps the persisted prose).
 */
export async function adoptStyleGuide(id, { styleNotes, influences } = {}) {
  return updateUniverse(id, (cur) => {
    const locked = sanitizeLocked(cur.locked);
    return {
      styleNotes: locked.styleNotes
        ? trimTo(cur.styleNotes, STYLE_NOTES_MAX)
        : trimTo(styleNotes, STYLE_NOTES_MAX),
      influences: mergeInfluencesWithLocks(
        locked,
        sanitizeInfluences(influences),
        resolveInfluences(cur),
      ),
    };
  }, { touchesCanon: false });
}

/**
 * Remove one art reference by id — the delta counterpart to
 * `addStyleReference`, for the same reason (see its doc comment). Resolves with
 * the unchanged record when the id isn't present, so a duplicate delete or a
 * removal that raced the image-delete purge is a no-op rather than an error.
 */
export async function removeStyleReference(id, referenceId) {
  if (!isStr(referenceId)) throw codedError('referenceId is required', ERR_VALIDATION);
  return updateUniverse(id, (cur) => {
    const current = Array.isArray(cur.styleReferences) ? cur.styleReferences : [];
    const next = current.filter((ref) => ref?.id !== referenceId);
    if (next.length === current.length) return null;
    return { styleReferences: next };
  }, { touchesCanon: false });
}

export async function deleteUniverse(id) {
  // Soft-delete: mark the record with `deleted: true` + `deletedAt` and bump
  // `updatedAt` so federated peers learn about the deletion via the existing
  // LWW merge (tombstone-as-state). The orchestrator's tombstone-cleanup
  // sweep prunes the record entirely once every subscribed peer has acked.
  //
  // Cross-file side effects still run on the local delete: drop runs,
  // unlink media collections, clear sheet slots. These cascades also run on
  // the receiving peer when a soft-delete arrives via mergeUniversesFromSync
  // so a synced delete doesn't leave orphan media-collection locks.
  const s = store();
  // Hierarchy invariant (block-until-empty): refuse to delete a universe that
  // still has live (non-deleted) series — the user must move or delete those
  // series first. Filter listSeries() inline rather than calling
  // canonUsage.listLinkedSeriesNames (canonUsage back-imports this module → a
  // require cycle). This runs OUTSIDE the record queue: a read-only pre-check,
  // and the queued write below re-validates existence anyway.
  const blockingSeries = (await listSeries())
    .filter((ser) => ser.universeId === id)
    .map((ser) => ({ id: ser.id, name: ser.name }));
  if (blockingSeries.length > 0) {
    throw Object.assign(
      codedError(`Universe has ${blockingSeries.length} live series — move or delete them first`, ERR_HAS_LIVE_SERIES),
      { blockingSeries },
    );
  }
  await s.queueRecordWrite(id, async () => {
    const writeTombstone = async (client) => {
      const cur = await s.loadOne(id, { client });
      if (!cur || cur.deleted) throw codedError(`Universe not found: ${id}`, ERR_NOT_FOUND);
      const now = new Date().toISOString();
      const tombstone = { ...cur, deleted: true, deletedAt: now, updatedAt: now };
      await s.writeRecord(id, tombstone, { client });
      if (client) {
        // The uncommitted tombstone holds the parent row lock before checking
        // dependencies. A binding published first is visible to the guard.
        const { assertUniversePrimitivesRemovable } = await import('../catalog/catalogPrimitiveUsage.js');
        await assertUniversePrimitivesRemovable(id, { client });
        const { deleteContinuityScope } = await import('../continuityAudit/scopeLifecycle.js');
        await deleteContinuityScope({ kind: 'universe', id }, client.query.bind(client));
      }
    };
    if (isFileBackend()) {
      await writeTombstone();
      return;
    }
    await s.prepare();
    await withTransaction(writeTombstone);
    s.transactionCommitted();
    const { deleteVoiceProfilesForUniverse } = await import('../voice/profiles.js');
    await deleteVoiceProfilesForUniverse(id);
  });
  // Drop runs referencing the deleted universe — they're useless without it.
  // The facade's removeRunsForUniverses serializes the runs read→filter→write on
  // its own run-tail, so a concurrent recordRun can't lose its newly-appended
  // run to a stale filtered snapshot.
  await s.removeRunsForUniverses([id]);
  // Release the rename-lock on any linked media collections — without this,
  // the orphan collection's `universeId` stays stamped and the lock in
  // updateCollection blocks renames forever even though the universe is gone.
  // Best-effort: a failure here mustn't fail the delete (the universe is
  // already tombstoned). Runs OUTSIDE the universe-builder queue.
  await unlinkCollectionsForUniverse(id).catch((err) => {
    console.error(`❌ unlink media collections for deleted universe ${id} failed: ${err?.message || err}`);
  });
  // Slot map is in-process; persists across the logical delete without this.
  clearPendingSheetSlotsForUniverse(id);
  emitRecordDeleted('universe', id);
  return { id };
}

export async function recordRun(run) {
  const sanitized = sanitizeRun(run);
  if (!sanitized) throw codedError('Invalid run payload', ERR_VALIDATION);
  // The facade serializes the runs append→cap on its own run-tail (and caps at
  // 200), so concurrent recordRun + delete-cascade can't clobber each other.
  await store().appendRun(sanitized);
  return sanitized;
}

export async function listRuns(universeId = null) {
  const runs = (await store().loadRuns(universeId)).map(sanitizeRun).filter(Boolean);
  return [...runs].sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
}

// Append a rendered gallery filename to the imageRefs[] of the entry the job
// targeted. `entryRef` shape mirrors what `compilePrompts` stamps onto each
// job (see `universeRun.entryRef`); the mutator branches on `kind`:
//   - 'variation' → `universe.categories[categoryKey].variations[id]`
//   - 'sheet'     → `universe.compositeSheets[id]`
//   - 'canon'     → `universe[kindKey][id]` (characters/places/objects)
// Dedupes against the existing list so a re-render that produces the same
// filename doesn't bloat the history. Runs through `updateUniverse`'s mutator
// form so the read→modify→write window is serialized against concurrent edits
// on the same universe.
/**
 * Bulk-set `locked` on every variation in a category bucket. When
 * `categoryKey` is null, every variation in every bucket of the universe is
 * affected. Composite sheets are included in the universe-wide path (caller
 * intent for "lock everything" is consistent across both lists). Returns the
 * updated universe plus the count of variations whose state actually changed
 * — entries already at the target state are no-ops so the toast can read
 * "Locked N variations".
 */
export async function setVariationsLockAll(universeId, { categoryKey = null, locked, includeSheets = false } = {}) {
  const target = locked === true;
  let changed = 0;
  let total = 0;
  const updated = await updateUniverse(universeId, (cur) => {
    const patch = {};
    const categories = cur.categories || {};
    const nextCategories = {};
    let touchedCategories = false;
    for (const [key, bucket] of Object.entries(categories)) {
      const variations = Array.isArray(bucket?.variations) ? bucket.variations : [];
      if (categoryKey && key !== categoryKey) {
        nextCategories[key] = bucket;
        continue;
      }
      // Increment `total` only for buckets the caller actually targeted —
      // otherwise a single-bucket lock-all would report every variation in
      // every bucket as the denominator and the response toast lies.
      total += variations.length;
      let bucketTouched = false;
      const nextVariations = variations.map((v) => {
        if (!v || typeof v !== 'object') return v;
        if ((v.locked === true) === target) return v;
        changed += 1;
        bucketTouched = true;
        return { ...v, locked: target };
      });
      nextCategories[key] = bucketTouched ? { ...bucket, variations: nextVariations } : bucket;
      if (bucketTouched) touchedCategories = true;
    }
    if (touchedCategories) patch.categories = nextCategories;

    if (!categoryKey && includeSheets && Array.isArray(cur.compositeSheets)) {
      total += cur.compositeSheets.length;
      let sheetsTouched = false;
      const nextSheets = cur.compositeSheets.map((s) => {
        if (!s || typeof s !== 'object') return s;
        if ((s.locked === true) === target) return s;
        changed += 1;
        sheetsTouched = true;
        return { ...s, locked: target };
      });
      if (sheetsTouched) patch.compositeSheets = nextSheets;
    }

    if (!Object.keys(patch).length) return null;
    return patch;
  });
  return { universe: updated, locked: target, changed, total, categoryKey: categoryKey || null };
}

export async function appendEntryImageRef(universeId, entryRef, filename) {
  if (!isStr(universeId) || !entryRef || typeof entryRef !== 'object') return null;
  // Apply the same filename guard the sanitizer uses on round-trip so a
  // pathy or traversal-laden filename is rejected up-front rather than
  // entering the queued write and triggering a no-op `updatedAt` bump
  // when sanitizeTemplate strips it on the way out.
  const safe = sanitizeImageRefFilename(filename);
  if (!safe) return null;
  return updateUniverse(universeId, (cur) => {
    if (entryRef.kind === ENTRY_REF_KIND.VARIATION && isStr(entryRef.categoryKey) && isStr(entryRef.id)) {
      const cat = cur.categories?.[entryRef.categoryKey];
      const variations = mapAppendImageRef(cat?.variations, entryRef.id, safe);
      if (!variations) return null;
      return { categories: { [entryRef.categoryKey]: { ...cat, variations } } };
    }
    if (entryRef.kind === ENTRY_REF_KIND.SHEET && isStr(entryRef.id)) {
      const sheets = mapAppendImageRef(cur.compositeSheets, entryRef.id, safe);
      if (!sheets) return null;
      return { compositeSheets: sheets };
    }
    if (entryRef.kind === ENTRY_REF_KIND.CANON && isStr(entryRef.kindKey) && isStr(entryRef.id)) {
      const list = mapAppendImageRef(cur[entryRef.kindKey], entryRef.id, safe);
      if (!list) return null;
      return { [entryRef.kindKey]: list };
    }
    return null;
  });
}

// Preserve cur's `imageRefs` on entries the patch round-tripped from a stale
// load. Match by `id`; we consider the patch stale (and restore cur's history)
// when EITHER cur's list has more entries than the patch's OR the newest entry
// (tail) differs between cur and patch. The tail check catches the at-cap case:
// once imageRefs is at IMAGE_REFS_PER_ENTRY_MAX (12), a server-side append
// rotates the list — pushing the new filename and dropping the oldest — so
// lengths stay equal even though cur is strictly newer. Comparing tails
// detects this; a stale client PATCH (with the pre-rotation list) has a
// different last element than the freshly-appended cur. Used by both the
// variations and composite-sheets preservation paths in updateUniverse.
function preserveImageRefsById(next, prev) {
  if (!Array.isArray(next) || !Array.isArray(prev)) return next;
  const prevById = new Map(prev.filter((p) => p?.id).map((p) => [p.id, p]));
  return next.map((n) => {
    const p = n?.id ? prevById.get(n.id) : null;
    if (!p) return n;
    const prevRefs = Array.isArray(p.imageRefs) ? p.imageRefs : [];
    const nextRefs = Array.isArray(n.imageRefs) ? n.imageRefs : [];
    if (prevRefs.length === 0) return n;
    // Restore when cur has strictly more refs (patch dropped some) OR cur has
    // a different newest entry than the patch (server-side rotation at cap).
    // Equal-length + same tail means the patch is current and survives.
    const isStale =
      prevRefs.length > nextRefs.length ||
      (prevRefs.length > 0 && prevRefs[prevRefs.length - 1] !== nextRefs[nextRefs.length - 1]);
    return isStale ? { ...n, imageRefs: prevRefs } : n;
  });
}

// Append `filename` (deduped + capped to IMAGE_REFS_PER_ENTRY_MAX) to the
// imageRefs[] of the entry in `list` matched by `id`. Returns the new list,
// or `null` when the id isn't present so the caller can short-circuit.
function mapAppendImageRef(list, id, filename) {
  if (!Array.isArray(list) || !list.some((e) => e?.id === id)) return null;
  return list.map((e) => {
    if (e?.id !== id) return e;
    const refs = Array.isArray(e.imageRefs) ? e.imageRefs : [];
    if (refs.includes(filename)) return e;
    const next = [...refs, filename];
    return { ...e, imageRefs: next.length > IMAGE_REFS_PER_ENTRY_MAX ? next.slice(-IMAGE_REFS_PER_ENTRY_MAX) : next };
  });
}
