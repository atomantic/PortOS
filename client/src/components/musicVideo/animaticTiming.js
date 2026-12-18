import { useCallback, useEffect, useRef } from 'react';
import { selectedPerformanceInstruction } from '../../lib/musicVideoShotTiming.js';
import { clipLoops, clipOffsetSec, clipReversed, clipSpeedRate } from '../../lib/musicVideoLayers.js';
import { resolveSourceTake } from '../../../../server/lib/musicVideo/musicVideoSourceTake.js';
import { scenePhotoSequence } from '../../../../server/lib/musicVideo/musicVideoImageEffects.js';

// The song frame the film look's grain and drift follow; footage renders run at 24 fps.
export const ANIMATIC_FPS = 24;
// How many shots past the one on screen get their clip loaded ahead, so a short shot is
// ready to show the moment the song reaches it.
export const CLIP_PRELOAD_SHOTS = 2;

/**
 * The images a shot shows first: its still (also the stand-in while its clip loads),
 * its end frame and the first photo of a sequence. Later photos load as the sequence plays.
 */
export function shotStillIds(scene) {
  if (!scene) return [];
  const first = scenePhotoSequence(scene)?.imageIds?.[0];
  return [scene.referenceImageId, scene.endImageId, first].filter((id) => typeof id === 'string' && id);
}

/**
 * Starts loading and decoding `ids` before the cut that shows them. A still mounted at the
 * cut otherwise fetches there, and on a phone's slower link the frame (and any effect
 * drawn from it) stays black until it arrives. The loaders are kept so the decoded
 * images stay in the browser's memory cache until the window moves past them.
 */
export function useImagePreload(ids) {
  const loaders = useRef(new Map());
  const key = ids.join('|');
  useEffect(() => {
    const wanted = new Set(key ? key.split('|') : []);
    for (const id of loaders.current.keys()) if (!wanted.has(id)) loaders.current.delete(id);
    for (const id of wanted) {
      if (loaders.current.has(id) || typeof Image !== 'function') continue;
      const img = new Image();
      img.src = `/data/images/${id}`;
      img.decode?.().catch(() => {});
      loaders.current.set(id, img);
    }
  }, [key]);
}

export const timedShots = (scenes) => scenes.filter((scene) => Number.isFinite(scene?.startSec)).sort((a, b) => a.startSec - b.startSec);

/** The shot on screen at song time `t`: the last one that has started. */
export function shotAt(scenes, t) {
  const timed = timedShots(scenes);
  let current = timed[0] || null;
  for (const scene of timed) {
    if (scene.startSec <= t) current = scene;
    else break;
  }
  return current;
}

// Words need song analysis and at least one timed line; a title card can draw without words.
export const hasTimedLyrics = (project) => Number(project.audioAnalysis?.durationSec) > 0
  && (project.lyricCues || []).some((cue) => Number.isFinite(cue?.startSec) && String(cue?.text || '').trim());

/**
 * Lets the browser drop a video's download and decoder. Removing the element
 * alone does not: iOS Safari keeps both until the element is collected, and
 * after a few dozen cuts it stops loading new clips at all.
 *
 * Only an element that has left the page lets go. In development React replays
 * each effect's cleanup once on a mounted element (StrictMode), and a clip whose
 * source is known at mount (a film shot's render) would lose it and never load.
 */
export function releaseVideo(video) {
  if (!video || video.isConnected) return;
  video.pause?.();
  video.removeAttribute('src');
  video.load?.();
}

/**
 * Where song time `t` lands in a shot's clip: the take's edit-in point (a
 * performance take trimmed to the sung window) plus the time into the shot. Past
 * the clip's end it loops (`loop`, the render's default) or holds the last frame.
 * A hand-set speed and offset (lib/musicVideoLayers.js) play as the render plays
 * them: the offset moves the in-point by whole frames, a negative one past the
 * clip's start holds its first frame that long, and the speed runs the clip faster
 * or slower, looping round the whole file as the render's looped input does.
 * `early` follows the song's clock before the shot starts too (a beat toggle
 * into it, whose window opens at `fromSec`), reading the footage before its
 * in-point; with less footage than that it plays on from the clip's first
 * frame, as the render does, rather than holding it.
 * `showGaps` is for take auditioning: return null outside the cut or where the
 * source runs out without a loop or authored hold. With known cadence, seek
 * inside the target frame rather than on its timestamp boundary.
 */
export function clipTimeAt(scene, t, clipSec = null, { early = false, fromSec = null, showGaps = false, fps = null } = {}) {
  const sourceOffset = typeof scene?.sourceTake?.offsetSec === 'number' ? scene.sourceTake.offsetSec : null;
  const edit = selectedPerformanceInstruction(scene)?.edit;
  const inSec = sourceOffset ?? edit?.inSec ?? 0;
  const holdsSource = sourceOffset != null;
  const local = early ? t - (scene.startSec || 0) : Math.max(0, t - (scene.startSec || 0));
  const rate = clipSpeedRate(scene);
  const start = inSec + clipOffsetSec(scene);
  // A negative offset holds the first frame before the clip runs; otherwise it runs from `start`.
  const position = (l) => (start >= 0 ? Math.max(0, start + l * rate) : Math.max(0, l + start) * rate);
  const at = early && local < 0 && fromSec != null && fromSec <= t
    ? position(fromSec - (scene.startSec || 0)) + (t - fromSec) * rate
    : position(local);
  if (showGaps) {
    const sourceEnd = Math.min(clipSec, holdsSource ? Infinity : edit?.outSec ?? Infinity);
    // The browser may round the audio's seek to a microsecond just before the cut.
    if (!(sourceEnd > 0) || t + 0.000001 < scene.startSec || t >= scene.endSec || start >= sourceEnd) return null;
    const loop = !holdsSource && clipLoops(scene, edit);
    if (at >= sourceEnd && !loop && !scene.holdLastFrame) return null;
    const firstFrameMidpoint = Math.min(sourceEnd / 2, fps > 0 ? 0.5 / fps : 0.001);
    const positionSec = loop ? at % sourceEnd : at;
    const frameSec = fps > 0 ? Math.floor((positionSec + 0.000003) * fps) / fps : positionSec;
    // Seek into the frame's interval, including the last frame when reversing from the end.
    // An edit can end partway through a frame, so keep a forward seek just inside the trim.
    return clipReversed(scene)
      ? Math.max(firstFrameMidpoint, sourceEnd - frameSec - firstFrameMidpoint)
      : Math.min(frameSec + firstFrameMidpoint, sourceEnd - Math.min(sourceEnd / 2, 0.000001));
  }
  if (clipReversed(scene)) {
    // Backwards from the file's end, as the render reads it once: past its start it holds the first frame shown last.
    if (!(clipSec > 0)) return 0;
    return Math.min(clipSec - 0.05, Math.max(0, clipSec - at));
  }
  if (rate !== 1 || start !== inSec) {
    if (!(clipSec > 0) || at < clipSec) return at;
    return !holdsSource && scene.loop !== false && !(inSec > 0) ? at % clipSec : Math.max(0, clipSec - 0.05);
  }
  if (local < 0) return at;
  if (!(clipSec > inSec)) return inSec + local;
  const span = clipSec - inSec;
  if (local < span) return inSec + local;
  return !holdsSource && scene.loop !== false ? inSec + (local % span) : Math.max(inSec, clipSec - 0.05);
}

/** The picture a shot plays: a return uses its source clip and frame, and keeps the timeline shot's identity. */
export function playedScene(scene, scenes) {
  if (!scene) return null;
  const resolved = resolveSourceTake(scene, scenes);
  if (!resolved) return scene;
  return {
    ...scene,
    videoHistoryId: resolved.videoHistoryId,
    referenceImageId: resolved.referenceImageId || scene.referenceImageId || null,
    sourceTake: {
      ...(scene.sourceTake || {}),
      sceneId: resolved.source?.sceneId || scene.sourceTake?.sceneId,
      offsetSec: resolved.offsetSec,
    },
  };
}

// A Blender shot's render already holds its speed, direction and framing, so the player reads only
// the shot's place on the song: it plays from its first frame, holds its last, and is fitted
// whole (a cut pads a render made at another size the same way). Cached per scene, so a shot's
// clip keeps one identity while the project is edited around it.
const filmScenes = new WeakMap();
export function filmScene(scene) {
  if (!filmScenes.has(scene)) {
    filmScenes.set(scene, { sceneId: scene.sceneId, label: scene.label, startSec: scene.startSec, endSec: scene.endSec, loop: false, frameFit: 'black' });
  }
  return filmScenes.get(scene);
}

// A film is black where a shot ends before the next begins, as a cut is. These stand-ins give
// the shot clock a frame to tick on there; they are never shown or counted as shots.
export function withFilmGaps(scenes) {
  const timed = timedShots(scenes);
  const gaps = timed
    .filter((scene, i) => Number.isFinite(scene.endSec) && scene.endSec > scene.startSec && scene.endSec < (timed[i + 1]?.startSec ?? Infinity))
    .map((scene) => ({ sceneId: `gap:${scene.sceneId}`, startSec: scene.endSec }));
  return gaps.length ? [...scenes, ...gaps] : scenes;
}

// Runs `apply(songTime)` on every animation frame while playback runs, and once more when it stops:
// timeupdate is far too coarse for a beat flip or a smooth fade. `clock` ({ read, playing }) serves
// players without an `<audio>` master (such as the Film editor); `enabled: false` idles it.
export function useSongFrames(audioRef, apply, enabled = true, clock = null) {
  const clockRead = clock?.read ?? null;
  const clockPlaying = Boolean(clock?.playing);
  useEffect(() => {
    if (!enabled) return undefined;
    if (clockRead) {
      if (!clockPlaying) {
        apply(clockRead().t || 0);
        return undefined;
      }
      let handle = 0;
      const tick = () => {
        apply(clockRead().t || 0);
        handle = requestAnimationFrame(tick);
      };
      handle = requestAnimationFrame(tick);
      return () => cancelAnimationFrame(handle);
    }
    const audio = audioRef?.current;
    if (!audio) return undefined;
    let handle = 0;
    const tick = () => {
      apply(audio.currentTime || 0);
      handle = requestAnimationFrame(tick);
    };
    const start = () => { cancelAnimationFrame(handle); handle = requestAnimationFrame(tick); };
    const stop = () => { cancelAnimationFrame(handle); apply(audio.currentTime || 0); };
    audio.addEventListener('play', start);
    audio.addEventListener('pause', stop);
    audio.addEventListener('ended', stop);
    if (!audio.paused) start();
    return () => {
      cancelAnimationFrame(handle);
      audio.removeEventListener('play', start);
      audio.removeEventListener('pause', stop);
      audio.removeEventListener('ended', stop);
    };
  }, [audioRef, apply, enabled, clockRead, clockPlaying]);
}

// Animation frames a paused overlay keeps repainting while the figure decodes its new frame.
const SETTLE_FRAMES = 30;

// A pause, a scrub or a frame step lands through `time`. Paused, `paint` repeats for
// SETTLE_FRAMES animation frames, since the figure decodes its new frame after the step.
export function useSettledPaint(audioRef, time, paint, clock = null) {
  const clockPlaying = clock ? Boolean(clock.playing) : null;
  useEffect(() => {
    paint(time);
    let handle = 0;
    let left = SETTLE_FRAMES;
    const settle = () => {
      const paused = clockPlaying !== null ? !clockPlaying : Boolean(audioRef?.current?.paused);
      if (!paused || left-- <= 0) return;
      paint(time);
      handle = requestAnimationFrame(settle);
    };
    handle = requestAnimationFrame(settle);
    return () => cancelAnimationFrame(handle);
  }, [time, paint, audioRef, clockPlaying]);
}

// Keep shot selection on the same clock as its motion, without rendering the
// whole preview every frame. timeupdate still refreshes the transport readout.
export function useShotClock(audioRef, scenes, setTime) {
  const syncShot = useCallback((t) => {
    setTime((current) => (shotAt(scenes, current) === shotAt(scenes, t) ? current : t));
  }, [scenes, setTime]);
  useSongFrames(audioRef, syncShot);
}
