import { describe, expect, it } from 'vitest';
import { resolveShotBindings } from './continuityBindings.js';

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
