// @vitest-environment node

import { describe, expect, it } from 'vitest';
import { cutEditBasis, planCutEdit } from './videoTimelineCutEdits';
import { playLanes } from './videoTimelineSourceEdit.js';
import { segmentDuration, segmentStarts, timelineDuration } from './videoTimelineModel';
import { timelineFrameBoundaries } from '../../../server/lib/video/videoTimelineSourceSpans.js';

const SOURCE = { fps: 24, numFrames: 240 }; // 10 s
const metaFor = (id) => (id === 'unknown' ? { filename: 'u.mp4' } : { ...SOURCE, filename: `${id}.mp4` });
const clip = (inSec, outSec, extra = {}) => ({ _key: `${inSec}-${outSec}`, type: 'clip', clipId: 'a', inSec, outSec, fadeInSec: 0, fadeOutSec: 0, volume: 1, ...extra });
const still = (durationSec, extra = {}) => ({ _key: `still-${durationSec}`, type: 'still', assetKind: 'images', assetFile: 'plate.png', durationSec, fadeInSec: 0, fadeOutSec: 0, ...extra });

const slip = (segments, delta, index = 0, extra = {}) => planCutEdit('slip', { segments, index, delta, metaFor, ...extra });
const roll = (segments, delta, index = 0, extra = {}) => planCutEdit('roll', { segments, index, delta, metaFor, ...extra });
const applied = (segments, plan) => segments.map((segment, index) => plan.changes[index] ?? segment);

describe('slip', () => {
  const lane = [
    clip(2, 6, { fadeInSec: 0.5, volume: 0.4, filmLook: { preset: 'noir' }, textEffect: { text: 'Hi', startSec: 1 }, glitches: [{ atSec: 1, style: 'vhs-tear' }] }),
    still(3),
  ];

  it('moves both ends of a 4 s window by the same footage and keeps everything else', () => {
    for (const delta of [12, -12]) {
      const plan = slip(lane, delta);
      expect(plan).toMatchObject({ delta, refusal: null, min: -48, max: 96 });
      const next = applied(lane, plan);
      expect(next[0]).toEqual({ ...lane[0], inSec: 2 + delta / 24, outSec: 6 + delta / 24 });
      expect(next[1]).toBe(lane[1]);
      expect(segmentStarts(next)).toEqual(segmentStarts(lane));
      expect(timelineDuration(next)).toBeCloseTo(timelineDuration(lane), 9);
    }
  });

  it('goes exactly to either end of the source and refuses one frame more', () => {
    expect(applied(lane, slip(lane, 96))[0]).toMatchObject({ inSec: 6, outSec: 10 });
    expect(applied(lane, slip(lane, -48))[0]).toMatchObject({ inSec: 0, outSec: 4 });
    expect(slip(lane, 97)).toMatchObject({ delta: 0, refusal: 'Only +96 frames are available: the picture reaches the end of the source.' });
    expect(slip(lane, -49)).toMatchObject({ delta: 0, refusal: 'Only -48 frames are available: the picture reaches the start of the source.' });
    expect(slip(lane, 97).changes).toBeUndefined();
  });

  it('counts frames of the rate stored with the cut, and a plan from before it changed is stale', () => {
    expect(slip(lane, 12, 0, { storedFps: 48 })).toMatchObject({ min: -96, max: 192, changes: { 0: { inSec: 2.25, outSec: 6.25 } } });
    expect(cutEditBasis(lane, metaFor, 48)).not.toBe(cutEditBasis(lane, metaFor));
  });

  it('runs the other way through the file for a reversed clip', () => {
    const plan = slip([clip(2, 6, { reverse: true })], 12);
    expect(plan.changes[0]).toMatchObject({ inSec: 1.5, outSec: 5.5 });
    expect(plan).toMatchObject({ max: 48, min: -96, maxBy: 'the start of the source' });
  });

  it('counts source frames at any speed', () => {
    const fast = clip(2, 6, { speedFps: 24 });
    const next = slip([fast], 12).changes[0];
    expect(next).toMatchObject({ inSec: 2.5, outSec: 6.5 });
    expect(timelineDuration([next])).toBeCloseTo(timelineDuration([fast]), 9);
  });

  it('says why a clip cannot slip', () => {
    expect(slip([still(3)], 1).reason).toBe('A still has no source footage to slip.');
    expect(slip([clip(0, 4, { clipId: 'unknown' })], 1).reason).toBe('The source length of this clip is unknown.');
    expect(slip([clip(0, 10)], 1).reason).toBe('The clip already uses its whole source.');
    expect(slip([clip(0, 4)], 1, 0, { isMissing: () => true }).reason).toBe('Its source is missing.');
  });

  it('slips to the ends of the source under a dissolve, which needs no footage past the trims', () => {
    const dissolved = [clip(2, 6, { cutEffect: { style: 'dissolve', overlapSec: 1 } }), clip(2, 5)];
    expect(slip(dissolved, 96)).toMatchObject({ delta: 96, refusal: null });
    expect(slip(dissolved, -48, 1)).toMatchObject({ delta: -48, refusal: null });
  });
});

describe('roll', () => {
  const lane = [clip(2, 5), clip(1, 4), still(2)];

  it('grows one side and shortens the other by the same time, ±12 frames at 24 fps', () => {
    const later = applied(lane, roll(lane, 12));
    expect(later[0]).toMatchObject({ inSec: 2, outSec: 5.5 });
    expect(later[1]).toMatchObject({ inSec: 1.5, outSec: 4 });
    const earlier = applied(lane, roll(lane, -12));
    expect(earlier[0]).toMatchObject({ inSec: 2, outSec: 4.5 });
    expect(earlier[1]).toMatchObject({ inSec: 0.5, outSec: 4 });
    for (const next of [later, earlier]) {
      expect(next[2]).toBe(lane[2]);
      expect(segmentStarts(next)[2]).toBeCloseTo(6, 9);
      expect(timelineDuration(next)).toBeCloseTo(8, 9);
    }
  });

  it('clamps both sides together and names the handle that limits', () => {
    // The second clip has 1 s before its In point, so the cut can move back 24 frames.
    const plan = roll(lane, -40);
    expect(plan).toMatchObject({ delta: -24, min: -24, limitedBy: "the start of the second clip's source" });
    expect(plan.changes[0]).toMatchObject({ outSec: 4 });
    expect(plan.changes[1]).toMatchObject({ inSec: 0 });
    expect(roll(lane, 100)).toMatchObject({ delta: 71, max: 71, limitedBy: "the second clip's shortest length" });
    expect(roll([clip(6, 9.5), clip(1, 4)], 100)).toMatchObject({ delta: 12, limitedBy: "the end of the first clip's source" });
    expect(roll([clip(2, 5), clip(1, 4)], -100)).toMatchObject({ delta: -24 });
    expect(roll([clip(2, 2.5), clip(5, 8)], -100)).toMatchObject({ delta: -11, limitedBy: "the first clip's shortest length" });
  });

  it('follows each side’s own speed and direction', () => {
    // Reversed first clip grows by lowering In; a 2x reversed second clip shortens by lowering Out.
    const mixed = [clip(2, 5, { reverse: true }), clip(1, 7, { speedFps: 24, reverse: true }), still(1)];
    const plan = roll(mixed, 12);
    expect(plan.changes[0]).toMatchObject({ inSec: 1.5, outSec: 5 });
    expect(plan.changes[1]).toMatchObject({ inSec: 1, outSec: 6 });
    expect(segmentStarts(applied(mixed, plan))[2]).toBeCloseTo(segmentStarts(mixed)[2], 9);
    const forward = roll([clip(2, 5, { speedFps: -12 }), clip(1, 4)], 12);
    expect(forward.changes[0]).toMatchObject({ outSec: 5.25 });
    expect(forward.changes[1]).toMatchObject({ inSec: 1.5 });
    expect(forward.notes).toEqual([]);
  });

  it('moves only the rolled cut in the render, by the frames asked for, at any speed', () => {
    const cuts = (segments) => timelineFrameBoundaries(segments.map(segmentDuration), 24);
    for (const first of [clip(2, 5, { speedFps: 1 }), clip(2, 5, { speedFps: -12, reverse: true }), clip(2, 5, { speedFps: 24 })]) {
      const mixed = [still(1.01), first, clip(1, 4), still(2)];
      const [start, before, cut, ...after] = cuts(mixed);
      for (let delta = -20; delta <= 20; delta++) {
        const plan = roll(mixed, delta, 1);
        expect(plan.refusal ?? null).toBeNull();
        expect(cuts(applied(mixed, plan)), `${first.speedFps} at ${delta}`).toEqual([start, before, cut + delta, ...after]);
      }
    }
  });

  it('rolls stills, and a still against a clip', () => {
    expect(roll([still(3), still(3)], 12).changes).toMatchObject({ 0: { durationSec: 3.5 }, 1: { durationSec: 2.5 } });
    const plan = roll([still(3), clip(1, 4)], -12);
    expect(plan.changes).toMatchObject({ 0: { durationSec: 2.5 }, 1: { inSec: 0.5, outSec: 4 } });
    expect(roll([still(3), still(3)], 500)).toMatchObject({ delta: 71, limitedBy: "the second still's shortest length" });
  });

  it('will not grow into footage of unknown length, but can still shorten it', () => {
    const plan = roll([clip(0, 3, { clipId: 'unknown' }), clip(1, 4)], 12);
    expect(plan).toMatchObject({ delta: 0, max: 0, limitedBy: "the first clip's unknown source length" });
    expect(roll([clip(0, 3, { clipId: 'unknown' }), clip(1, 4)], -12).delta).toBe(-12);
  });

  it('declines a held tail on the first clip and keeps one on the second', () => {
    expect(roll([clip(2, 5, { holdSec: 1 }), clip(1, 4)], 1).reason).toBe('The first clip holds its last frame, so its end cannot roll.');
    const held = [clip(2, 5), clip(1, 4, { holdSec: 1 })];
    const plan = roll(held, 12);
    expect(plan.changes[1]).toMatchObject({ inSec: 1.5, holdSec: 1 });
    expect(timelineDuration(applied(held, plan))).toBeCloseTo(timelineDuration(held), 9);
  });

  it('declines a missing source and a lane end', () => {
    expect(roll([clip(2, 5), clip(1, 4)], 1, 0, { isMissing: (segment) => segment.inSec === 1 }).reason).toBe('One of the two clips is missing its source.');
    expect(roll([clip(2, 5)], 1).reason).toBe('There is no cut here.');
  });

  it('shortens fades that no longer fit and says so', () => {
    const plan = roll([clip(2, 5, { fadeInSec: 1.5, fadeOutSec: 1.5 }), clip(1, 4)], -24);
    expect(plan.changes[0]).toMatchObject({ fadeInSec: 1, fadeOutSec: 1 });
    expect(plan.notes).toContain("The first clip's fades are shortened to fit.");
  });

  it('keeps the second clip’s timed effects on their pictures and reports the ones that fall off', () => {
    const second = clip(1, 4, {
      glitches: [{ atSec: 0.25, style: 'vhs-tear' }, { atSec: 2, style: 'vhs-tear' }, { atSec: 0, style: 'signal-tune', wholeShot: true }],
      textEffect: { text: 'Hi', startSec: 1, endSec: 2 },
    });
    const later = roll([clip(2, 5), second], 12);
    expect(later.changes[1].glitches).toEqual([{ atSec: 1.5, style: 'vhs-tear' }, { atSec: 0, style: 'signal-tune', wholeShot: true }]);
    expect(later.changes[1].textEffect).toEqual({ text: 'Hi', startSec: 0.5, endSec: 1.5 });
    expect(later.notes).toContain('1 timed glitch on the second clip falls before its new start and is removed.');
    const earlier = roll([clip(2, 5), second], -12);
    expect(earlier.changes[1].glitches.map((glitch) => glitch.atSec)).toEqual([0.75, 2.5, 0]);
    expect(earlier.changes[1].textEffect).toEqual({ text: 'Hi', startSec: 1.5, endSec: 2.5 });
    expect(earlier.notes).toContain("The second clip's shot text window moves with its pictures.");
    // A title that begins with the shot stays with it; one that ends before the new start is removed.
    expect(roll([clip(2, 5), clip(1, 4, { textEffect: { text: 'Hi' } })], 12).changes[1].textEffect).toEqual({ text: 'Hi' });
    const gone = roll([clip(2, 5), clip(1, 4, { textEffect: { text: 'Hi', endSec: 0.4 } })], 12);
    expect(gone.changes[1].textEffect).toBeUndefined();
    expect(gone.notes).toContain("The second clip's shot text ends before its new start and is removed.");
  });

  it('reports the first clip’s timed effects that its new end hides, without removing them', () => {
    const first = clip(2, 5, { glitches: [{ atSec: 2.75, style: 'vhs-tear' }], textEffect: { text: 'Hi', startSec: 1, endSec: 2.9 } });
    const plan = roll([first, clip(1, 4)], -12);
    expect(plan.changes[0]).toMatchObject({ glitches: first.glitches, textEffect: first.textEffect });
    expect(plan.notes).toEqual([
      '1 timed glitch on the first clip falls after its new end and will not show.',
      "The first clip's shot text window is cut short.",
    ]);
  });

  it('refuses to drop or shorten an effect on a cut', () => {
    const dissolve = { cutEffect: { style: 'dissolve', overlapSec: 1 } };
    // Half of the 24-frame dissolve plays on the second clip, which 60 frames later has 12 frames left. Where the
    // files end makes no difference.
    expect(roll([clip(2, 5, dissolve), clip(0, 3)], 60).refusal).toBeNull();
    expect(roll([clip(2, 5, dissolve), clip(0, 3)], 61).refusal).toMatch(/drop or shorten the dissolve between clips 1 and 2/);
    expect(roll([clip(2, 9, dissolve), clip(2, 5)], 24).refusal).toBeNull();
    expect(roll([still(3, dissolve), still(3)], 61).refusal).toMatch(/dissolve between clips 1 and 2/);
    const wiped = [clip(2, 5, { wipeOut: { style: 'iris', lengthSec: 1 } }), clip(1, 4)];
    expect(roll(wiped, 48).refusal).toBeNull();
    expect(roll(wiped, 49).refusal).toMatch(/shorten the wipe between clips 1 and 2/);
    const faded = [clip(2, 5), clip(1, 4, { cutEffect: { style: 'fade-black', overlapSec: 2 } }), still(2)];
    expect(roll(faded, 60).refusal).toMatch(/fade through black between clips 2 and 3/);
  });
});

describe('the basis of a plan', () => {
  it('changes with any edit of the video lane or of what is known about its sources', () => {
    const lane = [clip(2, 5), clip(1, 4)];
    const basis = cutEditBasis(lane, metaFor);
    expect(cutEditBasis([...lane], metaFor)).toBe(basis);
    expect(cutEditBasis([lane[1], lane[0]], metaFor)).not.toBe(basis);
    expect(cutEditBasis([lane[0], { ...lane[1], volume: 0.5 }], metaFor)).not.toBe(basis);
    expect(cutEditBasis(lane, () => undefined)).not.toBe(basis);
  });

  it('plans against the trim as it plays when the source turned out shorter', () => {
    const played = playLanes([clip(8, 12), clip(1, 4)], metaFor);
    expect(slip(played, -12).changes[0]).toMatchObject({ inSec: 7.5, outSec: 9.5 });
  });
});
