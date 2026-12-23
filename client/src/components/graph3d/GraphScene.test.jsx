import { describe, it, expect, vi } from 'vitest';
import { PerspectiveCamera, Vector3 } from 'three';
import { sceneFixture } from '../../test/sceneHostFixture.jsx';

// The one child GraphScene always renders (GraphEdges) is mocked to a
// call-counting spy: it doubles as "did GraphScene's function body run again",
// which is exactly what `memo` gates. The graph carries no nodes or edges.
const graphEdgesSpy = vi.hoisted(() => vi.fn(() => null));
vi.mock('./GraphEdges', () => ({ default: graphEdgesSpy }));
const orbitControlsSpy = vi.hoisted(() => vi.fn(() => null));
vi.mock('../../lib/three/controls.jsx', () => ({ OrbitControls: orbitControlsSpy }));

import GraphScene, { graphMotionSettings } from './GraphScene';

const EMPTY_GRAPH = { simNodes: [], simEdges: [], idMap: new Map() };

const baseProps = {
  graph: EMPTY_GRAPH,
  selectedId: null,
  adjacentIds: null,
  nodeColor: () => '#ffffff',
  edgeColor: () => '#ffffff',
  edgeIntensity: () => 1,
  onSelect: () => {},
  onHover: () => {},
  pickRef: { current: null },
  touchGestureRef: { current: false },
  reducedMotion: false
};

describe('GraphScene nodes', () => {
  const simNodes = [
    { id: 'n1', x: -3, y: 0, z: 0 },
    { id: 'n2', x: 0, y: 1, z: 0 },
    { id: 'n3', x: 3, y: -1, z: 1 },
  ];
  const graph = { simNodes, simEdges: [], idMap: new Map(simNodes.map((node) => [node.id, node])) };

  it('draws a mesh per node and delivers hover, select, focus and screen picks', async () => {
    const log = [];
    const pickRef = { current: null };
    const touchGestureRef = { current: false };
    const camera = new PerspectiveCamera(50, 2, 0.1, 200);
    camera.position.set(0, 0, 20);
    camera.updateMatrixWorld();
    const fixture = await sceneFixture(
      <GraphScene
        {...baseProps}
        graph={graph}
        pickRef={pickRef}
        touchGestureRef={touchGestureRef}
        onSelect={(node) => log.push(['select', node.id])}
        onFocus={(node) => log.push(['focus', node.id])}
        onHover={(node) => log.push(['hover', node?.id ?? null])}
      />,
      { camera },
    );
    expect(fixture.state().scene.children.filter((child) => child.isMesh).map((mesh) => mesh.position.toArray()))
      .toEqual(simNodes.map((node) => [node.x, node.y, node.z]));
    fixture.frame(1);
    const at = ({ x, y, z }) => {
      const point = new Vector3(x, y, z).project(camera);
      return { x: Math.round((point.x + 1) * 200), y: Math.round((1 - point.y) * 100) };
    };
    const tap = (point) => ['pointerdown', 'pointerup', 'click'].forEach((type) => fixture.pointer(type, point));

    fixture.pointer('pointermove', at(simNodes[1]));
    fixture.pointer('pointermove', { x: 200, y: 20 });
    tap(at(simNodes[2]));
    fixture.pointer('pointerdown', at(simNodes[0]));
    fixture.pointer('dblclick', at(simNodes[0]));
    expect(log.filter(([type]) => type !== 'hover')).toEqual([['select', 'n3'], ['focus', 'n1']]);
    expect(log.slice(0, 2)).toEqual([['hover', 'n2'], ['hover', null]]);
    expect(pickRef.current(at(simNodes[1])).id).toBe('n2');
    expect(pickRef.current({ x: 200, y: 20 })).toBeNull();

    // A touch gesture is the wrapper's to select, so the compatibility click does nothing.
    touchGestureRef.current = true;
    log.length = 0;
    tap(at(simNodes[2]));
    expect(log.filter(([type]) => type === 'select')).toEqual([]);

    await fixture.unmount();
    expect(pickRef.current).toBeNull();
  });
});

describe('GraphScene memoization (#4116)', () => {
  it('does not re-render when every prop stays referentially identical', async () => {
    const fixture = await sceneFixture(<GraphScene {...baseProps} />);
    expect(graphEdgesSpy).toHaveBeenCalledTimes(1);

    // Same underlying `baseProps` object spread again — exactly what the
    // owning page's hover-tracking `onPointerMove` does on every mouse move.
    await fixture.render(<GraphScene {...baseProps} />);
    expect(graphEdgesSpy).toHaveBeenCalledTimes(1);
    await fixture.unmount();
  });

  it('re-renders when a prop actually changes', async () => {
    const fixture = await sceneFixture(<GraphScene {...baseProps} />);
    expect(graphEdgesSpy).toHaveBeenCalledTimes(1);

    await fixture.render(<GraphScene {...baseProps} selectedId="n1" />);
    expect(graphEdgesSpy).toHaveBeenCalledTimes(2);
    await fixture.unmount();
  });
});

describe('reduced motion', () => {
  it('keeps OrbitControls inertia by default', async () => {
    const fixture = await sceneFixture(<GraphScene {...baseProps} />);
    expect(orbitControlsSpy.mock.calls.at(-1)[0].enableDamping).toBe(true);
    await fixture.unmount();
  });

  it('stops OrbitControls inertia when the user prefers reduced motion', async () => {
    const fixture = await sceneFixture(<GraphScene {...baseProps} reducedMotion />);
    expect(orbitControlsSpy.mock.calls.at(-1)[0].enableDamping).toBe(false);
    await fixture.unmount();
  });
});

describe('graphMotionSettings', () => {
  it('runs the canvas render loop on demand when motion is reduced', () => {
    expect(graphMotionSettings(true)).toEqual({ frameloop: 'demand' });
  });

  it('keeps the canvas animating for users without the preference', () => {
    expect(graphMotionSettings(false)).toEqual({ frameloop: 'always' });
  });
});
