import { describe, expect, it } from 'vitest';
import {
  compileContinuity, continuityAffectedShots, continuityCoverageGaps, continuityRangeIssues, continuitySideText, resolveShotBindings,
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

describe('continuity coverage gaps within a scene', () => {
  const OFFICE = 'INT. DISPATCH OFFICE - DAY';
  const STREET = 'EXT. STREET - DAY';
  const entity = (name, type = 'prop', extra = {}) => ({ id: name, name, type, description: `${name} details`, ...extra });
  const bind = (entityId, shotId, endShotId, extra = {}) => ({
    entityId, shotId, range: endShotId === 'onward' ? { kind: 'onward' } : endShotId ? { kind: 'through', shotId: endShotId } : { kind: 'shot' },
    muted: false, override: null, fromSeconds: null, ...extra,
  });
  // `plan` is one [scene heading, shot count] pair per block; shots are named s1, s2, … in plan order.
  const gaps = (plan, bindings, entities = [entity('Parcel')]) => {
    const shotScenes = plan.flatMap(([heading, count]) => Array.from({ length: count }, () => heading));
    const shotIds = shotScenes.map((_, index) => `s${index + 1}`);
    const found = continuityCoverageGaps({ entities, bindings, shotIds, shotScenes });
    // Saving each reported range closes every gap and adds the entity to no other shot.
    const saved = found.reduce((rows, gap) => [
      ...rows.filter(row => row.entityId !== gap.entityId || row.shotId !== gap.shotId),
      { ...bind(gap.entityId, gap.shotId), ...rows.find(row => row.entityId === gap.entityId && row.shotId === gap.shotId),
        range: { kind: 'through', shotId: gap.endShotId } },
    ], bindings);
    expect(continuityCoverageGaps({ entities, bindings: saved, shotIds, shotScenes })).toEqual([]);
    for (const { id } of entities) {
      const missing = found.filter(gap => gap.entityId === id).flatMap(gap => gap.missingShotIds);
      const before = new Set([...continuityAffectedShots(bindings, shotIds, id), ...missing]);
      expect(continuityAffectedShots(saved, shotIds, id)).toEqual(shotIds.filter(shotId => before.has(shotId)));
    }
    return found;
  };
  const gap = (shotId, missingShotIds, entityId = 'Parcel') => ({ entityId, shotId, endShotId: missingShotIds.at(-1), missingShotIds });

  it('reports a range that ends mid-scene, and not one that ends with the scene or starts late in it', () => {
    expect(gaps([[OFFICE, 8], [STREET, 2]], [bind('Parcel', 's1', 's3')])).toEqual([gap('s1', ['s4', 's5', 's6', 's7', 's8'])]);
    expect(gaps([[OFFICE, 8], [STREET, 2]], [bind('Parcel', 's3', 's8')])).toEqual([]);
    expect(gaps([[OFFICE, 3], [STREET, 2]], [bind('Parcel', 's2', 'onward')])).toEqual([]);
  });

  it('reports a hole between covered shots, with one repair for the scene', () => {
    expect(gaps([[OFFICE, 5]], [bind('Parcel', 's1', 's2'), bind('Parcel', 's4', 's5')])).toEqual([gap('s1', ['s3'])]);
    expect(gaps([[OFFICE, 6]], [bind('Parcel', 's1'), bind('Parcel', 's3'), bind('Parcel', 's5')])).toEqual([gap('s1', ['s2', 's4', 's6'])]);
  });

  it('takes a mute as a decision about that shot only', () => {
    const muted = { muted: true };
    expect(gaps([[OFFICE, 3]], [bind('Parcel', 's1', 's2'), bind('Parcel', 's3', null, muted)])).toEqual([]);
    expect(gaps([[OFFICE, 4]], [bind('Parcel', 's1', 'onward'), bind('Parcel', 's3', null, muted)])).toEqual([]);
    expect(gaps([[OFFICE, 3]], [bind('Parcel', 's1', null, muted)])).toEqual([]);
    expect(gaps([[OFFICE, 4]], [bind('Parcel', 's1', 's2'), bind('Parcel', 's3', null, muted)])).toEqual([gap('s1', ['s4'])]);
  });

  it('treats a repeated heading as the same scene, also after a cutaway', () => {
    expect(gaps([[OFFICE, 2], ['Int. Dispatch Office — Day', 2]], [bind('Parcel', 's1', 's2')])).toEqual([gap('s1', ['s3', 's4'])]);
    // The repair starts after the cutaway, so the street shot never gains the parcel.
    expect(gaps([[OFFICE, 2], [STREET, 1], [OFFICE, 2]], [bind('Parcel', 's1', 's2')])).toEqual([gap('s4', ['s4', 's5'])]);
    expect(gaps([[OFFICE, 2], [STREET, 1], [OFFICE, 2]], [bind('Parcel', 's1', 's2'), bind('Parcel', 's4')])).toEqual([gap('s4', ['s5'])]);
    expect(gaps([[OFFICE, 2], ['INT. DISPATCH OFFICE - NIGHT', 2]], [bind('Parcel', 's1', 's2')])).toEqual([]);
  });

  it('reports nothing where the scene is unknown or the range no longer resolves', () => {
    expect(gaps([[null, 4]], [bind('Parcel', 's1')])).toEqual([]);
    expect(continuityCoverageGaps({ entities: [entity('Parcel')], bindings: [bind('Parcel', 's1')], shotIds: ['s1', 's2'] })).toEqual([]);
    expect(gaps([[OFFICE, 3]], [bind('Parcel', 's1', 'cut')])).toEqual([]);
  });

  it('checks accepted props and wardrobe only', () => {
    const cap = entity('Courier cap', 'rig_or_wardrobe');
    expect(gaps([[OFFICE, 2]], [bind('Courier cap', 's1')], [cap])).toEqual([gap('s1', ['s2'], 'Courier cap')]);
    for (const other of [entity('Window light', 'spatial_lock'), entity('Door open', 'state_transition'), entity('Guess', 'prop', { status: 'suggested' })]) {
      expect(gaps([[OFFICE, 2]], [bind(other.id, 's1')], [other])).toEqual([]);
    }
  });

  it('accepts a departure that a state transition naming the prop explains', () => {
    const parcel = entity('Brown parcel');
    const handed = entity('Handover', 'state_transition', { description: 'The clerk takes the parcel' });
    const rain = entity('Rain starts', 'state_transition');
    const held = bind('Brown parcel', 's1', 's2');
    expect(gaps([[OFFICE, 4]], [held, bind('Handover', 's2', 'onward', { fromSeconds: 2 })], [parcel, handed])).toEqual([]);
    expect(gaps([[OFFICE, 4]], [held, bind('Handover', 's3', 'onward')], [parcel, handed])).toEqual([]);
    // Unrelated, earlier, later, muted and merely suggested changes explain nothing.
    const tail = [gap('s1', ['s3', 's4'], 'Brown parcel')];
    expect(gaps([[OFFICE, 4]], [held, bind('Rain starts', 's2', 'onward')], [parcel, rain])).toEqual(tail);
    expect(gaps([[OFFICE, 4]], [held, bind('Handover', 's1', 'onward')], [parcel, handed])).toEqual(tail);
    expect(gaps([[OFFICE, 4]], [held, bind('Handover', 's2', 'onward', { muted: true })], [parcel, handed])).toEqual(tail);
    expect(gaps([[OFFICE, 4]], [held, bind('Handover', 's2', 'onward')], [parcel, { ...handed, status: 'suggested' }])).toEqual(tail);
    expect(gaps([[OFFICE, 4]], [held, bind('Handover', 's4', 'onward')], [parcel, handed])).toEqual([gap('s1', ['s3'], 'Brown parcel')]);
  });
});
