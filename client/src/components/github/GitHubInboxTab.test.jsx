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
