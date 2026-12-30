import { describe, expect, it } from 'vitest';
import { resolveAttachments } from './videoTimelineAttachments.js';

const clip = (placementId, inSec, outSec, extra = {}) => ({ type: 'clip', placementId, clipId: 'take', inSec, outSec, ...extra });
const still = (placementId, durationSec) => ({ type: 'still', placementId, assetKind: 'images', assetFile: 'plate.png', durationSec });
const sound = (startSec, attachment, placementId = 'cue') => ({ placementId, assetFile: 'cue.wav', startSec, durationSec: 1, ...(attachment ? { attachment } : {}) });
const lanesOf = (segments, tracks = [], overlays = []) => ({ segments, overlays, audio: { clipVolume: 1, tracks } });
const ids = () => { let next = 0; return () => `new-${++next}`; };

// Runs a picture edit over lanes with one sound attached to clip `b`, which starts at 2s and plays source 10s to 14s.
const edit = (startSec, segmentsAfter, { b = {}, ...options } = {}) => {
  const before = lanesOf(
    [clip('a', 0, 2), clip('b', 10, 14, b), clip('c', 0, 3)],
    [sound(startSec, { parentId: 'b', offsetSec: startSec - 2 })],
  );
  const result = resolveAttachments(before, { ...before, segments: segmentsAfter(before.segments) }, { newId: ids(), ...options });
  return { ...result, before, cue: result.lanes.audio.tracks[0] };
};

describe('a moved picture', () => {
  it('takes its attached sound along and leaves pinned entries, even the same objects', () => {
    const before = lanesOf(
      [clip('a', 0, 2), clip('b', 10, 14)],
      [sound(2.4, { parentId: 'b', offsetSec: 0.4 }), sound(0, null, 'music')],
      [{ ...sound(2.4, { parentId: 'b', offsetSec: 0.4 }, 'title') }, sound(1, null, 'logo')],
    );
    const { lanes, members } = resolveAttachments(before, { ...before, segments: before.segments.toReversed() }, { newId: ids() });
    expect(lanes.audio.tracks[0]).toMatchObject({ startSec: 0.4, attachment: { parentId: 'b', offsetSec: 0.4 } });
    expect(lanes.overlays[0]).toMatchObject({ startSec: 0.4 });
    expect(lanes.audio.tracks[1]).toBe(before.audio.tracks[1]);
    expect(lanes.overlays[1]).toBe(before.overlays[1]);
    expect(members).toEqual([]);
  });

  it('changes nothing when the parent stays in its place', () => {
    const { lanes, before } = edit(2.4, ([a, b]) => [a, b]);
    expect(lanes.audio).toBe(before.audio);
  });

  it('refuses a start before the program and one past its end, and never clips them', () => {
    const early = edit(1.5, ([a, b, c]) => [b, a, c]);
    expect(early.refused).toMatchObject([{ id: 'cue', startSec: -0.5, reason: 'before-start' }]);
    const late = edit(6.2, ([a, b, c]) => [a, c, b]);
    expect(late.refused).toMatchObject([{ id: 'cue', startSec: 9.2, reason: 'past-end' }]);
    expect(edit(6.2, ([a, b]) => [a, b]).refused).toMatchObject([{ reason: 'past-end' }]);
  });
});

describe('a trimmed picture keeps the sound on its moment', () => {
  it.each([
    ['a later In moves it earlier', { inSec: 10.5 }, 2.5, {}],
    ['an earlier In moves it later', { inSec: 9 }, 4, {}],
    ['a shorter tail leaves it', { outSec: 12 }, 3, {}],
    ['double speed halves its distance', { speedFps: 24 }, 2.5, {}],
    ['a slip leaves it', { inSec: 11, outSec: 15 }, 3, {}],
    ['a longer hold leaves it', { holdSec: 2 }, 3, {}],
    ['a later Out of a reversed clip moves it later', { outSec: 14.5 }, 3.5, { reverse: true }],
    ['an earlier In of a reversed clip leaves it', { inSec: 9 }, 3, { reverse: true }],
  ])('%s', (_name, patch, startSec, b) => {
    const { cue, unresolved, refused } = edit(3, (segments) => segments.map((s) => (s.placementId === 'b' ? { ...s, ...patch } : s)), { b });
    expect([unresolved, refused]).toEqual([[], []]);
    expect(cue.startSec).toBeCloseTo(startSec, 6);
    expect(cue.attachment.offsetSec).toBeCloseTo(startSec - 2, 6);
  });

  it('moves a sound in the held last frame with the hold, and lets go when the hold is cut off', () => {
    const b = { holdSec: 2 };
    const trim = (patch) => (segments) => segments.map((s) => (s.placementId === 'b' ? { ...s, ...patch } : s));
    expect(edit(7, trim({ outSec: 13 }), { b }).cue.startSec).toBe(6);
    expect(edit(7, trim({ holdSec: undefined }), { b }).unresolved).toHaveLength(1);
  });

  it('keeps a lead-in at the start and a tail sound at the end of the clip', () => {
    const trim = (segments) => segments.map((s) => (s.placementId === 'b' ? { ...s, inSec: 10.5, outSec: 13 } : s));
    expect(edit(1.5, trim).cue.startSec).toBe(1.5);
    expect(edit(6.2, trim).cue.startSec).toBe(4.7);
  });

  it('measures the clip as it plays when its source is shorter than its trim', () => {
    const { cue } = edit(4.4, ([a, b, c]) => [c, a, b], { b: {}, sourceDurationFor: () => 12 });
    // b plays 2s, not 4s, so the sound starts 0.4s after it ends.
    expect(cue.startSec).toBe(7.4);
  });

  it('asks when the moment was trimmed off, then does what was chosen', () => {
    const trim = (segments) => segments.map((s) => (s.placementId === 'b' ? { ...s, inSec: 11.5 } : s));
    const asked = edit(3, trim);
    expect(asked.unresolved).toMatchObject([{ id: 'cue', lane: 'audio', parentId: 'b' }]);
    expect(asked.members).toMatchObject([{ id: 'cue', follow: null }]);
    const detached = edit(3, trim, { choices: { cue: 'detach' } });
    expect(detached.cue).toEqual({ placementId: 'cue', assetFile: 'cue.wav', startSec: 3, durationSec: 1 });
    expect(edit(3, trim, { choices: { cue: 'remove' } }).lanes.audio.tracks).toEqual([]);
  });
});

describe('a split picture', () => {
  const split = ([a, b, c]) => [a, { ...b, outSec: 11 }, { ...b, inSec: 11 }, c];

  it('hands the sound to the piece with its moment, at the same time', () => {
    const early = edit(2.5, split);
    expect(early.lanes.segments.map((s) => s.placementId)).toEqual(['a', 'b', 'new-1', 'c']);
    expect(early.cue).toBe(early.before.audio.tracks[0]);
    expect(early.members).toEqual([]);

    const late = edit(3.4, split);
    expect(late.cue).toMatchObject({ startSec: 3.4, attachment: { parentId: 'new-1', offsetSec: 0.4 } });
    expect(late.members).toMatchObject([{ id: 'cue', parentId: 'b', follow: { index: 2, startSec: 3.4 } }]);
    // At the cut itself the second piece is on screen.
    expect(edit(3, split).cue.attachment).toEqual({ parentId: 'new-1', offsetSec: 0 });
  });

  it('follows across an inserted clip, and asks when an overwrite took the moment', () => {
    const between = (from) => ([a, b, c]) => [a, { ...b, outSec: 11 }, { ...clip(undefined, 0, 1), clipId: 'other' }, { ...b, inSec: from }, c];
    expect(edit(3.4, between(11)).cue).toMatchObject({ startSec: 4.4, attachment: { offsetSec: 0.4 } });
    expect(edit(3.4, between(12)).unresolved).toHaveLength(1);
  });

  it('splits a reversed clip by what plays, and a still by its length', () => {
    const reversed = edit(3.4, ([a, b, c]) => [a, { ...b, inSec: 13 }, { ...b, outSec: 13 }, c], { b: { reverse: true } });
    expect(reversed.cue).toMatchObject({ startSec: 3.4, attachment: { parentId: 'new-1', offsetSec: 0.4 } });

    const before = lanesOf([still('s', 4)], [sound(3, { parentId: 's', offsetSec: 3 })]);
    const { lanes } = resolveAttachments(before, { ...before, segments: [still('s', 1), still('s', 3)] }, { newId: ids() });
    expect(lanes.audio.tracks[0]).toMatchObject({ startSec: 3, attachment: { parentId: 'new-1', offsetSec: 2 } });
  });

  it('asks when the clip is removed, also for the second use of the same take', () => {
    const removed = edit(3, ([a, , c]) => [a, c]);
    expect(removed.unresolved).toHaveLength(1);
    // Both `a` and `c` play the same take: neither may adopt the sound.
    expect(removed.members[0].follow).toBeNull();
  });
});

describe('entries that the edit itself changed', () => {
  const before = lanesOf([clip('a', 0, 2), clip('b', 10, 14)], [sound(2.4, { parentId: 'b', offsetSec: 0.4 })]);
  const resolve = (track, options) => resolveAttachments(before, { ...before, audio: { tracks: [track] } }, { newId: ids(), ...options }).lanes.audio.tracks[0];

  it('derives the offset from the start for a new link and a dragged sound', () => {
    expect(resolve(sound(3, { parentId: 'b', offsetSec: 0.4 })).attachment.offsetSec).toBe(1);
    expect(resolve(sound(2.4, { parentId: 'a', offsetSec: 0 })).attachment).toEqual({ parentId: 'a', offsetSec: 2.4 });
    expect(resolve(sound(3, { parentId: 'b', offsetSec: 9 }), { given: { audio: true } })).toMatchObject({ startSec: 3, attachment: { offsetSec: 1 } });
  });

  it('gives a copied entry its own id', () => {
    const copied = lanesOf(before.segments, [sound(0), sound(1)], [sound(0)]);
    const { lanes } = resolveAttachments(before, copied, { newId: ids() });
    expect([...lanes.overlays, ...lanes.audio.tracks].map((entry) => entry.placementId)).toEqual(['cue', 'new-1', 'new-2']);
  });
});
