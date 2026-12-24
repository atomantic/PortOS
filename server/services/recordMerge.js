/**
 * Smart-merge engine for duplicate Universes and Series.
 *
 * "Merge" folds a LOSER record's unique data into a SURVIVOR, resolves
 * genuinely-conflicting scalar fields via a caller-supplied `fieldChoices` map
 * (the UI renders each conflict with InlineDiff and picks survivor|loser),
 * re-points the loser's children to the survivor, then tombstones the loser so
 * the deletion propagates to peers via the existing LWW + tombstone machinery.
 *
 * List-shaped fields are UNIONED (no data loss):
 *   - universe.categories  — variations deduped by id OR normalizeLabelKey(label)
 *   - universe.compositeSheets — by id OR label
 *   - universe.characters/places/objects — by name + aliases (the identity the
 *     importer uses); a matched entry fills its blanks from the loser's and
 *     unions imageRefs, aliases and reference sheets
 *   - universe.influences.{embrace,avoid} — case-insensitive dedupe
 *   - universe.styleReferences — by id; styleImageRefs — by filename
 *   - series.seasons — by season `number`
 *   - series.characterArcs — by character
 *   - imageRefs[] on matched variations/sheets — unioned so render history survives
 *
 * `dryRun: true` returns the proposed unioned record + the conflicting-field
 * list + a cascade summary WITHOUT writing — that's the preview the UI shows.
 *
 * Cascade ordering is load-bearing: re-point children BEFORE tombstoning the
 * loser, so nothing is orphaned and (for universes) the block-until-empty
 * delete guard doesn't trip.
 */

import {
  getUniverse, updateUniverse, deleteUniverse,
  normalizeLabelKey,
  VARIATIONS_PER_CATEGORY_MAX, COMPOSITE_SHEETS_MAX, INFLUENCES_PER_LIST_MAX, IMAGE_REFS_PER_ENTRY_MAX,
} from './universeBuilder.js';
import { BIBLE_KIND, sortKey } from '../lib/story/storyBible.js';
import { characterIdentityKey } from '../lib/characterEvolution.js';
import { findSameBibleEntry } from '../lib/story/storyBibleMerge.js';
import { BIBLE_LIMITS } from '../lib/bibleLimits.js';
import { STYLE_REFERENCES_MAX } from '../lib/universe/universeBibleLimits.js';
import { canonicalStringify, isEmptyScalar, isPlainObject } from '../lib/objects.js';
import { getSeries, updateSeries, deleteSeries, listSeries } from './pipeline/series.js';
import { reassignIssuesToSeries, recomputeIssueNumbersForSeries, listIssues } from './pipeline/issues.js';
import {
  findCollectionByUniverseId, findOrCreateUniverseCollection,
  findCollectionBySeriesId, findOrCreateSeriesCollection,
  bulkUpdateCollectionItems, deleteCollection,
} from './mediaCollections.js';
import { isStr } from '../lib/textUtils.js';
import { codedError } from '../lib/codedError.js';
import { countLinks, findLinks, moveLinks, moveSeriesToUniverse, replaceIds } from './recordMergeLinks.js';

// Own error code (both the universe-builder and pipeline routers map it to
// 400). get*() NOT_FOUND errors propagate with their own per-record codes,
// which each router already maps to 404.
export const ERR_VALIDATION = 'MERGE_VALIDATION';

// Raised when the cascade (re-point children → tombstone loser) partially
// completes: the survivor is already merged but one or more child re-points (or
// the issue reassign) failed, so the loser is intentionally left LIVE rather
// than tombstoned over un-moved children. The merge is resumable — re-running
// it converges cleanly because every step is idempotent: buildXUnion dedupes
// its list unions, the child re-point / issue-reassign only touch records still
// pointing at the loser, and the survivor write is a verbatim overwrite. Both
// routers map it to 409 and forward its `{ survivorId, loserId, failed }`
// context (via `buildCascadeContext`) so the UI can name which children stuck.
export const ERR_CASCADE = 'MERGE_CASCADE_INCOMPLETE';


// Build the resumable cascade error. `failed` is `[{ id, name, error, step? }]`.
const cascadeError = (kind, survivorId, loserId, failed) =>
  Object.assign(
    new Error(
      `${kind} merge could not complete: ${failed.length} cascade step(s) failed ` +
      `(${failed.map((f) => f.name || f.id).join(', ')}). The survivor already holds the ` +
      `merged data and the loser was left intact — resolve the failure and re-run the merge to finish.`,
    ),
    { code: ERR_CASCADE, survivorId, loserId, failed },
  );

// Extract the response `context` both routers forward for a cascade 409, so the
// shape stays identical across `universeBuilder.js` and `pipeline.js`.
export const buildCascadeContext = (err) =>
  err?.code === ERR_CASCADE
    ? { survivorId: err.survivorId, loserId: err.loserId, failed: err.failed }
    : undefined;

// ---- pure union helpers (exported for unit tests) ----

const lc = (s) => (typeof s === 'string' ? s.trim().toLowerCase() : '');

// Union two imageRefs arrays (survivor first), dedupe by value, cap to the
// per-entry limit keeping the newest tail (matches the sanitizer's policy).
const unionImageRefs = (a = [], b = []) => {
  const seen = new Set();
  const out = [];
  for (const ref of [...(Array.isArray(a) ? a : []), ...(Array.isArray(b) ? b : [])]) {
    const key = typeof ref === 'string' ? ref : JSON.stringify(ref);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(ref);
  }
  return out.length > IMAGE_REFS_PER_ENTRY_MAX ? out.slice(-IMAGE_REFS_PER_ENTRY_MAX) : out;
};

// Identity keys for a variation/sheet. Cross-install duplicates routinely
// carry DIFFERENT ids for the same conceptual entry (each install minted its
// own id), so id-only matching would leave obvious same-label dupes side by
// side after a merge. Match by id first, then fall back to normalized label
// (mirrors universeBuilderRefine.js's label-keyed merge). Returns both keys so
// the loser can match a survivor by either.
const entryIdKey = (e) => (e?.id ? `id:${e.id}` : null);
const entryLabelKey = (e) => {
  const norm = normalizeLabelKey(e?.label);
  return norm ? `label:${norm}` : null;
};

/**
 * Union two variation (or composite-sheet) arrays: survivor entries first,
 * loser-uniques appended; on identity match keep the survivor entry but union
 * its imageRefs. A loser entry matches a survivor by id OR by normalized label
 * (so cross-install entries with different ids but the same label still fold).
 * Caps to `max`.
 */
export const unionEntryList = (survivor = [], loser = [], max = VARIATIONS_PER_CATEGORY_MAX) => {
  const out = [];
  const byId = new Map();
  const byLabel = new Map();
  for (const e of Array.isArray(survivor) ? survivor : []) {
    const copy = { ...e };
    const idKey = entryIdKey(copy);
    const labelKey = entryLabelKey(copy);
    if (idKey) byId.set(idKey, copy);
    if (labelKey && !byLabel.has(labelKey)) byLabel.set(labelKey, copy);
    out.push(copy);
  }
  for (const e of Array.isArray(loser) ? loser : []) {
    const idKey = entryIdKey(e);
    const labelKey = entryLabelKey(e);
    const match = (idKey && byId.get(idKey)) || (labelKey && byLabel.get(labelKey));
    if (match) {
      match.imageRefs = unionImageRefs(match.imageRefs, e.imageRefs);
    } else if (out.length < max) {
      const copy = { ...e };
      out.push(copy);
      if (idKey) byId.set(idKey, copy);
      if (labelKey && !byLabel.has(labelKey)) byLabel.set(labelKey, copy);
    }
  }
  return out.slice(0, max);
};

/** Union two `categories` keyed maps. */
export const unionCategories = (survivor = {}, loser = {}) => {
  const out = {};
  const keys = new Set([...Object.keys(survivor || {}), ...Object.keys(loser || {})]);
  for (const key of keys) {
    const s = survivor?.[key];
    const l = loser?.[key];
    if (s && l) {
      out[key] = { ...s, variations: unionEntryList(s.variations, l.variations) };
    } else {
      out[key] = s || l;
    }
  }
  return out;
};

/** Union two `influences` objects ({embrace[],avoid[]}), case-insensitive dedupe. */
export const unionInfluences = (survivor = {}, loser = {}) => {
  const mergeList = (a = [], b = []) => {
    const seen = new Set();
    const out = [];
    for (const v of [...(Array.isArray(a) ? a : []), ...(Array.isArray(b) ? b : [])]) {
      const key = lc(v);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push(v);
      if (out.length >= INFLUENCES_PER_LIST_MAX) break;
    }
    return out;
  };
  return {
    embrace: mergeList(survivor?.embrace, loser?.embrace),
    avoid: mergeList(survivor?.avoid, loser?.avoid),
  };
};

const isBlank = (v) => isEmptyScalar(v) || (isPlainObject(v) && Object.values(v).every(isBlank));

// A lock and a render in flight belong to the entry they were set on.
const NOT_CARRIED = new Set(['locked', 'referenceSheetRequests']);

// A FableLoom scene names the outfit it shows, so each one stays, or its id leads to the same-named one that does.
const unionWardrobes = (survivor, loser, ids) => {
  const out = [...survivor];
  for (const outfit of loser) {
    const same = out.find(({ id, name }) => id === outfit.id || lc(name) === lc(outfit.name));
    if (!same) out.push(outfit);
    else if (same.id !== outfit.id) ids.set(outfit.id, same.id);
  }
  return out.slice(0, BIBLE_LIMITS.WARDROBES_PER_CHARACTER_MAX);
};

/**
 * Union two canon lists of one `kind`. Both sides are the user's work, so unlike the prose extractor's
 * merge every blank field of a matched survivor entry is filled, also on a locked one, and pictures,
 * sheets, outfits and names of both are kept. Where both hold a different text the survivor's stays.
 * `ids` receives the id of each folded entry and outfit with the id of the one that stands for it now.
 */
const unionCanon = (survivor, loser, kind, ids) => {
  const out = (Array.isArray(survivor) ? survivor : []).map((entry) => ({ ...entry }));
  for (const entry of Array.isArray(loser) ? loser : []) {
    const match = findSameBibleEntry(out, entry, kind);
    if (!match) {
      if (out.length < BIBLE_LIMITS.ENTRIES_PER_BIBLE_MAX) out.push({ ...entry });
      continue;
    }
    if (entry.id && !out.some(({ id }) => id === entry.id)) ids.set(entry.id, match.id);
    if (entry.wardrobes?.length && match.wardrobes?.length) match.wardrobes = unionWardrobes(match.wardrobes, entry.wardrobes, ids);
    for (const [key, value] of Object.entries(entry)) {
      if (!NOT_CARRIED.has(key) && isBlank(match[key]) && !isBlank(value)) match[key] = value;
    }
    if (entry.imageRefs?.length) match.imageRefs = unionImageRefs(entry.imageRefs, match.imageRefs);
    if (entry.referenceSheets) match.referenceSheets = { ...entry.referenceSheets, ...match.referenceSheets };
    if (kind !== BIBLE_KIND.PLACE) {
      const known = new Set([lc(match.name)]);
      match.aliases = [...(match.aliases || []), entry.name, ...(entry.aliases || [])]
        .filter((name) => lc(name) && !known.has(lc(name)) && known.add(lc(name)));
    }
  }
  const keyOf = sortKey(kind);
  return out.sort((a, b) => keyOf(a).localeCompare(keyOf(b)));
};

// Union series seasons by `number`: survivor seasons first; loser seasons whose
// number isn't already present get appended. On a number collision the loser
// season is NOT dropped — its non-empty fields gap-fill the survivor season (the
// survivor wins real conflicts) so a colliding season's summary/episodes/cover
// can't be silently lost when the loser series is tombstoned. Seasons are
// cloned so the gap-fill never mutates the input survivor record.
const unionSeasons = (survivor = [], loser = []) => {
  const out = [];
  const byNumber = new Map();
  for (const s of Array.isArray(survivor) ? survivor : []) {
    const clone = (s && typeof s === 'object') ? { ...s } : s;
    out.push(clone);
    if (Number.isFinite(clone?.number)) byNumber.set(clone.number, clone);
  }
  for (const l of Array.isArray(loser) ? loser : []) {
    if (Number.isFinite(l?.number) && byNumber.has(l.number)) {
      const sv = byNumber.get(l.number);
      if (sv && typeof sv === 'object' && l && typeof l === 'object') {
        for (const [k, v] of Object.entries(l)) {
          if (k === 'number') continue;
          if (isEmptyScalar(sv[k]) && !isEmptyScalar(v)) sv[k] = v;
        }
      }
      continue;
    }
    out.push(l);
    if (Number.isFinite(l?.number)) byNumber.set(l.number, l);
  }
  return out;
};

// Union the arcs of the characters: a character with one on both sides keeps the survivor's, with its blanks filled.
const unionCharacterArcs = (survivor = [], loser = []) => {
  const keyOf = (arc) => characterIdentityKey(arc.characterId, arc.characterName);
  const own = new Map((survivor || []).map((arc) => [keyOf(arc), arc]));
  for (const arc of loser || []) {
    const kept = own.get(keyOf(arc));
    own.set(keyOf(arc), kept ? { ...kept, ...Object.fromEntries(Object.entries(arc).filter(([key]) => isEmptyScalar(kept[key]))) } : arc);
  }
  return [...own.values()];
};

/**
 * Resolve a set of scalar fields between survivor + loser.
 * Returns `{ values, conflicts, autoResolved }`:
 *   - conflicts: both sides non-empty AND differ → caller must supply a choice.
 *   - autoResolved: only one side non-empty → take it (no prompt needed).
 *   - equal / both-empty → survivor value, silently.
 * `fieldChoices` is `{ [field]: 'survivor' | 'loser' }`.
 * `fieldOverrides` is `{ [field]: any }` — if a field appears here, the value
 * is taken verbatim and the survivor/loser binary is ignored (used by the
 * AI-merge flow which produces a unified third option, editable by the user).
 * Overrides skip the conflict gate even when both sides differ, so an explicit
 * AI/user-edited value flows through without a redundant 'survivor'|'loser'
 * choice.
 */
const resolveScalars = (fields, survivor, loser, fieldChoices = {}, fieldOverrides = {}) => {
  const values = {};
  const conflicts = [];
  const autoResolved = [];
  for (const field of fields) {
    const sv = survivor[field];
    const lv = loser[field];
    // Explicit override wins outright. Use Object.prototype.hasOwnProperty so
    // an empty-string override (user cleared the AI-merged value to mean
    // "blank this field") is honored instead of falling through to the
    // survivor/loser picker.
    if (Object.hasOwn(fieldOverrides, field)) {
      values[field] = fieldOverrides[field];
      continue;
    }
    const sEmpty = isEmptyScalar(sv);
    const lEmpty = isEmptyScalar(lv);
    if (sEmpty && lEmpty) { values[field] = sv ?? lv ?? ''; continue; }
    if (sEmpty !== lEmpty) {
      values[field] = sEmpty ? lv : sv;
      if (sEmpty) autoResolved.push({ field, from: 'loser' });
      continue;
    }
    // Both non-empty. Compare with canonicalStringify (sorted-key) so an
    // object-valued scalar like `series.arc` doesn't surface a false conflict
    // when both sides are semantically identical but key-ordered differently.
    if (canonicalStringify(sv) === canonicalStringify(lv)) { values[field] = sv; continue; }
    const choice = fieldChoices[field];
    if (choice === 'loser') values[field] = lv;
    else if (choice === 'survivor') values[field] = sv;
    else { conflicts.push({ field, survivorValue: sv, loserValue: lv }); values[field] = sv; }
  }
  return { values, conflicts, autoResolved };
};

const UNIVERSE_SCALARS = ['name', 'starterPrompt', 'logline', 'premise', 'styleNotes', 'visualProfile', 'factual'];
const SERIES_SCALARS = [
  'name', 'logline', 'premise', 'styleNotes', 'styleGuide', 'titleLogo', 'author',
  'stylePromptOverride', 'stylePromptOverrideMode', 'targetFormat', 'issueCountTarget', 'arc',
  // Preserve a Writers Room promotion link: if only the loser is linked it must
  // be carried to the survivor (else the link is lost when the loser is
  // tombstoned); if both are linked differently it's surfaced as a conflict.
  'writersRoomWorkId',
];

// Maps of settings: the survivor's own entries win, the loser's fill the gaps.
const SERIES_SETTINGS = ['exportSettings', 'editorialCheckConfig', 'severityWeights', 'blockingSeverities'];

// ---- union summary (preview only) ----
//
// List-shaped fields are unioned (no data loss) rather than surfaced as
// survivor/loser conflicts — but that combine is otherwise invisible in the
// merge modal. These helpers build a per-field summary the preview renders so
// the user can SEE what's being folded together. `survivor` = entries kept
// from the survivor, `added` = entries the folded copy contributed beyond
// those (after dedupe), so `survivor + added === merged` always holds.
const listLen = (a) => (Array.isArray(a) ? a.length : 0);
// Categories are a keyed map of buckets; count the variations across all
// buckets (the actual unioned leaf entries), not the bucket keys.
const categoryVariationCount = (cats) =>
  Object.values(cats && typeof cats === 'object' ? cats : {})
    .reduce((n, b) => n + listLen(b?.variations), 0);

const summaryRow = (field, survivorCount, mergedCount) => ({
  field,
  survivor: survivorCount,
  merged: mergedCount,
  added: Math.max(0, mergedCount - survivorCount),
});
const listRow = (field, survivorList, mergedList) => summaryRow(field, listLen(survivorList), listLen(mergedList));

// `record` is the already-unioned result, so the loser's net contribution is
// derived as `merged - survivor` (post-dedupe) rather than from the raw loser —
// that's why these take only (survivor, record).
/** Per-list-field combine summary for a universe merge preview. */
export const summarizeUniverseUnion = (survivor, record) => [
  listRow('Style prompt (embrace)', survivor.influences?.embrace, record.influences?.embrace),
  listRow('Negative prompt (avoid)', survivor.influences?.avoid, record.influences?.avoid),
  summaryRow('Categories', categoryVariationCount(survivor.categories), categoryVariationCount(record.categories)),
  listRow('Composite sheets', survivor.compositeSheets, record.compositeSheets),
  listRow('Art references', survivor.styleReferences, record.styleReferences),
  listRow('Characters', survivor.characters, record.characters),
  listRow('Places', survivor.places, record.places),
  listRow('Objects', survivor.objects, record.objects),
].filter((r) => r.merged > 0);

/** Per-list-field combine summary for a series merge preview. */
export const summarizeSeriesUnion = (survivor, record) => [
  listRow('Seasons', survivor.seasons, record.seasons),
  listRow('Character arcs', survivor.characterArcs, record.characterArcs),
].filter((r) => r.merged > 0);

/**
 * Build the unioned universe patch + conflict report from survivor + loser. `canonIds` maps the id of
 * every folded canon entry to the kept one, for the records that name it.
 */
export const buildUniverseUnion = (survivor, loser, fieldChoices = {}, fieldOverrides = {}) => {
  // Stored only when true, so its absence is an answer (fictional) and not a blank to fill.
  const [kept, folded] = [survivor, loser].map((side) => ({ ...side, factual: side.factual === true }));
  const { values, conflicts, autoResolved } = resolveScalars(UNIVERSE_SCALARS, kept, folded, fieldChoices, fieldOverrides);
  const canonIds = new Map();
  const canon = {
    characters: unionCanon(survivor.characters, loser.characters, BIBLE_KIND.CHARACTER, canonIds),
    places: unionCanon(survivor.places, loser.places, BIBLE_KIND.PLACE, canonIds),
    objects: unionCanon(survivor.objects, loser.objects, BIBLE_KIND.OBJECT, canonIds),
  };
  const record = {
    ...values,
    categories: unionCategories(survivor.categories, loser.categories),
    compositeSheets: unionEntryList(survivor.compositeSheets, loser.compositeSheets, COMPOSITE_SHEETS_MAX),
    influences: unionInfluences(survivor.influences, loser.influences),
    // A link, not text: the survivor's board stays, and only a survivor without one takes the loser's.
    moodBoardId: survivor.moodBoardId || loser.moodBoardId,
    styleReferences: unionEntryList(survivor.styleReferences, loser.styleReferences, STYLE_REFERENCES_MAX),
    // The last one is the universe's current picture, so the survivor's come last.
    styleImageRefs: unionImageRefs(loser.styleImageRefs, survivor.styleImageRefs),
    // The entries name each other: relationships, and objects with their owner.
    ...replaceIds(canon, canonIds),
  };
  return { record, conflicts, autoResolved, unionSummary: summarizeUniverseUnion(survivor, record), canonIds };
};

/** Build the unioned series patch + conflict report from survivor + loser. */
export const buildSeriesUnion = (survivor, loser, fieldChoices = {}, fieldOverrides = {}) => {
  const { values, conflicts, autoResolved } = resolveScalars(SERIES_SCALARS, survivor, loser, fieldChoices, fieldOverrides);
  const record = {
    ...values,
    seasons: unionSeasons(survivor.seasons, loser.seasons),
    characterArcs: unionCharacterArcs(survivor.characterArcs, loser.characterArcs),
    // The author record goes with the byline.
    authorId: [survivor, loser].find((side) => side.author === values.author && side.authorId)?.authorId ?? null,
    // The check runs against the reference it was switched on for.
    ...(survivor.factReference ? {} : { factReference: loser.factReference, factCritical: survivor.factCritical === true || loser.factCritical === true }),
    primaryManuscriptType: survivor.primaryManuscriptType || loser.primaryManuscriptType,
    ...Object.fromEntries(SERIES_SETTINGS.map((field) => [field, { ...loser[field], ...survivor[field] }])),
  };
  return { record, conflicts, autoResolved, unionSummary: summarizeSeriesUnion(survivor, record) };
};

const requireResolved = (conflicts) => {
  if (conflicts.length > 0) {
    throw codedError(
      `Unresolved conflicting field(s): ${conflicts.map((c) => c.field).join(', ')}`,
      ERR_VALIDATION,
    );
  }
};

// ---- universe merge ----

/**
 * Merge two duplicate universes. `dryRun` returns a preview without writing.
 * On execute: writes the unioned survivor, re-points the loser's child series, the
 * other records that name it or its canon entries (recordMergeLinks.js), its media
 * collection and its catalog links, then tombstones the loser. A loser whose
 * deletion would be refused is refused before the first write.
 */
export async function mergeUniverses(survivorId, loserId, fieldChoices = {}, { dryRun = false, fieldOverrides = {} } = {}) {
  if (!survivorId || !loserId || survivorId === loserId) {
    throw codedError('survivorId and loserId must be distinct', ERR_VALIDATION);
  }
  const survivor = await getUniverse(survivorId);
  const loser = await getUniverse(loserId);

  const { record, conflicts, autoResolved, unionSummary, canonIds } = buildUniverseUnion(survivor, loser, fieldChoices, fieldOverrides);

  // Cascade preview: which series and other records re-point, how many collection items fold.
  const childSeries = (await listSeries()).filter((s) => s.universeId === loserId);
  const loserCollection = await findCollectionByUniverseId(loserId);
  const links = await findLinks('universe', loserId);
  const cascade = {
    seriesToRepoint: childSeries.map((s) => ({ id: s.id, name: s.name })),
    linkedRecords: countLinks(links),
    loserCollectionItemCount: loserCollection ? (loserCollection.items || []).length : 0,
  };

  if (dryRun) {
    return { survivorId, loserId, preview: { ...survivor, ...record }, conflicts, autoResolved, unionSummary, cascade };
  }
  requireResolved(conflicts);

  // Whatever would refuse the loser's deletion refuses here, while nothing is written yet.
  const { moveUniversePrimitives } = await import('./catalog/catalogPrimitives.js');
  await moveUniversePrimitives(loserId, survivorId, { rehearse: true });

  // 1. Write the unioned survivor (mutator form bypasses the literal-patch
  //    imageRef / reference-sheet preservation guards — our union already has
  //    the merged refs and must win verbatim).
  await updateUniverse(survivorId, () => record);

  // 2. Re-point child series to the survivor BEFORE tombstoning the loser, so
  //    the block-until-empty delete guard doesn't trip and nothing is orphaned.
  //    The cascade has no transaction, so a single child's failure must not
  //    strand the whole merge mid-loop with no cleanup: collect per-child
  //    failures and keep going so every child that CAN move, moves. If any
  //    failed, abort BEFORE the tombstone — the loser still has live children,
  //    so deleting it would trip the block-until-empty guard anyway — and
  //    surface a resumable cascade error (the survivor already holds the union;
  //    re-running re-points only the children still under the loser, then
  //    tombstones). Best-effort-tombstoning instead would orphan those children.
  const repointFailed = [];
  for (const s of childSeries) {
    await moveSeriesToUniverse(s.id, survivorId, canonIds)
      .catch((err) => repointFailed.push({ id: s.id, name: s.name, error: err?.message || String(err) }));
  }
  // The other records that name the universe: a link to the tombstone would be lost.
  repointFailed.push(...await moveLinks(links, survivorId, canonIds));
  if (repointFailed.length > 0) {
    throw cascadeError('Universe', survivorId, loserId, repointFailed);
  }

  // 3. Fold the loser's auto-collection into the survivor's. The deterministic
  //    id `uc-<survivorId>` is already taken, so items are folded (not renamed)
  //    then the loser's now-empty bucket is tombstoned.
  if (loserCollection && (loserCollection.items || []).length > 0) {
    const survivorCollection = await findOrCreateUniverseCollection({ universeId: survivorId, universeName: record.name || survivor.name });
    await bulkUpdateCollectionItems(survivorCollection.id, {
      add: loserCollection.items.map((it) => ({ kind: it.kind, ref: it.ref })),
    });
  }
  if (loserCollection) {
    await deleteCollection(loserCollection.id).catch((err) => {
      console.error(`❌ mergeUniverses: deleting loser collection ${loserCollection.id} failed: ${err?.message || err}`);
    });
  }

  // 4. Move the catalog links, then tombstone the loser (children re-pointed → guard passes).
  await moveUniversePrimitives(loserId, survivorId);
  await deleteUniverse(loserId);

  console.log(`🧬 mergeUniverses: folded ${loserId} into ${survivorId} (${cascade.seriesToRepoint.length} series and ${links.length} other records re-pointed, ${cascade.loserCollectionItemCount} collection items)`);
  return { survivorId, loserId, merged: true, cascade };
}

// ---- series merge ----

/**
 * Merge two duplicate series (must be in the same universe — the caller scopes
 * candidates that way). `dryRun` returns a preview without writing. On execute:
 * writes the unioned survivor, re-points the loser's issues, the other records
 * that name it (recordMergeLinks.js) + media collection, then tombstones the loser.
 */
export async function mergeSeries(survivorId, loserId, fieldChoices = {}, { dryRun = false, fieldOverrides = {} } = {}) {
  if (!survivorId || !loserId || survivorId === loserId) {
    throw codedError('survivorId and loserId must be distinct', ERR_VALIDATION);
  }
  const survivor = await getSeries(survivorId);
  const loser = await getSeries(loserId);
  const survivorUniverseId = survivor.universeId || null;
  const loserUniverseId = loser.universeId || null;
  if (!survivorUniverseId || !loserUniverseId) {
    // Orphan series are surfaced separately as "never merged"; merging two
    // unrelated orphans (both universeId null) would fold issues/collections
    // across unrelated works. Require linking into a universe first.
    throw codedError('Orphan series (no universe) cannot be merged — link them into a universe first', ERR_VALIDATION);
  }
  if (survivorUniverseId !== loserUniverseId) {
    throw codedError('Series can only be merged within the same universe', ERR_VALIDATION);
  }

  const { record, conflicts, autoResolved, unionSummary } = buildSeriesUnion(survivor, loser, fieldChoices, fieldOverrides);

  const loserCollection = await findCollectionBySeriesId(loserId);
  // Issues are reassigned to the survivor, keeping their season grouping where
  // the loser's season maps to a survivor season of the same number; count for
  // the preview.
  const loserIssues = await listIssues({ seriesId: loserId });
  const links = await findLinks('series', loserId);
  const cascade = {
    issuesToRepoint: loserIssues.length,
    linkedRecords: countLinks(links),
    loserCollectionItemCount: loserCollection ? (loserCollection.items || []).length : 0,
  };

  if (dryRun) {
    return { survivorId, loserId, preview: { ...survivor, ...record }, conflicts, autoResolved, unionSummary, cascade };
  }
  requireResolved(conflicts);

  // 1. Write the unioned survivor. Capture the PERSISTED record — `updateSeries`
  //    runs `sanitizeSeasonList` (which caps at SEASONS_PER_SERIES_MAX), so the
  //    saved seasons can differ from the in-memory union; the season map below
  //    must pair against what actually landed on disk.
  const persistedSurvivor = await updateSeries(survivorId, record);

  // 2. Re-point the loser's issues to the survivor before tombstone, preserving
  //    season grouping. The persisted survivor carries a season for every loser
  //    season number that survived the union (a number collision gap-fills the
  //    survivor's same-number season; a non-colliding loser season is appended
  //    verbatim), so pair each loser season to the survivor season sharing its
  //    number. An issue whose loser season has no number, or maps to a season
  //    that didn't persist (e.g. dropped at the season cap), lands un-grouped —
  //    the map only ever holds ids that exist on the saved survivor.
  if (loserIssues.length > 0) {
    const survivorSeasonIdByNumber = new Map(
      (persistedSurvivor.seasons || [])
        .filter((s) => Number.isFinite(s?.number) && isStr(s?.id))
        .map((s) => [s.number, s.id]),
    );
    const seasonIdMap = {};
    for (const ls of loser.seasons || []) {
      if (!isStr(ls?.id) || !Number.isFinite(ls?.number)) continue;
      const survivorSeasonId = survivorSeasonIdByNumber.get(ls.number);
      if (survivorSeasonId) seasonIdMap[ls.id] = survivorSeasonId;
    }
    // The reassign moves the loser's issues onto the survivor and renumbers the
    // combined set. Its per-issue saves are NOT atomic, so a failure can leave
    // some issues already moved (and the survivor's numbering half-applied).
    // Abort BEFORE the tombstone — deleting the loser now would orphan any
    // un-moved issues — and surface a resumable cascade error: re-running moves
    // whatever issues are still under the loser. Step 2.5 below repairs the
    // survivor's numbering even when the partial move left zero issues to re-run.
    await reassignIssuesToSeries(loserId, survivorId, { seasonIdMap }).catch((err) => {
      throw cascadeError('Series', survivorId, loserId,
        [{ id: loserId, name: loser.name, error: err?.message || String(err), step: 'reassign-issues' }]);
    });
  }

  // 2.5. Repair the survivor's issue numbering before tombstoning. This is a
  //      no-op on the happy path (the reassign already renumbered), but a prior
  //      cascade that failed AFTER moving issues but BEFORE finishing the
  //      survivor renumber leaves zero loser issues to re-run — so the renumber
  //      above never fires on retry. Running it unconditionally here is
  //      idempotent (it skips the write when numbering is already contiguous)
  //      and closes that resumability gap.
  await recomputeIssueNumbersForSeries(survivorId);

  // 2.6. The other records that name the series: a link to the tombstone would be lost.
  const repointFailed = await moveLinks(links, survivorId);
  // Canon that the folded series introduced is the kept one's now, so its Autopilot may still unlock it.
  await updateUniverse(survivorUniverseId, ({ characters, places, objects }) => {
    const canon = { characters, places, objects };
    const moved = replaceIds(canon, new Map([[loserId, survivorId]]));
    return moved === canon ? null : moved;
  }).catch((err) => err?.code !== 'NOT_FOUND' && repointFailed.push({ id: survivorUniverseId, name: 'Canon of the universe', error: err?.message || String(err) }));
  if (repointFailed.length > 0) throw cascadeError('Series', survivorId, loserId, repointFailed);

  // 3. Fold the loser's series-collection into the survivor's, then tombstone it.
  if (loserCollection && (loserCollection.items || []).length > 0) {
    const survivorCollection = await findOrCreateSeriesCollection({ seriesId: survivorId, seriesName: record.name || survivor.name });
    await bulkUpdateCollectionItems(survivorCollection.id, {
      add: loserCollection.items.map((it) => ({ kind: it.kind, ref: it.ref })),
    });
  }
  if (loserCollection) {
    await deleteCollection(loserCollection.id).catch((err) => {
      console.error(`❌ mergeSeries: deleting loser collection ${loserCollection.id} failed: ${err?.message || err}`);
    });
  }

  // 4. Tombstone the loser.
  await deleteSeries(loserId);

  console.log(`🧬 mergeSeries: folded ${loserId} into ${survivorId} (${cascade.issuesToRepoint} issues and ${links.length} other records re-pointed, ${cascade.loserCollectionItemCount} collection items)`);
  return { survivorId, loserId, merged: true, cascade };
}
