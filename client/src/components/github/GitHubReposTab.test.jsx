import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import GitHubReposTab from './GitHubReposTab';

const api = vi.hoisted(() => ({
  getGitHubRepos: vi.fn(),
  getGitHubSecrets: vi.fn(),
  getGitHubStatus: vi.fn(),
  updateGitHubRepo: vi.fn(),
  syncGitHubSecret: vi.fn(),
  removeGitHubRepo: vi.fn(),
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

    fireEvent.click(screen.getAllByRole('button', { name: 'Sync to Repos' })[0]);

    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith(expect.stringContaining('Repositories list')));
    expect(toast.success).not.toHaveBeenCalled();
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
    expect(screen.getAllByRole('button', { name: 'Remove from list' })).toHaveLength(1);
    const [first, second] = screen.getAllByRole('button', { name: 'Archive' });
    expect([first.disabled, second.disabled].sort()).toEqual([false, true]);
  });

  it('removes the row only after the inline confirm', async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Remove from list' }));
    expect(api.removeGitHubRepo).not.toHaveBeenCalled();
    expect(screen.getByText(/returns without its current settings/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));

    await waitFor(() => expect(screen.queryByRole('link', { name: 'demo' })).toBeNull());
    expect(api.removeGitHubRepo).toHaveBeenCalledWith('example/demo', { silent: true });
    expect(screen.getByRole('link', { name: 'live' })).toBeTruthy();
  });

  it('names the repositories a secret sync skipped', async () => {
    api.syncGitHubSecret.mockResolvedValue({ synced: 1, failed: 0, errors: [], skipped: ['example/demo'] });

    fireEvent.click(screen.getAllByRole('button', { name: 'Sync to Repos' })[0]);

    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith(expect.stringContaining('not found on GitHub: example/demo')));
    expect(toast.success).not.toHaveBeenCalled();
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
