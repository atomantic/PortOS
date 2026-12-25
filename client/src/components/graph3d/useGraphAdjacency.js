import { useMemo } from 'react';

const EMPTY_ARRAY = [];

/**
 * Derives `adjacentIds`, `connectedEdges`, and `connectedNodes` for the
 * currently selected node in a 3D graph (`BrainGraph`, `MemoryGraph`).
 *
 * Each connected-node record preserves the neighbor node's fields plus the
 * incident edge metadata needed by both graph tabs (`edgeKey`, `edgeType`,
 * `linkType`, `weight`).
 */
export default function useGraphAdjacency(graph, selectedId) {
  return useMemo(() => {
    if (!selectedId || !graph) {
      return {
        adjacentIds: null,
        connectedEdges: EMPTY_ARRAY,
        connectedNodes: EMPTY_ARRAY
      };
    }

    const adjacentIds = new Set();
    const connectedEdges = [];
    for (const e of graph.simEdges) {
      if (e.source === selectedId) {
        adjacentIds.add(e.target);
        connectedEdges.push(e);
      } else if (e.target === selectedId) {
        adjacentIds.add(e.source);
        connectedEdges.push(e);
      }
    }

    const connectedNodes = connectedEdges
      .map(e => {
        const otherId = e.source === selectedId ? e.target : e.source;
        const node = graph.idMap.get(otherId);
        return node
          ? {
              ...node,
              edgeKey: `${e.source}:${e.target}:${e.type}:${e.linkType}`,
              edgeType: e.type,
              linkType: e.linkType,
              weight: e.weight
            }
          : null;
      })
      .filter(Boolean);

    return { adjacentIds, connectedEdges, connectedNodes };
  }, [graph, selectedId]);
}
