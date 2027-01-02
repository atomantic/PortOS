import { describe, expect, it } from 'vitest';
import { applyTimelineOperations, timelineFingerprint, timelineLanesHash } from './timelineProposal.js';
import { timelineProposalAnswerSchema } from './timelineProposalValidation.js';
import { MAX_SEGMENTS } from './videoTimelineConstraints.js';

const CLIP_A = '11111111-1111-4111-8111-111111111111';
const CLIP_B = '22222222-2222-4222-8222-222222222222';
const CLIP_C = '33333333-3333-4333-8333-333333333333';
const UNKNOWN_LENGTH = '44444444-4444-4444-8444-444444444444';

const HISTORY = {
  [CLIP_A]: { fps: 24, numFrames: 240 },
  [CLIP_B]: { fps: 24, numFrames: 192 },
  [CLIP_C]: { fps: 24, numFrames: 144 },
};
const metaFor = (id) => HISTORY[id] ?? null;
const clip = (clipId, inSec, outSec, over = {}) => ({ type: 'clip', clipId, inSec, outSec, fadeInSec: 0, fadeOutSec: 0, volume: 1, ...over });
const still = { type: 'still', assetKind: 'images', assetFile: 'card.png', durationSec: 3, fadeInSec: 0, fadeOutSec: 0 };
const cut = () => [clip(CLIP_A, 0, 4), clip(CLIP_B, 1, 5), clip(CLIP_C, 0, 3)];

const on = (segments, index, over = {}) => ({ index, fingerprint: timelineFingerprint(segments[index]), ...over });
const apply = (segments, ...operations) => applyTimelineOperations(segments, operations, metaFor);
const lane = ({ items }) => items.map(({ segment }) => segment);
const order = ({ items }) => items.map(({ index, part }) => (part ? `${index}-${part}` : index));

describe('applyTimelineOperations', () => {
  it('trims, reorders and sets the sound of a three-shot cut without touching the original', () => {
    const segments = cut();
    const before = structuredClone(segments);

    const result = apply(segments,
      { op: 'trim', ...on(segments, 0), inSec: 1, outSec: 3 },
      { op: 'move', ...on(segments, 2), after: null },
      { op: 'volume', ...on(segments, 1), volume: 0.5 });

    expect(lane(result)).toEqual([clip(CLIP_C, 0, 3), clip(CLIP_A, 1, 3), clip(CLIP_B, 1, 5, { volume: 0.5 })]);
    expect(result.items.map(({ moved }) => moved)).toEqual([true, false, false]);
    expect(segments).toEqual(before);
  });

  it('reads every index as a place in the original cut, whatever earlier edits moved or split', () => {
    const segments = cut();
    const result = apply(segments,
      { op: 'move', ...on(segments, 0), after: on(segments, 2) },
      { op: 'split', ...on(segments, 1), atSec: 2 },
      // By now the lane is 1-first, 1-second, 2, 0: index 2 is still the third shot of the original.
      { op: 'volume', ...on(segments, 2), volume: 0 },
      { op: 'trim', ...on(segments, 1, { part: 'second' }), outSec: 4 },
      { op: 'move', ...on(segments, 1, { part: 'first' }), after: on(segments, 0) });

    expect(order(result)).toEqual(['1-second', 2, 0, '1-first']);
    expect(lane(result)).toEqual([clip(CLIP_B, 3, 4), clip(CLIP_C, 0, 3, { volume: 0 }), clip(CLIP_A, 0, 4), clip(CLIP_B, 1, 3)]);
  });

  it('removes a clip, and one part of a split clip, without touching the original', () => {
    const segments = cut();
    const before = structuredClone(segments);

    const result = apply(segments,
      { op: 'split', ...on(segments, 0), atSec: 2 },
      { op: 'remove', ...on(segments, 0, { part: 'second' }) },
      { op: 'remove', ...on(segments, 2) });

    expect(lane(result)).toEqual([clip(CLIP_A, 0, 2), clip(CLIP_B, 1, 5)]);
    expect(result.removed.map(({ index, part }) => [index, part])).toEqual([[0, 'second'], [2, null]]);
    expect(segments).toEqual(before);
  });

  it.each([
    ['removes the last clip left', (s) => [0, 1, 2].map((i) => ({ op: 'remove', ...on(s, i) })), 'EMPTY_CUT', 'Edit 3 (remove): clip 3 is the last clip left, and a cut needs at least one.'],
    ['removes a clip twice', (s) => [{ op: 'remove', ...on(s, 1) }, { op: 'remove', ...on(s, 1) }], 'REMOVED_TARGET', 'Edit 2 (remove): clip 2 was removed by an earlier edit.'],
    ['edits a removed clip after good edits', (s) => [{ op: 'volume', ...on(s, 0), volume: 0 }, { op: 'remove', ...on(s, 1) }, { op: 'trim', ...on(s, 1), outSec: 4 }], 'REMOVED_TARGET', 'Edit 3 (trim): clip 2 was removed by an earlier edit.'],
    ['edits a removed part', (s) => [{ op: 'split', ...on(s, 1), atSec: 2 }, { op: 'remove', ...on(s, 1, { part: 'first' }) }, { op: 'volume', ...on(s, 1, { part: 'first' }), volume: 0 }], 'REMOVED_TARGET', 'Edit 3 (volume): clip 2, first part, was removed by an earlier edit.'],
    ['moves a clip after a removed one', (s) => [{ op: 'remove', ...on(s, 1) }, { op: 'move', ...on(s, 0), after: on(s, 1) }], 'REMOVED_TARGET', 'Edit 2 (move): clip 2 was removed by an earlier edit.'],
    ['removes a clip it does not have', (s) => [{ op: 'volume', ...on(s, 0), volume: 0 }, { op: 'remove', index: 9, fingerprint: on(s, 0).fingerprint }], 'UNKNOWN_TARGET', 'Edit 2 (remove): clip 10 is not a clip of this cut: its index and fingerprint do not match.'],
  ])('refuses an answer that %s, as a whole', (_what, edits, code, message) => {
    const segments = cut();
    expect(apply(segments, ...edits(segments))).toEqual({ refusal: { code, message } });
  });

  it('puts a clip behind a target that itself moved earlier', () => {
    const segments = cut();
    expect(order(apply(segments,
      { op: 'move', ...on(segments, 2), after: null },
      { op: 'move', ...on(segments, 1), after: on(segments, 2) }))).toEqual([2, 1, 0]);
  });

  it('cuts a clip where the editor would: on a frame, with its effects and fades on their own ends', () => {
    const segments = [clip(CLIP_A, 0, 4, { fadeInSec: 0.5, fadeOutSec: 0.5, wipeOut: { style: 'push' }, glitches: [{ style: 'dropout', atSec: 3 }] }), still];
    const result = apply(segments, { op: 'split', ...on(segments, 0), atSec: 2.01 });
    expect(lane(result).slice(0, 2)).toEqual([
      clip(CLIP_A, 0, 2, { fadeInSec: 0.5 }),
      clip(CLIP_A, 2, 4, { fadeOutSec: 0.5, wipeOut: { style: 'push' }, glitches: [{ style: 'dropout', atSec: 1 }] }),
    ]);
    // Nothing is stored as an explicit undefined, so the hash of the lane is that of its saved form.
    expect(Object.values(lane(result)[0])).not.toContain(undefined);
  });

  it('shrinks fades with a trimmed clip and changes a still by its length', () => {
    const segments = [clip(CLIP_A, 0, 4, { fadeInSec: 1, fadeOutSec: 1 }), still];
    expect(lane(apply(segments,
      { op: 'trim', ...on(segments, 0), outSec: 1 },
      { op: 'trim', ...on(segments, 1), durationSec: 5 },
      { op: 'fades', ...on(segments, 1), fadeInSec: 0.5 }))).toEqual([
      clip(CLIP_A, 0, 1, { fadeInSec: 0.5, fadeOutSec: 0.5 }),
      { ...still, durationSec: 5, fadeInSec: 0.5 },
    ]);
  });

  it('counts a field it does not know as content and keeps it', () => {
    const segments = [clip(CLIP_A, 0, 4, { grade: { lift: 0.2 } }), clip(CLIP_B, 0, 4)];
    expect(timelineFingerprint(segments[0])).not.toBe(timelineFingerprint(clip(CLIP_A, 0, 4)));
    expect(timelineFingerprint({ grade: { lift: 0.2 }, ...clip(CLIP_A, 0, 4) })).toBe(timelineFingerprint(segments[0]));
    expect(lane(apply(segments, { op: 'split', ...on(segments, 0), atSec: 2 })).map(({ grade }) => grade)).toEqual([{ lift: 0.2 }, { lift: 0.2 }, undefined]);
    const lanes = { segments, overlays: [], audio: { clipVolume: 1, tracks: [] } };
    expect(timelineLanesHash({ ...lanes, overlays: [{ later: true }] })).not.toBe(timelineLanesHash(lanes));
  });

  describe('refuses the whole proposal', () => {
    const segments = cut();
    const long = Array.from({ length: MAX_SEGMENTS }, () => clip(CLIP_A, 0, 4));
    it.each([
      ['a clip the cut does not have', segments, [{ op: 'volume', index: 7, fingerprint: timelineFingerprint(segments[0]), volume: 0 }], 'UNKNOWN_TARGET'],
      ['an index and fingerprint that disagree', segments, [{ op: 'volume', index: 1, fingerprint: timelineFingerprint(segments[0]), volume: 0 }], 'UNKNOWN_TARGET'],
      ['a part of a clip that is whole', segments, [{ op: 'volume', ...on(segments, 0, { part: 'first' }), volume: 0 }], 'UNKNOWN_TARGET'],
      ['a split clip without its part', segments, [{ op: 'split', ...on(segments, 0), atSec: 2 }, { op: 'volume', ...on(segments, 0), volume: 0 }], 'AMBIGUOUS_TARGET'],
      ['a split clip as an anchor without its part', segments, [{ op: 'split', ...on(segments, 0), atSec: 2 }, { op: 'move', ...on(segments, 2), after: on(segments, 0) }], 'AMBIGUOUS_TARGET'],
      ['a clip moved after itself', segments, [{ op: 'move', ...on(segments, 0), after: on(segments, 0) }], 'AMBIGUOUS_TARGET'],
      ['two edits of one kind on a clip', segments, [{ op: 'volume', ...on(segments, 0), volume: 0 }, { op: 'volume', ...on(segments, 0), volume: 1 }], 'DUPLICATE_OPERATION'],
      ['a second split of a clip', segments, [{ op: 'split', ...on(segments, 0), atSec: 2 }, { op: 'split', ...on(segments, 0, { part: 'first' }), atSec: 1 }], 'DUPLICATE_OPERATION'],
      ['more footage than the source has', segments, [{ op: 'trim', ...on(segments, 2), outSec: 6.5 }], 'SOURCE_TOO_SHORT'],
      ['a trim under one frame', segments, [{ op: 'trim', ...on(segments, 0), inSec: 3.99 }], 'TOO_SHORT'],
      ['an In after the Out', segments, [{ op: 'trim', ...on(segments, 0), inSec: 4.5 }], 'TOO_SHORT'],
      ['a split outside the clip', segments, [{ op: 'split', ...on(segments, 0), atSec: 4 }], 'CANNOT_SPLIT'],
      ['fades longer than the clip', segments, [{ op: 'fades', ...on(segments, 0), fadeInSec: 3, fadeOutSec: 2 }], 'FADES_TOO_LONG'],
      ['the sound of a still', [still], [{ op: 'volume', ...on([still], 0), volume: 0 }], 'UNSUPPORTED_EDIT'],
      ['a source trim of a still', [still], [{ op: 'trim', ...on([still], 0), inSec: 1 }], 'UNSUPPORTED_EDIT'],
      ['a still length for a clip', segments, [{ op: 'trim', ...on(segments, 0), durationSec: 1 }], 'UNSUPPORTED_EDIT'],
      ['one clip too many', long, [{ op: 'split', ...on(long, 0), atSec: 2 }], 'TOO_MANY_CLIPS'],
      ['edits that change nothing', segments, [{ op: 'volume', ...on(segments, 0), volume: 1 }, { op: 'move', ...on(segments, 1), after: on(segments, 0) }], 'NO_CHANGE'],
    ])('for %s', (_what, base, operations, code) => {
      const result = applyTimelineOperations(base, operations, metaFor);
      expect(result).toEqual({ refusal: { code, message: expect.any(String) } });
    });

    it('when a later edit fails, naming that edit', () => {
      const { refusal, items } = apply(segments, { op: 'volume', ...on(segments, 0), volume: 0 }, { op: 'trim', ...on(segments, 2), outSec: 60 });
      expect(items).toBeUndefined();
      expect(refusal.message).toBe('Edit 2 (trim): clip 3 needs its source up to 60 s, and the source ends at 6 s.');
    });
  });

  it('lets a clip whose source length is unknown only get shorter', () => {
    const segments = [clip(UNKNOWN_LENGTH, 1, 4), clip(CLIP_A, 0, 4)];
    expect(lane(apply(segments, { op: 'trim', ...on(segments, 0), inSec: 2 }))[0]).toEqual(clip(UNKNOWN_LENGTH, 2, 4));
    for (const edit of [{ inSec: 0 }, { outSec: 5 }]) {
      expect(apply(segments, { op: 'trim', ...on(segments, 0), ...edit }).refusal.code).toBe('SOURCE_TOO_SHORT');
    }
  });

  it('edits a clip as it plays when its saved trim outlasts the source', () => {
    const segments = [clip(CLIP_C, 0, 9, { fadeOutSec: 1 }), clip(CLIP_A, 0, 4)];
    expect(lane(apply(segments, { op: 'trim', ...on(segments, 0), inSec: 2 }))[0]).toEqual(clip(CLIP_C, 2, 6, { fadeOutSec: 1 }));
  });
});

describe('timelineProposalAnswerSchema', () => {
  const target = { index: 0, fingerprint: 'abcdef012345' };
  const accepts = (operation, over = {}) => timelineProposalAnswerSchema.safeParse({ reason: 'Tighter.', operations: [operation], ...over }).success;

  it('takes each allowlisted edit', () => {
    for (const operation of [
      { op: 'move', ...target, after: null },
      { op: 'move', ...target, part: 'second', after: { ...target, index: 1 } },
      { op: 'trim', ...target, inSec: 1 },
      { op: 'split', ...target, atSec: 1 },
      { op: 'remove', ...target, part: 'second' },
      { op: 'volume', ...target, volume: 0 },
      { op: 'fades', ...target, fadeOutSec: 0 },
    ]) expect(accepts(operation)).toBe(true);
  });

  it.each([
    ['an unknown edit', { op: 'delete', ...target }],
    ['a replacement take', { op: 'replace', ...target, clipId: CLIP_A }],
    ['an extra field', { op: 'volume', ...target, volume: 0, path: '/etc/hosts' }],
    ['a removal that names a file', { op: 'remove', ...target, clipId: CLIP_A }],
    ['an extra field on an anchor', { op: 'move', ...target, after: { ...target, url: 'https://example.com' } }],
    ['no fingerprint', { op: 'volume', index: 0, volume: 0 }],
    ['a trim without a value', { op: 'trim', ...target }],
    ['a volume over the limit', { op: 'volume', ...target, volume: 5 }],
    ['a number as text', { op: 'volume', ...target, volume: '1' }],
    ['a move without a place', { op: 'move', ...target }],
  ])('refuses %s', (_what, operation) => expect(accepts(operation)).toBe(false));

  it('refuses extra keys, a missing or long reason, and too many or no edits', () => {
    const edit = { op: 'volume', ...target, volume: 0 };
    expect(accepts(edit, { command: 'render' })).toBe(false);
    expect(accepts(edit, { reason: ' ' })).toBe(false);
    expect(accepts(edit, { reason: 'x'.repeat(2001) })).toBe(false);
    expect(accepts(edit, { operations: [] })).toBe(false);
    expect(accepts(edit, { operations: Array(41).fill(edit) })).toBe(false);
  });
});
