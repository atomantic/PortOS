/** Sprites — reference manifest storage, candidate provenance and catalog views. */

import { join } from 'node:path';
import { readdir } from 'node:fs/promises';
import {
  PATHS, ensureDir, sha256File, atomicWrite, pathExists, readJSONFile,
  listDirectoryByExtension, copyFileGuarded,
} from '../../lib/fileUtils.js';
import { ServerError } from '../../lib/errorHandler.js';
import { createKeyCachedQueue } from '../../lib/createKeyCachedQueue.js';
import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { effectiveJobPrompt } from '../../lib/federatedMediaWire.js';
import { getRecord, listRecords } from './records.js';
import { spriteDir, resolveSpriteAssetPath, listSpriteAssets } from './paths.js';
import { SPRITE_DIRECTIONS, anchorIdForDirection, TURNAROUND_VIEWS, TURNAROUND_ID } from './prompts.js';
import { WALK_TRACK, kindSupportsTrack, tracksForKind } from './animationTracks.js';
import { getEffectiveAnimationTracks, getEffectiveAnimationTrackIds } from './animationTrackStore.js';
import { emitSpriteChanged } from './events.js';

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
export const manifestWriteTail = (recordId, fn) => withBackupAssetPublication(() => manifestWriteQueue(recordId, fn));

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

export async function saveManifest(recordId, manifest) {
  const abs = join(spriteDir(recordId), manifestRelPath(recordId));
  await ensureDir(join(spriteDir(recordId), 'reference'));
  await atomicWrite(abs, manifest);
  emitSpriteChanged(recordId);
}

export function seedManifest(recordId, { directional = true } = {}) {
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

export async function requireTurnaroundCandidatePath(recordId, candidatePath) {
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

export function findAnchor(manifest, anchorId) {
  return manifest.anchors.find((a) => a.id === anchorId) || null;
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
 * The locked artifact a derive should seed from: the turnaround sheet when the
 * record has one (all sides, so accessory placement carries over), else the
 * locked main. One definition so the "select a reference sprite" picker can
 * never advertise a different image than the render actually attaches.
 */
export const lockedSeedArtifact = (manifest) => (
  [manifest?.turnaround, manifest?.mainReference].find((a) => a?.locked && a.path) || null
);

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

export async function loadCandidateSidecar(candAbs) {
  // Approval consumes provenance; a corrupt present sidecar must not bypass its target guard.
  return readJSONFile(`${candAbs.replace(/\.png$/, '')}.generation.json`, null, { strict: true });
}
