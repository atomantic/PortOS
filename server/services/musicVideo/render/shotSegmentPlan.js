/**
 * Music Video — per-shot render segments for composed footage renders.
 *
 * A composed final render used to be one ffmpeg graph over every shot, one
 * overlay capture over the whole song and one film look pass over the whole
 * cut, so tuning one shot re-drew the full film. Here each section of the cut
 * is its own cached segment, in two stages:
 *
 *   base  the section's frames from buildMusicVideoFfmpegArgs' segment mode
 *         (the same chain the whole-film graph draws there: cut effects from
 *         the next shot, fades, grade, glitches and the typography over it),
 *         keyed on everything that reaches those pixels.
 *   match the base through the shot's color match, when one is on. Off inserts
 *         no filter and leaves the cache key unchanged, so the previous file
 *         still serves.
 *   look  the matched base (or the base, when matching is off) re-captured
 *         through the shot's film look (its own pinned look, else the video's)
 *         on song time, keyed on the base, the match and the look.
 *
 * A look change redoes only the look stage, a shot change only that shot.
 * The final render renders what is missing, joins the segments by stream copy
 * and lays the song under them once. Segments live under data/ per project
 * and are machine-local (excluded from backups, regenerable).
 *
 * Storage: `ephemeral-file` — machine-local, never federated. Content-addressed
 * by everything that reaches their pixels, so a stale segment is never reused;
 * dropped with the project and pruned when a final render publishes.
 */

import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { atomicWrite, readJSONFile } from '../../../lib/fileUtils.js';
import { createKeyCachedQueue } from '../../../lib/createKeyCachedQueue.js';
import { ServerError } from '../../../lib/errorHandler.js';
import { supportsSetparamsFilter } from '../../../lib/ffmpeg.js';
import { shotCamera, shotFilmLook } from '../../../lib/musicVideo/musicVideoFilmLook.js';
import { activeShotColorMatch, segmentCacheName, segmentLookHashPayload } from '../../../lib/shotColorMatch.js';
import { normalizeTitleCard, titleCardSteady } from '../../../lib/musicVideo/musicVideoTitleCard.js';
import { projectFrameHold } from '../frameHold.js';
import { endingParts } from '../../../lib/musicVideo/musicVideoEnding.js';
import { buildMusicVideoFfmpegArgs } from './renderFfmpegArgs.js';
import { planMusicVideoRender } from './renderPlan.js';
import { composedLyricWindows, projectTypographyPlan } from '../composition/composition.js';
import { typographyOverlayWindows } from '../composition/compositionRender.js';
import { lyricOverlayDocumentData } from '../lyrics/lyricPlaythrough.js';
import { getMusicVideoOutroStats } from '../statsOutro.js';
import { coldOpenAudioShots } from '../coldOpen.js';
import { shotSegmentDir } from './shotSegmentPaths.js';
import { requireProject } from '../requireProject.js';

export { shotSegmentDir };
// Bump when a segment's encode changes in a way its key cannot see.
const SHOT_SEGMENT_VERSION = 1;
export const segmentOwnerWrites = createKeyCachedQueue();
export const segmentOwnersFile = dir => join(dir, 'segments.json');

// A content-addressed base may be shared by more than one shot. Keep all
// owners observed on new renders and cache hits; a legacy single-owner entry
// is not complete enough to justify deleting bytes while another shot is stale.
export async function rememberSegmentOwners(plan, segments) {
  if (!segments.some(segment => segment.baseKey)) return;
  await segmentOwnerWrites(plan.dir, async () => {
    const owners = await readJSONFile(segmentOwnersFile(plan.dir), {}, { strict: true });
    let changed = false;
    for (const segment of segments) {
      if (!segment.baseKey) continue;
      const previous = owners[segment.baseKey];
      const sceneId = segment.sceneId || null;
      const known = Array.isArray(previous?.sceneIds);
      const ids = known ? previous.sceneIds : previous ? [previous.sceneId ?? null] : [];
      if (known && ids.includes(sceneId)) continue;
      owners[segment.baseKey] = { sceneId, sceneIds: [...new Set([...ids, sceneId])],
        ...(previous && (!known || previous.legacyIncomplete) && { legacyIncomplete: true }) };
      changed = true;
    }
    if (changed) await atomicWrite(segmentOwnersFile(plan.dir), owners);
  });
}

export const rememberSegmentOwner = (plan, segment) => rememberSegmentOwners(plan, [segment]);
// Timed text this far outside a segment is left out of its key: a lyric line
// or cue edit elsewhere in the song does not re-render it.
const KEY_MARGIN_SEC = 5;
const SEGMENT_TAG = 'setparams=range=tv:color_primaries=bt709:color_trc=bt709:colorspace=bt709';

export const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 32);
// A segment's film-look file is keyed by its base file, its place in the song
// and the (normalized) look, so any look's files can be found again from the plan.
// A color match joins the key only while it is on, so turning it off finds the
// file this segment had before matching existed.
const segmentLookKey = ({ baseKey, startSec, matchKey, titleCard, titleCardUntilSec }, look, fps) => hash(segmentLookHashPayload({
  version: SHOT_SEGMENT_VERSION, baseKey, look, startSec, fps, matchKey, titleCard, titleCardUntilSec,
}));
export const segmentLookPath = (plan, segment, look) => join(plan.dir, `${segment.outro ? 'outro-' : ''}${segment.baseKey}-${segmentLookKey(segment, look, plan.fps)}.mp4`);

// The file a segment is delivered as. Matching off leaves the base and look
// paths exactly as they were; matching on writes a file ahead of the look.
function finishSegment(fields, { project, scene, fps, dir, prefix = '' }) {
  const match = scene ? activeShotColorMatch(project, scene) : null;
  const matchKey = match ? hash(match) : null;
  const lookKey = fields.look ? segmentLookKey({ ...fields, matchKey }, fields.look, fps) : null;
  return {
    ...fields,
    lookKey,
    path: join(dir, segmentCacheName({ baseKey: fields.baseKey, lookKey, matchKey, prefix })),
    ...(match ? { match, matchKey, matchPath: join(dir, segmentCacheName({ baseKey: fields.baseKey, matchKey, prefix })) } : {}),
  };
}

// A present shot or camera look, including an explicit Clean, does not follow the video-wide look cache.
const hasOwnLook = (project, scene) => {
  const cameraLook = shotCamera(project, scene)?.filmLook;
  return !!((scene?.filmLook && typeof scene.filmLook === 'object') || (cameraLook && typeof cameraLook === 'object'));
};

/**
 * `value` with every timed entry (an object carrying a finite `startSec`) that
 * lies wholly outside `[lo, hi]` removed, at any depth — the part of a page's
 * data a segment's frames can depend on, for its key. Pure.
 */
function windowedKeyData(value, lo, hi) {
  const outside = (v) => v && typeof v === 'object' && Number.isFinite(v.startSec)
    && (v.startSec > hi || (Number.isFinite(v.endSec) ? v.endSec : v.startSec) < lo);
  if (Array.isArray(value)) return value.filter((v) => !outside(v)).map((v) => windowedKeyData(v, lo, hi));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, windowedKeyData(v, lo, hi)]));
  return value;
}

// Each input file stands in the key as its size and modification time, so a
// replaced clip or still re-renders while an unchanged one keeps its segment.
async function fingerprintArgs(args) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const value = args[i];
    if (args[i - 1] === '-i' && !value.startsWith('@')) {
      const info = await stat(value).catch(() => null);
      out.push(info ? `${value}|${info.size}|${Math.round(info.mtimeMs)}` : `${value}|missing`);
    } else out.push(value);
  }
  return out;
}

/**
 * Plan a composed project's segments: the same preflight and clip plan as the
 * final render, then each section's keys and cache paths. Throws the render's
 * own refusals (each names its shots and the fix). Reads files, writes nothing.
 * `options.decode: false` skips the performance-take review's ffmpeg decode.
 */
export async function planShotSegments(project, options) {
  if (project?.composition?.mode !== 'composed') {
    throw new ServerError('Shot renders need the composed render style', { status: 409, code: 'SHOT_RENDER_NEEDS_COMPOSED' });
  }
  const { ffmpeg, audioPath, clips, coldOpen, audioDurationSec, soundBed, aspect, problems } = await planMusicVideoRender(project, options);
  const grade = project.composition?.grade;
  const beats = project.audioAnalysis?.beats;
  const common = { audioDurationSec, grade, beats, aspect };
  const full = buildMusicVideoFfmpegArgs(clips, audioPath, join(tmpdir(), 'portos-segment-plan.mp4'), common);
  const { sections, totalDuration, canonW: width, canonH: height, fps, voices } = full;
  const { cues, style } = projectTypographyPlan(project, clips, sections, totalDuration);
  const card = normalizeTitleCard(project.titleCard);
  // Held pictures are finished before the card is drawn, even on neutral shots.
  const deferredTitleCard = titleCardSteady(card) && projectFrameHold(project) ? card : null;
  const lyricWindows = composedLyricWindows(project, totalDuration);
  const lyricData = lyricWindows.length ? lyricOverlayDocumentData(project, { width, height, fps, durationSec: totalDuration }) : null;
  const tagFilter = await supportsSetparamsFilter() ? SEGMENT_TAG : null;
  const lastFrame = Math.round(totalDuration * fps);
  const dir = shotSegmentDir(project.id);
  const scenes = new Map((project.scenes || []).map((scene) => [scene.sceneId, scene]));
  const segments = [];
  for (const [index, section] of sections.entries()) {
    const startFrame = Math.round(section.startSec * fps);
    if (startFrame >= lastFrame) break;
    const window = { startFrame, endFrame: Math.min(Math.round(section.endSec * fps), lastFrame) };
    const segment = { index, maxFrames: window.endFrame - startFrame, tagFilter };
    const bare = buildMusicVideoFfmpegArgs(clips, audioPath, '@out', { ...common, segment });
    const scene = scenes.get(bare.shotId);
    const look = shotFilmLook(project, scene);
    const liftCard = titleCardSteady(card) && (look || deferredTitleCard);
    const segmentCues = liftCard ? cues.filter((cue) => !cue.titleCard) : cues;
    const titleCard = liftCard && !deferredTitleCard && cues.some((cue) => cue.titleCard && cue.startSec < window.endFrame / fps && cue.endSec > startFrame / fps) ? card : null;
    const overlayPages = typographyOverlayWindows({ cues: segmentCues, lyricWindows, fps, durationSec: totalDuration, window });
    const placeholders = overlayPages.flatMap(({ name, windows }) => windows.map((w, k) => ({ path: `@overlay/${name}/${k}`, startSec: w.startSec })));
    const built = placeholders.length ? buildMusicVideoFfmpegArgs(clips, audioPath, '@out', { ...common, overlays: placeholders, segment }) : bare;
    const lo = built.startSec - KEY_MARGIN_SEC;
    const hi = built.endSec + KEY_MARGIN_SEC;
    const nearEnd = hi >= totalDuration;
    const overlayKey = {
      ...(overlayPages.some((p) => p.name === 'doc') ? { doc: { cues: windowedKeyData(segmentCues, lo, hi), style, ...(nearEnd ? { totalDuration } : {}) } } : {}),
      ...(overlayPages.some((p) => p.name === 'lyrics') ? { lyrics: windowedKeyData({ ...lyricData, render: nearEnd ? lyricData.render : null }, lo, hi) } : {}),
    };
    const baseKey = hash({ v: SHOT_SEGMENT_VERSION, args: await fingerprintArgs(built.args), overlays: overlayKey, width, height, fps });
    // Each segment belongs to the shot whose span it plays in, so a shot's
    // render, look and cached files cover exactly its own time on the song.
    segments.push(finishSegment({
      index, sceneId: built.shotId, layer: built.layer, startSec: built.startSec, endSec: built.endSec,
      startFrame, frames: built.frames, window, segment, look, baseKey, cues: segmentCues, titleCard, titleCardUntilSec: totalDuration, ownLook: hasOwnLook(project, scene),
      basePath: join(dir, `${baseKey}.mp4`),
    }, { project, scene, fps, dir }));
  }
  if (!segments.length) throw new ServerError('Nothing to render — no shot spans a frame of the song', { status: 422, code: 'NO_SCENE_CLIPS' });
  const songFrames = segments.reduce((sum, s) => sum + s.frames, 0);
  const songSec = songFrames / fps;
  const outro = await planOutroSegment(project, { dir, width, height, fps, offsetSec: songSec });
  const opening = coldOpen ? await planColdOpenSegments(project, coldOpen, { dir, width, height, fps, grade, aspect, tagFilter }) : null;
  return {
    project, ffmpeg, audioPath, soundBed, voices, clips, common, cues, style, lyricWindows,
    // A draft's held, stand-in and missing shots (renderPlan.js); undefined for a final.
    problems,
    width, height, fps, totalDuration, songSec, outro, dir, deferredTitleCard,
    // The song's shot spans (sceneId = the clip's own shot, partners included), for the stepped hold.
    sections,
    // The cold open's shots lead the cut, on song time before 0.
    segments: opening ? [...opening.segments, ...segments] : segments,
    coldOpen: opening,
  };
}

/**
 * The cold open's sections (shots marked before the song) as segments of the
 * song's frame, ahead of the first note: each on song time before 0, so a
 * look's grain runs on into the song, with no typography over it. `audio` is
 * what each shot sounds like (coldOpen.js), mixed when the cut is stitched.
 */
async function planColdOpenSegments(project, coldOpen, { dir, width, height, fps, grade, aspect, tagFilter }) {
  const common = { grade, aspect, canvas: { width, height, fps } };
  const full = buildMusicVideoFfmpegArgs(coldOpen.clips, null, join(tmpdir(), 'portos-cold-open-plan.mp4'), common);
  const leadSec = full.sections.reduce((end, section) => Math.max(end, section.endSec), 0);
  const scenes = new Map((project.scenes || []).map((scene) => [scene.sceneId, scene]));
  const segments = [];
  for (const [index] of full.sections.entries()) {
    const segment = { index, tagFilter };
    const built = buildMusicVideoFfmpegArgs(coldOpen.clips, null, '@out', { ...common, segment });
    const baseKey = hash({ v: SHOT_SEGMENT_VERSION, coldOpen: true, args: await fingerprintArgs(built.args), width, height, fps });
    const scene = scenes.get(built.shotId);
    const look = shotFilmLook(project, scene);
    const startSec = built.startSec - leadSec;
    segments.push(finishSegment({
      index, coldOpen: true, sceneId: built.shotId, layer: built.layer, startSec, endSec: built.endSec - leadSec,
      startFrame: Math.round(startSec * fps), frames: built.frames, segment, look, baseKey, ownLook: hasOwnLook(project, scene),
      basePath: join(dir, `${baseKey}.mp4`),
    }, { project, scene, fps, dir }));
  }
  const audio = await coldOpenAudioShots(project, segments.map((segment) => ({ sceneId: segment.sceneId,
    clip: coldOpen.clips.find((clip) => clip.sceneId === segment.sceneId) || null, durationSec: segment.frames / fps })));
  return { clips: coldOpen.clips, common, segments, audio, durationSec: segments.reduce((sum, segment) => sum + segment.frames, 0) / fps };
}

async function planOutroSegment(project, { dir, width, height, fps, offsetSec }) {
  const parts = endingParts(project);
  if (!parts.length) return null;
  const durationSec = parts.reduce((sum, part) => sum + part.durationSec, 0);
  const stats = parts.some((part) => part.kind === 'floor') ? await getMusicVideoOutroStats(project) : null;
  // A floor-only ending keeps the key it had before credits existed, so its cached file still serves.
  const outro = parts.length === 1 && parts[0].kind === 'floor' ? parts[0].outro : parts;
  const baseKey = hash({ v: SHOT_SEGMENT_VERSION, outro, stats, width, height, fps });
  const look = shotFilmLook(project, null);
  const lookKey = look ? segmentLookKey({ baseKey, startSec: offsetSec }, look, fps) : null;
  return {
    outro: true, stats, startSec: offsetSec, durationSec, frames: Math.round(durationSec * fps), look, baseKey, lookKey,
    basePath: join(dir, `outro-${baseKey}.mp4`),
    path: join(dir, lookKey ? `outro-${baseKey}-${lookKey}.mp4` : `outro-${baseKey}.mp4`),
  };
}

export const videoLookSegments = (plan) => [...plan.segments.filter((s) => !s.ownLook), ...(plan.outro ? [plan.outro] : [])];

export async function planForLooks(projectId, options) {
  const project = await requireProject(projectId);
  if (project.composition?.mode !== 'composed') return { project, plan: null };
  const plan = await planShotSegments(project, options).catch((err) => {
    if (!err?.status || err.status >= 500) throw err;
    return { error: { message: err.message, code: err.code || null } };
  });
  return { project, plan };
}
