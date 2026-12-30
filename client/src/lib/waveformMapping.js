/**
 * Maps a file's waveform peaks onto a placed timeline block: offset, trim, speed, reverse, delayed start and held tail.
 *
 * A placement is `{ sourceStart, sourceEnd, rate, reverse, leadSec, blockSec }`:
 * the source seconds the block plays, how fast, and in which direction, after
 * `leadSec` of the block and never past `blockSec`. The order is the export's
 * (trim, reverse, retime, then a silent held tail), so a sound is drawn where it
 * is heard. Times within a block are project seconds from its start.
 */

import { WAVEFORM_PEAK_SCALE, WAVEFORM_WINDOW_SEC } from '../../../server/lib/video/waveformWindows.js';

const EPSILON = 1e-6;

/** The source time heard `within` seconds into the block, or null where the block plays none of the file. */
export function waveformSourceAt({ sourceStart, sourceEnd, rate = 1, reverse = false, leadSec = 0, blockSec }, within) {
  const played = (within - leadSec) * rate;
  if (within > blockSec + EPSILON || played < -EPSILON || played > sourceEnd - sourceStart + EPSILON) return null;
  return reverse ? sourceEnd - played : sourceStart + played;
}

/**
 * The block cut at its source-window edges, in project order:
 * `{ window, fromSec, toSec }`, project seconds within the block.
 */
export function waveformTiles({ sourceStart, sourceEnd, rate = 1, reverse = false, leadSec = 0, blockSec }) {
  if (!(sourceEnd > sourceStart) || !(rate > 0) || !(sourceStart >= 0)) return [];
  const first = Math.floor(sourceStart / WAVEFORM_WINDOW_SEC);
  const last = Math.floor((sourceEnd - EPSILON) / WAVEFORM_WINDOW_SEC);
  const tiles = [];
  for (let window = first; window <= last; window += 1) {
    const low = Math.max(sourceStart, window * WAVEFORM_WINDOW_SEC);
    const high = Math.min(sourceEnd, (window + 1) * WAVEFORM_WINDOW_SEC);
    const fromSec = leadSec + (reverse ? sourceEnd - high : low - sourceStart) / rate;
    const toSec = Math.min(blockSec, leadSec + (reverse ? sourceEnd - low : high - sourceStart) / rate);
    if (toSec - fromSec > EPSILON) tiles.push({ window, fromSec, toSec });
  }
  return reverse ? tiles.reverse() : tiles;
}

/**
 * `count` columns across a tile, each the lowest and highest peak of the source
 * it covers, from that window's `{ spanSec, min, max }`. Past the end of the
 * file's audio a column is silent.
 */
export function waveformColumns(peaks, placement, tile, count) {
  const columns = [];
  const step = (tile.toSec - tile.fromSec) / count;
  const windowStart = tile.window * WAVEFORM_WINDOW_SEC;
  const binsPerSec = peaks.spanSec > 0 ? peaks.min.length / peaks.spanSec : 0;
  for (let i = 0; i < count; i += 1) {
    const a = waveformSourceAt(placement, tile.fromSec + i * step);
    const b = waveformSourceAt(placement, tile.fromSec + (i + 1) * step);
    let low = 0;
    let high = 0;
    if (a != null && b != null && binsPerSec) {
      const from = Math.max(0, Math.floor((Math.min(a, b) - windowStart) * binsPerSec + EPSILON));
      const to = Math.min(peaks.min.length, Math.max(from + 1, Math.ceil((Math.max(a, b) - windowStart) * binsPerSec - EPSILON)));
      for (let bin = from; bin < to; bin += 1) {
        low = Math.min(low, peaks.min[bin]);
        high = Math.max(high, peaks.max[bin]);
      }
    }
    columns.push({ min: low / WAVEFORM_PEAK_SCALE, max: high / WAVEFORM_PEAK_SCALE });
  }
  return columns;
}

/** A filled outline of the columns in a `0 0 count 2` viewBox, one unit of x per column. */
export function peakAreaPath(columns) {
  if (!columns.length) return '';
  // A hairline where the sound is flat, so a silent stretch still reads as a lane with audio.
  const y = (value, edge) => (1 - value + edge * 0.02).toFixed(2);
  const top = columns.map(({ max }, i) => `${i} ${y(max, -1)}L${i + 1} ${y(max, -1)}`);
  const bottom = columns.map(({ min }, i) => `${i + 1} ${y(min, 1)}L${i} ${y(min, 1)}`).reverse();
  return `M${top.join('L')}L${bottom.join('L')}Z`;
}
