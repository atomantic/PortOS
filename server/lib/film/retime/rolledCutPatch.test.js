import { describe, expect, it } from 'vitest';
import { rolledEndPatch, rolledStartPatch } from './rolledCutPatch.js';
import { applyShotPatch } from '../shotFinishing.js';

const video = { video: true };
const text = (startSec, endSec) => ({ textEffect: { text: 'Hi', ...(startSec ? { startSec } : {}), ...(endSec == null ? {} : { endSec }) } });
const patch = (entry, delta, side) => rolledStartPatch(entry, delta, side).patch;
// The entry after the cut moved by each of `deltas` in turn, as saved between moves.
const after = (entry, deltas) => deltas.reduce((next, delta) => applyShotPatch({ a: next }, 'a', patch(next, delta)).a, entry);

describe('the finishing of two shots when their cut moves (#28326)', () => {
  it('moves the clip start of the later shot by the take time the cut moved, never before the first frame', () => {
    expect(patch({ clipStartSec: 2 }, -1, video)).toEqual({ clipStartSec: 1 });
    expect(patch({ clipStartSec: 2 }, 1, video)).toEqual({ clipStartSec: 3 });
    // `speedFps` is added to the 24 fps timeline, so 24 plays the take at 2x.
    expect(patch({ clipStartSec: 2, speedFps: 24 }, 1, video)).toEqual({ clipStartSec: 4 });
    expect(rolledStartPatch({}, -1, video)).toEqual({ patch: { clipStartSec: 0 }, lost: ['clip'] });
    expect(patch({ clipStartSec: 2 }, 1, { video: false })).toEqual({});
  });

  it('leaves a held clip a frame to hold', () => {
    const held = { holdLastFrame: true };
    const { patch: moved, lost } = rolledStartPatch(held, 3, { video: true, takeSec: 3 });
    expect(3 - moved.clipStartSec).toBeGreaterThanOrEqual(0.05);
    expect(lost).toEqual(['clip']);
    // Without a hold the cut asks for more footage, as it did before.
    expect(patch({}, 3, { video: true, takeSec: 3 })).toEqual({ clipStartSec: 3 });
  });

  it('leaves the later reversed clip alone and moves the earlier one, whose window counts from the moved end', () => {
    const entry = { reverse: true, clipStartSec: 2 };
    expect(patch(entry, 1, video)).toEqual({});
    expect(rolledEndPatch(entry, 1, video).patch).toEqual({ clipStartSec: 1 });
    expect(rolledEndPatch({ clipStartSec: 2 }, 1, video).patch).toEqual({});
  });

  it('drops a glitch that ends before the new start, and shortens one it cuts into', () => {
    const glitches = [
      { atSec: 0.2, style: 'glitch', lengthSec: 0.5 },
      { atSec: 1.2, style: 'glitch', lengthSec: 0.5 },
      { atSec: 2, style: 'glitch' },
      { atSec: 0, style: 'signal-tune', wholeShot: true },
    ];
    expect(rolledStartPatch({ glitches }, 1.5)).toEqual({
      patch: { glitches: [{ atSec: 0, style: 'glitch', lengthSec: 0.2 }, { atSec: 0.5, style: 'glitch' }, glitches[3]] },
      lost: ['glitch'],
    });
  });

  it('keeps the repeats left on their own times, also when the new start cuts into one', () => {
    const glitches = [{ atSec: 0, style: 'glitch', lengthSec: 0.5, count: 6, everySec: 1 }];
    // The repeat at 0 s is cut into at 0.25 s and goes; the others stay at 1 s, 2 s and so on.
    expect(patch({ glitches }, 0.25).glitches).toEqual([{ atSec: 0.75, style: 'glitch', lengthSec: 0.5, count: 5, everySec: 1 }]);
    expect(patch({ glitches }, 5.25).glitches).toEqual([{ atSec: 0, style: 'glitch', lengthSec: 0.25, count: 1, everySec: 1 }]);
    expect(patch({ glitches }, 5.5).glitches).toEqual([]);
  });

  it('keeps text in film time, and hides text that ended before the new start', () => {
    expect(patch(text(1.5, 3), 1)).toEqual(text(0.5, 2));
    expect(patch(text(1.5), -1)).toEqual(text(2.5));
    expect(rolledStartPatch(text(0.5, 0.8), 1)).toMatchObject({ patch: { textEffect: { startSec: 0, hidden: true } }, lost: ['text'] });
    // Text with only an end appears at the start of the shot and ends when it did.
    expect(patch(text(0, 2), -1)).toEqual(text(0, 3));
    expect(patch(text(0, 2), 3).textEffect).toMatchObject({ hidden: true });
    const untimed = { textEffect: { text: 'Hi' } };
    expect(patch(untimed, 1)).toEqual(untimed);
  });

  it.each([
    ['a caption that stays', text(0.5, 2), [1, 0.5]],
    ['a caption that ends', text(0.5, 2), [1, 1.5]],
    ['a caption nudged a frame at a time', text(0.5, 2), Array(48).fill(0.042)],
    ['a glitch nudged past', { glitches: [{ atSec: 0.5, style: 'glitch', lengthSec: 0.5 }] }, Array(48).fill(0.042)],
  ])('ends the same after several moves as after one: %s', (_name, entry, deltas) => {
    const one = after(entry, [deltas.reduce((sum, delta) => sum + delta, 0)]);
    const several = after(entry, deltas);
    expect(several).toEqual(one);
  });
});
