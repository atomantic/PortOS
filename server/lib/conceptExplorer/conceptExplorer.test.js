import { describe, expect, it } from 'vitest';
import { exploreLineage, exploreTreeIndex } from './conceptExplorer.js';

describe('exploreLineage', () => {
  it('reads a tag, and treats a missing or unknown-kind tag as never explored', () => {
    expect(exploreLineage({ explore: { kind: 'object', parent: ' a.png ', index: 1, variation: 'Worn.' } }))
      .toEqual({ kind: 'object', parent: 'a.png', round: null, index: 1, idea: null, note: null, variation: 'Worn.' });
    expect(exploreLineage({ explore: { kind: 'vehicle', parent: 'a.png' } })).toBeNull();
    expect(exploreLineage({})).toBeNull();
    expect(exploreLineage(null)).toBeNull();
  });
});

describe('exploreTreeIndex', () => {
  const nodes = [
    { filename: 'root.png', parent: null },
    { filename: 'a.png', parent: 'root.png' },
    { filename: 'b.png', parent: 'root.png' },
    { filename: 'a1.png', parent: 'a.png' },
    { filename: 'orphan.png', parent: 'deleted.png' },
  ];

  it('groups children in order and walks the path from the root to the focus', () => {
    const { children, path } = exploreTreeIndex(nodes, 'a1.png');
    expect(children.get('root.png').map(n => n.filename)).toEqual(['a.png', 'b.png']);
    expect(path.map(n => n.filename)).toEqual(['root.png', 'a.png', 'a1.png']);
    expect(children.has('deleted.png')).toBe(false);
  });

  it('stops at a missing parent and never loops on a cycle', () => {
    expect(exploreTreeIndex(nodes, 'orphan.png').path.map(n => n.filename)).toEqual(['orphan.png']);
    const loop = [{ filename: 'x.png', parent: 'y.png' }, { filename: 'y.png', parent: 'x.png' }];
    expect(exploreTreeIndex(loop, 'x.png').path).toHaveLength(2);
    expect(exploreTreeIndex(nodes, 'unknown.png').path).toEqual([]);
  });
});
