import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from '../router/index.js';
import { __resetWebGLAvailableCache } from '../webglSupport.js';
import WorldViewer from '../../components/catalog/WorldViewer.jsx';
import GreyboxSceneViewer from '../../components/catalog/GreyboxSceneViewer.jsx';
import GraphCanvasShell from '../../components/graph3d/GraphCanvasShell.jsx';
import GoalsTreeView from '../../components/goals/GoalsTreeView.jsx';

const rendererCreated = vi.hoisted(() => vi.fn());
vi.mock('three', async (importOriginal) => {
  const actual = await importOriginal();
  class WebGLRenderer {
    constructor() {
      rendererCreated();
      throw new Error('WebGLRenderer should not be instantiated when WebGL is unavailable');
    }
  }
  return { ...actual, WebGLRenderer };
});

vi.mock('../../components/ui/Toast', () => ({
  default: Object.assign(() => {}, { error: () => {}, success: () => {} }),
}));
vi.mock('../../services/apiGoals.js', () => ({
  createGoal: vi.fn(),
  organizeGoals: vi.fn(),
}));
vi.mock('../../services/apiAppShell.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getSettings: vi.fn().mockResolvedValue({}),
}));
vi.mock('../../services/apiDefaultModel.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getActiveProvider: vi.fn().mockResolvedValue(null),
}));

const SAMPLE_SCENE = {
  source: 'spec',
  zones: [],
  parts: [{ id: 'p1', type: 'box', size: [2, 2, 2], position: [0, 1, 0], rotationDegrees: [0, 0, 0] }],
  landmarks: [],
  anchors: [],
  shots: [],
};

const SAMPLE_WORLD = {
  seed: 1,
  setting: 'outdoor',
  sets: [],
  paths: [],
};

const SAMPLE_GRAPH = {
  simNodes: [{ id: 'n1', label: 'Node A', x: 0, y: 0, z: 0 }],
  simEdges: [],
  idMap: new Map([['n1', { id: 'n1', label: 'Node A', x: 0, y: 0, z: 0 }]]),
};

const SAMPLE_GOALS = {
  flat: [{ id: 'g1', title: 'Example goal', category: 'mastery', horizon: 'lifetime', goalType: 'apex' }],
};

describe('no-WebGL fallback across non-avatar 3D viewers', () => {
  beforeEach(() => {
    rendererCreated.mockClear();
    __resetWebGLAvailableCache();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    __resetWebGLAvailableCache();
  });

  it('renders a visible fallback in WorldViewer when WebGL is unavailable', () => {
    render(<WorldViewer world={SAMPLE_WORLD} places={{}} />);
    expect(screen.getByTestId('webgl-unavailable-fallback')).toHaveAttribute('role', 'status');
    expect(screen.getByText(/3D view unavailable/i)).toBeInTheDocument();
    expect(rendererCreated).not.toHaveBeenCalled();
  });

  it('renders a visible fallback in GraphCanvasShell when WebGL is unavailable', () => {
    render(
      <GraphCanvasShell
        graph={SAMPLE_GRAPH}
        selectedId={null}
        adjacentIds={null}
        nodeColor={() => '#ffffff'}
        edgeColor={() => '#3b82f6'}
        edgeIntensity={() => 0.5}
        onSelect={() => {}}
        ariaLabel="Knowledge graph"
      />,
    );
    expect(screen.getByTestId('webgl-unavailable-fallback')).toHaveAttribute('role', 'status');
    expect(screen.getByText(/3D view unavailable/i)).toBeInTheDocument();
    expect(rendererCreated).not.toHaveBeenCalled();
  });

  it('renders a visible fallback in GoalsTreeView when WebGL is unavailable', async () => {
    await act(async () => {
      render(
        <MemoryRouter>
          <GoalsTreeView data={SAMPLE_GOALS} onRefresh={() => {}} />
        </MemoryRouter>,
      );
    });
    expect(screen.getByTestId('webgl-unavailable-fallback')).toHaveAttribute('role', 'status');
    expect(screen.getByText(/3D view unavailable/i)).toBeInTheDocument();
    expect(rendererCreated).not.toHaveBeenCalled();
  });

  it('renders a visible fallback in GreyboxSceneViewer when WebGL is unavailable', () => {
    render(<GreyboxSceneViewer Model={() => null} scene={SAMPLE_SCENE} />);
    expect(screen.getByTestId('webgl-unavailable-fallback')).toHaveAttribute('role', 'status');
    expect(screen.getByText(/3D view unavailable/i)).toBeInTheDocument();
    expect(rendererCreated).not.toHaveBeenCalled();
  });
});
