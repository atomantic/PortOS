import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import { expectDistinctButtonNames } from '../../test/buttonNames.js';
import GitHubReposTab from './GitHubReposTab';

const api = vi.hoisted(() => ({
  getGitHubRepos: vi.fn(),
  getGitHubSecrets: vi.fn(),
  getGitHubStatus: vi.fn(),
  updateGitHubRepo: vi.fn(),
  syncGitHubSecret: vi.fn(),
  deleteGitHubSecret: vi.fn(),
  removeGitHubRepo: vi.fn(),
  startGitHubSignIn: vi.fn(),
  gitHubSignInEventsUrl: vi.fn(),
  cancelGitHubSignIn: vi.fn(),
}));
const toast = vi.hoisted(() => ({ success: vi.fn(), warning: vi.fn(), error: vi.fn() }));

vi.mock('../../services/apiGithub.js', () => api);
vi.mock('../ui/Toast', () => ({ default: toast }));

const repo = (managedSecrets) => ({
  name: 'demo', fullName: 'example/demo', flags: { npmProject: true }, managedSecrets
});

const renderTab = async (managedSecrets) => {
  api.getGitHubRepos.mockResolvedValue({ 'example/demo': repo(managedSecrets) });
  render(<MemoryRouter><GitHubReposTab /></MemoryRouter>);
  return screen.findByRole('checkbox', { name: 'DEPLOY_KEY' });
};

beforeEach(() => {
  vi.clearAllMocks();
  api.getGitHubSecrets.mockResolvedValue({ DEPLOY_KEY: { hasValue: true }, NPM_TOKEN: { hasValue: true } });
  api.getGitHubStatus.mockResolvedValue({ authenticated: true, login: 'example', githubUser: 'example' });
  api.updateGitHubRepo.mockImplementation(async (_fullName, { managedSecrets }) => repo(managedSecrets));
});

describe('GitHubReposTab secret assignment', () => {
  it('assigns a saved secret without dropping the NPM assignment', async () => {
    const chip = await renderTab(['NPM_TOKEN']);
    expect(screen.queryByRole('checkbox', { name: 'NPM_TOKEN' })).toBeNull();

    fireEvent.click(chip);

    expect(api.updateGitHubRepo).toHaveBeenCalledWith(
      'example/demo', { managedSecrets: ['NPM_TOKEN', 'DEPLOY_KEY'] }, { silent: true }
    );
    await waitFor(() => expect(chip.checked).toBe(true));
  });

  it('unassigns a secret and keeps the other assignments', async () => {
    const chip = await renderTab(['NPM_TOKEN', 'DEPLOY_KEY']);

    fireEvent.click(chip);

    expect(api.updateGitHubRepo).toHaveBeenCalledWith(
      'example/demo', { managedSecrets: ['NPM_TOKEN'] }, { silent: true }
    );
    await waitFor(() => expect(chip.checked).toBe(false));
  });

  it('points to the repo list instead of reporting success when no repo is assigned', async () => {
    api.syncGitHubSecret.mockResolvedValue({ synced: 0, failed: 0, errors: [] });
    await renderTab([]);

    fireEvent.click(screen.getByRole('button', { name: 'Sync to Repos: DEPLOY_KEY' }));

    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith(expect.stringContaining('Repositories list')));
    expect(toast.success).not.toHaveBeenCalled();
  });
});

describe('GitHubReposTab secret deletion', () => {
  it('deletes only after the inline confirm and applies the returned repos', async () => {
    api.deleteGitHubSecret.mockResolvedValue({
      name: 'NPM_TOKEN',
      repos: { 'example/demo': { ...repo([]), flags: { npmProject: false } } },
    });
    await renderTab(['NPM_TOKEN']);

    fireEvent.click(screen.getByRole('button', { name: 'Delete: NPM_TOKEN' }));
    const confirm = within(screen.getByRole('group', { name: 'Delete secret NPM_TOKEN?' }));
    expect(confirm.getByText(/Repositories using it: 1\. NPM is turned off/)).toBeTruthy();
    expect(confirm.getByText(/Copies already on GitHub stay there/)).toBeTruthy();
    expect(api.deleteGitHubSecret).not.toHaveBeenCalled();

    fireEvent.click(confirm.getByRole('button', { name: 'Delete' }));

    await waitFor(() => expect(screen.queryByText('NPM_TOKEN', { selector: 'span.font-mono' })).toBeNull());
    expect(api.deleteGitHubSecret).toHaveBeenCalledWith('NPM_TOKEN', { silent: true });
    expect(screen.getByRole('checkbox', { name: 'NPM: example/demo' }).checked).toBe(false);
    expect(screen.getAllByRole('button', { name: /^Sync to Repos/ })).toHaveLength(1);
  });
});

describe('GitHubReposTab repository missing from GitHub', () => {
  const missing = { ...repo(['DEPLOY_KEY']), missingFromRemote: '2026-03-15T12:00:00.000Z' };
  const present = { ...repo([]), name: 'live', fullName: 'example/live' };

  beforeEach(async () => {
    api.getGitHubRepos.mockResolvedValue({ 'example/demo': missing, 'example/live': present });
    api.removeGitHubRepo.mockResolvedValue({ fullName: 'example/demo' });
    render(<MemoryRouter><GitHubReposTab /></MemoryRouter>);
    await screen.findByRole('link', { name: 'demo' });
  });

  it('warns on that row only and disables its archive control', () => {
    expect(screen.getAllByText(/Not found on GitHub.*Deleted, renamed, or this account lost access/)).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: /^Remove from list/ })).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Archive: example/demo' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Archive: example/live' })).toBeEnabled();
  });

  it('removes the row only after the inline confirm', async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Remove from list: example/demo' }));
    expect(api.removeGitHubRepo).not.toHaveBeenCalled();
    expect(screen.getByText(/returns without its current settings/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));

    await waitFor(() => expect(screen.queryByRole('link', { name: 'demo' })).toBeNull());
    expect(api.removeGitHubRepo).toHaveBeenCalledWith('example/demo', { silent: true });
    expect(screen.getByRole('link', { name: 'live' })).toBeTruthy();
  });

  it('names the repositories a secret sync skipped', async () => {
    api.syncGitHubSecret.mockResolvedValue({ synced: 1, failed: 0, errors: [], skipped: ['example/demo'] });

    fireEvent.click(screen.getByRole('button', { name: 'Sync to Repos: DEPLOY_KEY' }));

    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith(expect.stringContaining('not found on GitHub: example/demo')));
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('names the repositories a secret sync canceled after deletion', async () => {
    api.syncGitHubSecret.mockResolvedValue({
      synced: 3,
      failed: 0,
      errors: [],
      skipped: [],
      canceled: ['example/repo-4', 'example/repo-5'],
    });

    fireEvent.click(screen.getByRole('button', { name: 'Sync to Repos: DEPLOY_KEY' }));

    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith(expect.stringContaining('Canceled after secret deletion: example/repo-4, example/repo-5')));
    expect(toast.success).not.toHaveBeenCalled();
  });
});

describe('GitHubReposTab names and states', () => {
  beforeEach(async () => {
    const live = { ...repo([]), name: 'live', fullName: 'example/live' };
    const old = { ...repo([]), name: 'old', fullName: 'example/old', isArchived: true, flags: {} };
    api.getGitHubRepos.mockResolvedValue({ 'example/demo': repo([]), 'example/live': live, 'example/old': old });
    render(<MemoryRouter><GitHubReposTab /></MemoryRouter>);
    await screen.findByRole('link', { name: 'demo' });
  });

  it('exposes the chosen filter as pressed and announces the count it leaves', () => {
    const filters = within(screen.getByRole('group', { name: 'Filter repositories' }));
    expect(filters.getAllByRole('button', { pressed: true }).map((button) => button.textContent)).toEqual(['All']);
    const count = screen.getByText('3 repos');
    expect(count).toHaveAttribute('role', 'status');
    fireEvent.click(filters.getByRole('button', { name: 'Archived' }));
    expect(filters.getAllByRole('button', { pressed: true }).map((button) => button.textContent)).toEqual(['Archived']);
    expect(count).toHaveTextContent('1 repo (filtered)');
  });

  it('names the sort order its button switches to', () => {
    fireEvent.click(screen.getByRole('button', { name: 'Sort by name' }));
    expect(screen.getByRole('button', { name: 'Sort by recent activity' })).toBeInTheDocument();
  });

  it('names the repository or secret in every row control', () => {
    expect(screen.getByRole('button', { name: 'Unarchive: example/old' })).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'NPM: example/live' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Delete: DEPLOY_KEY' })).toBeInTheDocument();
    expectDistinctButtonNames();
  });
});

describe('GitHubReposTab empty list after a sync', () => {
  it('says the current account has nothing to show instead of never loaded', async () => {
    api.getGitHubRepos.mockResolvedValue({});
    api.getGitHubStatus.mockResolvedValue({ authenticated: true, login: 'example', lastRepoSync: '2026-01-01T00:00:00Z' });
    render(<MemoryRouter><GitHubReposTab /></MemoryRouter>);
    expect(await screen.findByText('No repos to show for the current GitHub account. Sync again to reload them.')).toBeInTheDocument();
    expect(screen.queryByText('No repos loaded yet.')).not.toBeInTheDocument();
  });
});
