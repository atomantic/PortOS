import { describe, it, expect, vi, afterEach } from 'vitest';
import { buildGraph } from './graphSimulation';

function makeSyntheticGraph(nodeCount) {
  const nodes = Array.from({ length: nodeCount }, (_, i) => ({
    id: `n-${i}`,
    type: 'fact',
    category: 'general',
    summary: `Node ${i}`,
    importance: 0.5
  }));
  const edges = [];
  for (let i = 0; i < nodeCount; i++) {
    const target = (i + 7) % nodeCount;
    if (target !== i) {
      edges.push({ source: `n-${i}`, target: `n-${target}`, type: 'similar', weight: 0.85 });
    }
  }
  return { nodes, edges };
}

describe('graphSimulation (3D Barnes-Hut octree)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('handles empty and single-node graphs with the expected return shape', () => {
    const empty = buildGraph([], []);
    expect(empty.simNodes).toEqual([]);
    expect(empty.simEdges).toEqual([]);
    expect(empty.idMap.size).toBe(0);

    const single = buildGraph([{ id: 'only', type: 'fact' }], []);
    expect(single.simNodes).toHaveLength(1);
    expect(single.idMap.get('only')).toBe(single.simNodes[0]);
    expect(Number.isFinite(single.simNodes[0].x)).toBe(true);
    expect(Number.isFinite(single.simNodes[0].y)).toBe(true);
    expect(Number.isFinite(single.simNodes[0].z)).toBe(true);
  });

  it('separates coincident initial nodes into finite, non-overlapping 3D positions', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const rawNodes = Array.from({ length: 12 }, (_, i) => ({ id: `c-${i}` }));
    const { simNodes } = buildGraph(rawNodes, []);

    for (const n of simNodes) {
      expect(Number.isFinite(n.x)).toBe(true);
      expect(Number.isFinite(n.y)).toBe(true);
      expect(Number.isFinite(n.z)).toBe(true);
    }

    let minDist = Infinity;
    for (let i = 0; i < simNodes.length; i++) {
      for (let j = i + 1; j < simNodes.length; j++) {
        const d = Math.hypot(
          simNodes[i].x - simNodes[j].x,
          simNodes[i].y - simNodes[j].y,
          simNodes[i].z - simNodes[j].z
        );
        if (d < minDist) minDist = d;
      }
    }
    expect(minDist).toBeGreaterThan(0.5);
  });

  it('drops edges with missing endpoints and resolves valid sourceNode/targetNode references', () => {
    const { simNodes, simEdges, idMap } = buildGraph(
      [{ id: 'a' }, { id: 'b' }],
      [
        { source: 'a', target: 'b', type: 'linked', weight: 1 },
        { source: 'a', target: 'missing', type: 'linked', weight: 1 }
      ]
    );
    expect(simEdges).toHaveLength(1);
    expect(simEdges[0].sourceNode).toBe(idMap.get('a'));
    expect(simEdges[0].targetNode).toBe(idMap.get('b'));
    expect(simNodes).toHaveLength(2);
  });

  it('scales cleanly to 2,000 nodes with finite, non-overlapping positions well under quadratic baseline', () => {
    // Warm up JIT before timing under parallel test workers
    const warmup = makeSyntheticGraph(100);
    buildGraph(warmup.nodes, warmup.edges);

    const { nodes, edges } = makeSyntheticGraph(2000);
    const start = performance.now();
    const { simNodes, simEdges, idMap } = buildGraph(nodes, edges);
    const elapsedMs = performance.now() - start;

    expect(simNodes).toHaveLength(2000);
    expect(simEdges).toHaveLength(2000);
    expect(idMap.size).toBe(2000);
    expect(elapsedMs).toBeLessThan(1000);

    for (const n of simNodes) {
      expect(Number.isFinite(n.x)).toBe(true);
      expect(Number.isFinite(n.y)).toBe(true);
      expect(Number.isFinite(n.z)).toBe(true);
    }

    let minSampleDist = Infinity;
    for (let i = 0; i < 100; i++) {
      for (let j = i + 1; j < 100; j++) {
        const d = Math.hypot(
          simNodes[i].x - simNodes[j].x,
          simNodes[i].y - simNodes[j].y,
          simNodes[i].z - simNodes[j].z
        );
        if (d < minSampleDist) minSampleDist = d;
      }
    }
    expect(minSampleDist).toBeGreaterThan(0.5);
  });
});
