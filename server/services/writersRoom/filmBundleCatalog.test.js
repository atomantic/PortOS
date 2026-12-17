import { describe, expect, it } from 'vitest';
import { planFilmBundleCatalog } from './filmBundleCatalog.js';

const item = (id, name = 'Ada') => ({ id, type: 'character', name, payload: { description: 'Inventor' }, tags: ['blue'] });
const inputs = (resolvedById = [], nameCandidates = [], mediaById = []) => ({ resolvedById: new Map(resolvedById), nameCandidates: new Map(nameCandidates), mediaById: new Map(mediaById) });

describe('Film bundle Catalog identity preflight', () => {
  it('prefers canonical identity despite rename, old-name collision and newer reference', () => {
    const source = { ...item('old-id'), media: [{ kind: 'reference', sha256: 'a'.repeat(64) }] };
    const canonical = { ...item('canonical-id', 'Ada Revised'), payload: { description: 'Updated' } };
    const unrelated = item('other-id');
    const plan = planFilmBundleCatalog([source], inputs([['old-id', canonical]], [['old-id', [unrelated]]], [['canonical-id', [{ kind: 'reference', sha256: 'new-image' }]]]));
    expect(plan).toMatchObject([{ action: 'reuse', sourceId: 'old-id', targetId: 'canonical-id', metadataMismatch: true, referenceMismatch: true }]);
    expect(canonical).toEqual({ ...item('canonical-id', 'Ada Revised'), payload: { description: 'Updated' } });
    expect(unrelated).toEqual(item('other-id'));
    expect(planFilmBundleCatalog([source], inputs([['old-id', canonical]], [['old-id', [unrelated]]], [['canonical-id', [{ kind: 'reference', sha256: 'new-image' }]]]))).toEqual(plan);
    expect(planFilmBundleCatalog([source], inputs([['old-id', canonical]], [], [['canonical-id', [{ kind: 'reference', sha256: 'a'.repeat(64) }]]]))[0].referenceMismatch).toBe(false);
  });
  it('never equates an unrelated name with an unresolved ID', () => {
    expect(() => planFilmBundleCatalog([item('old-id')], inputs([], [['old-id', [item('other-id')]]]))).toThrow(/conflict/i);
    expect(planFilmBundleCatalog([item('old-id')], inputs())).toMatchObject([{ action: 'create', targetId: 'old-id' }]);
    expect(() => planFilmBundleCatalog([item('a'), item('b')], inputs())).toThrow(/conflict/i);
  });
  it('rejects a canonical match of a different type and duplicate source IDs', () => {
    expect(() => planFilmBundleCatalog([item('a')], inputs([['a', { ...item('b'), type: 'object' }]]))).toThrow(/conflict/i);
    expect(() => planFilmBundleCatalog([item('a'), item('a')], inputs())).toThrow(/invalid/i);
  });
});
