import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from '../../../lib/router/index.js';

const mockSocketListeners = vi.hoisted(() => new Map());
const mockSocket = vi.hoisted(() => ({
  on: vi.fn((event, handler) => {
    if (!mockSocketListeners.has(event)) mockSocketListeners.set(event, []);
    mockSocketListeners.get(event).push(handler);
  }),
  off: vi.fn((event, handler) => {
    const list = mockSocketListeners.get(event) || [];
    const idx = list.indexOf(handler);
    if (idx !== -1) list.splice(idx, 1);
  }),
  emitEvent: (event, data) => {
    const list = mockSocketListeners.get(event) || [];
    for (const fn of list) fn(data);
  }
}));

const api = vi.hoisted(() => ({
  getBrainInbox: vi.fn(),
  captureBrainThought: vi.fn(),
  resolveBrainReview: vi.fn(),
  fixBrainClassification: vi.fn(),
  retryBrainClassification: vi.fn(),
  updateBrainInboxEntry: vi.fn(),
  deleteBrainInboxEntry: vi.fn(),
  markBrainInboxDone: vi.fn(),
  getBrainMemories: vi.fn(),
  getBrainMemory: vi.fn(),
  createBrainMemory: vi.fn(),
  updateBrainMemory: vi.fn(),
  deleteBrainMemory: vi.fn(),
  getChatgptArchive: vi.fn(),
}));

vi.mock('../../../services/apiMemory.js', () => ({ getMemoryBackendStatus: vi.fn().mockResolvedValue({ backend: 'postgres' }) }));
vi.mock('../../../services/apiBrain', () => api);
vi.mock('../../../services/socket', () => ({ default: mockSocket }));

vi.mock('../../../hooks/useLocalStorageBool.js', () => ({
  useLocalStorageBool: () => [false, vi.fn()],
}));
vi.mock('../../../hooks/useRepoIntake.js', () => ({
  useRepoIntake: () => ({
    repo: null,
    options: { malwareScan: false, learn: false },
    managedApps: [],
    targetAppId: 'portos-default',
    setTargetAppId: vi.fn(),
    studyContext: '',
    setStudyContext: vi.fn(),
    providerOverride: { providerId: '', model: '', effort: '' },
    providers: [],
    activeProviderId: '',
    setProviderOverride: vi.fn(),
    toggle: vi.fn(),
    intakeFor: vi.fn(() => undefined),
  }),
}));

vi.mock('../../ui/Toast');

vi.mock('../VoiceCapture', () => ({ default: () => null }));
vi.mock('../RepoIntakeOptions', () => ({ default: () => null }));

import InboxTab from './InboxTab';
import MemoryTab from './MemoryTab';

function mountInbox() {
  return render(
    <MemoryRouter initialEntries={['/brain/inbox']}>
      <InboxTab />
    </MemoryRouter>
  );
}

function mountMemory(path = '/brain/memory') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/brain/:tab/:recordType?/:recordId?" element={<MemoryTab />} />
      </Routes>
    </MemoryRouter>
  );
}

describe('Brain collection pagination & UI bounds', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSocketListeners.clear();
  });

  describe('InboxTab bounded collection and pagination', () => {
    it('renders bounded page of 50 items and server counts from thousands-record collection', async () => {
      // 1,200 synthetic inbox items
      const thousandItems = Array.from({ length: 50 }, (_, i) => ({
        id: `inbox-item-${i}`,
        capturedText: `Thought entry #${i}`,
        status: 'needs_review',
        capturedAt: new Date(Date.now() - i * 60000).toISOString()
      }));

      api.getBrainInbox.mockResolvedValueOnce({
        items: thousandItems,
        total: 1200,
        nextCursor: 'cursor_page_2',
        counts: {
          total: 1200,
          needs_review: 600,
          filed: 400,
          done: 200,
          classifying: 0
        }
      });

      mountInbox();

      // Ensure initial load bounds
      await waitFor(() => {
        expect(screen.getByText('Thought entry #0')).toBeTruthy();
        expect(screen.getByText('Thought entry #49')).toBeTruthy();
      });

      // Bounded rendered rows: exactly 50 items
      const items = screen.getAllByText(/Thought entry #/);
      expect(items).toHaveLength(50);

      // Verify server counts are displayed
      expect(screen.getByText(/Needs Review \(600\)/)).toBeTruthy();

      // Verify InfiniteScrollFooter rendered with manual Load more button
      const loadMoreBtn = screen.getByRole('button', { name: 'Load more' });
      expect(loadMoreBtn).toBeTruthy();

      // Test keyboard interaction: clicking Load more
      const page2Items = Array.from({ length: 50 }, (_, i) => ({
        id: `inbox-item-${i + 50}`,
        capturedText: `Thought entry #${i + 50}`,
        status: 'needs_review',
        capturedAt: new Date(Date.now() - (i + 50) * 60000).toISOString()
      }));

      api.getBrainInbox.mockResolvedValueOnce({
        items: page2Items,
        total: 1200,
        nextCursor: null, // End of collection
      });

      fireEvent.click(loadMoreBtn);

      await waitFor(() => {
        expect(screen.getByText('Thought entry #99')).toBeTruthy();
      });

      // Total rendered rows now 100
      expect(screen.getAllByText(/Thought entry #/)).toHaveLength(100);

      // End of collection message
      await waitFor(() => {
        expect(screen.getByText('All results loaded')).toBeTruthy();
      });
    });

    it('preserves optimistic captures across refresh and guards deleted entries against stale resurrection', async () => {
      api.getBrainInbox.mockResolvedValue({
        items: [
          { id: 'inbox-1', capturedText: 'Existing item 1', status: 'filed', capturedAt: new Date().toISOString() },
          { id: 'inbox-2', capturedText: 'Existing item 2', status: 'filed', capturedAt: new Date().toISOString() }
        ],
        total: 2,
        nextCursor: null
      });

      api.captureBrainThought.mockResolvedValue({
        inboxLog: { id: 'inbox-server-3', capturedText: 'My fresh optimistic thought', status: 'classifying' },
        message: 'Saved'
      });

      mountInbox();

      await screen.findByText('Existing item 1');

      // Submit a thought
      const input = screen.getByLabelText('New inbox thought');
      fireEvent.change(input, { target: { value: 'My fresh optimistic thought' } });
      fireEvent.submit(input.closest('form'));

      // Optimistic thought immediately appears
      await screen.findByText('My fresh optimistic thought');

      // Wait for capture submission fetch to settle
      await waitFor(() => {
        expect(api.getBrainInbox).toHaveBeenCalledTimes(2);
      });

      // Reconnect event triggers refreshFirst()
      await act(async () => {
        mockSocket.emitEvent('connect');
      });

      await waitFor(() => {
        expect(api.getBrainInbox).toHaveBeenCalledTimes(3);
      });

      // Optimistic entry survives refresh
      expect(screen.getByText('My fresh optimistic thought')).toBeTruthy();

      // Delete item 1
      api.deleteBrainInboxEntry.mockResolvedValue({});
      fireEvent.click(screen.getAllByRole('button', { name: 'Delete entry' })[0]);
      const confirm = screen.getByTitle('Confirm delete');
      await act(async () => {
        fireEvent.click(confirm);
      });

      await waitFor(() => {
        expect(screen.queryByText('Existing item 1')).toBeNull();
      });

      // Stale response from server tries to return inbox-1
      api.getBrainInbox.mockResolvedValueOnce({
        items: [
          { id: 'inbox-1', capturedText: 'Existing item 1', status: 'filed', capturedAt: new Date().toISOString() },
          { id: 'inbox-2', capturedText: 'Existing item 2', status: 'filed', capturedAt: new Date().toISOString() }
        ],
        total: 2,
        nextCursor: null
      });

      await act(async () => {
        mockSocket.emitEvent('connect');
      });

      // Ensure deleted item is NOT resurrected
      await waitFor(() => {
        expect(screen.queryByText('Existing item 1')).toBeNull();
        expect(screen.getByText('Existing item 2')).toBeTruthy();
      });
    });
  });

  describe('MemoryTab bounded collection, search, and deep-link hydration', () => {
    it('renders bounded page of memories and executes query-wide debounced search', async () => {
      const pagedMemories = Array.from({ length: 25 }, (_, i) => ({
        id: `mem-${i}`,
        title: `Memory Title ${i}`,
        content: `Short teaser content for memory ${i}`,
        contentTruncated: true
      }));

      api.getBrainMemories.mockResolvedValueOnce({
        items: pagedMemories,
        total: 1500,
        nextCursor: 'mem_cursor_2'
      });

      mountMemory();

      await screen.findByText('Memory Title 0');
      expect(screen.getAllByText(/Memory Title/)).toHaveLength(25);

      // Search queries the server with debounced input
      api.getBrainMemories.mockResolvedValueOnce({
        items: [{ id: 'mem-999', title: 'Needle Search Result', content: 'Search match teaser', contentTruncated: true }],
        total: 1,
        nextCursor: null
      });

      const searchInput = screen.getByPlaceholderText(/Search/);
      fireEvent.change(searchInput, { target: { value: 'Needle' } });

      await waitFor(() => {
        expect(api.getBrainMemories).toHaveBeenCalledWith(expect.objectContaining({ search: 'Needle' }));
      });

      await screen.findByText('Needle Search Result');
      expect(screen.getAllByText(/Search Result/)).toHaveLength(1);
    });

    it('shows server matches hidden from the truncated teaser and keeps the server empty state', async () => {
      api.getBrainMemories.mockResolvedValueOnce({ items: [], total: 0, nextCursor: null });
      mountMemory();
      await screen.findByText('No memories yet. Add one or capture thoughts in the Inbox.');

      api.getBrainMemories.mockResolvedValueOnce({
        items: [{
          id: 'mem-long-match',
          title: 'Long memory',
          content: 'Opening teaser without the searched word',
          contentTruncated: true
        }],
        total: 1,
        nextCursor: null
      });
      const searchInput = screen.getByPlaceholderText(/Search/);
      fireEvent.change(searchInput, { target: { value: 'needle' } });
      await waitFor(() => {
        expect(api.getBrainMemories).toHaveBeenCalledWith(expect.objectContaining({ search: 'needle' }));
      });
      expect(await screen.findByText('Long memory')).toBeTruthy();

      api.getBrainMemories.mockResolvedValueOnce({ items: [], total: 0, nextCursor: null });
      fireEvent.change(searchInput, { target: { value: 'missing' } });
      await waitFor(() => {
        expect(api.getBrainMemories).toHaveBeenCalledWith(expect.objectContaining({ search: 'missing' }));
      });
      expect(await screen.findByText('No matches for "missing"')).toBeTruthy();
    });

    it('keeps a deleted row collapsing while its server search is active', async () => {
      api.getBrainMemories.mockResolvedValue({
        items: [{ id: 'mem-delete-search', title: 'Searchable memory', content: 'short', contentTruncated: true }],
        total: 1,
        nextCursor: null
      });
      api.deleteBrainMemory.mockResolvedValue({});
      mountMemory();
      await screen.findByText('Searchable memory');

      const searchInput = screen.getByPlaceholderText(/Search/);
      fireEvent.change(searchInput, { target: { value: 'needle' } });
      await waitFor(() => {
        expect(api.getBrainMemories).toHaveBeenCalledWith(expect.objectContaining({ search: 'needle' }));
      });
      const row = screen.getByText('Searchable memory').closest('.grid');
      fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
      fireEvent.click(screen.getByTitle('Confirm delete'));
      await waitFor(() => expect(row.style.opacity).toBe('0'));
      expect(screen.getByText('Searchable memory')).toBeTruthy();
    });

    it('hydrates full record details on demand for deep-linked memory route', async () => {
      api.getBrainMemories.mockResolvedValue({
        items: [
          { id: 'mem-deeplink', title: 'Deep Memory', content: 'Truncated summary...', contentTruncated: true }
        ],
        total: 1,
        nextCursor: null
      });

      api.getBrainMemory.mockResolvedValue({
        id: 'mem-deeplink',
        title: 'Deep Memory',
        content: '# Full Un-truncated Content\n\nDetailed reflection that was loaded on demand.',
        contentTruncated: false
      });

      mountMemory('/brain/memory/memories/mem-deeplink');

      await screen.findByRole('complementary', { name: 'Preview: Deep Memory' });

      // Ensure detail endpoint was called on demand
      await waitFor(() => {
        expect(api.getBrainMemory).toHaveBeenCalledWith('mem-deeplink', { silent: true });
      });

      // Full content rendered in reader pane
      expect(screen.getByText(/Detailed reflection that was loaded on demand/)).toBeTruthy();
    });

    describe('failed collection reads stay distinct from empty results', () => {
      const memoryPage = (ids, nextCursor = null, total = ids.length) => ({
        items: ids.map(id => ({ id, title: `Memory ${id}`, content: 'teaser', contentTruncated: true })),
        total,
        nextCursor
      });
      const unavailable = () => Object.assign(new Error('Service unavailable'), { status: 503 });

      it('shows an unavailable state with working retry on a failed first page, never empty onboarding', async () => {
        api.getBrainMemories.mockRejectedValueOnce(unavailable());
        mountMemory();

        expect(await screen.findByText('Service unavailable')).toBeTruthy();
        expect(screen.getByText('Memories could not be loaded.')).toBeTruthy();
        expect(screen.queryByText(/No memories yet/)).toBeNull();
        expect(api.getBrainMemories).toHaveBeenCalledWith(expect.objectContaining({ silent: true }));

        api.getBrainMemories.mockResolvedValueOnce(memoryPage(['mem-a']));
        fireEvent.click(screen.getByRole('button', { name: 'Retry loading' }));

        await screen.findByText('Memory mem-a');
        expect(screen.queryByText('Service unavailable')).toBeNull();
        expect(screen.queryByText('Memories could not be loaded.')).toBeNull();
      });

      it('still shows normal onboarding after a successful empty read', async () => {
        api.getBrainMemories.mockResolvedValueOnce({ items: [], total: 0, nextCursor: null });
        mountMemory();

        expect(await screen.findByText(/No memories yet/)).toBeTruthy();
        expect(screen.queryByRole('button', { name: 'Retry loading' })).toBeNull();
      });

      it('keeps rows and the continuation when a later page fails, and retries that page', async () => {
        api.getBrainMemories.mockResolvedValueOnce(memoryPage(['mem-1', 'mem-2'], 'cursor_2', 4));
        mountMemory();
        await screen.findByText('Memory mem-1');

        api.getBrainMemories.mockRejectedValueOnce(unavailable());
        fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
        expect(await screen.findByText('Service unavailable')).toBeTruthy();
        expect(screen.getByText('Memory mem-1')).toBeTruthy();
        expect(screen.getByText('Memory mem-2')).toBeTruthy();
        expect(screen.queryByText(/No memories yet/)).toBeNull();

        api.getBrainMemories.mockResolvedValueOnce(memoryPage(['mem-3', 'mem-4'], null, 4));
        fireEvent.click(screen.getByRole('button', { name: 'Retry loading' }));
        await screen.findByText('Memory mem-4');
        expect(api.getBrainMemories).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: 'cursor_2' }));
        expect(screen.getAllByText(/^Memory mem-/)).toHaveLength(4);
      });

      it('keeps rows visible and retryable when a reconnect refresh fails', async () => {
        api.getBrainMemories.mockResolvedValueOnce(memoryPage(['mem-1'], 'cursor_2', 2));
        mountMemory();
        await screen.findByText('Memory mem-1');

        api.getBrainMemories.mockRejectedValueOnce(unavailable());
        await act(async () => { mockSocket.emitEvent('connect'); });
        expect(await screen.findByText('Service unavailable')).toBeTruthy();
        expect(screen.getByText('Memory mem-1')).toBeTruthy();

        api.getBrainMemories.mockResolvedValueOnce(memoryPage(['mem-1'], 'cursor_2', 2));
        fireEvent.click(screen.getByRole('button', { name: 'Retry loading' }));
        await waitFor(() => expect(screen.queryByText('Service unavailable')).toBeNull());
        expect(screen.getByText('Memory mem-1')).toBeTruthy();
        expect(screen.getByRole('button', { name: 'Load more' })).toBeTruthy();
      });
    });
  });
});
