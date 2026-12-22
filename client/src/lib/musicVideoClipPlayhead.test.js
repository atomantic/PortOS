import { describe, expect, it } from 'vitest';
import { offsetFramesAtPlayhead } from './musicVideoClipPlayhead.js';

describe('offsetFramesAtPlayhead', () => {
  it('opens the shot on the frame the player shows, counted from the source in point', () => {
    expect(offsetFramesAtPlayhead({ timeSec: 37.5 / 24 })).toBe(37);
    expect(offsetFramesAtPlayhead({ timeSec: 37.5 / 24, inSec: 1 })).toBe(13);
    // Before a returning shot's in point the clip starts later: a negative offset.
    expect(offsetFramesAtPlayhead({ timeSec: 0.2 / 24, inSec: 0.5 })).toBe(-12);
  });

  it('counts back from the end of the file for a reversed shot', () => {
    // A 120-frame clip played backwards opens on its last frame at offset 0.
    expect(offsetFramesAtPlayhead({ timeSec: 119.5 / 24, durationSec: 5, reversed: true })).toBe(0);
    expect(offsetFramesAtPlayhead({ timeSec: 100.5 / 24, durationSec: 5, reversed: true })).toBe(19);
    expect(offsetFramesAtPlayhead({ timeSec: 1, reversed: true })).toBeNull();
  });

  it('stays inside the allowed offset range and refuses an unreadable time', () => {
    expect(offsetFramesAtPlayhead({ timeSec: 600 })).toBe(1440);
    expect(offsetFramesAtPlayhead({ timeSec: Number.NaN })).toBeNull();
  });
});
