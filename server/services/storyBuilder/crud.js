/**
 * Story Builder — session sanitization, store facade, and CRUD operations.
 *
 * Extracted from `storyBuilder.js` (#21780). Owns the lightweight session record
 * (per-step status, locks, integrity hashes, and FKs to universe/series).
 */

import { randomUUID } from 'node:crypto';
import { sanitizeOrigin } from '../../lib/sharingOrigin.js';
import { sanitizeSoftDeleteFields } from '../../lib/syncWire.js';
import { STEP_IDS, STEP_STATUSES, isValidStepId } from '../../lib/story/storyBuilderSteps.js';
import { getStoryBuilderStore } from '../storyBuilderStore/store.js';
import { linkIngredientsToSeries, resolveIngredientsByIds } from '../catalog/catalogDB.js';
import { getActiveCatalogType, payloadSnippet } from '../../lib/catalog/catalogTypes.js';
import { createUniverse, deleteUniverse } from '../universeBuilder.js';
import { createSeries } from '../pipeline/series.js';
import { isStr, trimTo } from '../../lib/textUtils.js';
import { codedErrorFor } from '../../lib/codedError.js';
import { nowIso } from '../../lib/primitives/nowIso.js';
import { emitRecordInvalidated } from '../sharing/recordEvents.js';

export const ERR_NOT_FOUND = 'STORY_BUILDER_NOT_FOUND';
export const ERR_VALIDATION = 'STORY_BUILDER_VALIDATION';
// Callers outside the Story Builder router (AI Assignments, record merge) rely on the status.
export const storyError = codedErrorFor({ [ERR_NOT_FOUND]: 404, [ERR_VALIDATION]: 400 });

export const TITLE_MAX = 200;
export const SEED_MAX = 4000;
export const INTAKE_MODES = Object.freeze(['seed', 'import']);

// Steps the importer actually pre-fills, so they open "ready" for review on an
// import-mode session. `idea` (universe + series exist), `plotArc` (arc +
// seasons), `characters` (extracted canon), and `issues` (the issue split) are
// populated by `analyzeImport` → `commitImport`. Steps NOT listed here —
// `universeAesthetic` (logline/premise/styleNotes/influences are never written
// on import), `readerMap` (no reader-map extraction pass), and `production`
// (the downstream render step) — fall through to the default "pending" status
// so they don't show an empty step under a misleading "Ready" badge (#728).
export const IMPORT_READY_STEPS = Object.freeze(['idea', 'plotArc', 'characters', 'issues']);

// The universe aesthetic step freezes these universe lock keys.
export const AESTHETIC_LOCK_FIELDS = Object.freeze([
  'logline', 'premise', 'styleNotes', 'influencesEmbrace', 'influencesAvoid',
]);

// Group → header label for the composed fallback seed. Prefer the ACTIVE
// registry's canonical label (getActiveCatalogType covers user-defined types
// too, so idea/scene/concept + custom types get proper plurals and match the
// client's prefill), naive-pluralizing an unknown type's id as a fallback.
// Mirrors `seedGroupHeading` in client StoryBuilder.jsx.
function seedGroupHeading(type) {
  const label = getActiveCatalogType(type)?.label;
  const base = label || (isStr(type) && type ? `${type.charAt(0).toUpperCase()}${type.slice(1)}` : 'Other');
  return base.endsWith('s') ? base : `${base}s`;
}

// Compose a fallback seed string from resolved catalog ingredients (#1761),
// used when the user supplies ingredients but no seedIdea so the minted
// universe/series shells aren't empty. Groups by type with a header line per
// group and one `- {name}: {summary}` bullet per ingredient (summary via
// payloadSnippet — the type's snippetFallbackKeys, ~120 chars; omitted, with
// the `: `, when empty). Capped at SEED_MAX with a trailing ellipsis on overflow.
function composeSeedFromIngredients(ingredients) {
  const byType = new Map();
  for (const ing of ingredients) {
    const list = byType.get(ing.type) || [];
    list.push(ing);
    byType.set(ing.type, list);
  }
  const lines = [];
  for (const [type, list] of byType) {
    lines.push(`${seedGroupHeading(type)}:`);
    for (const ing of list) {
      // payloadSnippet follows the type's snippetFallbackKeys (getActiveCatalogType
      // resolves user-defined types too), so a character's body text — under
      // `physicalDescription`, not `description` — is included.
      const summary = payloadSnippet(ing.payload, ing.type, 120, getActiveCatalogType);
      lines.push(summary ? `- ${ing.name}: ${summary}` : `- ${ing.name}`);
    }
  }
  const composed = lines.join('\n');
  if (composed.length <= SEED_MAX) return composed;
  return `${composed.slice(0, SEED_MAX - 1)}…`;
}

// Resolve the selected catalog ingredient ids to live ingredient records
// (de-duped, pick-order-preserving, soft-deleted excluded). Delegates to the
// shared catalogDB resolver (#1808) so Story Builder and Creative Director share
// one implementation instead of each carrying its own copy.
const resolveCatalogIngredients = (ids) => resolveIngredientsByIds(ids);

function sanitizeStepState(raw) {
  const status = STEP_STATUSES.includes(raw?.status) ? raw.status : 'pending';
  const locked = raw?.locked === true;
  return {
    status: locked ? 'locked' : status,
    locked,
    lockedAt: locked && isStr(raw?.lockedAt) ? raw.lockedAt : null,
    upstreamHash: locked && isStr(raw?.upstreamHash) ? raw.upstreamHash : null,
  };
}

function sanitizeIssueLocks(raw) {
  if (!raw || typeof raw !== 'object') return {};
  const out = {};
  for (const [issueId, state] of Object.entries(raw)) {
    if (!isStr(issueId)) continue;
    if (state?.locked !== true) continue;
    out[issueId] = {
      locked: true,
      lockedAt: isStr(state.lockedAt) ? state.lockedAt : nowIso(),
      upstreamHash: isStr(state.upstreamHash) ? state.upstreamHash : null,
    };
  }
  return out;
}

function sanitizeSteps(raw) {
  const steps = {};
  for (const id of STEP_IDS) {
    steps[id] = sanitizeStepState(raw?.[id]);
  }
  // Per-issue locks ride on the `issues` step.
  const issueLocks = sanitizeIssueLocks(raw?.issues?.issueLocks);
  if (Object.keys(issueLocks).length > 0) steps.issues.issueLocks = issueLocks;
  return steps;
}

// The content-hash baseline a `sync: true` session carries (#730): one
// sha256 hex digest per step id, the upstream hash the session last reconciled
// with. Drops unknown ids and non-hex values so a hand-edited / peer-sourced
// record can't smuggle a bogus baseline that would mis-flag staleness.
const HASH_RE = /^[0-9a-f]{64}$/;
function sanitizeSyncedHashes(raw) {
  if (!raw || typeof raw !== 'object') return {};
  const out = {};
  for (const id of STEP_IDS) {
    const h = raw[id];
    if (isStr(h) && HASH_RE.test(h)) out[id] = h;
  }
  return out;
}

export function sanitizeSession(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (!isStr(raw.id) || !raw.id) return null;
  const title = trimTo(raw.title, TITLE_MAX);
  if (!title) return null;
  const intakeMode = INTAKE_MODES.includes(raw.intakeMode) ? raw.intakeMode : 'seed';
  const currentStep = isValidStepId(raw.currentStep) ? raw.currentStep : STEP_IDS[0];
  const llm = raw.llm && typeof raw.llm === 'object'
    ? { provider: trimTo(raw.llm.provider, 200) || null, model: trimTo(raw.llm.model, 200) || null }
    : { provider: null, model: null };
  const createdAt = isStr(raw.createdAt) ? raw.createdAt : nowIso();
  const updatedAt = isStr(raw.updatedAt) ? raw.updatedAt : createdAt;
  return {
    id: raw.id,
    title,
    intakeMode,
    seedIdea: trimTo(raw.seedIdea, SEED_MAX),
    universeId: trimTo(raw.universeId, 64) || null,
    seriesId: trimTo(raw.seriesId, 64) || null,
    currentStep,
    steps: sanitizeSteps(raw.steps),
    llm,
    // Cross-machine resume is OPT-IN (#730): local-only is the default. When
    // off, `syncedHashes` is irrelevant (staleness live-diffs against records)
    // so we drop it to keep the record minimal.
    sync: raw.sync === true,
    ...(raw.sync === true ? { syncedHashes: sanitizeSyncedHashes(raw.syncedHashes) } : {}),
    origin: sanitizeOrigin(raw.origin),
    createdAt,
    updatedAt,
    ...sanitizeSoftDeleteFields(raw),
    ...(raw.ephemeral === true ? { ephemeral: true } : {}),
  };
}

// Storage backend dispatcher (#1016): the facade is a drop-in for the
// collectionStore surface this service used to call directly, so every method
// below keeps calling `store().loadAll()`, `store().queueRecordWrite(...)`, etc.
// unchanged — only the backend (PostgreSQL vs the file escape hatch) moved.
const store = () => getStoryBuilderStore(sanitizeSession);
export const storyBuilderStore = () => store();

/** Tell open pages a session was persisted. UI-only: sessions federate by snapshot, not by push. */
const announceSession = (id) => emitRecordInvalidated('storySession', id);

/** Persist inside an existing `queueRecordWrite` and announce it. */
export async function saveSessionNow(id, record) {
  await store().saveOneNow(id, record);
  announceSession(id);
}

// ── CRUD ────────────────────────────────────────────────────────────────

export async function listStorySessions({ includeDeleted = false } = {}) {
  const sessions = await store().loadAll();
  const filtered = includeDeleted ? sessions : sessions.filter((s) => !s.deleted);
  return [...filtered].sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
}

export async function getStorySession(id, { includeDeleted = false } = {}) {
  const found = await store().loadOne(id);
  if (!found) throw storyError(`Story Builder session not found: ${id}`, ERR_NOT_FOUND);
  if (found.deleted && !includeDeleted) throw storyError(`Story Builder session not found: ${id}`, ERR_NOT_FOUND);
  return found;
}

/**
 * Create a session. Seed mode mints fresh universe + series shells the
 * conductor will fill in step by step. Import mode expects the caller to have
 * already created/linked the universe + series (via the importer) and passes
 * their ids in.
 */
export async function createStorySession(input = {}) {
  const title = trimTo(input.title, TITLE_MAX);
  if (!title) throw storyError(`Title is required (1..${TITLE_MAX} chars)`, ERR_VALIDATION);
  const intakeMode = INTAKE_MODES.includes(input.intakeMode) ? input.intakeMode : 'seed';
  const seedIdea = trimTo(input.seedIdea, SEED_MAX);

  let universeId = trimTo(input.universeId, 64) || null;
  let seriesId = trimTo(input.seriesId, 64) || null;
  // Seed used to mint the shells: the user's seedIdea, or — when they picked
  // Catalog ingredients but typed no seed — a fallback composed from those
  // ingredients (#1761). In the normal (no-ingredients) case this equals
  // seedIdea, so the create path is byte-for-byte unchanged.
  let effectiveSeed = seedIdea;
  // Resolved catalog ingredients (#1761), hoisted to function scope so the
  // series links can be created AFTER the session is saved (best-effort —
  // see below). Stays empty in import mode and the no-ingredients case.
  let remixIngredients = [];

  if (intakeMode === 'seed') {
    // Resolve any selected catalog ingredients up front: they feed both the
    // fallback seed (so the minted shells aren't empty) and the series links
    // created once the session is saved. Missing/deleted ids are skipped.
    remixIngredients = await resolveCatalogIngredients(input.catalogIngredientIds);
    if (!effectiveSeed && remixIngredients.length > 0) {
      effectiveSeed = composeSeedFromIngredients(remixIngredients);
    }

    // Mint the shells the wizard fills in. The universe name doubles as the
    // working title; the seed idea seeds the universe starter prompt.
    //
    // The universe is created first (and on creation fires peer auto-subscribe),
    // then the series. If `createSeries` throws, we'd otherwise leave an orphan
    // universe on disk with no session pointing at it. Track whether *we* minted
    // the universe in this call and tombstone it on a series failure — but never
    // touch a universe the caller passed in (`input.universeId`).
    let mintedUniverseId = null;
    if (!universeId) {
      const universe = await createUniverse({ name: title, starterPrompt: effectiveSeed || '' });
      universeId = universe.id;
      mintedUniverseId = universe.id;
    }
    if (!seriesId) {
      const series = await createSeries({ name: title, universeId, premise: effectiveSeed || '' }).catch(async (err) => {
        if (mintedUniverseId) {
          // Roll back the just-created universe so a failed session create
          // doesn't leave a stray (and already peer-subscribed) shell behind.
          await deleteUniverse(mintedUniverseId).catch((cleanupErr) => {
            console.error(`⚠️ Failed to roll back orphan universe ${mintedUniverseId} after series create failed: ${cleanupErr.message}`);
          });
        }
        throw err;
      });
      seriesId = series.id;
    }
  }

  const now = nowIso();
  const created = sanitizeSession({
    id: `stb-${randomUUID()}`,
    title,
    intakeMode,
    seedIdea,
    universeId,
    seriesId,
    currentStep: STEP_IDS[0],
    steps: {},
    llm: input.llm || null,
    createdAt: now,
    updatedAt: now,
    // Import mode pre-fills SOME content before review — mark only the steps the
    // importer actually populates "ready" so the user reviews + locks those. The
    // importer (`analyzeImport` → `commitImport`) fills: the idea (universe +
    // series exist), the plot arc + seasons, the cast (canon characters), and the
    // issue split. It does NOT extract a universe aesthetic
    // (logline/premise/styleNotes/influences are never written) nor a reader map,
    // and production is the downstream render step. Those start "pending" so the
    // user generates them — leaving them "ready" showed an empty step under a
    // misleading "Ready" badge (issue #728). The default-pending fall-through in
    // sanitizeSteps covers every step omitted here.
    ...(intakeMode === 'import'
      ? { steps: Object.fromEntries(IMPORT_READY_STEPS.map((id) => [id, { status: 'ready' }])) }
      : {}),
  });
  await store().saveOne(created.id, created);
  announceSession(created.id);

  // Link the selected catalog ingredients to the new series via
  // catalog_ingredient_refs — the convergence contract's single data model.
  // Deliberately AFTER the session is saved and best-effort: the story is the
  // primary artifact, so a transient ref-insert failure must not reject the
  // create and orphan the just-minted universe/series (the link is recoverable
  // by re-picking ingredients). Role maps from type; unknown types → 'mentioned'.
  if (remixIngredients.length > 0) {
    await linkIngredientsToSeries(seriesId, remixIngredients)
      .then((linked) => console.log(`🔗 StoryBuilder: linked ${linked.length} catalog ingredient(s) to series ${seriesId}`))
      .catch((err) => console.error(`⚠️ StoryBuilder: failed to link catalog ingredients to series ${seriesId}: ${err.message}`));
  }
  return created;
}

export async function updateStorySession(id, patch = {}) {
  return store().queueRecordWrite(id, async () => {
    const cur = await store().loadOne(id);
    if (!cur || cur.deleted) throw storyError(`Story Builder session not found: ${id}`, ERR_NOT_FOUND);
    const next = sanitizeSession({
      ...cur,
      ...('title' in patch ? { title: patch.title } : {}),
      ...('seedIdea' in patch ? { seedIdea: patch.seedIdea } : {}),
      ...('currentStep' in patch ? { currentStep: patch.currentStep } : {}),
      // A merge moves the link; the route takes no ids.
      ...('universeId' in patch ? { universeId: patch.universeId } : {}),
      ...('seriesId' in patch ? { seriesId: patch.seriesId } : {}),
      ...('llm' in patch ? { llm: { ...(cur.llm || {}), ...(patch.llm || {}) } } : {}),
      updatedAt: nowIso(),
    });
    if (!next) throw storyError('Invalid session payload', ERR_VALIDATION);
    await saveSessionNow(next.id, next);
    return next;
  });
}

export async function deleteStorySession(id) {
  return store().queueRecordWrite(id, async () => {
    const cur = await store().loadOne(id);
    if (!cur || cur.deleted) throw storyError(`Story Builder session not found: ${id}`, ERR_NOT_FOUND);
    const now = nowIso();
    await saveSessionNow(id, { ...cur, deleted: true, deletedAt: now, updatedAt: now });
    return { id };
  });
}

/**
 * Set the wizard's current step.
 *
 * Advisory, not gated: a user may start from any point and work the steps out
 * of order (e.g. begin from a drafted comic script and backfill the idea / arc
 * afterward). The client surfaces "upstream not locked" / "stale" as warnings
 * (from the `staleSteps` array in the session view) rather than hard blocks.
 * The only enforcement that remains is at the generators themselves — a *locked*
 * underlying record (arc, readerMap, …) still refuses regeneration.
 */
export async function setCurrentStep(id, stepId) {
  if (!isValidStepId(stepId)) throw storyError(`Unknown step: ${stepId}`, ERR_VALIDATION);
  return updateStorySession(id, { currentStep: stepId });
}

// ── Per-issue locks (issues step loop) ────────────────────────────────────

export async function setIssueLock(id, issueId, locked) {
  if (!isStr(issueId) || !issueId) throw storyError('issueId is required', ERR_VALIDATION);
  return store().queueRecordWrite(id, async () => {
    const cur = await store().loadOne(id);
    if (!cur || cur.deleted) throw storyError(`Story Builder session not found: ${id}`, ERR_NOT_FOUND);
    const steps = { ...cur.steps };
    const issueLocks = { ...(steps.issues?.issueLocks || {}) };
    if (locked) issueLocks[issueId] = { locked: true, lockedAt: nowIso(), upstreamHash: null };
    else delete issueLocks[issueId];
    steps.issues = { ...steps.issues, issueLocks };
    const next = sanitizeSession({ ...cur, steps, updatedAt: nowIso() });
    await saveSessionNow(next.id, next);
    return next;
  });
}
