import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { StrictMode } from 'react';
import { render, screen, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

// The DOM test environment has no WebGL context, and none of the scene is under
// test here — this file covers the responsive chrome AROUND the canvas (the
// scene itself is covered by graph3d/GraphScene.parity.test.jsx). The stub
// deliberately drops `children` from the render but captures the element, so
// a test can reach GraphScene's callbacks.
let sceneElement = null;
vi.mock('../../../lib/three/canvas.jsx', () => ({
  ThreeCanvas: ({ children, frameloop }) => {
    sceneElement = children;
    return <div data-testid="graph-canvas" data-frameloop={frameloop} />;
  },
}));

// Brain-type badges grade their category hex against the ACTIVE theme mode, so
// the mode has to be steerable per test. The real provider runs a settings
// fetch on mount, which this suite has no business exercising.
const { themeMode } = vi.hoisted(() => ({ themeMode: { current: 'night' } }));
vi.mock('../../ThemeContext', () => ({
  useThemeContext: () => ({ theme: { mode: themeMode.current } }),
}));

vi.mock('../../../services/apiBrain.js', () => ({
  getBrainGraph: vi.fn(),
  getBrainGraphSearchIndex: vi.fn(),
  getEmbeddingsStatus: vi.fn(),
  syncBrainData: vi.fn(),
  getBrainPerson: vi.fn(),
  getBrainProject: vi.fn(),
  getBrainIdea: vi.fn(),
  getBrainAdminItem: vi.fn(),
  getBrainMemory: vi.fn(),
  getBrainGoal: vi.fn(),
  getBrainJournalEntry: vi.fn(),
}));
vi.mock('../../../services/apiSongbook.js', () => ({
  getSong: vi.fn(),
}));
vi.mock('../../../services/apiBrainThreads.js', () => ({
  getThread: vi.fn(),
}));

import {
  getBrainGraph,
  getBrainGraphSearchIndex,
  getEmbeddingsStatus,
  getBrainPerson,
  getBrainProject,
  getBrainIdea,
  getBrainAdminItem,
  getBrainMemory,
  getBrainGoal,
  getBrainJournalEntry,
  syncBrainData,
} from '../../../services/apiBrain.js';
import { getSong } from '../../../services/apiSongbook.js';
import { chipColors, parseColor } from '../../../lib/chipContrast';
import { BRAIN_TYPE_HEX } from '../constants';
import BrainGraph, { recordBody, brainEdgeColor, brainEdgeIntensity } from './BrainGraph';

const GRAPH = {
  hasEmbeddings: true,
  nodes: [
    { id: 'n1', label: 'Alpha', brainType: 'ideas', importance: 0.5, summary: 'first' },
    { id: 'n2', label: 'Beta', brainType: 'goals', importance: 0.5, summary: 'second' },
  ],
  edges: [{ source: 'n1', target: 'n2', type: 'linked', weight: 0.9 }],
};

const renderGraph = async () => {
  render(<BrainGraph />);
  // Settle the mount-effect fetches inside act (see src/test/setup.js).
  await act(async () => {});
};

const originalMatchMedia = window.matchMedia;

beforeEach(() => {
  vi.clearAllMocks();
  getBrainGraph.mockResolvedValue(GRAPH);
  getBrainGraphSearchIndex.mockResolvedValue({ nodes: [] });
  getEmbeddingsStatus.mockResolvedValue({ missing: 0, total: 2 });
  // Selecting a node calls its per-type getter and chains `.then` on the
  // result — a bare vi.fn() returns undefined and throws, so give every getter
  // a resolved default and let individual tests override the one they assert.
  for (const getter of [
    getBrainPerson, getBrainProject, getBrainIdea, getBrainAdminItem,
    getBrainMemory, getBrainGoal, getBrainJournalEntry, getSong,
  ]) getter.mockResolvedValue(null);
});

afterEach(() => {
  window.matchMedia = originalMatchMedia;
});

describe('overview loading outcomes', () => {
  it('keeps a failed read visible and retries once without reloading optional data', async () => {
    const user = userEvent.setup();
    let resolveRetry;
    getBrainGraph.mockRejectedValueOnce(new Error('Unavailable'))
      .mockImplementationOnce(() => new Promise(resolve => { resolveRetry = resolve; }));
    await renderGraph();

    expect(screen.getByRole('alert')).toHaveTextContent('Could not load the Brain graph');
    expect(screen.queryByText(/No brain entities/)).not.toBeInTheDocument();
    expect(getBrainGraph).toHaveBeenCalledWith({}, { silent: true });
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
    expect(getBrainGraph).toHaveBeenCalledTimes(2);
    await act(async () => { resolveRetry(GRAPH); });

    expect(screen.getByTestId('graph-canvas')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(getBrainGraphSearchIndex).toHaveBeenCalledTimes(1);
    expect(getEmbeddingsStatus).toHaveBeenCalledTimes(1);
  });

  it('shows the empty message only for a successful empty overview', async () => {
    getBrainGraph.mockResolvedValue({ nodes: [], edges: [] });
    await renderGraph();
    expect(screen.getByText(/No brain entities to graph/)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
  });

  it('renders the overview while optional reads are pending and preserves it when they reject', async () => {
    let rejectIndex, rejectStatus;
    getBrainGraphSearchIndex.mockImplementation(() => new Promise((_, reject) => { rejectIndex = reject; }));
    getEmbeddingsStatus.mockImplementation(() => new Promise((_, reject) => { rejectStatus = reject; }));
    await renderGraph();
    expect(screen.getByTestId('graph-canvas')).toBeInTheDocument();
    await act(async () => {
      rejectIndex(new Error('Unavailable'));
      rejectStatus(new Error('Unavailable'));
    });
    expect(screen.getByTestId('graph-canvas')).toBeInTheDocument();
    expect(screen.queryByText(/No brain entities/)).not.toBeInTheDocument();
  });

  it('shows a retryable search error instead of an empty index when the search read fails', async () => {
    const user = userEvent.setup();
    getBrainGraphSearchIndex
      .mockRejectedValueOnce(new Error('Unavailable'))
      .mockResolvedValueOnce({ nodes: [{ id: 'n1', label: 'Alpha', brainType: 'ideas' }] });
    await renderGraph();

    expect(screen.getByTestId('graph-canvas')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(/Search is unavailable/);
    await user.click(screen.getByRole('button', { name: 'Retry search' }));
    await act(async () => {});
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    await user.type(screen.getByPlaceholderText(/search memories/i), 'Alpha');
    expect(await screen.findByRole('option', { name: /Alpha/i })).toBeInTheDocument();
  });

  it('offers a retry instead of hiding the missing count when the embeddings status read fails', async () => {
    getEmbeddingsStatus
      .mockRejectedValueOnce(new Error('Unavailable'))
      .mockResolvedValueOnce({ missing: 3, total: 5 });
    await renderGraph();

    expect(screen.queryByRole('button', { name: /missing/ })).not.toBeInTheDocument();
    await act(async () => {
      screen.getByRole('button', { name: 'Retry status' }).click();
    });
    expect(screen.getByRole('button', { name: /3 missing/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry status' })).not.toBeInTheDocument();
  });

  it('treats a successful empty search index as no matches, not an error', async () => {
    const user = userEvent.setup();
    await renderGraph();
    await user.type(screen.getByPlaceholderText(/search memories/i), 'zzz');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry search' })).not.toBeInTheDocument();
  });

  it('drops an obsolete mount response after effect cleanup', async () => {
    let resolveObsolete;
    getBrainGraph.mockImplementationOnce(() => new Promise(resolve => { resolveObsolete = resolve; }))
      .mockResolvedValueOnce(GRAPH);
    render(<StrictMode><BrainGraph /></StrictMode>);
    await act(async () => {});
    expect(screen.getByTestId('graph-canvas')).toBeInTheDocument();
    await act(async () => { resolveObsolete({ nodes: [], edges: [] }); });
    expect(screen.getByTestId('graph-canvas')).toBeInTheDocument();
    expect(screen.queryByText(/No brain entities/)).not.toBeInTheDocument();
  });
});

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

// The scene appearance moved to the shared graph3d/GraphScene + GraphEdges
// (#6828) — these callbacks are what preserves BrainGraph's distinct render
// (a per-edge-type palette, and a flat intensity for "linked" edges) now that
// MemoryGraph's own flat blue/gray, weight-scaled palette runs through the
// same shared component. graphMotionSettings' own contract is pinned in
// graph3d/GraphScene.test.jsx, its new canonical home.
describe('edge appearance (graph3d extraction)', () => {
  it('colors each edge type from EDGE_COLORS, falling back to gray for an unknown type', () => {
    expect(brainEdgeColor({ type: 'similar' })).toBe('#3b82f6');
    expect(brainEdgeColor({ type: 'shared_tag' })).toBe('#f59e0b');
    expect(brainEdgeColor({ type: 'linked' })).toBe('#ffffff');
    expect(brainEdgeColor({ type: 'unknown' })).toBe('#6b7280');
  });

  it('holds linked edges at a flat intensity and defaults an unweighted similarity edge to 0.5', () => {
    expect(brainEdgeIntensity({ type: 'linked', weight: 0.1 }, false)).toBe(0.6);
    expect(brainEdgeIntensity({ type: 'similar', weight: undefined }, false)).toBeCloseTo(0.3 * 0.5);
    expect(brainEdgeIntensity({ type: 'similar', weight: 0.8 }, false)).toBeCloseTo(0.3 * 0.8);
    expect(brainEdgeIntensity({ type: 'linked' }, true)).toBe(0.06);
  });
});

// The legend is ten rows tall and sits over the canvas, which blankets a
// phone-sized graph — so on mobile it hides behind a toggle. It must stay
// reachable (the edge colours appear nowhere else) rather than be dropped.
describe('legend disclosure', () => {
  it('starts collapsed and expands when the mobile toggle is pressed', async () => {
    const user = userEvent.setup();
    await renderGraph();

    const toggle = screen.getByRole('button', { name: /legend/i });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    // `hidden` is the mobile-collapsed state — the panel stays in the DOM, and
    // `sm:block` re-shows it on desktop regardless of this flag.
    expect(screen.getByTestId('graph-legend')).toHaveClass('hidden');

    await user.click(toggle);

    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('graph-legend')).not.toHaveClass('hidden');
  });

  it('gates the auto-show on viewport height as well as width', async () => {
    await renderGraph();
    // A landscape phone is WIDER than `sm` but only ~390px tall, so a width-only
    // (`sm:`) gate force-showed the ~200px legend over a floored 240px canvas
    // while hiding the toggle — un-dismissable, in the exact case this targets.
    // `roomy-viewport` (index.css) is width AND height; a bare `sm:` regresses it.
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

  it('keeps the edge-colour key reachable — it appears nowhere else in the tab', async () => {
    await renderGraph();
    // The type colours are duplicated by the filter row, but similar/shared
    // tag/linked only exist here, so the mobile collapse must not drop them.
    for (const label of ['similar', 'shared tag', 'linked']) {
      expect(screen.getByText(label)).toBeInTheDocument();
    }
  });
});

describe('type filters', () => {
  it('shows a keyboard focus ring and toggles with Space', async () => {
    const user = userEvent.setup();
    await renderGraph();

    const checkbox = screen.getByRole('checkbox', { name: 'Ideas' });
    const swatch = checkbox.nextElementSibling;

    expect(checkbox).toHaveClass('peer', 'sr-only');
    expect(swatch).toHaveClass(
      'peer-focus-visible:ring-2',
      'peer-focus-visible:ring-port-accent',
      'peer-focus-visible:ring-offset-1',
      'peer-focus-visible:ring-offset-port-bg',
    );
    expect(swatch.className).not.toMatch(/(^|\s)ring-/);

    expect(checkbox).toBeChecked();
    checkbox.focus();
    await user.keyboard(' ');
    expect(checkbox).not.toBeChecked();
  });
});

describe('detail panel', () => {
  // Tapping a node needs a WebGL raycast, so reach the panel the way a user on
  // a phone can: search → focus a node → tap one of its connections. That also
  // leaves focusId != selectedNode, which is when "Explore" actually renders.
  const selectConnectedNode = async (user) => {
    await user.type(screen.getByPlaceholderText(/search memories/i), 'Alpha');
    await user.click(await screen.findByRole('option', { name: /Alpha/i }));
    await act(async () => {});
    await user.click(await screen.findByRole('button', { name: /Beta/ }));
    await act(async () => {});
  };

  it('keeps "Explore connections" above the unbounded record body', async () => {
    const user = userEvent.setup();
    getBrainGraphSearchIndex.mockResolvedValue({
      nodes: [{ id: 'n1', label: 'Alpha', brainType: 'ideas' }],
    });
    // A journal/memory body is unclamped `whitespace-pre-wrap` — it can run for
    // screens, so the touch stand-in for double-click must precede it.
    getBrainGoal.mockResolvedValue({ content: 'long body '.repeat(400) });
    await renderGraph();
    await selectConnectedNode(user);

    const explore = screen.getByRole('button', { name: /explore connections/i });
    const body = screen.getByText(/long body/);
    // DOCUMENT_POSITION_FOLLOWING === the body comes after the button.
    expect(explore.compareDocumentPosition(body) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  // `BRAIN_TYPE_HEX` is tuned for the near-black graph canvas, but this panel
  // follows the theme — `goals` #f97316 as verbatim text lands well under AA on
  // a day card. The AA math itself is `lib/chipContrast.test.js`'s job; what
  // this owns is that the badge is graded for the ACTIVE mode, not a fixed one.
  it.each(['day', 'night'])('grades the brain-type badge for the %s theme mode', async (mode) => {
    themeMode.current = mode;
    const user = userEvent.setup();
    getBrainGraphSearchIndex.mockResolvedValue({
      nodes: [{ id: 'n1', label: 'Alpha', brainType: 'ideas' }],
    });
    await renderGraph();
    await selectConnectedNode(user);

    // "Goals" also names a type-filter toggle in the header; only the detail
    // badge carries an inline ink.
    const badge = screen.getAllByText('Goals').find((el) => el.style.color);
    expect(badge, 'no brain-type badge carries a graded inline color').toBeDefined();
    const other = mode === 'day' ? 'night' : 'day';
    // parseColor on both sides: jsdom normalizes an inline `#rrggbb` to `rgb(…)`.
    expect(parseColor(badge.style.color))
      .toEqual(parseColor(chipColors(BRAIN_TYPE_HEX.goals, mode).color));
    expect(parseColor(badge.style.color))
      .not.toEqual(parseColor(chipColors(BRAIN_TYPE_HEX.goals, other).color));
    // The graded style is inline, so the badge must not also carry a theme
    // utility that `index.css` remaps with `!important`.
    expect(badge.className).not.toMatch(/(^|\s)(text-white|text-gray-\d00|border-port-border)(\s|$)/);
  });
});

describe('canvas sizing', () => {
  it('sizes the canvas relative to the viewport, not a fixed pixel height', async () => {
    await renderGraph();
    const shell = screen.getByTestId('graph-canvas').parentElement;
    // The regression guarded here is a fixed height (the old
    // `style={{ height: '500px' }}`), which overflowed a landscape phone and
    // left no room to scroll past a canvas that swallows drags. The exact
    // clamp values are free to be tuned, so only assert it's viewport-relative.
    expect(shell.style.height).toBe('');
    expect(shell.className).toMatch(/h-\[clamp\([^\]]*vh[^\]]*\)\]/);
  });
});

describe('recordBody (SongBook nodes, #4105)', () => {
  it('never returns a non-string field — a song\'s `content` is an object', () => {
    // Rendering `{ format, text }` into the panel throws "Objects are not valid
    // as a React child", so the chain must type-check every candidate rather
    // than `||` its way into the sheet body.
    const song = { title: 'Example Song', content: { format: 'chordpro', text: '[C]la' } };
    expect(recordBody(song)).toBe('');
    expect(recordBody({ ...song, artist: 'Placeholder Band' })).toBe('Placeholder Band');
    expect(recordBody({ ...song, artist: 'Placeholder Band', notes: 'Bridge needs work' }))
      .toBe('Placeholder Band');
  });

  it('still reads a string `content` (memories, journals) and prefers description', () => {
    expect(recordBody({ content: 'a good day' })).toBe('a good day');
    expect(recordBody({ description: 'goal blurb', notes: 'aside' })).toBe('goal blurb');
    expect(recordBody(null)).toBe('');
    expect(recordBody({})).toBe('');
  });
});


describe('selection detail identity', () => {
  it('removes previous body, tags and dates while another record loads or fails', async () => {
    let rejectNext;
    getBrainIdea.mockResolvedValue({ content: 'Alpha private body', tags: ['alpha-tag'], createdAt: '2026-01-02' });
    getBrainGoal.mockImplementation(() => new Promise((_resolve, reject) => { rejectNext = reject; }));
    await renderGraph();
    await act(async () => { sceneElement.props.onSelect(GRAPH.nodes[0]); });
    expect(screen.getByText('Alpha private body')).toBeInTheDocument();
    expect(screen.getByText('alpha-tag')).toBeInTheDocument();
    await act(async () => { sceneElement.props.onSelect(GRAPH.nodes[1]); });
    expect(screen.queryByText('Alpha private body')).not.toBeInTheDocument();
    expect(screen.queryByText('alpha-tag')).not.toBeInTheDocument();
    expect(screen.queryByText(/Created:/)).not.toBeInTheDocument();
    expect(screen.getByText('second')).toBeInTheDocument();
    await act(async () => { rejectNext(new Error('request failed')); });
    expect(screen.getByText('second')).toBeInTheDocument();
  });

  it('invalidates detail when the same id resolves to a different Brain type', async () => {
    const user = userEvent.setup();
    getBrainGraph.mockResolvedValueOnce(GRAPH).mockResolvedValue({
      ...GRAPH, nodes: [{ ...GRAPH.nodes[0], brainType: 'goals', summary: 'Goal summary' }], edges: [],
    });
    getBrainGraphSearchIndex.mockResolvedValue({ nodes: [GRAPH.nodes[0]] });
    getBrainIdea.mockResolvedValue({ content: 'Original idea body' });
    getBrainGoal.mockImplementation(() => new Promise(() => {}));
    await renderGraph();
    await act(async () => { sceneElement.props.onSelect(GRAPH.nodes[0]); });
    expect(screen.getByText('Original idea body')).toBeInTheDocument();
    await user.type(screen.getByPlaceholderText(/search memories/i), 'Alpha');
    await user.click(await screen.findByRole('option', { name: /Alpha/i }));
    expect(screen.queryByText('Original idea body')).not.toBeInTheDocument();
    expect(screen.getByText('Goal summary')).toBeInTheDocument();
  });

  it('discards a superseded late response after selection changes', async () => {
    let resolveIdea;
    getBrainIdea.mockImplementation(() => new Promise(resolve => { resolveIdea = resolve; }));
    getBrainGoal.mockResolvedValue({ content: 'Goal detail' });
    await renderGraph();
    await act(async () => { sceneElement.props.onSelect(GRAPH.nodes[0]); });
    await act(async () => { sceneElement.props.onSelect(GRAPH.nodes[1]); });
    expect(screen.getByText('Goal detail')).toBeInTheDocument();
    await act(async () => { resolveIdea({ content: 'Late idea detail' }); });
    expect(screen.queryByText('Late idea detail')).not.toBeInTheDocument();
    expect(screen.getByText('Goal detail')).toBeInTheDocument();
    await act(async () => { sceneElement.props.onSelect(null); });
    expect(screen.queryByText('Goal detail')).not.toBeInTheDocument();
  });
});

describe('neighborhood load ownership', () => {
  const hood = (id) => ({ ...GRAPH, nodes: [{ ...GRAPH.nodes[0], id, label: `Hood ${id}` }], edges: [] });
  const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };

  it('keeps the newer focus when an older neighborhood resolves last', async () => {
    const a = deferred();
    const b = deferred();
    await renderGraph();
    getBrainGraph.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
    await act(async () => { sceneElement.props.onFocus({ id: 'a', label: 'Node A' }); });
    await act(async () => { sceneElement.props.onFocus({ id: 'b', label: 'Node B' }); });
    await act(async () => { b.resolve(hood('b')); });
    await act(async () => { a.resolve(hood('a')); });
    expect(sceneElement.props.graph.simNodes.map(n => n.id)).toEqual(['b']);
    expect(screen.getByText('Node B')).toBeInTheDocument();
    expect(screen.queryByText('Node A')).not.toBeInTheDocument();
  });

  it('does not let a Sync reload overwrite a focus chosen during the sync', async () => {
    const sync = deferred();
    const reload = deferred();
    getBrainGraph.mockResolvedValueOnce({ ...GRAPH, hasEmbeddings: false });
    syncBrainData.mockReturnValue(sync.promise);
    const user = userEvent.setup();
    await renderGraph();
    await user.click(screen.getAllByRole('button', { name: /sync now/i })[0]);
    getBrainGraph.mockResolvedValueOnce(hood("b")).mockReturnValueOnce(reload.promise);
    await act(async () => { sceneElement.props.onFocus({ id: 'b', label: 'Node B' }); });
    await act(async () => { sync.resolve({ synced: 1, skipped: 0 }); });
    await act(async () => { reload.resolve(hood('stale')); });
    expect(sceneElement.props.graph.simNodes.map(n => n.id)).toEqual(['b']);
  });

  it('toasts and keeps the previous graph when a neighborhood load fails', async () => {
    await renderGraph();
    getBrainGraph.mockRejectedValueOnce(new Error('down'));
    await act(async () => { sceneElement.props.onFocus({ id: 'a', label: 'Node A' }); });
    expect(sceneElement.props.graph.simNodes.map(n => n.id)).toEqual(['n1', 'n2']);
  });
});

describe('partial graph reads', () => {
  it('offers a retry for similarity edges and clears the warning on recovery', async () => {
    getBrainGraph.mockResolvedValueOnce({ nodes: GRAPH.nodes, edges: [], edgesUnavailable: true });
    await renderGraph();
    expect(screen.getByText('Similarity edges could not be loaded.')).toBeInTheDocument();
    expect(screen.queryByText(/No embeddings found/)).toBeNull();
    expect(screen.getByTestId('graph-canvas')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(getBrainGraph).toHaveBeenCalledTimes(2);
    expect(screen.queryByText('Similarity edges could not be loaded.')).toBeNull();
  });

  it.each(['goals', 'journals'])('names unavailable %s while rendering the remaining nodes', async (type) => {
    const nodes = GRAPH.nodes.filter(node => node.brainType !== type);
    getBrainGraph.mockResolvedValueOnce({ ...GRAPH, nodes, edges: [], unavailable: [type] });
    getBrainGraphSearchIndex.mockResolvedValueOnce({ nodes, unavailable: [type] });
    await renderGraph();
    expect(screen.getByText(`Could not load graph nodes for ${type}.`)).toBeInTheDocument();
    expect(screen.getByText(`Search could not load ${type}.`)).toBeInTheDocument();
    expect(screen.getByTestId('graph-canvas')).toBeInTheDocument();
  });
});
