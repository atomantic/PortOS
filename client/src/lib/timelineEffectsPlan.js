/**
 * What the Video Timeline's player draws over its picture: the cut's effects, looks and shot texts on the frames the export puts them.
 *
 * The places come from server/lib/video/videoTimelineScenes.js, which the export plans from too.
 */

import { shotFilmLook } from '../../../server/lib/musicVideo/musicVideoFilmLook.js';
import { edgeSourceSec } from '../../../server/lib/video/videoTimelineCutFrames.js';
import { planTimelineScenes, timelineFinishing, windowLook, windowsWithin } from '../../../server/lib/video/videoTimelineScenes.js';
import { historySourceDuration, minTrimSec, timelineFrameBoundaries } from '../../../server/lib/video/videoTimelineSourceSpans.js';
import { clamp } from './formatters';
import { videoFramePosterSrc } from './imageThumbnailSrc.js';
import { assetUrl, findSegmentAt, segmentDuration } from './videoTimelineModel.js';

// One black pixel. A clip that fades is black at that edge in the render, and an effect blends or wipes that picture.
const BLACK_PICTURE = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAkQBADs=';

// The picture of a segment at its `'first'` or `'last'` frame in the render, or null while nothing names one.
function edgePicture(segment, edge, frames, { metaFor, fps }) {
  if ((edge === 'first' ? segment.fadeInSec : segment.fadeOutSec) > 0) return BLACK_PICTURE;
  if (segment.type === 'still') return assetUrl(segment.assetKind, segment.assetFile);
  const meta = metaFor(segment.clipId);
  // Played backwards, a clip comes in on the end of its part of the file and goes out on the start.
  const endEdge = segment.reverse ? 'first' : 'last';
  // The file's own frame on the screen there. A file can have another frame rate than the cut, and its rounded trim can pass the file's end.
  const rate = meta?.fps || fps;
  const lastSec = Math.min(Math.floor(edgeSourceSec(segment, endEdge, fps, frames) * rate + 1e-6) / rate, (historySourceDuration(meta) ?? Infinity) - minTrimSec(meta?.fps));
  return videoFramePosterSrc(meta?.filename, edge === endEdge ? lastSec : segment.inSec, lastSec)
    ?? (meta?.thumbnail ? assetUrl('video-thumbnails', meta.thumbnail) : null);
}

/**
 * The effects of `segments` (as they play, `resolvePlaybackLanes`) on the render's frame grid: `scenes` and `plainCuts` as
 * `planTimelineScenes` gives them, `cutScenes` (the scenes with the cut effects the render draws), `looks`
 * (`timelineFinishing`), and `firstPictures` and `lastPictures`, each segment's pictures at its two cuts by scene id.
 */
export function timelineEffectsPlan(segments, { finishing = null, metaFor, fps }) {
  const bounds = timelineFrameBoundaries(segments.map(segmentDuration), fps);
  const { scenes, plainCuts } = planTimelineScenes(segments, { bounds, fps });
  const pictures = (edge) => new Map(scenes.map(({ sceneId }, index) => (
    [sceneId, edgePicture(segments[index], edge, bounds[index + 1] - bounds[index], { metaFor, fps })])));
  return {
    segments, fps, bounds, scenes, plainCuts,
    // A beat toggle plays as a cut in the render.
    cutScenes: scenes.map(({ cutEffect, ...scene }) => (cutEffect && cutEffect.style !== 'beat-toggle' ? { ...scene, cutEffect } : scene)),
    looks: timelineFinishing({ finishing, segments }, segments.map((_, index) => ({ index })), bounds.map((frame) => frame / fps)),
    firstPictures: pictures('first'),
    lastPictures: pictures('last'),
  };
}

/**
 * `plan` with a change to one clip that is being dragged or typed: `draft` is its `sceneId` and the changed effect fields.
 * The player follows it without planning the whole cut for every move. TransitionGlitch reads a draft's `glitches` itself.
 */
export function withEffectsDraft(plan, draft) {
  if (!plan || !draft) return plan;
  const { sceneId, glitches: _glitches, textEffect, filmLook, ...cut } = draft;
  const edit = (scene) => (scene.sceneId === sceneId ? { ...scene, ...cut } : scene);
  const next = Object.keys(cut).length ? { ...plan, scenes: plan.scenes.map(edit), cutScenes: plan.cutScenes.map(edit) } : plan;
  if (!textEffect && !filmLook) return next;
  const index = Number(sceneId);
  const [startSec, endSec] = [index, index + 1].map((edge) => plan.bounds[edge] / plan.fps);
  const windows = plan.looks?.scenes ?? [];
  return {
    ...next,
    looks: {
      filmLook: plan.looks?.filmLook ?? null,
      scenes: [
        ...windowsWithin(windows, 0, startSec),
        { startSec, endSec, filmLook: filmLook ?? windowLook(windows, startSec, endSec), textEffect: textEffect ?? plan.segments[index].textEffect },
        ...windowsWithin(windows, endSec, Infinity),
      ],
    },
  };
}

/**
 * The playhead on the render's clock. A cut between two frames falls on a whole one there, so the time is kept inside
 * the frames of the segment on screen: an effect never runs a frame ahead of its picture or behind it.
 */
export function effectsSecAt({ segments, bounds, fps }, sec) {
  const { index } = findSegmentAt(segments, sec);
  return index < 0 ? 0 : clamp(sec, bounds[index] / fps, (bounds[index + 1] - 0.01) / fps);
}

/** The entry of `looks.scenes` (a look, a shot text or both) on the frame at `sec`, or null where the film-wide look applies. */
export function finishingWindowAt({ looks, fps }, sec) {
  const at = Math.floor(sec * fps + 1e-6) / fps;
  const scene = looks?.scenes?.findLast((entry) => entry.startSec <= at);
  return scene && at < scene.endSec ? scene : null;
}

/** The Film Look over the picture in `window` (`finishingWindowAt`), or null when it changes nothing. */
export const finishingLook = ({ looks }, window) => shotFilmLook(looks, window);

/** What the preview leaves out because the render does too, from the plan's `plainCuts`, or null. */
export const plainCutNote = (plainCuts) => (plainCuts.length
  ? `${plainCuts.length > 1 ? 'Clips' : 'Clip'} ${new Intl.ListFormat('en').format(plainCuts.map((index) => String(index + 1)))}: the beat toggle into the next clip needs a beat grid, so it plays as a cut.`
  : null);
