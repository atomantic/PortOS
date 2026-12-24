/** Select and encode bounded listening samples on a downloaded video's timeline. */

import { randomUUID } from 'node:crypto';
import { access, rename, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { MAX_ANALYSIS_SEC } from '../../lib/audioBeatDsp.js';
import { FFMPEG_FRAME_TIMEOUT_MS, runFfmpegProcess } from '../../lib/ffmpeg.js';

const MAX_PREVIEWS = 2;
const MAX_PREVIEW_SEC = 6;
const MIN_ACTIVE_SEC = 0.1;
const PREVIEW_VERSION = 1;
// Preserve delayed stream starts and timestamp gaps on the video timeline.
const ALIGN_AUDIO = 'aresample=async=1:first_pts=0';
const LOCAL_INPUT = ['-protocol_whitelist', 'file'];
const roundSec = (seconds) => Number(seconds.toFixed(3));

function selectPreviewRanges(log, scanSec) {
  const active = [];
  let activeStart = 0;
  const addActiveRange = (endSec) => {
    if (activeStart !== null && endSec - activeStart >= MIN_ACTIVE_SEC) active.push({ startSec: activeStart, endSec });
  };
  for (const [, event, value] of log.matchAll(/^\[(?:Parsed_)?silencedetect[^\]\n]*\] silence_(start|end): (\S+)/gm)) {
    const timestamp = Number(value);
    if (!Number.isFinite(timestamp)) continue;
    const atSec = Math.max(0, Math.min(scanSec, timestamp));
    if (event === 'start') {
      addActiveRange(atSec);
      activeStart = null;
    } else {
      activeStart = atSec;
    }
  }
  addActiveRange(scanSec);
  const length = ({ startSec, endSec }) => endSec - startSec;
  return active
    .sort((a, b) => length(b) - length(a))
    .slice(0, MAX_PREVIEWS)
    .sort((a, b) => a.startSec - b.startSec)
    .map((range) => {
      const durationSec = Math.min(MAX_PREVIEW_SEC, length(range));
      const startSec = roundSec(range.startSec + (length(range) - durationSec) / 2);
      return { startSec, endSec: Math.min(scanSec, roundSec(startSec + durationSec)) };
    });
}

async function extractPreview(ffmpeg, videoPath, { startSec, endSec }, outputPath, inputOptions) {
  const stagingPath = join(dirname(outputPath), `.${basename(outputPath)}.${randomUUID()}.tmp`);
  const duration = (endSec - startSec).toFixed(3);
  try {
    const result = await runFfmpegProcess({
      bin: ffmpeg,
      args: [
        '-hide_banner', '-loglevel', 'error', '-xerror', '-abort_on', 'empty_output',
        '-ss', startSec.toFixed(3), ...inputOptions, '-i', videoPath, '-vn', '-sn', '-dn',
        '-af', `${ALIGN_AUDIO},apad`, '-t', duration, '-ac', '2', '-ar', '24000',
        '-map_metadata', '-1', '-c:a', 'pcm_s16le', '-f', 'wav', stagingPath,
      ],
      timeoutMs: FFMPEG_FRAME_TIMEOUT_MS,
    });
    if (!result.ok) throw new Error('Could not encode audio preview');
    await rename(stagingPath, outputPath);
  } finally {
    await unlink(stagingPath).catch(() => {});
  }
}

const validRanges = (ranges, durationSec) => Array.isArray(ranges) && ranges.length <= MAX_PREVIEWS
  && ranges.every((range) => Number.isFinite(range?.startSec) && Number.isFinite(range?.endSec)
    && range.startSec >= 0 && range.endSec <= durationSec
    && range.endSec > range.startSec && range.endSec - range.startSec <= MAX_PREVIEW_SEC + 0.001);

/**
 * Reuse the numeric analysis's silent/failed verdicts. Otherwise a completed
 * scan without a suitable range is unavailable, while scan/encode errors fail.
 */
export async function inspectVideoAudioPreviews(videoPath, {
  ffmpeg, key, durationSec, audioStatus, cachedRanges, at, url, extract = extractPreview, inputOptions = LOCAL_INPUT, cachePrefix = 'download-analysis',
}) {
  const empty = (status) => ({ status, clips: [] });
  if (audioStatus === 'silent' || audioStatus === 'failed') return empty(audioStatus);

  let ranges = cachedRanges;
  if (!validRanges(ranges, durationSec)) {
    const scanSec = Math.min(MAX_ANALYSIS_SEC, durationSec);
    const result = await runFfmpegProcess({
      bin: ffmpeg,
      args: [
        '-hide_banner', '-nostats', '-loglevel', 'info', '-xerror', '-abort_on', 'empty_output',
        ...inputOptions, '-i', videoPath, '-vn', '-sn', '-dn',
        '-af', `${ALIGN_AUDIO},apad=whole_dur=${scanSec},silencedetect=n=-55dB:d=0.75`,
        '-t', String(scanSec), '-f', 'null', '-',
      ],
      // Each detected gap is at least 0.75s, bounding the event log for this scan.
      stderrTailBytes: 128 * 1024,
      returnStderr: true,
      timeoutMs: FFMPEG_FRAME_TIMEOUT_MS,
    });
    if (!result.ok) return empty('failed');
    ranges = selectPreviewRanges(result.stderr, scanSec);
  }

  const clips = [];
  for (const range of ranges) {
    const { startSec, endSec } = range;
    const name = `${cachePrefix}-${key}-listen-v${PREVIEW_VERSION}-${startSec}-${endSec}.wav`;
    const outputPath = at(name);
    const exists = await access(outputPath).then(() => true, () => false);
    if (!exists) {
      const ready = await extract(ffmpeg, videoPath, range, outputPath, inputOptions).then(() => true, () => false);
      if (!ready) return empty('failed');
    }
    clips.push({ startSec, endSec, url: url(name), contentType: 'audio/wav' });
  }
  return { status: clips.length > 0 ? 'ready' : 'unavailable', clips };
}
