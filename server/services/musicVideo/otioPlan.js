/** Plan a portable editorial cut from the same scene and take resolution as the renderer. */

import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import { basename, dirname, extname } from 'node:path';
import { findFfmpeg, findFfprobe, hasAudioStream, probeVideoDuration, probeVideoGeometry, safeUnder } from '../../lib/ffmpeg.js';
import { PATHS } from '../../lib/fileUtils.js';
import { round3 } from '../../lib/primitives/roundNumber.js';
import { ServerError } from '../../lib/errorHandler.js';
import { isPathInsideDir } from '../../lib/pathSafety.js';
import { handheldFfmpegFilter } from '../../lib/handheldCamera.js';
import { clipNeedsMoreFootage } from '../../lib/musicVideo/musicVideoLayers.js';
import { endingParts, endingSeconds } from '../../lib/musicVideo/musicVideoEnding.js';
import { normalizeTitleCard, titleCardVisible } from '../../lib/musicVideo/musicVideoTitleCard.js';
import { songAudioChange } from '../../lib/musicVideo/musicVideoSongAudio.js';
import { normalizeMusicVideoGrade } from '../../lib/musicVideo/musicVideoGrade.js';
import { templateEffects } from '../../lib/musicVideo/musicVideoTemplateEffects.js';
import { activeShotColorMatch, colorMatchVideoFilter } from '../../lib/shotColorMatch.js';
import { musicVideoRenderLayout } from './render/renderFfmpegArgs.js';
import { planMusicVideoRoughCut } from './render/renderPlan.js';
import { resolveMasterAudioPath } from './masterAudioPath.js';
import { projectFrameHold } from './frameHold.js';
import { FFMPEG_MISSING_MESSAGE } from '../../lib/ffmpeg/missing.js';

// FFmpeg inputs are local media only. In particular a playlist, concat script
// or sequence demuxer must not open a second file selected by the input.
export const OTIO_INPUT_OPTIONS = Object.freeze([
  '-protocol_whitelist', 'file',
  '-format_whitelist', 'mov,matroska,webm,avi,mpegts,mpeg,mp3,wav,aac,aiff,flac,ogg,opus,mp4,jpeg_pipe,png_pipe,webp_pipe,image2,bmp_pipe,tiff_pipe',
]);
const RASTER_IMAGES = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.tiff', '.tif']);
const NATIVE_CONTAINERS = new Set(['.mp4', '.m4v', '.mov', '.webm', '.mkv', '.avi']);
const NON_FOOTAGE_MODES = new Set(['blender', 'code', 'eidoverse']);
const STEREO_PCM_BYTES_PER_SEC = 48000 * 2 * 3;
const MEZZANINE_BYTES_PER_SEC = 2_500_000;

const fileIdentity = info => ({ bytes: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, ino: info.ino });

async function localAsset(root, filename, files) {
  const candidate = safeUnder(root, filename);
  if (!candidate || /[%*?]/.test(filename)) return null;
  try {
    const [path, base] = await Promise.all([realpath(candidate), realpath(root)]);
    if (!isPathInsideDir(base, path) || /[%*?]/.test(basename(path))) return null;
    if (root === PATHS.images && !RASTER_IMAGES.has(extname(path).toLowerCase())) return null;
    const info = await stat(path);
    if (!info.isFile() || info.size <= 0) return null;
    await access(path, constants.R_OK);
    files.set(path, fileIdentity(info));
    return path;
  } catch {
    return null;
  }
}

function bakeReasons(clip, fps, frames, sourceStart, filter, grade, canvas) {
  if (clip.layer) return [clip.layer];
  const reasons = [];
  if (clip.reverse) reasons.push('reverse');
  if (clip.mirror) reasons.push('mirror');
  if (clip.rate && clip.rate !== 1) reasons.push('speed');
  if (clip.leadSec) reasons.push('first-frame-hold');
  if ((sourceStart + frames) / fps > clip.mediaDuration + 1e-6) reasons.push(clip.loop ? 'loop' : 'last-frame-hold');
  if (clip.cameraFrame || clip.overscan || clip.frameFit === 'vhs' || clip.frameFit === 'still') reasons.push('picture-fit');
  if (Math.abs(clip.width / clip.height - canvas.width / canvas.height) > 0.02) reasons.push('aspect-fit');
  if (!NATIVE_CONTAINERS.has(extname(clip.videoPath).toLowerCase())) reasons.push('container');
  if (filter.handheld) reasons.push('handheld');
  if (filter.color) reasons.push('color-match');
  if (grade) reasons.push('grade');
  return reasons;
}

function planCut(project, { clips, coldOpen, aspect, problems }, audioDuration) {
  const canvas = musicVideoRenderLayout(clips.some(clip => !clip.layer) ? clips : coldOpen?.clips || [], aspect);
  const { fps } = canvas;
  const audioFrames = Math.round((audioDuration || 0) * fps);
  const scenes = new Map([...(project.scenes || [])].sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    .map((scene, i) => [scene.sceneId, { scene, number: i + 1, label: `Shot ${i + 1}` }]));
  const clipLabel = clip => scenes.get(clip.intercutOf || clip.cardOf || clip.sceneId)?.label || 'Shot';
  const segments = [];
  const markers = [];
  const hardCuts = [];
  const unplaced = [];
  const shotStarts = new Map();
  const sources = new Map();
  let cursor = 0;

  const putGap = (label, frames, start, reason) => {
    segments.push({ label, startFrame: start, frames, reasons: [reason] });
    markers.push({ label, frame: start });
  };
  const addPart = (clip, label, start, frames) => {
    const shot = scenes.get(clip.sceneId);
    const scene = shot?.scene;
    const effects = templateEffects(project, scene);
    // The render's trim is on the output clock. Native segments have no speed or lead.
    const sourceStart = Math.round(clip.inSec * fps);
    const filter = {
      handheld: handheldFfmpegFilter({ shake: effects.handheld, steps: effects.handheldSteps, seed: shot?.number ?? 1 }, canvas),
      color: clip.videoPath ? colorMatchVideoFilter(activeShotColorMatch(project, scene)) : null,
    };
    const grade = normalizeMusicVideoGrade(project.composition?.grade);
    const reasons = bakeReasons(clip, fps, frames, sourceStart, filter, grade, canvas);
    const segment = { label, startFrame: start, frames, reasons };
    if (reasons.length) {
      segment.target = `media/segment-${segments.length + 1}.mp4`;
      segment.availableFrames = frames;
      segment.clip = clip;
      segment.filter = filter;
      segment.grade = grade;
    } else {
      if (!sources.has(clip.videoPath)) {
        const ext = extname(clip.videoPath).toLowerCase();
        sources.set(clip.videoPath, `media/source-${sources.size + 1}${ext}`);
      }
      segment.target = sources.get(clip.videoPath);
      segment.sourceStart = sourceStart;
      segment.availableFrames = Math.round(clip.mediaDuration * clip.fps);
      segment.mediaFps = clip.fps;
    }
    segments.push(segment);
  };

  function addSequence(sequence) {
    const start = cursor;
    let elapsed = 0;
    const first = new Map();
    const last = new Map();
    for (const clip of sequence) {
      if (clip.intercutOf) continue;
      if (!first.has(clip.sceneId)) first.set(clip.sceneId, clip);
      last.set(clip.sceneId, clip);
    }
    let previous = null;
    for (const clip of sequence) {
      const label = clipLabel(clip);
      const at = cursor;
      elapsed += clip.outSec - clip.inSec;
      cursor = start + Math.round(elapsed * fps);
      if (cursor <= at) {
        unplaced.push({ label, reason: 'subframe-span' });
        continue;
      }
      if (!shotStarts.has(clip.sceneId)) shotStarts.set(clip.sceneId, at);
      const outgoing = previous && last.get(previous.sceneId) === previous;
      const incoming = first.get(clip.sceneId) === clip;
      const transitions = [
        ...(outgoing ? [previous.transitionOut, previous.wipeOut?.style, incoming ? previous.cutEffect?.style : null] : []),
        ...(incoming ? [clip.transitionIn, clip.wipeIn?.style] : []),
      ].filter(Boolean);
      if (previous && previous.sceneId !== clip.sceneId && transitions.length) {
        hardCuts.push({ frame: at, effects: [...new Set(transitions)] });
        markers.push({ frame: at, label: `Hard cut into ${label.toLowerCase()}` });
      }
      previous = clip;
      const frames = cursor - at;
      if (clip.layer === 'gap') {
        putGap(`${label} missing take`, frames, at, 'missing-picture');
        continue;
      }
      const available = clipNeedsMoreFootage({ loop: clip.loop, holdLastFrame: clip.holdLastFrame, spanSec: frames / fps, clipSec: clip.sourceSec })
        ? Math.max(0, Math.min(frames, Math.floor(clip.sourceSec * fps))) : frames;
      if (available > 0) addPart(clip, label, at, available);
      if (available < frames) putGap(`${label} needs more footage`, frames - available, at + available, 'insufficient-coverage');
    }
  }

  addSequence(coldOpen?.clips || []);
  const coldOpenFrames = cursor;
  addSequence(clips);
  if (cursor < coldOpenFrames + audioFrames) {
    putGap('Uncut song tail', coldOpenFrames + audioFrames - cursor, cursor, 'uncut-song-tail');
  }
  // The ending plays after the song; the package carries it only as a named gap to cut in.
  const endingSec = endingSeconds(project);
  if (endingSec > 0) {
    const names = endingParts(project).map(part => (part.kind === 'floor' ? 'cutting room floor' : 'credits')).join(' / ');
    putGap(`Ending: ${names}, ${round3(endingSec)} s`, Math.max(1, Math.round(endingSec * fps)), Math.max(cursor, coldOpenFrames + audioFrames), 'ending');
  }
  const warnings = [...problems.map(({ sceneId, reason }) => ({
    label: scenes.get(sceneId)?.label || 'Shot', frame: shotStarts.get(sceneId) ?? null, reason,
  })), ...unplaced];
  return { canvas, audioFrames, coldOpenFrames, segments, markers, hardCuts, warnings, sources, fps };
}

export async function inspectOtioPlan(project) {
  const files = new Map();
  const localMedia = (root, name) => localAsset(root, name, files);
  const resolvedAudio = await resolveMasterAudioPath(project).catch(err => {
    if (['AUDIO_MISSING', 'NO_AUDIO', 'NOT_FOUND'].includes(err.code)) return null;
    throw err;
  });
  const audioPath = resolvedAudio && await localMedia(dirname(resolvedAudio), basename(resolvedAudio));
  const [ffmpeg, ffprobe, hasAudio, duration] = await Promise.all([
    findFfmpeg(), findFfprobe(),
    audioPath && hasAudioStream(audioPath, { inputOptions: OTIO_INPUT_OPTIONS }),
    audioPath && probeVideoDuration(audioPath, { inputOptions: OTIO_INPUT_OPTIONS }),
  ]);
  const audioDuration = hasAudio ? duration : null;
  const timingChange = resolvedAudio && songAudioChange(project, basename(resolvedAudio));
  const draft = timingChange ? {
    ...project,
    ...(timingChange.analysisStale ? { audioAnalysis: null } : {}),
    ...(timingChange.lyricsStale ? { lyricCues: [] } : {}),
  } : project;
  const picture = await planMusicVideoRoughCut(draft, audioDuration && audioPath, {
    localMedia, probeGeometry: path => probeVideoGeometry(path, { inputOptions: OTIO_INPUT_OPTIONS }),
  });
  const plan = planCut(project, picture, audioDuration);
  const blocking = [];
  if (!ffmpeg || !ffprobe) blocking.push(FFMPEG_MISSING_MESSAGE);
  if (!plan.audioFrames) blocking.push('Add a readable local song master before exporting.');
  // These modes keep rendered output outside scene.videoHistoryId, so the
  // rough cut sees only gaps; refuse rather than package a silent-picture ZIP.
  if (NON_FOOTAGE_MODES.has(project.composition?.mode) && !plan.segments.some(segment => segment.target)) {
    blocking.push(project.composition.mode === 'blender'
      ? 'Editable cut export packages footage and still board cuts, and this Blender film has none. Use Shots \u203a Blender film \u203a Cut to export the film.'
      : `Editable cut export packages footage and still board cuts, and this ${project.composition.mode} project has none to package.`);
  }
  const hasExtraAudio = project.soundBed || project.audioLayers?.length || project.scenes?.some(scene => scene.clipSound || scene.preMusic);
  const report = {
    fps: plan.fps,
    coldOpenFrames: plan.coldOpenFrames,
    audioFrames: plan.audioFrames,
    segments: plan.segments.map(({ label, startFrame, frames, target, reasons }) => ({
      label, startFrame, frames, ...(target ? { target } : {}), mode: target ? (reasons.length ? 'baked' : 'native') : 'gap', reasons,
    })),
    hardCuts: plan.hardCuts,
    warnings: [...plan.warnings, ...(timingChange ? [{ label: 'Song master', frame: plan.coldOpenFrames, reason: 'song-timing-stale' }] : [])],
    omitted: [
      'Composition code, lyric overlays, camera displays, image treatments, in-shot glitches and film looks',
      ...(hasExtraAudio ? ['Sound bed, audio layers, shot sound and cold open audio'] : []),
      ...(titleCardVisible(normalizeTitleCard(project.titleCard)) ? ['Title card'] : []),
      ...(endingSeconds(project) > 0 ? ['Ending (credits and cutting room floor are a gap in this cut)'] : []),
      ...(projectFrameHold(project) ? ['Frame hold'] : []),
    ],
    blocking,
    estimatedBytes: [...plan.sources.keys()].reduce((total, path) => total + files.get(path).bytes, 0)
      + Math.ceil((audioDuration || 0) * STEREO_PCM_BYTES_PER_SEC)
      + plan.segments.reduce((total, segment) => total + (segment.clip ? Math.ceil(segment.frames / plan.fps * MEZZANINE_BYTES_PER_SEC) : 0), 0),
  };
  // Photo sequences inspect their files concurrently. Their resolution order
  // must not change the token for an otherwise identical cut.
  const fileBasis = [...files].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
  const inspection = createHash('sha256').update(JSON.stringify({ report, files: fileBasis, segments: plan.segments })).digest('hex');
  return { ...plan, audioPath, ffmpeg, report, inspection, files };
}


// Do not publish a package when a source was replaced during the build.
export async function assertOtioSourcesCurrent(files) {
  for (const [path, expected] of files) {
    const info = await stat(path).catch(() => null);
    if (!info?.isFile() || Object.entries(fileIdentity(info)).some(([key, value]) => value !== expected[key])) {
      throw new ServerError('Local media changed during export. Check the cut again.', { status: 409, code: 'OTIO_PREFLIGHT_CHANGED' });
    }
  }
}
