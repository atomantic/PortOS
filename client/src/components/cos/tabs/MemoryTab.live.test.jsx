import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from '../../../lib/router/index.js';

vi.mock('../../../services/apiAgents.js', () => ({
  getCosConfig: vi.fn(),
}));
vi.mock('../../../services/apiMemory.js', () => ({
  getMemories: vi.fn(),
  getMemoryStats: vi.fn(),
  getEmbeddingStatus: vi.fn(),
  getMemoryBackendStatus: vi.fn(),
  deleteMemory: vi.fn(),
  approveMemory: vi.fn(),
  updateMemory: vi.fn(),
  getMemory: vi.fn(),
  searchMemories: vi.fn(),
  getMemoryVersions: vi.fn(),
  getMemoryVersion: vi.fn(),
}));

const socket = vi.hoisted(() => ({ on: vi.fn(), off: vi.fn(), emit: vi.fn() }));
vi.mock('../../../services/socket', () => ({ default: socket }));
vi.mock('../../ui/Toast');
vi.mock('../../../hooks/useProviderModels', () => ({
  default: () => ({
    providers: [], availableModels: [], setSelectedProviderId: vi.fn(),
    setSelectedModel: vi.fn(), selectedProviderId: '', selectedModel: '',
  }),
}));
vi.mock('./MemoryTimeline', () => ({ default: () => null }));
vi.mock('./MemoryRunsUsedBy', () => ({ default: () => null }));
vi.mock('./MemoryGraph', () => ({ default: () => <p>Graph view</p> }));
vi.mock('../../ui/InlineConfirmRow', () => ({
  default: ({ question, confirmText, onConfirm, onCancel }) => (
    <div>
      <p>{question}</p>
      <button type="button" onClick={onConfirm}>{confirmText}</button>
      <button type="button" onClick={onCancel}>Cancel</button>
    </div>
  ),
}));

import {
  approveMemory,
  deleteMemory,
  getMemories,
  getMemory,
  getMemoryVersion,
  getMemoryVersions,
  getMemoryStats,
  getEmbeddingStatus,
  getMemoryBackendStatus,
  searchMemories,
} from '../../../services/apiMemory.js';
import { getCosConfig } from '../../../services/apiAgents.js';
import MemoryTab from './MemoryTab';

const handlers = new Map();
const dispatch = async (event, payload) => {
  await act(async () => { for (const handler of handlers.get(event) || []) handler(payload); });
};
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};
const pageOf = memories => ({ memories, total: memories.length });
const activeMemory = { id: 'synthetic-active', content: 'Original body', summary: 'Original summary', type: 'fact', status: 'active' };
const renderTab = (entry = '/cos/memory') => render(<MemoryRouter initialEntries={[entry]}>
  <Routes><Route path="/cos/memory/:agentId?" element={<MemoryTab />} /></Routes>
</MemoryRouter>);

const pending = {
  id: 'synthetic-pending-1',
  content: 'A synthetic pending memory',
  type: 'fact',
  status: 'pending_approval',
  createdAt: '2026-10-01T12:00:00.000Z',
};

beforeEach(() => {
  vi.clearAllMocks();
  handlers.clear();
  socket.on.mockImplementation((event, handler) => {
    if (!handlers.has(event)) handlers.set(event, new Set());
    handlers.get(event).add(handler);
  });
  socket.off.mockImplementation((event, handler) => handlers.get(event)?.delete(handler));
  getMemories.mockReset();
  getCosConfig.mockResolvedValue({});
  getMemory.mockResolvedValue({ ...activeMemory, version: 1 });
  getMemoryVersions.mockResolvedValue({ versions: [] });
  getMemories.mockResolvedValue(pageOf([]));
  getMemoryStats.mockResolvedValue({ active: 0, pendingApproval: 0 });
  getEmbeddingStatus.mockResolvedValue({ available: false });
  getMemoryBackendStatus.mockResolvedValue({ backend: 'postgres' });
});

describe('MemoryTab graph filters', () => {
  it('rereads the approval queue when a row is approved while Load more is in flight', async () => {
    const records = Array.from({ length: 73 }, (_, index) => ({
      ...pending, id: `synthetic-pending-${index}`, summary: `Pending ${index + 1}`,
    }));
    let live = records;
    const page = deferred();
    let held = false;
    getMemories.mockImplementation(async ({ status, offset = 0, limit }) => {
      if (!status) return pageOf([]);
      if (offset > 0 && !held) {
        held = true;
        await page.promise;
      }
      return { memories: live.slice(offset, offset + limit), total: live.length };
    });
    approveMemory.mockResolvedValue({ ...pending, status: 'active' });

    renderTab();
    await screen.findByText('Pending Approval (73)');
    fireEvent.click(screen.getByRole('button', { name: 'Load more pending (showing 50 of 73)' }));
    live = records.slice(1);
    fireEvent.click(screen.getByRole('button', { name: 'Approve memory: Pending 1' }));
    await waitFor(() => expect(approveMemory).toHaveBeenCalled());
    await act(async () => page.resolve());

    expect(await screen.findByText('Pending Approval (72)')).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Load more pending (showing 50 of 72)' })).toBeInTheDocument();
  });

  it('discards a Load more page that resolves after the source filter changed', async () => {
    const records = Array.from({ length: 73 }, (_, index) => ({
      ...pending, id: `synthetic-pending-${index}`, summary: `Pending ${index + 1}`,
    }));
    const stalePage = deferred();
    getMemories.mockImplementation(async ({ status, offset = 0, limit, appId }) => {
      if (!status) return pageOf([]);
      if (offset > 0) {
        await stalePage.promise;
        return { memories: records.slice(offset, offset + limit), total: records.length };
      }
      return appId === 'brain'
        ? { memories: [{ ...pending, id: 'synthetic-brain-1', summary: 'Brain pending' }], total: 1 }
        : { memories: records.slice(0, 50), total: records.length };
    });

    renderTab();
    await screen.findByText('Pending Approval (73)');
    fireEvent.click(screen.getByRole('button', { name: 'Load more pending (showing 50 of 73)' }));
    fireEvent.click(screen.getByRole('button', { name: 'Brain' }));
    await screen.findByText('Brain pending');
    await act(async () => stalePage.resolve());

    expect(screen.queryByText('Pending 51')).not.toBeInTheDocument();
    expect(screen.getByText('Pending Approval (1)')).toBeInTheDocument();
  });

  it('shows the true pending total and loads the rest of the approval queue', async () => {
    const records = Array.from({ length: 73 }, (_, index) => ({
      ...pending, id: `synthetic-pending-${index}`, summary: `Pending ${index + 1}`,
    }));
    getMemories.mockImplementation(async ({ status, offset = 0, limit }) => status
      ? { memories: records.slice(offset, offset + limit), total: records.length }
      : pageOf([]));

    renderTab();
    expect(await screen.findByText('Pending Approval (73)')).toBeInTheDocument();
    expect(screen.queryByText('Pending 51')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Load more pending (showing 50 of 73)' }));
    expect(await screen.findByText('Pending 73')).toBeInTheDocument();
    expect(screen.getByText('Pending Approval (73)')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Load more pending/ })).not.toBeInTheDocument();
  });

  it('hides list-only controls in graph mode and restores selections when returning', async () => {
    getMemories.mockResolvedValue(pageOf([activeMemory]));
    searchMemories.mockResolvedValue({ memories: [{ ...activeMemory, summary: 'Filtered summary' }] });
    renderTab();
    await screen.findAllByText('Original summary');
    fireEvent.click(screen.getByRole('button', { name: 'Brain' }));
    await waitFor(() => expect(getMemories).toHaveBeenCalledWith(
      expect.objectContaining({ appId: 'brain' }), expect.any(Object)
    ));

    fireEvent.click(screen.getByRole('button', { name: 'fact' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Search memories' }), { target: { value: 'saved query' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search', exact: true }));
    await screen.findByText('Filtered summary');
    expect(screen.getByRole('button', { name: 'fact' })).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(screen.getByRole('button', { name: 'Graph' }));
    expect(screen.queryByRole('textbox', { name: 'Search memories' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'fact' })).not.toBeInTheDocument();
    expect(screen.getByText('Pending approval source:')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Brain' })).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(screen.getByRole('button', { name: 'List' }));
    expect(screen.getByText('Source:')).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Search memories' })).toHaveValue('saved query');
    expect(screen.getByRole('button', { name: 'fact' })).toHaveAttribute('aria-pressed', 'true');
    await waitFor(() => expect(searchMemories).toHaveBeenLastCalledWith(
      'saved query', expect.objectContaining({ appId: 'brain', types: ['fact'] }), expect.any(Object)
    ));
  });

  it('keeps source selection scoped to pending approvals in graph mode', async () => {
    getMemories.mockImplementation(async params => ({ memories: params.appId === 'brain' ? [pending] : [] }));
    renderTab('/cos/memory?view=graph');
    await screen.findByText('Graph view');
    expect(screen.queryByRole('textbox', { name: 'Search memories' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'fact' })).not.toBeInTheDocument();
    expect(screen.getByText('Pending approval source:')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Brain' }));
    expect(await screen.findByText('A synthetic pending memory')).toBeInTheDocument();
    await waitFor(() => expect(getMemories).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'pending_approval', appId: 'brain' }), expect.any(Object)
    ));
  });
});

describe('MemoryTab browse pagination', () => {
  it('loads bounded pages past 100, reports totals, and resets on source, type and search changes', async () => {
    const records = Array.from({ length: 123 }, (_, index) => ({
      ...activeMemory, id: `synthetic-${index}`, summary: `Synthetic memory ${index + 1}`,
    }));
    getMemories.mockImplementation(async ({ status, offset, limit }) => status
      ? pageOf([])
      : { memories: records.slice(offset, offset + limit), total: records.length });

    renderTab();
    const loadMore = async (shown) => fireEvent.click(await screen.findByRole('button', {
      name: `Load more (showing ${shown} of 123)`,
    }));
    await loadMore(50);
    await loadMore(100);
    expect(await screen.findByText('Synthetic memory 123')).toBeInTheDocument();
    expect(screen.getByText('Synthetic memory 1')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Load more/ })).not.toBeInTheDocument();

    expect(getMemories.mock.calls.filter(([params]) => !params.status).map(([params]) => [params.offset, params.limit]))
      .toEqual([[0, 50], [50, 50], [100, 50]]);

    fireEvent.click(screen.getByRole('button', { name: 'Brain' }));
    await loadMore(50);
    await screen.findByText('Synthetic memory 100');
    fireEvent.click(screen.getByRole('button', { name: 'fact' }));
    await loadMore(50);
    await screen.findByText('Synthetic memory 100');

    searchMemories.mockResolvedValue(pageOf([{ ...activeMemory, summary: 'Synthetic search match' }]));
    fireEvent.change(screen.getByRole('textbox', { name: 'Search memories' }), { target: { value: 'synthetic query' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search', exact: true }));
    await screen.findByText('Synthetic search match');
    expect(searchMemories).toHaveBeenLastCalledWith(
      'synthetic query', { limit: 20, appId: 'brain', types: ['fact'] }, expect.any(Object)
    );

    fireEvent.click(screen.getByRole('button', { name: 'fact' }));
    await waitFor(() => expect(searchMemories).toHaveBeenLastCalledWith(
      'synthetic query', { limit: 20, appId: 'brain' }, expect.any(Object)
    ));
    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));
    expect(await screen.findByRole('button', { name: 'Load more (showing 50 of 123)' })).toBeInTheDocument();
    expect(screen.queryByText('Synthetic memory 100')).not.toBeInTheDocument();
  });
});

describe('MemoryTab accessible controls', () => {
  it('announces the current view and names the clear-search action', async () => {
    searchMemories.mockResolvedValue(pageOf([]));
    renderTab();
    const group = within(screen.getByRole('group', { name: 'Memory view' }));
    const list = group.getByRole('button', { name: 'List', pressed: true });
    const timeline = group.getByRole('button', { name: 'Timeline', pressed: false });
    const graph = group.getByRole('button', { name: 'Graph', pressed: false });
    for (const button of [list, timeline, graph]) expect(button).toHaveAttribute('type', 'button');
    fireEvent.click(timeline);
    expect(timeline).toHaveAttribute('aria-pressed', 'true');
    expect(list).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(graph);
    expect(graph).toHaveAttribute('aria-pressed', 'true');
    expect(timeline).toHaveAttribute('aria-pressed', 'false');
    await screen.findByText('Graph view');
    fireEvent.click(list);
    const search = screen.getByRole('textbox', { name: 'Search memories' });
    fireEvent.change(search, { target: { value: 'synthetic query' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    await screen.findByText('No memories found for this search');
    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));
    expect(search).toHaveValue('');
    await screen.findByText('No memories yet.');
  });

  it('distinguishes active records with the same summary', async () => {
    const records = ['example-a', 'example-b'].map(id => ({ ...activeMemory, id }));
    getMemories.mockImplementation(async params => pageOf(params.status ? [] : records));
    renderTab();
    await screen.findAllByText('Original summary');
    for (const { id } of records) {
      const snippet = `Original summary (${id})`;
      const group = screen.getByRole('group', { name: `Memory: ${snippet}` });
      expect(within(group).getByRole('button', { name: `Archive memory: ${snippet}` })).toBeVisible();
    }
  });

  it('names each pending action with its own memory summary or content', async () => {
    const second = { ...pending, id: 'synthetic-pending-2', summary: 'Another pending summary' };
    getMemories.mockImplementation(async params => pageOf(params.status ? [pending, second] : []));
    renderTab();
    await screen.findByText('Pending Approval (2)');
    for (const action of ['Edit before approving', 'Approve memory', 'Reject memory']) {
      expect(screen.getByRole('button', { name: `${action}: A synthetic pending memory` })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: `${action}: Another pending summary` })).toBeInTheDocument();
    }
  });
});

describe('MemoryTab live approvals', () => {
  it('applies confirmed approval locally and leaves reconciliation to socket events', async () => {
    getMemories.mockImplementation(async params => pageOf(params.status ? [pending] : []));
    approveMemory.mockResolvedValue({ success: true, memory: { ...pending, status: 'active' } });
    renderTab();

    const approve = await screen.findByRole('button', { name: 'Approve memory: A synthetic pending memory' });
    fireEvent.click(approve);
    await waitFor(() => expect(approve).not.toBeInTheDocument());
    expect(getMemories).toHaveBeenCalledTimes(2);
    expect(getMemoryStats).toHaveBeenCalledTimes(1);

    getMemories.mockImplementation(async params => pageOf(params.status ? [] : [{ ...pending, status: 'active' }]));
    getMemoryStats.mockResolvedValue({ active: 1, pendingApproval: 0 });
    await dispatch('cos:memory:updated', { id: pending.id });
    expect(await screen.findByText('A synthetic pending memory')).toBeVisible();
    expect(screen.getByText(/1 active memories/)).toBeInTheDocument();
    expect(getMemories).toHaveBeenCalledTimes(4);
    expect(getMemoryStats).toHaveBeenCalledTimes(2);
  });

  it('shows a newly pending memory when cos:memory:approval-needed arrives, without navigation', async () => {
    render(
      <MemoryRouter initialEntries={['/cos/memory']}>
        <MemoryTab apps={[]} />
      </MemoryRouter>
    );
    await waitFor(() => expect(socket.on).toHaveBeenCalledWith('cos:memory:approval-needed', expect.any(Function)));
    expect(screen.queryByText('A synthetic pending memory')).toBeNull();

    getMemories.mockImplementation(async (params = {}) => ({ memories: params.status === 'pending_approval' ? [pending] : [] }));
    const handler = socket.on.mock.calls.find(([event]) => event === 'cos:memory:approval-needed')[1];
    await act(async () => { await handler({ memories: [{ id: pending.id }] }); });

    expect(await screen.findByText('A synthetic pending memory')).toBeTruthy();
    expect(screen.getByText('Pending Approval (1)')).toBeTruthy();
  });

  it('renders finite confidence on pending approvals and omits the badge when confidence is absent or non-finite', async () => {
    const withConfidence = { ...pending, id: 'synthetic-pending-conf', summary: 'Scored pending memory', confidence: 0.78 };
    const withoutConfidence = { ...pending, id: 'synthetic-pending-missing', summary: 'Unscored pending memory', confidence: null };
    const withNonFinite = { ...pending, id: 'synthetic-pending-nan', summary: 'Invalid score pending memory', confidence: Number.NaN };
    getMemories.mockImplementation(async params => pageOf(
      params.status === 'pending_approval' ? [withConfidence, withoutConfidence, withNonFinite] : []
    ));

    renderTab();
    await screen.findByText('Pending Approval (3)');

    const scoredGroup = screen.getByRole('group', { name: 'Memory: Scored pending memory' });
    expect(within(scoredGroup).getByText('78% confidence')).toBeInTheDocument();

    for (const summary of ['Unscored pending memory', 'Invalid score pending memory']) {
      const group = screen.getByRole('group', { name: `Memory: ${summary}` });
      expect(within(group).queryByText(/confidence/i)).not.toBeInTheDocument();
      expect(within(group).queryByText('0% confidence')).not.toBeInTheDocument();
    }
  });
});

describe('MemoryTab lifecycle reconciliation', () => {
  it('refreshes the extraction model status when its assignment changes', async () => {
    getEmbeddingStatus.mockResolvedValue({ available: true, classifier: { available: false, disabled: true } });
    renderTab();
    expect(await screen.findByRole('link', { name: 'Memory extraction disabled' }))
      .toHaveAttribute('href', '/settings/ai-assignments?q=Memory+extraction+model');
    expect(screen.getByText(/Embeddings online/)).toBeInTheDocument();

    getEmbeddingStatus.mockResolvedValue({ available: true, classifier: { available: true, disabled: false } });
    await dispatch('memory:models:changed', {});
    expect(await screen.findByText(/Memory extraction online/)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Memory extraction disabled' })).not.toBeInTheDocument();

    getEmbeddingStatus.mockResolvedValue({ available: true, classifier: { available: false, disabled: false } });
    await dispatch('providers:changed', {});
    expect(await screen.findByRole('link', { name: 'Memory extraction offline' }))
      .toHaveAttribute('href', '/settings/ai-assignments?q=Memory+extraction+model');
  });

  it('coalesces in-flight mutations and keeps rows/counts visible until the fresh result arrives', async () => {
    getMemories.mockImplementation(async params => pageOf(params.status ? [] : [activeMemory]));
    getMemoryStats.mockResolvedValue({ active: 1 });
    renderTab();
    await screen.findByText('Original summary');

    const read = deferred();
    let activeReads = 0;
    getMemories.mockImplementation(params => {
      if (params.status) return Promise.resolve(pageOf([]));
      activeReads += 1;
      return activeReads === 1 ? read.promise : Promise.resolve(pageOf([{ ...activeMemory, summary: 'Latest summary' }]));
    });
    getMemoryStats.mockResolvedValue({ active: 2 });
    await dispatch('cos:memory:updated', { id: activeMemory.id });
    expect(screen.getByText('Original summary')).toBeInTheDocument();
    expect(screen.queryByText('Loading')).not.toBeInTheDocument();
    await act(async () => {
      for (let i = 0; i < 30; i++) for (const handler of handlers.get('cos:memory:updated')) handler({ id: activeMemory.id });
    });
    expect(activeReads).toBe(1);
    await act(async () => { read.resolve(pageOf([{ ...activeMemory, summary: 'Intermediate summary' }])); });
    expect(await screen.findByText('Latest summary')).toBeInTheDocument();
    expect(screen.getByText(/2 active memories/)).toBeInTheDocument();
    expect(activeReads).toBe(2);

    getMemories.mockImplementation(async () => pageOf([]));
    getMemoryStats.mockResolvedValue({ active: 0 });
    await dispatch('cos:memory:deleted', { id: activeMemory.id });
    expect(screen.queryByText('Latest summary')).not.toBeInTheDocument();
    expect(screen.getByText(/0 active memories/)).toBeInTheDocument();
  });

  it('drops an old source response and aborts a pending read on unmount', async () => {
    const oldRead = deferred();
    let oldSignal;
    getMemories.mockImplementation((params, options) => {
      if (params.status) return Promise.resolve(pageOf([]));
      if (params.appId === 'brain') return Promise.resolve(pageOf([{ ...activeMemory, summary: 'Brain summary' }]));
      oldSignal = options.signal;
      return oldRead.promise;
    });
    const view = renderTab();
    await waitFor(() => expect(oldSignal).toBeDefined());
    fireEvent.click(screen.getByRole('button', { name: 'Brain' }));
    expect(await screen.findByText('Brain summary')).toBeInTheDocument();
    expect(oldSignal.aborted).toBe(true);
    await act(async () => { oldRead.resolve(pageOf([activeMemory])); });
    expect(screen.queryByText('Original summary')).not.toBeInTheDocument();
    const lateRead = deferred();
    let lateSignal;
    getMemories.mockImplementation((params, options) => {
      if (params.status) return Promise.resolve(pageOf([]));
      lateSignal = options.signal;
      return lateRead.promise;
    });
    await dispatch('cos:memory:created', { id: 'synthetic-new' });
    view.unmount();
    expect(lateSignal.aborted).toBe(true);
    await act(async () => { lateRead.resolve(pageOf([activeMemory])); });
    expect(handlers.get('cos:memory:updated').size).toBe(0);
  });

  it('recovers missed changes on reconnect and tab-show while suppressing hidden reads', async () => {
    getMemories.mockImplementation(async params => pageOf(params.status ? [] : [activeMemory]));
    renderTab();
    await screen.findByText('Original summary');
    getMemories.mockImplementation(async params => pageOf(params.status ? [] : [{ ...activeMemory, summary: 'Reconnect summary' }]));
    await dispatch('connect');
    expect(await screen.findByText('Reconnect summary')).toBeInTheDocument();
    const calls = getMemories.mock.calls.length;
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    await dispatch('cos:memory:deleted', { id: activeMemory.id });
    await dispatch('connect');
    expect(getMemories).toHaveBeenCalledTimes(calls);
    getMemories.mockResolvedValue(pageOf([]));
    visibility.mockReturnValue('visible');
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(screen.queryByText('Reconnect summary')).not.toBeInTheDocument();
    visibility.mockRestore();
  });

  it('refreshes submitted search results and preserves an open dirty editor', async () => {
    getMemories.mockImplementation(async params => pageOf(params.status ? [] : [activeMemory]));
    renderTab();
    await screen.findByText('Original summary');
    const edit = screen.getByRole('button', { name: 'Edit memory: Original summary' });
    expect(screen.getByRole('group', { name: 'Memory: Original summary' })).toContainElement(edit);
    fireEvent.click(edit);
    await screen.findByDisplayValue('Original body');
    fireEvent.change(screen.getByRole('textbox', { name: /Content/ }), { target: { value: 'Unsaved draft' } });
    getMemory.mockResolvedValue({ ...activeMemory, version: 2, content: 'Remote body', summary: 'Remote summary' });
    getMemories.mockImplementation(async params => pageOf(params.status ? [] : [{ ...activeMemory, content: 'Remote body', summary: 'Remote summary' }]));
    await dispatch('cos:memory:updated', { id: activeMemory.id });
    expect(screen.getByRole('textbox', { name: /Content/ })).toHaveValue('Unsaved draft');
    expect(screen.getByRole('textbox', { name: /Summary/ })).toHaveValue('Original summary');
    expect(screen.getByText(/A newer revision exists/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Close edit memory' }));
    // Search remains a server-wide query and refreshes the submitted term,
    // even when the unsubmitted input has since changed.
    searchMemories.mockResolvedValue({ memories: [{ ...activeMemory, summary: 'Search summary' }] });
    fireEvent.change(screen.getByRole('textbox', { name: 'Search memories' }), { target: { value: 'first query' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    await screen.findByText('Search summary');
    fireEvent.change(screen.getByRole('textbox', { name: 'Search memories' }), { target: { value: 'unsubmitted query' } });
    searchMemories.mockResolvedValue(pageOf([]));
    await dispatch('cos:memory:deleted', { id: activeMemory.id });
    expect(searchMemories).toHaveBeenLastCalledWith('first query', expect.any(Object), expect.any(Object));
    expect(screen.queryByText('Search summary')).not.toBeInTheDocument();
  });

  it('does not read inactive list data in graph view and retains rows after refresh failure', async () => {
    renderTab('/cos/memory?view=graph');
    await screen.findByText('Graph view');
    expect(getMemories.mock.calls.every(([params]) => params.status === 'pending_approval')).toBe(true);
    getMemories.mockImplementation(async params => pageOf(params.status ? [] : [activeMemory]));
    fireEvent.click(screen.getByRole('button', { name: 'List' }));
    await screen.findByText('Original summary');
    getMemories.mockResolvedValue({});
    await dispatch('cos:memory:updated', { id: activeMemory.id });
    expect(screen.getByText('Original summary')).toBeInTheDocument();
    expect(screen.getByText('Unable to refresh memories')).toBeInTheDocument();
  });
});

describe('independent approval/count availability', () => {
  it('keeps a usable approval queue when counts fail and retains counts when the queue fails', async () => {
    getMemories.mockImplementation(async params => pageOf(params.status ? [pending] : [activeMemory]));
    getMemoryStats.mockRejectedValue(new Error('Synthetic stats failure'));
    renderTab();
    expect(await screen.findByText('A synthetic pending memory')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Approve memory: A synthetic pending memory' })).toBeEnabled();
    expect(screen.getByText(/— active memories/)).toBeInTheDocument();
    getMemoryStats.mockResolvedValue({ active: 1, pendingApproval: 1 });
    await dispatch('connect');
    expect(screen.getByText(/1 active memories/)).toBeInTheDocument();
    getMemories.mockImplementation(params => params.status
      ? Promise.reject(new Error('Synthetic pending failure'))
      : Promise.resolve(pageOf([activeMemory])));
    getMemoryStats.mockResolvedValue({ active: 2, pendingApproval: 1 });
    await dispatch('cos:memory:updated', { id: activeMemory.id });
    expect(screen.getByText(/2 active memories/)).toBeInTheDocument();
    expect(screen.getByText('A synthetic pending memory')).toBeInTheDocument();
  });
});

it('reports an unavailable initial list instead of claiming it is empty, then recovers through Retry', async () => {
  getMemories.mockImplementation(async params => params.status ? pageOf([]) : {});
  renderTab();
  expect(await screen.findByText('Memory list unavailable.')).toBeInTheDocument();
  expect(screen.queryByText('No memories yet.')).not.toBeInTheDocument();
  getMemories.mockImplementation(async params => pageOf(params.status ? [] : [activeMemory]));
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByText('Original summary')).toBeInTheDocument();
});

describe('MemoryTab deep-linked editor', () => {
  it('archives the linked memory from its editor and returns to the list without it', async () => {
    getMemories.mockImplementation(async params => pageOf(params.status ? [] : [{ ...activeMemory, version: 1 }]));
    deleteMemory.mockResolvedValue({ success: true });
    getMemoryVersion.mockResolvedValue({ ...activeMemory, version: 1 });
    renderTab('/cos/memory/synthetic-active?version=1');

    const editor = await screen.findByRole('dialog', { name: 'Edit Memory' });
    await within(editor).findByDisplayValue('Original body');
    fireEvent.click(within(editor).getByRole('button', { name: 'Archive' }));
    const question = await within(editor).findByText(/Agents stop receiving it/);
    fireEvent.click(within(question.parentElement).getByRole('button', { name: 'Archive' }));

    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Edit Memory' })).not.toBeInTheDocument());
    expect(deleteMemory).toHaveBeenCalledExactlyOnceWith('synthetic-active', false, { silent: true });
    expect(screen.queryByText('Original summary')).not.toBeInTheDocument();
  });

  it('renders Mind-owned rows read-only in MemoryTab and supports deep-linked version history inspection', async () => {
    const mindByAgent = {
      id: 'mind-mem-1',
      content: 'Persistent Mind reflection',
      summary: 'Mind reflection summary',
      type: 'fact',
      status: 'active',
      sourceAgentId: 'cos-persistent-mind',
      tags: ['mind:important'],
      version: 2,
    };
    const mindByTag = {
      id: 'mind-mem-2',
      content: 'Protected core identity',
      summary: 'Core identity summary',
      type: 'fact',
      status: 'active',
      tags: ['mind:core-identity'],
      version: 1,
    };
    getMemories.mockImplementation(async params => pageOf(params.status ? [] : [activeMemory, mindByAgent, mindByTag]));
    getMemory.mockResolvedValue(mindByAgent);
    getMemoryVersions.mockResolvedValue({
      versions: [{ version: 1, createdAt: '2026-10-01T12:00:00.000Z', changeReason: 'Prior revision' }],
    });
    getMemoryVersion.mockResolvedValue({
      version: 1,
      type: 'fact',
      category: 'other',
      summary: 'Earlier reflection',
      content: 'Earlier reflection text',
      tags: ['mind:important'],
    });

    renderTab();
    await screen.findByText('Mind reflection summary');

    // Non-Mind row keeps Edit and Archive buttons.
    const ordinaryGroup = screen.getByRole('group', { name: 'Memory: Original summary' });
    expect(within(ordinaryGroup).getByRole('button', { name: 'Edit memory: Original summary' })).toBeInTheDocument();
    expect(within(ordinaryGroup).getByRole('button', { name: 'Archive memory: Original summary' })).toBeInTheDocument();

    // Mind-owned rows show Mind badge, View memory button, and no Edit or Archive buttons.
    for (const summary of ['Mind reflection summary', 'Core identity summary']) {
      const group = screen.getByRole('group', { name: `Memory: ${summary}` });
      expect(within(group).getByText('Mind')).toBeInTheDocument();
      expect(within(group).getByRole('button', { name: `View memory: ${summary}` })).toBeInTheDocument();
      expect(within(group).queryByRole('button', { name: `Edit memory: ${summary}` })).not.toBeInTheDocument();
      expect(within(group).queryByRole('button', { name: `Archive memory: ${summary}` })).not.toBeInTheDocument();
    }

    // Opening a Mind-owned row opens read-only Memory Details with clickable version history.
    fireEvent.click(screen.getByRole('button', { name: 'View memory: Mind reflection summary' }));
    const dialog = await screen.findByRole('dialog', { name: 'Memory Details' });
    await within(dialog).findByDisplayValue('Persistent Mind reflection');
    expect(within(dialog).getByText(/Only the Persistent Mind may edit or archive its memories/)).toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: 'Save Changes' })).not.toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: 'Archive' })).not.toBeInTheDocument();

    const versionBtn = await within(dialog).findByRole('button', { name: /Version 1/ });
    expect(versionBtn).toBeEnabled();
    fireEvent.click(versionBtn);
    expect(await within(dialog).findByText('Earlier reflection text')).toBeInTheDocument();
  });
});

describe('MemoryTab header status reporting', () => {
  it('waits for embedding status to load before rendering an embeddings label', async () => {
    const pendingStatus = deferred();
    getEmbeddingStatus.mockReturnValue(pendingStatus.promise);
    renderTab();
    await screen.findByText(/0 active memories/);
    expect(screen.queryByText(/Embeddings/)).not.toBeInTheDocument();

    pendingStatus.resolve({ available: true, modelPresent: true });
    await screen.findByText(/Embeddings online/);
    expect(screen.queryByRole('link', { name: /Embeddings/ })).not.toBeInTheDocument();
  });

  it.each([
    {
      name: 'disabled',
      status: { available: false, disabled: true },
      label: 'Embeddings disabled',
    },
    {
      name: 'missing model',
      status: { available: true, modelPresent: false },
      label: 'Embeddings model missing',
    },
    {
      name: 'offline',
      status: { available: false, disabled: false },
      label: 'Embeddings offline',
    },
  ])('links embeddings $name state to /models/embeddings', async ({ status, label }) => {
    getEmbeddingStatus.mockResolvedValue(status);
    renderTab();
    const link = await screen.findByRole('link', { name: label });
    expect(link).toHaveAttribute('href', '/models/embeddings');
    expect(screen.queryByText(/Embeddings online/)).not.toBeInTheDocument();
  });

  it('shows Embeddings online as plain text when available and modelPresent is not false', async () => {
    getEmbeddingStatus.mockResolvedValue({ available: true });
    renderTab();
    await screen.findByText(/Embeddings online/);
    expect(screen.queryByRole('link', { name: /Embeddings/ })).not.toBeInTheDocument();
  });

  it.each([
    {
      name: 'unassigned',
      classifier: { available: false, disabled: false, unassigned: true },
      label: 'Memory extraction not configured',
    },
    {
      name: 'disabled',
      classifier: { available: false, disabled: true },
      label: 'Memory extraction disabled',
    },
    {
      name: 'offline',
      classifier: { available: false, disabled: false },
      label: 'Memory extraction offline',
    },
  ])('links classifier $name state to AI assignments', async ({ classifier, label }) => {
    getEmbeddingStatus.mockResolvedValue({ available: true, modelPresent: true, classifier });
    renderTab();
    const link = await screen.findByRole('link', { name: label });
    expect(link).toHaveAttribute('href', '/settings/ai-assignments?q=Memory+extraction+model');
  });

  it('shows Memory extraction online as plain text when available', async () => {
    getEmbeddingStatus.mockResolvedValue({
      available: true,
      modelPresent: true,
      classifier: { available: true, disabled: false },
    });
    renderTab();
    await screen.findByText(/Memory extraction online/);
    expect(screen.queryByRole('link', { name: /Memory extraction/ })).not.toBeInTheDocument();
  });

  it('renders an h2 tab heading and full-opacity memory-type stat tile labels', async () => {
    getMemoryStats.mockResolvedValue({ active: 3, byType: { fact: 2, learning: 1 } });
    renderTab();
    expect(await screen.findByRole('heading', { level: 2, name: 'Memory System' })).toBeInTheDocument();
    const factLabels = await screen.findAllByText('fact');
    const statLabel = factLabels.find((el) => el.tagName === 'DIV');
    expect(statLabel).toBeDefined();
    expect(statLabel.className).not.toContain('opacity-75');
  });

  it('displays 0% importance when importance is 0 and falls back to 50% when null or undefined', async () => {
    const zeroImportance = { ...activeMemory, id: 'mem-zero-imp', summary: 'Zero importance', importance: 0 };
    const nullImportance = { ...activeMemory, id: 'mem-null-imp', summary: 'Null importance', importance: null };
    const undefinedImportance = { ...activeMemory, id: 'mem-undef-imp', summary: 'Undefined importance' };
    getMemories.mockImplementation(async params => pageOf(
      params.status ? [] : [zeroImportance, nullImportance, undefinedImportance]
    ));

    renderTab();
    await screen.findByText('Zero importance');

    const zeroGroup = screen.getByRole('group', { name: 'Memory: Zero importance' });
    expect(within(zeroGroup).getByText('importance: 0%')).toBeInTheDocument();
    expect(within(zeroGroup).queryByText('importance: 50%')).not.toBeInTheDocument();

    for (const summary of ['Null importance', 'Undefined importance']) {
      const group = screen.getByRole('group', { name: `Memory: ${summary}` });
      expect(within(group).getByText('importance: 50%')).toBeInTheDocument();
    }
  });
});
