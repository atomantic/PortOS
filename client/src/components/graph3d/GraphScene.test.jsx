import { describe, it, expect, vi } from 'vitest';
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
