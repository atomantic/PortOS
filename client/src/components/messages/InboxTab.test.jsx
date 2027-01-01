import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from '../../lib/router/index.js';

const api = vi.hoisted(() => ({
  evaluateMessages: vi.fn(),
  executeMessageAction: vi.fn(),
  fetchFullContent: vi.fn(),
  generateMessageDraft: vi.fn(),
  getMessageDetail: vi.fn(),
  getMessageInbox: vi.fn(),
  getMessageThread: vi.fn(),
  getSettings: vi.fn(),
  syncMessageAccount: vi.fn(),
}));
const toast = vi.hoisted(() => Object.assign(vi.fn(), {
  error: vi.fn(),
  success: vi.fn(),
  warning: vi.fn(),
}));
const socket = vi.hoisted(() => ({ on: vi.fn(), off: vi.fn(), emit: vi.fn() }));

vi.mock('../../services/apiMessages.js', () => ({
  evaluateMessages: api.evaluateMessages,
  executeMessageAction: api.executeMessageAction,
  fetchFullContent: api.fetchFullContent,
  generateMessageDraft: api.generateMessageDraft,
  getMessageDetail: api.getMessageDetail,
  getMessageInbox: api.getMessageInbox,
  getMessageThread: api.getMessageThread,
  syncMessageAccount: api.syncMessageAccount,
}));
vi.mock('../../services/apiSystem.js', () => ({ getSettings: api.getSettings }));
vi.mock('../ui/Toast', () => ({ default: toast }));
vi.mock('../../services/socket', () => ({ default: socket }));

const InboxTab = (await import('./InboxTab')).default;
const { buildIndex } = await import('../../services/domIndex.js');
const { latestSyncAttempt, fetchFullToastMessage } = await import('./InboxTab');

const HOUR_AGO = new Date(Date.now() - 60 * 60 * 1000).toISOString();

const neverSyncedAccount = {
  id: '11111111-1111-1111-1111-111111111111',
  name: 'Personal',
  type: 'gmail',
  email: 'alice@example.com',
  enabled: true,
  lastSyncAt: null,
};
const syncedAccount = { ...neverSyncedAccount, lastSyncAt: HOUR_AGO };

function renderInbox(accounts, { route = '/messages/inbox' } = {}) {
  return render(
    <MemoryRouter initialEntries={[route]}>
      <Routes>
        <Route path="/messages/inbox" element={<InboxTab accounts={accounts} />} />
        <Route path="/messages/config" element={<div>CONFIG SCREEN</div>} />
        <Route path="/messages/sync" element={<div>SYNC SCREEN</div>} />
      </Routes>
    </MemoryRouter>,
  );
}

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{location.pathname}{location.search}</output>;
}

function renderInboxWithLocation(accounts, { route = '/messages/inbox' } = {}) {
  return render(
    <MemoryRouter initialEntries={[route]}>
      <LocationProbe />
      <Routes>
        <Route path="/messages/inbox" element={<InboxTab accounts={accounts} />} />
      </Routes>
    </MemoryRouter>
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  api.getMessageInbox.mockResolvedValue({ messages: [], total: 0 });
  api.getMessageDetail.mockResolvedValue(null);
  api.getMessageThread.mockResolvedValue({ messages: [] });
  api.getSettings.mockResolvedValue({});
  api.syncMessageAccount.mockResolvedValue({ status: 'success', newMessages: 0, pruned: 0, total: 0 });
});

it('shows both body refresh actions only with Outlook selected', async () => {
  const accounts = ['gmail', 'outlook', 'teams'].map(type => ({
    ...syncedAccount, id: type, name: type, type, supportsBodyRefresh: type === 'outlook',
  }));
  renderInbox(accounts);
  const picker = screen.getByRole('combobox', { name: 'Account' });

  for (const selected of ['', 'gmail', 'outlook', 'teams']) {
    await act(async () => fireEvent.change(picker, { target: { value: selected } }));
    expect(Boolean(screen.queryByRole('button', { name: 'Fetch Full Content' }))).toBe(selected === 'outlook');
    expect(Boolean(screen.queryByRole('button', { name: 'Re-fetch All Content' }))).toBe(selected === 'outlook');
  }
});

describe('InboxTab socket reconciliation', () => {
  const rows = Array.from({ length: 50 }, (_, i) => ({
    id: `synthetic-${i}`, externalId: `external-${i}`, accountId: syncedAccount.id,
    subject: `Synthetic summary ${i}`, from: { name: 'Example Sender' }, date: HOUR_AGO, preview: 'Compact preview',
  }));

  it('coalesces completed syncs into one bounded summary read without hydrating bodies', async () => {
    api.getMessageInbox.mockResolvedValue({ messages: rows, total: 5000 });
    renderInbox([syncedAccount]);
    await waitFor(() => expect(screen.getAllByText(/^Synthetic summary /)).toHaveLength(50));
    const completed = socket.on.mock.calls.find(([event]) => event === 'messages:sync:completed')[1];
    expect(socket.on.mock.calls.some(([event]) => event === 'messages:sync:message')).toBe(false);
    api.getMessageInbox.mockResolvedValue({ messages: rows.map(row => ({ ...row, subject: row.subject.replace('summary', 'updated') })), total: 5500 });
    act(() => {
      completed({ accountId: syncedAccount.id, newMessages: 500, status: 'success' });
      completed({ accountId: syncedAccount.id, newMessages: 0, status: 'partial' });
    });
    await waitFor(() => expect(screen.getAllByText(/^Synthetic updated /)).toHaveLength(50));
    expect(api.getMessageInbox).toHaveBeenCalledTimes(2);
    expect(api.getMessageInbox).toHaveBeenLastCalledWith({ summary: true }, expect.objectContaining({ silent: true }));
    expect(api.getMessageDetail).not.toHaveBeenCalled();
  });

  it.each([
    ['aggregate', ''],
    ['account-filtered', syncedAccount.id],
  ])('refreshes the %s inbox after a cache change with an empty payload', async (_view, accountId) => {
    const [row] = rows;
    api.getMessageInbox.mockResolvedValue({ messages: [row] });
    renderInbox([syncedAccount]);
    expect(await screen.findByText(row.subject)).toBeInTheDocument();
    if (accountId) {
      await act(async () => fireEvent.change(screen.getByRole('combobox', { name: 'Account' }), { target: { value: accountId } }));
      expect(screen.getByText(row.subject)).toBeInTheDocument();
    }

    const changed = socket.on.mock.calls.filter(([event]) => event === 'messages:changed').at(-1)?.[1];
    expect(changed).toBeTypeOf('function');
    api.getMessageInbox.mockClear().mockResolvedValue({ messages: [] });
    await act(async () => { changed({}); });

    expect(screen.queryByText(row.subject)).not.toBeInTheDocument();
    const params = accountId ? { summary: true, accountId } : { summary: true };
    expect(api.getMessageInbox).toHaveBeenCalledExactlyOnceWith(params, expect.objectContaining({ silent: true }));
    expect(api.getMessageDetail).not.toHaveBeenCalled();
  });

  it('ignores another account completion and reconciles the selected account on reconnect', async () => {
    api.getMessageInbox.mockResolvedValue({ messages: rows, total: 5000 });
    const view = renderInbox([syncedAccount]);
    await waitFor(() => expect(screen.getAllByText(/^Synthetic summary /)).toHaveLength(50));
    fireEvent.change(screen.getByRole('combobox'), { target: { value: syncedAccount.id } });
    await waitFor(() => expect(api.getMessageInbox).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getAllByText(/^Synthetic summary /)).toHaveLength(50));
    const completed = socket.on.mock.calls.filter(([event]) => event === 'messages:sync:completed').at(-1)[1];
    await act(async () => { completed({ accountId: 'other-account', status: 'success' }); });
    expect(api.getMessageInbox).toHaveBeenCalledTimes(2);
    const reconnect = socket.on.mock.calls.filter(([event]) => event === 'connect').at(-1)[1];
    await act(async () => { reconnect(); });
    expect(api.getMessageInbox).toHaveBeenCalledTimes(3);
    expect(api.getMessageInbox).toHaveBeenLastCalledWith({ summary: true, accountId: syncedAccount.id }, expect.objectContaining({ silent: true }));
    view.unmount();
    expect(socket.off).toHaveBeenCalledWith('messages:sync:completed', completed);
    await act(async () => { completed({ accountId: syncedAccount.id, status: 'success' }); });
    expect(api.getMessageInbox).toHaveBeenCalledTimes(3);
  });
});

describe('latestSyncAttempt', () => {
  it('returns null when no account has ever synced', () => {
    expect(latestSyncAttempt([neverSyncedAccount, { ...neverSyncedAccount, id: 'b' }])).toBeNull();
  });

  it('returns null for a missing list rather than throwing', () => {
    expect(latestSyncAttempt(null)).toBeNull();
  });

  it('skips an unparseable timestamp instead of reporting it as the newest sync', () => {
    expect(latestSyncAttempt([{ id: 'a', lastSyncAt: 'not-a-date' }])).toBeNull();
  });

  it('compares parsed dates, not raw strings, so an offset stamp sorts correctly', () => {
    // 2026-01-31T20:00-05:00 is 2026-02-01T01:00Z — later than the Z stamp, even
    // though it sorts earlier lexicographically.
    const zStamp = '2026-02-01T00:00:00.000Z';
    const offsetStamp = '2026-01-31T20:00:00.000-05:00';
    expect(latestSyncAttempt([{ id: 'a', lastSyncAt: zStamp }, { id: 'b', lastSyncAt: offsetStamp }]))
      .toEqual({ id: 'b', lastSyncAt: offsetStamp });
  });

  it('picks the newest timestamp and ignores accounts that never synced', () => {
    const older = '2026-01-01T00:00:00.000Z';
    const newer = '2026-02-01T00:00:00.000Z';
    const accounts = [
      { id: 'a', lastSyncAt: older },
      neverSyncedAccount,
      { id: 'c', lastSyncAt: newer },
    ];
    expect(latestSyncAttempt(accounts)).toBe(accounts[2]);
  });
});

describe('InboxTab empty state', () => {
  it('tells a user with zero accounts to add one, and routes them to Config', async () => {
    renderInbox([]);

    expect(await screen.findByText('No messages yet')).toBeInTheDocument();
    expect(screen.getByText('Add an account and sync to get started')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /add an account/i }));
    expect(await screen.findByText('CONFIG SCREEN')).toBeInTheDocument();
  });

  it('offers a sync when an account exists but has never synced', async () => {
    renderInbox([neverSyncedAccount]);

    expect(await screen.findByText('Nothing synced yet')).toBeInTheDocument();
    expect(screen.getByText('Pull your latest mail to fill the inbox')).toBeInTheDocument();
    // The stale "add an account" advice must be gone once one is configured.
    expect(screen.queryByText('Add an account and sync to get started')).not.toBeInTheDocument();

    const emptyStateSync = screen.getAllByRole('button', { name: /sync unread/i }).at(-1);
    fireEvent.click(emptyStateSync);

    await waitFor(() => expect(api.syncMessageAccount).toHaveBeenCalledTimes(1));
    expect(api.syncMessageAccount).toHaveBeenCalledWith(neverSyncedAccount.id, 'unread', { silent: true });
  });

  it('keeps the never-synced copy when every account sync fails', async () => {
    api.syncMessageAccount.mockRejectedValue(new Error('imap unreachable'));
    renderInbox([neverSyncedAccount]);

    await screen.findByText('Nothing synced yet');
    fireEvent.click(screen.getAllByRole('button', { name: /sync unread/i }).at(-1));

    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    await waitFor(() => expect(api.getMessageInbox).toHaveBeenCalledTimes(2));
    expect(toast.success).not.toHaveBeenCalled();
    expect(screen.getByText('Nothing synced yet')).toBeInTheDocument();
  });

  it.each([
    ['auth-required', 'warning', 'Login required'],
    ['no-browser', 'error', 'No browser tab available'],
    ['extraction-failed', 'error', 'Could not extract messages'],
    ['api-error', 'error', 'The provider API could not complete the sync'],
    ['not-configured', 'error', 'not-configured'],
    ['skipped', 'warning', 'Sync skipped'],
  ])('reports a resolved %s response as an unfinished sync', async (status, level, message) => {
    api.syncMessageAccount.mockResolvedValue({ status, newMessages: 0, pruned: 0, total: 0 });
    renderInbox([neverSyncedAccount]);
    await screen.findByText('Nothing synced yet');
    fireEvent.click(screen.getAllByRole('button', { name: 'Sync Unread' }).at(-1));

    expect(await screen.findByText('Last sync did not finish')).toBeInTheDocument();
    expect(screen.getByText(new RegExp(`Personal: .*?${message}`))).toBeInTheDocument();
    expect(toast[level]).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`^Personal: .*?${message}`)));
    expect(toast.success).not.toHaveBeenCalled();
    expect(screen.queryByText('Your inbox is empty')).not.toBeInTheDocument();
  });

  it('counts successful and partial syncs while naming the account that needs login', async () => {
    const accounts = [
      neverSyncedAccount,
      { ...neverSyncedAccount, id: 'work', name: 'Work' },
      { ...neverSyncedAccount, id: 'other', name: 'Other' },
    ];
    api.syncMessageAccount
      .mockResolvedValueOnce({ status: 'success', newMessages: 3, pruned: 1, total: 3 })
      .mockResolvedValueOnce({ status: 'auth-required', newMessages: 0, pruned: 0, total: 0 })
      .mockResolvedValueOnce({ status: 'partial', reason: 'Only one folder synced', newMessages: 2, pruned: 0, total: 2 });
    renderInbox(accounts);
    await screen.findByText('Nothing synced yet');
    fireEvent.click(screen.getAllByRole('button', { name: 'Sync Unread' }).at(-1));

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Sync complete — 5 new, 1 removed'));
    expect(toast.warning).toHaveBeenCalledWith('Work: Login required — open Browser page to authenticate');
    expect(toast.warning).toHaveBeenCalledWith('Other: Sync incomplete: Only one folder synced');
  });

  it('shows the newest stored failure after reload and links to Sync', async () => {
    const failedAccount = {
      ...neverSyncedAccount, id: 'work', name: 'Work',
      lastSyncAt: new Date().toISOString(), lastSyncStatus: 'auth-required',
    };
    renderInbox([syncedAccount, failedAccount]);

    expect(await screen.findByText('Last sync did not finish')).toBeInTheDocument();
    expect(screen.getByText('Work: Login required — open Browser page to authenticate')).toBeInTheDocument();
    fireEvent.change(screen.getByRole('combobox'), { target: { value: syncedAccount.id } });
    expect(await screen.findByText('No messages match this view')).toBeInTheDocument();
    fireEvent.change(screen.getByRole('combobox'), { target: { value: failedAccount.id } });
    expect(await screen.findByText('Last sync did not finish')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Open Sync' }));
    expect(await screen.findByText('SYNC SCREEN')).toBeInTheDocument();
  });

  it('reports an empty result with the last sync time once a sync has run', async () => {
    renderInbox([syncedAccount]);

    expect(await screen.findByText('Your inbox is empty')).toBeInTheDocument();
    expect(screen.getByText(/last synced 1h ago/i)).toBeInTheDocument();
  });

  it('offers to clear filters when a triage filter is hiding everything', async () => {
    renderInbox([syncedAccount], { route: '/messages/inbox?triage=reply' });

    expect(await screen.findByText('No messages match this view')).toBeInTheDocument();
    expect(screen.getByText(/last synced 1h ago/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /clear filters/i }));

    expect(await screen.findByText('Your inbox is empty')).toBeInTheDocument();
  });

  it('scopes the sync question to the filtered account, not the whole list', async () => {
    const otherNeverSynced = { ...neverSyncedAccount, id: '22222222-2222-2222-2222-222222222222', name: 'Work' };
    renderInbox([syncedAccount, otherNeverSynced]);

    // Unfiltered, one account has synced — so the list is genuinely empty.
    expect(await screen.findByText('Your inbox is empty')).toBeInTheDocument();

    fireEvent.change(screen.getByRole('combobox'), { target: { value: otherNeverSynced.id } });

    // Filtered to the account that has never synced, the other account's
    // timestamp says nothing useful — offer the sync instead.
    expect(await screen.findByText('Nothing synced yet')).toBeInTheDocument();
  });

  it('does not claim there are no accounts when the account list failed to load', async () => {
    renderInbox(null);

    expect(await screen.findByText('Could not load your mail accounts')).toBeInTheDocument();
    expect(screen.queryByText('No messages yet')).not.toBeInTheDocument();
    expect(screen.queryByText('Nothing synced yet')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /open config/i }));
    expect(await screen.findByText('CONFIG SCREEN')).toBeInTheDocument();
  });

  it('says the message list failed to load instead of claiming an empty inbox (#10279)', async () => {
    api.getMessageInbox.mockRejectedValueOnce(new Error('offline'));
    renderInbox([syncedAccount]);

    expect(await screen.findByText('Could not load messages.')).toBeInTheDocument();
    expect(screen.queryByText('Your inbox is empty')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Your inbox is empty')).toBeInTheDocument();
    expect(screen.queryByText('Could not load messages.')).not.toBeInTheDocument();
  });
});

describe('InboxTab sync capability (#9968)', () => {
  const gmail = { ...syncedAccount, syncModes: ['unread', 'full'], hasReadState: true };
  const teams = {
    ...syncedAccount, id: '33333333-3333-3333-3333-333333333333', name: 'Chat', type: 'teams',
    syncModes: ['full'], hasReadState: false,
  };

  it('skips Teams in an aggregate unread sync and says so', async () => {
    renderInbox([gmail, teams]);
    await screen.findByText('Your inbox is empty');

    fireEvent.click(screen.getAllByRole('button', { name: /sync unread/i })[0]);

    await waitFor(() => expect(api.syncMessageAccount).toHaveBeenCalledTimes(1));
    expect(api.syncMessageAccount).toHaveBeenCalledWith(gmail.id, 'unread', { silent: true });
    expect(toast.warning).toHaveBeenCalledWith(expect.stringContaining('Skipping Chat'));
  });

  it('runs Full Sync on every account, Teams included', async () => {
    renderInbox([gmail, teams]);
    await screen.findByText('Your inbox is empty');

    fireEvent.click(screen.getByRole('button', { name: 'Full Sync' }));

    await waitFor(() => expect(api.syncMessageAccount).toHaveBeenCalledTimes(2));
    expect(api.syncMessageAccount).toHaveBeenCalledWith(gmail.id, 'full', { silent: true });
    expect(api.syncMessageAccount).toHaveBeenCalledWith(teams.id, 'full', { silent: true });
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it('offers only Full Sync, in the toolbar and the empty state, when only Teams is in scope', async () => {
    renderInbox([{ ...teams, lastSyncAt: null }]);

    expect(await screen.findByText('Nothing synced yet')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /sync unread/i })).not.toBeInTheDocument();
    const fullSyncButtons = screen.getAllByRole('button', { name: 'Full Sync' });
    expect(fullSyncButtons).toHaveLength(2); // toolbar + empty-state action

    fireEvent.click(fullSyncButtons.at(-1));
    await waitFor(() => expect(api.syncMessageAccount).toHaveBeenCalledWith(teams.id, 'full', { silent: true }));
  });

  it('restores the unread action when the account filter narrows to a capable account', async () => {
    renderInbox([gmail, teams]);
    await screen.findByText('Your inbox is empty');

    fireEvent.change(screen.getByRole('combobox'), { target: { value: teams.id } });
    await act(async () => {});
    expect(screen.queryByRole('button', { name: /sync unread/i })).not.toBeInTheDocument();

    fireEvent.change(screen.getByRole('combobox'), { target: { value: gmail.id } });
    await act(async () => {});
    expect(screen.getAllByRole('button', { name: /sync unread/i }).length).toBeGreaterThan(0);
  });

  it('renders unknown read state neutrally, distinct from read and unread rows', async () => {
    const row = (id, flags) => ({
      id, accountId: gmail.id, threadId: null, subject: `Subject ${id}`, bodyText: 'preview',
      from: { name: `Sender ${id}`, email: `${id}@example.com` }, date: HOUR_AGO, ...flags,
    });
    api.getMessageInbox.mockResolvedValue({ total: 3, messages: [
      row('unread', { isRead: false, isUnread: true }),
      row('read', { isRead: true, isUnread: false }),
      row('unknown', { isRead: null, isUnread: null }),
    ] });
    renderInbox([gmail]);

    const sender = async (id) => (await screen.findByText(`Sender ${id}`));
    expect((await sender('unread')).className).toContain('font-medium');
    expect((await sender('read')).className).toContain('text-gray-400');
    const unknown = await sender('unknown');
    expect(unknown.className).not.toContain('font-medium');
    expect(unknown.className).not.toContain('text-gray-400');
    expect(unknown.closest('div.group').className).not.toContain('opacity-70');
    expect((await sender('read')).closest('div.group').className).toContain('opacity-70');
  });
});

describe('InboxTab message selection URL', () => {
  const message = {
    id: 'message-1',
    accountId: neverSyncedAccount.id,
    subject: 'A message to inspect',
    bodyText: 'Message body',
    from: { name: 'Example Sender' },
    date: '2026-08-16T00:00:00.000Z',
    source: 'gmail',
    evaluation: { action: 'reply', priority: 'medium' },
  };

  it('opens a selected message while preserving triage in the URL and removes selection on back', async () => {
    const { bodyText, ...summary } = message;
    api.getMessageInbox.mockResolvedValue({ messages: [{ ...summary, preview: 'Short preview' }], total: 5000 });
    api.getMessageDetail.mockResolvedValue(message);
    renderInboxWithLocation([neverSyncedAccount], { route: '/messages/inbox?triage=reply' });
    expect(await screen.findByText('Short preview')).toBeInTheDocument();
    expect(api.getMessageInbox).toHaveBeenCalledWith({ summary: true, triage: 'reply' }, expect.objectContaining({ silent: true, signal: expect.any(AbortSignal) }));
    expect(api.getMessageDetail).not.toHaveBeenCalled();

    fireEvent.click(await screen.findByRole('button', { name: /a message to inspect/i }));
    expect(await screen.findByText('Message body')).toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent(
      `/messages/inbox?triage=reply&message=${message.id}&account=${message.accountId}`,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/messages/inbox?triage=reply'));
  });

  it('fetches a URL-selected message when it is missing from the current list', async () => {
    api.getMessageDetail.mockResolvedValue(message);
    renderInboxWithLocation([neverSyncedAccount], {
      route: `/messages/inbox?triage=review&message=${message.id}&account=${message.accountId}`,
    });

    expect(await screen.findByText('Message body')).toBeInTheDocument();
    expect(api.getMessageDetail).toHaveBeenCalledWith(neverSyncedAccount.id, message.id, { silent: true });
    expect(screen.getByTestId('location')).toHaveTextContent(
      `/messages/inbox?triage=review&message=${message.id}&account=${message.accountId}`,
    );
  });

  it.each(['resolve', 'reject'])('ignores a late %s from a previously selected summary', async (outcome) => {
    let finishFirst;
    const pending = new Promise((resolve, reject) => { finishFirst = outcome === 'resolve' ? resolve : reject; });
    const second = { ...message, id: 'message-2', subject: 'Second selection', bodyText: 'Second full body' };
    api.getMessageInbox.mockResolvedValue({ messages: [message, second].map(({ bodyText, ...row }) => ({ ...row, preview: 'Summary only' })), total: 2 });
    api.getMessageDetail.mockReturnValueOnce(pending).mockResolvedValueOnce(second);
    renderInboxWithLocation([neverSyncedAccount]);

    fireEvent.click(await screen.findByRole('button', { name: /a message to inspect/i }));
    await waitFor(() => expect(api.getMessageDetail).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: /second selection/i }));
    expect(await screen.findByText('Second full body')).toBeInTheDocument();
    await act(async () => finishFirst(outcome === 'resolve' ? message : new Error('Synthetic stale failure')));
    expect(screen.getByText('Second full body')).toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent('message=message-2');
    expect(api.getMessageDetail).toHaveBeenCalledTimes(2);
  });

  it('keeps sender text in the row and wraps the toolbar instead of a single overflowing flex', async () => {
    api.getMessageInbox.mockResolvedValue({ messages: [message], total: 1 });
    const { container } = renderInbox([neverSyncedAccount]);

    expect(await screen.findByText('Example Sender')).toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Triage filters' })).toHaveClass('flex-wrap');
    const row = screen.getByText('Example Sender').closest('.group');
    expect(row.className).toMatch(/flex-col/);
    expect(row.className).toMatch(/sm:flex-row/);
    const toolbar = container.querySelector('input[aria-label="Search messages"]').closest('.flex.flex-col');
    expect(toolbar).toBeTruthy();
    expect(toolbar.className).toMatch(/sm:flex-row/);
  });
});

describe('InboxTab triage filter strip (#23811)', () => {
  const message = {
    id: 'message-1',
    accountId: neverSyncedAccount.id,
    subject: 'A message to inspect',
    bodyText: 'Message body',
    from: { name: 'Example Sender' },
    date: '2026-08-16T00:00:00.000Z',
    source: 'gmail',
    evaluation: { action: 'reply', priority: 'medium' },
  };

  it('is a group of pressed-state toggle buttons whose choice lands in the URL', async () => {
    api.getMessageInbox.mockResolvedValue({ messages: [message], total: 1, counts: { all: 1, reply: 1 } });
    renderInboxWithLocation([syncedAccount]);

    const group = await screen.findByRole('group', { name: 'Triage filters' });
    expect(within(group).queryByRole('tab')).toBeNull();
    const filters = within(group).getAllByRole('button');
    expect(filters).toHaveLength(6);
    const allFilter = within(group).getByRole('button', { name: /^All/ });
    expect(allFilter).toHaveAttribute('aria-pressed', 'true');
    expect(within(allFilter).getByText('1')).toBeInTheDocument();

    const replyFilter = within(group).getByRole('button', { name: /^Reply/ });
    await act(async () => fireEvent.click(replyFilter));
    expect(replyFilter).toHaveAttribute('aria-pressed', 'true');
    expect(allFilter).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByTestId('location')).toHaveTextContent('triage=reply');
  });
});

it('retains the requested inbox row and displays the actionable identity conflict', async () => {
  const row = { id: 'requested', accountId: neverSyncedAccount.id, subject: 'Keep this message', from: { name: 'Example Sender' }, date: HOUR_AGO, source: 'gmail' };
  api.getMessageInbox.mockResolvedValue({ messages: [row], total: 1 });
  api.executeMessageAction.mockRejectedValueOnce(Object.assign(new Error('Sync the account and retry.'), { status: 409, code: 'MESSAGE_IDENTITY_CONFLICT' }));
  renderInbox([neverSyncedAccount]);
  expect(await screen.findByText(row.subject)).toBeInTheDocument();
  // The triage filter chips also read "Delete", so scope to the row's own actions.
  const rowActions = () => within(screen.getByText(row.subject).closest('.group'));
  fireEvent.click(rowActions().getByRole('button', { name: 'Delete', exact: true }));
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Sync the account and retry.'));
  expect(api.executeMessageAction).toHaveBeenCalledWith(row.accountId, row.id, 'delete', { silent: true });
  expect(screen.getByText(row.subject)).toBeInTheDocument();
  expect(rowActions().getByRole('button', { name: 'Delete', exact: true })).not.toBeDisabled();
});

it('links the tab to sign in on when an action waited for a sign-in', async () => {
  const row = { id: 'requested', accountId: neverSyncedAccount.id, subject: 'Example message', from: { name: 'Example Sender' }, date: HOUR_AGO, source: 'gmail' };
  api.getMessageInbox.mockResolvedValue({ messages: [row], total: 1 });
  api.executeMessageAction.mockRejectedValueOnce(Object.assign(new Error('Login timed out'), { code: 'PROVIDER_LOGIN_TIMEOUT', context: { livePath: '/browser/live/TAB1' } }));
  renderInbox([neverSyncedAccount]);
  const rowActions = within((await screen.findByText(row.subject)).closest('.group'));
  fireEvent.click(rowActions.getByRole('button', { name: 'Delete', exact: true }));
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Login timed out', { livePath: '/browser/live/TAB1' }));
});

describe('InboxTab deep-linked message read failures', () => {
  const message = {
    id: 'message-1',
    accountId: neverSyncedAccount.id,
    subject: 'A message to inspect',
    bodyText: 'Message body',
    from: { name: 'Example Sender' },
    date: '2026-08-16T00:00:00.000Z',
    source: 'gmail',
  };
  const route = `/messages/inbox?message=${message.id}&account=${message.accountId}`;
  const httpError = (status) => Object.assign(new Error(`HTTP ${status}`), { status });

  it('keeps the selection and offers Retry when the detail read fails', async () => {
    api.getMessageDetail.mockRejectedValueOnce(httpError(503)).mockResolvedValueOnce(message);
    renderInboxWithLocation([neverSyncedAccount], { route });

    expect(await screen.findByText('Could not load this message')).toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent(`message=${message.id}`);

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Message body')).toBeInTheDocument();
    expect(api.getMessageDetail).toHaveBeenCalledTimes(2);
  });

  it('drops a link that names a message the server no longer has', async () => {
    api.getMessageDetail.mockReset().mockRejectedValue(httpError(404));
    renderInboxWithLocation([neverSyncedAccount], { route });

    await waitFor(() => expect(screen.getByTestId('location')).not.toHaveTextContent('message='));
    expect(screen.queryByText('Could not load this message')).not.toBeInTheDocument();
  });

  it('keeps an accountless message deep link when the inbox list read fails', async () => {
    const summaryRow = {
      id: message.id,
      accountId: message.accountId,
      subject: message.subject,
      preview: 'Summary preview',
      from: message.from,
      date: message.date,
      source: message.source,
    };
    api.getMessageInbox
      .mockRejectedValueOnce(new Error('Inbox unavailable'))
      .mockResolvedValue({ messages: [summaryRow], total: 1 });
    api.getMessageDetail.mockResolvedValue(message);

    renderInboxWithLocation([neverSyncedAccount], { route: `/messages/inbox?message=${message.id}` });

    expect(await screen.findByText('Could not load messages.')).toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent(`message=${message.id}`);

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Message body')).toBeInTheDocument();
  });
});

describe('InboxTab paging', () => {
  // A 120-row mailbox behind the same offset/limit/triage contract as the route.
  const mailbox = Array.from({ length: 120 }, (_, i) => ({
    id: `row-${i}`, accountId: syncedAccount.id, subject: `Paged subject ${i}`,
    from: { name: 'Example Sender' }, date: HOUR_AGO, preview: 'Compact preview',
    ...(i === 90 ? { evaluation: { action: 'reply', priority: 'low' } } : {}),
  }));
  const serve = (rows) => async ({ triage, limit = 50, offset = 0 }) => {
    const matched = rows.filter(row => !triage || (row.evaluation?.action || 'untriaged') === triage);
    return {
      messages: matched.slice(offset, offset + limit),
      total: matched.length,
      counts: { all: rows.length, reply: 1, review: 0, archive: 0, delete: 0, untriaged: rows.length - 1 },
    };
  };
  const shown = () => screen.queryAllByText(/^Paged subject /).length;
  const loadMore = () => fireEvent.click(screen.getByRole('button', { name: 'Load more' }));

  it('reaches every message and keeps loaded pages through a live update', async () => {
    api.getMessageInbox.mockImplementation(serve(mailbox));
    renderInbox([syncedAccount]);

    expect(await screen.findByText('Showing 50 of 120')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Untriaged\s*119$/ })).toBeInTheDocument();
    loadMore();
    await screen.findByText('Showing 100 of 120');
    loadMore();
    await screen.findByText('All messages loaded');
    expect(shown()).toBe(120);

    api.getMessageInbox.mockImplementation(serve(mailbox.map(row => ({ ...row, preview: 'Refreshed preview' }))));
    const changed = socket.on.mock.calls.filter(([event]) => event === 'messages:changed').at(-1)[1];
    await act(async () => { changed({}); });
    await waitFor(() => expect(screen.getAllByText('Refreshed preview')).toHaveLength(120));
  });

  it('asks the server for a triage match beyond the first page', async () => {
    api.getMessageInbox.mockImplementation(serve(mailbox));
    renderInbox([syncedAccount], { route: '/messages/inbox?triage=reply' });

    expect(await screen.findByText('Paged subject 90')).toBeInTheDocument();
    expect(shown()).toBe(1);
    expect(screen.queryByRole('button', { name: 'Load more' })).not.toBeInTheDocument();
  });

  it('keeps loaded rows and offers a retry when the next page fails', async () => {
    api.getMessageInbox.mockImplementation(serve(mailbox));
    renderInbox([syncedAccount]);
    await screen.findByText('Showing 50 of 120');

    api.getMessageInbox.mockRejectedValueOnce(new Error('offline'));
    loadMore();
    expect(await screen.findByText('Could not load more messages.')).toBeInTheDocument();
    expect(shown()).toBe(50);
    expect(screen.queryByText('All messages loaded')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Retry loading' }));
    expect(await screen.findByText('Showing 100 of 120')).toBeInTheDocument();
  });

  it('neither skips nor strands rows when new mail arrives before the next page loads', async () => {
    api.getMessageInbox.mockImplementation(serve(mailbox));
    renderInbox([syncedAccount]);
    await screen.findByText('Showing 50 of 120');

    // 60 newer rows, unannounced: an appended offset page would add nothing.
    const newer = Array.from({ length: 60 }, (_, i) => ({ ...mailbox[0], id: `new-${i}`, subject: `Paged subject new ${i}` }));
    api.getMessageInbox.mockImplementation(serve([...newer, ...mailbox]));
    loadMore();

    expect(await screen.findByText('Showing 100 of 180')).toBeInTheDocument();
    expect(screen.getByText('Paged subject new 0')).toBeInTheDocument();
    expect(shown()).toBe(100);
  });

  it('does not strand the spinner when the filter changes while a page loads', async () => {
    api.getMessageInbox.mockImplementation(serve(mailbox));
    renderInbox([syncedAccount]);
    await screen.findByText('Showing 50 of 120');

    let finish;
    api.getMessageInbox.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    loadMore();
    const group = screen.getByRole('group', { name: 'Triage filters' });
    await act(async () => fireEvent.click(within(group).getByRole('button', { name: /^Reply/ })));
    await act(async () => finish(await serve(mailbox)({ offset: 50 })));
    await act(async () => fireEvent.click(within(group).getByRole('button', { name: /^All/ })));

    expect(screen.getByRole('button', { name: 'Load more' })).toBeInTheDocument();
  });
});

describe('fetchFullToastMessage', () => {
  it('reports updated of total', () => {
    expect(fetchFullToastMessage({ updated: 3, total: 5, truncated: false })).toBe('Fetched full content for 3 of 5 messages');
  });
  it('says more remain when truncated', () => {
    expect(fetchFullToastMessage({ updated: 3, total: 5, truncated: true })).toMatch(/more remain/);
  });
  it('says nothing to fetch when total is 0', () => {
    expect(fetchFullToastMessage({ updated: 0, total: 0 })).toBe('Nothing to fetch');
  });
});

it.each([
  [{ type: 'teams' }, false],
  [{ type: 'teams', actions: [] }, false],
  [{ type: 'gmail', actions: ['archive'] }, true],
])('renders only supported inbox actions for %j', async (capabilities, archive) => {
  const account = { ...syncedAccount, ...capabilities };
  const row = {
    id: 'teams-message', accountId: account.id, source: account.type, subject: 'Example message',
    date: HOUR_AGO, evaluation: { action: 'delete', reason: 'Example recommendation' },
  };
  api.getMessageInbox.mockResolvedValueOnce({ messages: [row] });
  renderInbox([account]);
  expect(await screen.findByText(row.subject)).toBeInTheDocument();
  // The triage filter chips share the Archive/Delete labels; assert on the row's own actions.
  const rowActions = within(screen.getByText(row.subject).closest('.group'));
  expect(Boolean(rowActions.queryByRole('button', { name: 'Archive' }))).toBe(archive);
  expect(rowActions.queryByRole('button', { name: /delete/i })).not.toBeInTheDocument();
  expect(rowActions.getByRole('button', { name: 'Review' })).toBeInTheDocument();
});

describe('InboxTab URL-backed filters (#24351)', () => {
  const accounts = [syncedAccount, { ...syncedAccount, id: '22222222-2222-2222-2222-222222222222', name: 'Work' }];

  it('restores the search and account filter from ?q= and ?filterAccount= on load', async () => {
    renderInboxWithLocation(accounts, { route: `/messages/inbox?q=invoice&filterAccount=${accounts[1].id}` });

    expect(screen.getByRole('searchbox', { name: 'Search messages' })).toHaveValue('invoice');
    expect(screen.getByRole('combobox', { name: 'Account' })).toHaveValue(accounts[1].id);
    await waitFor(() => expect(api.getMessageInbox).toHaveBeenCalledWith(
      { summary: true, accountId: accounts[1].id, search: 'invoice' },
      expect.objectContaining({ silent: true }),
    ));
  });

  it('writes the search and account filter to the URL, then clears them without touching an open message link', async () => {
    renderInboxWithLocation(accounts);
    await waitFor(() => expect(api.getMessageInbox).toHaveBeenCalled());

    fireEvent.change(screen.getByRole('searchbox', { name: 'Search messages' }), { target: { value: 'receipt' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Account' }), { target: { value: accounts[0].id } });
    expect(screen.getByTestId('location')).toHaveTextContent(`/messages/inbox?q=receipt&filterAccount=${accounts[0].id}`);
    await waitFor(() => expect(api.getMessageInbox).toHaveBeenLastCalledWith(
      { summary: true, accountId: accounts[0].id, search: 'receipt' },
      expect.objectContaining({ silent: true }),
    ));

    fireEvent.click(screen.getByRole('button', { name: 'Clear Search messages' }));
    expect(screen.getByTestId('location')).toHaveTextContent(`/messages/inbox?filterAccount=${accounts[0].id}`);
    fireEvent.change(screen.getByRole('combobox', { name: 'Account' }), { target: { value: '' } });
    expect(screen.getByTestId('location')).toHaveTextContent(/^\/messages\/inbox$/);
    await waitFor(() => expect(api.getMessageInbox).toHaveBeenLastCalledWith(
      { summary: true },
      expect.objectContaining({ silent: true }),
    ));
  });
});

it('gives the voice index Outlook rows and page buttons, and nothing from Gmail rows (#27283)', async () => {
  const accounts = [
    syncedAccount,
    { ...syncedAccount, id: '22222222-2222-2222-2222-222222222222', name: 'Work', type: 'outlook', email: 'bob@example.com' },
  ];
  const message = (id, account, subject) => ({
    id, accountId: account.id, source: account.type, subject, preview: `${subject} preview`,
    from: { name: `${subject} sender`, email: `${id}@example.com` }, date: HOUR_AGO,
  });
  api.getMessageInbox.mockResolvedValue({
    messages: [message('g1', accounts[0], 'Gmail placeholder'), message('o1', accounts[1], 'Outlook placeholder')],
    total: 2,
  });
  // jsdom does no layout; give the index something that reads as visible.
  Object.defineProperty(HTMLElement.prototype, 'offsetParent', { configurable: true, get() { return this.parentNode; } });
  const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ width: 100, height: 20 });

  renderInbox(accounts);
  await screen.findByText('Outlook placeholder');
  const index = buildIndex({ includeText: true });

  const sent = JSON.stringify(index);
  expect(sent).toContain('Outlook placeholder');
  expect(sent).not.toContain('Gmail placeholder');
  expect(index.elements.some((element) => /sync/i.test(element.label))).toBe(true);
  expect(index.privateOmitted).toBe(true);
  delete HTMLElement.prototype.offsetParent;
  rect.mockRestore();
});
