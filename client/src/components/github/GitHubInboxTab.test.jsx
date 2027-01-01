import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import { expectDistinctButtonNames } from '../../test/buttonNames.js';

const api = vi.hoisted(() => ({
  applyGitHubNotificationAction: vi.fn(),
  clearFinishedGitHubNotifications: vi.fn(),
  getGitHubAccounts: vi.fn(),
  getGitHubNotifications: vi.fn(),
  syncGitHubNotifications: vi.fn(),
}));

vi.mock('../../services/apiGithub.js', () => ({
  applyGitHubNotificationAction: api.applyGitHubNotificationAction,
  clearFinishedGitHubNotifications: api.clearFinishedGitHubNotifications,
  getGitHubAccounts: api.getGitHubAccounts,
  getGitHubNotification: vi.fn(),
  getGitHubNotifications: api.getGitHubNotifications,
  syncGitHubNotifications: api.syncGitHubNotifications,
}));
const toasts = vi.hoisted(() => ({ warning: vi.fn() }));
vi.mock('../ui/Toast', () => ({ default: toasts }));
vi.mock('../../services/socket', () => ({ default: { on: vi.fn(), off: vi.fn(), emit: vi.fn() } }));
vi.mock('./GitHubThreadDrawer', () => ({ default: () => null }));

const GitHubInboxTab = (await import('./GitHubInboxTab')).default;

const accounts = [
  { id: 'acct-a', label: 'Account A', enabled: true, mode: 'read' },
  { id: 'acct-b', label: 'Account B', enabled: true, mode: 'read' },
];
const list = { notifications: [], counts: {}, sync: {} };

const deferred = () => {
  let resolve;
  const promise = new Promise((res) => { resolve = res; });
  return { promise, resolve };
};

describe('GitHubInboxTab sync status', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.getGitHubAccounts.mockResolvedValue(accounts);
    api.getGitHubNotifications.mockResolvedValue(list);
  });

  it('keeps Refresh busy until the newest account sync finishes, even if an older one resolves first', async () => {
    const syncs = { 'acct-a': deferred(), 'acct-b': deferred() };
    api.syncGitHubNotifications.mockImplementation((id) => (id ? syncs[id].promise : Promise.resolve([])));
    render(<MemoryRouter><GitHubInboxTab /></MemoryRouter>);

    const select = await screen.findByLabelText('Account');
    await screen.findByRole('button', { name: /Refresh/ });
    fireEvent.change(select, { target: { value: 'acct-a' } });
    fireEvent.change(select, { target: { value: 'acct-b' } });

    const button = await screen.findByRole('button', { name: /Checking…/ });
    await act(async () => { syncs['acct-a'].resolve([]); });
    expect(screen.getByRole('button', { name: /Checking…/ })).toBe(button);
    expect(button.disabled).toBe(true);

    await act(async () => { syncs['acct-b'].resolve([]); });
    const done = await screen.findByRole('button', { name: /Refresh/ });
    expect(done.disabled).toBe(false);
  });
});

describe('GitHubInboxTab mark done', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.getGitHubAccounts.mockResolvedValue(accounts);
    api.getGitHubNotifications.mockResolvedValue({ ...list, counts: { clearable: 3 } });
    api.syncGitHubNotifications.mockResolvedValue([]);
  });

  it('warns with the counts and the first error when only some threads were marked done', async () => {
    api.clearFinishedGitHubNotifications.mockResolvedValue({ cleared: 1, failed: 2, firstError: 'GitHub said no' });
    render(<MemoryRouter><GitHubInboxTab /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: /finished or read done/ }));
    await screen.findByRole('button', { name: /finished or read done/ });
    expect(toasts.warning).toHaveBeenCalledWith('Marked 1 done; 2 failed: GitHub said no');
  });

  it('adds no warning of its own when the clear was refused (the request layer toasts the server message)', async () => {
    api.clearFinishedGitHubNotifications.mockRejectedValue(new Error('GitHub would not mark 3 notifications done: GitHub said no'));
    render(<MemoryRouter><GitHubInboxTab /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: /finished or read done/ }));
    await screen.findByRole('button', { name: /finished or read done/ });
    expect(toasts.warning).not.toHaveBeenCalled();
  });
});

describe('GitHubInboxTab screen reader output', () => {
  const row = (threadId, title, extra = {}) => ({
    accountId: 'acct-a', threadId, repoFullName: 'example/repo', title, htmlUrl: `https://github.com/example/repo/issues/${threadId}`,
    state: 'open', unread: true, readOnGithub: false, suspect: false, reason: 'comment', subjectType: 'Issue', signals: [],
    updatedAt: `2026-10-0${threadId}T10:00:00Z`, agent: { lane: 'notification-resolve', refused: null, pin: null }, ...extra,
  });
  const sync = { 'acct-a': { lastSyncAt: '2026-10-05T10:00:00Z', lastError: null } };

  beforeEach(() => {
    vi.clearAllMocks();
    api.getGitHubAccounts.mockResolvedValue(accounts);
    api.syncGitHubNotifications.mockResolvedValue([]);
  });

  it('names the thread in every row button', async () => {
    const pullRequest = { number: 7, mergeEligible: true, doReviewEligible: true, reviewEligible: true };
    api.getGitHubNotifications.mockResolvedValue({ ...list, sync, notifications: [
      row('4', 'Example crash', { claimIssue: 4, decision: 'suggest-done' }), row('3', 'Example typo', { claimIssue: 3, decision: 'suggest-done' }),
      row('2', 'Example fix', { pullRequest, deployment: { name: 'Deploy' } }), row('1', 'Example docs', { pullRequest, deployment: { name: 'Deploy' } }),
    ] });
    render(<MemoryRouter><GitHubInboxTab /></MemoryRouter>);
    expect(await screen.findByRole('button', { name: 'Done: Example crash' })).toBeInTheDocument();
    for (const name of ['Merge: Example fix', 'Do:Review: Example fix', 'Untrusted:Review: Example fix', 'Review deployment: Example fix', 'Claim issue: Example typo']) {
      expect(screen.getByRole('button', { name })).toBeInTheDocument();
    }
    expect(screen.getByRole('link', { name: 'Open: Example docs' })).toBeInTheDocument();
    expect(screen.getAllByRole('img', { name: 'Unread' })).toHaveLength(4);
    expectDistinctButtonNames();
  });

  it('announces the clear inbox when the last notification leaves', async () => {
    const last = row('1', 'Example crash');
    api.getGitHubNotifications.mockResolvedValue({ ...list, sync, notifications: [last] });
    api.applyGitHubNotificationAction.mockResolvedValue({ ...last, state: 'done', unread: false });
    render(<MemoryRouter><GitHubInboxTab /></MemoryRouter>);
    const done = await screen.findByRole('button', { name: 'Done: Example crash' });
    // A screen reader only reads text added to a region that was already there.
    const regions = screen.getAllByRole('status');
    fireEvent.click(done);
    expect(regions).toContain(await screen.findByText('Your inbox is clear.'));
  });
});

describe('GitHubInboxTab paging and repository filter', () => {
  const row = (threadId, repoFullName, title) => ({
    accountId: 'acct-a', threadId, repoFullName, title, state: 'open', unread: true, readOnGithub: false, suspect: false,
    reason: 'comment', subjectType: 'Issue', signals: [], updatedAt: '2026-10-01T10:00:00Z',
  });
  const facets = [{ repoFullName: 'example/repo', count: 3 }, { repoFullName: 'example/other', count: 2 }];
  // Rows here share `updatedAt`, so the server lists them by thread id, descending. A later
  // page must continue that order, or a first-page re-read treats its rows as departed.
  const firstPage = () => [row('3', 'example/repo', 'Repo one'), row('2', 'example/repo', 'Repo two')];
  const laterPage = () => [row('1', 'example/repo', 'Repo three')];

  beforeEach(() => {
    vi.clearAllMocks();
    api.getGitHubAccounts.mockResolvedValue(accounts);
    api.syncGitHubNotifications.mockResolvedValue([]);
  });

  it('loads the next page by cursor, lists repositories outside the first page, and re-queries the server on selection', async () => {
    api.getGitHubNotifications.mockImplementation(async ({ cursor, repo }) => {
      if (repo === 'example/other') return { ...list, notifications: [row('5', 'example/other', 'Other five')], nextCursor: null, facets };
      if (cursor === 'page-2') return { notifications: laterPage(), nextCursor: null };
      return { ...list, notifications: firstPage(), nextCursor: 'page-2', facets };
    });
    render(<MemoryRouter><GitHubInboxTab /></MemoryRouter>);

    await screen.findByText('Repo one');
    // example/other has no row on the first page but is still a filter choice with its count.
    expect(screen.getAllByRole('option', { name: 'example/other (2)' })).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: /Load more \(3 not shown\)/ }));
    await screen.findByText('Repo three');
    expect(screen.getByText('Repo one')).toBeTruthy();
    expect(api.getGitHubNotifications).toHaveBeenCalledWith(expect.objectContaining({ cursor: 'page-2', repo: null }), expect.anything());

    fireEvent.click(screen.getByRole('button', { name: /example\/other/ }));
    await screen.findByText('Other five');
    expect(screen.queryByText('Repo one')).toBeNull();
    expect(api.getGitHubNotifications).toHaveBeenCalledWith(expect.objectContaining({ repo: 'example/other', cursor: null }), expect.anything());
  });

  it('keeps the appended page when the check on open finishes while that page is still loading', async () => {
    const sync = deferred();
    const nextPage = deferred();
    api.syncGitHubNotifications.mockReturnValue(sync.promise);
    api.getGitHubNotifications.mockImplementation(async ({ cursor }) => (cursor
      ? nextPage.promise
      : { ...list, notifications: firstPage(), nextCursor: 'page-2', facets }));
    render(<MemoryRouter><GitHubInboxTab /></MemoryRouter>);

    await screen.findByText('Repo one');
    await waitFor(() => expect(api.syncGitHubNotifications).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: /Load more/ }));
    // The check's first-page re-read queues behind the cursor read and runs right after it.
    await act(async () => { sync.resolve([]); });
    await act(async () => { nextPage.resolve({ notifications: laterPage(), nextCursor: null }); });

    expect(api.getGitHubNotifications.mock.calls.map(([query]) => query.cursor)).toEqual([null, 'page-2', null]);
    expect(screen.getByText('Repo three')).toBeTruthy();
    expect(screen.getByText('Repo one')).toBeTruthy();
  });
});

describe('GitHubInboxTab empty state before any sync', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.getGitHubAccounts.mockResolvedValue(accounts);
    api.syncGitHubNotifications.mockResolvedValue([]);
  });

  it('says GitHub has not been checked and offers Check now instead of an all-clear', async () => {
    api.getGitHubNotifications.mockResolvedValue({ ...list, sync: {} });
    render(<MemoryRouter><GitHubInboxTab /></MemoryRouter>);

    await screen.findByText('GitHub has not been checked yet.');
    expect(screen.queryByText('Your inbox is clear.')).toBeNull();
    expect(screen.queryByText('Nothing suspicious.')).toBeNull();
  });

  it('runs the same refresh as the header button from Check now, disabled while syncing', async () => {
    const first = deferred();
    const second = deferred();
    api.getGitHubNotifications.mockResolvedValue({ ...list, sync: {} });
    api.syncGitHubNotifications.mockImplementationOnce(() => first.promise).mockImplementationOnce(() => second.promise);
    render(<MemoryRouter><GitHubInboxTab /></MemoryRouter>);

    // The mount sync (which waits for the account list) owns the button until it finishes.
    const mountCheck = await screen.findByRole('button', { name: 'Check now' });
    await waitFor(() => expect(mountCheck.disabled).toBe(true));
    await act(async () => { first.resolve([]); });
    fireEvent.click(await screen.findByRole('button', { name: 'Check now' }));
    expect(api.syncGitHubNotifications).toHaveBeenCalledTimes(2);
    expect((await screen.findByRole('button', { name: 'Check now' })).disabled).toBe(true);
    await act(async () => { second.resolve([]); });
    expect((await screen.findByRole('button', { name: 'Check now' })).disabled).toBe(false);
  });

  it('shows the normal messages once a sync has completed with nothing to show', async () => {
    api.getGitHubNotifications.mockResolvedValue({ ...list, sync: { 'acct-a': { lastSyncAt: '2026-12-22T10:00:00Z' } } });
    render(<MemoryRouter><GitHubInboxTab /></MemoryRouter>);

    await screen.findByText('Your inbox is clear.');
    expect(screen.queryByText('GitHub has not been checked yet.')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Check now' })).toBeNull();
  });
});

describe('GitHubInboxTab with no active account', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.getGitHubNotifications.mockResolvedValue({ ...list, sync: {} });
    api.syncGitHubNotifications.mockResolvedValue([]);
  });

  it('with no accounts, says so, links to Add one, skips the check and offers no Check now', async () => {
    api.getGitHubAccounts.mockResolvedValue([]);
    render(<MemoryRouter><GitHubInboxTab /></MemoryRouter>);

    await screen.findByText('No GitHub accounts yet.');
    expect(screen.getByRole('link', { name: 'Add one' }).getAttribute('href')).toBe('/devtools/github/accounts');
    expect(screen.queryByRole('button', { name: 'Check now' })).toBeNull();
    expect(screen.queryByText('GitHub has not been checked yet.')).toBeNull();
    expect(api.syncGitHubNotifications).not.toHaveBeenCalled();
    expect((screen.getByRole('button', { name: /Refresh/ })).disabled).toBe(true);
  });

  it('with only paused accounts, says they are paused, links to Open Accounts and skips the check', async () => {
    api.getGitHubAccounts.mockResolvedValue([
      { id: 'acct-a', label: 'Account A', enabled: true, mode: 'disabled' },
      { id: 'acct-b', label: 'Account B', enabled: false, mode: 'read' },
    ]);
    render(<MemoryRouter><GitHubInboxTab /></MemoryRouter>);

    await screen.findByText('All GitHub accounts are paused, so nothing is checked.');
    expect(screen.getByRole('link', { name: 'Open Accounts' }).getAttribute('href')).toBe('/devtools/github/accounts');
    expect(screen.queryByRole('button', { name: 'Check now' })).toBeNull();
    expect(api.syncGitHubNotifications).not.toHaveBeenCalled();
  });

  it('with an active account never checked, still checks on open and offers Check now', async () => {
    api.getGitHubAccounts.mockResolvedValue(accounts);
    render(<MemoryRouter><GitHubInboxTab /></MemoryRouter>);

    await screen.findByText('GitHub has not been checked yet.');
    await waitFor(() => expect(api.syncGitHubNotifications).toHaveBeenCalledTimes(1));
    expect(screen.queryByText('All GitHub accounts are paused, so nothing is checked.')).toBeNull();
  });

  it('when the account list fails to load, shows neither message and still checks on open', async () => {
    api.getGitHubAccounts.mockRejectedValue(new Error('accounts unavailable'));
    render(<MemoryRouter><GitHubInboxTab /></MemoryRouter>);

    await screen.findByText('GitHub has not been checked yet.');
    await waitFor(() => expect(api.syncGitHubNotifications).toHaveBeenCalledTimes(1));
    expect(screen.queryByText('No GitHub accounts yet.')).toBeNull();
    expect(screen.queryByText('All GitHub accounts are paused, so nothing is checked.')).toBeNull();
  });
});
