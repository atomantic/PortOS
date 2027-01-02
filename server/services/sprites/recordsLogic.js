/**
 * Sprites — pure record builders/mutators shared by the DB and file backends
 * (issue #2895, phase 1). Mirrors musicVideo/projectsLogic.js: all mutation
 * semantics live here so the two backends can't drift.
 *
 * A sprite record is the db-primary metadata for one sprite subject — a
 * `character` (identity reference → anchors → walk animations → atlas), a
 * `place`, a standalone `object`, or an imported `props` family (a fixed-cell
 * atlas of non-character sprites). Binary assets (reference images, strips,
 * atlases, manifests) live on disk under data/sprites/<id>/ — the record holds
 * only metadata and workflow state.
 *
 * `props` is a legacy import-only value (#2932): imported prop atlas families
 * keep `kind: 'props'` and the UI folds them under the same "Objects" heading
 * as `object` — no migration, since the two are user-visibly identical. New
 * records created through the UI only ever get `character`/`place`/`object`.
 */

export { SPRITE_RECORD_KINDS } from '../../lib/spriteVocabulary.js';
import { SPRITE_RECORD_KINDS } from '../../lib/spriteVocabulary.js';

// The one import is lib/renderTargets.js, itself a dependency-free leaf, so
// this module stays safe to import from mocked suites (see the note on
// SPRITE_ID_PATTERN in lib/spriteValidation.js).
import { recordRenderPin } from '../../lib/renderTargets.js';

// Record ids double as the on-disk directory name under data/sprites/ — keep
// them strict kebab-case so a record id can never traverse the filesystem.
// Moved to lib/spriteVocabulary.js in #4901 so route schemas can read it
// without importing this module. Re-exported so existing imports are unchanged.
import { SPRITE_ID_PATTERN } from '../../lib/spriteVocabulary.js';

export function isValidSpriteId(id) {
  return typeof id === 'string' && SPRITE_ID_PATTERN.test(id);
}

/**
 * Derive a record id from a display name (kebab, pattern-conformant), or
 * null when nothing derivable remains. (lib/planIds' slugify was considered
 * but its 'item' fallback and collision suffixing don't fit — sprite creation
 * 400s on an underivable name and 409s on a duplicate id instead.)
 */
export function deriveSpriteId(name) {
  const id = String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
  return isValidSpriteId(id) ? id : null;
}

export function mirrorTimestamp(value, fallback) {
  return typeof value === 'string' && value ? value : fallback;
}

const trimOrNull = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);

export function buildSpriteRecord(input, { id, now }) {
  const kind = SPRITE_RECORD_KINDS.includes(input.kind) ? input.kind : 'character';
  return {
    id,
    kind,
    name: trimOrNull(input.name) || id,
    status: trimOrNull(input.status) || 'draft',
    // Character spec (proportions/materials/appearance) — verbatim from the
    // source pipeline for characters, null for props families.
    spec: input.spec && typeof input.spec === 'object' ? input.spec : null,
    // Matte color used for video keying (per-character, phase 2 makes this
    // dynamic — one of the standard keys #FF00FF / #00FF00 / #0000FF).
    chromaKey: trimOrNull(input.chromaKey),
    // Publish binding ({ appId, atlasDestPath, codeBinding? }) — configured in
    // phase 4; imported records start unbound.
    publishBinding: input.publishBinding && typeof input.publishBinding === 'object'
      ? input.publishBinding
      : null,
    importedFrom: input.importedFrom && typeof input.importedFrom === 'object'
      ? input.importedFrom
      : null,
    notes: trimOrNull(input.notes),
    // Per-record render pin (#3231 Phase 3) — this sprite's default image
    // backend + cloud model for reference renders. null = no pin (fall
    // through to renderDefaults / the install default).
    imageMode: recordRenderPin(input).mode,
    imageModelId: recordRenderPin(input).modelId,
    createdAt: now,
    updatedAt: now,
    deleted: false,
    deletedAt: null,
  };
}

export function summarizeSpriteRecord(record) {
  if (!record || typeof record !== 'object') return null;
  return {
    id: record.id,
    name: record.name,
    kind: record.kind,
    status: record.status,
    chromaKey: record.chromaKey ?? null,
    createdAt: record.createdAt ?? null,
    updatedAt: record.updatedAt ?? null,
  };
}

// Whitelist patch — key-absent preserves, key-present applies (including an
// intentional clear via null/''), per the LLM/merge convention in AGENTS.md.
const PATCHABLE = ['name', 'status', 'kind', 'spec', 'chromaKey', 'publishBinding', 'notes', 'imageMode', 'imageModelId'];

export function applySpriteRecordPatch(record, patch) {
  const next = { ...record };
  for (const key of PATCHABLE) {
    if (!(key in patch)) continue;
    if (key === 'name') next.name = trimOrNull(patch.name) || record.name;
    else if (key === 'status') next.status = trimOrNull(patch.status) || record.status;
    // Reclassifying is allowed (e.g. fix a mis-imported record); an unknown
    // kind is ignored rather than corrupting the record. The route's Zod
    // schema already enum-gates it — this is the defense-in-depth backstop.
    else if (key === 'kind') next.kind = SPRITE_RECORD_KINDS.includes(patch.kind) ? patch.kind : record.kind;
    else if (key === 'spec' || key === 'publishBinding') {
      next[key] = patch[key] && typeof patch[key] === 'object' ? patch[key] : null;
    // 'auto' (the UI's "no pin" sentinel) clears like null/'' — key-present
    // always applies per the whitelist-patch convention above. recordRenderPin
    // also caps the model id, so a PATCH persists the same bounded shape as
    // the other pinned record kinds.
    } else if (key === 'imageMode') next.imageMode = recordRenderPin(patch).mode;
    else if (key === 'imageModelId') next.imageModelId = recordRenderPin(patch).modelId;
    else next[key] = trimOrNull(patch[key]);
  }
  next.updatedAt = new Date().toISOString();
  return next;
}

/**
 * Merge a fresh import over an existing record: import metadata wins for the
 * source-derived fields (kind/spec/importedFrom), but user-managed fields the
 * importer doesn't know about (publishBinding, notes, a manually-set
 * chromaKey) survive a re-import.
 */
export function mergeImportedRecord(existing, imported, now) {
  if (!existing || existing.deleted) return { ...imported, createdAt: imported.createdAt || now, updatedAt: now };
  return {
    ...existing,
    kind: imported.kind,
    name: imported.name,
    status: imported.status,
    spec: imported.spec,
    // Preserve the existing value verbatim — including an intentional null
    // clear; `||` would resurrect the legacy import default over a clear.
    chromaKey: existing.chromaKey !== undefined ? existing.chromaKey : imported.chromaKey,
    importedFrom: imported.importedFrom,
    updatedAt: now,
  };
}
