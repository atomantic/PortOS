/** Render and stitch planned Music Video segment files. */

import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  copyFile,
  mkdir,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { availableParallelism, tmpdir, totalmem } from 'node:os';
import { join } from 'node:path';
import { anyAbortSignal } from '../../../lib/requestAbort.js';
import { ServerError } from '../../../lib/errorHandler.js';
import {
  AAC_ENCODE_ARGS,
  BT709_CONTAINER_ARGS,
  H264_ENCODE_ARGS,
  runFfmpegProcess,
} from '../../../lib/ffmpeg.js';
import { filterGraphViaFile } from '../../../lib/ffmpegFilterGraph.js';
import { colorMatchVideoFilter } from '../../../lib/shotColorMatch.js';
import { buildSongAudioMix } from '../clipSoundMix.js';
import { buildMusicVideoFfmpegArgs } from './renderFfmpegArgs.js';
import { removeCompositionScratch, renderTypographyOverlays, typographyOverlayWindows } from '../composition/compositionRender.js';
import { stageLyricOverlay } from '../lyrics/lyricOverlayStage.js';
import { applyFilmLookFinish } from '../filmLookFinish.js';
import { renderStatsOutroClip } from '../statsOutro.js';
import { nameShots } from '../productionReview.js';
import { ensureColdOpenAudio } from '../coldOpen.js';
import { inFlight, emitShotRender } from './shotSegmentActivity.js';
import { cleanupAfterShot } from './shotSegmentCleanup.js';
import { rememberFilmLook } from './shotFilmLookStore.js';
import { rememberSegmentOwner, rememberSegmentOwners, videoLookSegments } from './shotSegmentPlan.js';

/** Whether a segment's file is being rendered now. */
export const segmentRendering = (segment) => inFlight.has(segment.path);

/**
 * Render one planned segment (a shot section or the outro) into the cache,
 * skipping whatever stage is already cached. `onProgress(0..1)`; `signal`
 * cancels (the shared render keeps going while another caller still waits).
 */
export function renderSegment(plan, segment, { signal, onProgress } = {}) {
  if (existsSync(segment.path)) return rememberSegmentOwner(plan, segment).then(() => segment.path);
  let entry = inFlight.get(segment.path);
  // An aborted entry is still tearing down (ffmpeg/browser) and can only reject
  // with the abort, so a new caller replaces it rather than joining it.
  if (!entry || entry.controller.signal.aborted) {
    const controller = new AbortController();
    const fresh = { controller, waiters: 0, listeners: new Set() };
    fresh.promise = renderSegmentFiles(plan, segment, { signal: controller.signal, onProgress: (f) => fresh.listeners.forEach((fn) => fn(f)) })
      .finally(() => {
        if (inFlight.get(segment.path) === fresh) inFlight.delete(segment.path);
        // Cancellation releases its caller before the encoder/browser settles.
        cleanupAfterShot(plan.project.id).catch(err => console.warn(`⚠️ Music-video shot cache cleanup failed: ${err.message}`));
      });
    inFlight.set(segment.path, fresh);
    entry = fresh;
  }
  entry.waiters += 1;
  if (onProgress) entry.listeners.add(onProgress);
  let left = false;
  const leave = () => {
    if (left) return false;
    left = true;
    entry.waiters -= 1;
    if (onProgress) entry.listeners.delete(onProgress);
    return true;
  };
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      // The last caller to give up stops the render; another still waiting keeps it.
      if (leave() && entry.waiters <= 0) entry.controller.abort(new Error('Render cancelled'));
      reject(Object.assign(new Error('Render cancelled'), { code: 'CANCELED' }));
    };
    if (signal?.aborted) { onAbort(); return; }
    signal?.addEventListener('abort', onAbort, { once: true });
    entry.promise.then((path) => {
      signal?.removeEventListener('abort', onAbort);
      if (leave()) rememberSegmentOwner(plan, segment).then(() => resolve(path), reject);
    }, (err) => {
      signal?.removeEventListener('abort', onAbort);
      if (leave()) reject(err);
    });
  });
}

const label = (plan, segment) => (segment.outro ? 'the ending card' : nameShots(plan.project, [segment.sceneId]));

// The base graph is video-only. The stitch copies these files and muxes the
// song afterwards, so the match encode stays silent and uses the same H.264
// profile as the other segments. A different profile breaks the concat.
async function renderColorMatch(plan, segment, outputPath, { signal }) {
  const curve = colorMatchVideoFilter(segment.match);
  if (!curve) throw new Error('Color match produced no filter');
  const filter = [curve, segment.segment?.tagFilter].filter(Boolean).join(',');
  const result = await runFfmpegProcess({
    bin: plan.ffmpeg,
    args: [
      '-hide_banner', '-loglevel', 'error', '-i', segment.basePath,
      '-vf', filter, '-an', '-r', String(plan.fps),
      ...H264_ENCODE_ARGS, ...BT709_CONTAINER_ARGS, '-y', outputPath,
    ],
    signal,
  });
  signal?.throwIfAborted();
  if (!result.ok) throw new Error(`ffmpeg failed: ${result.reason}`);
}

async function renderSegmentFiles(plan, segment, { signal, onProgress }) {
  await mkdir(plan.dir, { recursive: true });
  const jobId = randomUUID();
  const matchShare = segment.match ? 0.25 : 0;
  const lookShare = segment.look ? 0.5 : 0;
  const baseShare = 1 - matchShare - lookShare;
  if (!existsSync(segment.basePath)) {
    const partial = `${segment.basePath}.${jobId}.partial.mp4`;
    try {
      if (segment.outro) {
        await renderStatsOutroClip({ project: plan.project, outputPath: partial, width: plan.width, height: plan.height, fps: plan.fps, jobId,
          stats: segment.stats, signal, onProgress: (f) => onProgress?.(f * baseShare) });
      } else {
        await renderShotBase(plan, segment, partial, { jobId, signal, onProgress: (f) => onProgress?.(f * baseShare) });
      }
      await rename(partial, segment.basePath);
    } catch (err) {
      await rm(partial, { force: true }).catch(() => {});
      if (signal.aborted) throw Object.assign(new Error('Render cancelled'), { code: 'CANCELED' });
      throw new ServerError(`${label(plan, segment)}: ${err.message}`, { status: err.status || 500, code: err.code || 'SHOT_RENDER_FAILED' });
    }
  }
  if (segment.match && segment.matchPath && !existsSync(segment.matchPath)) {
    const partial = `${segment.matchPath}.${jobId}.partial.mp4`;
    try {
      await renderColorMatch(plan, segment, partial, { signal });
      await rename(partial, segment.matchPath);
      onProgress?.(baseShare + matchShare);
    } catch (err) {
      await rm(partial, { force: true }).catch(() => {});
      if (signal.aborted) throw Object.assign(new Error('Render cancelled'), { code: 'CANCELED' });
      throw new ServerError(`${label(plan, segment)}: color match failed: ${err.message}`, { status: err.status || 500, code: err.code || 'SHOT_MATCH_FAILED' });
    }
  }
  if (segment.look && !existsSync(segment.path)) {
    const partial = `${segment.path}.${jobId}.partial.mp4`;
    const source = segment.matchPath && existsSync(segment.matchPath) ? segment.matchPath : segment.basePath;
    try {
      await copyFile(source, partial);
      await applyFilmLookFinish({ project: plan.project, look: segment.look, path: partial, jobId, signal, offsetSec: segment.startSec, workers: 1,
        titleCard: segment.titleCard, titleCardUntilSec: segment.titleCardUntilSec,
        label: `Music-video film look ${segment.outro ? 'ending card' : `shot ${segment.sceneId.slice(0, 8)}`}`,
        onProgress: (f) => onProgress?.(baseShare + matchShare + f * lookShare) });
      await rename(partial, segment.path);
      // A shot rendered from its card lists its look too, so it can be deleted later.
      if (!segment.ownLook) await rememberFilmLook(plan.dir, segment.look);
    } catch (err) {
      await rm(partial, { force: true }).catch(() => {});
      if (signal.aborted) throw Object.assign(new Error('Render cancelled'), { code: 'CANCELED' });
      throw new ServerError(`${label(plan, segment)}: film look failed: ${err.message}`, { status: err.status || 500, code: err.code || 'SHOT_LOOK_FAILED' });
    }
  }
  await rememberSegmentOwner(plan, segment);
  onProgress?.(1);
  return segment.path;
}

async function renderShotBase(plan, segment, outputPath, { jobId, signal, onProgress }) {
  if (segment.coldOpen) return renderColdOpenBase(plan, segment, outputPath, { jobId, signal, onProgress });
  const needsOverlay = typographyOverlayWindows({ cues: segment.cues, lyricWindows: plan.lyricWindows, fps: plan.fps, durationSec: plan.totalDuration, window: segment.window }).length > 0;
  const graphPath = join(tmpdir(), `portos-music-video-segment-${jobId}.filtergraph`);
  try {
    const overlays = needsOverlay ? await renderTypographyOverlays({
      jobId, cues: segment.cues, style: plan.style, width: plan.width, height: plan.height, fps: plan.fps, durationSec: plan.totalDuration,
      lyrics: plan.lyricWindows.length ? { project: plan.project, windows: plan.lyricWindows, stage: stageLyricOverlay } : null, window: segment.window,
      sceneId: segment.sceneId, signal,
      onProgress: (f) => onProgress?.(f * 0.5),
    }) : [];
    signal?.throwIfAborted();
    const built = buildMusicVideoFfmpegArgs(plan.clips, plan.audioPath, outputPath, { ...plan.common, overlays, segment: segment.segment });
    const encode = await filterGraphViaFile(plan.ffmpeg, ['-hide_banner', '-loglevel', 'error', ...built.args], graphPath);
    const result = await runFfmpegProcess({ bin: plan.ffmpeg, args: encode.args, signal });
    signal?.throwIfAborted();
    if (!result.ok) throw new Error(`ffmpeg failed: ${result.reason}`);
    onProgress?.(1);
  } finally {
    await rm(graphPath, { force: true }).catch(() => {});
    await removeCompositionScratch(jobId).catch(() => {});
  }
}

// A cold-open section: its shot on the song's frame, nothing drawn over it.
async function renderColdOpenBase(plan, segment, outputPath, { jobId, signal, onProgress }) {
  const graphPath = join(tmpdir(), `portos-music-video-segment-${jobId}.filtergraph`);
  try {
    const built = buildMusicVideoFfmpegArgs(plan.coldOpen.clips, null, outputPath, { ...plan.coldOpen.common, segment: segment.segment });
    const encode = await filterGraphViaFile(plan.ffmpeg, ['-hide_banner', '-loglevel', 'error', ...built.args], graphPath);
    const result = await runFfmpegProcess({ bin: plan.ffmpeg, args: encode.args, signal });
    signal?.throwIfAborted();
    if (!result.ok) throw new Error(`ffmpeg failed: ${result.reason}`);
    onProgress?.(1);
  } finally {
    await rm(graphPath, { force: true }).catch(() => {});
  }
}

// Each segment in flight may hold a film-look browser and an encoder. Browsers
// seeking video in parallel contend for the same decoder and compositor, so
// past a few they slow each other down instead of adding throughput: twelve
// on an 18-core Mac finished fewer shots than three and timed out seeks. The
// memory term keeps a small machine from running out of RAM with a browser per
// shot. PORTOS_MUSIC_VIDEO_SEGMENT_WORKERS overrides the count.
const SEGMENT_MAX_CONCURRENCY = 4;
const SEGMENT_BYTES_EACH = 3 * 1024 ** 3;

/** How many segments render at once: each may hold a browser and an encoder. */
export const segmentConcurrency = ({ cores = availableParallelism(), memoryBytes = totalmem(), override = process.env.PORTOS_MUSIC_VIDEO_SEGMENT_WORKERS } = {}) => {
  const forced = Number.parseInt(override, 10);
  if (Number.isInteger(forced) && forced > 0) return Math.min(forced, 32);
  return Math.max(1, Math.min(SEGMENT_MAX_CONCURRENCY, Math.floor((cores * 2) / 3), Math.floor(memoryBytes / SEGMENT_BYTES_EACH)));
};

// A shot whose render fails (a stalled browser, an overloaded host) is tried
// again after the rest of the queue before the whole render fails.
const SEGMENT_ATTEMPTS = 2;
// A shot retried with nothing else queued would otherwise re-run on the same tick
// against the same load spike that failed it, so it waits this long first.
const SEGMENT_RETRY_BACKOFF_MS = 1000;

// Resolves after `ms`, or as soon as `signal` aborts (the caller re-checks the signal).
const abortableDelay = (ms, signal) => new Promise((resolve) => {
  if (signal.aborted) return resolve();
  const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
  const timer = setTimeout(done, ms);
  signal.addEventListener('abort', done, { once: true });
});

/**
 * Render every missing segment of `plan` (`concurrency` at a time). `onProgress`
 * reports the share of frames ready, counting cached ones as done. `segments`
 * (default: all, the outro included) renders just those, as a draft excerpt does.
 */
export async function renderMissingSegments(plan, { signal, onProgress, concurrency = segmentConcurrency(), segments: all = [...plan.segments, ...(plan.outro ? [plan.outro] : [])] } = {}) {
  // The video's look is listed even when every one of its shots was cached already.
  const videoLook = videoLookSegments(plan).find((s) => s.look)?.look;
  if (videoLook) await rememberFilmLook(plan.dir, videoLook);
  const total = all.reduce((sum, s) => sum + s.frames, 0) || 1;
  const done = new Map(all.map((s) => [s, existsSync(s.path) ? 1 : 0]));
  await rememberSegmentOwners(plan, all.filter(segment => done.get(segment) === 1));
  const report = () => onProgress?.([...done].reduce((sum, [s, f]) => sum + s.frames * f, 0) / total);
  report();
  const queue = all.filter((s) => done.get(s) < 1);
  const failures = [];
  const attempts = new Map();
  // A terminal failure stops the sibling workers' encoders and browsers at once,
  // not after they finish shots the failed render can no longer use.
  const failFast = new AbortController();
  const stop = anyAbortSignal([signal, failFast.signal]);
  const worker = async () => {
    while (queue.length && !stop.aborted) {
      const segment = queue.shift();
      attempts.set(segment, (attempts.get(segment) || 0) + 1);
      try {
        await renderSegment(plan, segment, { signal: stop, onProgress: (f) => { done.set(segment, f); report(); } });
        done.set(segment, 1);
        report();
        // An open shot card flips to Rendered (and can play it) mid-render.
        if (segment.sceneId) emitShotRender({ projectId: plan.project?.id, sceneId: segment.sceneId, state: 'rendered', progress: 1 });
      } catch (err) {
        if (signal?.aborted || (err.code === 'CANCELED' && !failFast.signal.aborted)) throw err;
        done.set(segment, 0);
        report();
        // Stopped by another shot's terminal failure: that failure is the one reported.
        if (failFast.signal.aborted) return;
        // Once a shot has failed for good the render has failed: no more retries.
        if (!failures.length && attempts.get(segment) < SEGMENT_ATTEMPTS) {
          console.log(`🔁 ${err.message}; trying it again after the other shots`);
          if (!queue.length) await abortableDelay(SEGMENT_RETRY_BACKOFF_MS, stop);
          queue.push(segment);
          continue;
        }
        failures.push(err);
        queue.length = 0;
        failFast.abort();
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker));
  signal?.throwIfAborted();
  if (failures.length) throw failures[0];
  return queue.length;
}

/**
 * Join the cached segments by stream copy and lay the song (with any sound
 * bed) under them once, silence under the outro, into `outputPath`. Resolves
 * `{ durationSec, songSec, leadSec }`. `segments` (default: all, in order) joins a
 * run of them instead, with the song under just that part: `fromSec` is the song
 * time the run's first song segment plays at (0 for a leading run).
 */
export async function stitchSegments(plan, outputPath, { signal, segments = [...plan.segments, ...(plan.outro ? [plan.outro] : [])], fromSec = 0 } = {}) {
  const parts = segments.map((s) => s.path);
  const missing = parts.filter((p) => !existsSync(p));
  if (missing.length) throw new ServerError('A shot segment went missing before stitching — render again', { status: 409, code: 'SHOT_SEGMENT_MISSING' });
  const listPath = `${outputPath}.segments.txt`;
  const silent = `${outputPath}.silent.mp4`;
  const seconds = (list) => list.reduce((sum, s) => sum + s.frames, 0) / plan.fps;
  const leadSec = seconds(segments.filter((s) => s.coldOpen));
  const songSec = seconds(segments.filter((s) => !s.outro && !s.coldOpen));
  const durationSec = leadSec + songSec + seconds(segments.filter((s) => s.outro));
  try {
    await writeFile(listPath, parts.map((p) => `file '${p.replaceAll("'", "'\\''")}'`).join('\n'));
    const joined = await runFfmpegProcess({ bin: plan.ffmpeg, signal, args: ['-hide_banner', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', listPath,
      '-c', 'copy', '-y', silent] });
    signal?.throwIfAborted();
    if (!joined.ok) throw new ServerError(`Joining shot segments failed: ${joined.reason}`, { status: 500, code: 'SHOT_SEGMENT_JOIN' });
    const filters = [];
    const inputs = ['-i', silent, '-i', plan.audioPath];
    let master = '[1:a]';
    // The bed under the song and any shot's own clip sound over it, on song time.
    const songEndSec = fromSec + songSec;
    const voices = (plan.voices || []).filter((v) => v.startSec < songEndSec);
    const mix = buildSongAudioMix({ mainLabel: '[1:a]', soundBed: plan.soundBed, voices, firstInputIdx: 2, durationSec: songEndSec, outLabel: '[mixa]' });
    if (mix) {
      inputs.push(...mix.inputs);
      filters.push(...mix.filters);
      master = '[mixa]';
    }
    const songAudio = `${master}atrim=${fromSec > 0 ? `start=${fromSec}:` : ''}end=${songEndSec},asetpts=PTS-STARTPTS,aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo`;
    if (leadSec > 0) {
      // The cold open's own sound plays first, then the song from its first note.
      const coldIdx = inputs.filter((arg) => arg === '-i').length;
      inputs.push('-i', await ensureColdOpenAudio(plan.coldOpen.audio, plan.dir, { ffmpeg: plan.ffmpeg, signal }));
      filters.push(`[${coldIdx}:a]atrim=end=${leadSec},asetpts=PTS-STARTPTS,aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,apad=whole_dur=${leadSec}[cold]`);
      filters.push(`${songAudio}[song]`, `[cold][song]concat=n=2:v=0:a=1,apad=whole_dur=${durationSec}[a]`);
    } else {
      filters.push(`${songAudio},apad=whole_dur=${durationSec}[a]`);
    }
    const muxed = await runFfmpegProcess({ bin: plan.ffmpeg, signal, args: ['-hide_banner', '-loglevel', 'error', ...inputs,
      '-filter_complex', filters.join(';'), '-map', '0:v', '-map', '[a]', '-c:v', 'copy', ...AAC_ENCODE_ARGS,
      '-t', String(durationSec), '-movflags', '+faststart', '-y', outputPath] });
    signal?.throwIfAborted();
    if (!muxed.ok) throw new ServerError(`Laying the song under the shots failed: ${muxed.reason}`, { status: 500, code: 'SHOT_SEGMENT_MUX' });
    return { durationSec, songSec, leadSec };
  } finally {
    await rm(listPath, { force: true }).catch(() => {});
    await rm(silent, { force: true }).catch(() => {});
  }
}
