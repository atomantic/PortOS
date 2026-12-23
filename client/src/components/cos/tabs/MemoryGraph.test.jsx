import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, fireEvent, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

// The DOM test environment has no WebGL context, and none of the scene is under
// test here — this file covers the responsive chrome AROUND the canvas (the
// scene itself is covered by graph3d/GraphScene.parity.test.jsx). The stub
// drops `children` from the render but *captures* the element so a test can
// reach GraphScene's callbacks (the only way to open the hover tooltip, or
// stand in for a screen-space pick, without a raycast). Rendered as an actual
// <canvas> tag (not a <div>) so the wrapper's `isCanvasGesture` check —
// `e.target.tagName === 'CANVAS'` — passes for the touch-tap test below,
// matching what ThreeCanvas really mounts.
let sceneElement = null;
vi.mock('../../../lib/three/canvas.jsx', () => ({
  ThreeCanvas: ({ children, frameloop }) => {
    sceneElement = children;
    return <canvas data-testid="graph-canvas" data-frameloop={frameloop} />;
  },
}));

vi.mock('../../../services/apiMemory.js', () => ({
  getMemoryGraph: vi.fn(),
  getMemory: vi.fn(),
}));

const socket = vi.hoisted(() => ({ on: vi.fn(), off: vi.fn(), emit: vi.fn() }));
vi.mock('../../../services/socket', () => ({ default: socket }));
const handlers = new Map();
const dispatch = async (event, payload) => {
  await act(async () => { for (const handler of handlers.get(event) || []) handler(payload); });
};

import { getMemoryGraph, getMemory } from '../../../services/apiMemory.js';
import MemoryGraph, { memoryEdgeColor, memoryEdgeIntensity } from './MemoryGraph';

const GRAPH = {
  nodes: [
    { id: 'n1', type: 'fact', category: 'general', summary: 'first', importance: 0.5 },
    { id: 'n2', type: 'learning', category: 'general', summary: 'second', importance: 0.5 },
  ],
  edges: [{ source: 'n1', target: 'n2', type: 'linked', weight: 0.9 }],
};

const renderGraph = async () => {
  render(<MemoryGraph />);
  // Settle the mount-effect fetch inside act (see src/test/setup.js).
  await act(async () => {});
};

// Open the tooltip the way a hovered node does — GraphScene is never mounted,
// so call the handler the component handed it.
const hoverNode = async (node, point) => {
  await act(async () => { sceneElement.props.onHover(node, point); });
};

const originalInnerWidth = window.innerWidth;
const originalMatchMedia = window.matchMedia;

beforeEach(() => {
  vi.clearAllMocks();
  handlers.clear();
  socket.on.mockImplementation((event, handler) => {
    if (!handlers.has(event)) handlers.set(event, new Set());
    handlers.get(event).add(handler);
  });
  socket.off.mockImplementation((event, handler) => handlers.get(event)?.delete(handler));
  sceneElement = null;
  getMemoryGraph.mockResolvedValue(GRAPH);
  getMemory.mockResolvedValue(null);
});

afterEach(() => {
  window.innerWidth = originalInnerWidth;
  window.matchMedia = originalMatchMedia;
});

describe('canvas sizing', () => {
  it('sizes the canvas relative to the viewport, not a fixed pixel height', async () => {
    await renderGraph();
    const shell = screen.getByTestId('graph-canvas').parentElement;
    // The regression guarded here is the old `style={{ height: '500px' }}`,
    // which overflowed a landscape phone and left no room to scroll past a
    // canvas that swallows drags. The exact clamp values are free to be tuned,
    // so only assert it is viewport-relative.
    expect(shell.style.height).toBe('');
    expect(shell.className).toMatch(/h-\[clamp\([^\]]*vh[^\]]*\)\]/);
  });
});

// The legend sits over the canvas and blankets a phone-sized graph, so on a
// small viewport it hides behind a toggle. It must stay reachable — the edge
// colours appear nowhere else in this tab — rather than be dropped.
describe('legend disclosure', () => {
  it('starts collapsed and expands when the mobile toggle is pressed', async () => {
    const user = userEvent.setup();
    await renderGraph();

    const toggle = screen.getByRole('button', { name: /legend/i });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    // `hidden` is the mobile-collapsed state — the panel stays in the DOM, and
    // `roomy-viewport:block` re-shows it on a roomy viewport regardless.
    expect(screen.getByTestId('graph-legend')).toHaveClass('hidden');

    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('graph-legend')).not.toHaveClass('hidden');
  });

  it('gates the auto-show on viewport height as well as width', async () => {
    await renderGraph();
    // A landscape phone is WIDER than `sm` but only ~390px tall, so a width-only
    // (`sm:`) gate force-shows the legend over a floored 240px canvas while
    // hiding the toggle — un-dismissable, in the exact case this targets.
    expect(screen.getByTestId('graph-legend')).toHaveClass('roomy-viewport:block');
    expect(screen.getByTestId('graph-legend')).not.toHaveClass('sm:block');
    expect(screen.getByRole('button', { name: /legend/i })).toHaveClass('roomy-viewport:hidden');
  });

  it('does not swallow the canvas drags underneath it', async () => {
    await renderGraph();
    // The legend's wrapper covers a corner of the canvas. It must not be
    // hit-testable, or it eats the orbit drags that pass through the panel —
    // pointer-events is inherited, so the wrapper carries the opt-out and only
    // the toggle opts back in.
    expect(screen.getByTestId('graph-legend').parentElement).toHaveClass('pointer-events-none');
    expect(screen.getByRole('button', { name: /legend/i })).toHaveClass('pointer-events-auto');
  });

  it('keeps the edge-colour key reachable when collapsed', async () => {
    await renderGraph();
    for (const label of ['linked', 'similar']) {
      expect(screen.getByText(label)).toBeInTheDocument();
    }
  });
});

describe('hover tooltip placement', () => {
  const tooltipOf = (node) => node.closest('.fixed');

  it('clamps against the right edge of a narrow viewport', async () => {
    window.innerWidth = 375;
    await renderGraph();
    // Unclamped this was `left: x + 12` = 372px on a 375px-wide screen, which
    // pushed a ~320px tooltip almost entirely off-screen.
    await hoverNode(GRAPH.nodes[0], { x: 360, y: 200 });

    const tooltip = tooltipOf(screen.getByText('first', { selector: 'p' }));
    // 375 - 320 (tooltip width) - 8 (gutter) = 47.
    expect(tooltip.style.left).toBe('47px');
    expect(tooltip.style.maxWidth).toBe('320px');
  });

  it('keeps the cursor offset when there is room, and floors the top edge', async () => {
    window.innerWidth = 1024;
    await renderGraph();
    await hoverNode(GRAPH.nodes[1], { x: 100, y: 4 });

    const tooltip = tooltipOf(screen.getByText('second', { selector: 'p' }));
    expect(tooltip.style.left).toBe('112px');
    // `y - 12` would be -8, floating the tooltip above the window.
    expect(tooltip.style.top).toBe('8px');
  });

  it('is suppressed on a coarse pointer rather than flashing under a finger', async () => {
    await renderGraph();
    await hoverNode(GRAPH.nodes[0], { x: 100, y: 100 });
    expect(tooltipOf(screen.getByText('first', { selector: 'p' }))).toHaveClass('pointer-coarse:hidden');
  });
});

// Ported from BrainGraph via the graph3d extraction (#6828) — before this,
// MemoryGraph never read the system preference at all, so the canvas always
// ran its render loop and OrbitControls kept inertia regardless.
describe('reduced motion', () => {
  it('reads the system preference and renders the canvas on demand', async () => {
    window.matchMedia = vi.fn(() => ({
      matches: true,
      addEventListener() {},
      removeEventListener() {}
    }));

    await renderGraph();

    expect(window.matchMedia).toHaveBeenCalledWith('(prefers-reduced-motion: reduce)');
    expect(screen.getByTestId('graph-canvas')).toHaveAttribute('data-frameloop', 'demand');
  });
});

// Ported from BrainGraph via the graph3d extraction (#6828) — before this,
// MemoryGraph had no touch-pick wiring at all: a finger tap never selected a
// node because the raw mesh raycast needs a hit on a ~10px sphere.
describe('touch tap-to-select', () => {
  it('selects the node the wrapper-owned screen-space pick resolves to', async () => {
    await renderGraph();
    const canvas = screen.getByTestId('graph-canvas');

    // GraphScene never mounts in this suite (see the ThreeCanvas mock above), so
    // its own pickRef effect (a real screen-space projection) never runs —
    // stand in for it exactly as the scene would, via the same ref MemoryGraph
    // handed it as a prop.
    sceneElement.props.pickRef.current = () => GRAPH.nodes[1];

    fireEvent.pointerDown(canvas, { pointerType: 'touch', isPrimary: true, clientX: 50, clientY: 50 });
    fireEvent.pointerUp(canvas, { pointerType: 'touch', clientX: 52, clientY: 51 });
    await act(async () => {});

    const details = screen.getByRole('region', { name: 'Memory details' });
    expect(within(details).getByText('second')).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Select memory node' })).toHaveValue('n2');
  });
});

// Each page's edge callbacks preserve its own pre-extraction render (see
// GraphEdges' `edgeColor`/`edgeIntensity` params) — MemoryGraph's flat
// blue-linked/gray-everything-else, weight-scaled for BOTH edge kinds, unlike
// BrainGraph's flat intensity for "linked" (BrainGraph.test.jsx).
describe('edge appearance (graph3d extraction)', () => {
  it('colors only linked edges blue; everything else gray', () => {
    expect(memoryEdgeColor({ type: 'linked' })).toBe('#3b82f6');
    expect(memoryEdgeColor({ type: 'similar' })).toBe('#6b7280');
  });

  it('colors typed links by linkType and keeps related blue', () => {
    expect(memoryEdgeColor({ type: 'linked', linkType: 'related' })).toBe('#3b82f6');
    expect(memoryEdgeColor({ type: 'linked', linkType: 'contradicts' })).toBe('#ef4444');
    expect(memoryEdgeColor({ type: 'linked', linkType: 'supersedes' })).not.toBe('#3b82f6');
  });

  it('scales both edge kinds by weight, unlike BrainGraph\'s flat linked intensity', () => {
    expect(memoryEdgeIntensity({ type: 'linked', weight: 0.5 }, false)).toBeCloseTo(0.3);
    expect(memoryEdgeIntensity({ type: 'similar', weight: 0.5 }, false)).toBeCloseTo(0.15);
    expect(memoryEdgeIntensity({ type: 'linked', weight: 1 }, true)).toBe(0.06);
  });
});


describe('selection detail identity', () => {
  it('opens details from the keyboard-accessible picker and keeps focus while traversing and closing', async () => {
    const user = userEvent.setup();
    getMemoryGraph.mockResolvedValue({
      ...GRAPH,
      edges: [...GRAPH.edges, { ...GRAPH.edges[0], linkType: 'applies-to' }],
    });
    await renderGraph();
    const graph = screen.getByRole('region', { name: 'Memory relationship graph' });
    const picker = within(graph).getByRole('combobox', { name: 'Select memory node' });
    expect(within(picker).getByRole('option', { name: 'first' })).toBeInTheDocument();
    expect(within(picker).getByRole('option', { name: 'second' })).toBeInTheDocument();
    await user.tab();
    expect(picker).toHaveFocus();
    await user.selectOptions(picker, 'n1');
    const details = within(graph).getByRole('region', { name: 'Memory details' });
    const close = within(details).getByRole('button', { name: 'Close memory details' });
    expect(within(details).getByText('first')).toBeInTheDocument();
    expect(within(details).getByRole('button', { name: 'second applies-to' })).toBeInTheDocument();
    expect(close).toHaveAttribute('type', 'button');
    expect(close).toHaveClass('min-h-[44px]', 'min-w-[44px]');
    expect(sceneElement.props.selectedId).toBe('n1');

    await user.tab(); // Max memory nodes
    await user.tab(); // Re-layout
    await user.tab(); // Legend
    await user.tab(); // Close details
    await user.tab();
    expect(within(details).getByRole('button', { name: 'second linked' })).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(picker).toHaveValue('n2');
    expect(sceneElement.props.selectedId).toBe('n2');
    expect(details).toHaveFocus();
    expect(within(details).getByText('second')).toBeInTheDocument();
    expect(within(details).getAllByRole('button', { name: /^first / })).toHaveLength(2);
    expect(within(details).queryByRole('button', { name: /^second / })).not.toBeInTheDocument();
    await user.tab();
    expect(close).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(picker).toHaveFocus();
    expect(picker).toHaveValue('');
    expect(details).not.toBeInTheDocument();
  });

  it('shows the new summary while detail is pending and ignores cleared late responses', async () => {
    let resolveNext;
    getMemory.mockResolvedValueOnce({ content: 'Alpha memory body', tags: ['alpha-tag'], createdAt: '2026-01-02' })
      .mockImplementationOnce(() => new Promise(resolve => { resolveNext = resolve; }));
    await renderGraph();
    await act(async () => { sceneElement.props.onSelect(GRAPH.nodes[0]); });
    expect(screen.getByText('Alpha memory body')).toBeInTheDocument();
    expect(screen.getByText('alpha-tag')).toBeInTheDocument();
    await act(async () => { sceneElement.props.onSelect(GRAPH.nodes[1]); });
    expect(screen.queryByText('Alpha memory body')).not.toBeInTheDocument();
    expect(screen.queryByText('alpha-tag')).not.toBeInTheDocument();
    expect(screen.queryByText(/Created:/)).not.toBeInTheDocument();
    expect(within(screen.getByRole('region', { name: 'Memory details' })).getByText('second')).toBeInTheDocument();
    await act(async () => { sceneElement.props.onSelect(null); });
    await act(async () => { resolveNext({ content: 'Late memory body' }); });
    expect(screen.queryByText('Late memory body')).not.toBeInTheDocument();
  });
});

describe('node limit and capped active count', () => {
  it('displays visible versus totalActive count when capped and refetches when limit changes', async () => {
    const user = userEvent.setup();
    getMemoryGraph.mockResolvedValue({ ...GRAPH, totalActive: 1240 });
    await renderGraph();

    expect(getMemoryGraph).toHaveBeenCalledWith(expect.objectContaining({ limit: 300, silent: true }));
    expect(screen.getByText(/2 of 1,240 active nodes · 1 connection/)).toBeInTheDocument();

    const limitSelect = screen.getByRole('combobox', { name: 'Max memory nodes' });
    expect(limitSelect).toHaveValue('300');

    getMemoryGraph.mockResolvedValue({ ...GRAPH, totalActive: 1240 });
    await user.selectOptions(limitSelect, '1000');

    expect(getMemoryGraph).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 1000, silent: true }));
  });
});

describe('live graph reconciliation', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('coalesces mutation bursts without replacing the canvas and clears retired selections', async () => {
    vi.useFakeTimers();
    getMemory.mockResolvedValue({ content: 'Original detail' });
    await renderGraph();
    await act(async () => { sceneElement.props.onSelect(GRAPH.nodes[0]); });
    expect(screen.getByText('Original detail')).toBeInTheDocument();
    const canvas = screen.getByTestId('graph-canvas');
    let resolveGraph;
    getMemoryGraph.mockImplementationOnce(() => new Promise(resolve => { resolveGraph = resolve; }))
      .mockResolvedValue({ nodes: [GRAPH.nodes[1]], edges: [], totalActive: 1 });
    getMemory.mockResolvedValue({ content: 'Remote detail' });
    await dispatch('cos:memory:updated', { id: 'n1' });
    expect(screen.getByText('Remote detail')).toBeInTheDocument();
    // Rapid burst across multiple memory socket events coalesces into a single fetch after 1,000 ms.
    expect(getMemoryGraph).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(getMemoryGraph).toHaveBeenCalledTimes(2);
    await act(async () => {
      for (let i = 0; i < 20; i++) for (const handler of handlers.get('cos:memory:deleted')) handler({ id: 'n1' });
    });
    expect(getMemoryGraph).toHaveBeenCalledTimes(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(getMemoryGraph).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('graph-canvas')).toBe(canvas);
    await act(async () => { resolveGraph(GRAPH); });
    expect(getMemoryGraph).toHaveBeenCalledTimes(3);
    expect(screen.getByText(/1 node · 0 connections/)).toBeInTheDocument();
    expect(screen.queryByText('Remote detail')).not.toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Select memory node' })).toHaveValue('');
    expect(screen.getByTestId('graph-canvas')).toBe(canvas);
    getMemoryGraph.mockResolvedValue({});
    await dispatch('cos:memory:updated', { id: 'n2' });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(screen.getByText(/Unable to refresh memory graph/)).toBeInTheDocument();
    expect(screen.getByTestId('graph-canvas')).toBe(canvas);
  });

  it('coalesces a rapid multi-event burst into one network fetch', async () => {
    vi.useFakeTimers();
    await renderGraph();
    expect(getMemoryGraph).toHaveBeenCalledTimes(1);

    await dispatch('cos:memory:created', { id: 'n3' });
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    await dispatch('cos:memory:updated', { id: 'n3' });
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    await dispatch('cos:memory:extracted', { id: 'n4' });
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    await dispatch('cos:memory:deleted', { id: 'n1' });

    // Still within the trailing coalesce window — no extra fetch yet.
    expect(getMemoryGraph).toHaveBeenCalledTimes(1);

    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(getMemoryGraph).toHaveBeenCalledTimes(2);
  });

  it('reconciles on reconnect and tab-show and disposes a pending graph read', async () => {
    vi.useFakeTimers();
    const view = render(<MemoryGraph />);
    await act(async () => {});
    getMemoryGraph.mockResolvedValue({ nodes: [GRAPH.nodes[0]], edges: [] });
    await dispatch('connect');
    expect(screen.getByText(/1 node · 0 connections/)).toBeInTheDocument();
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    const calls = getMemoryGraph.mock.calls.length;
    await dispatch('cos:memory:created', { id: 'n3' });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(getMemoryGraph).toHaveBeenCalledTimes(calls);
    visibility.mockReturnValue('visible');
    getMemoryGraph.mockResolvedValue(GRAPH);
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(screen.getByText(/2 nodes/)).toBeInTheDocument();
    visibility.mockRestore();
    let signal;
    let resolveLate;
    getMemoryGraph.mockImplementation(options => {
      signal = options.signal;
      return new Promise(resolve => { resolveLate = resolve; });
    });
    await dispatch('cos:memory:updated', { id: 'n1' });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    view.unmount();
    expect(signal.aborted).toBe(true);
    await act(async () => { resolveLate(GRAPH); });
    expect(handlers.get('cos:memory:updated').size).toBe(0);
  });
});
