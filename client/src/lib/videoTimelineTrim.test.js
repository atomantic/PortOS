import { describe, expect, it } from 'vitest';
import { trimEdges, trimPatch, trimValues } from './videoTimelineTrim';
import { clampTrim, fitFadePatch } from './videoTimelineModel';

const clip = { type: 'clip', clipId: 'c', inSec: 2, outSec: 6, fadeInSec: 0, fadeOutSec: 0 };
const source = { sourceDur: 10, sourceFps: 24 };
const sound = { assetKind: 'music', startSec: 4, offsetSec: 1, durationSec: 5, fadeInSec: 0, fadeOutSec: 0 };

describe('trimValues of a clip', () => {
  it('moves In with the start edge and Out with the end edge', () => {
    expect(trimValues('segment', clip, 'start', 1, source)).toEqual({ inSec: 3 });
    expect(trimValues('segment', clip, 'end', -1, source)).toEqual({ outSec: 5 });
  });

  it('trims the end that is held on a reversed clip, whose start edge shows Out', () => {
    const reversed = { ...clip, reverse: true };
    expect(trimValues('segment', reversed, 'start', 1, source)).toEqual({ outSec: 5 });
    expect(trimValues('segment', reversed, 'end', -1, source)).toEqual({ inSec: 3 });
  });

  it('moves the source by the speed of a retimed clip', () => {
    // speedFps 24 plays twice as fast, so one second of timeline is two of source.
    expect(trimValues('segment', { ...clip, speedFps: 24 }, 'end', 1, source)).toEqual({ outSec: 8 });
  });

  it('stops at the ends of the source and one frame short of the other edge', () => {
    expect(trimValues('segment', clip, 'end', 100, source)).toEqual({ outSec: 10 });
    expect(trimValues('segment', clip, 'start', -100, source)).toEqual({ inSec: 0 });
    expect(trimValues('segment', clip, 'start', 100, source).inSec).toBeCloseTo(6 - 1 / 24);
    expect(trimValues('segment', clip, 'end', -100, source).outSec).toBeCloseTo(2 + 1 / 24);
    expect(trimValues('segment', clip, 'end', 100, {})).toEqual({ outSec: 106 });
  });

  it('gives the entry the same fields as the typed In and Out, held tail and fades included', () => {
    const held = { ...clip, holdSec: 1, fadeInSec: 2, fadeOutSec: 2 };
    const values = trimValues('segment', held, 'start', 2, source);
    expect(trimPatch('segment', held, values, source)).toEqual(clampTrim(held, { inSec: 4 }, 10, 24));
  });
});

describe('trimValues of a still, an overlay and a sound', () => {
  it('gives a still an end edge only, which changes how long it holds', () => {
    const still = { type: 'still', durationSec: 3, fadeInSec: 2, fadeOutSec: 0 };
    expect(trimEdges('segment', still)).toEqual(['end']);
    const values = trimValues('segment', still, 'end', -2);
    expect(values).toEqual({ durationSec: 1 });
    expect(trimPatch('segment', still, values)).toEqual(fitFadePatch(still, values, 1));
  });

  it('keeps the end of an overlay in place when its start moves', () => {
    const overlay = { startSec: 4, durationSec: 5 };
    expect(trimValues('overlay', overlay, 'start', 1)).toEqual({ startSec: 5, durationSec: 4 });
    expect(trimValues('overlay', overlay, 'start', -100)).toEqual({ startSec: 0, durationSec: 9 });
    expect(trimValues('overlay', overlay, 'end', -100)).toEqual({ durationSec: 0.05 });
  });

  it('moves the source offset of a sound with its start, and never before the head of the file', () => {
    expect(trimValues('audio', sound, 'start', 2)).toEqual({ startSec: 6, offsetSec: 3, durationSec: 3 });
    // One second of head is left, so the start stops one second earlier.
    expect(trimValues('audio', sound, 'start', -3)).toEqual({ startSec: 3, offsetSec: 0, durationSec: 6 });
  });

  it('stops the end of a sound at the end of its file, when its length is known', () => {
    expect(trimValues('audio', sound, 'end', 100, { sourceDur: 8 })).toEqual({ durationSec: 7 });
    expect(trimValues('audio', sound, 'end', 100)).toEqual({ durationSec: 105 });
  });
});
