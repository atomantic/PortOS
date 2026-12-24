/**
 * Export review motion scan: look through a bounded stretch of an export for briefly repeated or stray frames.
 *
 * The export is decoded in short windows (the review's own measuring limit) as tiny luma frames with
 * their presentation times, and only a few frames are held at once. A scan covers at most
 * `MOTION_SCAN_MAX_SEC` of picture and `MOTION_SCAN_BUDGET_MS` of work; what it did not read stays
 * uncovered, so a partial or failed scan never reads as a clean one, and the next scan continues at
 * the first uncovered second. Findings are candidates; nothing here judges, edits or calls a model.
 */

import { access, rename, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { ServerError } from '../../lib/errorHandler.js';
import { findFfmpeg, FFMPEG_FRAME_TIMEOUT_MS, runFfmpegProcess, vfrSyncArgs } from '../../lib/ffmpeg.js';
import { ensureDir, PATHS } from '../../lib/fileUtils.js';
import { round3 } from '../../lib/primitives/roundNumber.js';
import { createFrameComparer, findMotionGlitches, groupRecurringGlitches, medianFrameSec, MOTION_FRAME } from '../../lib/video/motionGlitches.js';
import { MAX_MEASURE_SEC, mediaRevisionOf } from './exportReviewMedia.js';

const MOTION_SCAN_MAX_SEC = 600;
const MOTION_SCAN_BUDGET_MS = FFMPEG_FRAME_TIMEOUT_MS;
const MAX_FINDINGS = 40;
// Each window also decodes this much on both sides, so a glitch at a window's edge has its context.
const CONTEXT_SEC = 1;
const WINDOW_SEC = MAX_MEASURE_SEC - 2 * CONTEXT_SEC;
// The picture may end a little before the file does (its sound runs on).
const TAIL_SEC = 0.25;
const EPS = 0.0005;
const TIME_ROUNDING_SEC = 0.001;
const FRAME_BYTES = MOTION_FRAME.width * MOTION_FRAME.height;
// `showinfo` writes about 300 bytes a frame; this holds a 30 s window at over 200 fps.
const FRAME_LOG_BYTES = 4 * 1024 * 1024;

/** ffmpeg must hand over every decoded frame once: its default would repeat or drop frames to even out the rate. */
const everyFrame = async (ffmpeg) => [(await vfrSyncArgs(ffmpeg))[0], 'passthrough'];

/** The presentation times `showinfo` logged, in seconds from where decoding started. */
const loggedTimes = (stderr) => [...stderr.matchAll(/\bn:\s*\d+ pts:\s*\S+ pts_time:(\S+)/g)].map((match) => Number(match[1]));

/** `covered` with `range` added, as sorted ranges that neither touch nor overlap. */
function addCovered(covered, range) {
  const merged = [];
  for (const next of [...covered, range].sort((a, b) => a.startSec - b.startSec)) {
    const last = merged.at(-1);
    if (last && next.startSec <= last.endSec + EPS) last.endSec = Math.max(last.endSec, next.endSec);
    else merged.push({ ...next });
  }
  return merged;
}

/** The stretches of 0..durationSec that `covered` leaves out. */
function uncoveredRanges(covered, durationSec) {
  const gaps = [];
  let cursor = 0;
  for (const { startSec, endSec } of covered) {
    if (startSec - cursor > EPS) gaps.push({ startSec: cursor, endSec: startSec });
    cursor = Math.max(cursor, endSec);
  }
  if (durationSec - cursor > EPS) gaps.push({ startSec: cursor, endSec: durationSec });
  return gaps;
}

/** The windows one scan reads: the uncovered stretches in order, up to the scan's length. */
function scanWindows(covered, durationSec) {
  const windows = [];
  let left = MOTION_SCAN_MAX_SEC;
  for (const gap of uncoveredRanges(covered, durationSec)) {
    for (let startSec = gap.startSec; gap.endSec - startSec > EPS && left > EPS;) {
      const rest = gap.endSec - startSec;
      // A sliver at the end joins the window before it: it could hold no frame of its own.
      const sec = Math.min(left, rest <= WINDOW_SEC + CONTEXT_SEC ? rest : WINDOW_SEC);
      windows.push({ startSec: round3(startSec), endSec: round3(startSec + sec) });
      startSec += sec;
      left -= sec;
    }
  }
  return windows;
}

/** One window's findings and how far its picture was read, or `{ failed }` when ffmpeg could not read it. */
async function scanWindow(ffmpeg, path, window, { durationSec, cutsSec, timeoutMs, syncArgs }) {
  const fromSec = Math.max(0, window.startSec - CONTEXT_SEC);
  const toSec = Math.min(durationSec, window.endSec + CONTEXT_SEC);
  const comparer = createFrameComparer();
  let frame = Buffer.allocUnsafe(FRAME_BYTES);
  let filled = 0;
  const result = await runFfmpegProcess({
    bin: ffmpeg, timeoutMs, returnStderr: true, stderrTailBytes: FRAME_LOG_BYTES,
    args: ['-hide_banner', '-nostats', '-xerror', '-ss', fromSec.toFixed(3), '-t', (toSec - fromSec).toFixed(3), '-i', path, '-map', '0:v:0', '-an',
      '-vf', `scale=${MOTION_FRAME.width}:${MOTION_FRAME.height}:flags=area,format=gray,showinfo`, ...syncArgs, '-f', 'rawvideo', 'pipe:1'],
    onStdout: (chunk) => {
      for (let at = 0; at < chunk.length;) {
        const copied = chunk.copy(frame, filled, at);
        at += copied;
        filled += copied;
        if (filled === FRAME_BYTES) {
          comparer.push(frame);
          frame = Buffer.allocUnsafe(FRAME_BYTES);
          filled = 0;
        }
      }
    },
  });
  if (!result.ok) return { failed: /^timed out/.test(result.reason) ? 'time-limit' : 'unreadable' };
  const times = loggedTimes(result.stderr).map((time) => fromSec + time);
  // A finding is only as good as its timestamp: unmatched frames and times are not evidence.
  if (!times.length || times.length !== comparer.samples.length || !times.every(Number.isFinite)) return { failed: 'unreadable' };
  const frameSec = medianFrameSec(times);
  const pictureEndSec = times.at(-1) + frameSec;
  const readTo = pictureEndSec >= window.endSec - TAIL_SEC ? window.endSec : round3(pictureEndSec);
  if (readTo <= window.startSec) return { failed: 'unreadable' };
  const findings = findMotionGlitches(comparer.samples, times, { cutsSec })
    .filter((finding) => finding.startSec >= window.startSec - EPS && finding.startSec < window.endSec - EPS);
  return { covered: { startSec: window.startSec, endSec: readTo }, findings, frameSec };
}

/**
 * Scan the next uncovered part of the export at `path`. `covered` is what earlier scans of this same
 * revision read. Resolves `{ status, reason, covered, findings }`: `complete` when the whole picture
 * has been read, `partial` when some has, `unavailable` when none has; `reason` (null when complete)
 * is `ffmpeg-missing`, `scan-limit`, `time-limit`, `unreadable` or `many-findings`.
 */
export async function scanExportMotion(path, { durationSec, covered = [], cutsSec = [] }) {
  const ffmpeg = await findFfmpeg();
  let reason = ffmpeg ? null : 'ffmpeg-missing';
  let frameSec = 0;
  let ranges = [];
  let found = [];
  if (ffmpeg) {
    const syncArgs = await everyFrame(ffmpeg);
    const deadline = Date.now() + MOTION_SCAN_BUDGET_MS;
    for (const window of scanWindows(covered, durationSec)) {
      const timeoutMs = deadline - Date.now();
      if (timeoutMs <= 0) { reason = 'time-limit'; break; }
      const scanned = await scanWindow(ffmpeg, path, window, { durationSec, cutsSec, timeoutMs, syncArgs });
      if (scanned.failed) { reason = scanned.failed; continue; }
      if (scanned.covered.endSec < window.endSec) reason = 'unreadable';
      ranges.push(scanned.covered);
      frameSec = Math.max(frameSec, scanned.frameSec);
      found.push(...scanned.findings);
    }
  }
  let findings = groupRecurringGlitches(found, frameSec, cutsSec);
  if (findings.length > MAX_FINDINGS) {
    // Coverage stops where the list does, so the rest is found by the next scan instead of lost.
    const stopSec = findings[MAX_FINDINGS].startSec;
    found = found.filter((finding) => finding.startSec < stopSec);
    findings = groupRecurringGlitches(found, frameSec, cutsSec);
    ranges = ranges.filter((range) => range.startSec < stopSec).map((range) => ({ ...range, endSec: Math.min(range.endSec, stopSec) }));
    reason = 'many-findings';
  }
  const read = ranges.reduce(addCovered, covered);
  const complete = read.length > 0 && uncoveredRanges(read, durationSec).length === 0;
  return {
    status: complete ? 'complete' : read.length ? 'partial' : 'unavailable',
    reason: complete ? null : reason ?? 'scan-limit', covered: read, findings,
  };
}

/** Full-colour stills of a finding's own frames, cut from the revision under review and cached by it. */
export async function motionFrameStills(path, { mediaRevision, frames }) {
  const ffmpeg = await findFfmpeg();
  if (!ffmpeg) return null;
  await ensureDir(PATHS.videoThumbnails);
  const key = `export-review-${mediaRevision.slice(0, 16)}-motion-${Math.round(frames[0].atSec * 1000)}-${frames.length}`;
  const names = frames.map((_, n) => `${key}-${n + 1}.jpg`);
  const at = (name) => join(PATHS.videoThumbnails, name);
  if ((await Promise.all(names.map((name) => access(at(name)).then(() => true, () => false)))).every(Boolean)) return names;
  // Frame times are kept to the millisecond: start one before, so rounding cannot skip the first frame.
  const fromSec = Math.max(0, frames[0].atSec - TIME_ROUNDING_SEC);
  const staging = `.${key}-${randomUUID()}`;
  const staged = names.map((_, n) => at(`${staging}-${n + 1}.jpg`));
  try {
    const result = await runFfmpegProcess({
      bin: ffmpeg, timeoutMs: FFMPEG_FRAME_TIMEOUT_MS, returnStderr: true, stderrTailBytes: FRAME_LOG_BYTES,
      args: ['-hide_banner', '-nostats', '-ss', fromSec.toFixed(3), '-i', path, '-map', '0:v:0', '-an',
        '-frames:v', String(frames.length), '-vf', 'showinfo,scale=480:-2', '-q:v', '3', ...(await everyFrame(ffmpeg)), '-y', at(`${staging}-%d.jpg`)],
    });
    if (!result.ok) return null;
    // Each still is shown under a time, so it must be the frame at that time.
    const times = loggedTimes(result.stderr).slice(0, frames.length);
    if (times.length !== frames.length || frames.some((frame, n) => Math.abs(fromSec + times[n] - frame.atSec) > 2 * TIME_ROUNDING_SEC)) return null;
    // The stills are cached under this revision, so the file must still be it after they were cut.
    if ((await mediaRevisionOf(path)) !== mediaRevision) {
      throw new ServerError('The export changed while its frames were read, so they would not match this review.', { status: 409, code: 'EXPORT_REVIEW_STALE' });
    }
    for (const [n, file] of staged.entries()) await rename(file, at(names[n]));
    return names;
  } catch (error) {
    // A missing still means the frames could not all be read.
    if (error?.code === 'ENOENT') return null;
    throw error;
  } finally {
    await Promise.all(staged.map((file) => unlink(file).catch(() => {})));
  }
}
