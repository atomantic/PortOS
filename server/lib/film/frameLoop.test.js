import { describe, expect, it } from 'vitest';
import { frameLoopLength, loopCycle } from './frameLoop.js';

describe('frame loop', () => {
  it('returns through the middle stills without showing an end twice in a row', () => {
    expect(loopCycle(['a', 'b', 'c'], false)).toEqual(['a', 'b', 'c']);
    expect(loopCycle(['a', 'b', 'c', 'd'], true)).toEqual(['a', 'b', 'c', 'd', 'c', 'b']);
    expect(loopCycle(['a', 'b'], true)).toEqual(['a', 'b']);
  });

  it('covers the shot, or one full pass when that is longer', () => {
    const frames = ['a', 'b', 'c'];
    expect(frameLoopLength({ frames, holdSec: 0.25, pingPong: true, coverSec: 1.21 })).toEqual({ hold: 6, cycle: 24, total: 30, seconds: 1.25 });
    expect(frameLoopLength({ frames, holdSec: 1, coverSec: 1 })).toMatchObject({ total: 72, seconds: 3 });
    expect(frameLoopLength({ frames, holdSec: 0.01 }).hold).toBe(1);
  });
});
