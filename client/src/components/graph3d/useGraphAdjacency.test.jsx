import { describe, it, expect } from 'vitest';
import { renderHook } from '@testing-library/react';
import useGraphAdjacency from './useGraphAdjacency';

const makeGraph = () => {
  const n1 = { id: 'n1', label: 'Alpha', brainType: 'ideas', type: 'fact', summary: 'first' };
  const n2 = { id: 'n2', label: 'Beta', brainType: 'goals', type: 'learning', summary: 'second' };
  const n3 = { id: 'n3', label: 'Gamma', brainType: 'people', type: 'decision', summary: 'third' };
  const simNodes = [n1, n2, n3];
  const simEdges = [
    { source: 'n1', target: 'n2', type: 'linked', linkType: 'applies-to', weight: 0.9 },
    { source: 'n3', target: 'n1', type: 'similar', linkType: undefined, weight: 0.45 },
    { source: 'n2', target: 'n3', type: 'shared_tag', linkType: undefined, weight: 0.7 },
  ];
  return {
    simNodes,
    simEdges,
    idMap: new Map(simNodes.map(n => [n.id, n]))
  };
};

describe('useGraphAdjacency', () => {
  it('returns null adjacentIds and empty arrays when graph or selectedId is missing', () => {
    const graph = makeGraph();

    const { result: noGraph } = renderHook(() => useGraphAdjacency(null, 'n1'));
    expect(noGraph.current.adjacentIds).toBeNull();
    expect(noGraph.current.connectedEdges).toEqual([]);
    expect(noGraph.current.connectedNodes).toEqual([]);

    const { result: noSelection } = renderHook(() => useGraphAdjacency(graph, null));
    expect(noSelection.current.adjacentIds).toBeNull();
    expect(noSelection.current.connectedEdges).toEqual([]);
    expect(noSelection.current.connectedNodes).toEqual([]);
  });

  it('derives bidirectional adjacentIds, connectedEdges, and connectedNodes with Brain and Memory fields', () => {
    const graph = makeGraph();
    const { result } = renderHook(() => useGraphAdjacency(graph, 'n1'));

    expect(Array.from(result.current.adjacentIds)).toEqual(['n2', 'n3']);
    expect(result.current.connectedEdges).toHaveLength(2);
    expect(result.current.connectedNodes).toEqual([
      {
        id: 'n2',
        label: 'Beta',
        brainType: 'goals',
        type: 'learning',
        summary: 'second',
        edgeKey: 'n1:n2:linked:applies-to',
        edgeType: 'linked',
        linkType: 'applies-to',
        weight: 0.9
      },
      {
        id: 'n3',
        label: 'Gamma',
        brainType: 'people',
        type: 'decision',
        summary: 'third',
        edgeKey: 'n3:n1:similar:undefined',
        edgeType: 'similar',
        linkType: undefined,
        weight: 0.45
      }
    ]);
  });

  it('skips connected nodes whose neighbor id is absent from graph.idMap', () => {
    const graph = makeGraph();
    graph.simEdges.push({ source: 'n1', target: 'missing', type: 'linked', linkType: 'related', weight: 1 });

    const { result } = renderHook(() => useGraphAdjacency(graph, 'n1'));
    expect(result.current.adjacentIds.has('missing')).toBe(true);
    expect(result.current.connectedEdges).toHaveLength(3);
    expect(result.current.connectedNodes.map(n => n.id)).toEqual(['n2', 'n3']);
  });

  it('keeps adjacentIds referentially stable when graph and selectedId do not change', () => {
    const graph = makeGraph();
    const { result, rerender } = renderHook(
      ({ g, id }) => useGraphAdjacency(g, id),
      { initialProps: { g: graph, id: 'n1' } }
    );

    const firstAdjacentIds = result.current.adjacentIds;
    rerender({ g: graph, id: 'n1' });
    expect(result.current.adjacentIds).toBe(firstAdjacentIds);

    rerender({ g: graph, id: 'n2' });
    expect(result.current.adjacentIds).not.toBe(firstAdjacentIds);
    expect(Array.from(result.current.adjacentIds)).toEqual(['n1', 'n3']);
  });
});
