/**
 * Compare look (#25118): measure a source take, an optional candidate and a target still or take,
 * and return timestamped samples, thumbnails and differences from the target (lib/film/lookCompare.js).
 *
 * Read-only and local: no provider calls, no project writes. Media are resolved from ids here and trim
 * bounds are clamped to the file's duration. Frames are decoded in memory (no temp files), at most
 * `LOOK_SAMPLE_COUNT_MAX` per take, behind a shared concurrency gate. Each take's measurement is
 * memoized in a bounded, regenerable in-process cache keyed by file revision, window, sample count and
 * analysis version, so an edited file or another window is measured again.
 */

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { quantizePalette } from '../../lib/image/colorPalette.js';
import { createConcurrencyGate } from '../../lib/concurrencyGate.js';
import { FFMPEG_FRAME_TIMEOUT_MS, findFfmpeg, probeVideoDuration, probeVideoGeometry, runFfmpegProcess, safeUnder } from '../../lib/ffmpeg.js';
import { PATHS } from '../../lib/fileUtils.js';
import {
  LOOK_COMPARE_VERSION, LOOK_SAMPLE_COUNT_DEFAULT, compareToTarget, lookObservations, measureLookFrame, segmentOf, summarizeSamples,
} from '../../lib/film/lookCompare/lookCompare.js';
import { resolveGalleryImage } from '../../lib/pathSafety.js';
import { detectVideoSceneCuts } from '../../lib/video/videoSceneCuts.js';
import { getHistoryItem } from '../videoGen/history.js';
import { FFMPEG_MISSING_MESSAGE } from '../../lib/ffmpeg/missing.js';

const FRAME_W = 160;
const FRAME_H = 90;
const FRAME_BYTES = FRAME_W * FRAME_H * 3;
// Just under one frame at 24 fps: a held Music Video shot plays exactly one.
const MIN_WINDOW_SEC = 0.04;
const MEMO_LIMIT = 100;

const frameGate = createConcurrencyGate(3);
const memo = new Map();
const inFlight = new Map();

const round3 = (n) => Math.round(n * 1e3) / 1e3;
const unavailable = (code, reason) => ({ status: 'unavailable', code, reason });

async function resolveMedia(ref) {
  if (ref.kind === 'image') {
    const path = resolveGalleryImage(ref.id) || resolveGalleryImage(`${ref.id}.png`);
    return path ? { path } : unavailable('MEDIA_NOT_FOUND', `Image ${ref.id} was not found`);
  }
  const item = await getHistoryItem(ref.id).catch(() => null);
  const name = typeof item?.filename === 'string' ? item.filename : ref.id;
  const path = safeUnder(PATHS.videos, name);
  return path && existsSync(path) ? { path } : unavailable('MEDIA_NOT_FOUND', `Video ${ref.id} was not found`);
}

async function grabVideoFrame(ffmpeg, path, atSec) {
  const chunks = [];
  const result = await runFfmpegProcess({
    bin: ffmpeg,
    args: ['-hide_banner', '-loglevel', 'error', '-ss', atSec.toFixed(3), '-i', path, '-frames:v', '1',
      '-vf', `scale=${FRAME_W}:${FRAME_H}:flags=area`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'],
    timeoutMs: FFMPEG_FRAME_TIMEOUT_MS,
    stderrTailBytes: 300,
    onStdout: (chunk) => chunks.push(chunk),
  });
  const rgb = Buffer.concat(chunks);
  return result.ok && rgb.length >= FRAME_BYTES ? rgb.subarray(0, FRAME_BYTES) : null;
}

async function grabImageFrame(path) {
  const { default: sharp } = await import('sharp');
  const { data } = await sharp(path).rotate().resize(FRAME_W, FRAME_H, { fit: 'fill' }).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  return data.length >= FRAME_BYTES ? data : null;
}

async function thumbnailOf(rgb) {
  const { default: sharp } = await import('sharp');
  const jpeg = await sharp(rgb, { raw: { width: FRAME_W, height: FRAME_H, channels: 3 } }).jpeg({ quality: 60 }).toBuffer();
  return `data:image/jpeg;base64,${jpeg.toString('base64')}`;
}

async function sampleAt(read, atSec) {
  try {
    const rgb = await frameGate.run(() => read(atSec));
    const stats = rgb ? measureLookFrame(rgb, FRAME_W, FRAME_H, 3) : null;
    if (!stats) return { atSec, error: 'The frame could not be decoded' };
    return { atSec, stats, palette: quantizePalette(rgb, 5), thumbnail: await thumbnailOf(rgb) };
  } catch (err) {
    return { atSec, error: err.message || 'The frame could not be decoded' };
  }
}

function windowOf(duration, trim) {
  let from = trim?.startSec ?? 0;
  let to = trim?.endSec ?? duration;
  if (trim?.fromEnd) [from, to] = [duration - to, duration - from];
  const startSec = Math.min(Math.max(from, 0), duration);
  const endSec = Math.min(Math.max(to, startSec), duration);
  return { startSec: round3(startSec), endSec: round3(endSec), durationSec: round3(duration), trimmed: Boolean(trim) && (startSec > 0 || endSec < duration) };
}

async function measureUncached(ref, count) {
  const media = await resolveMedia(ref);
  if (media.status) return media;
  const base = { stage: ref.stage };
  let read;
  let times;
  let window = null;
  let cuts = [];
  if (ref.kind === 'image') {
    read = () => grabImageFrame(media.path);
    times = [0];
  } else {
    const ffmpeg = await findFfmpeg();
    if (!ffmpeg) return unavailable('FFMPEG_MISSING', FFMPEG_MISSING_MESSAGE);
    const duration = await probeVideoDuration(media.path);
    if (!duration) return unavailable('MEDIA_UNREADABLE', 'The video could not be read');
    window = windowOf(duration, ref.trim);
    if (window.endSec - window.startSec < MIN_WINDOW_SEC) return unavailable('TRIM_EMPTY', 'The trim leaves no footage to measure');
    // Midpoints of equal slices stay inside the window, so a trim that drops a fade really excludes it.
    const slice = (window.endSec - window.startSec) / count;
    times = Array.from({ length: count }, (_, i) => round3(window.startSec + slice * (i + 0.5)));
    cuts = (await detectVideoSceneCuts(media.path, { bin: ffmpeg })) || [];
    cuts = cuts.filter((cut) => cut > window.startSec && cut < window.endSec);
    // A seek past the last frame's timestamp decodes nothing, so a window at the very end reads that frame.
    const geometry = await probeVideoGeometry(media.path);
    const lastFrameSec = geometry?.numFrames > 0 && geometry.fps > 0 ? Math.floor(((geometry.numFrames - 1) / geometry.fps) * 1000) / 1000 : duration;
    read = (atSec) => grabVideoFrame(ffmpeg, media.path, Math.min(atSec, lastFrameSec));
  }
  const measured = await Promise.all(times.map((atSec) => sampleAt(read, atSec)));
  const samples = measured.filter((s) => s.stats).map((s) => ({ ...s, segment: segmentOf(s.atSec, cuts) }));
  const failed = measured.filter((s) => s.error).map((s) => ({ atSec: s.atSec, reason: s.error }));
  if (!samples.length) return unavailable('DECODE_FAILED', failed[0]?.reason || 'No frame could be decoded');
  return { status: 'ok', ...base, kind: ref.kind, window, cuts, samples, unavailable: failed, summary: summarizeSamples(samples) };
}

async function measureRef(ref, count) {
  const media = await resolveMedia(ref);
  if (media.status) return media;
  const info = await stat(media.path).catch(() => null);
  if (!info) return unavailable('MEDIA_NOT_FOUND', `${ref.kind} ${ref.id} was not found`);
  const key = createHash('sha256')
    .update(JSON.stringify([LOOK_COMPARE_VERSION, media.path, info.size, info.mtimeMs, ref.kind, ref.trim ?? null, ref.stage, count]))
    .digest('hex');
  if (memo.has(key)) return memo.get(key);
  if (!inFlight.has(key)) {
    inFlight.set(key, measureUncached(ref, count).then((result) => {
      // A failure is not remembered: fixing the file or retrying must measure again.
      if (result.status === 'ok') {
        memo.set(key, result);
        if (memo.size > MEMO_LIMIT) memo.delete(memo.keys().next().value);
      }
      return result;
    }).catch((err) => unavailable('MEASURE_FAILED', err.message || 'Measurement failed')).finally(() => inFlight.delete(key)));
  }
  return inFlight.get(key);
}

function withDifferences(measure, target) {
  if (measure.status !== 'ok' || target.status !== 'ok') return measure;
  const targetPalette = target.samples[0]?.palette ?? null;
  const vsTarget = compareToTarget(measure.samples, target.summary, targetPalette);
  return { ...measure, vsTarget, observations: lookObservations(vsTarget, measure.summary, measure.samples) };
}

/** Measure `source` (and `candidate`) against `target`; each role is `status: 'ok'` or `'unavailable'` with a reason. */
export async function compareLook({ source, target, candidate = null, samples = LOOK_SAMPLE_COUNT_DEFAULT }) {
  const count = samples;
  // Stills have one frame; a clip target is compared by its mean.
  const [src, tgt, cand] = await Promise.all([
    measureRef(source, count), measureRef(target, count), candidate ? measureRef(candidate, count) : null,
  ]);
  console.log(`🎞️ look compare source=${src.status} target=${tgt.status}${cand ? ` candidate=${cand.status}` : ''}`);
  return {
    version: LOOK_COMPARE_VERSION,
    target: tgt,
    source: withDifferences(src, tgt),
    candidate: cand ? withDifferences(cand, tgt) : null,
  };
}

// Test-only reset.
export const __testing = { reset: () => { memo.clear(); inFlight.clear(); } };
