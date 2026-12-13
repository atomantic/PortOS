import { emitSpriteChanged } from './events.js';
/**
 * Sprites — reference workflow orchestration (issue #2896, phase 2).
 *
 * Ports the source pipeline's stage 1–2, reordered turnaround-first (#2979):
 * create a character, generate turnaround-sheet candidates (text and/or an
 * uploaded visual reference), freeze the approved sheet as the immutable
 * identity root, then derive the main (walk-south) from its front panel and
 * each of the 7 remaining directional anchors from the panel showing that
 * side. A character created before #2979 is main-first (manifest
 * `schemaVersion` 1) and backfills a sheet from its locked main before it can
 * derive further anchors. Generation rides the shared media-job queue
 * (`enqueueJob` kind:'image' with a `spriteRef` destination tag — the
 * completion hook in services/spriteReferenceImageHook.js files finished
 * renders into reference/candidates/); locking is deterministic sharp work
 * (normalize.js) plus the dynamic chroma-key selection (chromaKey.js).
 *
 * Evidence contract: a locked artifact is never overwritten. A
 * turnaround-derived directional anchor may be deliberately reopened on its
 * own; the main may be deliberately reopened while retaining its turnaround;
 * the turnaround may also be deliberately reopened together with every
 * artifact that descends from it. In every revision flow the old versioned PNG
 * stays on disk and the replacement lands at the next `-vN` filename.
 */

import { join } from 'path';
import { readdir } from 'fs/promises';
import {
  PATHS, ensureDir, sha256File, atomicWrite, pathExists, readJSONFile,
  listDirectoryByExtension, resolveGalleryImage, copyFileGuarded, rmGuarded,
} from '../../lib/fileUtils.js';
import { importFileToDir } from '../../lib/uploads.js';
import { ServerError } from '../../lib/errorHandler.js';
import { createKeyCachedQueue } from '../../lib/createKeyCachedQueue.js';
import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { enqueueJob } from '../mediaJobQueue/index.js';
import {
  IMAGE_GEN_MODE, resolveQueueImageMode,
} from '../imageGen/modes.js';
import { resolveImageCleaners } from '../../lib/imageCleanDefaults.js';
import { resolveRenderTargetConfig } from '../imageGen/cloudProviderConfig.js';
import { selectLocalImageModelFromSettings } from '../imageGen/prepareParams.js';
import { imageModeCandidates, pickUsableMode } from '../../lib/renderModeLadder.js';
import { RENDER_TARGET, recordRenderPin } from '../../lib/renderTargets.js';
import { getSettings } from '../settings.js';
import { getRecord, updateRecord, listRecords, createCharacter, removeUnreferencedRecord } from './records.js';
import { spriteDir, resolveSpriteAssetPath, listSpriteAssets } from './paths.js';
import {
  SPRITE_DIRECTIONS, ANCHOR_DIRECTIONS, anchorIdForDirection, TURNAROUND_VIEWS, TURNAROUND_ID,
  SPRITE_REFERENCE_CANVAS_SIZE,
  buildMainReferencePrompt, buildAmbientReferencePrompt, buildAnchorPrompt, buildTurnaroundPrompt,
} from './prompts.js';
import { pickChromaKey, keyProximityWarning, CHROMA_KEY_HEXES, DEFAULT_CHROMA_KEY } from './chromaKey.js';
import {
  WALK_TRACK, kindSupportsTrack, tracksForKind,
} from './animationTracks.js';
// #3152 — the gates below ask the EFFECTIVE table (compiled `walk` + the
// user-defined store) so a record kind a user's own track admits gets the same
// animation path a seeded one does.
import {
  getEffectiveAnimationTracks, getEffectiveAnimationTrackIds,
} from './animationTrackStore.js';
import {
  analyzeForeground, paletteFromAnalysis, normalizeFromAnalysis, recompositeOnKey,
} from './normalize.js';
import { effectiveJobPrompt } from '../../lib/federatedMediaWire.js';

// Default i2i strengths: a render that redraws a NEW figure from the frozen
// sheet (every anchor, and the main in the turnaround-first flow) mostly
// follows the prompt and borrows identity; an uploaded visual reference guides
// the turnaround it seeds more tightly. Local mflux honors the number;
// codex/grok attach the image and pick their own fidelity.
const ANCHOR_DEFAULT_STRENGTH = 0.8;
const UPLOAD_DEFAULT_STRENGTH = 0.65;

// Sidecarless turnaround candidate (crash between the PNG copy and the sidecar
// write) — module-scope so the candidate listing doesn't recompile it per file.
const TURNAROUND_CANDIDATE_RE = /^turnaround-candidate-\d+\.png$/;

// Manifests are turnaround-first from #2979 onward: the sheet is the identity
// root, the main descends from it, and so does every anchor. A v1 manifest was
// main-first; `upgradeManifestShape` on read moves the ones holding no locked
// evidence onto v2, so the ONLY v1 manifests left in play are those with a
// frozen main — which keep their locked artifacts and backfill a sheet before
// deriving further anchors. Every branch below therefore reads the record's
// actual state (`turnaround.locked`), never its schema version.
const TURNAROUND_FIRST_SCHEMA = 2;

const manifestRelPath = (id) => `reference/${id}-reference-set-v1.json`;

// Serialize the manifest read-modify-write per record: two overlapping locks
// (or a generate racing a lock) would otherwise both load the pre-write
// manifest and the second save would erase the first's locked state —
// breaking the immutability contract. Same convention as the completion
// hook's per-record queue.
const manifestWriteQueue = createKeyCachedQueue();
const manifestWriteTail = (recordId, fn) => withBackupAssetPublication(() => manifestWriteQueue(recordId, fn));

// Phase-1 imported manifests are copied verbatim from the source pipeline
// and carry repo-root paths (`art-source/sprites/<id>/reference/...`), while
// the files themselves live record-relative under data/sprites/<id>/.
// Rebase on read so imported characters render and derive anchors correctly.
function rebaseLegacyPath(p, recordId) {
  const marker = `art-source/sprites/${recordId}/`;
  return typeof p === 'string' && p.startsWith(marker) ? p.slice(marker.length) : p;
}

/**
 * Move a pre-#2979 manifest onto the turnaround-first shape — but ONLY when it
 * holds no locked evidence.
 *
 * A manifest whose main is not locked has frozen nothing, so nothing is lost by
 * putting it on the current standard: the user generates a sheet first, which is
 * what they'd do for a new character anyway. A manifest WITH a locked main is
 * returned untouched — its locked artifacts are immutable evidence, and it
 * backfills a sheet from that main instead (see the turnaround generate branch).
 *
 * This is the whole migration. The upgraded shape reaches disk on the next
 * `saveManifest`, which for an unlocked draft is the very next generate; a
 * record holding locked evidence is never rewritten as a side effect of a read.
 */
function upgradeManifestShape(manifest) {
  if (manifest.schemaVersion >= TURNAROUND_FIRST_SCHEMA || manifest.mainReference?.locked) return manifest;
  manifest.schemaVersion = TURNAROUND_FIRST_SCHEMA;
  manifest.turnaround = manifest.turnaround || {
    path: null, role: 'identity-root', background: 'chroma-key', locked: false, views: TURNAROUND_VIEWS,
  };
  if (!manifest.status || manifest.status === 'needs-main-reference') manifest.status = 'needs-turnaround';
  return manifest;
}

export async function loadManifest(recordId) {
  const manifest = await readJSONFile(join(spriteDir(recordId), manifestRelPath(recordId)), null, { strict: true });
  if (!manifest) return null;
  upgradeManifestShape(manifest);
  if (manifest.mainReference) {
    manifest.mainReference.path = rebaseLegacyPath(manifest.mainReference.path, recordId);
    manifest.mainReference.lockedFrom = rebaseLegacyPath(manifest.mainReference.lockedFrom, recordId);
  }
  if (manifest.turnaround) {
    manifest.turnaround.path = rebaseLegacyPath(manifest.turnaround.path, recordId);
    manifest.turnaround.lockedFrom = rebaseLegacyPath(manifest.turnaround.lockedFrom, recordId);
  }
  for (const anchor of manifest.anchors || []) {
    anchor.path = rebaseLegacyPath(anchor.path, recordId);
    anchor.lockedFrom = rebaseLegacyPath(anchor.lockedFrom, recordId);
  }
  return manifest;
}

async function saveManifest(recordId, manifest) {
  const abs = join(spriteDir(recordId), manifestRelPath(recordId));
  await ensureDir(join(spriteDir(recordId), 'reference'));
  await atomicWrite(abs, manifest);
  emitSpriteChanged(recordId);
}

function seedManifest(recordId, { directional = true } = {}) {
  return {
    schemaVersion: TURNAROUND_FIRST_SCHEMA,
    manifestId: `${recordId}-reference-set-v1`,
    status: 'needs-turnaround',
    characterFamily: recordId,
    projection: 'flat',
    rule: 'Every reference descends from the frozen turnaround sheet: the main reference is its front view, and every directional anchor is redrawn from the panel that shows that side. A directional anchor can be reopened alone; the turnaround can be reopened only by also reopening its main, every anchor, and every dependent walk. Prior versioned evidence is never overwritten. Walk cycles are conditioned only on the current locked directional anchor plus the deterministic pose scaffold, never on prior walk output.',
    chromaKey: null,
    turnaround: {
      path: null, role: 'identity-root', background: 'chroma-key', locked: false, views: TURNAROUND_VIEWS,
    },
    mainReference: { path: null, role: 'immutable-root', background: 'chroma-key', locked: false },
    anchors: (directional ? SPRITE_DIRECTIONS : []).map((direction) => ({
      id: anchorIdForDirection(direction),
      kind: 'walk-anchor',
      direction,
      status: 'pending',
      source: direction === 'south' ? 'main-reference' : 'derive-from-turnaround',
    })),
    note: directional
      ? 'walk-south and walk-north double as the front/back idle stills, so no separate idle anchors are kept.'
      : 'The locked main reference is the at-rest idle cell and the sole ambient-loop identity root.',
  };
}

/**
 * THE animation gate (#3017) — one mechanism, two questions.
 *
 * Every sprite service used to ask the same literal question, `kind !==
 * 'character'`, whether it cared about the walk cycle specifically or about
 * animation in general. Those are different questions, and conflating them is
 * why `place` and `object` records had no animation path at all: not because
 * the atlas couldn't hold a tree moving in the wind, but because the gate
 * refused the record before anything else ran.
 *
 * `trackId` names which question to ask — a specific track, or `null` for "any
 * registered track at all". Both answers are registry DATA, so a row that
 * admits another record kind unlocks it here with nothing to edit. Deliberately
 * ONE function rather than a `requireX` per track: N tracks growing N gates is
 * the special-case-on-shared-infrastructure shape the registry exists to end.
 *
 * The message names the kind and the tracks that DO exist, because "this record
 * kind has no animation track" is a fact about the registry the user can act on,
 * unlike the old blanket "character records only".
 */
export async function requireTrack(recordId, trackId = null) {
  const record = await getRecord(recordId);
  if (!record) throw new ServerError('Sprite record not found', { status: 404, code: 'NOT_FOUND' });
  const effectiveTracks = getEffectiveAnimationTracks();
  const supported = trackId
    ? kindSupportsTrack(record.kind, trackId, effectiveTracks)
    : tracksForKind(record.kind, effectiveTracks).length > 0;
  if (!supported) {
    // The walk gate keeps its historical message and code — callers (and
    // reference.test.js) match on NOT_A_CHARACTER, and walk is character-only,
    // so nothing that used to be refused is now admitted or vice versa.
    if (trackId === WALK_TRACK) {
      throw new ServerError('Reference workflow applies to character records only', { status: 400, code: 'NOT_A_CHARACTER' });
    }
    throw new ServerError(
      `No animation track applies to ${record.kind} records — the registered tracks are: ${getEffectiveAnimationTrackIds().join(', ')}`,
      { status: 400, code: 'NOT_ANIMATABLE' },
    );
  }
  return record;
}

/**
 * The walk/reference-workflow gate. Turnarounds, the eight directional anchors,
 * walk runs and trims are all gait-shaped, so this stays exactly as strict as it
 * ever was — it is `requireTrack(id, WALK_TRACK)` under a name its 13 call sites
 * already use.
 */
export const requireCharacter = (recordId) => requireTrack(recordId, WALK_TRACK);

/**
 * The track-presence gate, for the paths that are about animation as such —
 * compiling the runtime atlas, and the publish binding / publish that ship it.
 */
export const requireAnimatable = (recordId) => requireTrack(recordId);

// First free `-vN` filename — locked artifacts are never overwritten; a
// correction after a crash or an anchor unlock lands on the next version
// instead of replacing evidence.
async function nextVersionPath(dir, base) {
  for (let n = 1; ; n++) {
    const rel = `${base}-v${n}.png`;
    if (!await pathExists(join(dir, rel))) return rel;
  }
}

async function nextCandidateName(candidatesDir, anchorId) {
  let entries = [];
  try {
    entries = await readdir(candidatesDir);
  } catch {
    // dir absent → first candidate
  }
  const re = new RegExp(`^${anchorId}-candidate-(\\d+)\\.png$`);
  const max = entries.reduce((m, name) => {
    const match = re.exec(name);
    return match ? Math.max(m, parseInt(match[1], 10)) : m;
  }, 0);
  return `${anchorId}-candidate-${String(max + 1).padStart(2, '0')}.png`;
}

async function requireTurnaroundCandidatePath(recordId, candidatePath) {
  if (typeof candidatePath !== 'string' || !candidatePath.startsWith('reference/candidates/')) {
    throw new ServerError('Turnaround seed must be a reference candidate', { status: 400, code: 'INVALID_CANDIDATE' });
  }
  const name = candidatePath.slice('reference/candidates/'.length);
  if (!TURNAROUND_CANDIDATE_RE.test(name)) {
    throw new ServerError('Turnaround seed must be a turnaround candidate', { status: 400, code: 'CANDIDATE_TARGET_MISMATCH' });
  }
  const abs = resolveSpriteAssetPath(recordId, candidatePath);
  if (!await pathExists(abs)) {
    throw new ServerError('Turnaround candidate file is missing on disk', { status: 404, code: 'CANDIDATE_NOT_FOUND' });
  }
  return abs;
}

function findAnchor(manifest, anchorId) {
  return manifest.anchors.find((a) => a.id === anchorId) || null;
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
 * Reference-set view for the detail endpoint: the manifest (null until the
 * first generate) plus the reviewable candidates parsed from their
 * generation sidecars, newest first per target.
 */
export async function getReferenceSet(recordId) {
  const manifest = await loadManifest(recordId);
  const candidatesDir = join(spriteDir(recordId), 'reference', 'candidates');
  const candidates = (await listDirectoryByExtension(candidatesDir, {
    extensions: ['.png'],
    mapEntry: async (name) => {
      // Read-only candidate listing: generation writes a new unique candidate, never this fallback.
      const sidecar = await readJSONFile(join(candidatesDir, `${name.replace(/\.png$/, '')}.generation.json`), null);
      // Sidecarless (crash between copy and sidecar write): infer the target
      // from the filename so the client can't group it under the wrong slot.
      const inferredDirection = /^walk-(.+)-candidate-\d+\.png$/.exec(name)?.[1] || null;
      const inferred = TURNAROUND_CANDIDATE_RE.test(name)
        ? TURNAROUND_ID
        : (inferredDirection === 'south' ? 'main' : inferredDirection);
      return {
        path: `reference/candidates/${name}`,
        target: sidecar?.target || inferred,
        anchorId: sidecar?.anchorId || null,
        chromaKey: sidecar?.chromaKey || null,
        mode: sidecar?.mode || null,
        model: sidecar?.model || null,
        generatedAt: sidecar?.generatedAt || null,
      };
    },
  }))
    .sort((a, b) => (b.generatedAt || '').localeCompare(a.generatedAt || '') || a.path.localeCompare(b.path));
  return { manifest, candidates };
}

/**
 * Queue one main-reference or directional-anchor candidate render.
 * User-triggered only (route-invoked); never called at boot.
 *
 * `upload` is an optional `{ tempPath, originalname }` from the route's
 * multipart parse — a design image seeding the identity root (the turnaround
 * sheet, or a legacy record's main), never an anchor. Copied into the record's
 * reference/uploads/ so provenance survives the temp-file sweep.
 */
export function startReferenceGeneration(recordId, body, upload = null) {
  return manifestWriteTail(recordId, () => startReferenceGenerationImpl(recordId, body, upload));
}

function normalizeCorrectionPrompt(body) {
  return typeof body.correctionPrompt === 'string' ? body.correctionPrompt.trim() : '';
}

function hasSeedInput(body, upload, { allowCandidate = false, allowDesignPrompt = true } = {}) {
  return Boolean(
    (allowDesignPrompt && typeof body.designPrompt === 'string' && body.designPrompt.trim())
    || upload || body.initImageGalleryFile || body.initImageSpriteId
    || (allowCandidate && body.initImageCandidate)
  );
}

async function planTurnaroundRender({ recordId, record, manifest, body, upload, designPrompt, genKey }) {
  const turnaroundLocked = manifest.turnaround?.locked === true;
  const correctionPrompt = normalizeCorrectionPrompt(body);
  let initImagePath;
  let initImageStrength = Number.isFinite(body.initImageStrength) ? body.initImageStrength : undefined;
  let designReferencePath;
  if (turnaroundLocked) {
    throw new ServerError('Turnaround sheet is locked — unlock the turnaround before regenerating it', { status: 409, code: 'REFERENCE_LOCKED' });
  }
  // The sheet establishes the character's look, so it needs SOME input: a
  // prompt, an uploaded image, a gallery pick, another sprite's reference —
  // or, on a legacy record, the locked main this backfill expands.
  if (!hasSeedInput(body, upload, { allowCandidate: true })
      && !manifest.mainReference.locked) {
    throw new ServerError('Provide a design prompt and/or a reference image', { status: 400, code: 'DESIGN_INPUT_REQUIRED' });
  }
  const anchorId = TURNAROUND_ID;
  const prompt = buildTurnaroundPrompt({
    name: record.name,
    designPrompt: designPrompt || manifest.designPrompt,
    chromaKey: genKey,
    correctionPrompt: body.correctionPrompt,
  });
  if (body.initImageCandidate) {
    initImagePath = await requireTurnaroundCandidatePath(recordId, body.initImageCandidate);
    designReferencePath = body.initImageCandidate;
  } else {
    ({ initImagePath, designReferencePath } = await resolveSeedSource(recordId, body, upload));
  }
  // Legacy backfill: no explicit seed, but a frozen main exists — expand the
  // one view we already have into the full sheet rather than inventing a new
  // character from text.
  if (!initImagePath && manifest.mainReference.locked) {
    initImagePath = await requireLockedArtifactPath(recordId, manifest.mainReference.path, {
      message: 'Locked main reference file is missing on disk', code: 'MAIN_REFERENCE_MISSING',
    });
    designReferencePath = manifest.mainReference.path;
  }
  if (initImagePath) initImageStrength ??= UPLOAD_DEFAULT_STRENGTH;
  if (designPrompt) manifest.designPrompt = designPrompt;
  // The sheet is the first render, so this save may be persisting a manifest
  // that was only just seeded — it runs unconditionally. The later branches
  // require locked predecessors, so their manifest is already on disk and
  // only needs writing back when the design prompt actually changed.
  await saveManifest(recordId, manifest);
  return { anchorId, direction: undefined, prompt, initImagePath, initImageStrength, designReferencePath, correctionPrompt };
}

async function planMainRender({ recordId, record, manifest, body, upload, designPrompt, genKey, directional }) {
  const turnaroundLocked = manifest.turnaround?.locked === true;
  const correctionPrompt = normalizeCorrectionPrompt(body);
  let prompt;
  let initImagePath;
  let initImageStrength = Number.isFinite(body.initImageStrength) ? body.initImageStrength : undefined;
  let anchorId;
  let direction;
  let designReferencePath;
  if (manifest.mainReference.locked) {
    throw new ServerError('Main reference is locked — unlock the turnaround to rebuild its dependent reference chain', { status: 409, code: 'REFERENCE_LOCKED' });
  }
  // A place/object ambient loop has one identity root, not a turnaround or
  // directional anchors. Its main is generated directly and later becomes
  // both its idle cell and image-to-video source.
  if (!directional) {
    if (!hasSeedInput(body, upload)) {
      throw new ServerError('Provide a design prompt and/or a reference image', { status: 400, code: 'DESIGN_INPUT_REQUIRED' });
    }
    anchorId = 'main';
    direction = 'south';
    // A place/object main takes BOTH inputs (#3134): `designPrompt` replaces
    // the design outright, `correctionPrompt` keeps it and fixes one thing
    // about the last render. They compose — the user can do either or both.
    prompt = buildAmbientReferencePrompt({
      name: record.name, kind: record.kind, designPrompt, chromaKey: genKey, correctionPrompt,
    });
    ({ initImagePath, designReferencePath } = await resolveSeedSource(recordId, body, upload));
    if (initImagePath) initImageStrength ??= UPLOAD_DEFAULT_STRENGTH;
    if (designPrompt) manifest.designPrompt = designPrompt;
    await saveManifest(recordId, manifest);
  } else {
    // The main is always the sheet's front view: a manifest that reaches here
    // with no locked sheet was either seeded turnaround-first or upgraded to it
    // on read (upgradeManifestShape), and the only manifests that skip that
    // upgrade have a locked main — which threw REFERENCE_LOCKED just above.
    if (!turnaroundLocked) {
      throw new ServerError('Lock the turnaround sheet before deriving the main reference', { status: 409, code: 'TURNAROUND_NOT_LOCKED' });
    }
    anchorId = anchorIdForDirection('south');
    direction = 'south';
    // Same optional re-roll note the anchors take (#3134) — the main derives
    // from the sheet, so a bad front view can be described instead of only
    // re-rolled blind.
    prompt = buildMainReferencePrompt({
      name: record.name,
      designPrompt: designPrompt || manifest.designPrompt,
      chromaKey: genKey,
      correctionPrompt,
      fromTurnaround: true,
    });
    // The sheet IS the seed here, so a caller-supplied one has nowhere to go.
    // Reject rather than silently dropping it.
    if (hasSeedInput(body, upload, { allowDesignPrompt: false })) {
      throw new ServerError('The main reference derives from the locked turnaround sheet — seed a new design through the sheet, not the main', { status: 400, code: 'SEED_NOT_APPLICABLE' });
    }
    initImagePath = await requireLockedTurnaroundPath(recordId, manifest);
    initImageStrength ??= ANCHOR_DEFAULT_STRENGTH;
    // Nothing else in this branch mutates the manifest, so skip the write —
    // and its per-record serialization — on the common no-prompt re-roll.
    if (designPrompt) {
      manifest.designPrompt = designPrompt;
      await saveManifest(recordId, manifest);
    }
  }
  return { anchorId, direction, prompt, initImagePath, initImageStrength, designReferencePath, correctionPrompt };
}

async function planAnchorRender({ recordId, record, manifest, body, genKey }) {
  const target = body.target;
  const turnaroundLocked = manifest.turnaround?.locked === true;
  const correctionPrompt = normalizeCorrectionPrompt(body);
  let initImageStrength = Number.isFinite(body.initImageStrength) ? body.initImageStrength : undefined;
  if (!ANCHOR_DIRECTIONS.includes(target)) {
    throw new ServerError(`Unknown reference target: ${target}`, { status: 400, code: 'INVALID_TARGET' });
  }
  // The whole point of the sheet: an anchor drawn from a single front view
  // has to invent the side it is facing, which is how a hip bag ends up on
  // the character's back. Required on every record — a legacy one backfills.
  if (!turnaroundLocked) {
    throw new ServerError('Lock the turnaround sheet before deriving directional anchors', { status: 409, code: 'TURNAROUND_NOT_LOCKED' });
  }
  if (!manifest.mainReference.locked) {
    throw new ServerError('Lock the main reference before deriving directional anchors', { status: 409, code: 'MAIN_NOT_LOCKED' });
  }
  const direction = target;
  const anchorId = anchorIdForDirection(direction);
  const anchor = findAnchor(manifest, anchorId);
  if (anchor?.status === 'locked') {
    throw new ServerError(`Anchor ${anchorId} is locked — unlock the anchor before regenerating it`, { status: 409, code: 'REFERENCE_LOCKED' });
  }
  // Optional user correction re-appended on every re-roll — diverges the
  // render from the previous candidate rather than reproducing its mistakes.
  const prompt = buildAnchorPrompt({
    name: record.name, direction, chromaKey: genKey, correctionPrompt, fromTurnaround: true,
  });
  const initImagePath = await requireLockedTurnaroundPath(recordId, manifest);
  initImageStrength ??= ANCHOR_DEFAULT_STRENGTH;
  // Known limitation shared with every i2i surface (proof-as-base, refine):
  // the WINDOWS local runner (imagine_win.py) has no i2i and drops the
  // init image — anchors there degrade to text-to-image, like all other
  // pipeline i2i renders on that platform. Cloud modes are unaffected.
  return { anchorId, direction, prompt, initImagePath, initImageStrength, designReferencePath: undefined, correctionPrompt };
}

function resolveReferenceRenderRoute(settings, body, mode, spritePin, needsInputImages) {
  // External conditioning is checked after the planner supplies its inputs.
  const { cleanC2PA, denoise } = resolveImageCleaners(undefined, settings, mode);
  // The model the provider will ACTUALLY run, for candidate provenance —
  // grok picks its model internally, so its sidecars record null. body.model
  // (a per-render override) wins over the record's imageModelId pin (Phase 3),
  // which wins over the sprite-reference renderDefaults pin, which wins over
  // the provider's saved default (#3231). Each pin rides only while the
  // resolved mode is still its pinned backend (the resolver's leak guard).
  const { cloud } = resolveRenderTargetConfig(settings, RENDER_TARGET.SPRITE_REFERENCE, {
    mode,
    model: body.model,
    recordMode: spritePin.mode,
    recordModel: spritePin.modelId,
    needsInputImages,
  });
  const cloudJobParams = mode === IMAGE_GEN_MODE.CODEX
    ? { ...cloud?.jobParams, effort: body.effort || settings.imageGen?.codex?.effort }
    : cloud?.jobParams;
  // Local mode mirrors the cloud leak guard by hand: the record's model pin
  // applies only when the record pinned local (or nothing) — a gemini id
  // pinned for a cloud backend must not become an mflux modelId.
  const localPinModel = (!spritePin.mode || spritePin.mode === IMAGE_GEN_MODE.LOCAL)
    ? spritePin.modelId
    : null;
  const selectedLocalModel = mode === IMAGE_GEN_MODE.LOCAL
    ? selectLocalImageModelFromSettings(settings, body.model || undefined, undefined, localPinModel)
    : null;
  if (mode === IMAGE_GEN_MODE.LOCAL && !selectedLocalModel) {
    throw new ServerError('No local image-gen models are registered.', {
      status: 400, code: 'IMAGE_GEN_UNKNOWN_MODEL',
    });
  }
  const effectiveModel = cloud?.supportsModelOverride
    ? cloud.modelId
    : mode === IMAGE_GEN_MODE.LOCAL
      ? selectedLocalModel.id
      : null;
  return { cleanC2PA, denoise, cloud, cloudJobParams, effectiveModel };
}

const REFERENCE_PLANNERS = {
  __proto__: null,
  [TURNAROUND_ID]: planTurnaroundRender,
  main: planMainRender,
};

async function startReferenceGenerationImpl(recordId, body, upload = null) {
  const record = await requireTrack(recordId);
  const directional = kindSupportsTrack(record.kind, WALK_TRACK, getEffectiveAnimationTracks());
  const manifest = (await loadManifest(recordId)) || seedManifest(recordId, { directional });
  const target = body.target;
  if (!directional && target !== 'main') {
    throw new ServerError('Ambient references use one main identity root; they have no turnaround or directional anchors', { status: 400, code: 'INVALID_TARGET' });
  }
  // Once either identity artifact is locked — the sheet on a turnaround-first
  // record, the main on a legacy one — the manifest's key is canonical (set at
  // that lock, possibly auto-selected); a later record-level repin must not
  // fork subsequent renders onto a different background than the frozen set.
  const genKey = manifest.chromaKey || record.chromaKey || DEFAULT_CHROMA_KEY;
  const settings = await getSettings();
  // Render-target ladder (#3231): the page's explicit body.mode wins, then
  // the sprite record's persisted pin (Phase 3), then the sprite-reference
  // pin in settings.renderDefaults, then the install default — the shared
  // `imageModeCandidates` order (lib/renderModeLadder.js, #6815). The pins go
  // through pickUsableMode so each disabled rung falls to the NEXT rung
  // (matching resolveRenderTargetConfig's per-rung gating) instead of a
  // disabled record pin swallowing the target pin; resolveQueueImageMode
  // keeps the historical gate for an explicit body.mode.
  // The plan comes first so a derive from an init image never defaults to a
  // backend that takes no input image (#23018).
  const designPrompt = typeof body.designPrompt === 'string' ? body.designPrompt.trim() : '';
  const planner = REFERENCE_PLANNERS[target] ?? planAnchorRender;
  const {
    anchorId, direction, prompt, initImagePath, initImageStrength, designReferencePath, correctionPrompt,
  } = await planner({ recordId, record, manifest, body, upload, designPrompt, genKey, directional });
  const spritePin = recordRenderPin(record);
  const needsInputImages = Boolean(initImagePath);
  const mode = resolveQueueImageMode(
    body.mode || pickUsableMode(settings, imageModeCandidates(settings, RENDER_TARGET.SPRITE_REFERENCE, record, { needsInputImages })),
    settings,
    { needsInputImages },
  );
  const { cleanC2PA, denoise, cloud, cloudJobParams, effectiveModel } = resolveReferenceRenderRoute(settings, body, mode, spritePin, needsInputImages);
  const baseParams = {
    prompt,
    // Codex ImageGen otherwise selects an arbitrary native aspect ratio. The
    // review candidates must already match the square frame locked anchors use.
    width: SPRITE_REFERENCE_CANVAS_SIZE,
    height: SPRITE_REFERENCE_CANVAS_SIZE,
    ...(initImagePath ? { initImagePath, initImageStrength } : {}),
    cleanC2PA,
    denoise,
    // Destination tag the completion hook files the render by.
    spriteRef: {
      recordId, target, direction, anchorId, chromaKey: genKey, mode, model: effectiveModel,
      ...((target === TURNAROUND_ID || target === 'main') && body.designPrompt ? { designPrompt: body.designPrompt } : {}),
      ...(correctionPrompt ? { correctionPrompt } : {}),
      ...(designReferencePath ? { designReferencePath } : {}),
    },
  };
  const external = mode === IMAGE_GEN_MODE.EXTERNAL
    ? (await import('../imageGen/external.js')).externalImageJobParams(settings, baseParams)
    : null;
  const params = cloud
    ? { ...cloudJobParams, ...baseParams }
      // Thread the resolved model (request override → saved local model) —
      // the queue dispatches straight to local.generateImage, which does NOT
      // read settings and would otherwise fall back to its own default.
      : external || { mode, pythonPath: settings.imageGen?.local?.pythonPath || null, ...(effectiveModel ? { modelId: effectiveModel } : {}), ...baseParams };

  const { jobId } = await enqueueJob({ kind: 'image', params, owner: 'sprites' });
  console.log(`🧍 sprite reference render queued ${recordId}/${anchorId} mode=${mode} jobId=${jobId.slice(0, 8)}`);
  return { jobId, mode, target, anchorId };
}

/**
 * A locked artifact's record-relative path resolved to an on-disk init image.
 * Every render that descends from a locked reference routes through here so a
 * manifest claiming a lock whose file vanished fails loudly instead of silently
 * degrading to text-to-image (which would reintroduce the invented-sides bug).
 */
async function requireLockedArtifactPath(recordId, relPath, { message, code }) {
  const abs = resolveSpriteAssetPath(recordId, relPath);
  if (!await pathExists(abs)) throw new ServerError(message, { status: 500, code });
  return abs;
}

const requireLockedTurnaroundPath = (recordId, manifest) => requireLockedArtifactPath(
  recordId, manifest.turnaround.path,
  { message: 'Locked turnaround sheet file is missing on disk', code: 'TURNAROUND_MISSING' },
);

/**
 * The locked artifact a derive should seed from: the turnaround sheet when the
 * record has one (all sides, so accessory placement carries over), else the
 * locked main. One definition so the "select a reference sprite" picker can
 * never advertise a different image than the render actually attaches.
 */
const lockedSeedArtifact = (manifest) => (
  [manifest?.turnaround, manifest?.mainReference].find((a) => a?.locked && a.path) || null
);

/**
 * Resolve the optional i2i seed image from exactly one source — an upload wins,
 * then a render-history gallery pick, then another sprite's locked reference.
 * Returns `{ initImagePath, designReferencePath }` (both undefined when the
 * caller supplied no seed); `designReferencePath` is the provenance marker that
 * rides the tag into the candidate sidecar.
 */
async function resolveSeedSource(recordId, body, upload) {
  if (upload) {
    // Shared temp-import (uuid-prefixed name, EXDEV-safe copy+unlink) — the
    // persisted extension derives from the accepted multipart MIME, never the
    // client filename, because this directory is served as a static asset.
    const uploadsDir = join(spriteDir(recordId), 'reference', 'uploads');
    const { filename } = await importFileToDir(
      upload.tempPath,
      `design-reference${upload.ext || '.png'}`,
      uploadsDir,
      { extensions: ['.png', '.jpg', '.jpeg', '.webp'] },
    );
    return { initImagePath: join(uploadsDir, filename), designReferencePath: `reference/uploads/${filename}` };
  }
  if (body.initImageGalleryFile) {
    const resolved = resolveGalleryImage(body.initImageGalleryFile);
    if (!resolved) {
      throw new ServerError('Reference image not found in the render-history gallery', { status: 400, code: 'INIT_IMAGE_NOT_FOUND' });
    }
    return { initImagePath: resolved, designReferencePath: `gallery:${body.initImageGalleryFile}` };
  }
  if (body.initImageSpriteId) {
    const source = await resolveSourceReference(body.initImageSpriteId);
    return {
      initImagePath: source.absPath,
      designReferencePath: `sprite:${body.initImageSpriteId}/${source.relPath}`,
    };
  }
  return {};
}

/**
 * Resolve a source sprite's best locked reference to an on-disk init image —
 * its turnaround sheet when it has one (all sides, so a fork inherits accessory
 * placement), else its locked main. Throws (400/500) rather than silently
 * degrading to text-to-image so the caller learns the fork/derive source is
 * unusable up front.
 */
async function resolveSourceReference(sourceId) {
  // loadManifest, not getReferenceSet — we only need the locked artifacts, and
  // the latter also enumerates + reads every candidate sidecar (wasted here).
  const best = lockedSeedArtifact(await loadManifest(sourceId));
  if (!best) {
    throw new ServerError('The source sprite has no locked reference to seed from', { status: 400, code: 'SOURCE_REFERENCE_MISSING' });
  }
  const absPath = await requireLockedArtifactPath(sourceId, best.path, {
    message: 'The source sprite reference file is missing on disk', code: 'SOURCE_REFERENCE_FILE_MISSING',
  });
  return { absPath, relPath: best.path };
}

/**
 * List every character with a locked reference to seed from — the pool behind
 * the "select an existing reference sprite" picker and the fork flow. `path` is
 * what a seed actually attaches (the turnaround sheet when there is one, per
 * resolveSourceReference); `turnaroundPath` is non-null when that pick carries
 * all sides, so the client can say so.
 * Reads each character's manifest (loadManifest, not getReferenceSet — the
 * candidate enumeration the latter does is wasted here), so it's a per-request
 * O(characters) scan; fine for a user-triggered modal fetch, revisit if the
 * library grows huge.
 */
export async function listReferenceSources() {
  const records = await listRecords();
  const out = [];
  for (const r of records) {
    // Same question requireCharacter asks — a reference set exists only for a
    // kind that carries the walk track — so a row admitting another kind is
    // picked up here too instead of this list silently staying character-only.
    if (r.deleted || !kindSupportsTrack(r.kind, WALK_TRACK, getEffectiveAnimationTracks())) continue;
    // Catalog projections may omit unreadable evidence; this null never reaches a write.
    const manifest = await loadManifest(r.id).catch((err) => {
      if (err.code !== 'UNREADABLE_STORE') throw err;
      return null;
    });
    // Same picker resolveSourceReference uses, so the advertised image is
    // exactly the one a seed will attach.
    const seed = lockedSeedArtifact(manifest);
    if (seed) {
      const turnaround = manifest?.turnaround?.locked ? manifest.turnaround.path : null;
      out.push({
        id: r.id, name: r.name, kind: r.kind, path: seed.path, turnaroundPath: turnaround,
      });
    }
  }
  return out;
}

// Browser-renderable image formats (mirrors the client's spriteAssets probe
// list — sharp can read more than a browser can paint, so a TIFF is skipped).
const THUMBNAIL_RENDERABLE = /^(png|gif|webp|jpeg|jpg|svg)$/;

/**
 * A representative Library-catalog thumbnail for EVERY record, not just
 * reference-workflow characters. A character with a locked main uses that (its
 * canonical face, one manifest read); every other kind — places, objects,
 * imported prop atlases, and a character with no locked main yet — falls back
 * to its first previewable on-disk image (listSpriteAssets already sorts by
 * path, so it's deterministic). Returns `[{ id, path }]` (record-relative),
 * omitting records with no usable image. O(records): a locked character costs
 * one manifest read, everything else one asset-dir scan — a catalog-view fetch,
 * not a hot path (the client only calls it on the `/sprites` Library view).
 */
export async function listSpriteThumbnails() {
  const records = await listRecords();
  const results = await Promise.all(records.map(async (r) => {
    if (r.deleted) return null;
    // Registry-driven for the same reason as listReferenceSources: a locked
    // main reference is a property of carrying the walk track, not of the
    // literal kind name.
    if (tracksForKind(r.kind, getEffectiveAnimationTracks()).length) {
      // Keep one damaged manifest from hiding the entire catalog; no write consumes this fallback.
      const manifest = await loadManifest(r.id).catch((err) => {
        if (err.code !== 'UNREADABLE_STORE') throw err;
        return null;
      });
      const main = manifest?.mainReference;
      if (main?.locked && main.path) return { id: r.id, path: main.path };
    }
    const assets = await listSpriteAssets(r.id);
    const preview = assets.find((a) => a.width && a.height && THUMBNAIL_RENDERABLE.test(a.format || ''));
    return preview ? { id: r.id, path: preview.path } : null;
  }));
  return results.filter(Boolean);
}

/**
 * Fork a new character from an existing sprite's locked reference: create the
 * record, then image+text→image its TURNAROUND from the source reference via
 * the shared generate path (`initImageSpriteId`) — the fork enters the same
 * turnaround-first workflow every new character does. Validates the source
 * BEFORE creating the record so a bad fork never leaves an orphan character
 * behind. User-triggered only.
 */
export async function forkSprite(sourceId, body) {
  await resolveSourceReference(sourceId); // fail fast before creating a record
  // The fork's chosen backend/model seeds the NEW record's render pin
  // (#3231 Phase 3) in the create itself, so re-rolls keep rendering where
  // the fork was made.
  const record = await createCharacter({
    name: body.name, id: body.id, kind: 'character',
    imageMode: body.mode || null, imageModelId: body.model || null,
  });
  let gen;
  try {
    gen = await startReferenceGeneration(record.id, {
      target: TURNAROUND_ID,
      designPrompt: body.designPrompt,
      initImageSpriteId: sourceId,
      ...(body.mode ? { mode: body.mode } : {}),
      ...(body.model ? { model: body.model } : {}),
      ...(body.effort ? { effort: body.effort } : {}),
      ...(Number.isFinite(body.initImageStrength) ? { initImageStrength: body.initImageStrength } : {}),
    });
  } catch (err) {
    // Roll back the freshly created record and any seeded directory so a
    // failed queue call leaves no orphan character and an immediate retry
    // with the same name/id succeeds instead of 409ing.
    try {
      await rmGuarded(spriteDir(record.id), { recursive: true, force: true });
    } catch (rollbackErr) {
      console.error(`❌ sprite fork asset rollback failed for ${record.id}: ${rollbackErr?.message || rollbackErr}`);
    }
    try {
      await removeUnreferencedRecord(record.id);
    } catch (rollbackErr) {
      console.error(`❌ sprite fork record rollback failed for ${record.id}: ${rollbackErr?.message || rollbackErr}`);
    }
    throw err;
  }
  console.log(`🧬 sprite fork ${sourceId} → ${record.id} jobId=${gen.jobId.slice(0, 8)}`);
  return { record, ...gen };
}

/**
 * Completion-hook attach: copy a finished render from the shared image
 * gallery into the record's reference/candidates/ with a generation sidecar.
 * Returns the candidate rel path (falsy result = hook logs a skip).
 */
export function attachReferenceCandidate(ctx) {
  return withBackupAssetPublication(() => attachReferenceCandidateLeased(ctx));
}

async function attachReferenceCandidateLeased(ctx) {
  const { recordId, anchorId, filename } = ctx;
  const src = join(PATHS.images, filename);
  if (!await pathExists(src)) return null;
  const candidatesDir = join(spriteDir(recordId), 'reference', 'candidates');
  await ensureDir(candidatesDir);
  const name = await nextCandidateName(candidatesDir, anchorId);
  const dest = join(candidatesDir, name);
  await copyFileGuarded(src, dest);
  const relPath = `reference/candidates/${name}`;
  await atomicWrite(join(candidatesDir, `${name.replace(/\.png$/, '')}.generation.json`), {
    schemaVersion: 1,
    kind: 'sprite-reference-generation',
    characterId: recordId,
    target: ctx.target,
    anchorId,
    direction: ctx.direction,
    chromaKey: ctx.chromaKey || null,
    mode: ctx.mode || null,
    // Prefer the completed job's live params — Render Queue's Edit & Retry
    // rewrites top-level params but carries the original tag through, so the
    // tag's model can be stale provenance.
    // A federated render nulls the top-level model and blanks the prompt to
    // fail closed on a downgrade (#4683), so read through to the wire request
    // before falling back — otherwise the sidecar records no provenance at all.
    model: ctx.job?.params?.model
      || ctx.job?.params?.modelId
      || ctx.job?.params?.remoteMedia?.request?.modelId
      || ctx.model
      || null,
    // The literal prompt sent to the provider — the completed job's live params
    // are canonical (Render Queue's Edit & Retry can rewrite it). Persisting it
    // lets the preview modals show exactly what was rendered; older sidecars
    // without it fall back to a deterministic rebuild (services/sprites/assetPrompt.js).
    prompt: effectiveJobPrompt(ctx.job) || null,
    jobId: ctx.jobId || null,
    ...(ctx.designPrompt ? { designPrompt: ctx.designPrompt } : {}),
    ...(ctx.correctionPrompt ? { correctionPrompt: ctx.correctionPrompt } : {}),
    ...(ctx.designReferencePath ? { designReferencePath: ctx.designReferencePath } : {}),
    generatedAt: new Date().toISOString(),
    candidatePath: relPath,
    candidateSha256: await sha256File(dest),
    sourceFilename: filename,
  });
  emitSpriteChanged(recordId);
  return { candidatePath: relPath };
}

async function loadCandidateSidecar(candAbs) {
  // Approval consumes provenance; a corrupt present sidecar must not bypass its target guard.
  return readJSONFile(`${candAbs.replace(/\.png$/, '')}.generation.json`, null, { strict: true });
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
