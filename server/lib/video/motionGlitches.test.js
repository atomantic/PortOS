import { describe, expect, it } from 'vitest';
import { createFrameComparer, findMotionGlitches, groupRecurringGlitches, MOTION_FRAME } from './motionGlitches.js';

const FPS = 24;
const { width, height } = MOTION_FRAME;
// A smooth pattern that pans with `shift`, in one of several unrelated looks.
const picture = (shift, { look = 1, gain = 1, lift = 0 } = {}) => Uint8Array.from({ length: width * height }, (_, i) => {
  const x = (i % width) + shift;
  const y = Math.floor(i / width);
  return Math.max(0, Math.min(255, (128 + 60 * Math.sin(x / (5 + look)) + 50 * Math.sin((x * look) / 17 + y / (3 * look))) * gain + lift));
});
const find = (frames, options = {}) => {
  const comparer = createFrameComparer();
  frames.forEach((frame) => comparer.push(frame));
  const times = frames.map((_, n) => n / FPS);
  return groupRecurringGlitches(findMotionGlitches(comparer.samples, times, options), 1 / FPS, options.cutsSec);
};
const pan = (count, draw = (n) => picture(n)) => Array.from({ length: count }, (_, n) => draw(n));

describe('findMotionGlitches', () => {
  it('finds a repeat whose jump comes before it as well as after', () => {
    expect(find(pan(48, (n) => picture(n === 20 ? 19 : n)))).toMatchObject([{ kind: 'repeat', startSec: 0.833, endSec: 0.875 }]);
    expect(find(pan(48, (n) => picture(n === 20 ? 21 : n)))).toMatchObject([{ kind: 'repeat', startSec: 0.875, frames: [{ role: 'before' }, { role: 'before' }, { role: 'during' }, { role: 'after' }] }]);
  });

  it('leaves movement on twos, a longer hold and a slowed frame without a jump alone', () => {
    expect(find(pan(48, (n) => picture(Math.floor(n / 2) * 2)))).toEqual([]);
    expect(find(pan(60, (n) => picture(n < 20 ? n : n < 30 ? 19 : n - 10)))).toEqual([]);
    expect(find(pan(48, (n) => picture(n < 20 ? n : n - 1)))).toEqual([]);
  });

  it('does not read the last frame repeated into an edit cut as a jump', () => {
    const frames = pan(48, (n) => (n < 24 ? picture(Math.min(n, 22)) : picture(n, { look: 1, lift: 12 })));
    expect(find(frames, { cutsSec: [1] })).toEqual([]);
  });

  it('separates a flash from a stray picture, and flags either in a still shot', () => {
    const still = (n) => (n === 20 ? picture(0, { gain: 0.5, lift: 120 }) : n === 40 ? picture(0, { look: 3 }) : picture(0));
    expect(find(pan(60, still))).toMatchObject([{ kind: 'flash', startSec: 0.833 }, { kind: 'insert', startSec: 1.667 }]);
  });

  it('ignores a cut, a three-frame shot and a fade to black', () => {
    expect(find(pan(48, (n) => picture(n, { look: n < 24 ? 1 : 3 })))).toEqual([]);
    expect(find(pan(48, (n) => picture(n, { look: n >= 20 && n < 23 ? 3 : 1 })))).toEqual([]);
    expect(find(pan(48, (n) => picture(0, { gain: Math.max(0, 1 - n / 30) })))).toEqual([]);
  });

  it('folds a steady recurrence into one finding with its count and first times', () => {
    const [only, ...others] = find(pan(96, (n) => picture(n % 12 === 6 ? n - 1 : n)));
    expect(others).toEqual([]);
    expect(only).toMatchObject({ kind: 'repeat', startSec: 0.25, recurs: { everySec: 0.5 } });
    expect(only.recurs.count).toBeGreaterThanOrEqual(7);
    expect(only.recurs.times.slice(0, 2)).toEqual([0.25, 0.75]);
    // The same rhythm on both sides of an edit cut is two findings, one per shot.
    const split = find(pan(96, (n) => picture(n % 12 === 6 ? n - 1 : n)), { cutsSec: [2] });
    expect(split.map((entry) => entry.recurs?.count)).toEqual([4, 4]);
    // Bright and dark flashes alternating in step are two rhythms, not one.
    const flashes = find(pan(120, (n) => picture(0, n % 24 === 6 ? { gain: 0.5, lift: 120 } : n % 24 === 18 ? { gain: 0.5 } : {})));
    expect(flashes.map((entry) => [entry.kind, entry.brighter, entry.recurs?.count])).toEqual([['flash', true, 5], ['flash', false, 5]]);
    // A strobe is one finding too, however long it runs.
    const [strobe, ...rest] = find(pan(120, (n) => picture(0, { look: n % 2 ? 3 : 1 })));
    expect(rest).toEqual([]);
    expect(strobe.recurs.count).toBeGreaterThan(50);
    expect(strobe.recurs.times).toHaveLength(20);
  });
});
