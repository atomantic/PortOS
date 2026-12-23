/** Export a saved Film (or one chapter) as an editable OpenTimelineIO package: timeline.otio plus each referenced file once under media/. */
import { basename, extname, join } from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { ServerError } from '../../lib/errorHandler.js';
import { pipeline } from 'node:stream/promises';
import { timelineFrameBoundaries } from '../../lib/video/videoTimelineSourceSpans.js';
import { buildOtioTimeline } from '../../lib/video/otioExport.js';
import { bt709TagFilter, findFfmpeg, findFfprobe, probeFrameCount, probeVideoDuration, runFfmpegProcess } from '../../lib/ffmpeg.js';
import { mapWithConcurrency } from '../../lib/mapWithConcurrency.js';
import { withoutLocation } from '../../lib/sharing/withoutLocation.js';
import { streamStoredZip } from '../../lib/streamingZip.js';
import { resolveFilmCut } from './filmChapterCut.js';

/**
 * The timeline, plus the local files it references. Pure: the caller supplies the probed length of each audio file.
 * Looks, fades and effects are not exported; OTIO has no portable form for them. A held last frame is a gap after its clip with a marker.
 * A shot the cut retimes, reverses or mirrors is listed in `bakes`: its target is a file the caller renders at the played length.
 */
export function filmOtioPlan({ lanes, resolved, durations, markers, audioNames, generatedAudio = [] }, audioDurations = new Map(), gainAdjusted = new Map()) {
  const { fps, segments } = resolved;
  const files = new Map();
  const stage = (path, prefix) => {
    if (!files.has(path)) files.set(path, `media/${prefix}-${files.size + 1}${extname(path).toLowerCase()}`);
    return files.get(path);
  };
  const bounds = timelineFrameBoundaries(segments.map(segment => segment.duration), fps);
  const holdMarkers = [];
  const bakes = [];
  // An editor would play the take at 1x, forwards and unflipped, so these play from a rendered file instead.
  const source = (segment, index, frames, prefix, path) => {
    if (!segment.speedFps && !segment.reverse && !segment.mirror) return { target: stage(path, prefix) };
    const target = `media/baked-shot-${index + 1}.mp4`;
    bakes.push({ label: `shot ${index + 1}`, target, frames, segment });
    return { target, baked: true };
  };
  const video = segments.flatMap((segment, index) => {
    const total = Math.max(1, bounds[index + 1] - bounds[index]);
    if (segment.type === 'still') {
      const { target } = source(segment, index, total, 'image', segment.assetPath);
      return [{ label: `Shot ${index + 1}`, target, frames: total, availableFrames: total }];
    }
    const mediaFps = segment.fps || fps;
    // A held shot plays its take, then freezes the last frame: a gap of the held length follows the clip, with a marker.
    const holdFrames = segment.holdSec > 0 ? Math.min(Math.round(segment.holdSec * fps), total - 1) : 0;
    const frames = total - holdFrames;
    const { target, baked } = source(segment, index, frames, 'video', segment.videoPath);
    const sourceStart = Math.round(segment.inSec * fps);
    const clip = baked ? { label: `Shot ${index + 1}`, target, frames, availableFrames: frames } : {
      label: `Shot ${index + 1}`, target, sourceStart, frames, mediaFps,
      availableFrames: Math.max(Math.round((durations.get(segment.videoPath) ?? segment.outSec) * mediaFps), Math.ceil((sourceStart + frames) * mediaFps / fps)),
    };
    if (holdFrames <= 0) return [clip];
    holdMarkers.push({ label: `Shot ${index + 1}: hold last frame`, frame: bounds[index] + frames });
    return [clip, { label: `Shot ${index + 1} hold`, frames: holdFrames }];
  });
  const audioTracks = resolved.audioTracks.flatMap((track, index) => {
    // resolveTimeline pulls an exhausted track's offset back inside the file; the saved offset says whether the cut starts past its end.
    const sourceStart = Math.round((lanes.audio?.tracks?.[index]?.offsetSec ?? track.offsetSec) * fps);
    const requested = Math.max(1, Math.round(track.durationSec * fps));
    const available = Math.round((audioDurations.get(track.assetPath) ?? 0) * fps);
    // A probed length is the truth: never claim media beyond it, and drop tracks the cut starts past.
    const probed = available > 0;
    if (probed && sourceStart >= available) return [];
    const frames = probed ? Math.max(1, Math.min(requested, available - sourceStart)) : requested;
    return [{
      name: audioNames[index] ?? `A${index + 1}`,
      clips: [{
        label: audioNames[index] ?? `Audio ${index + 1}`, target: stage(gainAdjusted.get(index) ?? track.assetPath, 'audio'), sourceStart, frames,
        ...(generatedAudio[index] ? { metadata: { portos: { bakedGain: track.volume } } } : {}),
        availableFrames: probed ? available : sourceStart + frames, startFrame: Math.round(track.startSec * fps),
      }],
    }];
  });
  const timeline = buildOtioTimeline({
    name: lanes.name, fps, segments: video, audioTracks,
    markers: [...markers.map(({ label, shotIndex }) => ({ label, frame: bounds[shotIndex] })), ...holdMarkers].sort((a, b) => a.frame - b.frame),
  });
  return { timeline, files, bakes };
}

/**
 * Render one shot's picture at its played length with the cut's own graph, so it matches the approved film frame for frame.
 * Only the source window and its retime are carried over: a look, fade or cut effect is not exported.
 */
async function bakeShot({ label, frames, segment }, output, { resolved: { canonW, canonH, fps }, bin, dir, signal }) {
  const [{ buildFfmpegArgs }, { encode }] = await Promise.all([import('../videoTimeline/local.js'), import('../musicVideo/otioPackage.js')]);
  const { type, assetPath, videoPath, inSec, outSec, speedFps, reverse, mirror } = segment;
  // A second of spare last frame, trimmed back to `frames`, absorbs rounding at any rate.
  const picture = { type, assetPath, videoPath, inSec, outSec, speedFps, reverse, mirror, duration: frames / fps + 1, holdSec: 1 };
  const { args } = buildFfmpegArgs({ segments: [picture], canonW, canonH, fps }, output,
    { pictureOnly: true, pictureFrameCounts: [frames], colorTagFilter: await bt709TagFilter() });
  // Its progress report shares stderr and would push a failure's cause (a full disk) out of the tail encode reads.
  args.splice(args.indexOf('-progress'), 2);
  await encode(bin, args, dir, signal, label);
  // Without ffprobe the count cannot be read (only still-picture films get this far); FFmpeg's own success stands.
  if (await findFfprobe() && await probeFrameCount(output) !== frames) {
    throw new ServerError(`Could not render the full frame range of ${label}.`, { status: 422, code: 'OTIO_MEDIA_ENCODE_FAILED' });
  }
}

/** Stream the package to `res`. Bakes are short and finish before the first byte, so there is no job and every refusal throws first. */
export async function streamFilmOtioExport(workId, input, res, { signal } = {}) {
  const cut = await resolveFilmCut(workId, input);
  const paths = [...new Set(cut.resolved.audioTracks.map(track => track.assetPath))];
  const audioDurations = new Map(await mapWithConcurrency(paths, 4, async path => [path, await probeVideoDuration(path)]));
  // OTIO has no portable volume control. Bake the generated cue's level into an export-only
  // copy of its audio; preserve the source range and leave the library file untouched.
  const adjusted = new Map();
  const gainTracks = cut.resolved.audioTracks.map((track, index) => ({ track, index }))
    .filter(({ track, index }) => cut.generatedAudio[index] && track.volume !== 1);
  const dir = await mkdtemp(join(tmpdir(), 'portos-film-otio-'));
  try {
    let bin = null;
    const ffmpeg = async (purpose) => {
      bin ??= await findFfmpeg();
      if (!bin) throw new ServerError(`Install FFmpeg to export ${purpose}.`, { status: 422 });
      return bin;
    };
    for (const { track, index } of gainTracks) {
      const path = join(dir, `cue-${index}.wav`);
      const encoded = await runFfmpegProcess({ bin: await ffmpeg('the generated cue at its saved level'), args: ['-nostdin', '-v', 'error', '-i', track.assetPath,
        '-map', '0:a:0', '-af', `volume=${track.volume}`, '-c:a', 'pcm_s24le', '-y', path], signal, timeoutMs: 120_000 });
      if (!encoded.ok) throw new ServerError('Could not export a generated cue at its saved level.', { status: 422 });
      adjusted.set(index, path);
    }
    const { timeline, files, bakes } = filmOtioPlan(cut, audioDurations, adjusted);
    for (const bake of bakes) {
      const path = join(dir, basename(bake.target));
      await bakeShot(bake, path, { resolved: cut.resolved, bin: await ffmpeg('retimed, reversed or mirrored shots'), dir, signal });
      files.set(path, bake.target);
    }
    // An uploaded take or picture keeps the place its phone recorded. The package gets a copy without it; the library file stays as it is.
    await mapWithConcurrency([...files], 4, async ([path, target]) => {
      const kind = /^media\/(audio|image|video)-/.exec(target)?.[1];
      if (!kind) return;
      const shared = await withoutLocation(path, join(dir, basename(target)), { kind, signal });
      if (shared === path) return;
      files.delete(path);
      files.set(shared, target);
    });
    async function* entries() {
      yield { name: 'timeline.otio', data: JSON.stringify(timeline, null, 2) };
      for (const [path, target] of files) yield { name: target, path };
    }
    res.set({ 'Content-Type': 'application/zip', 'Content-Disposition': 'attachment; filename="film-timeline.zip"' });
    await pipeline(streamStoredZip(entries(), { signal }), res, { signal });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
