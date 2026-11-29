// Scene-parity script for the shared Brain/Memory graph scene: its layout in two selection states plus hover, click, double-click, touch and missed-click delivery.
import { render } from '@testing-library/react';
import GraphScene from '../../components/graph3d/GraphScene';
import { canvasProps } from './harness.js';

const simNodes = [
  { id: 'n1', x: -3, y: 0, z: 0, importance: 0.2 },
  { id: 'n2', x: 0, y: 1, z: 0, importance: 0.9 },
  { id: 'n3', x: 3, y: -1, z: 1 },
];
const simEdges = [
  { source: 'n1', target: 'n2', type: 'similar', weight: 0.5, sourceNode: simNodes[0], targetNode: simNodes[1] },
  { source: 'n2', target: 'n3', type: 'linked', sourceNode: simNodes[1], targetNode: simNodes[2] },
];
const GRAPH = { simNodes, simEdges, idMap: new Map(simNodes.map((node) => [node.id, node])) };
const COLORS = { n1: '#ff0000', n2: '#00ff00', n3: '#0000ff' };
const EDGE_COLORS = { similar: '#3b82f6', linked: '#ffffff' };

/** Runs the script with `Canvas` (the host's canvas test double) and returns the record. */
export function runGraphScenario({ Canvas, canvases }) {
  const log = [];
  const pickRef = { current: null };
  const touchGestureRef = { current: false };
  const props = {
    graph: GRAPH,
    nodeColor: (node) => COLORS[node.id],
    edgeColor: (edge) => EDGE_COLORS[edge.type],
    edgeIntensity: (edge, dimmed) => (dimmed ? 0.05 : (edge.weight || 0.5)),
    onSelect: (node) => log.push(['select', node?.id ?? null]),
    onFocus: (node) => log.push(['focus', node.id]),
    onHover: (node, point) => log.push(['hover', node?.id ?? null, point ?? null]),
    pickRef,
    touchGestureRef,
  };
  const tree = (selectedId, adjacentIds) => (
    <Canvas camera={{ position: [0, 0, 20], fov: 50 }} frameloop="demand" dpr={[1, 1.5]} gl={{ antialias: true }}
      onPointerMissed={(event) => log.push(['canvasMissed', event.type])}>
      <GraphScene {...props} selectedId={selectedId} adjacentIds={adjacentIds} />
    </Canvas>
  );
  const view = render(tree(null, null));
  const canvas = canvases.at(-1);
  canvas.frame(1);
  const idle = canvas.record();
  const at = (id) => {
    const node = GRAPH.idMap.get(id);
    return canvas.project([node.x, node.y, node.z]);
  };
  const empty = { x: 200, y: 20 };

  canvas.pointer('pointermove', at('n1'));
  canvas.pointer('pointermove', at('n2'));
  canvas.pointer('pointermove', empty);
  canvas.tap(at('n3'));
  canvas.tap(empty);
  canvas.pointer('pointerdown', empty);
  canvas.pointer('pointermove', { x: empty.x + 30, y: empty.y });
  canvas.pointer('click', { x: empty.x + 30, y: empty.y });
  canvas.pointer('pointerdown', at('n1'));
  canvas.pointer('dblclick', at('n1'));
  const picks = [at('n2'), { x: at('n2').x + 6, y: at('n2').y + 6 }, empty].map((point) => pickRef.current?.(point)?.id ?? null);

  view.rerender(tree('n2', new Set(['n1', 'n3'])));
  canvas.frame(2);
  const selected = canvas.record();
  touchGestureRef.current = true;
  canvas.tap(at('n1'));
  view.unmount();
  return { canvas: canvasProps(canvas), idle, selected, events: log, picks, pickReleased: pickRef.current === null };
}
