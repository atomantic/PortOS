/** Inspect media streams, timing, tags, fingerprints, and playability with FFprobe and FFmpeg. */

import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { open, unlink, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { execFile } from '../childProcess.js';
import { safeChildProcessEnv, safeChildProcessOptions } from '../processEnv.js';
import { bufferedSpawn } from '../bufferedSpawn.js';
import { findFfmpeg, findFfprobe } from './discovery.js';
import { FFMPEG_SCAN_TIMEOUT_MS, runFfmpegProcess } from './process.js';
import { FFMPEG_MISSING_MESSAGE } from './missing.js';

const execFileAsync = promisify(execFile);

// FFmpeg's AVERROR_INVALIDDATA, reported by ffprobe's `-show_error`.
const INVALID_DATA = /^code=-1094995529$/m;

const runFfprobeResult = async (args, timeout = 5000) => {
  const ffprobe = await findFfprobe();
  if (!ffprobe) return { status: 'unavailable' };
  try {
    const { stdout } = await execFileAsync(ffprobe, args, safeChildProcessOptions({ timeout }));
    return { status: 'ok', stdout: (stdout || '').trim() };
  } catch (err) {
    if (typeof err.code === 'number' && !err.signal && INVALID_DATA.test(err.stdout || '')) {
      return { status: 'invalid' };
    }
    return { status: 'unavailable' };
  }
};

// Existing probes use empty output when the process could not measure the input.
const runFfprobe = async (args, timeout) => (await runFfprobeResult(args, timeout)).stdout ?? '';

// Probe whether a media file carries at least one audio stream. Referencing
// `[0:a]` in a filter_complex graph against a silent video (AI-gen clips are
// silent today) aborts the whole ffmpeg run, so callers that want to preserve
// a clip's own soundtrack (e.g. LTX-2 audio-to-video) must gate the `[0:a]`
// input on this probe. Returns false when ffprobe is unavailable so callers
// default to the safe "no clip audio" path rather than emitting a graph that
// can't build.
export const hasAudioStream = async (videoPath, { signal, onLifecycle, timeoutMs = 5000, inputOptions = [] } = {}) => {
  if (typeof videoPath !== 'string' || !videoPath) return false;
  const args = [
    '-v', 'error',
    '-select_streams', 'a',
    '-show_entries', 'stream=index',
    '-of', 'default=nokey=1:noprint_wrappers=1',
    ...inputOptions, videoPath,
  ];
  const bin = await findFfprobe();
  if (!bin) return false;
  if (!signal && !onLifecycle) {
    const result = await bufferedSpawn(bin, args, {
      env: safeChildProcessEnv(),
      timeoutMs,
      processGroup: true,
    });
    return result.success && result.stdout.trim().length > 0;
  }
  let hasOutput = false;
  const result = await runFfmpegProcess({ bin, args, signal, timeoutMs, onLifecycle,
    onStdout: chunk => { hasOutput ||= chunk.toString().trim().length > 0; } });
  return result.ok && hasOutput;
};

// Unlike the permissive helper above, distinguish a silent video from a
// failed probe when a caller must verify that a soundtrack was preserved.
export const probeVideoAudioPresence = async (videoPath, { inputOptions = [] } = {}) => {
  if (typeof videoPath !== 'string' || !videoPath) return null;
  const ffprobe = await findFfprobe();
  if (!ffprobe) return null;
  const result = await execFileAsync(ffprobe, [
    '-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=index',
    '-of', 'default=nokey=1:noprint_wrappers=1', ...inputOptions, videoPath,
  ], safeChildProcessOptions({ timeout: 5000 })).catch(() => null);
  if (!result) return null;
  const output = (result.stdout || '').trim();
  return output === '' ? false : /^\d+$/.test(output) ? true : null;
};

const UNKNOWN_AUDIO_STREAM = Object.freeze({ present: null, endSec: null });

// The first audio stream's presence (`true`, `false`, or null when the probe is
// inconclusive) and where its audio ends, in seconds from the container start —
// the clock a renderer's input seek uses. `endSec` is the stream's own duration,
// never the container's, which can outlast the audio. It is null when the stream
// reports none, when only one of the stream and container reports a start time, or
// when ffprobe only estimated the duration from the bitrate (raw ADTS, headerless
// VBR MP3), which can be wrong by a large factor in either direction.
export const probeFirstAudioStream = async (mediaPath, { inputOptions = [] } = {}) => {
  if (typeof mediaPath !== 'string' || !mediaPath) return UNKNOWN_AUDIO_STREAM;
  const ffprobe = await findFfprobe();
  if (!ffprobe) return UNKNOWN_AUDIO_STREAM;
  // `-v warning` so the bitrate-estimate notice reaches stderr.
  const result = await execFileAsync(ffprobe, [
    '-v', 'warning', '-select_streams', 'a:0',
    '-show_entries', 'stream=index,start_time,duration:format=start_time',
    '-of', 'json', ...inputOptions, mediaPath,
  ], safeChildProcessOptions({ timeout: 5000 })).catch(() => null);
  if (!result) return UNKNOWN_AUDIO_STREAM;
  let report;
  try {
    report = JSON.parse(result.stdout);
  } catch {
    return UNKNOWN_AUDIO_STREAM;
  }
  if (!Array.isArray(report?.streams)) return UNKNOWN_AUDIO_STREAM;
  const [stream] = report.streams;
  if (!stream) return { present: false, endSec: null };
  const duration = Number(stream.duration);
  if (!(duration > 0) || /estimating duration from bitrate/i.test(result.stderr || '')) {
    return { present: true, endSec: null };
  }
  const starts = [stream.start_time, report.format?.start_time];
  // A timeline without any timestamps (WAV) begins with its audio.
  if (starts.every((start) => start === undefined)) return { present: true, endSec: duration };
  const delay = Number(starts[0]) - Number(starts[1]);
  return { present: true, endSec: Number.isFinite(delay) ? duration + delay : null };
};

/** Audio samples on the container timeline, excluding any AAC decoder padding. */
export async function probeVideoAudioSampleCount(videoPath) {
  const stdout = await runFfprobe([
    '-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=sample_rate,duration',
    '-of', 'default=noprint_wrappers=1', videoPath,
  ]);
  const rate = Number(stdout.match(/^sample_rate=(.+)$/m)?.[1]);
  const duration = Number(stdout.match(/^duration=(.+)$/m)?.[1]);
  const count = Math.round(rate * duration);
  return Number.isSafeInteger(count) && count > 0 ? count : null;
}

// Probe a media file's duration in seconds via ffprobe. The implementation is
// container-level and works for audio-only files too. Returns null when ffprobe
// is unavailable or the file has no parseable duration — callers must treat null
// as "unknown" rather than 0. The historical `probeVideoDuration` export name is
// retained because cue placement already consumes it.
const probeDurationSeconds = async (videoPath, { inputOptions = [] } = {}) => {
  const stdout = await runFfprobe([
    '-v', 'error',
    '-show_entries', 'format=duration',
    '-of', 'default=nokey=1:noprint_wrappers=1',
    ...inputOptions, videoPath,
  ]);
  const n = parseFloat(stdout);
  return Number.isFinite(n) && n > 0 ? n : null;
};
export const probeVideoDuration = probeDurationSeconds;

// Probe the video's total frame count. Tries the fast metadata path first
// (`stream=nb_frames`) and falls back to an actual frame count
// (`-count_frames stream=nb_read_frames`) for containers that don't expose
// nb_frames in their header. Returns null when both paths fail or the
// reported count is unusable.
export const probeFrameCount = async (videoPath) => {
  const run = async (countFrames) => {
    const stdout = await runFfprobe([
      '-v', 'error',
      ...(countFrames ? ['-count_frames'] : []),
      '-select_streams', 'v:0',
      '-show_entries', `stream=${countFrames ? 'nb_read_frames' : 'nb_frames'}`,
      '-of', 'default=nokey=1:noprint_wrappers=1',
      videoPath,
    ], 15000);
    const n = parseInt(stdout, 10);
    return Number.isFinite(n) && n > 0 ? n : null;
  };
  return (await run(false)) ?? (await run(true));
};

// Probe the video stream geometry in ONE ffprobe call: pixel dimensions, the
// average frame rate, and the header frame count. Callers that need a frame
// count they can trust on any container should still fall back to
// `probeFrameCount` (which pays for a decode pass when the header lacks
// nb_frames) — this returns `frameCount: null` rather than guessing.
//
// Every field is independently nullable: an unreadable axis is "unknown", never
// 0, so a caller cannot read a failed probe as a real measurement.
async function probeVideoFields(videoPath, includeDuration, inputOptions = []) {
  if (typeof videoPath !== 'string' || !videoPath) return { status: 'invalid', fields: new Map() };
  // Keyed output (`nokey=0`), NOT positional: ffprobe prints requested entries in
  // its own internal field order rather than the order they were asked for, so
  // destructuring the lines would silently swap two fields the day that order
  // changes. Reading `key=value` costs nothing and cannot mis-bind.
  const { status, stdout = '' } = await runFfprobeResult([
    '-v', 'error',
    ...(includeDuration ? ['-show_error'] : []),
    '-select_streams', 'v:0',
    '-show_entries', `stream=width,height,avg_frame_rate,nb_frames${includeDuration ? ':format=duration:error=code' : ''}`,
    '-of', 'default=noprint_wrappers=1',
    ...inputOptions, videoPath,
  ]);
  const fields = new Map(stdout.split(/\r?\n/).map((line) => {
    const at = line.indexOf('=');
    return at === -1 ? null : [line.slice(0, at).trim(), line.slice(at + 1).trim()];
  }).filter(Boolean));
  return { status, fields };
}

function videoStreamInfo(fields) {
  const width = fields.get('width');
  const height = fields.get('height');
  const frameRate = fields.get('avg_frame_rate');
  const frames = fields.get('nb_frames');
  const positiveInt = (value) => {
    const n = parseInt(value, 10);
    return Number.isFinite(n) && n > 0 ? n : null;
  };
  // ffprobe reports avg_frame_rate as a rational ("24000/1001"), and "0/0" for
  // a stream it could not measure.
  const parseRate = (value) => {
    if (!value) return null;
    const [num, den] = value.split('/');
    const n = parseFloat(num);
    const d = den === undefined ? 1 : parseFloat(den);
    if (!Number.isFinite(n) || !Number.isFinite(d) || d === 0 || n <= 0) return null;
    return n / d;
  };
  return {
    width: positiveInt(width),
    height: positiveInt(height),
    fps: parseRate(frameRate),
    frameCount: positiveInt(frames),
  };
}

export const probeVideoStreamInfo = async (videoPath, { inputOptions = [] } = {}) => videoStreamInfo((await probeVideoFields(videoPath, false, inputOptions)).fields);

// Pixel aspect is distinct from raster dimensions. Null means ffprobe could
// not establish it; callers that require exact display geometry can refuse.
export const probeVideoPixelAspect = async (videoPath) => {
  if (typeof videoPath !== 'string' || !videoPath) return null;
  const stdout = await runFfprobe(['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=sample_aspect_ratio', '-of', 'default=nokey=1:noprint_wrappers=1', videoPath]);
  const match = /^\s*(\d+):(\d+)\s*$/.exec(stdout);
  if (!match || Number(match[1]) <= 0 || Number(match[2]) <= 0) return null;
  const numerator = Number(match[1]);
  const denominator = Number(match[2]);
  if (!Number.isSafeInteger(numerator) || !Number.isSafeInteger(denominator)) return null;
  return { numerator, denominator };
};

export const probeSquareVideoPixels = async videoPath => {
  const aspect = await probeVideoPixelAspect(videoPath);
  return aspect ? aspect.numerator === aspect.denominator : null;
};

// What a stream copy needs two clips to share before their video can be joined
// without a decode: codec, profile/level, pixel format and the colour tags the
// decoder reads off the stream. Joined into one comparable string, or null when
// the probe could not read the stream. Equal strings are necessary, not
// sufficient — callers still verify the joined result.
export const probeVideoCodecSignature = async (videoPath) => {
  if (typeof videoPath !== 'string' || !videoPath) return null;
  const stdout = await runFfprobe([
    '-v', 'error',
    '-select_streams', 'v:0',
    '-show_entries', 'stream=codec_name,profile,level,pix_fmt,color_range,color_space,color_transfer,color_primaries,field_order',
    '-of', 'default=noprint_wrappers=1',
    videoPath,
  ]);
  const lines = stdout.split(/\r?\n/).filter(Boolean).sort();
  return lines.some((line) => line.startsWith('codec_name=')) ? lines.join('|') : null;
};

// Per-frame MD5 of a clip's first video stream, in decode-output order — the
// ground truth for "these frames are bit-identical". Null when the clip cannot
// be fully decoded (any decode error fails the run), so a caller can never read
// a broken join as a matching one.
export const videoFrameHashes = async (videoPath) => {
  const ffmpeg = await findFfmpeg();
  if (!ffmpeg || typeof videoPath !== 'string' || !videoPath) return null;
  const hashPath = join(tmpdir(), `framemd5-${randomUUID()}.txt`);
  try {
    const run = await runFfmpegProcess({
      bin: ffmpeg,
      args: ['-v', 'error', '-xerror', '-i', videoPath, '-map', '0:v:0', '-f', 'framemd5', '-y', hashPath],
      timeoutMs: FFMPEG_SCAN_TIMEOUT_MS,
    });
    if (!run.ok) return null;
    const rows = (await readFile(hashPath, 'utf8')).split(/\r?\n/).filter((line) => line && !line.startsWith('#'));
    const hashes = rows.map((row) => row.split(',').pop().trim());
    return hashes.length ? hashes : null;
  } catch {
    return null;
  } finally {
    await unlink(hashPath).catch(() => {});
  }
};

// Identity of the soundtrack a clip plays: the MD5 of its decoded first audio
// stream. Decoded rather than hashed as packets so a lossless remux (faststart)
// keeps it, while any change to the samples — a replaced or re-muxed soundtrack,
// even at the same length — does not. Null when the clip has no readable audio.
export const audioFingerprint = async (mediaPath) => {
  const ffmpeg = await findFfmpeg();
  if (!ffmpeg || typeof mediaPath !== 'string' || !mediaPath) return null;
  const { stdout } = await execFileAsync(
    ffmpeg,
    ['-v', 'error', '-i', mediaPath, '-map', '0:a:0', '-vn', '-f', 'md5', '-'],
    safeChildProcessOptions({ timeout: 60000 }),
  ).catch(() => ({ stdout: '' }));
  return /^MD5=([0-9a-f]{32})/m.exec(stdout || '')?.[1] ?? null;
};

const MASTER_FINGERPRINT_TAG = 'portos_clip_audio_md5';

/** Copy a lossless audio master to `outPath`, stamping the clip-audio fingerprint it was mixed for. */
export const sealAudioMaster = async ({ inPath, outPath, fingerprint }) => {
  const ffmpeg = await findFfmpeg();
  if (!ffmpeg) return { ok: false, reason: FFMPEG_MISSING_MESSAGE };
  return runFfmpegProcess({
    bin: ffmpeg,
    args: ['-i', inPath, '-map', '0:a:0', '-c:a', 'copy', '-metadata', `${MASTER_FINGERPRINT_TAG}=${fingerprint}`, '-y', outPath],
  });
};

/** The clip-audio fingerprint a master was sealed with, or null when absent or unreadable. */
export const readAudioMasterFingerprint = async (masterPath) => {
  const stdout = await runFfprobe(['-v', 'error', '-show_entries', 'format_tags', '-of', 'default=noprint_wrappers=1', masterPath]);
  const line = stdout.split(/\r?\n/).find((row) => row.toLowerCase().startsWith(`tag:${MASTER_FINGERPRINT_TAG}=`));
  return line ? line.slice(line.indexOf('=') + 1).trim() || null : null;
};

// Render planning needs to distinguish an inconclusive probe from a stream
// whose geometry cannot be used. Raw process diagnostics stay inside this module.
export const probeVideoGeometryResult = async (videoPath, { inputOptions } = {}) => {
  const { status, fields } = await probeVideoFields(videoPath, true, inputOptions);
  if (status !== 'ok') return { status };
  const stream = videoStreamInfo(fields);
  const durationSec = parseFloat(fields.get('duration'));
  if (!stream.width || !stream.height || !(stream.fps > 0) || !Number.isFinite(stream.fps) || !Number.isFinite(durationSec) || durationSec <= 0) {
    return { status: 'invalid' };
  }
  const numFrames = stream.frameCount || Math.round(durationSec * stream.fps);
  if (!Number.isSafeInteger(numFrames) || numFrames <= 0) return { status: 'invalid' };
  return { status, geometry: { width: stream.width, height: stream.height, fps: stream.fps, numFrames, durationSec } };
};

/** Destructive retention requires a full decoded frame count, not a header
 * count or duration estimate. A decoder error on stderr is a refusal even if
 * ffprobe exits successfully. Unavailable probes never authorize retirement. */
export async function probeDecodedVideoGeometry(videoPath) {
  const bin = await findFfprobe();
  if (!bin || typeof videoPath !== 'string' || !videoPath) return null;
  try {
    const { stdout, stderr } = await execFileAsync(bin, [
      '-v', 'error', '-count_frames', '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height,avg_frame_rate,nb_read_frames,duration:format=duration',
      '-of', 'json', videoPath,
    ], safeChildProcessOptions({ timeout: FFMPEG_SCAN_TIMEOUT_MS }));
    if (stderr?.trim()) return null;
    const result = JSON.parse(stdout);
    const stream = result.streams?.[0];
    const [numerator, denominator] = String(stream?.avg_frame_rate || '').split('/').map(Number);
    const fps = numerator / denominator;
    const width = Number(stream?.width), height = Number(stream?.height);
    const numFrames = Number(stream?.nb_read_frames);
    const durationSec = Number(stream?.duration || result.format?.duration);
    if (![width, height, numFrames].every(n => Number.isSafeInteger(n) && n > 0)
      || !Number.isFinite(fps) || fps <= 0 || !Number.isFinite(durationSec) || durationSec <= 0) return null;
    return { width, height, fps, numFrames, durationSec };
  } catch { return null; }
}

// Existing callers consume playable geometry, or null if it could not be established.
export const probeVideoGeometry = async (videoPath, options) =>
  (await probeVideoGeometryResult(videoPath, options)).geometry ?? null;

// Sanity-check that a rendered video file is actually playable: the file
// exists on disk, has non-zero bytes, and ffprobe can decode at least one
// video frame from it. Returns `{ ok: true }` on success and
// `{ ok: false, reason }` with a short human-readable cause on failure.
//
// Used by the `autoAcceptScenes` path in the Creative Director scene
// runner to avoid marking a black/zero-frame render as accepted just
// because the renderer process exited 0. Falls back to "ok" when ffprobe
// is unavailable so machines without ffmpeg installed still complete the
// auto-accept flow (the file-exists/size>0 checks still run).
export const verifyVideoPlayable = async (videoPath) => {
  if (typeof videoPath !== 'string' || !videoPath) {
    return { ok: false, reason: 'invalid video path' };
  }
  if (!existsSync(videoPath)) {
    return { ok: false, reason: `video file missing: ${videoPath}` };
  }
  // statSync is wrapped because the file can be unlinked or made
  // inaccessible between the existsSync check above and the stat call (a
  // TOCTOU race during cleanup or external file moves). We want a clean
  // structured `{ ok: false, reason }` instead of an unhandled throw that
  // would surface as a 500.
  let size = 0;
  try {
    size = statSync(videoPath).size;
  } catch (err) {
    return { ok: false, reason: `video file unreadable: ${err.message}` };
  }
  if (!size || size <= 0) {
    return { ok: false, reason: 'video file is empty (0 bytes)' };
  }
  const ffprobe = await findFfprobe();
  if (!ffprobe) return { ok: true };
  const frames = await probeFrameCount(videoPath);
  if (!frames || frames < 1) {
    return { ok: false, reason: 'ffprobe could not read any video frames' };
  }
  return { ok: true };
};

// null means inspection failed; {} means the file was inspected and had no tags.
export async function probeMediaTags(mediaPath) {
  const stdout = await runFfprobe([
    '-v', 'error', '-show_entries', 'format_tags:stream_tags', '-of', 'json', mediaPath,
  ]);
  if (!stdout) return null;
  try {
    const result = JSON.parse(stdout);
    return Object.assign({}, ...(result.streams || []).map(stream => stream.tags || {}), result.format?.tags || {});
  } catch {
    return null;
  }
}

// Timecode is the one side track known to hold no place. A drone's subtitle track, an action camera's
// data track or a phone's timed metadata can hold a position for every second of the clip.
const LOCATION_TAG = /location|gps|geotag|iso6709|xyz/i;

/** A place in a file's own text: a position, a city or a street in an XMP packet, or a sound recorder's iXML. */
export const PLACE_TEXT = /gps(?:dest)?l(?:at|ong)itude|photoshop:(?:city|state|country)|iptc4xmp(?:core|ext):location|xmpdm:shotlocation|<location_/i;

const EDGE_BYTES = 1024 * 1024;

/** ffprobe does not show the iXML and XMP chunks of a WAV or AVI. Both sit next to the sound, at either end of the file. */
async function riffNamesPlace(path) {
  const file = await open(path);
  try {
    const { size } = await file.stat();
    for (const position of [0, Math.max(0, size - EDGE_BYTES)]) {
      const { buffer } = await file.read({ buffer: Buffer.alloc(EDGE_BYTES), position });
      if (PLACE_TEXT.test(buffer.toString('latin1'))) return true;
    }
    return false;
  } finally { await file.close(); }
}

/** Whether a video or song can name the place it was recorded: true, false, or null when it cannot be read. */
export async function mediaNamesLocation(mediaPath) {
  const stdout = await runFfprobe([
    // Without -export_xmp a GPS position in a clip's XMP packet stays unseen, and the clip counts as clean.
    '-v', 'error', '-export_xmp', '1', '-show_entries', 'format=format_name:format_tags:stream_tags:stream=codec_type,codec_tag_string:stream_disposition=attached_pic', '-of', 'json', mediaPath,
  ]);
  let probed;
  try { probed = JSON.parse(stdout); } catch { return null; }
  const streams = probed.streams || [];
  return [probed.format, ...streams].some(part => Object.entries(part?.tags || {}).some(([tag, value]) => (/xmp$/i.test(tag) ? PLACE_TEXT.test(value) : LOCATION_TAG.test(tag))))
    // An attached cover picture keeps its own EXIF, which can hold a GPS position that ffprobe does not show.
    || streams.some(stream => (!['video', 'audio'].includes(stream.codec_type) && stream.codec_tag_string !== 'tmcd') || stream.disposition?.attached_pic === 1)
    || (['wav', 'avi'].includes(probed.format?.format_name) && riffNamesPlace(mediaPath));
}
