/**
 * What the Video Timeline's player draws over its picture: the cut's effects, looks and shot texts on the frames the export puts them.
 *
 * The places come from server/lib/video/videoTimelineScenes.js, which the export plans from too.
 */

import { shotFilmLook } from '../../../server/lib/musicVideo/musicVideoFilmLook.js';
import { edgeSourceSec } from '../../../server/lib/video/videoTimelineCutFrames.js';
import { planTimelineScenes, timelineFinishing } from '../../../server/lib/video/videoTimelineScenes.js';
import { timelineFrameBoundaries } from '../../../server/lib/video/videoTimelineSourceSpans.js';
import { clamp } from './formatters';
import { assetUrl, findSegmentAt, historySourceDuration, segmentDuration } from './videoTimelineModel.js';

// The last picture of a segment, for an effect that holds it over the next one when a seek lands there.
function lastPicture(segment, frames, { metaFor, fps }) {
  if (segment.type === 'still') return assetUrl(segment.assetKind, segment.assetFile);
  const meta = metaFor(segment.clipId);
  const [, stem] = /^(.+)\.mp4$/i.exec(meta?.filename ?? '') ?? [];
  if (!stem) return meta?.thumbnail ? assetUrl('video-thumbnails', meta.thumbnail) : null;
  return `/data/video-poster-thumbnails/${encodeURIComponent(stem)}.at-${Math.floor(edgeSourceSec(segment, 'last', fps, frames) * 10)}.webp`;
}

/**
 * The effects of `segments` (as they play, `resolvePlaybackLanes`) on the render's frame grid: `scenes`, `dissolves` and
 * `plainCuts` as `planTimelineScenes` gives them, `fades` (the scenes with their fades through black alone), `looks`
 * (`timelineFinishing`) and `posters` (each segment's last picture by scene id).
 */
export function timelineEffectsPlan(segments, { finishing = null, metaFor, fps }) {
  const bounds = timelineFrameBoundaries(segments.map(segmentDuration), fps);
  const { scenes, dissolves, plainCuts } = planTimelineScenes(segments.map((segment) => (
    segment.type === 'still' ? segment : { ...segment, sourceSec: historySourceDuration(metaFor(segment.clipId)) }
  )), { bounds, fps });
  const known = (segment) => segment.type === 'still' || Boolean(metaFor(segment.clipId));
  return {
    segments, fps, bounds, scenes,
    dissolves: dissolves.map(({ index, ...frames }) => ({ ...frames, fromSceneId: scenes[index].sceneId })),
    // A clip whose record has not arrived says nothing about its spare footage.
    plainCuts: plainCuts.filter(({ index }) => known(segments[index]) && known(segments[index + 1])),
    // A dissolve is drawn from `dissolves`, and a beat toggle plays as a cut in the render.
    fades: scenes.map(({ cutEffect, ...scene }) => (cutEffect?.style === 'fade-black' ? { ...scene, cutEffect } : scene)),
    looks: timelineFinishing({ finishing, segments }, segments.map((_, index) => ({ index })), bounds.map((frame) => frame / fps)),
    posters: new Map(scenes.map(({ sceneId }, index) => [sceneId, lastPicture(segments[index], bounds[index + 1] - bounds[index], { metaFor, fps })])),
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

const PLAIN_CUT_REASONS = {
  dissolve: 'the dissolve into the next clip needs spare footage past both clips’ trims',
  'beat-toggle': 'the beat toggle into the next clip needs a beat grid',
};

/** One sentence per kind of effect that the preview leaves out because the render does too. */
export const plainCutNotes = (plainCuts) => Object.entries(PLAIN_CUT_REASONS).flatMap(([style, reason]) => {
  const clips = plainCuts.filter((cut) => cut.style === style).map(({ index }) => String(index + 1));
  return clips.length
    ? [`${clips.length > 1 ? 'Clips' : 'Clip'} ${new Intl.ListFormat('en').format(clips)}: ${reason}, so it plays as a cut.`] : [];
});
