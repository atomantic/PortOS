import { describe, expect, it } from 'vitest';
import { DEFAULT_FRAME, FRAME_ASPECTS, frameSize, isDefaultFrame, normalizeFrame } from './filmFrame.js';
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

  it('validates on the finishing schema and stays optional', () => {
    const base = { baseRevision: null, shots: {} };
    expect(writersRoomFinishingSchema.parse(base).frame).toBeUndefined();
    expect(writersRoomFinishingSchema.parse({ ...base, frame: { aspect: '4:3', height: 720 } }).frame).toEqual({ aspect: '4:3', height: 720 });
    expect(() => writersRoomFinishingSchema.parse({ ...base, frame: { aspect: '5:4', height: 720 } })).toThrow();
    expect(() => writersRoomFinishingSchema.parse({ ...base, frame: { aspect: '4:3', height: 500 } })).toThrow();
  });
});
