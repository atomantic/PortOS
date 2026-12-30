/**
 * Bounded min/max peaks of one window of a library audio file or a history clip's soundtrack, for timeline lanes.
 *
 * Storage: none. Peaks regenerate from the source file, so they live in a
 * bounded in-memory LRU keyed by file revision: a file replaced under the same
 * name is decoded again.
 */

import { stat } from 'node:fs/promises';
import { PATHS } from '../lib/fileUtils.js';
import { safeUnder } from '../lib/pathContainment.js';
import { createConcurrencyGate } from '../lib/concurrencyGate.js';
import { createRevisionCache, revisionFromStat } from '../lib/fileRevisionCache.js';
import { decodeAudioToPcm, summarizeWaveformPeaks } from '../lib/audioAnalysis.js';
import { probeFirstAudioStream, probeVideoDuration } from '../lib/ffmpeg/probe.js';
import { AUDIO_ASSET_KINDS } from '../lib/video/videoTimelineConstraints.js';
import { WAVEFORM_PEAK_SCALE, WAVEFORM_WINDOW_SEC } from '../lib/video/waveformWindows.js';
import { resolveAsset } from './videoTimeline/segments.js';
import { loadHistory } from './videoGen/history.js';

const MAX_CACHED_WINDOWS = 128;
// Below this a window reads as silent (about -60 dBFS).
const SILENCE_PEAK = 0.001;

const cache = createRevisionCache(MAX_CACHED_WINDOWS);
const decodes = createConcurrencyGate(2);
const inFlight = new Map(); // key -> { promise, controller, waiters }

const empty = (status) => ({ status });

async function sourcePath(kind, ref) {
  if (AUDIO_ASSET_KINDS.includes(kind)) return resolveAsset(kind, ref, { allowedKinds: AUDIO_ASSET_KINDS });
  const entry = (await loadHistory()).find((item) => item?.id === ref);
  return typeof entry?.filename === 'string' ? safeUnder(PATHS.videos, entry.filename) : null;
}

const fileRevisionOf = async (path) => {
  const info = await stat(path).catch(() => null);
  return info?.isFile() ? revisionFromStat(info) : null;
};

async function measure(path, window, signal) {
  if (signal.aborted) return empty('failed');
  const stream = await probeFirstAudioStream(path, { inputOptions: ['-protocol_whitelist', 'file'] });
  if (stream.present === false) return empty('no-audio');
  if (signal.aborted) return empty('failed');
  const startSec = window * WAVEFORM_WINDOW_SEC;
  // Both channels, so a sound that cancels in a mono mixdown still shows.
  const decoded = await decodeAudioToPcm(path, {
    signal, startSec, maxDurationSec: WAVEFORM_WINDOW_SEC, channels: 2,
    firstFileStream: true, alignToInputTimeline: true,
  });
  if (!decoded) {
    // No samples past the end of the file is an answer; any other empty decode is not.
    const endSec = signal.aborted ? null : stream.endSec ?? await probeVideoDuration(path);
    return endSec != null && startSec >= endSec
      ? { status: 'ready', spanSec: 0, silent: true, min: [], max: [] }
      : empty('failed');
  }
  const { samples, sampleRate } = decoded;
  // The finest tier of the interleaved samples: each bin covers both channels.
  const { min, max } = summarizeWaveformPeaks(samples).at(-1);
  const scaled = (values) => values.map((value) => Math.round(Math.max(-1, Math.min(1, value)) * WAVEFORM_PEAK_SCALE));
  return {
    status: 'ready',
    spanSec: samples.length / 2 / sampleRate,
    silent: max.every((value, i) => value <= SILENCE_PEAK && min[i] >= -SILENCE_PEAK),
    min: scaled(min),
    max: scaled(max),
  };
}

// Concurrent callers share one decode, which is cancelled once every one of them has gone.
function shared(key, signal, start) {
  if (signal?.aborted) return Promise.resolve(empty('failed'));
  let job = inFlight.get(key);
  if (!job) {
    const controller = new AbortController();
    job = { controller, waiters: 0 };
    const clear = () => { if (inFlight.get(key) === job) inFlight.delete(key); };
    job.promise = decodes.run(() => start(controller.signal)).finally(clear);
    inFlight.set(key, job);
  }
  job.waiters += 1;
  if (!signal) return job.promise;
  return new Promise((resolve, reject) => {
    const leave = () => {
      job.waiters -= 1;
      if (job.waiters === 0) {
        job.controller.abort();
        if (inFlight.get(key) === job) inFlight.delete(key);
      }
      resolve(empty('failed'));
    };
    signal.addEventListener('abort', leave, { once: true });
    job.promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', leave));
  });
}

/**
 * Peaks for source seconds `[window × 60, (window + 1) × 60)` of an asset.
 * `status` is `ready` (with `spanSec`, `silent`, `min`, `max`), `no-audio`,
 * `missing`, or `failed` (the file could not be probed or decoded).
 */
export async function readWaveform({ kind, ref, window = 0 }, { signal } = {}) {
  const path = await sourcePath(kind, ref);
  const revision = path ? await fileRevisionOf(path) : null;
  if (!revision) return empty('missing');
  const slot = `${path}\n${window}`;
  const hit = cache.get(slot, revision);
  if (hit) return hit;
  return shared(`${slot}\n${revision}`, signal, async (jobSignal) => {
    const result = await measure(path, window, jobSignal);
    // A file rewritten mid-decode must not be filed under either revision.
    if (await fileRevisionOf(path) !== revision) return empty('failed');
    if (result.status !== 'failed') cache.set(slot, revision, result);
    return result;
  });
}
