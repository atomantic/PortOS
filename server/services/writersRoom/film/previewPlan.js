/**
 * What a Film preview draws: the asked shots plus the neighbours their cut effects need, placed on the whole film's frames,
 * with the window shown, the moments on the contact sheet and the name its file is kept under. preview.js renders it.
 */
import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { ServerError } from '../../../lib/errorHandler.js';
import { bt709TagFilter } from '../../../lib/ffmpeg.js';
import { filmDefaultTake, filmScript } from '../../../lib/film/filmScript.js';
import { sceneCutEffect } from '../../../lib/musicVideo/musicVideoCutEffects.js';
import { sceneWipe } from '../../../lib/musicVideo/musicVideoWipes.js';
import { timelineFps } from '../../../lib/video/videoTimelineEdits.js';
import { timelineFinishing } from '../../../lib/video/videoTimelineScenes.js';
import { timelineFrameBoundaries } from '../../../lib/video/videoTimelineSourceSpans.js';
import { FILM_PREVIEW_MAX_FRAMES } from '../../../lib/film/filmChapterValidation.js';
import { readHistorySnapshot } from '../../videoGen/history.js';
import { buildFfmpegArgs } from '../../videoTimeline/local.js';
import { timelineRenderNotes } from '../../videoTimeline/renderNotes.js';
import { notFound } from '../_shared.js';
import { assertFilmCutCurrent, filmChapterCutPlan, resolvePlannedCut } from '../filmChapterCut.js';
import { draftTextPending, getWork, isDraftTextPending, readDraftFile } from '../workManifest.js';
import { filmPreviewFrameSize } from './audioCueReference.js';

// Part of every file name: raise it when the same shots and settings must be drawn differently.
const PREVIEW_VERSION = 1;
const MAX_SEC = 20;
// Shown of the shot before and the shot after, so an effect on the cut is seen arriving and leaving.
const MARGIN_SEC = 0.5;
// A cut effect reaches at most 2 s into a shot. In a neighbour shorter than twice that, the effect on its far cut can
// reach the frames shown here, so the shot beyond it is drawn too.
const NEIGHBOUR_SEC = 4;
const EVEN_FRAMES = 6;

const refuse = (message, code, context) => new ServerError(message, { status: 422, code, ...(context ? { context } : {}) });
const sha256 = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const round3 = (value) => Math.round(value * 1e3) / 1e3;
const shotSec = (shot) => round3(shot.endSec - shot.startSec);
const takeFile = (shot) => {
  const take = filmDefaultTake(shot);
  return take?.video ? take.src.split('/').at(-1) : null;
};

function shotIndex(scenes, id) {
  const index = scenes.findIndex((shot) => shot.sceneId === id);
  if (index < 0) throw new ServerError(`There is no shot \`${id}\` in this version.`, { status: 404, code: 'NOT_FOUND' });
  return index;
}

/** The frame rate the whole film exports at. When #28368 stores a rate with the cut, this must return that one. */
function filmFps(scenes, history) {
  const clips = new Map(history.filter((entry) => entry?.id).map((entry) => [entry.filename, entry]));
  return timelineFps(scenes.map((shot) => ({ clipId: takeFile(shot) })), (file) => clips.get(file));
}

/** Seconds the effect on the cut from `out` into `into` changes before the cut and after it. */
function cutReach(out, into) {
  const effect = sceneCutEffect(out);
  const half = effect?.enabled ? effect.overlapSec / 2 : 0;
  return { half, wipe: Math.max(sceneWipe(out, 'out')?.lengthSec ?? 0, sceneWipe(into, 'in')?.lengthSec ?? 0) };
}

/** The frames worth a picture besides an even spread: each effect on a cut, in-shot effect and text of planned segments `from` to `to`. */
function effectFrames(segments, bounds, { from, to, fps }) {
  const frames = (sec) => Math.round(sec * fps);
  const picks = [];
  for (let i = Math.max(1, from); i <= to + 1 && i < segments.length; i++) {
    const [out, into] = [segments[i - 1], segments[i]];
    const { half, wipe } = cutReach(out, into);
    if (half) picks.push(bounds[i] - frames(half / 2), bounds[i] + frames(half / 2));
    if (wipe) picks.push(bounds[i] + Math.floor(frames(wipe) / 2));
    if (out.transitionOut || into.transitionIn) picks.push(bounds[i]);
  }
  for (let i = from; i <= to; i++) {
    const { glitches, textEffect } = segments[i];
    const length = (bounds[i + 1] - bounds[i]) / fps;
    // The frame after the one it starts on, where every in-shot effect is drawn.
    for (const { atSec } of glitches ?? []) if (atSec < length) picks.push(bounds[i] + frames(atSec) + 1);
    if (textEffect) picks.push(bounds[i] + frames(((textEffect.startSec ?? 0) + Math.min(textEffect.endSec ?? length, length)) / 2));
  }
  return picks;
}

const inOrder = (frames) => [...new Set(frames)].sort((a, b) => a - b);

/** The contact sheet's frames when the request names none: an even spread over the shots, and the effects it misses. */
function pickedFrames(segments, bounds, { from, to, fps, windowStart, windowEnd }) {
  const shown = bounds[to + 1] - bounds[from];
  const picked = Array.from({ length: EVEN_FRAMES }, (_, i) => bounds[from] + Math.floor(((i + 0.5) / EVEN_FRAMES) * shown));
  for (const frame of effectFrames(segments, bounds, { from, to, fps })) {
    if (picked.length === FILM_PREVIEW_MAX_FRAMES) break;
    if (frame >= windowStart && frame < windowEnd && picked.every((other) => Math.abs(other - frame) > fps / 12)) picked.push(frame);
  }
  return inOrder(picked);
}

function askedFrames(frames, { windowStart, windowEnd, clock, startShotId }) {
  // The end itself is allowed: it is the frame after the last one, which shows the last one.
  const outside = frames.find((frame) => frame < windowStart || frame > windowEnd);
  if (outside !== undefined) {
    const [fromSec, toSec] = [clock(windowStart), clock(windowEnd)];
    throw refuse(`This preview runs from ${fromSec} s to ${toSec} s of shot ${startShotId}, and atSec asks for ${clock(outside)} s.`, 'FILM_PREVIEW_TIME', { fromSec, toSec });
  }
  return inOrder(frames.map((frame) => Math.min(frame, windowEnd - 1)));
}

const NOTE_SHOT = /\b[Ss]hot ([\w-]+)/g;

/**
 * Plan a preview of `input.startShotId` to `input.endShotId` in one saved version. Refuses what the film's own render
 * would refuse for these shots. A neighbour that cannot be drawn is left out and named in `notes`.
 */
export async function planFilmPreview(workId, { startShotId, endShotId = startShotId, atSec, ...snapshot }) {
  const work = await getWork(workId);
  const draft = work.drafts.find((item) => item.id === snapshot.draftId);
  if (!draft) throw notFound('Draft version');
  const body = await readDraftFile(workId, draft.id);
  if (draft.contentHash === snapshot.contentHash && isDraftTextPending(draft, body)) throw draftTextPending();
  const cut = { ...snapshot, effects: true };
  assertFilmCutCurrent(draft, body, cut);
  const { scenes } = filmScript(body);
  const start = shotIndex(scenes, startShotId);
  const end = shotIndex(scenes, endShotId);
  if (end < start) throw refuse(`Shot ${endShotId} plays before shot ${startShotId}. Swap startShotId and endShotId.`, 'FILM_PREVIEW_RANGE');
  const requestedSec = round3(scenes[end].endSec - scenes[start].startSec);
  if (requestedSec > MAX_SEC) {
    throw refuse(`A preview shows at most ${MAX_SEC} s of film and this is ${requestedSec} s. Ask for fewer shots, or render the chapter for a shot this long.`,
      'FILM_PREVIEW_TOO_LONG', { limitSec: MAX_SEC, requestedSec });
  }

  const history = await readHistorySnapshot();
  const resolve = async (from, to) => resolvePlannedCut(filmChapterCutPlan(work, body, {
    ...cut, range: { startShotId: scenes[from].sceneId, endShotId: scenes[to].sceneId },
  }, history), { pictureOnly: true });
  const asked = await resolve(start, end);
  const notes = [];
  const neighbours = async (from, step) => {
    const found = [];
    for (let at = from, sec = 0; scenes[at] && sec < NEIGHBOUR_SEC && found.length < 2; at += step) {
      const shot = await resolve(at, at).catch((error) => {
        if (!(error.status < 500)) throw error;
        notes.push(`Shot ${scenes[at].sceneId} is left out of this preview, so its cut shows without it: ${error.message}`);
        return null;
      });
      if (!shot) break;
      found.push(shot);
      sec += shotSec(scenes[at]);
    }
    return found;
  };
  const before = (await neighbours(start - 1, -1)).reverse();
  const after = await neighbours(end + 1, 1);

  const cuts = [...before, asked, ...after];
  const first = start - before.length;
  const last = end + after.length;
  const lanes = cuts.flatMap((part) => part.lanes.segments);
  const segments = cuts.flatMap((part) => part.resolved.segments).map((segment, index) => ({ ...segment, index }));
  // The last shot drawn is not the film's last, where a fade out takes its whole length.
  if (last < scenes.length - 1) segments[segments.length - 1].cutEffect = null;

  // The film's own frames, so each cut, grain and glitch falls where the film's render puts it.
  const fps = filmFps(scenes, history);
  const filmBounds = timelineFrameBoundaries(scenes.map(shotSec), fps);
  const origin = filmBounds[first];
  const frameBounds = filmBounds.slice(first, last + 2).map((frame) => frame - origin);
  const [from, to] = [start - first, end - first];
  const into = before.length ? cutReach(segments[from - 1], segments[from]) : { half: 0 };
  const out = after.length ? cutReach(segments[to], segments[to + 1]) : { half: 0, wipe: 0 };
  const windowStart = Math.max(0, frameBounds[from] - Math.round(Math.max(MARGIN_SEC, into.half) * fps));
  const windowEnd = Math.min(frameBounds.at(-1), frameBounds[to + 1] + Math.round(Math.max(MARGIN_SEC, out.half, out.wipe) * fps));

  const clock = (frame) => round3((frame - frameBounds[from]) / fps);
  const frames = atSec
    ? askedFrames(atSec.map((sec) => frameBounds[from] + Math.round(sec * fps)), { windowStart, windowEnd, clock, startShotId })
    : pickedFrames(lanes, frameBounds, { from, to, fps, windowStart, windowEnd });

  const { width, height } = filmPreviewFrameSize(draft.finishing?.frame);
  const built = buildFfmpegArgs({ segments, canonW: width, canonH: height, fps }, 'preview.mp4', {
    pictureOnly: true, frameBounds, colorTagFilter: await bt709TagFilter(),
  });
  // Cut to the window by frame number in the graph, which also ends the decode there.
  const graph = built.args.indexOf('-filter_complex') + 1;
  const args = built.args.slice(0, -1).map((arg, index) => {
    if (index === graph) return `${arg};[outv]trim=start_frame=${windowStart}:end_frame=${windowEnd},setpts=PTS-STARTPTS[window]`;
    return arg === '[outv]' ? '[window]' : arg;
  });
  const finishing = timelineFinishing({ finishing: asked.lanes.finishing, segments: lanes }, segments, frameBounds.map((frame) => (frame + origin) / fps));
  const offsetSec = (origin + windowStart) / fps;

  const shownIds = new Set(asked.shotIds);
  const ids = cuts.flatMap((part) => part.shotIds);
  const drawn = timelineRenderNotes(built.notes, {
    project: { source: { kind: 'film' }, segments: lanes.map((segment, index) => ({ ...segment, placementId: `shot-${ids[index]}` })) },
    segments, bounds: frameBounds, fps,
  }).filter((note) => [...note.matchAll(NOTE_SHOT)].some(([, id]) => shownIds.has(id)));

  const files = [...new Set(segments.map((segment) => segment.videoPath ?? segment.assetPath))];
  const stamps = await Promise.all(files.map(async (path) => {
    const { size, mtimeMs } = await stat(path);
    return [path, size, mtimeMs];
  }));
  // Where the shots sit in the film changes the picture only through the look pass, whose grain runs on film time.
  const videoKey = sha256([PREVIEW_VERSION, args, stamps, finishing && [finishing, offsetSec]]).slice(0, 32);
  return {
    video: `${videoKey}.mp4`,
    sheet: `${videoKey}-${sha256(frames).slice(0, 12)}.jpg`,
    args, finishing, offsetSec, fps, width, height,
    durationSec: (windowEnd - windowStart) / fps,
    // On the file's own clock, for the sheet, and on the start shot's, for the reader.
    sheetTimes: frames.map((frame) => (frame - windowStart) / fps),
    timesSec: frames.map(clock),
    notes: [...notes, ...drawn],
  };
}
