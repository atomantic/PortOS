import { describe, expect, it } from 'vitest';
import { applyTimelineOperations, settleProposedLanes, timelineFingerprint } from './timelineProposal.js';
import { describeTimelineProposal } from './timelineProposalDiff.js';
import shared from '../fixtures/timelineProposalReview.json' with { type: 'json' };

const CLIPS = ['1', '2', '3'].map((n) => `${n.repeat(8)}-${n.repeat(4)}-4${n.repeat(3)}-8${n.repeat(3)}-${n.repeat(12)}`);
const metaFor = (id) => (CLIPS.includes(id) ? { fps: 24, numFrames: 240 } : null);
const clip = (n, inSec, outSec, over = {}) => ({ type: 'clip', clipId: CLIPS[n], inSec, outSec, fadeInSec: 0, fadeOutSec: 0, volume: 1, ...over });
const still = (durationSec, over = {}) => ({ type: 'still', assetKind: 'images', assetFile: 'card.png', durationSec, fadeInSec: 0, fadeOutSec: 0, ...over });

const project = (segments, over = {}) => ({ segments, overlays: [], audio: { clipVolume: 1, tracks: [] }, ...over });
const threeShots = () => [clip(0, 0, 4), clip(1, 0, 4), clip(2, 0, 4)];

const describeItems = (base, items, meta, removed) => (
  describeTimelineProposal(base, items, meta, settleProposedLanes(base, items.map(({ segment }) => segment), meta), removed));

function describeEdits(base, ...edits) {
  const operations = edits.map(({ index, ...edit }) => ({ index, fingerprint: timelineFingerprint(base.segments[index]), ...edit }));
  const { items, removed, refusal } = applyTimelineOperations(base.segments, operations, metaFor);
  expect(refusal).toBeUndefined();
  return describeItems(base, items, metaFor, removed);
}
const after = (base, index) => ({ index, fingerprint: timelineFingerprint(base.segments[index]) });

describe('describeTimelineProposal', () => {
  it.each(Object.keys(shared.reviews))('makes the %s review that the editor test shows', (name) => {
    const { source, project: base, reviews } = shared;
    const { operations, candidate, ...review } = reviews[name];
    const { items, removed } = applyTimelineOperations(base.segments, operations, () => source);
    expect(items.map(({ segment }) => segment)).toEqual(candidate);
    expect(describeItems(base, items, () => source, removed)).toEqual(review);
  });

  it('names what a removal takes out, where it played, and the effects that go or join another clip with it', () => {
    const base = project([
      clip(0, 0, 4, { wipeOut: { style: 'push' } }),
      clip(1, 0, 4, { wipeIn: { style: 'push' } }),
      clip(2, 0, 4, { wipeOut: { style: 'push' } }),
    ]);
    const { changes, affected, proposedSec } = describeEdits(base,
      { op: 'remove', index: 1 },
      { op: 'split', index: 2, atSec: 3 },
      { op: 'remove', index: 2, part: 'second' });

    expect(proposedSec).toBe(7);
    expect(changes).toEqual([
      { kind: 'remove', index: 1, part: null, text: 'Removed. It played from 4 s to 8 s of the original cut', originalAtSec: 4, proposedAtSec: 4 },
      { kind: 'split', index: 2, part: null, text: 'Splits after 3 s', originalAtSec: 11, proposedAtSec: 7 },
      { kind: 'remove', index: 2, part: 'second', text: 'Removed. It played from 11 s to 12 s of the original cut', originalAtSec: 11, proposedAtSec: 7 },
    ]);
    expect(affected.map(({ index, text, atSec }) => [index, text, atSec])).toEqual([
      [0, 'Its wipe at its end now joins clip 3', 4],
      [2, 'Its wipe at its end goes with the removed part', 7],
    ]);
  });

  it('lists each change of a three-shot cut with the same edge in both cuts, and both lengths', () => {
    const base = project(threeShots());
    const { changes, affected, ...lengths } = describeEdits(base,
      { op: 'trim', index: 0, inSec: 1, outSec: 3 },
      { op: 'move', index: 2, after: null },
      { op: 'volume', index: 1, volume: 0.5 });

    expect(lengths).toEqual({ originalSec: 12, proposedSec: 10 });
    expect(affected).toEqual([]);
    expect(changes).toEqual([
      { kind: 'trim', index: 0, part: null, text: 'In moves from 0 s to 1 s of its source', originalAtSec: 0, proposedAtSec: 4 },
      { kind: 'trim', index: 0, part: null, text: 'Out moves from 4 s to 3 s of its source', originalAtSec: 4, proposedAtSec: 6 },
      { kind: 'volume', index: 1, part: null, text: 'Volume goes from 100% to 50%', originalAtSec: 4, proposedAtSec: 6 },
      { kind: 'move', index: 2, part: null, text: 'Plays first', originalAtSec: 8, proposedAtSec: 0 },
    ]);
  });

  it('describes a split with the footage it leaves out, and a fade that shrank with its clip', () => {
    const base = project([clip(0, 0, 4, { fadeInSec: 1 }), clip(1, 0, 4)]);
    const { changes, proposedSec } = describeEdits(base,
      { op: 'split', index: 0, atSec: 2 },
      { op: 'trim', index: 0, part: 'first', outSec: 0.5 });
    expect(proposedSec).toBe(6.5);
    expect(changes).toEqual([
      { kind: 'split', index: 0, part: null, text: 'Splits after 0.5 s and leaves out 1.5 s between the parts', originalAtSec: 0.5, proposedAtSec: 0.5 },
      { kind: 'fades', index: 0, part: 'first', text: 'Fade in goes from 1 s to 0.5 s', originalAtSec: 0, proposedAtSec: 0 },
    ]);
  });

  it('takes the start of a reversed clip from its Out point', () => {
    const base = project([clip(1, 0, 4), clip(0, 0, 4, { reverse: true })]);
    expect(describeEdits(base, { op: 'trim', index: 1, outSec: 3 }).changes).toEqual([
      { kind: 'trim', index: 1, part: null, text: 'Out moves from 4 s to 3 s of its source', originalAtSec: 4, proposedAtSec: 4 },
    ]);
    expect(describeEdits(base, { op: 'split', index: 1, atSec: 1 }).changes[0]).toMatchObject({ text: 'Splits after 1 s', originalAtSec: 5 });
  });

  it('describes a longer still', () => {
    const base = project([clip(0, 0, 4), still(3)]);
    expect(describeEdits(base, { op: 'trim', index: 1, durationSec: 5 })).toMatchObject({
      originalSec: 7, proposedSec: 9, changes: [{ kind: 'length', text: 'Holds for 5 s instead of 3 s', originalAtSec: 7, proposedAtSec: 9 }],
    });
  });

  describe('entries that keep their own times', () => {
    const lanes = {
      overlays: [{ startSec: 1, durationSec: 2 }, { startSec: 9, durationSec: 2 }, { startSec: 11.5, durationSec: 0.5 }],
      audio: { clipVolume: 1, tracks: [{ startSec: 0, durationSec: 12 }, { startSec: 4, durationSec: 2 }] },
      finishing: { filmLook: null, scenes: [{ startSec: 8, endSec: 12 }] },
    };
    const shown = ({ affected }) => affected.map(({ lane, index, kind, atSec }) => `${lane} ${index} ${kind} ${atSec}`);

    it('names those over another picture, cut off by the new end, or past it', () => {
      const base = project(threeShots(), lanes);
      expect(shown(describeEdits(base, { op: 'trim', index: 1, outSec: 3 }))).toEqual([
        'overlay 1 other-picture 9',
        'overlay 2 past-end 11',
        'audio 0 other-picture 7',
        'audio 0 cut-short 11',
        'look 0 other-picture 8',
        'look 0 cut-short 11',
      ]);
    });

    it('says when a full-length bed now stops before the cut, and when a late entry starts to play', () => {
      const base = project([clip(0, 0, 4), still(2)], {
        overlays: [{ startSec: 7, durationSec: 1 }], audio: { clipVolume: 1, tracks: [{ startSec: 0, durationSec: 6 }] },
      });
      expect(shown(describeEdits(base, { op: 'trim', index: 1, durationSec: 5 }))).toEqual(['overlay 0 now-plays 7', 'audio 0 stops-short 6']);
    });

    it('leaves out a sound change and a split, which move no picture', () => {
      const base = project(threeShots(), lanes);
      expect(describeEdits(base, { op: 'volume', index: 0, volume: 0 }, { op: 'split', index: 1, atSec: 2 }).affected).toEqual([]);
    });
  });

  it('moves attached entries with their clip, and compares the picture they are over at both places', () => {
    const attached = (startSec, offsetSec, over = {}) => ({ startSec, durationSec: 1, attachment: { parentId: 'shot-3', offsetSec }, ...over });
    const base = project([clip(0, 0, 4), clip(1, 0, 4), clip(2, 0, 4, { placementId: 'shot-3' })], {
      overlays: [attached(9, 1, { placementId: 'over-1' }), { startSec: 9, durationSec: 1, placementId: 'over-2' }],
      audio: { clipVolume: 1, tracks: [attached(11, 3, { placementId: 'sound-1', durationSec: 4 })] },
    });
    expect(describeEdits(base, { op: 'move', index: 2, after: null }).affected).toEqual([
      { lane: 'overlay', index: 0, kind: 'moves', text: 'Moves with its clip from 9 s to 1 s', atSec: 1, originalAtSec: 9 },
      // Pinned at the same time, so another clip is under it now.
      { lane: 'overlay', index: 1, kind: 'other-picture', text: 'Plays over another picture from 9 s', atSec: 9 },
      { lane: 'audio', index: 0, kind: 'moves', text: 'Moves with its clip from 11 s to 3 s', atSec: 3, originalAtSec: 11 },
    ]);
  });

  it('names effects that now join another clip, and timed effects of a clip trimmed at its start', () => {
    const base = project([
      clip(0, 0, 4, { cutEffect: { style: 'dissolve' } }),
      clip(1, 0, 4, { wipeIn: { style: 'push' }, glitches: [{ style: 'dropout', atSec: 2 }] }),
      clip(2, 0, 4, { transitionOut: 'vhs' }),
    ]);
    const edits = describeEdits(base, { op: 'move', index: 1, after: after(base, 2) }, { op: 'trim', index: 1, inSec: 1 });
    expect(edits.affected).toEqual([
      { lane: 'clip', index: 0, kind: 'effect', text: 'Its cut effect now joins clip 3', atSec: 4 },
      { lane: 'clip', index: 1, kind: 'effect', text: 'Its wipe at its start now joins clip 3', atSec: 8 },
      { lane: 'clip', index: 1, kind: 'effect', text: 'Its text and glitches keep their time from the start of the clip, so they play over other frames', atSec: 8 },
      { lane: 'clip', index: 2, kind: 'effect', text: 'Its glitch at its end now joins clip 2', atSec: 8 },
    ]);
  });
});
