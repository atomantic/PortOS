/**
 * Pipeline — Series record sanitizer, constants, and storage facade.
 *
 * Extracted from `series.js` (#21780) so CRUD, field-level mutations, and
 * federation sync share one sanitizer and store facade without cycles.
 */

import { getSeriesStore } from './seriesStore/store.js';
import { sanitizeArc, sanitizeSeasonList } from '../../lib/story/storyArc.js';
import { sanitizeCharacterArcList } from '../../lib/seriesCharacterArc.js';
import { sanitizeStyleGuide } from '../../lib/styleGuide.js';
import { sanitizeProseExportSettings } from '../../lib/proseExportSettings.js';
import { LOGLINE_MAX, PREMISE_MAX, STYLE_NOTES_MAX } from '../../lib/universe/universeBibleLimits.js';
import { TITLE_LOGO_MAX } from '../../lib/story/storyArcLimits.js';
import { sanitizeSeverityWeights, sanitizeBlockingSeverities } from '../../lib/editorial/severityConfig.js';
import { sanitizeOrigin } from '../../lib/sharingOrigin.js';
import { sanitizeSoftDeleteFields } from '../../lib/syncWire.js';
import { persistedRenderPinFields } from '../../lib/renderTargets.js';
import { isStr, trimTo } from '../../lib/textUtils.js';
import {
  SERIES_NAME_MAX as NAME_MAX,
  FACT_REFERENCE_MAX,
  STYLE_PROMPT_OVERRIDE_MAX,
  STYLE_PROMPT_OVERRIDE_MODES,
  STYLE_PROMPT_OVERRIDE_MODE_DEFAULT,
  AUTHOR_MAX,
  AUTHOR_ID_MAX,
  UNIVERSE_ID_MAX,
  WRITERS_ROOM_WORK_ID_MAX,
  TARGET_FORMATS,
  ISSUE_COUNT_TARGET_MAX,
  MANUSCRIPT_TYPES,
  LOCKABLE_STAGES,
  ARC_LOCKABLE_FIELDS,
} from '../../lib/pipeline/pipelineSeriesConfig.js';
import { sanitizeAutopilot } from './seriesAutopilotSanitize.js';
import { codedErrorFor } from '../../lib/codedError.js';

export const ERR_NOT_FOUND = 'PIPELINE_SERIES_NOT_FOUND';
export const ERR_VALIDATION = 'PIPELINE_SERIES_VALIDATION';
export const ERR_DUPLICATE = 'PIPELINE_SERIES_DUPLICATE';
// Carries its HTTP status, so a route in any area answers it correctly.
export const seriesError = codedErrorFor({
  [ERR_NOT_FOUND]: 404,
  [ERR_VALIDATION]: 400,
  [ERR_DUPLICATE]: 409,
  PIPELINE_SEASON_NOT_FOUND: 404,
});

export const SERIES_ID_RE = /^ser-[A-Za-z0-9-]+$/;

// Derived cover thumbnail — the filename of a rendered volume/issue cover,
// stamped by seriesCoverImage.refreshSeriesCoverImage so the pipeline series
// list can show a thumbnail (like the universe reference image) without
// scanning every issue at read time. Server-set/derived only — never accepted
// from a route body. Sized to RENDER_FILENAME_MAX (renderSlot.js).
export const COVER_IMAGE_MAX = 500;

// Per-series editorial-check config overrides (#1591). Shape:
//   { [checkId]: { [configKey]: number|string|boolean } }
// Each entry overrides the GLOBAL per-check config (settings.pipelineEditorialChecks)
// for THIS series only — the runner overlays it via `applySeriesCheckConfig`, then
// re-validates the merged blob through the check's own Zod `configSchema`, so a
// malformed/out-of-range value is dropped at run time and can't corrupt a pass.
// This sanitizer therefore only bounds the WIRE shape: a plain object-of-objects
// with primitive leaves, size-capped against a hand-edited/older-peer file. Always
// present (empty `{}` when a series tunes nothing) — mirroring factReference/
// styleGuide — so an explicit clear (`{}`) propagates between v8 peers via LWW
// while a behind-sender that OMITS the key is preserved by
// `preserveAbsentAdditiveFields` (see ADDITIVE_SERIES_FIELDS). The v8
// `pipelineSeries` gate stops a ≤v7 peer from strip-then-LWW-ing the field.
const ECC_MAX_CHECKS = 200;
const ECC_MAX_KEYS_PER_CHECK = 40;
const ECC_CHECK_ID_MAX = 120;
const ECC_STRING_MAX = 1000;

const sanitizeCheckConfigOverride = (raw) => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  for (const [key, value] of Object.entries(raw)) {
    if (Object.keys(out).length >= ECC_MAX_KEYS_PER_CHECK) break;
    if (typeof key !== 'string' || !key) continue;
    if (typeof value === 'number' && Number.isFinite(value)) out[key] = value;
    else if (typeof value === 'boolean') out[key] = value;
    else if (typeof value === 'string') out[key] = value.slice(0, ECC_STRING_MAX);
    // null/object/array leaves are dropped — config fields are primitives.
  }
  return Object.keys(out).length ? out : null;
};

const sanitizeEditorialCheckConfig = (raw) => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [checkId, override] of Object.entries(raw)) {
    if (Object.keys(out).length >= ECC_MAX_CHECKS) break;
    if (typeof checkId !== 'string' || !checkId || checkId.length > ECC_CHECK_ID_MAX) continue;
    const clean = sanitizeCheckConfigOverride(override);
    if (clean) out[checkId] = clean;
  }
  return out;
};

const sanitizeSeriesLocked = (raw = {}) => {
  if (!raw || typeof raw !== 'object') return {};
  const out = {};
  for (const key of LOCKABLE_STAGES) {
    if (raw[key] === true) out[key] = true;
  }
  if (raw.arcFields && typeof raw.arcFields === 'object') {
    const arcFields = {};
    for (const k of ARC_LOCKABLE_FIELDS) {
      if (raw.arcFields[k] === true) arcFields[k] = true;
    }
    if (Object.keys(arcFields).length > 0) out.arcFields = arcFields;
  }
  return out;
};

export const sanitizeSeries = (raw) => {
  if (!raw || typeof raw !== 'object') return null;
  if (!isStr(raw.id) || !raw.id) return null;
  const name = trimTo(raw.name, NAME_MAX);
  if (!name) return null;
  const targetFormat = TARGET_FORMATS.includes(raw.targetFormat) ? raw.targetFormat : 'comic+tv';
  const issueCountTarget = Number.isFinite(raw.issueCountTarget)
    ? Math.max(0, Math.min(ISSUE_COUNT_TARGET_MAX, Math.floor(raw.issueCountTarget)))
    : 0;
  const llm = raw.llm && typeof raw.llm === 'object'
    ? {
      provider: trimTo(raw.llm.provider, 200) || null,
      model: trimTo(raw.llm.model, 200) || null,
    }
    : { provider: null, model: null };
  const createdAt = isStr(raw.createdAt) ? raw.createdAt : new Date().toISOString();
  const updatedAt = isStr(raw.updatedAt) ? raw.updatedAt : createdAt;
  const autopilot = sanitizeAutopilot(raw.autopilot);
  const editorialCheckConfig = sanitizeEditorialCheckConfig(raw.editorialCheckConfig);
  // Per-series autopilot severity config (#1616). Both default to `{}` (tunes
  // nothing → frozen defaults apply via mergeSeverityWeights/resolveBlockingSet),
  // mirroring editorialCheckConfig — so a clear propagates between v9 peers and a
  // behind-sender's omission is preserved (see ADDITIVE_SERIES_FIELDS).
  const severityWeights = sanitizeSeverityWeights(raw.severityWeights);
  const blockingSeverities = sanitizeBlockingSeverities(raw.blockingSeverities);
  return {
    id: raw.id,
    name,
    logline: trimTo(raw.logline, LOGLINE_MAX),
    premise: trimTo(raw.premise, PREMISE_MAX),
    universeId: trimTo(raw.universeId, UNIVERSE_ID_MAX) || null,
    // Bidirectional link to a Writers Room work (item 6 of the DRY
    // unification). Set by the "Promote to pipeline" flow; never auto-cleared.
    writersRoomWorkId: trimTo(raw.writersRoomWorkId, WRITERS_ROOM_WORK_ID_MAX) || null,
    // Phase 2 of Story Arc Planning: optional multi-season story spine + the
    // ordered season list. Both default to empty so existing series.json
    // files migrate forward without a writer pass — first save backfills.
    arc: sanitizeArc(raw.arc),
    seasons: sanitizeSeasonList(raw.seasons),
    // Per-character story arcs (#1293) — each cast member's want/need, start →
    // end transformation, and explicit transition beats. Defaults to [] so
    // existing series.json files (which predate this field) migrate forward
    // without a writer pass — first save backfills. Wire-gated (pipelineSeries
    // schema v6) so a characterArcs-unaware peer can't strip-then-LWW the loss.
    characterArcs: sanitizeCharacterArcList(raw.characterArcs),
    locked: sanitizeSeriesLocked(raw.locked),
    styleNotes: trimTo(raw.styleNotes, STYLE_NOTES_MAX),
    // Fact-checking opt-in (#1588). When true (and a non-empty `factReference`
    // is supplied), the gated `research.fact-accuracy` editorial check runs so
    // it never fires on pure fantasy. Defaults to false — existing series.json
    // files (which predate these fields) migrate forward without a writer pass;
    // first save backfills both. Wire-gated (pipelineSeries schema v7) so a
    // factReference-unaware peer can't strip-then-LWW the loss back.
    factCritical: raw.factCritical === true,
    factReference: trimTo(raw.factReference, FACT_REFERENCE_MAX),
    // Per-series house style (tense/POV/audience/rating/reading-level/tone/
    // conventions). Structured companion to the free-text styleNotes above;
    // sanitizeStyleGuide returns null when empty so existing series.json files
    // (which predate this field) migrate forward without a writer pass.
    styleGuide: sanitizeStyleGuide(raw.styleGuide),
    // Per-series prose-export settings (#2181) — trim size, interior font, and
    // title-page fields for the compiled-manuscript / ePub / print-interior-PDF
    // exports. `sanitizeProseExportSettings` returns null when nothing is set so
    // existing series.json files (which predate this field) migrate forward
    // without a writer pass; first save backfills. Additive + gracefully
    // degrading (a pre-feature peer's sanitizeSeries drops it), wire-gated at
    // pipelineSeries v12 so an older peer can't strip-then-LWW it back.
    exportSettings: sanitizeProseExportSettings(raw.exportSettings),
    titleLogo: trimTo(raw.titleLogo, TITLE_LOGO_MAX),
    // Derived cover thumbnail filename (a rendered volume/issue cover). Stamped
    // by the cover filename hooks + the one-time boot backfill via
    // setSeriesCoverImage; null until a cover renders. Additive + gracefully
    // degrading (a pre-feature peer's sanitizeSeries drops it), but wire-gated
    // (pipelineSeries schema v5) so an older peer can't strip-then-LWW the
    // pointer back onto a newer peer.
    coverImage: trimTo(raw.coverImage, COVER_IMAGE_MAX) || null,
    author: trimTo(raw.author, AUTHOR_MAX),
    authorId: trimTo(raw.authorId, AUTHOR_ID_MAX) || null,
    // Per-series override that prepends ahead of the linked universe's
    // stylePrompt during image-gen composition. Lets a single series in a
    // shared universe deviate slightly (e.g. a noir spin-off) without
    // forking the universe. Empty string = no override; fall through to
    // universe-only style.
    stylePromptOverride: trimTo(raw.stylePromptOverride, STYLE_PROMPT_OVERRIDE_MAX),
    stylePromptOverrideMode: STYLE_PROMPT_OVERRIDE_MODES.includes(raw.stylePromptOverrideMode)
      ? raw.stylePromptOverrideMode
      : STYLE_PROMPT_OVERRIDE_MODE_DEFAULT,
    targetFormat,
    // The format this series is finalized in first (source of truth for the
    // other two). `null` until the author picks one in the bible. Validated
    // against the stage-id list so a stale/hand-edited value can't smuggle in
    // a non-manuscript stage.
    primaryManuscriptType: MANUSCRIPT_TYPES.includes(raw.primaryManuscriptType)
      ? raw.primaryManuscriptType
      : null,
    issueCountTarget,
    llm,
    // Per-record render pin (#3231 Phase 3) — this series' default image
    // backend + cloud model for pipeline visual renders (storyboards, comic
    // pages, covers). Persisted only when set so existing series keep their
    // on-disk shape. WIRE-LOCAL (an install-capability choice — the peer may
    // not have the pinned backend configured): sanitizeRecordForWire strips
    // the pair and ADDITIVE_SERIES_FIELDS preserves the local values on
    // merge — no pipelineSeries schema-version bump needed.
    ...persistedRenderPinFields(raw),
    // Share-bucket provenance — present on imported records, absent on locally-authored ones.
    origin: sanitizeOrigin(raw.origin),
    createdAt,
    updatedAt,
    // Soft-delete fields — peer sync needs the tombstone in the record itself
    // so LWW merge can resolve delete-vs-edit races by `updatedAt`.
    ...sanitizeSoftDeleteFields(raw),
    // Local-only "don't sync to peers" marker. Persisted only when true so
    // existing series keep their on-disk + wire-checksum shape. See
    // syncWire.sanitizeRecordForWire for the wire-side enforcement.
    ...(raw.ephemeral === true ? { ephemeral: true } : {}),
    // Importer-orphan marker (issue #727). Stamped only by analyzeImport on a
    // brand-new shell so the orphan-shell GC can tell an abandoned analyze from
    // a user's deliberately-private empty series (also `ephemeral`).
    // commitImport clears it. Server-set only — never from a route body — and
    // persisted only when true so every other record's shape stays stable.
    ...(raw.importDraft === true ? { importDraft: true } : {}),
    // Autopilot run marker — persisted only when present so series that never
    // run the autonomous pipeline keep their on-disk + wire shape unchanged.
    // Older peers' sanitizeSeries simply drops the unknown field (forward/
    // back-compatible).
    ...(autopilot ? { autopilot } : {}),
    // Per-series editorial-check config overrides (#1591). Always present (empty
    // `{}` when nothing is tuned), like factReference/styleGuide, so a clear
    // propagates between v8 peers and a behind-sender's omission is preserved (see
    // ADDITIVE_SERIES_FIELDS). Wire-gated at pipelineSeries v8 so a ≤v7 peer can't
    // strip-then-LWW the overrides back onto a newer peer.
    editorialCheckConfig,
    // Per-series autopilot severity config (#1616) — the health-score severity
    // weights + per-gate blocking-severity sets. Both always present (empty `{}`
    // when nothing is tuned), like editorialCheckConfig. Wire-gated at
    // pipelineSeries v9 so a ≤v8 peer can't strip-then-LWW them back.
    severityWeights,
    blockingSeverities,
  };
};

// Storage backend dispatcher (#1015). Series records moved from per-record
// `data/pipeline-series/{id}/index.json` (collectionStore) to one-row-per-series
// in PostgreSQL (`pipeline_series`); the facade is a drop-in for the
// collectionStore surface this service calls, so only this factory changed. The
// `manuscript-review.json` sibling doc stays file-primary — the facade's
// `recordDir(id)` still resolves to the on-disk path manuscriptReview.js reads.
export const seriesStore = () => getSeriesStore(sanitizeSeries);
