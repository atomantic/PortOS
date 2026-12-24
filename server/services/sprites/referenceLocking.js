/**
 * Sprites — freeze, revise and unlock versioned reference artifacts.
 *
 * Locked PNGs remain immutable evidence. Unlocks clear active pointers so
 * regenerated artifacts land at the next version.
 */

import { join } from 'node:path';
import { pathExists, sha256File } from '../../lib/fileUtils.js';
import { ServerError } from '../../lib/errorHandler.js';
import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { updateRecord } from './records.js';
import { spriteDir, resolveSpriteAssetPath } from './paths.js';
import { SPRITE_DIRECTIONS, ANCHOR_DIRECTIONS, anchorIdForDirection, TURNAROUND_VIEWS, TURNAROUND_ID } from './prompts.js';
import { pickChromaKey, keyProximityWarning, CHROMA_KEY_HEXES, DEFAULT_CHROMA_KEY } from './chromaKey.js';
import { WALK_TRACK, kindSupportsTrack } from './animationTracks.js';
import { getEffectiveAnimationTracks } from './animationTrackStore.js';
import { analyzeForeground, paletteFromAnalysis, normalizeFromAnalysis, recompositeOnKey } from './normalize.js';
import {
  findAnchor, getReferenceSet, loadCandidateSidecar, loadManifest, manifestWriteTail,
  requireCharacter, requireTrack, saveManifest, seedManifest,
} from './referenceManifest.js';

// First free `-vN` filename — locked artifacts are never overwritten; a
// correction after a crash or an anchor unlock lands on the next version
// instead of replacing evidence.
async function nextVersionPath(dir, base) {
  for (let n = 1; ; n++) {
    const rel = `${base}-v${n}.png`;
    if (!await pathExists(join(dir, rel))) return rel;
  }
}

// Clip risk against BOTH keys a lock touches: the generation key (near-key
// details are already masked away) and, when different, the canvas key the
// artifact is composited onto (runtime keying on it would clip character
// pixels — e.g. green clothing locked onto a user-pinned green key).
function combinedClipWarning(palette, maskKeyHex, canvasKeyHex) {
  return [
    keyProximityWarning(palette, maskKeyHex),
    canvasKeyHex.toUpperCase() !== maskKeyHex.toUpperCase()
      ? keyProximityWarning(palette, canvasKeyHex, { role: 'selected' })
      : null,
  ].filter(Boolean).join(' — ') || null;
}

/**
 * Which key a lock composites onto, and whether this lock is the one choosing
 * it. Exactly one lock per character freezes the canonical key — the turnaround
 * lock on a turnaround-first record, the main lock on a legacy one — and every
 * lock after it inherits, so a later artifact can never fork the frozen set
 * onto a different background.
 *
 * `alreadyFrozen` is the caller's "a predecessor already locked" signal.
 * Returns `{ frozenKey, pinnedKey, auto, selectedKey }`; `frozenKey` non-null
 * means "inherited — do not touch the manifest's key fields."
 */
function resolveLockKey(manifest, record, palette, alreadyFrozen) {
  const frozenKey = alreadyFrozen ? (manifest.chromaKey || record.chromaKey || DEFAULT_CHROMA_KEY) : null;
  // Case-insensitive pin check: phase-1 accepted any-case hex, so an
  // upgraded record can hold '#00ff00' — that is still a pin, not auto.
  const pinnedKey = CHROMA_KEY_HEXES.find((k) => k === (record.chromaKey || '').toUpperCase()) || null;
  const auto = (frozenKey || pinnedKey) ? null : pickChromaKey(palette);
  return { frozenKey, pinnedKey, auto, selectedKey: frozenKey || pinnedKey || auto.hex };
}

/**
 * Record patch that is safe against a concurrent lock: a chromaKey change
 * must re-check the manifest INSIDE the per-record write tail, or a PATCH
 * racing `/reference/lock` could observe an unlocked manifest and then land
 * a pin that disagrees with the just-frozen canonical key (permanently,
 * since post-lock changes 409). Non-key patches pass straight through.
 */
export function patchSpriteRecord(recordId, patch) {
  if (!('chromaKey' in patch)) return updateRecord(recordId, patch);
  return manifestWriteTail(recordId, async () => {
    const manifest = await loadManifest(recordId);
    // Either lock can be the one that froze the canonical key: turnaround-first
    // records freeze it at turnaround lock, legacy ones at main lock.
    if (manifest?.mainReference?.locked || manifest?.turnaround?.locked) {
      throw new ServerError('Chroma key is frozen with the locked reference set', { status: 409, code: 'CHROMA_KEY_LOCKED' });
    }
    return updateRecord(recordId, patch);
  });
}

/**
 * Lock a reviewed candidate: normalize it onto the canonical key-color
 * square and record it in the manifest as immutable evidence. Locking the
 * main also runs the dynamic chroma-key selection (unless the user already
 * pinned one on the record).
 *
 * Lock and unlock each pair the manifest with the record row's status and frozen
 * chroma key, so they hold one backup admission lease from the first byte through
 * the last write (#9982). A snapshot copies files and then dumps rows; without the
 * lease the dump could pair an older manifest with a newer row. The lease is taken
 * before the per-record tail, never inside it.
 */
export function lockReference(recordId, args) {
  return withBackupAssetPublication(() => manifestWriteTail(recordId, () => lockReferenceImpl(recordId, args)));
}

/**
 * Re-open one turnaround-derived directional anchor for correction.
 *
 * The old locked PNG remains immutable evidence on disk. Clearing only the
 * manifest's active pointer makes generation available again, and
 * `nextVersionPath` guarantees the next lock cannot overwrite that evidence.
 * South is intentionally excluded because its anchor is the frozen main.
 */
export function unlockReferenceAnchor(recordId, args) {
  return withBackupAssetPublication(() => manifestWriteTail(recordId, () => unlockReferenceAnchorImpl(recordId, args)));
}

/**
 * Re-open the main (south) reference while retaining the locked turnaround
 * and the independent directional anchors derived from it. The walk service
 * coordinates invalidating the south animations before this manifest reset.
 */
export function unlockReferenceMain(recordId) {
  return withBackupAssetPublication(() => manifestWriteTail(recordId, () => unlockReferenceMainImpl(recordId)));
}

/**
 * Re-open the turnaround identity root and every reference artifact derived
 * from it. The walk service coordinates dependent animation invalidation before
 * calling this write; this layer owns only the reference manifest reset.
 *
 * Every old PNG remains on disk. Clearing the active pointers makes the next
 * lock use `nextVersionPath`, so turnaround/main/anchors advance to v2+ rather
 * than overwriting the evidence the user rejected.
 */
export function unlockReferenceTurnaround(recordId) {
  return withBackupAssetPublication(() => manifestWriteTail(recordId, () => unlockReferenceTurnaroundImpl(recordId)));
}

async function loadUnlockableReferenceAnchor(recordId, direction) {
  await requireCharacter(recordId);
  if (!ANCHOR_DIRECTIONS.includes(direction)) {
    throw new ServerError(`Direction ${direction} is not a revisable anchor`, { status: 400, code: 'INVALID_TARGET' });
  }
  const manifest = await loadManifest(recordId);
  if (!manifest?.turnaround?.locked) {
    throw new ServerError('Lock the turnaround sheet before revising its directional anchors', { status: 409, code: 'TURNAROUND_NOT_LOCKED' });
  }
  const anchor = findAnchor(manifest, anchorIdForDirection(direction));
  if (anchor?.status !== 'locked') {
    throw new ServerError(`Direction ${direction} is not locked`, { status: 409, code: 'ANCHOR_NOT_LOCKED' });
  }
  return { manifest, anchor };
}

// Read-only preflight for the cross-service revision coordinator. It prevents
// dropping a walk approval before discovering that the reference cannot be
// reopened; unlockReferenceAnchor repeats the check inside its write tail.
export async function assertReferenceAnchorUnlockable(recordId, { direction }) {
  await loadUnlockableReferenceAnchor(recordId, direction);
}

async function loadUnlockableReferenceMain(recordId) {
  await requireCharacter(recordId);
  const manifest = await loadManifest(recordId);
  if (!manifest?.turnaround?.locked) {
    throw new ServerError('Lock the turnaround sheet before revising the main reference', { status: 409, code: 'TURNAROUND_NOT_LOCKED' });
  }
  if (!manifest.mainReference?.locked) {
    throw new ServerError('Main reference is not locked', { status: 409, code: 'MAIN_NOT_LOCKED' });
  }
  return { manifest };
}

// Read-only preflight for the cross-service revision coordinator. A south walk
// approval must not be invalidated unless the main pointer can be reopened.
export async function assertReferenceMainUnlockable(recordId) {
  await loadUnlockableReferenceMain(recordId);
}

async function loadUnlockableReferenceTurnaround(recordId) {
  const record = await requireCharacter(recordId);
  const manifest = await loadManifest(recordId);
  if (!manifest?.turnaround?.locked) {
    throw new ServerError('Turnaround sheet is not locked', { status: 409, code: 'TURNAROUND_NOT_LOCKED' });
  }
  return { record, manifest };
}

// Read-only preflight for the cross-service revision coordinator. Walk
// approvals are removed before the reference pointers they depend on.
export async function assertReferenceTurnaroundUnlockable(recordId) {
  await loadUnlockableReferenceTurnaround(recordId);
}

async function unlockReferenceAnchorImpl(recordId, { direction }) {
  const { manifest, anchor } = await loadUnlockableReferenceAnchor(recordId, direction);
  Object.assign(anchor, {
    status: 'pending',
    source: 'derive-from-turnaround',
  });
  delete anchor.path;
  delete anchor.lockedFrom;
  delete anchor.lockedAt;
  delete anchor.sha256;
  delete anchor.clipWarning;
  manifest.status = 'in-progress';

  // Record first, then manifest, matching the lock path's crash-recovery
  // ordering: a stale status is cosmetic, while a manifest is the artifact
  // authority. The orchestration layer may also invalidate a stale walk.
  await updateRecord(recordId, { status: 'reference' });
  await saveManifest(recordId, manifest);
  console.log(`🔓 sprite reference anchor ${recordId}/${direction} unlocked`);
  return getReferenceSet(recordId);
}

async function unlockReferenceMainImpl(recordId) {
  const { manifest } = await loadUnlockableReferenceMain(recordId);
  manifest.mainReference = {
    path: null,
    role: 'immutable-root',
    background: 'chroma-key',
    locked: false,
  };
  const south = findAnchor(manifest, anchorIdForDirection('south'));
  if (south) Object.assign(south, {
    status: 'pending',
    source: 'main-reference',
  });
  if (south) {
    delete south.path;
    delete south.lockedFrom;
    delete south.lockedAt;
    delete south.sha256;
    delete south.clipWarning;
  }
  manifest.status = 'needs-main-reference';

  await updateRecord(recordId, { status: 'reference' });
  await saveManifest(recordId, manifest);
  console.log(`🔓 sprite main reference ${recordId} unlocked with south anchor reset`);
  return getReferenceSet(recordId);
}

async function unlockReferenceTurnaroundImpl(recordId) {
  const { record, manifest } = await loadUnlockableReferenceTurnaround(recordId);
  const autoSelectedKey = manifest.chromaKeyAutoSelected === true;

  manifest.turnaround = {
    path: null,
    role: 'identity-root',
    background: 'chroma-key',
    locked: false,
    views: manifest.turnaround?.views || TURNAROUND_VIEWS,
  };
  manifest.mainReference = {
    path: null,
    role: 'immutable-root',
    background: 'chroma-key',
    locked: false,
  };
  manifest.anchors = SPRITE_DIRECTIONS.map((direction) => {
    const previous = findAnchor(manifest, anchorIdForDirection(direction));
    return {
      id: anchorIdForDirection(direction),
      kind: previous?.kind || 'walk-anchor',
      direction,
      status: 'pending',
      source: direction === 'south' ? 'main-reference' : 'derive-from-turnaround',
    };
  });
  manifest.status = 'needs-turnaround';
  manifest.chromaKey = null;
  delete manifest.chromaKeyAutoSelected;
  delete manifest.chromaKeyWarning;

  // Auto-selection belonged to the rejected sheet, so let its replacement pick
  // afresh. An explicitly pinned key is user input and survives the reset.
  await updateRecord(recordId, {
    status: 'reference',
    ...(autoSelectedKey && record.chromaKey ? { chromaKey: null } : {}),
  });
  await saveManifest(recordId, manifest);
  console.log(`🔓 sprite turnaround ${recordId} unlocked with dependent references reset`);
  return getReferenceSet(recordId);
}

// The filename prefix a candidate for `target` must carry. Checked as well as
// the sidecar: a crash between the PNG copy and the sidecar write leaves a
// sidecarless candidate whose target would otherwise be unverifiable.
function expectedCandidatePrefix(target, directional) {
  if (target === TURNAROUND_ID) return `${TURNAROUND_ID}-candidate-`;
  if (target === 'main' && !directional) return 'main-candidate-';
  return `${anchorIdForDirection(target === 'main' ? 'south' : target)}-candidate-`;
}

// A clip-risk lock is irreversible (the frozen root may already be missing
// exact-key details) — refuse unless the caller explicitly accepts, so the
// user learns BEFORE the 409 wall goes up, not after.
function assertClipRiskAccepted(clipWarning, acceptClipRisk) {
  if (clipWarning && !acceptClipRisk) {
    throw new ServerError(`${clipWarning}. Re-send with acceptClipRisk to lock anyway.`, { status: 409, code: 'CHROMA_CLIP_RISK' });
  }
}

// Validates the candidate a lock would freeze and resolves the key it was
// GENERATED against (its actual background), which may differ from the key
// selected at lock time.
async function resolveLockCandidate(recordId, record, { target, candidate, directional }) {
  if (!directional && target !== 'main') {
    throw new ServerError('Ambient references use one main identity root; they have no turnaround or directional anchors', { status: 400, code: 'INVALID_TARGET' });
  }
  if (typeof candidate !== 'string' || !candidate.startsWith('reference/candidates/')) {
    throw new ServerError('Candidate must be a reference/candidates/ path', { status: 400, code: 'INVALID_CANDIDATE' });
  }
  const candAbs = resolveSpriteAssetPath(recordId, candidate);
  if (!await pathExists(candAbs)) {
    throw new ServerError(`Candidate not found: ${candidate}`, { status: 404, code: 'CANDIDATE_NOT_FOUND' });
  }
  const sidecar = await loadCandidateSidecar(candAbs);
  // A candidate generated for one facing must not land in another slot — a
  // misclick would freeze the wrong pose as immutable evidence.
  if (sidecar?.target && sidecar.target !== target) {
    throw new ServerError(`Candidate was generated for target "${sidecar.target}", not "${target}"`, { status: 400, code: 'CANDIDATE_TARGET_MISMATCH' });
  }
  const expectedPrefix = expectedCandidatePrefix(target, directional);
  if (!candidate.slice('reference/candidates/'.length).startsWith(expectedPrefix)) {
    throw new ServerError(`Candidate filename does not match target "${target}" (expected ${expectedPrefix}*)`, { status: 400, code: 'CANDIDATE_TARGET_MISMATCH' });
  }
  return { candAbs, maskKey: sidecar?.chromaKey || record.chromaKey || DEFAULT_CHROMA_KEY };
}

/**
 * The shared half of the two identity-root locks (turnaround and main): decode
 * the candidate once, pick or inherit the canonical key off its palette, gate on
 * clip risk, composite it with `composite`, and — when this lock is the one
 * choosing the key — freeze that choice into the manifest. Returns the fields
 * the caller's lock entry and record patch need.
 *
 * Selection only sees pixels that SURVIVED the generation-key mask — exact-key
 * details (magenta garment on the magenta default) are already gone from the
 * palette — and a pinned key can collide with the palette that DID survive, so
 * both risks surface instead of silently locking a clipped identity root.
 */
async function lockIdentityRoot(recordId, record, manifest, { candAbs, maskKey, alreadyFrozen, stem, composite, acceptClipRisk }) {
  const analysis = await analyzeForeground(candAbs, maskKey);
  const palette = paletteFromAnalysis(analysis);
  const { frozenKey, pinnedKey, auto, selectedKey } = resolveLockKey(manifest, record, palette, alreadyFrozen);
  const clipWarning = combinedClipWarning(palette, maskKey, selectedKey);
  assertClipRiskAccepted(clipWarning, acceptClipRisk);
  const rel = `reference/${await nextVersionPath(join(spriteDir(recordId), 'reference'), stem)}`;
  const destAbs = join(spriteDir(recordId), rel);
  await composite(analysis, candAbs, destAbs, selectedKey);
  const sha256 = await sha256File(destAbs);
  if (!frozenKey) {
    manifest.chromaKey = selectedKey;
    manifest.chromaKeyAutoSelected = !pinnedKey;
    manifest.chromaKeyWarning = [auto?.warning, clipWarning].filter(Boolean).join(' — ') || null;
  }
  return { frozenKey, selectedKey, rel, sha256, lockedClipWarning: frozenKey && clipWarning ? { clipWarning } : {} };
}

async function lockTurnaround(recordId, record, manifest, { candidate, candAbs, maskKey, now, acceptClipRisk }) {
  if (manifest.turnaround?.locked) {
    throw new ServerError('Turnaround sheet is already locked', { status: 409, code: 'REFERENCE_LOCKED' });
  }
  // Turnaround-first records choose the canonical key HERE, off a holistic
  // palette: a key-colored item only visible from behind is counted up front
  // instead of surfacing as a surprise clip 409 at anchor-lock time. A legacy
  // record froze its key at main lock — inherit it, never reselect.
  // Re-key, don't reframe: the single-figure geometry normalizeFromAnalysis
  // applies is meaningless for a multi-figure sheet, but the sheet is the
  // init image for every later render whose prompt names the canonical key.
  const { frozenKey, selectedKey, rel, sha256, lockedClipWarning } = await lockIdentityRoot(recordId, record, manifest, {
    candAbs, maskKey, acceptClipRisk,
    alreadyFrozen: manifest.mainReference.locked,
    stem: `${recordId}-${TURNAROUND_ID}`,
    composite: recompositeOnKey,
  });
  manifest.turnaround = {
    ...(manifest.turnaround || {}),
    path: rel,
    role: 'identity-root',
    background: 'chroma-key',
    views: manifest.turnaround?.views || TURNAROUND_VIEWS,
    locked: true,
    lockedFrom: candidate,
    lockedAt: now,
    sha256,
    ...lockedClipWarning,
  };
  if (!manifest.mainReference.locked) manifest.status = 'needs-main-reference';
  // Record BEFORE manifest, same rationale as the main lock below. A legacy
  // backfill inherits an already-frozen key and an already-set record status,
  // so it touches the record not at all.
  if (!frozenKey) await updateRecord(recordId, { chromaKey: selectedKey, status: 'reference' });
  await saveManifest(recordId, manifest);
}

async function lockMain(recordId, record, manifest, { candidate, candAbs, maskKey, now, directional, acceptClipRisk }) {
  if (manifest.mainReference.locked) {
    throw new ServerError('Main reference is already locked', { status: 409, code: 'REFERENCE_LOCKED' });
  }
  // Dynamic key selection (#2895): histogram the character's own palette and
  // pick the standard key farthest from it in hue — unless the user already
  // pinned a key on the record, or the turnaround lock already froze one
  // (#2979). The palette is computed even when pinned/frozen because the clip
  // warning needs it.
  const { frozenKey, selectedKey, rel, sha256, lockedClipWarning } = await lockIdentityRoot(recordId, record, manifest, {
    candAbs, maskKey, acceptClipRisk,
    alreadyFrozen: manifest.turnaround?.locked,
    stem: `${recordId}-${directional ? 'walk-south' : 'ambient-main'}`,
    composite: normalizeFromAnalysis,
  });
  manifest.mainReference = {
    ...manifest.mainReference,
    path: rel,
    background: 'chroma-key',
    locked: true,
    lockedFrom: candidate,
    lockedAt: now,
    sha256,
    ...lockedClipWarning,
  };
  const south = findAnchor(manifest, anchorIdForDirection('south'));
  if (south) Object.assign(south, { status: 'locked', path: rel, lockedFrom: candidate, sha256 });
  manifest.status = directional ? 'in-progress' : 'complete';
  // Record BEFORE manifest: a crash between the two leaves the record
  // updated but the manifest unlocked — recoverable by re-locking. The
  // reverse order would wedge (locked manifest + stale record, with both
  // relock and key PATCH returning 409 forever). Skipped entirely when the
  // turnaround lock already froze the key and set the status.
  if (!frozenKey) await updateRecord(recordId, {
    chromaKey: selectedKey, status: directional ? 'reference' : 'reference-complete',
  });
  else if (!directional) await updateRecord(recordId, { status: 'reference-complete' });
  await saveManifest(recordId, manifest);
}

async function lockAnchor(recordId, record, manifest, { target, candidate, candAbs, maskKey, now, acceptClipRisk }) {
  if (!ANCHOR_DIRECTIONS.includes(target)) {
    throw new ServerError(`Unknown reference target: ${target}`, { status: 400, code: 'INVALID_TARGET' });
  }
  if (!manifest.mainReference.locked) {
    throw new ServerError('Lock the main reference first', { status: 409, code: 'MAIN_NOT_LOCKED' });
  }
  const anchorId = anchorIdForDirection(target);
  const anchor = findAnchor(manifest, anchorId);
  if (!anchor) throw new ServerError(`Unknown anchor: ${anchorId}`, { status: 400, code: 'INVALID_TARGET' });
  if (anchor.status === 'locked') {
    throw new ServerError(`Anchor ${anchorId} is already locked`, { status: 409, code: 'REFERENCE_LOCKED' });
  }
  // Manifest key is canonical after main lock — see startReferenceGeneration.
  const canvasKey = manifest.chromaKey || record.chromaKey || DEFAULT_CHROMA_KEY;
  // A direction can reveal key-colored detail the front view never showed
  // (a green backpack on a green key) — anchors get the same clip gate as
  // the main.
  const analysis = await analyzeForeground(candAbs, maskKey);
  const clipWarning = combinedClipWarning(paletteFromAnalysis(analysis), maskKey, canvasKey);
  assertClipRiskAccepted(clipWarning, acceptClipRisk);
  const rel = `reference/${await nextVersionPath(join(spriteDir(recordId), 'reference'), `${recordId}-${anchorId}`)}`;
  const destAbs = join(spriteDir(recordId), rel);
  await normalizeFromAnalysis(analysis, candAbs, destAbs, canvasKey);
  Object.assign(anchor, {
    status: 'locked', path: rel, lockedFrom: candidate, lockedAt: now, sha256: await sha256File(destAbs),
    ...(clipWarning ? { clipWarning } : {}),
  });
  const allLocked = manifest.anchors.every((a) => a.status === 'locked');
  if (allLocked) manifest.status = 'complete';
  await saveManifest(recordId, manifest);
  if (allLocked) await updateRecord(recordId, { status: 'reference-complete' });
}

const LOCK_BY_TARGET = new Map([[TURNAROUND_ID, lockTurnaround], ['main', lockMain]]);

async function lockReferenceImpl(recordId, { target, candidate, acceptClipRisk = false }) {
  const record = await requireTrack(recordId);
  const directional = kindSupportsTrack(record.kind, WALK_TRACK, getEffectiveAnimationTracks());
  // Seed on demand — a candidate may predate the manifest (e.g. files placed
  // by an import or a crash-recovered tree); the lock is what makes it real.
  const manifest = (await loadManifest(recordId)) || seedManifest(recordId, { directional });
  const { candAbs, maskKey } = await resolveLockCandidate(recordId, record, { target, candidate, directional });
  const lock = LOCK_BY_TARGET.get(target) || lockAnchor;
  await lock(recordId, record, manifest, {
    target, candidate, candAbs, maskKey, directional, acceptClipRisk, now: new Date().toISOString(),
  });
  console.log(`🔒 sprite reference locked ${recordId}/${target} from ${candidate}`);
  return getReferenceSet(recordId);
}
