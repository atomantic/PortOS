import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from '../../lib/router/index.js';

const api = vi.hoisted(() => ({
  addImessageBlocklist: vi.fn(),
  checkImessageSetup: vi.fn(),
  getImessageBlocklist: vi.fn(),
  getImessageConversationEvents: vi.fn(),
  getImessageConversations: vi.fn(),
  getImessageStats: vi.fn(),
  getImessageStatus: vi.fn(),
  getSettings: vi.fn(),
  purgeImessageConversation: vi.fn(),
  syncImessage: vi.fn(),
  updateSettings: vi.fn(),
}));
const toast = vi.hoisted(() => Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }));

vi.mock('../../services/apiMessages.js', () => ({
  addImessageBlocklist: api.addImessageBlocklist,
  checkImessageSetup: api.checkImessageSetup,
  getImessageBlocklist: api.getImessageBlocklist,
  getImessageConversationEvents: api.getImessageConversationEvents,
  getImessageConversations: api.getImessageConversations,
  getImessageStats: api.getImessageStats,
  getImessageStatus: api.getImessageStatus,
  purgeImessageConversation: api.purgeImessageConversation,
  syncImessage: api.syncImessage,
}));
vi.mock('../../services/apiSystem.js', () => ({ getSettings: api.getSettings, updateSettings: api.updateSettings }));
vi.mock('../ui/Toast', () => ({ default: toast }));

const IMessageTab = (await import('./IMessageTab')).default;

function LocationProbe() {
  const { search } = useLocation();
  return <div data-testid="search">{search}</div>;
}

function renderTab(route = '/messages/imessage') {
  return render(
    <MemoryRouter initialEntries={[route]}>
      <Routes>
        <Route path="/messages/imessage" element={<><IMessageTab /><LocationProbe /></>} />
        <Route path="/messages/imessage/:chatKey" element={<><IMessageTab /><LocationProbe /></>} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  api.getImessageBlocklist.mockResolvedValue({ handles: [] });
  api.getImessageStats.mockResolvedValue({ eventCount: 2, conversationCount: 1, blockedCount: 0 });
  api.getImessageConversations.mockResolvedValue({ conversations: [] });
  api.getImessageConversationEvents.mockResolvedValue({ events: [], identity: null });
  api.getSettings.mockResolvedValue({ imessage: { enabled: false, intervalMinutes: 30 } });
  api.getImessageStatus.mockResolvedValue({ state: {} });
  api.syncImessage.mockResolvedValue({ ok: true, recorded: 1, touchpointsCreated: 0 });
});

// The ingestion config used to be its own /settings/imessage page; it is now a
// right-side drawer over this page, deep-linked via ?settings=1 so ⌘K and voice
// ("open iMessage settings") can still land on it.
describe('IMessageTab — settings drawer', () => {
  it('stays closed until the Settings button is pressed, then sets ?settings=1', async () => {
    renderTab();
    await screen.findByRole('button', { name: 'Settings' });
    expect(screen.queryByText('iMessage ingestion')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));

    expect(await screen.findByText('iMessage ingestion')).toBeTruthy();
    expect(screen.getByTestId('search').textContent).toBe('?settings=1');
  });

  it('opens straight from a ?settings=1 deep link', async () => {
    renderTab('/messages/imessage?settings=1');
    expect(await screen.findByText('iMessage ingestion')).toBeTruthy();
  });

  it('closing the drawer drops the param without leaving the page', async () => {
    renderTab('/messages/imessage?settings=1');
    await screen.findByText('iMessage ingestion');

    fireEvent.click(screen.getByRole('button', { name: 'Close iMessage Settings' }));

    await waitFor(() => expect(screen.getByTestId('search').textContent).toBe(''));
    expect(screen.queryByText('iMessage ingestion')).toBeNull();
  });

  it('refreshes the conversation list after a sync run inside the drawer', async () => {
    renderTab('/messages/imessage?settings=1');
    await screen.findByText('iMessage ingestion');
    const listCalls = api.getImessageConversations.mock.calls.length;

    const drawer = screen.getByRole('dialog', { name: 'iMessage Settings' });
    fireEvent.click(within(drawer).getByRole('button', { name: /Sync now/ }));

    await waitFor(() => {
      expect(api.getImessageConversations.mock.calls.length).toBeGreaterThan(listCalls);
    });
  });
});

describe('IMessageTab — blocked handles read', () => {
  it('shows an error with Retry when the blocklist read fails, then the handles after Retry', async () => {
    api.getImessageStats.mockResolvedValue({ eventCount: 2, conversationCount: 1, blockedCount: 1 });
    api.getImessageBlocklist.mockRejectedValueOnce(new Error('blocklist down'));
    renderTab();

    expect(await screen.findByText(/Could not load blocked handles — blocklist down/)).toBeTruthy();

    api.getImessageBlocklist.mockResolvedValueOnce({ handles: ['+15550100'] });
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    expect(await screen.findByRole('button', { name: 'Unblock +15550100' })).toBeTruthy();
    expect(screen.queryByText(/Could not load blocked handles/)).toBeNull();
  });
});

describe('IMessageTab — failed list reads', () => {
  it('shows a retryable error instead of "No conversations yet" and zero counts', async () => {
    api.getImessageStats.mockRejectedValueOnce(new Error('Synthetic stats failure'));
    api.getImessageConversations.mockRejectedValueOnce(new Error('Synthetic list failure'));
    renderTab();

    expect(await screen.findByText(/Could not load conversations/)).toBeTruthy();
    expect(screen.getByText(/Could not load iMessage stats/)).toBeTruthy();
    expect(screen.queryByText('No conversations yet.')).toBeNull();
    expect(screen.queryByText(/\b0 events\b/)).toBeNull();

    api.getImessageConversations.mockResolvedValueOnce({
      conversations: [{ chatKey: 'chat-1', title: 'Example Chat', eventCount: 1 }],
    });
    fireEvent.click(screen.getAllByRole('button', { name: 'Retry' })[0]);
    expect(await screen.findByText('Example Chat')).toBeTruthy();
    expect(screen.queryByText(/Could not load conversations/)).toBeNull();
    expect(screen.getByText(/2 events/)).toBeTruthy();
  });
});

describe('IMessageTab — failed stats refresh', () => {
  it('replaces earlier counts with the error instead of showing them as current', async () => {
    api.getImessageStats.mockResolvedValueOnce({ eventCount: 2, conversationCount: 1, blockedCount: 0 });
    renderTab();
    expect(await screen.findByText(/2 events/)).toBeTruthy();

    api.getImessageStats.mockRejectedValueOnce(new Error('Synthetic stats refresh failure'));
    fireEvent.click(screen.getByRole('button', { name: 'Sync now' }));

    expect(await screen.findByText(/Could not load iMessage stats/)).toBeTruthy();
    expect(screen.queryByText(/2 events/)).toBeNull();
  });
});

// Phone widths need an explicit single shrinkable track; without it the implicit
// auto column grows to max-content and pushes rows and actions off the viewport.
describe('IMessageTab — two-pane layout on phones', () => {
  it('gives the list and detail panes shrinkable tracks', async () => {
    api.getImessageConversations.mockResolvedValueOnce({
      conversations: [{ chatKey: 'chat-1', title: 'Example Chat', eventCount: 1 }],
    });
    renderTab();

    const grid = (await screen.findByText('Example Chat')).closest('.grid');
    expect(grid.className).toContain('grid-cols-1');
    expect(grid.className).toContain('md:grid-cols-[minmax(16rem,22rem)_minmax(0,1fr)]');
    for (const pane of Array.from(grid.children)) {
      expect(pane.className).toContain('min-w-0');
    }
  });
});

// The timeline page reads /timeline/<day> as a calendar day in the viewer's
// timezone, so the link must not use the UTC day.
describe('IMessageTab — timeline link day', () => {
  const originalTz = process.env.TZ;
  const linkFor = async (tz) => {
    process.env.TZ = tz;
    api.getImessageConversations.mockResolvedValueOnce({
      conversations: [{ chatKey: 'chat-1', title: 'Example Chat', eventCount: 1, lastAt: '2026-01-02T05:00:00Z' }],
    });
    renderTab('/messages/imessage/chat-1');
    return (await screen.findAllByRole('link')).map((a) => a.getAttribute('href')).find((h) => h?.startsWith('/timeline/'));
  };
  afterEach(() => {
    if (originalTz === undefined) delete process.env.TZ; else process.env.TZ = originalTz;
  });

  it('uses the local day west of UTC', async () => {
    expect(await linkFor('America/Los_Angeles')).toBe('/timeline/2026-01-01');
  });

  it('uses the same day in UTC', async () => {
    expect(await linkFor('UTC')).toBe('/timeline/2026-01-02');
  });
});

describe('IMessageTab — Tribe link', () => {
  it('opens the identified person', async () => {
    api.getImessageConversations.mockResolvedValue({
      conversations: [{ chatKey: 'chat-1', title: 'Example Chat', eventCount: 1, personId: 'person 1' }],
    });
    renderTab('/messages/imessage/chat-1');
    expect(await screen.findByRole('link', { name: 'Open Tribe' })).toHaveAttribute('href', '/tribe?person=person%201');
  });
});

describe('IMessageTab — conversation switch during destructive confirm/purge', () => {
  it('clears an armed purge confirmation when switching to another conversation', async () => {
    api.getImessageConversations.mockResolvedValue({
      conversations: [
        { chatKey: 'chat-a', title: 'Chat A', eventCount: 2 },
        { chatKey: 'chat-b', title: 'Chat B', eventCount: 3 },
      ],
    });
    renderTab('/messages/imessage/chat-a');

    fireEvent.click(await screen.findByRole('button', { name: 'Purge from PortOS' }));
    expect(screen.getByText(/Purge all PortOS events for this conversation/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Chat B/ }));

    expect(await screen.findByRole('heading', { name: 'Chat B' })).toBeTruthy();
    expect(screen.queryByText(/Purge all PortOS events for this conversation/)).toBeNull();
  });

  it('does not leave the newly selected conversation when an earlier purge resolves', async () => {
    let resolvePurge;
    api.purgeImessageConversation.mockReturnValueOnce(new Promise((resolve) => { resolvePurge = resolve; }));
    api.getImessageConversations.mockResolvedValue({
      conversations: [
        { chatKey: 'chat-a', title: 'Chat A', eventCount: 2 },
        { chatKey: 'chat-b', title: 'Chat B', eventCount: 3 },
      ],
    });
    api.getImessageConversationEvents.mockImplementation(async (chatKey) => ({
      events: [{ id: `ev-${chatKey}`, happenedAt: '2026-01-02T05:00:00Z', kind: 'message.received', summary: `Event for ${chatKey}` }],
      identity: null,
    }));

    renderTab('/messages/imessage/chat-a');
    expect(await screen.findByText('Event for chat-a')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Purge from PortOS' }));
    fireEvent.click(screen.getByRole('button', { name: 'Purge from PortOS' }));
    expect(api.purgeImessageConversation).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: /Chat B/ }));
    expect(await screen.findByText('Event for chat-b')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Chat A/ }));
    expect(await screen.findByText('Event for chat-a')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Purge from PortOS' })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: /Chat B/ }));
    expect(await screen.findByText('Event for chat-b')).toBeTruthy();

    await act(async () => {
      resolvePurge({ deleted: 2 });
    });
    expect(toast.success).toHaveBeenCalledWith('Removed 2 events from PortOS');
    expect(screen.getByRole('heading', { name: 'Chat B' })).toBeTruthy();
    expect(screen.getByText('Event for chat-b')).toBeTruthy();
  });
});

describe('IMessageTab — conversation events paging and read failures', () => {
  const ev = (id, at) => ({ id, happenedAt: at, kind: 'message.received', summary: `Event ${id}` });

  it('pages older events by the server cursor, appends without repeats, and hides the control when the server reports no more', async () => {
    api.getImessageConversations.mockResolvedValue({ conversations: [{ chatKey: 'chat-1', title: 'Example Chat', eventCount: 3 }] });
    // e2 and e1 share one timestamp: only the cursor, not a timestamp, can split them.
    api.getImessageConversationEvents
      .mockResolvedValueOnce({ events: [ev('e3', '2026-01-03T00:00:00Z'), ev('e2', '2026-01-02T00:00:00Z')], nextCursor: 'cursor-1', identity: null })
      .mockResolvedValueOnce({ events: [ev('e2', '2026-01-02T00:00:00Z'), ev('e1', '2026-01-02T00:00:00Z')], nextCursor: null, identity: null });
    renderTab('/messages/imessage/chat-1');

    expect(await screen.findByText(/Showing 2/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Load older' }));

    expect(await screen.findByText('Event e1')).toBeTruthy();
    expect(api.getImessageConversationEvents).toHaveBeenLastCalledWith('chat-1', { limit: 200, cursor: 'cursor-1', silent: true });
    expect(screen.getAllByText('Event e2')).toHaveLength(1);
    expect(screen.getByText('Event e3')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Load older' })).toBeNull();
  });

  it('restarts paging from the newest page when the server no longer decodes the older-pages cursor', async () => {
    api.getImessageConversations.mockResolvedValue({ conversations: [{ chatKey: 'chat-1', title: 'Example Chat', eventCount: 3 }] });
    api.getImessageConversationEvents
      .mockResolvedValueOnce({ events: [ev('e3', '2026-01-03T00:00:00Z'), ev('e2', '2026-01-02T00:00:00Z')], nextCursor: 'stale-cursor', identity: null })
      .mockRejectedValueOnce(Object.assign(new Error('Invalid cursor'), { code: 'INVALID_CURSOR', status: 400 }))
      .mockResolvedValueOnce({ events: [ev('e3', '2026-01-03T00:00:00Z'), ev('e2', '2026-01-02T00:00:00Z')], nextCursor: 'fresh-cursor', identity: null })
      .mockResolvedValueOnce({ events: [ev('e1', '2026-01-01T00:00:00Z')], nextCursor: null, identity: null });
    renderTab('/messages/imessage/chat-1');

    expect(await screen.findByText(/Showing 2/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Load older' }));
    await waitFor(() => expect(api.getImessageConversationEvents).toHaveBeenCalledTimes(3));
    expect(api.getImessageConversationEvents).toHaveBeenLastCalledWith('chat-1', { limit: 200, silent: true });
    fireEvent.click(await screen.findByRole('button', { name: 'Load older' }));

    expect(await screen.findByText('Event e1')).toBeTruthy();
    expect(api.getImessageConversationEvents).toHaveBeenLastCalledWith('chat-1', { limit: 200, cursor: 'fresh-cursor', silent: true });
    expect(screen.getAllByText('Event e3')).toHaveLength(1);
  });

  it('replaces the list on a dead cursor when the newest page shares no rows and more exist beyond it', async () => {
    api.getImessageConversations.mockResolvedValue({ conversations: [{ chatKey: 'chat-1', title: 'Example Chat', eventCount: 9 }] });
    api.getImessageConversationEvents
      .mockResolvedValueOnce({ events: [ev('e3', '2026-01-03T00:00:00Z'), ev('e2', '2026-01-02T00:00:00Z')], nextCursor: 'stale-cursor', identity: null })
      .mockRejectedValueOnce(Object.assign(new Error('Invalid cursor'), { code: 'INVALID_CURSOR', status: 400 }))
      .mockResolvedValueOnce({ events: [ev('e9', '2026-01-09T00:00:00Z'), ev('e8', '2026-01-08T00:00:00Z')], nextCursor: 'fresh-cursor', identity: null })
      .mockResolvedValueOnce({ events: [ev('e7', '2026-01-07T00:00:00Z')], nextCursor: null, identity: null });
    renderTab('/messages/imessage/chat-1');

    expect(await screen.findByText(/Showing 2/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Load older' }));
    expect(await screen.findByText('Event e9')).toBeTruthy();
    expect(screen.queryByText('Event e3')).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: 'Load older' }));

    expect(await screen.findByText('Event e7')).toBeTruthy();
    expect(api.getImessageConversationEvents).toHaveBeenLastCalledWith('chat-1', { limit: 200, cursor: 'fresh-cursor', silent: true });
  });

  it('shows no Load older control when the first page is complete, even if the conversation count claims more', async () => {
    api.getImessageConversations.mockResolvedValue({ conversations: [{ chatKey: 'chat-1', title: 'Example Chat', eventCount: 9 }] });
    api.getImessageConversationEvents.mockResolvedValue({ events: [ev('e1', '2026-01-01T00:00:00Z')], nextCursor: null, identity: null });
    renderTab('/messages/imessage/chat-1');

    expect(await screen.findByText('Event e1')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Load older' })).toBeNull();
  });

  it('re-reads the newest page after a sync, merging new events without dropping loaded older pages', async () => {
    api.getImessageConversations.mockResolvedValue({ conversations: [{ chatKey: 'chat-1', title: 'Example Chat', eventCount: 3 }] });
    api.getImessageConversationEvents
      .mockResolvedValueOnce({ events: [ev('e3', '2026-01-03T00:00:00Z')], nextCursor: 'cursor-1', identity: null })
      .mockResolvedValueOnce({ events: [ev('e2', '2026-01-02T00:00:00Z')], nextCursor: null, identity: null })
      .mockResolvedValueOnce({ events: [ev('e4', '2026-01-04T00:00:00Z'), ev('e3', '2026-01-03T00:00:00Z')], nextCursor: 'cursor-new', identity: null });
    renderTab('/messages/imessage/chat-1');

    fireEvent.click(await screen.findByRole('button', { name: 'Load older' }));
    expect(await screen.findByText('Event e2')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Sync now' }));
    expect(await screen.findByText('Event e4')).toBeTruthy();
    expect(screen.getByText('Event e2')).toBeTruthy();
    expect(screen.getAllByText('Event e3')).toHaveLength(1);
    // The loaded older pages already reached the end; the newest page's cursor must not reopen them.
    expect(screen.queryByRole('button', { name: 'Load older' })).toBeNull();
  });

  it('restarts from the newest page when a sync adds more than a page, so the gap stays reachable', async () => {
    api.getImessageConversations.mockResolvedValue({ conversations: [{ chatKey: 'chat-1', title: 'Example Chat', eventCount: 2 }] });
    api.getImessageConversationEvents
      .mockResolvedValueOnce({ events: [ev('e2', '2026-01-02T00:00:00Z')], nextCursor: 'cursor-1', identity: null })
      .mockResolvedValueOnce({ events: [ev('e1', '2026-01-01T00:00:00Z')], nextCursor: null, identity: null })
      // After the sync the newest page shares nothing with the loaded events and more rows remain beyond it.
      .mockResolvedValueOnce({ events: [ev('e9', '2026-01-09T00:00:00Z')], nextCursor: 'cursor-gap', identity: null })
      .mockResolvedValueOnce({ events: [ev('e5', '2026-01-05T00:00:00Z')], nextCursor: null, identity: null });
    renderTab('/messages/imessage/chat-1');

    fireEvent.click(await screen.findByRole('button', { name: 'Load older' }));
    expect(await screen.findByText('Event e1')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Load older' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Sync now' }));
    expect(await screen.findByText('Event e9')).toBeTruthy();
    fireEvent.click(await screen.findByRole('button', { name: 'Load older' }));

    expect(await screen.findByText('Event e5')).toBeTruthy();
    expect(api.getImessageConversationEvents).toHaveBeenLastCalledWith('chat-1', { limit: 200, cursor: 'cursor-gap', silent: true });
  });

  it('shows a Retry instead of an empty chat when the event read fails', async () => {
    api.getImessageConversations.mockResolvedValue({ conversations: [{ chatKey: 'chat-1', title: 'Example Chat', eventCount: 1 }] });
    api.getImessageConversationEvents
      .mockRejectedValueOnce(new Error('Events unavailable'))
      .mockResolvedValueOnce({ events: [ev('e1', '2026-01-01T00:00:00Z')], identity: null });
    renderTab('/messages/imessage/chat-1');

    expect(await screen.findByText(/Could not load conversation events/)).toBeTruthy();
    expect(screen.queryByText('No events in PortOS for this chat.')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Event e1')).toBeTruthy();
  });
});
