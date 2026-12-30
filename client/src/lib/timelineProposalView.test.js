import { describe, expect, it } from 'vitest';
import { auditionRange, compareFrame, compareSides } from './timelineProposalView.js';
import { findSegmentAt, resolvePlaybackLanes } from './videoTimelineModel.js';

const SOURCES = { one: 10, two: 3, three: 6 };
const resolveLanes = (lanes) => resolvePlaybackLanes(lanes, { sourceDurationFor: (id) => SOURCES[id] ?? null, bedDurationFor: () => null });
const clip = (clipId, outSec, over = {}) => ({ type: 'clip', clipId, inSec: 0, outSec, fadeInSec: 0, fadeOutSec: 0, volume: 1, ...over });
const bed = { _key: 'bed', assetKind: 'music', assetFile: 'bed.mp3', startSec: 0, offsetSec: 0, durationSec: 20, volume: 1, fadeInSec: 0, fadeOutSec: 0 };
const lanes = (segments, tracks = []) => ({ segments, overlays: [], audio: { clipVolume: 1, tracks } });
const state = { clipVolume: 1, isSegmentMissing: () => false, isPlaybackFailed: () => false };

describe('compareSides', () => {
  it('puts both cuts on the clock of the longer one, each resolved against the real sources', () => {
    // Clip two asks for 5 s of a 3 s source, so the original plays 4 + 3 + 6 s.
    const base = lanes([clip('one', 4), clip('two', 5), clip('three', 6)]);
    const sides = compareSides(base, lanes([clip('three', 6), clip('one', 2)]), resolveLanes);
    expect(sides).toMatchObject({ totalSec: 13, original: { totalSec: 13, clipCount: 3 }, proposed: { totalSec: 8, clipCount: 2 } });
    expect(sides.original.segments).toHaveLength(3);
    expect(sides.proposed.segments.at(-1)).toEqual({ type: 'still', durationSec: 5, pastEnd: true });
    // One program time, two pictures.
    expect(findSegmentAt(sides.original.segments, 5)).toMatchObject({ index: 1, within: 1 });
    expect(findSegmentAt(sides.proposed.segments, 5)).toMatchObject({ index: 0, within: 5 });
  });
});

describe('auditionRange', () => {
  it('plays a second on each side of the edit and stays inside the cut', () => {
    const side = { totalSec: 8 };
    expect(auditionRange(side, 4)).toEqual({ fromSec: 3, untilSec: 5 });
    expect(auditionRange(side, 0.25)).toEqual({ fromSec: 0, untilSec: 1.25 });
    expect(auditionRange(side, 8)).toEqual({ fromSec: 7, untilSec: 8 });
    // The edge can be past the end of the shorter cut.
    expect(auditionRange(side, 12)).toEqual({ fromSec: 7, untilSec: 8 });
  });
});

describe('compareFrame', () => {
  const frame = (segments, sec, over = {}, tracks = []) => {
    const base = lanes(segments, tracks);
    const { original } = compareSides(base, { ...base, segments: [clip('one', 9)] }, resolveLanes);
    return compareFrame(original, sec, { ...state, ...over });
  };

  it('names the frames that have no picture', () => {
    expect(frame([clip('one', 4)], 1)).toMatchObject({ note: null, silent: false });
    expect(frame([clip('one', 4)], 6)).toMatchObject({ note: 'After the end of this cut', silent: true });
    expect(frame([clip('one', 4)], 1, { isSegmentMissing: () => true, isPlaybackFailed: () => true })).toMatchObject({ note: 'Source missing', silent: true });
    expect(frame([clip('one', 4)], 1, { isPlaybackFailed: () => true })).toMatchObject({ note: 'Playback failed', silent: true });
  });

  it('calls a frame silent only when neither its clip nor an audio track can be heard', () => {
    const still = { type: 'still', assetKind: 'images', assetFile: 'plate.png', durationSec: 4 };
    const quiet = [[still], [clip('one', 4, { volume: 0 })], [clip('one', 2, { holdSec: 2 })]];
    for (const segments of quiet) {
      expect(frame(segments, 3).silent).toBe(true);
      expect(frame(segments, 3, {}, [bed]).silent).toBe(false);
      expect(frame(segments, 3, {}, [{ ...bed, volume: 0 }]).silent).toBe(true);
      expect(frame(segments, 3, {}, [{ ...bed, durationSec: 2 }]).silent).toBe(true);
    }
    expect(frame([clip('one', 4)], 3, { clipVolume: 0 }).silent).toBe(true);
    // A fade that starts at zero is not silence.
    expect(frame([clip('one', 4, { fadeInSec: 1 })], 0).silent).toBe(false);
  });
});
