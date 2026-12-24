/** Choose and materialize an excerpt of an imported Suno take for Music Video. */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ServerError } from '../../../lib/errorHandler.js';
import { AAC_ENCODE_ARGS, edgeFadeFilter, findFfmpeg, runFfmpegProcess, safeUnder } from '../../../lib/ffmpeg.js';
import { PATHS } from '../../../lib/paths.js';
import { importUploadedTrack } from '../../pipeline/musicLibrary.js';
import { analyzeAudioFile } from '../../../lib/audioAnalysis.js';

const WINDOW_TOLERANCE_SEC = 2;

function chooseSongWindow({ durationSec, sections }, target) {
  if (durationSec <= target) return { startSec: 0, endSec: durationSec };
  // Energy contrast between the adjacent sections is a proxy for the strength
  // of the section change. Prefer a complete phrase within the target window.
  const changes = sections.slice(1).map(({ startSec, energy }, i) => ({
    at: startSec, strength: Math.abs(energy - sections[i].energy),
  }));
  const cuts = [{ at: 0, strength: 0 }, ...changes, { at: durationSec, strength: 0 }];
  const candidates = cuts.flatMap((start, i) => cuts.slice(i + 1).map((end) => ({
    startSec: start.at, endSec: end.at, strength: start.strength + end.strength,
    delta: Math.abs(end.at - start.at - target),
  }))).filter(({ startSec, endSec, delta }) => (startSec > 0 || endSec < durationSec) && delta <= WINDOW_TOLERANCE_SEC)
    .sort((a, b) => b.strength - a.strength || a.delta - b.delta);
  const matching = candidates[0];
  if (matching) return { startSec: matching.startSec, endSec: matching.endSec };
  const strongest = changes.filter(({ at }) => at >= target || at <= durationSec - target)
    .sort((a, b) => b.strength - a.strength)[0]?.at;
  if (strongest >= target) return { startSec: strongest - target, endSec: strongest };
  if (strongest <= durationSec - target) return { startSec: strongest, endSec: strongest + target };
  return { startSec: 0, endSec: target };
}

const windowError = (message) => new ServerError(message, { status: 422, code: 'SONG_WINDOW_FAILED' });

export async function trimSunoMaster(filename, targetDurationSec, { signal } = {}) {
  const source = safeUnder(PATHS.music, filename);
  if (!source) throw windowError('Invalid Suno audio filename');
  const analysis = await analyzeAudioFile(source, { signal });
  signal?.throwIfAborted();
  if (!analysis?.durationSec) throw windowError('Could not measure the Suno song for a target-length cut');
  const window = chooseSongWindow(analysis, targetDurationSec);
  if (!analysis.truncatedAtSec && window.startSec === 0 && window.endSec === analysis.durationSec) return { filename, window };

  const dir = await mkdtemp(join(tmpdir(), 'portos-suno-window-'));
  const path = join(dir, 'excerpt.m4a');
  const duration = window.endSec - window.startSec;
  try {
    const result = await runFfmpegProcess({
      bin: await findFfmpeg(), signal, timeoutMs: 120_000,
      args: ['-hide_banner', '-loglevel', 'error', '-ss', String(window.startSec), '-i', source, '-vn',
        '-t', String(duration), '-af', `asetpts=PTS-STARTPTS${edgeFadeFilter(duration)}`, ...AAC_ENCODE_ARGS, path],
    });
    signal?.throwIfAborted();
    if (!result.ok) throw windowError('Could not cut the Suno song to the target window');
    const excerpt = await importUploadedTrack(path, 'excerpt.m4a');
    return { filename: excerpt.filename, window };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
