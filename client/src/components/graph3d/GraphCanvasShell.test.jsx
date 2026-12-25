import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

let sceneElement = null;
vi.mock('../../lib/three/canvas.jsx', () => ({
  ThreeCanvas: ({ children, frameloop, ariaLabel }) => {
    sceneElement = children;
    return <canvas data-testid="graph-canvas" data-frameloop={frameloop} aria-label={ariaLabel} />;
  }
}));

import GraphCanvasShell from './GraphCanvasShell';

const GRAPH = {
  simNodes: [
    { id: 'n1', label: 'Alpha', x: 0, y: 0, z: 0 },
    { id: 'n2', label: 'Beta', x: 1, y: 0, z: 0 }
  ],
  simEdges: [{ source: 'n1', target: 'n2', type: 'linked', weight: 0.8 }],
  idMap: new Map([
    ['n1', { id: 'n1', label: 'Alpha', x: 0, y: 0, z: 0 }],
    ['n2', { id: 'n2', label: 'Beta', x: 1, y: 0, z: 0 }]
  ])
};

const baseProps = {
  graph: GRAPH,
  selectedId: null,
  adjacentIds: null,
  nodeColor: () => '#ffffff',
  edgeColor: () => '#3b82f6',
  edgeIntensity: () => 0.5,
  onSelect: vi.fn(),
  ariaLabel: 'Test graph'
};

const originalMatchMedia = window.matchMedia;
const originalInnerWidth = window.innerWidth;

beforeEach(() => {
  vi.clearAllMocks();
  sceneElement = null;
});

afterEach(() => {
  window.matchMedia = originalMatchMedia;
  window.innerWidth = originalInnerWidth;
});

describe('GraphCanvasShell', () => {
  it('renders a viewport-clamped container, respects reduced motion, and forwards scene props', () => {
    window.matchMedia = vi.fn(() => ({
      matches: true,
      addEventListener() {},
      removeEventListener() {}
    }));
    const onFocus = vi.fn();

    render(<GraphCanvasShell {...baseProps} onFocus={onFocus} selectedId="n1" />);

    const canvas = screen.getByTestId('graph-canvas');
    expect(canvas).toHaveAttribute('data-frameloop', 'demand');
    expect(canvas).toHaveAttribute('aria-label', 'Test graph');
    expect(canvas.parentElement.className).toMatch(/h-\[clamp\([^\]]*vh[^\]]*\)\]/);
    expect(sceneElement.props.graph).toBe(GRAPH);
    expect(sceneElement.props.selectedId).toBe('n1');
    expect(sceneElement.props.onFocus).toBe(onFocus);
    expect(sceneElement.props.reducedMotion).toBe(true);
  });

  it('renders emptyState when graph is null and loadingOverlay when supplied', () => {
    render(
      <GraphCanvasShell
        {...baseProps}
        graph={null}
        emptyState={<div>No matching nodes</div>}
        loadingOverlay={<div role="status">Loading neighborhood</div>}
      />
    );

    expect(screen.queryByTestId('graph-canvas')).not.toBeInTheDocument();
    expect(screen.getByText('No matching nodes')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Loading neighborhood');
  });

  it('keeps Clear selection and Escape clearing opt-in via onClearSelection', async () => {
    const user = userEvent.setup();
    const { rerender } = render(<GraphCanvasShell {...baseProps} selectedId="n1" />);

    expect(screen.queryByRole('button', { name: /clear selection/i })).not.toBeInTheDocument();
    await user.keyboard('{Escape}');

    const onClearSelection = vi.fn();
    rerender(
      <GraphCanvasShell {...baseProps} selectedId="n1" onClearSelection={onClearSelection} />
    );

    const clearBtn = screen.getByRole('button', { name: /clear selection/i });
    expect(clearBtn).toHaveClass('min-h-[44px]', 'pointer-fine:sm:min-h-[32px]');

    await user.click(clearBtn);
    expect(onClearSelection).toHaveBeenCalledTimes(1);

    await user.keyboard('{Escape}');
    expect(onClearSelection).toHaveBeenCalledTimes(2);
  });

  it('renders a collapsible roomy-viewport legend without blocking canvas drags', async () => {
    const user = userEvent.setup();
    render(<GraphCanvasShell {...baseProps} legend={<span>Edge key</span>} />);

    const legend = screen.getByTestId('graph-legend');
    const toggle = screen.getByRole('button', { name: /legend/i });

    expect(legend).toHaveClass('hidden', 'roomy-viewport:block');
    expect(legend.parentElement).toHaveClass('pointer-events-none');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggle).toHaveClass('roomy-viewport:hidden', 'pointer-events-auto', 'min-h-[44px]', 'pointer-fine:sm:min-h-[32px]');

    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(legend).not.toHaveClass('hidden');
  });

  it('renders a clamped pointer-coarse:hidden hover tooltip via renderTooltip', async () => {
    window.innerWidth = 375;
    render(
      <GraphCanvasShell
        {...baseProps}
        renderTooltip={(node) => <p>Tooltip: {node.label}</p>}
      />
    );

    await act(async () => {
      sceneElement.props.onHover(GRAPH.simNodes[0], { x: 360, y: 120 });
    });

    const tooltipText = screen.getByText('Tooltip: Alpha');
    const tooltip = tooltipText.closest('.fixed');
    expect(tooltip).toHaveClass('pointer-coarse:hidden', 'pointer-events-none');
    expect(tooltip.style.left).toBe('47px');
    expect(tooltip.style.maxWidth).toBe('320px');
  });
});
