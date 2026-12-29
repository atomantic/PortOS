import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route, useNavigate } from '../../lib/router/index.js';
import { BookMarked } from '../icons';
import toast from '../ui/Toast';
import SeriesRunPageShell from './SeriesRunPageShell';
import { MockEventSource, lastEventSource } from '../../test/mockEventSource';

const getPipelineSeries = vi.fn();

vi.mock('../../services/apiPipeline.js', () => ({
  getPipelineSeries: (...a) => getPipelineSeries(...a),
}));
vi.mock('../ui/Toast');

const TOASTS = {
  complete: (frame) => `Run ready — ${frame.count || 0} items`,
  noContent: 'Nothing to process yet',
  canceled: 'Run canceled',
  failed: 'Run failed',
  reconciled: 'Run finished — showing saved result',
  loadError: 'Failed to load run',
  startError: 'Failed to start run',
};

const EMPTY_STATES = {
  busy: 'Processing items…',
  noContent: 'No source content available.',
  initial: 'No run yet.',
};

const GENERATE_BUTTON = {
  buildLabel: 'Build now',
  rebuildLabel: 'Rebuild now',
  busyLabel: 'Building…',
  buildTitle: 'Build from scratch',
  rebuildTitle: 'Rebuild from current data',
};

function SwitchSeriesButton({ to }) {
  const navigate = useNavigate();
  return <button type="button" onClick={() => navigate(to)}>Switch series</button>;
}

function makeProps(overrides = {}) {
  return {
    fetchData: vi.fn().mockResolvedValue({ status: 'none', items: [] }),
    generate: vi.fn().mockResolvedValue({ runId: 'run-1' }),
    cancel: vi.fn().mockResolvedValue({ canceled: true }),
    fetchStatus: vi.fn().mockResolvedValue({ active: false }),
    sseUrl: (id) => `/sse/${id}`,
    hasContent: (d) => d?.status === 'complete' && (d?.items?.length || 0) > 0,
    icon: BookMarked,
    title: 'Test Runner',
    noun: 'test run',
    skeleton: { label: 'Loading test runner', cards: 3 },
    generateButton: GENERATE_BUTTON,
    toasts: TOASTS,
    staleMessage: 'Source changed — rebuild to refresh.',
    emptyStates: EMPTY_STATES,
    children: ({ data, seriesId }) => (
      <div data-testid="domain-content">{seriesId}: {data.items.join(', ')}</div>
    ),
    ...overrides,
  };
}

function renderShell(props, { initialEntry = '/pipeline/series/ser-1/test', switchTo } = {}) {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <Routes>
        <Route
          path="/pipeline/series/:seriesId/test"
          element={
            <>
              <SeriesRunPageShell {...props} />
              {switchTo ? <SwitchSeriesButton to={switchTo} /> : null}
            </>
          }
        />
        <Route path="/pipeline" element={<div>Pipeline index</div>} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  MockEventSource.reset();
  vi.stubGlobal('EventSource', MockEventSource);
  vi.clearAllMocks();
  getPipelineSeries.mockReset().mockResolvedValue({ id: 'ser-1', name: 'Example Series' });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('SeriesRunPageShell', () => {
  it('renders loading skeleton then header, back link, stale banner, and domain content', async () => {
    let resolveData;
    const fetchData = vi.fn().mockReturnValue(new Promise((r) => { resolveData = r; }));
    const props = makeProps({ fetchData });
    renderShell(props);

    expect(screen.getByLabelText('Loading test runner')).toBeInTheDocument();

    await act(async () => {
      resolveData({ status: 'complete', stale: true, items: ['alpha', 'beta'] });
    });

    expect(screen.getByText('Test Runner')).toBeInTheDocument();
    expect(screen.getByText('Example Series')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Series/ })).toHaveAttribute('href', '/pipeline/series/ser-1');
    expect(screen.getByText('Source changed — rebuild to refresh.')).toBeInTheDocument();
    expect(screen.getByTestId('domain-content')).toHaveTextContent('ser-1: alpha, beta');
  });

  it('redirects to /pipeline and toasts loadError when initial load fails', async () => {
    getPipelineSeries.mockRejectedValueOnce(new Error('Boom'));
    renderShell(makeProps());

    expect(await screen.findByText('Pipeline index')).toBeInTheDocument();
    expect(toast.error).toHaveBeenCalledWith('Boom');
  });

  it('renders initial, no-content, and busy empty states and hides stale banner when empty', async () => {
    const props = makeProps({
      fetchData: vi.fn().mockResolvedValue({ status: 'none', stale: true, items: [] }),
    });
    const { unmount } = renderShell(props);

    expect(await screen.findByText('No run yet.')).toBeInTheDocument();
    expect(screen.queryByText('Source changed — rebuild to refresh.')).toBeNull();
    unmount();

    const noContentProps = makeProps({
      fetchData: vi.fn().mockResolvedValue({ status: 'no-content', items: [] }),
    });
    const { unmount: unmount2 } = renderShell(noContentProps);
    expect(await screen.findByText('No source content available.')).toBeInTheDocument();
    unmount2();

    const busyProps = makeProps({
      fetchStatus: vi.fn().mockResolvedValue({ active: true }),
    });
    renderShell(busyProps);
    expect(await screen.findByText('Processing items…')).toBeInTheDocument();
  });

  it('supports forceOnGenerate independently from hasContent for completed empty runs', async () => {
    const user = userEvent.setup();
    const generateForced = vi.fn().mockResolvedValue({ runId: 'run-1' });
    const forcedProps = makeProps({
      fetchData: vi.fn().mockResolvedValue({ status: 'complete', items: [] }),
      forceOnGenerate: (d) => d?.status === 'complete',
      generate: generateForced,
    });
    const { unmount } = renderShell(forcedProps);

    const rebuildBtn = await screen.findByRole('button', { name: 'Rebuild now' });
    expect(rebuildBtn).toHaveAttribute('title', 'Rebuild from current data');
    await user.click(rebuildBtn);
    expect(generateForced).toHaveBeenCalledWith('ser-1', { force: true }, { silent: true });
    unmount();

    const generateUnforced = vi.fn().mockResolvedValue({ runId: 'run-2' });
    const unforcedProps = makeProps({
      fetchData: vi.fn().mockResolvedValue({ status: 'complete', items: [] }),
      generate: generateUnforced,
    });
    renderShell(unforcedProps);

    const buildBtn = await screen.findByRole('button', { name: 'Build now' });
    expect(buildBtn).toHaveAttribute('title', 'Build from scratch');
    await user.click(buildBtn);
    expect(generateUnforced).toHaveBeenCalledWith('ser-1', { force: false }, { silent: true });
  });

  it('invokes onBeforeGenerate before POST and opens SSE only after generate resolves', async () => {
    const user = userEvent.setup();
    const order = [];
    let resolveGenerate;
    const onBeforeGenerate = vi.fn(() => order.push('before'));
    const generate = vi.fn(() => {
      order.push('generate');
      return new Promise((r) => { resolveGenerate = r; });
    });

    renderShell(makeProps({ onBeforeGenerate, generate }));
    await user.click(await screen.findByRole('button', { name: 'Build now' }));

    expect(order).toEqual(['before', 'generate']);
    expect(screen.getByRole('button', { name: 'Building…' })).toBeDisabled();
    expect(MockEventSource.instances).toHaveLength(0);

    await act(async () => { resolveGenerate({ runId: 'run-42' }); });
    await waitFor(() => expect(MockEventSource.instances).toHaveLength(1));
    expect(lastEventSource().url).toBe('/sse/ser-1');
  });

  it('toasts startError and does not open SSE when generate rejects', async () => {
    const user = userEvent.setup();
    const generate = vi.fn().mockRejectedValue(new Error('Start failed'));
    renderShell(makeProps({ generate }));

    await user.click(await screen.findByRole('button', { name: 'Build now' }));

    await waitFor(() => expect(screen.getByRole('button', { name: 'Build now' })).toBeEnabled());
    expect(toast.error).toHaveBeenCalledWith('Start failed');
    expect(MockEventSource.instances).toHaveLength(0);
  });

  it('handles terminal complete, no-content, canceled, and error SSE frames with reload and toasts', async () => {
    const user = userEvent.setup();
    const fetchData = vi.fn()
      .mockResolvedValueOnce({ status: 'none', items: [] })
      .mockResolvedValueOnce({ status: 'complete', items: ['one'] })
      .mockResolvedValue({ status: 'no-content', items: [] });
    const generate = vi.fn()
      .mockResolvedValueOnce({ runId: 'run-1' })
      .mockResolvedValueOnce({ runId: 'run-2' })
      .mockResolvedValueOnce({ runId: 'run-3' })
      .mockResolvedValueOnce({ runId: 'run-4' });
    renderShell(makeProps({ fetchData, generate }));

    await user.click(await screen.findByRole('button', { name: 'Build now' }));
    await waitFor(() => expect(lastEventSource()).toBeDefined());

    await act(async () => { lastEventSource().emit({ type: 'complete', runId: 'run-1', count: 1 }); });

    expect(await screen.findByTestId('domain-content')).toHaveTextContent('ser-1: one');
    expect(toast.success).toHaveBeenCalledWith('Run ready — 1 items');

    // no-content completion warns
    await user.click(screen.getByRole('button', { name: 'Rebuild now' }));
    await waitFor(() => expect(MockEventSource.instances).toHaveLength(2));
    await act(async () => { lastEventSource().emit({ type: 'complete', runId: 'run-2', status: 'no-content' }); });
    expect(toast.warning).toHaveBeenCalledWith('Nothing to process yet');

    // canceled terminal frame
    await user.click(await screen.findByRole('button', { name: 'Build now' }));
    await waitFor(() => expect(MockEventSource.instances).toHaveLength(3));
    await act(async () => { lastEventSource().emit({ type: 'canceled', runId: 'run-3' }); });
    expect(toast.success).toHaveBeenCalledWith('Run canceled');

    // error terminal frame
    await user.click(await screen.findByRole('button', { name: 'Build now' }));
    await waitFor(() => expect(MockEventSource.instances).toHaveLength(4));
    await act(async () => { lastEventSource().emit({ type: 'error', runId: 'run-4', error: 'Worker crashed' }); });
    expect(toast.error).toHaveBeenCalledWith('Worker crashed');
  });

  it('reloads and toasts on reconciled completion when stream closes without a terminal frame', async () => {
    const fetchData = vi.fn()
      .mockResolvedValueOnce({ status: 'none', items: [] })
      .mockResolvedValueOnce({ status: 'complete', items: ['saved'] });
    const fetchStatus = vi.fn()
      .mockResolvedValueOnce({ active: true })
      .mockResolvedValueOnce({ active: false });
    renderShell(makeProps({ fetchData, fetchStatus }));

    await waitFor(() => expect(lastEventSource()).toBeDefined());
    await act(async () => { lastEventSource().fail(); });

    expect(await screen.findByTestId('domain-content')).toHaveTextContent('ser-1: saved');
    expect(toast.success).toHaveBeenCalledWith('Run finished — showing saved result');
  });

  it('drops a kickoff acknowledged after switching to another series', async () => {
    const user = userEvent.setup();
    let resolveGenerate;
    const generate = vi.fn().mockReturnValue(new Promise((r) => { resolveGenerate = r; }));
    const fetchData = vi.fn().mockImplementation((id) => Promise.resolve({
      status: 'complete',
      items: [`item-${id}`],
    }));
    getPipelineSeries.mockImplementation((id) => Promise.resolve({ id, name: `Series ${id}` }));

    renderShell(makeProps({ generate, fetchData }), { switchTo: '/pipeline/series/ser-2/test' });

    expect(await screen.findByTestId('domain-content')).toHaveTextContent('ser-1: item-ser-1');
    await user.click(screen.getByRole('button', { name: 'Rebuild now' }));
    await user.click(screen.getByRole('button', { name: 'Switch series' }));
    expect(await screen.findByTestId('domain-content')).toHaveTextContent('ser-2: item-ser-2');

    await act(async () => { resolveGenerate({ runId: 'stale-run' }); });

    expect(MockEventSource.instances).toHaveLength(0);
    expect(screen.getByTestId('domain-content')).toHaveTextContent('ser-2: item-ser-2');
  });
});
