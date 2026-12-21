import { describe, expect, it } from 'vitest';
import {
  compileContinuity, continuityAffectedShots, continuityRangeIssues, continuitySideText, resolveShotBindings,
} from './continuityBindings.js';

describe('continuity binding ranges', () => {
  const original = {
    shotId: 'one', entityId: 'entity', range: { kind: 'through', shotId: 'three' },
    muted: true, fromSeconds: 1, override: { description: 'A lit lantern' },
  };
  const shotIds = ['one', 'two', 'three', 'four'];
  it('keeps local edits on the source shot while applying the entity throughout the range', () => {
    expect(resolveShotBindings([original], shotIds, 'one')).toEqual([original]);
    expect(resolveShotBindings([original], shotIds, 'three')).toEqual([
      { ...original, muted: false, override: null, fromSeconds: null },
    ]);
    expect(resolveShotBindings([original], shotIds, 'four')).toEqual([]);
  });
  it('prefers the most recent bound shot and ignores missing or reversed endpoints', () => {
    const local = { ...original, shotId: 'two', range: { kind: 'shot' } };
    expect(resolveShotBindings([local, original], shotIds, 'two')).toEqual([local]);
    expect(resolveShotBindings([original], ['one', 'two'], 'two')).toEqual([]);
    expect(resolveShotBindings([original], ['three', 'one', 'two'], 'two')).toEqual([]);
    expect(resolveShotBindings([original], shotIds, 'missing')).toEqual([]);
  });
});

describe('continuity range repairs, affected shots and sides', () => {
  const binding = (shotId, range, extra = {}) => ({ entityId: 'bag', shotId, range, muted: false, override: null, fromSeconds: null, ...extra });
  it('reports a missing start, a missing end and an end reordered before its start', () => {
    const bindings = [binding('gone', { kind: 'shot' }), binding('one', { kind: 'through', shotId: 'cut' }), binding('three', { kind: 'through', shotId: 'two' })];
    expect(continuityRangeIssues(bindings, ['one', 'two', 'three'])).toEqual([
      { entityId: 'bag', shotId: 'gone', reason: 'start-missing' },
      { entityId: 'bag', shotId: 'one', endShotId: 'cut', reason: 'end-missing' },
      { entityId: 'bag', shotId: 'three', endShotId: 'two', reason: 'end-before-start' },
    ]);
  });
  it('lists the shots an entity edit changes, leaving out muted ones', () => {
    const bindings = [binding('one', { kind: 'onward' }), binding('three', { kind: 'shot' }, { muted: true })];
    expect(continuityAffectedShots(bindings, ['one', 'two', 'three', 'four'], 'bag')).toEqual(['one', 'two', 'four']);
  });
  it('states an anatomical side for both views and keeps suggestions out of model input', () => {
    const entity = (id, extra) => ({ id, name: id, type: 'prop', description: 'Strap', dimensions: '', negatives: [], referenceImages: [], ...extra });
    const chips = compileContinuity({
      entities: [entity('bag', { side: { frame: 'anatomical', value: 'left' } }), entity('maybe', { status: 'suggested' })],
      bindings: [binding('one', { kind: 'shot' }), { ...binding('one', { kind: 'shot' }), entityId: 'maybe' }],
    });
    expect(chips.map(chip => chip.id)).toEqual(['bag']);
    expect(chips[0].text).toContain('screen right when the subject faces the camera, screen left when seen from behind');
    expect(chips[0].invariants[0].text).toContain("the subject's own left");
    expect(continuitySideText({ frame: 'screen', value: 'right' })).toBe('Side: screen right (frame direction, whichever way the subject faces).');
  });
});
