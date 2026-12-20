/**
 * Music Video per-scene "what is wrong with this shot" model (#10152).
 *
 * One pure answer shared by the collapsed scene row (chips), the Board filter
 * (counts and the `?scenes=` view) and the Produce status strip, so the three
 * never disagree about which shots need work. Each code names a condition the
 * expanded card already surfaced; this lifts them to where the director scans.
 */
import { shotActionContractProblem } from '../../../server/lib/musicVideo/musicVideoActionContract.js';
import { currentPlateEvidence } from '../../../server/lib/musicVideo/musicVideoPlateEvidence.js';
import { resolveSourceTake, scenePlayableClipId } from '../../../server/lib/musicVideo/musicVideoSourceTake.js';
import { isEndFrameImageEffect } from '../../../server/lib/musicVideo/musicVideoImageEffects.js';
import { clipLoops, clipNeedsMoreFootage, isSelfDrawnLayer, sceneEndFrameInUse, sceneTakeProblems, sceneVisualLayer, sceneHasAuthoredSpan, sceneUsesAuthoredTiming } from './musicVideoLayers.js';
import { performanceBlockedReason, performanceCapability, planPerformanceWindow, isPerformanceScene, selectedPerformanceInstruction } from './musicVideoShotTiming.js';
import { sceneHasPendingDecision, sceneTakeList } from './musicVideoTakes.js';

export const SCENE_ATTENTION_LABELS = Object.freeze({
  'beat-needs-review': 'Needs its own beat',
  'missing-frame': 'No frame',
  'missing-clip': 'No clip',
  'under-covered': 'Clip too short',
  'contract-problem': 'Shot intent problem',
  'perf-blocked': 'Performance blocked',
  'candidates-pending': 'Takes to review',
  'plate-unverified': 'Plate unverified',
  'no-span': 'No time span',
  'last-failure': 'Last render failed',
  'song-changed': 'Lyrics changed',
  'song-new': 'New lyrics',
  'song-cut': 'Lyrics cut',
  'frame-stale': 'Frame out of date',
  // The server's code for a frame or clip rendered without a character's current reference (#16473): advice, not a gate.
  'character-reference-changed': 'Older character reference',
  'bad-take': 'Selected take marked bad',
  'clip-frame-mismatch': 'Clip was made from a different start frame',
});

// A revised song's verdict on a shot (server songRevision.js sceneReview) as its attention code.
const SONG_REVIEW_CODES = Object.freeze({ changed: 'song-changed', new: 'song-new', removed: 'song-cut' });

/** Codes that mean the shot still lacks material a render needs (the `missing` filter). */
export const SCENE_MISSING_CODES = Object.freeze(['missing-frame', 'missing-clip', 'no-span']);

export const SCENE_FILTERS = Object.freeze(['all', 'attention', 'missing', 'stale-frame', 'older-character', 'bad-take']);

const slotDependencyState = (scene, kind, assetId) => (
  assetId ? (scene?.takes || []).find((take) => take?.kind === kind && take.assetId === assetId)?.dependencyState || null : null
);

/** Header label for the selected frame. A stale end frame is named on its own; unknown is not ready. */
export function selectedFrameReadiness(scene, { assetMarks = {}, layered = false, usesEnd = sceneEndFrameInUse(scene, sceneVisualLayer(scene, { layered })) } = {}) {
  if (scene?.referenceImageId && assetMarks[`image:${scene.referenceImageId}`] === 'bad') {
    return { text: 'start frame marked bad', reasons: ['Selected start frame marked bad'] };
  }
  if (usesEnd && scene?.endImageId && assetMarks[`image:${scene.endImageId}`] === 'bad') {
    return { text: 'end frame marked bad', reasons: ['Selected end frame marked bad'] };
  }
  const start = slotDependencyState(scene, 'image', scene?.referenceImageId);
  const end = usesEnd ? slotDependencyState(scene, 'endImage', scene?.endImageId) : null;
  if (start?.status === 'stale') return { text: 'frame out of date', reasons: start.reasons || [] };
  if (end?.status === 'stale') return { text: 'end frame out of date', reasons: end.reasons || [] };
  if (start?.status === 'unknown') return { text: 'frame not checked', reasons: [] };
  if (scene?.referenceImageId) return { text: 'frame ready', reasons: [] };
  return { text: '', reasons: [] };
}

/**
 * The take slots a shot's picture uses: footage all of them, a still its frame
 * (and its end frame for an image effect that plays into it), a card or code
 * shot none. Takes left in a slot the shot does not use are not waiting on review.
 */
function takeKindsInUse(scene, layer) {
  if (layer === 'footage') return undefined;
  if (layer !== 'still') return [];
  return isEndFrameImageEffect(scene.imageEffect) && scene.endFrameOff !== true ? ['image', 'endImage'] : ['image'];
}

/**
 * Does a saved render failure (`scene.lastFailure`, #10154) still stand? It clears while its lane
 * is rendering again (the retry's own progress replaces it) and the server clears it when a take lands.
 * `generating`: `{ frame, endFrame, video }` in-flight flags for the scene; a frame failure
 * clears only while its own slot (start `frame`, `slot: 'end'` -> `endFrame`) renders.
 */
export function lastFailureStands(failure, generating = {}) {
  if (!failure) return false;
  if (failure.lane === 'video') return !generating.video;
  return !(failure.slot === 'end' ? generating.endFrame : generating.frame);
}

/** The `?scenes=` value as a filter id; anything unknown is `all`. */
export const parseSceneFilter = (value) => (SCENE_FILTERS.includes(value) ? value : 'all');

function performanceBlocked(scene, { lipSyncBackend, songDurationSec, videoSettings }) {
  const capability = performanceCapability(lipSyncBackend, { scene, videoSettings });
  if (!capability) return performanceBlockedReason(lipSyncBackend);
  const plan = planPerformanceWindow({ startSec: scene.startSec, endSec: scene.endSec, songDurationSec: songDurationSec ?? Infinity, capability });
  return plan.ok ? null : plan.message;
}

/**
 * The attention codes for one scene, in display order (empty = nothing to do).
 * ctx: `layered`, `footageOptional` (a mode whose shots need no clip),
 * `lipSyncBackend`, `songDurationSec`, `clipSec` (the measured clip length as it plays, with any hand-set speed and offset —
 * only a mounted card knows it, so board-level counts omit `under-covered`),
 * and `failed: { frame: {sceneId: true}, video: {sceneId: true} }` for renders
 * that failed this session, and `songReview` (the project's revised-song
 * verdicts by sceneId) so a shot the new lyrics changed is flagged until acted on.
 * `inFlight: { frame, endFrame, video: {sceneId: true} }` for renders running now, so a
 * saved `scene.lastFailure` is not flagged while its retry is running.
 * `locked`: the director locked this shot, so its other takes are not waiting on review.
 */
export function sceneAttention(scene, ctx = {}) {
  if (!scene) return [];
  const { layered = false, footageOptional = false, lipSyncBackend = '', songDurationSec = null, clipSec = null, failed = {}, inFlight = {}, songReview = null, videoSettings = null, locked = false, spanExtraSec = 0, scenes = null } = ctx;
  const layer = sceneVisualLayer(scene, { layered });
  const resolved = resolveSourceTake(scene, scenes);
  const playableClipId = scenePlayableClipId(scene, scenes);
  // A return shows the source shot's frame, so readiness follows that frame.
  const shown = resolved?.source || scene;
  const frameId = resolved?.referenceImageId || scene.referenceImageId || null;
  const playbackEdit = resolved
    ? { inSec: resolved.inSec, outSec: resolved.outSec }
    : selectedPerformanceInstruction(scene)?.edit;
  const codes = [];
  if (scene.beatNeedsReview) codes.push('beat-needs-review');
  const songChange = songReview?.[scene.sceneId];
  if (songChange && !songChange.resolved && SONG_REVIEW_CODES[songChange.status]) codes.push(SONG_REVIEW_CODES[songChange.status]);
  // A code-rendered clip was made without a seed frame, so it needs none.
  // A return shows the source shot's frame and clip, so those count as present.
  const codeRendered = scene.codeClip && playableClipId;
  if (!isSelfDrawnLayer(layer) && !frameId && !codeRendered) codes.push('missing-frame');
  const usesEnd = !resolved && sceneEndFrameInUse(shown, layer);
  if (!isSelfDrawnLayer(layer) && (slotDependencyState(shown, 'image', frameId)?.status === 'stale'
    || (usesEnd && slotDependencyState(shown, 'endImage', shown.endImageId)?.status === 'stale'))) codes.push('frame-stale');
  // The server presents the warning on the selected frame, end frame and clip it applies to.
  const slotTake = (kind, assetId) => (assetId ? (shown.takes || []).find((take) => take?.kind === kind && take.assetId === assetId) : null);
  if (!isSelfDrawnLayer(layer) && [slotTake('image', frameId), usesEnd ? slotTake('endImage', shown.endImageId) : null,
    layer === 'footage' ? slotTake('video', playableClipId) : null].some((take) => take?.characterReferenceState)) codes.push('character-reference-changed');
  if (layer === 'footage' && !footageOptional && !playableClipId) codes.push('missing-clip');
  if (layer !== 'footage' && !sceneHasAuthoredSpan(scene)) codes.push('no-span');
  if (layer === 'footage' && sceneUsesAuthoredTiming(scene) && sceneHasAuthoredSpan(scene)
    && clipNeedsMoreFootage({ loop: clipLoops(scene, playbackEdit),
      holdLastFrame: scene.holdLastFrame, spanSec: scene.endSec - scene.startSec + spanExtraSec, clipSec })) codes.push('under-covered');
  const contract = scene.direction?.actionContract;
  if (contract && shotActionContractProblem(contract, scene)) codes.push('contract-problem');
  if (layer === 'footage' && isPerformanceScene(scene) && performanceBlocked(scene, { lipSyncBackend, songDurationSec, videoSettings })) codes.push('perf-blocked');
  if (!locked && sceneHasPendingDecision(scene, { kinds: takeKindsInUse(scene, layer) })) codes.push('candidates-pending');
  if (contract && scene.referenceImageId) {
    const selected = sceneTakeList(scene, 'image').find((take) => take.assetId === scene.referenceImageId);
    if (currentPlateEvidence(scene, selected, ctx.project)?.verdict !== 'pass') codes.push('plate-unverified');
  }
  const sceneFlight = { frame: inFlight.frame?.[scene.sceneId], endFrame: inFlight.endFrame?.[scene.sceneId], video: inFlight.video?.[scene.sceneId] };
  if (failed.frame?.[scene.sceneId] || failed.video?.[scene.sceneId] || lastFailureStands(scene.lastFailure, sceneFlight)) codes.push('last-failure');
  const takeProblems = sceneTakeProblems(scene, ctx);
  if (takeProblems.bad) codes.push('bad-take');
  if (takeProblems.clipFrameMismatch) codes.push('clip-frame-mismatch');
  return codes;
}

/** Does `scene` belong in the given board filter? `codes` is its `sceneAttention` result. */
export function sceneMatchesFilter(codes, filter) {
  if (filter === 'attention') return codes.length > 0;
  if (filter === 'missing') return codes.some((code) => SCENE_MISSING_CODES.includes(code));
  if (filter === 'stale-frame') return codes.includes('frame-stale');
  if (filter === 'older-character') return codes.includes('character-reference-changed');
  if (filter === 'bad-take') return codes.includes('bad-take');
  return true;
}

export const SCENE_MEDIA_LABELS = Object.freeze({ clip: 'Clip', image: 'Image', code: 'Code', card: 'Card' });

/**
 * What a scene's selected media is, for the Board thumbnail badge: `clip` (a
 * rendered video is selected), `image` (only a still frame, whether the shot is
 * a still or footage still waiting on its clip), `code` / `card` (the
 * composition draws it, or the clip was rendered from code), or null when
 * nothing is selected yet.
 */
export function sceneMediaKind(scene, { layered = false, scenes = null } = {}) {
  if (!scene) return null;
  const layer = sceneVisualLayer(scene, { layered });
  if (isSelfDrawnLayer(layer)) return layer;
  // A clip rendered from code (`codeClip`) is still footage to the render, but it reads as Code.
  // A return's badge follows the source clip it actually plays.
  const playable = scenePlayableClipId(scene, scenes);
  if (layer === 'footage' && playable) return scene.codeClip ? 'code' : 'clip';
  const frame = scene.referenceImageId || resolveSourceTake(scene, scenes)?.referenceImageId;
  return frame ? 'image' : null;
}
