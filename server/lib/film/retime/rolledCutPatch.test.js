import { describe, expect, it } from 'vitest';
import { rolledEndPatch, rolledStartPatch } from './rolledCutPatch.js';

const video = { video: true };
const text = (startSec, endSec) => ({ textEffect: { text: 'Hi', startSec, ...(endSec ? { endSec } : {}) } });

describe('the finishing of two shots when their cut moves (#28326)', () => {
  it('moves the clip start of the later shot by the take time the cut moved, never before the first frame', () => {
    expect(rolledStartPatch({ clipStartSec: 2 }, -1, video)).toEqual({ clipStartSec: 1 });
    expect(rolledStartPatch({ clipStartSec: 2 }, 1, video)).toEqual({ clipStartSec: 3 });
    // `speedFps` is added to the 24 fps timeline, so 24 plays the take at 2x.
    expect(rolledStartPatch({ clipStartSec: 2, speedFps: 24 }, 1, video)).toEqual({ clipStartSec: 4 });
    expect(rolledStartPatch({}, -1, video)).toEqual({ clipStartSec: 0 });
    expect(rolledStartPatch({ clipStartSec: 2 }, 1, { video: false })).toEqual({});
  });

  it('leaves the later reversed clip alone and moves the earlier one, whose window counts from the moved end', () => {
    const entry = { reverse: true, clipStartSec: 2 };
    expect(rolledStartPatch(entry, 1, video)).toEqual({});
    expect(rolledEndPatch(entry, 1, video)).toEqual({ clipStartSec: 1 });
    expect(rolledEndPatch({ clipStartSec: 2 }, 1, video)).toEqual({});
  });

  it('drops a glitch that ends before the new start, and the repeats that do', () => {
    const glitches = [
      { atSec: 0.2, style: 'glitch', lengthSec: 0.5 },
      { atSec: 2, style: 'glitch' },
      { atSec: 0, style: 'glitch', lengthSec: 0.25, count: 4, everySec: 1 },
      { atSec: 0, style: 'signal-tune', wholeShot: true },
    ];
    expect(rolledStartPatch({ glitches }, 1.5).glitches).toEqual([
      { atSec: 0.5, style: 'glitch' },
      { atSec: 0.5, style: 'glitch', lengthSec: 0.25, count: 2, everySec: 1 },
      glitches[3],
    ]);
  });

  it('keeps text in film time, and hides text that ended before the new start', () => {
    expect(rolledStartPatch(text(1.5, 3), 1)).toEqual(text(0.5, 2));
    expect(rolledStartPatch(text(1.5), -1)).toEqual(text(2.5));
    expect(rolledStartPatch(text(0.5, 0.8), 1).textEffect).toMatchObject({ startSec: 0, hidden: true });
    // Text without a start time appears at the start of the shot.
    const untimed = { textEffect: { text: 'Hi' } };
    expect(rolledStartPatch(untimed, 1)).toEqual(untimed);
  });
});
