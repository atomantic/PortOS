import { describe, expect, it } from 'vitest';
import { DEFAULT_FRAME, FRAME_ASPECTS, filmSourceAspect, frameSize, isDefaultFrame, normalizeFrame } from './filmFrame.js';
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
});
