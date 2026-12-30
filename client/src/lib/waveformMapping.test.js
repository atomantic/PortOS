import { describe, expect, it } from 'vitest';
import { peakAreaPath, waveformColumns, waveformSourceAt, waveformTiles } from './waveformMapping.js';
import { clipSourceTimeAt, segmentDuration } from './videoTimelineModel.js';

// A window of peaks at 100 bins a second with one full-scale impulse at `atSec` into the window.
const impulse = (atSec, spanSec = 10) => {
  const bins = spanSec * 100;
  const max = new Array(bins).fill(0);
  const min = new Array(bins).fill(0);
  max[Math.round(atSec * 100)] = 100;
  min[Math.round(atSec * 100)] = -100;
  return { spanSec, min, max };
};

// The project second (from the block's start) at which the impulse is drawn, over 100 columns a second.
const heardAt = (placement, atSec) => {
  for (const tile of waveformTiles(placement)) {
    const count = Math.round((tile.toSec - tile.fromSec) * 100);
    const columns = waveformColumns(impulse(atSec % 60, 60), placement, tile, count);
    const column = columns.findIndex(({ max }) => max === 1);
    if (column >= 0 && tile.window === Math.floor(atSec / 60)) return tile.fromSec + (column * (tile.toSec - tile.fromSec)) / count;
  }
  return null;
};

describe('waveform source mapping', () => {
  it('draws an impulse at source 2.0s of a bed offset 1s and placed at project 4s at project 5s', () => {
    const track = { startSec: 4, offsetSec: 1, durationSec: 5 };
    const placement = { sourceStart: 1, sourceEnd: 6, blockSec: 5 };
    expect(track.startSec + heardAt(placement, 2)).toBeCloseTo(5, 1);
  });

  it('follows trim, speed and reverse as the preview and export do, and draws nothing over a held tail', () => {
    for (const clip of [
      { type: 'clip', inSec: 1, outSec: 5 },
      { type: 'clip', inSec: 1, outSec: 5, speedFps: 12, holdSec: 1 },
      { type: 'clip', inSec: 1, outSec: 5, reverse: true },
      { type: 'clip', inSec: 1, outSec: 5, speedFps: -8, reverse: true, holdSec: 0.5 },
    ]) {
      const rate = (24 + (clip.speedFps || 0)) / 24;
      const placement = { sourceStart: clip.inSec, sourceEnd: clip.outSec, rate, reverse: clip.reverse === true, blockSec: segmentDuration(clip) };
      for (const within of [0.25, 1, 2]) {
        expect(waveformSourceAt(placement, within)).toBeCloseTo(clipSourceTimeAt(clip, within), 2);
      }
      const at = heardAt(placement, 2);
      expect(clipSourceTimeAt(clip, at)).toBeCloseTo(2, 1);
      if (clip.holdSec) expect(waveformSourceAt(placement, placement.blockSec - 0.1)).toBeNull();
    }
  });

  it('starts a delayed sound after its lead', () => {
    const placement = { sourceStart: 0, sourceEnd: 4, leadSec: 1, blockSec: 5 };
    expect(waveformSourceAt(placement, 0.5)).toBeNull();
    expect(heardAt(placement, 2)).toBeCloseTo(3, 1);
  });

  it('cuts a long source into windows, in the order the block plays them', () => {
    const forward = waveformTiles({ sourceStart: 50, sourceEnd: 130, blockSec: 80 });
    expect(forward).toEqual([
      { window: 0, fromSec: 0, toSec: 10 }, { window: 1, fromSec: 10, toSec: 70 }, { window: 2, fromSec: 70, toSec: 80 },
    ]);
    const reversed = waveformTiles({ sourceStart: 50, sourceEnd: 130, reverse: true, blockSec: 80 });
    expect(reversed.map(({ window, fromSec }) => [window, fromSec])).toEqual([[2, 0], [1, 10], [0, 70]]);
  });

  it('is silent past the end of the audio rather than stretching it over the block', () => {
    const columns = waveformColumns(impulse(1, 2), { sourceStart: 0, sourceEnd: 8, blockSec: 8 }, { window: 0, fromSec: 0, toSec: 8 }, 8);
    expect(columns.map(({ max }) => max)).toEqual([0, 1, 0, 0, 0, 0, 0, 0]);
    expect(peakAreaPath(columns)).toMatch(/^M0 0\.98/);
    expect(peakAreaPath([])).toBe('');
  });
});
