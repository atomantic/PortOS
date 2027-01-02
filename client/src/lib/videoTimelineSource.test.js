import { describe, expect, it } from 'vitest';
import { matchFrame, pictureAt, resolveSourceRange, snapToSourceFrame, sourceLengthSec } from './videoTimelineSource.js';

const take = (over = {}) => ({ id: 'take', filename: 'take.mp4', fps: 24, numFrames: 288, ...over });
const range = (over) => resolveSourceRange({ clip: take(), ...over });

describe('sourceLengthSec', () => {
  it('uses the record, the file when the record has no length, and the shorter file when the record promises more', () => {
    expect(sourceLengthSec(take())).toBe(12);
    // A container is often a few milliseconds shorter or longer than its frames.
    expect(sourceLengthSec(take(), 11.99)).toBe(12);
    expect(sourceLengthSec(take(), 12.5)).toBe(12);
    expect(sourceLengthSec(take(), 5)).toBe(5);
    expect(sourceLengthSec({ id: 'upload' }, 8)).toBe(8);
    for (const unknown of [undefined, null, NaN, Infinity, 0]) expect(sourceLengthSec({ id: 'upload' }, unknown)).toBeNull();
  });
});

describe('resolveSourceRange', () => {
  it('is half-open, and the whole take without marks', () => {
    expect(range({ inSec: 2, outSec: 5 })).toEqual({ inSec: 2, outSec: 5, durationSec: 3 });
    expect(range({})).toEqual({ inSec: 0, outSec: 12, durationSec: 12 });
    expect(range({ inSec: 9 })).toMatchObject({ inSec: 9, outSec: 12 });
  });

  it('snaps to source frames, also at a fractional rate', () => {
    const fps = 30000 / 1001;
    const snapped = resolveSourceRange({ clip: take({ fps, numFrames: 300 }), inSec: 2, outSec: 5 });
    expect(snapped.inSec * fps).toBeCloseTo(60, 9);
    expect(snapped.outSec * fps).toBeCloseTo(150, 9);
    expect(snapToSourceFrame(take({ fps }), snapped.inSec)).toBeCloseTo(snapped.inSec, 12);
    // Without a frame rate there is no boundary to claim.
    expect(resolveSourceRange({ clip: { id: 'upload', durationSec: 8 }, inSec: 1.234, outSec: 5.678 })).toMatchObject({ inSec: 1.234, outSec: 5.678 });
  });

  it('refuses an unknown length, a mark past the end and a range under one frame', () => {
    expect(resolveSourceRange({ clip: { id: 'upload' }, inSec: 0, outSec: 4 }).reason).toMatch(/length of this take is not known/);
    expect(range({ inSec: 2, outSec: 12.5 }).reason).toBe('Out is past the end of the take, 12.00s.');
    expect(range({ inSec: -1, outSec: 5 }).reason).toMatch(/In must be 0/);
    expect(range({ inSec: 5, outSec: 5 }).reason).toMatch(/one frame after In/);
    expect(range({ inSec: 5, outSec: 2 }).reason).toMatch(/one frame after In/);
    expect(range({ inSec: 13 }).reason).toMatch(/one frame after In/);
    expect(range({ inSec: 5, outSec: 5 + 1 / 24 }).durationSec).toBeCloseTo(1 / 24, 9);
  });

  it('ends on the last whole frame of a file whose length falls inside one', () => {
    expect(resolveSourceRange({ clip: { id: 'upload', fps: 24, durationSec: 5.03 } }).outSec).toBeCloseTo(120 / 24, 9);
  });
});

describe('matchFrame', () => {
  const clip = { type: 'clip', clipId: 'take', inSec: 2, outSec: 6 };
  const frame = (segment, within) => {
    const match = matchFrame(segment, within, take());
    expect(match.clip.id).toBe('take');
    return match.sourceSec * 24;
  };

  it('finds the frame the export shows for a forward, slowed, reversed and held clip', () => {
    expect(frame(clip, 1.01)).toBeCloseTo(72, 9);
    // Half speed: 2 s into the clip is 1 s of the take.
    expect(frame({ ...clip, speedFps: -12 }, 2)).toBeCloseTo(72, 9);
    // Reversed, the first picture is the last frame before Out.
    expect(frame({ ...clip, reverse: true }, 0)).toBeCloseTo(143, 9);
    expect(frame({ ...clip, reverse: true }, 1)).toBeCloseTo(119, 9);
    // A held tail rests on the last frame it played, never on the frame at Out.
    expect(frame({ ...clip, holdSec: 2 }, 5)).toBeCloseTo(143, 9);
    expect(frame({ ...clip, holdSec: 2, reverse: true }, 5)).toBeCloseTo(48, 9);
  });

  it('gives the time itself for a take without a frame rate', () => {
    expect(matchFrame(clip, 1.234, { id: 'take', filename: 'take.mp4' }).sourceSec).toBeCloseTo(3.234, 9);
  });

  it('refuses an empty cut, a still and a missing source', () => {
    expect(matchFrame(null, 0).reason).toMatch(/Add a clip/);
    expect(matchFrame({ type: 'still', durationSec: 2 }, 0).reason).toMatch(/still picture/);
    expect(matchFrame(clip, 0, undefined).reason).toMatch(/source of this clip is missing/);
  });
});

it('reads the picture at a time of the cut, and none outside it', () => {
  const lane = [{ type: 'still', durationSec: 1 }, { type: 'clip', clipId: 'take', inSec: 2, outSec: 4 }];
  expect(pictureAt(lane, 0.5, take)).toEqual({ segment: lane[0], progress: 0.5, sourceSec: null });
  expect(pictureAt(lane, 1.5, () => take()).sourceSec).toBe(2.5);
  expect(pictureAt(lane, -0.1, take)).toBeNull();
  expect(pictureAt(lane, 3, take)).toBeNull();
});
