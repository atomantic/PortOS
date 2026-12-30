/**
 * Export review media: resolve a rendered export's file and revision, and take bounded measurements of it.
 *
 * The revision is the SHA-256 of the file's bytes, so an export re-rendered under the same filename
 * is a different revision. Measurements (audio level, frozen picture) are automated evidence only:
 * they describe the signal in a window and never decide a verdict. A missing ffmpeg or an unreadable
 * window is reported as unavailable, not as a failed check.
 */

import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { ServerError } from '../../lib/errorHandler.js';
import { findFfmpeg, FFMPEG_FRAME_TIMEOUT_MS, probeVideoAudioPresence, probeVideoDuration, runFfmpegProcess, safeUnder } from '../../lib/ffmpeg.js';
import { PATHS } from '../../lib/fileUtils.js';
import { createConcurrencyGate } from '../../lib/concurrencyGate.js';
import { round3 } from '../../lib/primitives/roundNumber.js';
import { parseFreezeIntervals } from '../musicVideo/production/autoReviewJudge.js';
import { getHistoryItem } from '../videoGen/history.js';

// Peaks below this read as quiet: the room tone of a silent mix, never a spoken line.
export const QUIET_PEAK_DB = -50;
// Measurements per review are bounded; a long film's remaining items stay for the reviewer.
const MAX_MEASURED_ITEMS = 60;
const MEASURE_CONCURRENCY = 4;
export const MAX_MEASURE_SEC = 30;

// Shared across all concurrent reviews so overlapping requests cannot multiply FFmpeg subprocesses on the host.
const measurementGate = createConcurrencyGate(MEASURE_CONCURRENCY);
const revisionCache = new Map();

/** SHA-256 of the file's bytes, memoized per path, size and mtime. */
export async function mediaRevisionOf(path) {
  const info = await stat(path).catch(() => null);
  if (!info?.isFile()) return null;
  const key = `${path}\0${info.size}\0${info.mtimeMs}`;
  if (revisionCache.has(key)) return revisionCache.get(key);
  const digest = await new Promise((resolve) => {
    const hash = createHash('sha256');
    createReadStream(path).on('data', (chunk) => hash.update(chunk)).on('end', () => resolve(hash.digest('hex'))).on('error', () => resolve(null));
  });
  if (digest) {
    if (revisionCache.size > 200) revisionCache.clear();
    revisionCache.set(key, digest);
  }
  return digest;
}

/** The Media History entry and its file. `path` is null when the file is gone. */
export async function resolveExport(historyId) {
  const entry = await getHistoryItem(historyId);
  if (!entry) throw new ServerError('No export with this id is in Media History.', { status: 404, code: 'NOT_FOUND' });
  const path = entry.filename ? safeUnder(PATHS.videos, entry.filename) : null;
  return { entry, path: path && existsSync(path) ? path : null };
}

/** Whether the export a review judged is still the file on disk: `current`, `replaced` or `unavailable`. */
export async function exportFileState(review) {
  const entry = await getHistoryItem(review.historyId);
  const path = entry?.filename ? safeUnder(PATHS.videos, entry.filename) : null;
  const revision = path && existsSync(path) ? await mediaRevisionOf(path) : null;
  if (!revision) return { status: 'unavailable', mediaRevision: null };
  return { status: revision === review.mediaRevision ? 'current' : 'replaced', mediaRevision: revision };
}

/** Length and audio presence of the export (`hasAudio` true, false, or null when it could not be probed). */
export async function probeExport(path) {
  const [durationSec, hasAudio] = await Promise.all([probeVideoDuration(path), probeVideoAudioPresence(path)]);
  return { durationSec: Number.isFinite(durationSec) && durationSec > 0 ? round3(durationSec) : null, hasAudio };
}

const windowArgs = (path, { startSec, endSec }) => ['-hide_banner', '-nostats', '-ss', startSec.toFixed(3), '-t', Math.min(MAX_MEASURE_SEC, endSec - startSec).toFixed(3), '-i', path];

/** Peak and mean level of the export's audio in a window, or null when ffmpeg could not read it. */
export async function measureAudioLevel(ffmpeg, path, range) {
  const result = await runFfmpegProcess({
    bin: ffmpeg, args: [...windowArgs(path, range), '-vn', '-af', 'volumedetect', '-f', 'null', '-'],
    returnStderr: true, stderrTailBytes: 16 * 1024, timeoutMs: FFMPEG_FRAME_TIMEOUT_MS,
  });
  if (!result.ok) return null;
  // ffmpeg prints `-inf` for an all-zero window.
  const level = (name) => {
    const raw = String(result.stderr || '').match(new RegExp(`${name}:\\s*(-?[\\d.]+|-inf) dB`))?.[1];
    return raw === '-inf' ? -Infinity : raw === undefined ? null : Number(raw);
  };
  const maxDb = level('max_volume');
  return maxDb === null || Number.isNaN(maxDb) ? null : { maxDb, meanDb: level('mean_volume') };
}

/** Seconds the picture stays frozen in a window, or null when ffmpeg could not read it. */
export async function measureFrozenSec(ffmpeg, path, range) {
  const spanSec = Math.min(MAX_MEASURE_SEC, range.endSec - range.startSec);
  const result = await runFfmpegProcess({
    bin: ffmpeg, args: [...windowArgs(path, range), '-an', '-vf', 'freezedetect=n=-60dB:d=0.1', '-f', 'null', '-'],
    returnStderr: true, stderrTailBytes: 64 * 1024, timeoutMs: FFMPEG_FRAME_TIMEOUT_MS,
  });
  if (!result.ok) return null;
  const frozen = parseFreezeIntervals(result.stderr, spanSec);
  return round3(frozen.reduce((sum, f) => sum + Math.min(f.endSec, spanSec) - Math.max(0, f.startSec), 0));
}

const db = (value) => (value === -Infinity ? '-inf' : value.toFixed(1));

/** The automated evidence for one item, from the edit map and (where it can say something) the signal. */
async function itemMeasurements(item, { ffmpeg, path, hasAudio }) {
  const range = item.mapping.ranges[0];
  const evidence = [];
  const note = (text, extra = {}) => evidence.push({ kind: 'measurement', note: text, ...(range ? { startSec: range.startSec, endSec: range.endSec } : {}), ...extra });
  const { status } = item.mapping;
  if (status === 'trimmed-out') note('The edit plays other seconds of this take; this event is not in the export.');
  else if (status === 'not-in-edit') note('This take is not used anywhere in the export.');
  else if (status === 'unmapped') note('No edit map was recorded with this export, so its timing is unknown.');
  else if (status === 'partial') note('Only part of this event survives the trim.');
  else if (status === 'repeated') note(`This event plays ${item.mapping.ranges.length} times in the export.`);
  else if (status === 'ambiguous') note('The take loops or plays reversed, so the event can land in more than one place.');
  if (item.kind === 'join' && item.repeat) note('The same source seconds play before and after this cut.');
  if (!range) return evidence;
  if (item.kind === 'cue' || item.kind === 'silence') {
    if (hasAudio === false) note('The export has no audio stream: no track at all, which is not the same as a quiet section.', { metric: { audio: 'absent' } });
    else if (hasAudio !== true || !ffmpeg) note('Audio could not be measured here.', { metric: { audio: 'unavailable' } });
    else {
      const level = await measureAudioLevel(ffmpeg, path, range);
      if (!level) note('Audio could not be measured here.', { metric: { audio: 'unavailable' } });
      else {
        const quiet = level.maxDb < QUIET_PEAK_DB;
        note(`Audio peaks at ${db(level.maxDb)} dB here (${quiet ? 'quiet' : 'audible'}). A level shows signal, not what is heard.`, { metric: { audio: quiet ? 'quiet' : 'audible', maxDb: level.maxDb === -Infinity ? null : level.maxDb, meanDb: Number.isFinite(level.meanDb) ? level.meanDb : null } });
      }
    }
  }
  if (item.kind === 'hold') {
    const frozenSec = ffmpeg ? await measureFrozenSec(ffmpeg, path, range) : null;
    if (frozenSec === null) note('The held picture could not be measured.', { metric: { hold: 'unavailable' } });
    else note(`The picture stays still for ${frozenSec.toFixed(2)} s of the ${item.expectedSec.toFixed(2)} s hold.`, { metric: { hold: frozenSec >= item.expectedSec - 0.15 ? 'lasts' : 'short', frozenSec } });
  }
  return evidence;
}

function needsSignalSubprocess(item, { withinCap, ffmpeg, hasAudio }) {
  if (!withinCap || !ffmpeg || !item.mapping?.ranges?.[0]) return false;
  if (item.kind === 'hold') return true;
  return (item.kind === 'cue' || item.kind === 'silence') && hasAudio === true;
}

/** Attach automated measurements to a review's items, in place. Bounded across the host; never sets a verdict. */
export async function measureReviewItems(items, { path, hasAudio, at, concurrency = MEASURE_CONCURRENCY }) {
  const ffmpeg = await findFfmpeg();
  let measured = 0;
  // Precompute cap eligibility in original item order before running workers concurrently.
  const plan = items.map((item) => {
    const needsSignal = item.kind === 'cue' || item.kind === 'silence' || item.kind === 'hold';
    // Past the cap an item keeps its edit-map notes and reports its signal as not measured.
    const withinCap = !needsSignal || ++measured <= MAX_MEASURED_ITEMS;
    return { item, withinCap };
  });

  const requestedConcurrency = Number(concurrency);
  const perCallLimit = Number.isFinite(requestedConcurrency)
    ? Math.max(1, Math.floor(requestedConcurrency))
    : 1;
  const workerCount = Math.min(plan.length, perCallLimit, MEASURE_CONCURRENCY);
  const measuredEvidence = new Array(plan.length);
  let cursor = 0;
  let failed = false;

  const runItem = ({ item, withinCap }) => {
    const args = { ffmpeg: withinCap ? ffmpeg : null, path, hasAudio };
    if (!needsSignalSubprocess(item, { withinCap, ffmpeg, hasAudio })) {
      return itemMeasurements(item, args);
    }
    return measurementGate.run(() => {
      if (failed) return null;
      return itemMeasurements(item, args);
    });
  };

  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (!failed && cursor < plan.length) {
      const i = cursor++;
      try {
        measuredEvidence[i] = await runItem(plan[i]);
      } catch (err) {
        failed = true;
        throw err;
      }
    }
  }));

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    item.evidence = [
      ...item.evidence.filter((entry) => entry.kind !== 'measurement'),
      ...measuredEvidence[i].map((entry) => ({ ...entry, at })),
    ];
  }
  return { ffmpeg: ffmpeg ? 'available' : 'unavailable' };
}
