import { describe, expect, it } from 'vitest';
import { exploreLineage, exploreTreeIndex, exploreTreeLayout, exploreTreeNeighbor } from './conceptExplorer.js';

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

describe('exploreTreeLayout and exploreTreeNeighbor', () => {
  const nodes = [
    { filename: 'root.png', parent: null },
    { filename: 'a.png', parent: 'root.png' },
    { filename: 'b.png', parent: 'root.png' },
    { filename: 'a1.png', parent: 'a.png' },
    { filename: 'a2.png', parent: 'a.png' },
    { filename: 'orphan.png', parent: 'gone.png' },
  ];

  it('gives each leaf a column, centres parents over their children and keeps a cut-off branch as its own root', () => {
    const layout = exploreTreeLayout(nodes);
    const at = Object.fromEntries(layout.cells.map((cell) => [cell.node.filename, [cell.x, cell.y]]));
    expect(at).toEqual({ 'a1.png': [0, 2], 'a2.png': [1, 2], 'a.png': [0.5, 1], 'b.png': [2, 1], 'root.png': [1.25, 0], 'orphan.png': [3, 0] });
    expect(layout).toMatchObject({ columns: 4, rows: 3 });
    expect(layout.edges.map((edge) => `${edge.from}>${edge.to}`)).toEqual(['a.png>a1.png', 'a.png>a2.png', 'root.png>a.png', 'root.png>b.png']);
  });

  it('moves up to the parent, down to the first child and across siblings, and stops at the edges', () => {
    const to = (focus, direction) => exploreTreeNeighbor(nodes, focus, direction)?.filename ?? null;
    expect([to('a.png', 'up'), to('a.png', 'down'), to('a.png', 'right'), to('a.png', 'left')]).toEqual(['root.png', 'a1.png', 'b.png', null]);
    expect([to('root.png', 'up'), to('root.png', 'right'), to('a2.png', 'down'), to('missing.png', 'up')]).toEqual([null, 'orphan.png', null, null]);
  });
});
