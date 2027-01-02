import { describe, expect, it } from 'vitest';
import { changeFrameAspect, DEFAULT_FRAME, FRAME_ASPECTS, filmSourceAspect, framingAt, frameSize, generationFrame, isDefaultFrame, isMovingCrop, joinFraming, normalizeFrame, rolledFramings, shotCrop, splitFraming } from './filmFrame.js';
import { writersRoomFinishingSchema } from '../writersRoomValidation.js';

describe('film frame', () => {
  it('reads an absent or invalid frame as 16:9 at 1080', () => {
    expect(normalizeFrame(undefined)).toEqual(DEFAULT_FRAME);
    expect(normalizeFrame({ aspect: 'bogus', height: 5 })).toEqual(DEFAULT_FRAME);
    expect(isDefaultFrame(null)).toBe(true);
    expect(isDefaultFrame({ aspect: '4:3', height: 1080 })).toBe(false);
  });

  it('computes even pixel sizes for every aspect', () => {
    expect(frameSize(undefined)).toEqual({ width: 1920, height: 1080 });
    for (const aspect of FRAME_ASPECTS) expect(frameSize({ aspect, height: 720 }).width % 2).toBe(0);
    expect(frameSize({ aspect: '1:1', height: 2160 })).toEqual({ width: 2160, height: 2160 });
  });

  it('recognizes native and block-rounded canvases without guessing the format of unmeasured files', () => {
    for (const aspect of FRAME_ASPECTS) {
      const { width, height } = frameSize({ aspect, height: 720 });
      expect(filmSourceAspect(width, height)).toBe(aspect);
    }
    expect(filmSourceAspect(1104, 816)).toBe('4:3');
    expect(filmSourceAspect(1456, 1088)).toBe('4:3');
    expect(filmSourceAspect(1920, 1080)).toBe('16:9');
    expect(filmSourceAspect(900, 600)).toBe('other');
    expect(filmSourceAspect(undefined, 720)).toBeNull();
    expect(filmSourceAspect(1920, 0)).toBeNull();
  });

  it('validates on the finishing schema and stays optional', () => {
    const base = { baseRevision: null, shots: {} };
    expect(writersRoomFinishingSchema.parse(base).frame).toBeUndefined();
    expect(writersRoomFinishingSchema.parse({ ...base, frame: { aspect: '4:3', height: 720 } }).frame).toEqual({ aspect: '4:3', height: 720 });
    expect(() => writersRoomFinishingSchema.parse({ ...base, frame: { aspect: '5:4', height: 720 } })).toThrow();
    expect(() => writersRoomFinishingSchema.parse({ ...base, frame: { aspect: '4:3', height: 500 } })).toThrow();
  });

  it('keeps the acquisition frame wide across output changes without resizing old vertical drafts', () => {
    const wide = { ...DEFAULT_FRAME, sourceAspect: '16:9', fit: 'crop' };
    expect(isDefaultFrame({ ...DEFAULT_FRAME, sourceAspect: '16:9' })).toBe(false);
    expect(isDefaultFrame({ ...DEFAULT_FRAME, fit: 'crop' })).toBe(false);
    const portrait = changeFrameAspect(wide, '9:16');
    const tv = changeFrameAspect(portrait, '4:3');
    expect(frameSize(portrait)).toEqual({ width: 1080, height: 1920 });
    expect(frameSize(tv)).toEqual({ width: 1440, height: 1080 });
    expect(generationFrame(portrait)).toEqual(DEFAULT_FRAME);
    expect(generationFrame(tv)).toEqual(DEFAULT_FRAME);
    expect(frameSize({ aspect: '9:16', height: 1080 })).toEqual({ width: 608, height: 1080 });
    expect(generationFrame({ aspect: '4:3', height: 1080 })).toEqual({ aspect: '4:3', height: 1080 });
  });

  it('validates project crop and shot overrides before selecting the visible window', () => {
    const input = {
      baseRevision: null, frame: { aspect: '9:16', height: 1920, sourceAspect: '16:9', fit: 'crop' },
      shots: { sign: { framing: { fit: 'fit' } }, face: { framing: { fit: 'crop', x: 0, y: 100 } } },
    };
    const { frame, shots } = writersRoomFinishingSchema.parse(input);
    expect(shotCrop(frame)).toEqual({ x: 50, y: 50 });
    expect(shotCrop(frame, shots.sign)).toBeNull();
    expect(shotCrop(DEFAULT_FRAME, shots.face)).toEqual({ x: 0, y: 100 });
    expect(shotCrop(DEFAULT_FRAME)).toBeNull();
    for (const framing of [{ fit: 'crop', x: -1, y: 50 }, { fit: 'crop', x: 50 }, { fit: 'fit', x: 0 }]) {
      expect(() => writersRoomFinishingSchema.parse({ ...input, shots: { face: { framing } } })).toThrow();
    }
    expect(() => writersRoomFinishingSchema.parse({ ...input, frame: { ...frame, aspect: '16:9' } })).toThrow();
  });
});

describe('a moving crop', () => {
  const push = { fit: 'crop', x: 50, y: 50, to: { x: 20, y: 70, zoom: 1.5 } };
  const saved = (framing) => writersRoomFinishingSchema.parse({ baseRevision: null, shots: { face: { framing } } }).shots.face.framing;
  const at = (framing, share) => Object.values(framingAt(framing, share));
  const expectSame = (a, b) => a.forEach((value, i) => expect(value).toBeCloseTo(b[i], 4));

  it('saves a zoom and a move, and refuses values that no control can give', () => {
    expect(saved(push)).toEqual(push);
    expect(saved({ fit: 'crop', x: 0, y: 0, zoom: 3 })).toEqual({ fit: 'crop', x: 0, y: 0, zoom: 3 });
    for (const bad of [{ zoom: 0.9 }, { zoom: 3.1 }, { to: { x: 1, y: 1 } }, { to: { x: 101, y: 1, zoom: 1 } }, { part: { from: 0.5, to: 0.5 } }, { part: { from: 0, to: 1.1 } }]) {
      expect(() => saved({ ...push, ...bad })).toThrow();
    }
    expect(() => saved({ fit: 'fit', zoom: 2 })).toThrow();
  });

  it('rests at both ends, moves softly between them and holds them outside the shot', () => {
    expect(at(push, 0)).toEqual([50, 50, 1]);
    expect(at(push, 1)).toEqual([20, 70, 1.5]);
    expect(at(push, 0.5)).toEqual([35, 60, 1.25]);
    // Smoothstep: a quarter of the time is 5/32 of the way.
    expectSame(at(push, 0.25), [50 - 30 * 5 / 32, 50 + 20 * 5 / 32, 1 + 0.5 * 5 / 32]);
    for (const [outside, edge] of [[-0.2, 0], [NaN, 0], [1.3, 1]]) expect(at(push, outside)).toEqual(at(push, edge));
    expect(at({ x: 10, y: 20, zoom: 2 }, 0.7)).toEqual([10, 20, 2]);
  });

  it('keeps a stationary crop as it was saved before a zoom existed', () => {
    for (const framing of [{ x: 0, y: 100 }, { x: 0, y: 100, zoom: 1 }, { x: 0, y: 100, zoom: 1, part: { from: 0, to: 0.5 } }]) {
      expect(shotCrop(null, { framing: { fit: 'crop', ...framing } })).toEqual({ x: 0, y: 100 });
    }
    expect(isMovingCrop({ x: 50, y: 50, to: { x: 50, y: 50, zoom: 1 } })).toBe(false);
    expect(isMovingCrop({ x: 50, y: 50, zoom: 2, to: { x: 50, y: 50, zoom: 1 } })).toBe(true);
  });

  it('splits into two shots that play the same move, also when a half is split again', () => {
    const [first, rest] = splitFraming(push, 0.3);
    const [second, third] = splitFraming(rest, 0.5);
    for (const half of [first, second, third]) expect(saved(half)).toEqual(half);
    for (const share of [0, 0.25, 0.6, 1]) {
      expectSame(at(first, share), at(push, 0.3 * share));
      expectSame(at(second, share), at(push, 0.3 + 0.35 * share));
      expectSame(at(third, share), at(push, 0.65 + 0.35 * share));
    }
    expectSame(at(first, 1), at(second, 0));
    const fixed = { fit: 'crop', x: 10, y: 10, zoom: 2 };
    expect(splitFraming(fixed, 0.5)).toEqual([fixed, fixed]);
  });

  it('keeps the halves of a split move one move when the cut between them moves, and leaves all others', () => {
    const halves = (share) => { const [a, b] = splitFraming(push, share); return { a: { framing: a, mirror: true }, b: { framing: b } }; };
    const cut = (firstSec, secondSec) => [{ shotId: 'b', lengthSec: secondSec, previous: { shotId: 'a', lengthSec: firstSec } }];
    const rolled = rolledFramings(halves(0.5), cut(2, 6));
    for (const share of [0, 0.4, 1]) {
      expectSame(at(rolled.a.framing, share), at(push, 0.25 * share));
      expectSame(at(rolled.b.framing, share), at(push, 0.25 + 0.75 * share));
    }
    expect(rolled.a.mirror).toBe(true);
    // Of three parts, the cut moves between its own two.
    const [first, rest] = splitFraming(push, 0.5);
    const [second, third] = splitFraming(rest, 0.5);
    const three = rolledFramings({ a: { framing: first }, b: { framing: second }, c: { framing: third } }, cut(3, 3));
    expectSame(at(three.a.framing, 1), at(push, 0.375));
    expectSame(at(three.b.framing, 1), at(push, 0.75));
    expect(three.c.framing).toBe(third);

    const on = { fit: 'crop', ...push.to, to: { x: 0, y: 80, zoom: 2 } };
    const { a, b } = halves(0.5);
    for (const shots of [
      { a: { framing: push }, b: { framing: on } }, { a, b: { framing: { ...b.framing, x: 0 } } }, { a, b: { framing: { ...on, ...b.framing, part: undefined } } },
      { a, b: { framing: { ...b.framing, part: { from: 0.7, to: 1 } } } }, { a }, { b }, {},
    ]) expect(rolledFramings(shots, cut(2, 6))).toBe(shots);
  });

  it('joins what a split made, and two moves that go on in one direction, and no others', () => {
    const [first, rest] = splitFraming(push, 0.3);
    const [second, third] = splitFraming(rest, 0.5);
    const joined = shotCrop(null, { framing: joinFraming(joinFraming(first, second), third) });
    expect(joined).toEqual(shotCrop(null, { framing: push }));
    const on = { fit: 'crop', ...push.to, to: { x: 0, y: 80, zoom: 2 } };
    expect(joinFraming(push, on)).toEqual({ ...push, to: on.to });
    expect(joinFraming(push, { ...on, to: { x: 50, y: 80, zoom: 2 } })).toBeNull();
    expect(joinFraming(push, { ...on, x: 21 })).toBeNull();
    expect(joinFraming(push, { fit: 'crop', ...push.to })).toBeNull();
    expect(joinFraming(undefined, push)).toBeNull();
  });
});
