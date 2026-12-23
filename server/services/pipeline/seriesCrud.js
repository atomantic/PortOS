/**
 * Pipeline — Series CRUD operations.
 *
 * Extracted from `series.js` (#21780). Owns reading, creating, inserting,
 * patching, and soft-deleting series records plus draft-parent universe promotion.
 */

import { randomUUID } from 'crypto';
import { sanitizeSeriesDesign } from '../../lib/story/storyArc.js';
import {
  emitRecordUpdated, emitRecordDeleted, emitRecordInvalidated,
  autoSubscribeRecordToAllPeers, unsubscribeAllForRecord,
} from '../sharing/recordEvents.js';
import { renameCollectionForSeries, unlinkCollectionsForSeries } from '../mediaCollections.js';
import { isNonBlankStr, isStr, trimTo } from '../../lib/textUtils.js';
import { codedError } from '../../lib/codedError.js';
import { SERIES_NAME_MAX as NAME_MAX, UNIVERSE_ID_MAX } from '../../lib/pipeline/pipelineSeriesConfig.js';
import {
  seriesStore as store,
  sanitizeSeries,
  ERR_NOT_FOUND,
  ERR_VALIDATION,
  ERR_DUPLICATE,
  SERIES_ID_RE,
} from './seriesSanitize.js';

export async function listSeries({ includeDeleted = false } = {}) {
  const series = await store().loadAll();
  const filtered = includeDeleted ? series : series.filter((s) => !s.deleted);
  return [...filtered].sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
}

/** Lightweight sidebar/picker rows, sorted like the full series list. */
export async function listSeriesNames() {
  return (await store().listNames())
    .filter((r) => isStr(r?.id) && r.id && trimTo(r.name, NAME_MAX))
    .sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || '') || b.id.localeCompare(a.id))
    .map((r) => ({ id: r.id, name: trimTo(r.name, NAME_MAX) }));
}

/** Index rows retain the displayed shape and cover without the story body. */
export async function listSeriesSummaries() {
  return (await store().listSummaries()).map(sanitizeSeries).filter(Boolean)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id))
    .map(({ id, name, universeId, logline, coverImage, origin, issueCountTarget, arc, createdAt, updatedAt }) =>
      ({ id, name, universeId, logline, coverImage, origin, issueCountTarget,
        arc: arc?.shape ? { shape: arc.shape } : null, createdAt, updatedAt }));
}

export async function getSeries(id, { includeDeleted = false } = {}) {
  const found = await store().loadOne(id);
  if (!found) throw codedError(`Series not found: ${id}`, ERR_NOT_FOUND);
  if (found.deleted && !includeDeleted) throw codedError(`Series not found: ${id}`, ERR_NOT_FOUND);
  return found;
}

/**
 * Whether linking `series` to a parent universe should promote a draft parent
 * (issue #851). True only for a series that is BOTH non-draft AND non-ephemeral:
 *
 *   - `importDraft !== true` — an import-draft series linked to a draft universe
 *     must NOT promote it; that's commitImport's job.
 *   - `ephemeral !== true` — a deliberately-private (kept-local) series carries
 *     no syncing work, so promoting (and thereby un-privatizing) its parent
 *     would push peers a universe whose only child never syncs. Only a series
 *     that itself reaches peers should pull its draft parent into sync.
 */
const isPromotingChild = (series) => series?.importDraft !== true && series?.ephemeral !== true;

/**
 * Promote an import-draft universe to a normal, syncing record when a
 * committed (non-draft, non-ephemeral) series gets linked to it outside the
 * commitImport path (issue #851). Mirrors commitImport's promotion: clears BOTH
 * `importDraft` and `ephemeral` through `updateUniverse` so the
 * ephemeral→non-ephemeral peer re-subscribe wiring fires.
 *
 * Gated STRICTLY on the parent's `importDraft === true` — a user's
 * deliberately-private (`ephemeral`-only) universe must never be un-privatized
 * as a side effect of linking a series, exactly as commitImport gates its own
 * promotion. (Caller gates the child via `isPromotingChild`.)
 *
 * Best-effort: runs outside any write queue and swallows + logs failures so a
 * universe-side error never fails the series link that triggered it. The
 * dynamic import dodges the static cycle (universeBuilder imports listSeries
 * from this module).
 */
async function reconcileDraftParentUniverse(universeId) {
  await import('../universeBuilder.js')
    .then(async ({ getUniverse, updateUniverse }) => {
      const universe = await getUniverse(universeId).catch(() => null);
      if (universe?.importDraft !== true) return;
      await updateUniverse(universeId, { ephemeral: false, importDraft: false });
      console.log(`🔗 series: promoted import-draft universe ${universeId.slice(0, 8)} — committed series linked outside commitImport`);
    })
    .catch((err) => {
      console.log(`⚠️ series: reconcile draft parent universe ${universeId.slice(0, 8)} failed: ${err.message}`);
    });
}

export async function createSeries(input = {}) {
  const name = trimTo(input.name, NAME_MAX);
  if (!name) throw codedError(`Series name is required (1..${NAME_MAX} chars)`, ERR_VALIDATION);
  const now = new Date().toISOString();
  const created = sanitizeSeries({
    id: `ser-${randomUUID()}`,
    name,
    logline: input.logline || '',
    premise: input.premise || '',
    universeId: input.universeId || null,
    writersRoomWorkId: input.writersRoomWorkId || null,
    arc: input.arc || null,
    seasons: input.seasons || [],
    characterArcs: input.characterArcs || [],
    locked: input.locked || {},
    styleNotes: input.styleNotes || '',
    factCritical: input.factCritical === true,
    factReference: input.factReference || '',
    styleGuide: input.styleGuide || null,
    titleLogo: input.titleLogo || '',
    author: input.author || '',
    authorId: input.authorId || null,
    stylePromptOverride: input.stylePromptOverride || '',
    stylePromptOverrideMode: input.stylePromptOverrideMode,
    targetFormat: input.targetFormat || 'comic+tv',
    issueCountTarget: input.issueCountTarget || 0,
    llm: input.llm || null,
    // Per-record render pin (#3231 Phase 3) — sanitizeSeries persists the
    // pair only when actually set.
    imageMode: input.imageMode || null,
    imageModelId: input.imageModelId || null,
    createdAt: now,
    updatedAt: now,
    ephemeral: input.ephemeral === true,
    // Importer-orphan marker (issue #727) — see sanitizeSeries.
    importDraft: input.importDraft === true,
    // Per-series editorial-check config overrides (#1591) — forwarded so an
    // importer / promote flow that seeds a series with tuned thresholds keeps
    // them; sanitizeSeries normalizes an empty/malformed map to `{}`.
    editorialCheckConfig: input.editorialCheckConfig,
    // Per-series autopilot severity config (#1616) — forwarded so an importer /
    // promote flow that seeds tuned weights/blocking sets keeps them;
    // sanitizeSeries normalizes empty/malformed values to `{}`.
    severityWeights: input.severityWeights,
    blockingSeverities: input.blockingSeverities,
  });
  await store().saveOne(created.id, created);
  // UI-only: a brand-new record has no peer subscription to re-export into yet.
  emitRecordInvalidated('series', created.id);
  // Skip auto-subscribe for ephemeral series — wire-side push would short-
  // circuit via sanitizeRecordForWire anyway, but not creating the sub up
  // front keeps the subscription store clean.
  if (!created.ephemeral) {
    // Fire-and-forget auto-subscribe to every peer with pipeline-sync enabled,
    // via the recordEvents subscription adapter (peerSync registers the real
    // implementation at boot — importing it from here would close a cycle).
    autoSubscribeRecordToAllPeers('series', created.id).catch((err) => {
      console.log(`⚠️ series: auto-subscribe after create failed: ${err.message}`);
    });
  }
  // Reconcile a draft parent universe (issue #851) when a committed (non-draft,
  // non-ephemeral) series is created already linked to it — the create-time
  // twin of the updateSeries link path. See reconcileDraftParentUniverse and
  // `isPromotingChild` for the gating contract.
  if (created.universeId && isPromotingChild(created)) {
    await reconcileDraftParentUniverse(created.universeId);
  }
  return created;
}

/**
 * Insert a series with a caller-supplied id (used by the share-bucket importer
 * so re-imports of the same series LWW-merge onto the same local row instead
 * of accumulating duplicates). Throws ERR_DUPLICATE if the id is already
 * present, ERR_VALIDATION if the id is malformed. Preserves createdAt /
 * updatedAt verbatim so LWW comparisons against subsequent re-shares work.
 */
export async function insertSeriesWithId(input = {}) {
  if (!isStr(input.id) || !SERIES_ID_RE.test(input.id)) {
    throw codedError(`insertSeriesWithId: invalid id "${input.id}" (expected ser-<uuid>)`, ERR_VALIDATION);
  }
  const name = trimTo(input.name, NAME_MAX);
  if (!name) throw codedError(`Series name is required (1..${NAME_MAX} chars)`, ERR_VALIDATION);
  const { next, wasResurrection } = await store().queueRecordWrite(input.id, async () => {
    // Tombstone-overwrite: same contract as universeBuilder.insertUniverseWithId —
    // re-import undeletes; peer-sync resurrection is prevented at the merge
    // path via LWW, not here.
    const existing = await store().loadOne(input.id);
    if (existing && !existing.deleted) {
      throw codedError(`Series id already exists: ${input.id}`, ERR_DUPLICATE);
    }
    const wasResurrection = !!existing;
    const next = sanitizeSeries({ ...input, name });
    if (!next) throw codedError('Invalid series payload', ERR_VALIDATION);
    if (wasResurrection) {
      console.warn(`♻️  insertSeriesWithId: overwriting tombstone for ${input.id}`);
    }
    await store().saveOneNow(next.id, next);
    return { next, wasResurrection };
  });
  // Mirror createSeries's federation side-effects on tombstone-overwrite:
  // peers that still have the deleted record need the resurrection propagated.
  emitRecordInvalidated('series', next.id);
  if (wasResurrection && !next.ephemeral) {
    emitRecordUpdated('series', next.id);
    autoSubscribeRecordToAllPeers('series', next.id).catch((err) => {
      console.log(`⚠️ series: auto-subscribe after resurrection failed: ${err.message}`);
    });
  }
  return next;
}

// Fields a PATCH replaces wholesale: key present (even empty/null) = apply the
// clear, key absent = preserve. `arc`, `exportSettings` and `llm` merge
// per-field in updateSeries and are not listed. The sanitizer normalizes each value.
const SERIES_PATCH_PASSTHROUGH_FIELDS = [
  'name', 'logline', 'premise', 'universeId', 'writersRoomWorkId', 'seasons',
  // `characterArcs: []` clears all arcs; sanitizeCharacterArcList drops empties + dedupes by identity.
  'characterArcs',
  // `locked: {}` clears every lock.
  'locked',
  'styleNotes',
  // Fact-checking opt-in + author fact reference (#1588). `factReference: ''` clears it;
  // the sanitizer normalizes a non-true `factCritical` back to false.
  'factCritical', 'factReference',
  // sanitizeStyleGuide normalizes an empty object back to null (clear).
  'styleGuide',
  'titleLogo', 'author', 'authorId', 'stylePromptOverride', 'stylePromptOverrideMode',
  // Per-record render pin (#3231 Phase 3): 'auto'/null clears (sanitizeSeries drops the field).
  'imageMode', 'imageModelId',
  'targetFormat', 'primaryManuscriptType', 'issueCountTarget', 'origin',
  // Local-only "don't sync" marker; non-true normalizes to absent.
  'ephemeral',
  // Importer-orphan marker (#727); commitImport clears it via { importDraft: false }.
  'importDraft',
  // Server-set autopilot run marker; a non-object normalizes to absent.
  'autopilot',
  // Per-series editorial-check overrides (#1591) and autopilot severity config (#1616):
  // `{}`/`null` clears; the sanitizer drops malformed entries and normalizes to `{}`.
  'editorialCheckConfig', 'severityWeights', 'blockingSeverities',
];

// `replace` (conflict-journal restore-all) writes the patch's values whole: no
// sub-field merge, and no arc-lock refusal, since the lock is part of what returns.
export async function updateSeries(id, patchOrMutator = {}, { updatedAt: incomingUpdatedAt = null, replace = false } = {}) {
  // `patchOrMutator` overloads (mirrors updateUniverse in
  // server/services/universeBuilder/crud.js):
  //   - Plain object: patch is applied directly inside the queue (legacy).
  //   - `async (latest) => patch | null`: mutator runs INSIDE the write queue
  //     against the freshest persisted record so a caller whose read-modify-
  //     write straddles a slow LLM call (commitImport's cleanupFormatting
  //     pass) can't clobber a concurrent edit to the same series (issue
  //     #8453). Returning `null`/`undefined` short-circuits the write and
  //     resolves with the unchanged record.
  //
  // `options.updatedAt` stamps that clock instead of receipt time. Only a
  // remote LWW apply (the share-bucket importer) passes it: the winning source
  // record's clock must survive, or a receipt-time stamp would out-rank the
  // NEXT source revision and silently drop it (#10761).
  const isMutator = typeof patchOrMutator === 'function';
  // Pre-B.4 canon (characters/settings/objects) lives on the universe, not the
  // series — but a stale browser tab can still POST a legacy series shape and
  // see a silent 200. Warn so a regression that re-introduces the legacy
  // payload is observable in logs instead of vanishing canon. Only checkable
  // for a literal-object patch; a mutator's patch isn't known until it runs
  // inside the queue, and mutator callers are trusted (server-authored).
  if (!isMutator) {
    const legacyFields = ['characters', 'settings', 'objects'].filter((k) => k in patchOrMutator);
    if (legacyFields.length > 0) {
      console.warn(`⚠️ series PATCH ${id.slice(0, 8)} stripped legacy canon fields: ${legacyFields.join(', ')}`);
    }
  }
  const {
    merged, nameChanged, skipped, prevEphemeral, nextEphemeral, linkedUniverseId,
  } = await store().queueRecordWrite(id, async () => {
    const cur = await store().loadOne(id);
    if (!cur) throw codedError(`Series not found: ${id}`, ERR_NOT_FOUND);
    if (cur.deleted) throw codedError(`Series not found: ${id}`, ERR_NOT_FOUND);

    let patch;
    if (isMutator) {
      patch = await patchOrMutator(cur);
      if (patch === null || patch === undefined) {
        return {
          merged: cur,
          nameChanged: false,
          skipped: true,
          prevEphemeral: cur.ephemeral === true,
          nextEphemeral: cur.ephemeral === true,
          linkedUniverseId: null,
        };
      }
      // `typeof === 'object'` matches arrays and null — reject both so a
      // stray `return []` can't slip through unnoticed.
      if (Array.isArray(patch) || typeof patch !== 'object') {
        throw codedError('updateSeries mutator must return a plain object or null', ERR_VALIDATION);
      }
    } else {
      patch = patchOrMutator;
    }

    if (!replace && cur.locked?.arc === true && Object.hasOwn(patch, 'arc')
      && (patch.arc === null || Object.hasOwn(patch.arc || {}, 'seriesDesign'))
      && JSON.stringify(sanitizeSeriesDesign(patch.arc?.seriesDesign)) !== JSON.stringify(cur.arc?.seriesDesign ?? null)) {
      throw codedError('Arc is locked — unlock it before changing the series design', ERR_VALIDATION);
    }
    // Hierarchy invariant: a series lives in exactly one universe. Reject
    // clearing the link once it's set — moving to a *different* non-empty
    // universe is fine, and a legacy orphan (cur.universeId === null) is still
    // allowed to receive its first link. The importer / mergeSeriesFromSync
    // land legacy orphans via the service directly (not this guard), so peer
    // fidelity is preserved.
    if ('universeId' in patch && cur.universeId && !trimTo(patch.universeId, UNIVERSE_ID_MAX)) {
      throw codedError('Cannot unlink a series from its universe — move it to another universe instead.', ERR_VALIDATION);
    }
    // Per-field merge so `{ provider: 'codex' }` doesn't clobber an existing `model`.
    const mergedLlm = 'llm' in patch
      ? { ...(cur.llm || {}), ...(patch.llm || {}) }
      : cur.llm;
    // Per-field merge for exportSettings (#2181) so a partial PATCH ({ trimSize })
    // tunes one knob without erasing the others — mirrors mergedLlm. An explicit
    // `null` still clears the whole sub-object (defaults apply).
    const mergedExportSettings = 'exportSettings' in patch
      ? (patch.exportSettings === null
        ? null
        : { ...(replace ? {} : cur.exportSettings), ...(patch.exportSettings || {}) })
      : cur.exportSettings;
    const overrides = {};
    for (const key of SERIES_PATCH_PASSTHROUGH_FIELDS) if (key in patch) overrides[key] = patch[key];
    // An arc without the design key: an edit keeps the current design. A whole
    // restore clears it with an explicit null, since sync reads a missing key as
    // an older sender and keeps the peer's.
    const designless = patch.arc && !Object.hasOwn(patch.arc, 'seriesDesign') && Object.hasOwn(cur.arc || {}, 'seriesDesign');
    const next = sanitizeSeries({
      ...cur,
      ...overrides,
      ...('arc' in patch ? { arc: designless ? { ...patch.arc, seriesDesign: replace ? null : cur.arc.seriesDesign } : patch.arc } : {}),
      // Per-series prose-export settings (#2181): per-field merge (see
      // mergedExportSettings above); `null` clears; omission preserves.
      ...('exportSettings' in patch ? { exportSettings: mergedExportSettings } : {}),
      llm: mergedLlm,
      updatedAt: isNonBlankStr(incomingUpdatedAt) ? incomingUpdatedAt : new Date().toISOString(),
    });
    if (!next) throw codedError('Invalid series payload', ERR_VALIDATION);
    await store().saveOneNow(next.id, next);
    // Surface the universe this series ends up linked to ONLY when (a) this
    // PATCH set/changed the link and (b) the series itself qualifies to promote
    // its parent (committed AND syncing — see isPromotingChild). The post-queue
    // side effect reconciles a draft parent universe (issue #851) — see below.
    const linkChanged = 'universeId' in patch && next.universeId && next.universeId !== cur.universeId;
    return {
      merged: next,
      nameChanged: next.name !== cur.name,
      skipped: false,
      // See updateUniverse — surface the transition pair so the post-queue
      // side effects can wire subscribe / unsubscribe.
      prevEphemeral: cur.ephemeral === true,
      nextEphemeral: next.ephemeral === true,
      linkedUniverseId: (linkChanged && isPromotingChild(next)) ? next.universeId : null,
    };
  });
  if (skipped) return merged;
  // Ephemeral lifecycle wiring — see updateUniverse for the rationale. false→true
  // tears down per-record subs; true→false re-auto-subscribes so the now-
  // shareable series reaches every peer with the pipeline category enabled.
  // Must run BEFORE emitRecordUpdated so the peerSync 'updated' listener
  // doesn't schedule pushes against subs that are about to be torn down.
  // Awaited (NOT fire-and-forget) — otherwise the unsubscribe resolves on a
  // microtask after emitRecordUpdated has already fired the listener and
  // pushes get scheduled against the about-to-be-deleted subs.
  if (prevEphemeral && !nextEphemeral) {
    await autoSubscribeRecordToAllPeers('series', merged.id).catch((err) => {
      console.log(`⚠️ series: re-subscribe after un-ephemeralizing failed: ${err.message}`);
    });
  } else if (!prevEphemeral && nextEphemeral) {
    await unsubscribeAllForRecord('series', merged.id).catch((err) => {
      console.log(`⚠️ series: unsubscribe after ephemeralizing failed: ${err.message}`);
    });
  }
  // Cascade rename onto the linked per-series media collection (if any) —
  // log but don't fail the save. Runs OUTSIDE the queue so the media-
  // collections write tail can't stall subsequent series mutators. No-op
  // when no series-linked collection exists (the common case for
  // universe-backed series, where the universe owns the auto-collection).
  if (nameChanged) {
    await renameCollectionForSeries(merged.id, merged.name).catch((err) => {
      console.error(`❌ series-collection rename cascade failed for ${merged.id}: ${err?.message || err}`);
    });
  }
  // Reconcile a draft parent universe (issue #851). When a committed (non-
  // draft, non-ephemeral) series is linked to an import-draft universe WITHOUT
  // going through commitImport, the universe stays `ephemeral` + `importDraft`
  // forever and silently never syncs — even though it now holds real committed
  // work that reaches peers (see isPromotingChild for the child gate). Mirror
  // commitImport's promotion exactly: clear BOTH flags via updateUniverse so
  // the ephemeral→non-ephemeral peer re-subscribe fires and the now-real
  // universe reaches every peer. Best-effort + outside the series write queue
  // (it touches a different record); a failure must not fail the series link.
  // Dynamic import to dodge the static cycle (universeBuilder imports this
  // module's listSeries).
  if (linkedUniverseId) {
    await reconcileDraftParentUniverse(linkedUniverseId);
  }
  emitRecordUpdated('series', merged.id);
  return merged;
}

export async function deleteSeries(id) {
  // Soft-delete: flip `deleted` + stamp `deletedAt`, bump `updatedAt` so the
  // tombstone propagates via the existing LWW merge. Side effects (media-
  // collection unlink + recordDeleted emit) still run locally and also fire
  // on the receiving peer via mergeSeriesFromSync's transition detection.
  const result = await store().queueRecordWrite(id, async () => {
    const cur = await store().loadOne(id);
    if (!cur) throw codedError(`Series not found: ${id}`, ERR_NOT_FOUND);
    if (cur.deleted) throw codedError(`Series not found: ${id}`, ERR_NOT_FOUND);
    const now = new Date().toISOString();
    await store().saveOneNow(id, { ...cur, deleted: true, deletedAt: now, updatedAt: now });
    // Any live share-bucket subscription for this series tears itself down via
    // the recordEvents listener instead of orphaning.
    emitRecordDeleted('series', id);
    return { id };
  });
  // Release the rename-lock on any linked per-series media collection so
  // the orphan becomes a normal user-owned bucket. Runs OUTSIDE the series
  // write tail; best-effort, mirrors the universe-side flow.
  await unlinkCollectionsForSeries(id).catch((err) => {
    console.error(`❌ unlink media collections for deleted series ${id} failed: ${err?.message || err}`);
  });
  return result;
}
