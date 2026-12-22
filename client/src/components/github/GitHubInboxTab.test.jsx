import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';

const api = vi.hoisted(() => ({
  clearFinishedGitHubNotifications: vi.fn(),
  getGitHubAccounts: vi.fn(),
  getGitHubNotifications: vi.fn(),
  syncGitHubNotifications: vi.fn(),
}));

vi.mock('../../services/apiGithub.js', () => ({
  clearFinishedGitHubNotifications: api.clearFinishedGitHubNotifications,
  getGitHubAccounts: api.getGitHubAccounts,
  getGitHubNotification: vi.fn(),
  getGitHubNotifications: api.getGitHubNotifications,
  syncGitHubNotifications: api.syncGitHubNotifications,
}));
const toasts = vi.hoisted(() => ({ warning: vi.fn() }));
vi.mock('../ui/Toast', () => ({ default: toasts }));
vi.mock('../../services/socket', () => ({ default: { on: vi.fn(), off: vi.fn() } }));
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

describe('GitHubInboxTab paging and repository filter', () => {
  const row = (threadId, repoFullName, title) => ({
    accountId: 'acct-a', threadId, repoFullName, title, state: 'open', unread: true, readOnGithub: false, suspect: false,
    reason: 'comment', subjectType: 'Issue', signals: [], updatedAt: '2026-10-01T10:00:00Z',
  });
  const facets = [{ repoFullName: 'example/repo', count: 3 }, { repoFullName: 'example/other', count: 2 }];

  beforeEach(() => {
    vi.clearAllMocks();
    api.getGitHubAccounts.mockResolvedValue(accounts);
    api.syncGitHubNotifications.mockResolvedValue([]);
  });

  it('loads the next page by cursor, lists repositories outside the first page, and re-queries the server on selection', async () => {
    api.getGitHubNotifications.mockImplementation(async ({ cursor, repo }) => {
      if (repo === 'example/other') return { ...list, notifications: [row('5', 'example/other', 'Other five')], nextCursor: null, facets };
      if (cursor === 'page-2') return { notifications: [row('3', 'example/repo', 'Repo three')], nextCursor: null };
      return { ...list, notifications: [row('1', 'example/repo', 'Repo one'), row('2', 'example/repo', 'Repo two')], nextCursor: 'page-2', facets };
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

    // The mount sync owns the button until it finishes.
    expect((await screen.findByRole('button', { name: 'Check now' })).disabled).toBe(true);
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
