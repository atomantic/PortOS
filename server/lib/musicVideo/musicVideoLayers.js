/**
 * Music Video — per-scene visual layers (#8985, part of #8966).
 *
 * In a composed render a scene can show its generated footage (the default,
 * and every scene saved before the field existed), its selected still frame
 * with a deterministic camera move, a code-rendered title card (a solid
 * colour whose text the typography layer draws), or a code shot (#10297) that
 * the composition's own code draws. A composition document is handed the
 * `code` layer and no media; whatever its section code draws is the shot (the
 * stock layered template draws nothing extra, leaving the ground and the type).
 * A composed render has no code to run, so it lays a black ground under its
 * typography. Cards and code shots need no frame or clip. A plain concat render always
 * uses footage. Pure and dependency-free: the server render and the client
 * board read the same rules, so the Render button's readiness matches what the
 * render preflight accepts. A return is ready when its source clip is (#15588).
 */

import { isEndFrameImageEffect } from './musicVideoImageEffects.js';
import { isContinuingScene, resolveSourceTake, scenePlayableClipId } from './musicVideoSourceTake.js';
import { round3 } from '../primitives/roundNumber.js';

// `endImage` is an optional style-break frame a clip ends on (#11173).
export const TAKE_SLOT = Object.freeze({ image: 'referenceImageId', video: 'videoHistoryId', endImage: 'endImageId' });

/** Whether a shot uses this take's file now, as its start frame, end frame or clip. */
export const sceneUsesTake = (scene, take) => Boolean(take?.assetId) && Object.values(TAKE_SLOT).some((field) => scene?.[field] === take.assetId);

export const MUSIC_VIDEO_VISUAL_LAYERS = ['footage', 'still', 'card', 'code'];

/** Layers the composition draws itself: no reference frame and no clip to generate. */
export const isSelfDrawnLayer = (layer) => layer === 'card' || layer === 'code';
export const MUSIC_VIDEO_STILL_MOVES = ['hold', 'push', 'pan'];
// Shared by the composed render and storyboard playback.
export const STILL_PUSH_ZOOM = 0.12;
export const STILL_PAN_TRAVEL = 0.15;

/**
 * How a footage clip whose shape is not the video's fills the frame:
 * `fill` zooms it to fill (the default, and every shot saved before the field
 * existed), the others keep it whole and cover the side gaps with the shot's
 * still, a VHS-style blur of the clip itself, or black bars.
 */
export const MUSIC_VIDEO_FRAME_FITS = ['fill', 'still', 'vhs', 'black'];

/**
 * Kinetic lyric type per shot (#10583), read by the shared lyricType.js document
 * module: `textZone` is where the shot's words may sit so they never cover the
 * subject (`none` keeps the shot clear), and `lyricRole` overrides the role of the
 * lines sung over it. Both are optional; a shot without them takes the sheet's roles
 * and the module's default zone.
 */
export const MUSIC_VIDEO_TEXT_ZONES = ['lower-left', 'upper-right', 'upper', 'lower', 'center', 'none', 'lower-right', 'upper-left'];
// A shot's lyric size: a step down or up from the type's own size (null is normal).
export const MUSIC_VIDEO_LYRIC_SIZES = ['small', 'large'];
export const MUSIC_VIDEO_LYRIC_ROLES = ['line', 'hook', 'stamp', 'data'];

/**
 * Whether a composed render draws the sung lyrics itself, in the shared lyric
 * type the storyboard animatic shows: a composed project with timed lyrics and
 * no subtitle text cues (subtitle cues stand in for the lyrics; a hero cue is a
 * title over them).
 */
export function composedDrawsLyrics(project) {
  const composition = project?.composition;
  if (project?.lyricOverlayEnabled === false || composition?.mode !== 'composed') return false;
  const timed = (cue) => cue?.text && Number.isFinite(cue.startSec) && Number.isFinite(cue.endSec);
  if ((composition.textCues || []).some((cue) => timed(cue) && cue.emphasis !== 'hero')) return false;
  return (Array.isArray(project.lyricCues) ? project.lyricCues : [])
    .some((cue) => typeof cue?.text === 'string' && cue.text.trim() && Number.isFinite(cue.startSec));
}

/**
 * Whether a composition honours per-scene layers: a composed render cuts
 * stills and cards itself, and a composition document (mode `document`) is
 * handed each scene's layer in `window.PORTOS_MV` and draws still/card/code
 * scenes itself — neither needs a clip for them, and a card or code shot needs
 * no frame either. Blender film shots are self-drawn code layers too; their
 * final-render readiness is checked separately by the Blender render index.
 * Plain concat and code renders play footage only.
 */
export const LAYERED_COMPOSITION_MODES = Object.freeze(['composed', 'document', 'blender']);
export const isLayeredComposition = (project) => LAYERED_COMPOSITION_MODES.includes(project?.composition?.mode);

/** The layer a scene contributes; `layered` is true only for a layered composition (see isLayeredComposition). */
export function sceneVisualLayer(scene, { layered = false } = {}) {
  const layer = scene?.visualLayer;
  return layered && (layer === 'still' || isSelfDrawnLayer(layer)) ? layer : 'footage';
}

/** A generated document executes the explicit code-first medium plan. */
export function documentSceneVisualLayer(project, scene, { generated = false } = {}) {
  if (!generated || project?.productionPolicy?.strategy !== 'code-first') return sceneVisualLayer(scene, { layered: true });
  const direction = (project?.treatment?.shotDirections || []).find((entry) => entry.sceneId === scene.sceneId)
    || scene?.direction;
  // A director's code shot stays code; only a planned procedural span becomes the template's card.
  if (direction?.medium === 'procedural') return scene?.visualLayer === 'code' ? 'code' : 'card';
  if (direction?.medium === 'still') return 'still';
  if (direction?.medium === 'existing-footage' || direction?.medium === 'generated-footage') return 'footage';
  return sceneVisualLayer(scene, { layered: true });
}

/** A still/card/code section has no clip to measure, so it needs an authored span. */
export function sceneHasAuthoredSpan(scene) {
  return typeof scene?.startSec === 'number' && typeof scene?.endSec === 'number' && scene.endSec > scene.startSec;
}

/** Fixed shot timing is independent of whether its boundaries landed on beats. A word cut (#14820) owns its span too. */
export const sceneUsesAuthoredTiming = (scene) => Boolean(scene?.pacingCut || scene?.wordCut || scene?.lyricAnchor || scene?.beatAligned
  || (Number.isInteger(scene?.sectionIndex) && scene.sectionIndex >= 0));

/** A shot whose cut the director set plays its saved span: without this mark one with no beat, section or word timing plays its whole clip. */
export const withOwnSpan = (scene) => (sceneHasAuthoredSpan(scene) && !sceneUsesAuthoredTiming(scene) ? { ...scene, pacingCut: true } : scene);

const spanKey = (scene) => `${scene.startSec}-${scene.endSec}`;
/** The timed shots' spans, recorded as `previousSongCuts` when a video gets another song. */
export const timedShotSpans = (scenes) => (scenes || []).filter(sceneHasAuthoredSpan).map(spanKey);

/**
 * Whether the timeline still shows only cuts made for the song before this one: every timed shot
 * keeps a span recorded at the change and none was placed on this song's beats or sections since.
 */
export function cutsFromPreviousSong(project) {
  const recorded = new Set(project?.previousSongCuts || []);
  const timed = (project?.scenes || []).filter(sceneHasAuthoredSpan);
  return recorded.size > 0 && timed.length > 0
    && timed.every((scene) => recorded.has(spanKey(scene)) && !scene.beatAligned && scene.sectionIndex == null);
}

/**
 * The render's view of a board cut on sung words (#14820): the render lays clips
 * end to end, so a word cut lands on its word only when every shot before it
 * plays its saved span. Once the board has been cut on words (`wordCutBoard`,
 * kept even after a hand retime drops the last anchor) or any shot carries a
 * word anchor, every timed shot is marked `wordCut`. Other boards are unchanged.
 */
export function wordTimedScenes(project, scenes = project?.scenes) {
  const list = Array.isArray(scenes) ? scenes : [];
  if (!project?.wordCutBoard && !list.some((scene) => scene?.lyricAnchor)) return list;
  return list.map((scene) => (sceneHasAuthoredSpan(scene) ? { ...scene, wordCut: true } : scene));
}

export const sceneEndFrameInUse = (scene, layer) => scene?.endFrameOff !== true
  && (layer === 'footage' || (layer === 'still' && isEndFrameImageEffect(scene?.imageEffect)));

export function sceneTakeProblems(scene, { layered = false, scenes = null, assetMarks = {} } = {}) {
  const layer = sceneVisualLayer(scene, { layered });
  if (!scene || isSelfDrawnLayer(layer)) return { bad: false, clipFrameMismatch: false };
  const resolved = resolveSourceTake(scene, scenes);
  const frameId = resolved ? resolved.referenceImageId : scene.referenceImageId;
  const endId = !resolved && sceneEndFrameInUse(scene, layer) ? scene.endImageId : null;
  const clipId = layer === 'footage' ? (resolved ? resolved.videoHistoryId : isContinuingScene(scene) ? null : scene.videoHistoryId) : null;
  const bad = (kind, id) => Boolean(id && assetMarks?.[`${kind}:${id}`] === 'bad');
  // Old records also set this bit when a bad frame was replaced but the old
  // clip was kept. Surface that cause only on the shot that owns the clip.
  const clip = clipId && !resolved && scene.selectedTakeMarkedBad
    ? (scene.takes || []).find(take => take.kind === 'video' && take.assetId === clipId) : null;
  const source = clip?.sourceImageId || clip?.dependencies?.references?.find(ref => ref?.role === 'plate')?.assetId;
  return {
    bad: bad('image', frameId) || bad('image', endId) || bad('video', clipId),
    clipFrameMismatch: Boolean(source && frameId && source !== frameId),
  };
}

/**
 * Whether the render can include this scene as-is: footage needs its clip, a
 * still needs its reference frame and a span, and a card or code shot needs only a span.
 */
export function sceneRenderReady(scene, { layered = false, scenes = null, assetMarks } = {}) {
  const problems = sceneTakeProblems(scene, { layered, scenes, assetMarks });
  if (problems.bad || problems.clipFrameMismatch) return false;
  const layer = sceneVisualLayer(scene, { layered });
  if (layer === 'footage') {
    if (isContinuingScene(scene)) return Boolean(scenePlayableClipId(scene, scenes));
    return Boolean(scene?.videoHistoryId);
  }
  if (!sceneHasAuthoredSpan(scene)) return false;
  if (layer === 'still' && scene.photoSequence && scene.photoSequence.enabled !== false) return !!scene.photoSequence.imageIds?.length;
  return isSelfDrawnLayer(layer) || Boolean(scene.referenceImageId);
}

// A footage shot's playback timing, set by hand on its card: `speedFps` plays
// the clip that many frames a second faster (or slower) on the 24 fps grid, and
// `offsetFrames` slides it against the song (positive starts that many frames
// into the clip, negative holds its first frame that long). Both are applied
// at playback and render, never by writing another copy of the clip. A shot
// playing its window of a sequence take (#16128) starts up to a take's length in,
// so the forward offset reaches the longest clip a shot keeps (60s).
export const CLIP_TIMING_FPS = 24;
export const CLIP_SPEED_FPS_RANGE = Object.freeze({ min: -18, max: 48 });
export const CLIP_OFFSET_FRAMES_RANGE = Object.freeze({ min: -240, max: 60 * 24 });
const whole = (value, { min, max }) => (Number.isInteger(value) ? Math.min(max, Math.max(min, value)) : 0);
/** How fast a shot's clip plays: 1 is as rendered, 26/24 is two frames a second faster. */
export const clipSpeedRate = (scene) => (CLIP_TIMING_FPS + whole(scene?.speedFps, CLIP_SPEED_FPS_RANGE)) / CLIP_TIMING_FPS;
/** How far a shot's clip slides against the song, in seconds: positive skips in, negative holds the first frame. */
export const clipOffsetSec = (scene) => whole(scene?.offsetFrames, CLIP_OFFSET_FRAMES_RANGE) / CLIP_TIMING_FPS;
// A footage shot's clip set to play backwards. A lip-sync performance never reverses: its mouth follows the song.
export const clipReversed = (scene) => scene?.reverse === true && scene?.shotMode !== 'performance';

/** Only footage cuts have a decoded clip to rewind. Keep lip-sync performances on the song. */
export const canRewindFootage = (scene, mode) => scene?.shotMode !== 'performance'
  && (mode === 'concat' || (mode === 'composed' && sceneVisualLayer(scene, { layered: true }) === 'footage'));

/** Plain-language reason footage rewind is unavailable on this shot, or null when available. */
export function rewindFootageUnavailableReason(scene, mode) {
  if (canRewindFootage(scene, mode)) return null;
  if (scene?.shotMode === 'performance') return 'Unavailable on lip-sync performance shots to keep audio in sync.';
  if (mode === 'composed') {
    const layer = sceneVisualLayer(scene, { layered: true });
    if (layer === 'still') return 'Unavailable on still shots — requires a video footage layer.';
    return 'Unavailable on non-footage layers — requires a video footage layer.';
  }
  return 'Unavailable in this render mode — requires a concat or composed footage render.';
}
// A shot flipped left to right for screen direction: its clip and its still alike, never its text or overlays.
export const clipMirrored = (scene) => scene?.mirror === true;

export const COVERAGE_TOLERANCE_SEC = 0.25;

const sourceEndSec = (scene) => clipOffsetSec(scene) + (scene.endSec - scene.startSec) * clipSpeedRate(scene);

/**
 * Extra output seconds `scene`'s take must cover because other shots reuse the
 * same take (Swap) further in: the longest source end among them (their offset
 * plus the span they play) beyond this shot's own, back on this shot's clock.
 * 0 when the take is not shared or this shot already reaches furthest.
 */
export function sharedTakeExtraSec(scene, scenes) {
  if (!scene?.videoHistoryId || !Array.isArray(scenes) || !Number.isFinite(scene.startSec) || !Number.isFinite(scene.endSec)) return 0;
  const own = sourceEndSec(scene);
  const furthest = Math.max(own, ...scenes
    .filter((other) => other.videoHistoryId === scene.videoHistoryId && other.sceneId !== scene.sceneId
      && Number.isFinite(other.startSec) && Number.isFinite(other.endSec) && other.endSec > other.startSec)
    .map(sourceEndSec));
  return Math.max(0, (furthest - own) / clipSpeedRate(scene));
}

/** Performance edits and reversed clips read their source once. */
export const clipCanLoop = (scene, edit = null) => !edit && !clipReversed(scene);
// An absent loop preserves playback for projects saved before shot planning.
export const clipLoops = (scene, edit = null) => clipCanLoop(scene, edit) && scene?.loop !== false;

/**
 * Source trim on the render's output clock, shared with card coverage. Only
 * retimed clips round to milliseconds; untouched performance edits retain
 * their original precision. sourceSec includes footage after the edit out-point.
 */
export function clipPlaybackWindow(scene, edit, duration) {
  const sourceInSec = edit ? Math.min(edit.inSec, duration) : 0;
  const sourceOutSec = edit ? Math.min(edit.outSec, duration) : duration;
  const rate = clipSpeedRate(scene);
  const offsetSourceInSec = sourceInSec + clipOffsetSec(scene);
  const retimed = rate !== 1 || offsetSourceInSec !== sourceInSec;
  const leadSec = retimed ? round3(Math.max(0, -offsetSourceInSec)) : 0;
  const clampedSourceInSec = Math.min(duration, Math.max(0, offsetSourceInSec));
  return {
    rate,
    leadSec,
    inSec: retimed ? round3(clampedSourceInSec / rate) : sourceInSec,
    outSec: retimed ? round3(leadSec + Math.max(clampedSourceInSec, sourceOutSec) / rate) : sourceOutSec,
    sourceSec: retimed ? round3(leadSec + (duration - clampedSourceInSec) / rate) : duration - sourceInSec,
  };
}

/** Unknown measurements cannot establish a shortfall; an authored hold covers any gap. */
export function clipNeedsMoreFootage({ loop, holdLastFrame, spanSec, clipSec }, toleranceSec = COVERAGE_TOLERANCE_SEC) {
  return loop === false && !holdLastFrame && Number.isFinite(spanSec) && Number.isFinite(clipSec)
    && spanSec - clipSec > toleranceSec;
}
