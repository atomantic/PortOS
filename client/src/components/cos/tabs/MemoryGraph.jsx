import { useState, useMemo, useRef, useCallback } from 'react';
import { getMemoryGraph, getMemory } from '../../../services/apiMemory.js';
import { MEMORY_TYPES, MEMORY_TYPE_COLORS } from '../constants';
import { buildGraph } from '../../../lib/graphSimulation';
import GraphCanvasShell from '../../graph3d/GraphCanvasShell';
import useGraphAdjacency from '../../graph3d/useGraphAdjacency';
import BrailleSpinner from '../../BrailleSpinner';
import { useSocketResource } from '../../../hooks/useSocketResource';
import { formatCount, formatDateNumeric, formatPercent } from '../../../lib/formatters';

const TYPE_HEX = {
  fact: '#3b82f6',
  learning: '#22c55e',
  observation: '#a855f7',
  decision: '#f97316',
  preference: '#ec4899',
  context: '#6b7280'
};

// Scene-appearance callbacks handed to the shared graph3d/GraphScene.
// memoryEdgeColor/memoryEdgeIntensity are exported so the extraction's
// behavior split from BrainGraph's own per-edge-type palette and weight
// fallback is pinned directly (see MemoryGraph.test.jsx) — unlike BrainGraph,
// every edge kind here scales by weight (including "linked", which
// BrainGraph holds at a flat intensity). memoryNodeColor is a plain lookup
// with no distinct per-page behavior worth pinning, so it stays
// module-private.
const memoryNodeColor = (node) => TYPE_HEX[node.type] || '#6b7280';
// Typed links (#10493) get their own hue; an untyped/legacy 'related' link stays blue.
const LINK_TYPE_HEX = {
  supersedes: '#a855f7',
  contradicts: '#ef4444',
  'derived-from': '#f59e0b',
  'applies-to': '#10b981'
};
export const memoryEdgeColor = (edge) => (
  edge.type === 'linked' ? (LINK_TYPE_HEX[edge.linkType] || '#3b82f6') : '#6b7280'
);
export const memoryEdgeIntensity = (edge, dimmed) =>
  dimmed ? 0.06 : (edge.type === 'linked' ? 0.6 * edge.weight : 0.3 * edge.weight);

const MEMORY_EVENTS = ['cos:memory:created', 'cos:memory:updated', 'cos:memory:deleted'];
const GRAPH_LIMIT_OPTIONS = [100, 300, 500, 1000];
const DEFAULT_GRAPH_LIMIT = 300;
const GRAPH_SOCKET_COALESCE_MS = 1000;

// --- Outer component ---

export default function MemoryGraph() {
  const [nodeLimit, setNodeLimit] = useState(DEFAULT_GRAPH_LIMIT);
  const { data: graphData, loading, error, refetch } = useSocketResource(
    async ({ signal }) => {
      const result = await getMemoryGraph({ limit: nodeLimit, signal, silent: true });
      if (!Array.isArray(result?.nodes) || !Array.isArray(result?.edges)) throw new Error('Invalid memory graph response');
      return result;
    },
    { namespace: 'cos', events: MEMORY_EVENTS, resourceKey: nodeLimit, coalesceMs: GRAPH_SOCKET_COALESCE_MS }
  );
  const [selectedId, setSelectedId] = useState(null);
  const selectedNode = graphData?.nodes?.find(node => node.id === selectedId) || null;
  const nodePicker = useRef(null);
  const detailsPanel = useRef(null);
  const detail = useSocketResource(
    ({ signal }) => getMemory(selectedNode.id, { signal, silent: true }),
    {
      namespace: 'cos', events: MEMORY_EVENTS, resourceKey: selectedNode?.id,
      enabled: !!selectedNode, matchesEvent: payload => payload?.id === selectedNode?.id
    }
  );
  const fullMemory = detail.data;
  const [layoutKey, setLayoutKey] = useState(0);

  const graph = useMemo(() => {
    if (!graphData?.nodes?.length) return null;
    return buildGraph(graphData.nodes, graphData.edges);
  }, [graphData, layoutKey]);

  const { adjacentIds, connectedNodes } = useGraphAdjacency(graph, selectedNode?.id);

  // A null node clears the selection (an empty-space tap, or a touch pick
  // that landed on nothing — see useGraphCanvasInteraction); re-selecting the
  // current node toggles it off.
  const handleSelect = useCallback((node) => {
    setSelectedId(prev => (node && prev !== node.id ? node.id : null));
  }, []);

  if (loading) {
    return (
      <div className="flex items-center justify-center py-12">
        <BrailleSpinner text="Loading" />
      </div>
    );
  }

  if (error && !graphData) {
    return <div role="alert">Unable to load memory graph. <button onClick={refetch}>Retry</button></div>;
  }

  if (!graphData || !graphData.nodes?.length) {
    return (
      <div className="text-center py-12 text-gray-500">
        No memory graph data available. Add more memories to see relationships.
      </div>
    );
  }

  const totalActive = graphData.totalActive ?? graphData.nodes.length;

  return (
    <section aria-label="Memory relationship graph" className="space-y-3">
      {error && <div role="alert">Unable to refresh memory graph. <button onClick={refetch}>Retry</button></div>}
      {/* Stats bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 bg-port-card border border-port-border rounded-lg px-4 py-2">
        <span className="text-sm text-gray-400">
          {totalActive > graphData.nodes.length
            ? `${formatCount(graphData.nodes.length)} of ${formatCount(totalActive)} active nodes`
            : `${formatCount(graphData.nodes.length)} ${graphData.nodes.length === 1 ? 'node' : 'nodes'}`}
          {' · '}
          {formatCount(graphData.edges.length)} {graphData.edges.length === 1 ? 'connection' : 'connections'}
        </span>
        <div className="flex flex-wrap items-center gap-2">
          <select
            ref={nodePicker}
            aria-label="Select memory node"
            value={selectedNode?.id ?? ''}
            onChange={event => setSelectedId(event.target.value || null)}
            className="min-w-0 max-w-full sm:max-w-xs rounded-lg border border-port-border bg-port-bg px-3 py-1.5 text-sm text-white focus-visible:ring-2 focus-visible:ring-port-accent"
          >
            <option value="">Select memory node</option>
            {graphData.nodes.map(node => (
              <option key={node.id} value={node.id}>{node.summary || node.id}</option>
            ))}
          </select>
          <select
            aria-label="Max memory nodes"
            value={nodeLimit}
            onChange={event => setNodeLimit(Number(event.target.value))}
            className="rounded-lg border border-port-border bg-port-bg px-2.5 py-1.5 min-h-[36px] text-xs text-gray-300 focus-visible:ring-2 focus-visible:ring-port-accent"
          >
            {GRAPH_LIMIT_OPTIONS.map(limit => (
              <option key={limit} value={limit}>Top {formatCount(limit)}</option>
            ))}
          </select>
          <button
            onClick={() => { setSelectedId(null); setLayoutKey(k => k + 1); }}
            className="px-3 py-1.5 min-h-[36px] text-xs bg-port-border text-gray-400 hover:text-white rounded-lg transition-colors"
          >
            Re-layout
          </button>
        </div>
      </div>

      <GraphCanvasShell
        graph={graph}
        selectedId={selectedNode?.id}
        adjacentIds={adjacentIds}
        nodeColor={memoryNodeColor}
        edgeColor={memoryEdgeColor}
        edgeIntensity={memoryEdgeIntensity}
        onSelect={handleSelect}
        ariaLabel="Memory knowledge graph"
        legend={(
          <>
            {MEMORY_TYPES.map(t => (
              <div key={t} className="flex items-center gap-2">
                <span className="inline-block w-2.5 h-2.5 rounded-full" style={{ backgroundColor: TYPE_HEX[t] }} />
                <span className="text-gray-400">{t}</span>
              </div>
            ))}
            <div className="border-t border-port-border pt-1.5 mt-1.5 space-y-1">
              <div className="flex items-center gap-2">
                {/* Stays a fixed blue (not port-accent) to match GraphEdges' hardcoded
                    #3b82f6 three.js edge color below — theming just the legend would
                    desync it from the actual rendered edge color on non-blue themes. */}
                <span className="inline-block w-4 h-0 border-t border-blue-400" />
                <span className="text-gray-500">linked</span>
              </div>
              <div className="flex items-center gap-2">
                <span className="inline-block w-4 h-0 border-t border-gray-500" />
                <span className="text-gray-500">similar</span>
              </div>
            </div>
          </>
        )}
        renderTooltip={(node) => (
          <>
            <div className="flex items-center gap-2 mb-1">
              <span className={`px-1.5 py-0.5 text-[10px] rounded-full border ${MEMORY_TYPE_COLORS[node.type] || 'border-port-border text-gray-400'}`}>
                {node.type}
              </span>
              <span className="text-[10px] text-gray-500">{node.category}</span>
            </div>
            <p className="text-xs text-white leading-snug">{node.summary}</p>
            <p className="text-[10px] text-gray-500 mt-1">importance: {formatPercent((node.importance ?? 0.5) * 100, { decimals: 0 })}</p>
          </>
        )}
      />

      {/* Detail panel */}
      {selectedNode && (
        <section ref={detailsPanel} tabIndex={-1} aria-label="Memory details" className="bg-port-card border border-port-border rounded-lg p-4">
          <div className="flex items-start justify-between gap-3 mb-3">
            <div>
              <div className="flex items-center gap-2 mb-2">
                <span className={`px-2 py-1 text-xs rounded-full border ${MEMORY_TYPE_COLORS[selectedNode.type] || 'border-port-border text-gray-400'}`}>
                  {selectedNode.type}
                </span>
                <span className="text-xs text-gray-500">{selectedNode.category}</span>
                <span className="text-xs text-gray-500">importance: {formatPercent((selectedNode.importance ?? 0.5) * 100, { decimals: 0 })}</span>
              </div>
              {fullMemory ? (
                <div className="space-y-3">
                  <p className="text-sm text-white whitespace-pre-wrap">{fullMemory.content}</p>
                  {fullMemory.tags?.length > 0 && (
                    <div className="flex flex-wrap gap-1">
                      {fullMemory.tags.map(tag => (
                        <span key={tag} className="px-2 py-1 text-xs bg-port-border rounded text-gray-400">{tag}</span>
                      ))}
                    </div>
                  )}
                  <div className="text-xs text-gray-500 flex flex-wrap gap-3">
                    <span>Created: {formatDateNumeric(fullMemory.createdAt)}</span>
                    {fullMemory.accessCount > 0 && <span>Accessed: {fullMemory.accessCount}x</span>}
                    {fullMemory.confidence != null && <span>Confidence: {formatPercent(fullMemory.confidence * 100, { decimals: 0 })}</span>}
                  </div>
                </div>
              ) : (
                <p className="text-sm text-white">{selectedNode.summary}</p>
              )}
            </div>
            <button
              type="button"
              aria-label="Close memory details"
              onClick={() => { setSelectedId(null); nodePicker.current?.focus(); }}
              className="text-gray-500 hover:text-white transition-colors p-1 shrink-0 min-h-[44px] min-w-[44px]"
            >
              &times;
            </button>
          </div>
          {connectedNodes.length > 0 && (
            <div>
              <p className="text-xs text-gray-500 mb-2">
                {formatCount(connectedNodes.length)} {connectedNodes.length === 1 ? 'connection' : 'connections'}
              </p>
              <div className="space-y-1.5 max-h-48 overflow-y-auto">
                {connectedNodes.map(cn => (
                  <button
                    key={cn.edgeKey}
                    type="button"
                    onClick={() => {
                      setSelectedId(cn.id);
                      detailsPanel.current?.focus();
                    }}
                    className="w-full text-left flex items-center gap-2 px-2 py-1.5 rounded hover:bg-port-border/50 transition-colors"
                  >
                    <span className="inline-block w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: TYPE_HEX[cn.type] }} />
                    <span className="text-xs text-gray-300 truncate flex-1">{cn.summary}</span>
                    <span className="text-[10px] text-gray-600 shrink-0">
                      {cn.edgeType === 'linked' ? (cn.linkType && cn.linkType !== 'related' ? cn.linkType : 'linked') : `${formatPercent(cn.weight * 100, { decimals: 0 })}`}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </section>
      )}
    </section>
  );
}
