import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from '../lib/router/index.js';

const mock = vi.hoisted(() => ({
  getGitHubRepos: vi.fn(),
  getGitHubSecrets: vi.fn(),
  getGitHubStatus: vi.fn(),
  syncGitHubRepos: vi.fn(),
  updateGitHubRepo: vi.fn(),
  setGitHubSecret: vi.fn(),
  syncGitHubSecret: vi.fn(),
  archiveGitHubRepo: vi.fn(),
  unarchiveGitHubRepo: vi.fn(),
  getGitHubAccounts: vi.fn(),
  createGitHubAccount: vi.fn(),
  updateGitHubAccount: vi.fn(),
  deleteGitHubAccount: vi.fn(),
  getGitHubAccountStatus: vi.fn(),
  getGitHubNotifications: vi.fn(),
  claimGitHubNotificationIssue: vi.fn(),
  setGitHubNotificationMute: vi.fn(),
  syncGitHubNotifications: vi.fn(),
  applyGitHubNotificationAction: vi.fn(),
  resolveGitHubNotificationWithAgent: vi.fn(),
  actOnGitHubNotificationPullRequest: vi.fn(),
  clearFinishedGitHubNotifications: vi.fn(),
  getGitHubDeploymentReview: vi.fn(),
  reviewGitHubDeployment: vi.fn(),
  getGitHubNotification: vi.fn(),
  getGitHubAutomations: vi.fn(),
  setGitHubNotificationCadence: vi.fn(),
  getGitHubAutomationActivity: vi.fn(),
  undoGitHubAutomationAction: vi.fn(),
  getGitHubLearnedRules: vi.fn(),
  deleteGitHubLearnedRule: vi.fn(),
  getProviders: vi.fn(),
  getGitHubAudit: vi.fn(),
  runGitHubAudit: vi.fn(),
  applyGitHubAuditSuggestion: vi.fn(),
  getGitHubAuditChanges: vi.fn(),
  undoGitHubAuditChange: vi.fn(),
}));

vi.mock('../services/apiGithub.js', () => ({
  getGitHubRepos: mock.getGitHubRepos,
  getGitHubSecrets: mock.getGitHubSecrets,
  getGitHubStatus: mock.getGitHubStatus,
  syncGitHubRepos: mock.syncGitHubRepos,
  updateGitHubRepo: mock.updateGitHubRepo,
  setGitHubSecret: mock.setGitHubSecret,
  syncGitHubSecret: mock.syncGitHubSecret,
  archiveGitHubRepo: mock.archiveGitHubRepo,
  unarchiveGitHubRepo: mock.unarchiveGitHubRepo,
  getGitHubAccounts: mock.getGitHubAccounts,
  createGitHubAccount: mock.createGitHubAccount,
  updateGitHubAccount: mock.updateGitHubAccount,
  deleteGitHubAccount: mock.deleteGitHubAccount,
  getGitHubAccountStatus: mock.getGitHubAccountStatus,
  getGitHubNotifications: mock.getGitHubNotifications,
  claimGitHubNotificationIssue: mock.claimGitHubNotificationIssue,
  setGitHubNotificationMute: mock.setGitHubNotificationMute,
  syncGitHubNotifications: mock.syncGitHubNotifications,
  applyGitHubNotificationAction: mock.applyGitHubNotificationAction,
  resolveGitHubNotificationWithAgent: mock.resolveGitHubNotificationWithAgent,
  actOnGitHubNotificationPullRequest: mock.actOnGitHubNotificationPullRequest,
  clearFinishedGitHubNotifications: mock.clearFinishedGitHubNotifications,
  getGitHubDeploymentReview: mock.getGitHubDeploymentReview,
  reviewGitHubDeployment: mock.reviewGitHubDeployment,
  getGitHubNotification: mock.getGitHubNotification,
  getGitHubAutomations: mock.getGitHubAutomations,
  setGitHubNotificationCadence: mock.setGitHubNotificationCadence,
  getGitHubAutomationActivity: mock.getGitHubAutomationActivity,
  undoGitHubAutomationAction: mock.undoGitHubAutomationAction,
  getGitHubLearnedRules: mock.getGitHubLearnedRules,
  deleteGitHubLearnedRule: mock.deleteGitHubLearnedRule,
  getGitHubAudit: mock.getGitHubAudit,
  runGitHubAudit: mock.runGitHubAudit,
  applyGitHubAuditSuggestion: mock.applyGitHubAuditSuggestion,
  getGitHubAuditChanges: mock.getGitHubAuditChanges,
  undoGitHubAuditChange: mock.undoGitHubAuditChange,
}));
vi.mock('../services/apiProviders.js', () => ({ getProviders: mock.getProviders }));
vi.mock('../services/apiLocalLlm', () => ({
  getToolUseModels: vi.fn().mockResolvedValue({ models: [] }),
  getVisionModels: vi.fn().mockResolvedValue({ models: [] }),
}));

vi.mock('../services/socket', () => {
  const listeners = new Map();
  return { default: {
    on: vi.fn((event, handler) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(handler);
    }),
    off: vi.fn((event, handler) => listeners.get(event)?.delete(handler)),
    emit: (event, payload) => listeners.get(event)?.forEach((handler) => handler(payload)),
  } };
});
import socket from '../services/socket';

import toast from '../components/ui/Toast';
import GitHub, { GITHUB_PAGE_TABS } from './GitHub';

const renderTab = (tab) => render(
  <MemoryRouter initialEntries={[`/devtools/github/${tab}`]}>
    <Routes>
      <Route path="/devtools/github" element={<GitHub />} />
      <Route path="/devtools/github/:tab" element={<GitHub />} />
      <Route path="/devtools/github/:tab/:accountId/:threadId" element={<GitHub />} />
    </Routes>
  </MemoryRouter>,
);

describe('GitHub account setup', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mock.getGitHubRepos.mockResolvedValue({});
    mock.getGitHubSecrets.mockResolvedValue({});
    mock.getGitHubStatus.mockResolvedValue({
      authenticated: false,
      status: 'not-authenticated',
      login: null,
      remedy: 'Run `gh auth login`.',
      githubUser: null,
      lastRepoSync: null,
    });
  });

  it('distinguishes a failed repository read from a successful empty response', async () => {
    mock.getGitHubRepos.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({});
    renderTab('repos');

    expect(await screen.findByText('Could not load GitHub repositories.')).toBeInTheDocument();
    expect(screen.queryByText('No repos loaded yet.')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('No repos loaded yet.')).toBeInTheDocument();
  });

  it('offers an in-app GitHub login flow and prevents an anonymous repo sync', async () => {
    renderTab('repos');

    const signIn = await screen.findByRole('link', { name: 'Sign in with GitHub' });
    expect(decodeURIComponent(signIn.getAttribute('href'))).toContain('/shell?cmd=gh auth login');
    expect(screen.getByRole('button', { name: 'Sync Repos' })).toBeDisabled();
    expect(screen.getByRole('heading', { level: 1, name: 'GitHub' })).toBeInTheDocument();
    expect(screen.getByLabelText('GitHub views')).toBeInTheDocument();
  });

  it('describes a signed-out legacy cache without rendering a null account', async () => {
    mock.getGitHubStatus.mockResolvedValue({
      authenticated: false,
      status: 'not-authenticated',
      login: null,
      credentialSource: 'cli',
      remedy: 'Run `gh auth login`.',
      githubUser: 'legacy-owner',
      lastRepoSync: null,
    });

    renderTab('repos');

    expect(await screen.findByText(/cached from @legacy-owner/i)).toHaveTextContent(
      'Sign in and sync to replace them',
    );
    expect(screen.queryByText(/@null/)).toBeNull();
  });

  it('shows the active account and enables repo sync when gh is authenticated', async () => {
    mock.getGitHubStatus.mockResolvedValue({
      authenticated: true,
      status: 'ok',
      login: 'example-user',
      remedy: null,
      githubUser: 'example-user',
      lastRepoSync: null,
    });

    renderTab('repos');

    expect(await screen.findByLabelText('GitHub account @example-user')).toBeTruthy();
    expect(screen.queryByText('GitHub connected')).toBeNull();
    expect(screen.getByRole('button', { name: 'Sync Repos' })).not.toBeDisabled();
    fireEvent.click(screen.getByLabelText('GitHub account @example-user'));
    expect(screen.getByRole('link', { name: 'Add GitHub account' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Switch GitHub account' })).toBeTruthy();
  });

  it('explains that an environment token overrides stored CLI accounts', async () => {
    mock.getGitHubStatus.mockResolvedValue({
      authenticated: true,
      status: 'ok',
      login: 'example-user',
      credentialSource: 'env',
      remedy: null,
      githubUser: 'example-user',
      lastRepoSync: null,
    });

    renderTab('repos');

    expect(await screen.findByText(/environment credentials override stored gh accounts/i)).toBeTruthy();
    expect(screen.queryByRole('link', { name: /GitHub account/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Sync Repos' })).not.toBeDisabled();
  });

  it('does not offer a CLI login that an invalid environment token would override', async () => {
    mock.getGitHubStatus.mockResolvedValue({
      authenticated: false,
      status: 'not-authenticated',
      login: null,
      credentialSource: 'env',
      remedy: 'GH_TOKEN or GITHUB_TOKEN is set but GitHub rejected it.',
      githubUser: null,
      lastRepoSync: null,
    });

    renderTab('repos');

    expect(await screen.findByText('GitHub environment credential rejected')).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Sign in with GitHub' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Sync Repos' })).toBeDisabled();
  });

  it('distinguishes an unavailable status check from signed out and disables sync', async () => {
    mock.getGitHubStatus.mockRejectedValue(new Error('status unavailable'));

    renderTab('repos');

    expect(await screen.findByText('GitHub status unavailable')).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Sign in with GitHub' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Sync Repos' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
  });

  it('retries an unavailable authentication check in place', async () => {
    mock.getGitHubStatus
      .mockRejectedValueOnce(new Error('status unavailable'))
      .mockResolvedValueOnce({
        authenticated: true,
        status: 'ok',
        login: 'example-user',
        githubUser: 'example-user',
        lastRepoSync: null,
      });

    renderTab('repos');

    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('@example-user')).toBeTruthy();
    expect(mock.getGitHubStatus).toHaveBeenCalledTimes(2);
  });

  it('warns when GitHub reaches the repository listing limit', async () => {
    mock.getGitHubStatus.mockResolvedValue({
      authenticated: true,
      status: 'ok',
      login: 'example-user',
      githubUser: 'example-user',
      lastRepoSync: null,
    });
    mock.syncGitHubRepos.mockResolvedValue({
      repos: {},
      githubUser: 'example-user',
      lastRepoSync: '2026-01-01T00:00:00.000Z',
      truncated: true,
    });

    renderTab('repos');

    fireEvent.click(await screen.findByRole('button', { name: 'Sync Repos' }));
    expect(await screen.findByText(/200-repository limit/i)).toBeTruthy();
  });

  it('does not mislabel a GitHub network failure as signed out', async () => {
    mock.getGitHubStatus.mockResolvedValue({
      authenticated: false,
      status: 'unreachable',
      login: null,
      credentialSource: 'cli',
      remedy: 'GitHub is unreachable.',
      githubUser: null,
      lastRepoSync: null,
    });

    renderTab('repos');

    expect(await screen.findByText('GitHub status unavailable')).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Sign in with GitHub' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Sync Repos' })).toBeDisabled();
  });

  it('shows an install state instead of offering login when the GitHub CLI is missing', async () => {
    mock.getGitHubStatus.mockResolvedValue({
      authenticated: false,
      status: 'not-installed',
      login: null,
      credentialSource: 'cli',
      remedy: 'Install the GitHub CLI.',
      githubUser: null,
      lastRepoSync: null,
    });

    renderTab('repos');

    expect(await screen.findByText('GitHub CLI required')).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Sign in with GitHub' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Sync Repos' })).toBeDisabled();
  });

  it('shows a load error with Retry when the secrets read fails, and warns when a secret sync reaches too few repos', async () => {
    mock.getGitHubStatus.mockResolvedValue({
      authenticated: true, status: 'ok', login: 'example-user', remedy: null, githubUser: 'example-user', lastRepoSync: null,
    });
    mock.getGitHubSecrets.mockRejectedValueOnce(new Error('settings unreadable'));
    renderTab('repos');
    expect(await screen.findByText(/Could not load managed secrets — settings unreadable/)).toBeTruthy();

    mock.getGitHubSecrets.mockResolvedValue({ EXAMPLE_SECRET: { hasValue: true, updatedAt: null } });
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    const warning = vi.spyOn(toast, 'warning').mockImplementation(() => {});
    mock.syncGitHubSecret.mockResolvedValue({ synced: 0, failed: 3, errors: [{ repo: 'example-org/example-repo', error: 'HTTP 403' }] });
    fireEvent.click(await screen.findByRole('button', { name: 'Sync to Repos' }));
    await waitFor(() => expect(warning).toHaveBeenCalledWith('Sync of EXAMPLE_SECRET: synced to 0 repos, 3 failed: example-org/example-repo: HTTP 403'));
    warning.mockRestore();
  });

  it('blocks cached-repository actions until the newly active account is synced', async () => {
    mock.getGitHubRepos.mockResolvedValue({
      'legacy-owner/old-repo': {
        name: 'old-repo',
        fullName: 'legacy-owner/old-repo',
        description: '',
        isArchived: false,
        pushedAt: null,
        flags: { npmProject: false },
        managedSecrets: ['EXAMPLE_SECRET'],
      },
    });
    mock.getGitHubSecrets.mockResolvedValue({
      EXAMPLE_SECRET: { hasValue: true, updatedAt: null },
    });
    mock.getGitHubStatus.mockResolvedValue({
      authenticated: true,
      status: 'ok',
      login: 'example-user',
      remedy: null,
      githubUser: 'legacy-owner',
      lastRepoSync: null,
    });

    renderTab('repos');

    expect(await screen.findByText(/cached from @legacy-owner/i)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Archive' })).toBeDisabled();
    expect(screen.getByRole('checkbox', { name: 'NPM' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Sync to Repos' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Sync Repos' })).not.toBeDisabled();
  });
});

const renderAccounts = () => renderTab('accounts');

const IMPLICIT = {
  id: 'github-com', label: 'github.com', host: 'github.com', login: null,
  trust: 'public', allowedProviders: null, mode: 'observe', enabled: true, implicit: true,
};

describe('GitHub accounts tab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mock.getGitHubAccounts.mockResolvedValue([IMPLICIT]);
    mock.getGitHubAccountStatus.mockResolvedValue({ id: 'github-com', host: 'github.com', status: 'ok', login: 'octocat', remedy: null, command: null });
    mock.getProviders.mockResolvedValue({ providers: [
      { id: 'local-llm', name: 'Local LLM', type: 'api' },
      { id: 'cloud-api', name: 'Cloud API', type: 'api' },
      { id: 'cli-agent', name: 'CLI agent', type: 'cli' },
    ] });
  });

  it('lets a Private account allow a cloud provider for AI sorting, local only by default', async () => {
    mock.updateGitHubAccount.mockImplementation(async (id, body) => ({ ...IMPLICIT, ...body, id }));
    renderAccounts();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    expect(screen.queryByText(/AI providers allowed/)).toBeNull();
    fireEvent.change(screen.getByLabelText('Trust'), { target: { value: 'private' } });
    expect(await screen.findByLabelText('Cloud API')).toBeTruthy();
    expect(screen.queryByLabelText('CLI agent')).toBeNull();
    fireEvent.click(screen.getByLabelText('Cloud API'));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mock.updateGitHubAccount).toHaveBeenCalledWith('github-com', expect.objectContaining({ trust: 'private', allowedProviders: ['cloud-api'] })));
  });

  it('lets a Private Enterprise account opt in to agents', async () => {
    mock.updateGitHubAccount.mockImplementation(async (id, body) => ({ ...IMPLICIT, ...body, id }));
    renderAccounts();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    expect(screen.queryByLabelText(/Allow agents/)).toBeNull();
    // github.com is never trusted wholesale.
    expect(screen.queryByLabelText('Trust everyone on this instance')).toBeNull();
    fireEvent.change(screen.getByLabelText('Trust'), { target: { value: 'private' } });
    fireEvent.click(await screen.findByLabelText(/Allow agents/));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mock.updateGitHubAccount).toHaveBeenCalledWith('github-com', expect.objectContaining({ trust: 'private', allowAgents: true })));
  });

  it('preserves agent access when editing a Public account label', async () => {
    mock.getGitHubAccounts.mockResolvedValue([{ ...IMPLICIT, allowAgents: true }]);
    mock.updateGitHubAccount.mockImplementation(async (id, body) => ({ ...IMPLICIT, ...body, id }));
    renderAccounts();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByPlaceholderText('Shown on the account card'), { target: { value: 'Work account' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mock.updateGitHubAccount).toHaveBeenCalledWith('github-com', expect.objectContaining({ trust: 'public', label: 'Work account', allowAgents: true })));
  });

  it('preserves provider access across Private, Public, and Private trust edits', async () => {
    let savedAccount = { ...IMPLICIT, trust: 'private', allowedProviders: ['cloud-api'] };
    mock.getGitHubAccounts.mockImplementation(async () => [savedAccount]);
    mock.updateGitHubAccount.mockImplementation(async (id, body) => {
      savedAccount = { ...savedAccount, ...body, id };
      return savedAccount;
    });
    renderAccounts();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByLabelText('Trust'), { target: { value: 'public' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mock.updateGitHubAccount).toHaveBeenCalledWith('github-com', expect.objectContaining({ trust: 'public', allowedProviders: ['cloud-api'] })));
    await waitFor(() => expect(screen.getByText('Public')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByLabelText('Trust'), { target: { value: 'private' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mock.updateGitHubAccount).toHaveBeenLastCalledWith('github-com', expect.objectContaining({ trust: 'private', allowedProviders: ['cloud-api'] })));
    expect(savedAccount.allowedProviders).toEqual(['cloud-api']);
  });

  it('lists each account with its trust level and live sign-in state', async () => {
    renderAccounts();
    expect(await screen.findByText('Signed in')).toBeTruthy();
    expect(screen.getByText('@octocat')).toBeTruthy();
    expect(screen.getByText('Public')).toBeTruthy();
    expect(screen.getByText('Observe')).toBeTruthy();
    expect(mock.getGitHubRepos).not.toHaveBeenCalled();
  });

  it('adds an Enterprise account as Private by default and offers its sign-in command', async () => {
    mock.createGitHubAccount.mockImplementation(async (body) => ({
      ...body, id: 'acct-2', label: 'alice @ ghe.example.com', mode: 'observe', enabled: true, allowedProviders: null,
    }));
    mock.getGitHubAccountStatus.mockImplementation(async (id) => (id === 'acct-2'
      ? { id, host: 'ghe.example.com', status: 'not-authenticated', login: null, remedy: 'Sign in.', command: 'gh auth login --hostname ghe.example.com --web --clipboard' }
      : { id, host: 'github.com', status: 'ok', login: 'octocat', remedy: null, command: null }));
    renderAccounts();

    fireEvent.click(await screen.findByRole('button', { name: 'Add account' }));
    fireEvent.change(screen.getByLabelText('Host'), { target: { value: 'ghe.example.com' } });
    fireEvent.change(screen.getByLabelText('Login'), { target: { value: 'alice' } });
    expect(screen.getByLabelText('Trust').value).toBe('private');
    // An Enterprise host can trust its whole instance, independent of where text goes.
    fireEvent.change(screen.getByLabelText('Trust'), { target: { value: 'public' } });
    fireEvent.click(screen.getByLabelText('Trust everyone on this instance'));
    fireEvent.click(screen.getAllByRole('button', { name: 'Add account' }).at(-1));

    expect(mock.createGitHubAccount).toHaveBeenCalledWith({ host: 'ghe.example.com', login: 'alice', label: '', trust: 'public', allowedProviders: null, allowAgents: false, trustInstanceUsers: true, trustInstanceBots: true, trustedBots: [] });
    const signIn = await screen.findByRole('link', { name: 'Sign in on ghe.example.com' });
    expect(decodeURIComponent(signIn.getAttribute('href'))).toBe('/shell?cmd=gh auth login --hostname ghe.example.com --web --clipboard');
  });

  it('trusts instance bots by default and switches to an explicit bot list when turned off', async () => {
    mock.createGitHubAccount.mockImplementation(async (body) => ({ ...body, id: 'acct-3', label: 'ghe.example.com', mode: 'observe', enabled: true, allowedProviders: null }));
    renderAccounts();

    fireEvent.click(await screen.findByRole('button', { name: 'Add account' }));
    fireEvent.change(screen.getByLabelText('Host'), { target: { value: 'ghe.example.com' } });
    // Private by default, so the provider list loads; settle it before interacting.
    await act(async () => {});
    fireEvent.click(screen.getByLabelText('Trust everyone on this instance'));
    expect(screen.getByLabelText('Trust every bot on this instance too').checked).toBe(true);
    expect(screen.queryByLabelText('Trusted bots')).toBeNull();

    fireEvent.click(screen.getByLabelText('Trust every bot on this instance too'));
    fireEvent.change(screen.getByLabelText('Trusted bots'), { target: { value: 'Example-App[bot]\nother-app[bot], ' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Add account' }).at(-1));

    expect(mock.createGitHubAccount).toHaveBeenCalledWith(expect.objectContaining({
      trustInstanceUsers: true, trustInstanceBots: false, trustedBots: ['Example-App[bot]', 'other-app[bot]'],
    }));
    await act(async () => {});
  });

  it('removes an account only after an inline confirmation', async () => {
    mock.deleteGitHubAccount.mockResolvedValue({ id: 'github-com' });
    renderAccounts();
    fireEvent.click(await screen.findByRole('button', { name: 'Remove' }));
    expect(mock.deleteGitHubAccount).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    expect(mock.deleteGitHubAccount).toHaveBeenCalledWith('github-com');
    expect(await screen.findByText('No GitHub accounts yet.')).toBeTruthy();
  });
});

const NOTIFICATION = {
  accountId: 'github-com', threadId: '101', repoFullName: 'octocat/hello', repoPrivate: false, yourRepo: true,
  reason: 'review_requested', subjectType: 'PullRequest', title: 'Example change', htmlUrl: 'https://github.com/octocat/hello/pull/7',
  unread: true, state: 'open', updatedAt: '2026-10-01T10:00:00.000Z',
};

// The inbox lists, syncs, then lists again on mount. Settle that whole chain
// inside act before the test goes on, so its last state update cannot land
// after the test ends and be reported against a later one.
async function renderInbox(tab = 'inbox') {
  const view = renderTab(tab);
  await waitFor(() => expect(mock.getGitHubNotifications.mock.calls.length).toBeGreaterThanOrEqual(2));
  await act(async () => {
    const pending = [mock.getGitHubAccounts, mock.syncGitHubNotifications, mock.getGitHubNotifications]
      .flatMap((fn) => fn.mock.results.map((result) => result.value));
    await Promise.allSettled(pending);
  });
  return view;
}

describe('GitHub inbox tab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mock.getProviders.mockResolvedValue({ providers: [] });
    mock.getGitHubAccounts.mockResolvedValue([IMPLICIT]);
    mock.syncGitHubNotifications.mockResolvedValue({ results: [] });
    mock.getGitHubNotifications.mockResolvedValue({ notifications: [NOTIFICATION], sync: {} });
  });

  it('offers only accounts active on this instance in the inbox filter', async () => {
    mock.getGitHubAccounts.mockResolvedValue([
      IMPLICIT,
      { ...IMPLICIT, id: 'other', label: 'Other active' },
      { ...IMPLICIT, id: 'disabled', label: 'Disabled mode', mode: 'disabled' },
      { ...IMPLICIT, id: 'off', label: 'Turned off', enabled: false },
    ]);
    await renderInbox();
    const picker = await screen.findByRole('combobox', { name: 'Account' });
    expect([...picker.options].map(option => option.value)).toEqual(['', IMPLICIT.id, 'other']);
  });

  it('says why a thread is here and what state its pull request is in', async () => {
    mock.getGitHubNotifications.mockResolvedValue({ notifications: [{ ...NOTIFICATION,
      subjectStatus: { state: 'open', draft: false, mergeState: 'blocked' } }], sync: {} });
    await renderInbox();
    expect(screen.getByText('Review requested')).toBeTruthy();
    expect(screen.getByText('Review recipient unknown')).toBeTruthy();
    expect(screen.getByText('Blocked: needs review or checks')).toBeTruthy();
    expect(screen.getByRole('img', { name: 'Open pull request' })).toBeTruthy();
  });

  it('uses the shared PR merge choices and applies a successful merge to the inbox immediately', async () => {
    const notification = { ...NOTIFICATION, ruleKind: 'dependabot-pr', trust: 'trusted',
      pullRequestAction: { action: 'do-review', taskId: 'previous-review' },
      pullRequest: { number: 7, mergeEligible: true, doReviewEligible: true, reviewEligible: false } };
    mock.getGitHubNotifications.mockResolvedValue({ notifications: [notification], sync: {} });
    mock.actOnGitHubNotificationPullRequest.mockResolvedValue({ merged: true,
      notification: { ...notification, pullRequest: null, decision: 'suggest-mark-read' } });
    await renderInbox();
    expect(screen.getByRole('button', { name: 'Do:Review' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Resolve with agent' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Merge' }));
    expect(mock.actOnGitHubNotificationPullRequest).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('Merge method for #7'), { target: { value: 'squash' } });
    fireEvent.click(screen.getByRole('button', { name: 'Merge #7' }));
    await waitFor(() => expect(mock.actOnGitHubNotificationPullRequest).toHaveBeenCalledWith('github-com', '101',
      { action: 'merge', method: 'squash', deleteBranch: false }, { silent: true }));
    expect(await screen.findByRole('button', { name: 'Mark done' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Merge' })).toBeNull();
  });

  it('keeps a refused merge visible and offers screened review only where the server allows it', async () => {
    mock.getGitHubNotifications.mockResolvedValue({ notifications: [{ ...NOTIFICATION,
      pullRequest: { number: 7, mergeEligible: true, doReviewEligible: false, reviewEligible: true } }], sync: {} });
    mock.actOnGitHubNotificationPullRequest.mockRejectedValue(new Error('Checks are still pending'));
    await renderInbox();
    expect(screen.getByRole('button', { name: 'Untrusted:Review' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Do:Review' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Merge' }));
    fireEvent.click(screen.getByRole('button', { name: 'Merge #7' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Checks are still pending');
    expect(screen.getByRole('button', { name: 'Merge #7' })).toBeTruthy();
  });

  it('holds notification actions while a PR merge is pending', async () => {
    const notification = { ...NOTIFICATION, pullRequest: { number: 7, mergeEligible: true } };
    mock.getGitHubNotifications.mockResolvedValue({ notifications: [notification], sync: {} });
    let finishMerge;
    mock.actOnGitHubNotificationPullRequest.mockImplementationOnce(() => new Promise(resolve => { finishMerge = resolve; }));
    await renderInbox();
    fireEvent.click(screen.getByRole('button', { name: 'Merge' }));
    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Merge #7' }));
      fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    });
    try {
      expect(screen.getByRole('button', { name: 'Done' })).toBeDisabled();
      expect(mock.applyGitHubNotificationAction).not.toHaveBeenCalled();
    } finally {
      await act(async () => { finishMerge({ merged: true, notification: { ...notification, pullRequest: null } }); });
    }
  });

  it('holds an armed PR merge while a notification action is pending', async () => {
    const notification = { ...NOTIFICATION, pullRequest: { number: 7, mergeEligible: true } };
    mock.getGitHubNotifications.mockResolvedValue({ notifications: [notification], sync: {} });
    let finishDone;
    mock.applyGitHubNotificationAction.mockImplementationOnce(() => new Promise(resolve => { finishDone = resolve; }));
    await renderInbox();
    fireEvent.click(screen.getByRole('button', { name: 'Merge' }));
    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Done' }));
      fireEvent.click(screen.getByRole('button', { name: 'Merge #7' }));
    });
    try {
      expect(screen.getByRole('button', { name: 'Merge #7' })).toBeDisabled();
      expect(mock.actOnGitHubNotificationPullRequest).not.toHaveBeenCalled();
    } finally {
      await act(async () => { finishDone({ ...notification, state: 'done' }); });
    }
  });

  it('links reviews to their owning task queues through completion and preflight handoff', async () => {
    mock.getGitHubNotifications.mockResolvedValue({ notifications: [
      { ...NOTIFICATION, pullRequest: { number: 7, doReviewEligible: true },
        pullRequestAction: { action: 'do-review', taskId: 'user-review', at: 'review-start' } },
      { ...NOTIFICATION, threadId: '102', title: 'Outside change', pullRequest: { number: 8, reviewEligible: true },
        pullRequestAction: { action: 'untrusted-review', taskId: 'review-preflight', at: 'preflight-start' } },
    ], sync: {} });
    await renderInbox();

    act(() => {
      socket.emit('cos:tasks:changed', { task: { id: 'user-review', status: 'completed' } });
      socket.emit('cos:tasks:changed', { task: { id: 'review-preflight', status: 'completed',
        metadata: { preflightResultTaskId: 'system-review' } } });
    });

    expect(screen.getByRole('link', { name: 'Review: Completed — view' }))
      .toHaveAttribute('href', '/cos/tasks?task=user-review&source=user');
    expect(screen.getByRole('link', { name: 'Review: Active — view' }))
      .toHaveAttribute('href', '/cos/tasks?task=system-review&source=internal');
    expect(screen.getByRole('button', { name: 'Do:Review' })).toBeTruthy();
  });

  it('hides Do:Review while a review is active and restores it after completion', async () => {
    mock.getGitHubNotifications.mockResolvedValue({ notifications: [{ ...NOTIFICATION,
      pullRequest: { number: 7, doReviewEligible: true },
      pullRequestAction: { action: 'do-review', taskId: 'user-review', status: 'active', at: 'review-start' } }], sync: {} });
    await renderInbox();
    expect(screen.getByRole('link', { name: 'Review: Active — view' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Do:Review' })).toBeNull();

    act(() => { socket.emit('cos:tasks:changed', { task: { id: 'user-review', status: 'completed' } }); });
    expect(screen.getByRole('button', { name: 'Do:Review' })).toBeTruthy();
  });

  it('opens by default, syncs on arrival, and links only to the stored GitHub page', async () => {
    await renderInbox('');
    expect(await screen.findByText('Example change')).toBeTruthy();
    expect(screen.getByText('Review requested')).toBeTruthy();
    expect(screen.getByText('Your repo')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open' }).getAttribute('href')).toBe(NOTIFICATION.htmlUrl);
    expect(mock.syncGitHubNotifications).toHaveBeenCalledWith(null, { silent: true });
    expect(mock.getGitHubRepos).not.toHaveBeenCalled();
  });

  it('offers Add automation rule from a row, linked to a form prefilled with its kind and repo (#13192)', async () => {
    mock.getGitHubNotifications.mockResolvedValue({ notifications: [{ ...NOTIFICATION, ruleKind: 'review-request' }], sync: {} });
    await renderInbox();
    fireEvent.click(await screen.findByRole('button', { name: 'More actions for Example change' }));
    const link = await screen.findByRole('menuitem', { name: /Add automation rule/ });
    expect(link.getAttribute('href')).toBe('/devtools/github/automations?ruleAccount=github-com&ruleKind=review-request&ruleRepo=octocat%2Fhello');
  });

  it('links a deployment approval to the run waiting on you', async () => {
    const runUrl = 'https://github.com/octocat/hello/actions/runs/4242';
    mock.getGitHubNotifications.mockResolvedValue({
      notifications: [{
        ...NOTIFICATION, reason: 'approval_requested', subjectType: 'WorkflowRun', title: 'Someone requested your review to deploy to an environment',
        decision: 'surface-high', htmlUrl: runUrl, deployment: { runId: 4242, name: 'Deploy (prod)', headBranch: 'main', displayTitle: 'Example change', htmlUrl: runUrl },
      }],
      sync: {},
    });
    await renderInbox();
    expect(await screen.findByText('Deploy approval')).toBeTruthy();
    expect(screen.getByText('Deploy (prod)')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open' }).getAttribute('href')).toBe(runUrl);
  });

  it('shows the server message and a Retry when a deployment review fails', async () => {
    const deployment = { runId: 4242, name: 'Deploy (prod)', headBranch: 'main', displayTitle: 'Example change', htmlUrl: 'https://github.com/octocat/hello/actions/runs/4242' };
    mock.getGitHubNotifications.mockResolvedValue({
      notifications: [{ ...NOTIFICATION, reason: 'approval_requested', subjectType: 'WorkflowRun', decision: 'surface-high', htmlUrl: deployment.htmlUrl, deployment }],
      sync: {},
    });
    mock.getGitHubDeploymentReview.mockResolvedValue({
      runId: 4242,
      environments: [{ environmentId: 11, name: 'prod', canApprove: true, waitTimer: 0, reviewers: ['octocat'] }],
    });
    mock.reviewGitHubDeployment.mockRejectedValueOnce(new Error('GitHub refused the review'));
    mock.reviewGitHubDeployment.mockResolvedValue({ ...NOTIFICATION, state: 'done' });
    await renderInbox();
    fireEvent.click(await screen.findByRole('button', { name: 'Review deployment' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Approve and deploy' }));
    expect(await screen.findByText('GitHub refused the review')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(mock.reviewGitHubDeployment).toHaveBeenCalledTimes(2));
    expect(await screen.findByText('Your inbox is clear.')).toBeTruthy();
  });

  it('approves a waiting deployment from its row, only for environments you can approve', async () => {
    const deployment = { runId: 4242, name: 'Deploy (prod)', headBranch: 'main', displayTitle: 'Example change', htmlUrl: 'https://github.com/octocat/hello/actions/runs/4242' };
    mock.getGitHubNotifications.mockResolvedValue({
      notifications: [{ ...NOTIFICATION, reason: 'approval_requested', subjectType: 'WorkflowRun', decision: 'surface-high', htmlUrl: deployment.htmlUrl, deployment }],
      sync: {},
    });
    mock.getGitHubDeploymentReview.mockResolvedValue({
      runId: 4242,
      environments: [
        { environmentId: 11, name: 'prod', canApprove: true, waitTimer: 0, reviewers: ['octocat'] },
        { environmentId: 12, name: 'prod-eu', canApprove: false, waitTimer: 0, reviewers: ['release-team'] },
      ],
    });
    mock.reviewGitHubDeployment.mockResolvedValue({ ...NOTIFICATION, state: 'done' });
    await renderInbox();
    fireEvent.click(await screen.findByRole('button', { name: 'Review deployment' }));
    expect((await screen.findByLabelText(/^prod$/)).checked).toBe(true);
    expect(screen.getByLabelText(/prod-eu/).disabled).toBe(true);
    expect(screen.getByText(/only release-team can approve/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Approve and deploy' }));
    await waitFor(() => expect(mock.reviewGitHubDeployment).toHaveBeenCalledWith('github-com', '101', { state: 'approved', environmentIds: [11] }, { silent: true }));
    expect(await screen.findByText('Your inbox is clear.')).toBeTruthy();
  });

  it('turns a suggestion into a button that does it, and leaves informational decisions as pills', async () => {
    mock.getGitHubNotifications.mockResolvedValue({
      notifications: [
        { ...NOTIFICATION, threadId: '201', title: 'Quiet thread', decision: 'suggest-mute', reason: 'subscribed' },
        { ...NOTIFICATION, threadId: '202', title: 'Outside PR', decision: 'suggest-untrusted-review', agent: { lane: 'pr-reviewer', refused: 'no-managed-app', pin: null } },
        { ...NOTIFICATION, threadId: '203', title: 'Red main', decision: 'surface', reason: 'ci_activity', subjectType: 'CheckSuite' },
      ],
      sync: {},
    });
    mock.applyGitHubNotificationAction.mockImplementation(async (_account, threadId) => ({ ...NOTIFICATION, threadId, state: 'muted' }));
    await renderInbox();
    fireEvent.click(await screen.findByRole('button', { name: 'Mute' }));
    expect(mock.applyGitHubNotificationAction).toHaveBeenCalledWith('github-com', '201', 'mute');
    // A suggestion whose lane is refused is a disabled button that says why.
    const review = screen.getByRole('button', { name: 'Untrusted:Review' });
    expect(review.disabled).toBe(true);
    expect(document.getElementById(review.getAttribute('aria-describedby'))).toBeTruthy();
    // "Worth a look" is information, not an action.
    expect(screen.getByText('Worth a look').closest('button')).toBeNull();
    await waitFor(() => expect(screen.queryByText('Quiet thread')).toBeNull());
  });

  it('opens the agent picker from a review suggestion', async () => {
    mock.getGitHubNotifications.mockResolvedValue({
      notifications: [{ ...NOTIFICATION, decision: 'suggest-review', agent: { lane: 'do-review', refused: null, pin: null } }],
      sync: {},
    });
    await renderInbox();
    fireEvent.click(await screen.findByRole('button', { name: 'Do:Review' }));
    expect(await screen.findByRole('button', { name: 'Start agent' })).toBeTruthy();
  });

  it('mutes a repo-and-reason from the row and restores it even when that row is hidden', async () => {
    let muted = false;
    const repoMute = { accountId: 'github-com', repoFullName: NOTIFICATION.repoFullName, reason: 'review_requested' };
    const review = { ...NOTIFICATION, ...repoMute, audience: 'team' };
    const comment = { ...NOTIFICATION, title: 'Same repo comment', threadId: '102', reason: 'comment' };
    mock.setGitHubNotificationMute.mockImplementation(async ({ muted: next }) => {
      muted = next;
      return { ...repoMute, muted };
    });
    mock.getGitHubNotifications.mockImplementation(async ({ view }) => ({
      notifications: [...(!muted || view === 'all' ? [{ ...review, mutedInPortOS: muted }] : []), comment],
      mutes: muted ? [{ ...repoMute, accountLabel: 'github.com' }] : [],
      sync: {},
    }));
    await renderInbox();
    expect(await screen.findByText('Current review request: your team')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'More actions for Example change' }));
    fireEvent.click(screen.getByRole('menuitem', { name: `Mute "Review requested" for ${repoMute.repoFullName} in PortOS` }));
    await waitFor(() => expect(screen.queryByText('Example change')).toBeNull());
    expect(screen.getByText('Same repo comment')).toBeTruthy();
    expect(mock.applyGitHubNotificationAction).not.toHaveBeenCalled();
    expect(mock.setGitHubNotificationMute).toHaveBeenCalledWith(expect.objectContaining({ ...repoMute, muted: true }));

    fireEvent.click(screen.getByRole('button', { name: /^All/ }));
    expect(await screen.findByText('Muted in PortOS')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^Inbox/ }));
    fireEvent.click(screen.getByText('Muted notification types (1)'));
    fireEvent.click(screen.getByRole('button', { name: `Unmute Review requested for ${repoMute.repoFullName} (github.com)` }));
    expect(await screen.findByText('Example change')).toBeTruthy();
    expect(mock.setGitHubNotificationMute).toHaveBeenLastCalledWith(expect.objectContaining({ ...repoMute, muted: false }));
  });

  it('can create a type mute from a previously handled row', async () => {
    mock.getGitHubNotifications.mockResolvedValue({
      notifications: [{ ...NOTIFICATION, state: 'done', unread: false }],
      sync: {},
    });
    mock.setGitHubNotificationMute.mockResolvedValue({ muted: true });
    await renderInbox();
    fireEvent.click(screen.getByRole('button', { name: /^Handled/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'More actions for Example change' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /Mute "Review requested"/ }));
    await waitFor(() => expect(mock.setGitHubNotificationMute).toHaveBeenCalledWith(expect.objectContaining({
      accountId: 'github-com', repoFullName: NOTIFICATION.repoFullName, reason: 'review_requested', muted: true,
    })));
    expect(mock.applyGitHubNotificationAction).not.toHaveBeenCalled();
  });

  it('queues the issue-management claim from an eligible inbox issue and keeps the notification open', async () => {
    mock.getGitHubNotifications.mockResolvedValue({ notifications: [
      { ...NOTIFICATION, title: 'Open issue', subjectType: 'Issue', claimIssue: 42 },
      { ...NOTIFICATION, title: 'Closed issue', threadId: '103', subjectType: 'Issue', subjectStatus: { state: 'closed' } },
    ], sync: {} });
    mock.getProviders.mockResolvedValue({ providers: [] });
    mock.claimGitHubNotificationIssue.mockResolvedValue({ taskId: 'task-42', duplicate: false });
    await renderInbox();
    const claim = await screen.findByRole('button', { name: 'Claim issue' });
    expect(screen.getAllByRole('button', { name: 'Claim issue' })).toHaveLength(1);
    fireEvent.click(claim);
    expect(mock.claimGitHubNotificationIssue).not.toHaveBeenCalled();
    const queue = await screen.findByRole('button', { name: 'Queue claim' });
    await waitFor(() => expect(queue.disabled).toBe(false));
    fireEvent.click(queue);
    expect((await screen.findByRole('link', { name: 'Claim queued' })).getAttribute('href'))
      .toBe('/cos/tasks?task=task-42&source=user');
    expect(mock.claimGitHubNotificationIssue).toHaveBeenCalledWith('github-com', '101', { provider: null, model: null, effort: null });
    expect(mock.applyGitHubNotificationAction).not.toHaveBeenCalled();
    expect(screen.getByRole('link', { name: 'Open issue' })).toBeTruthy();
  });

  it('marks a thread done and takes it out of the inbox', async () => {
    mock.applyGitHubNotificationAction.mockResolvedValue({ ...NOTIFICATION, state: 'done', unread: false });
    await renderInbox();
    fireEvent.click(await screen.findByRole('button', { name: 'Done' }));
    expect(mock.applyGitHubNotificationAction).toHaveBeenCalledWith('github-com', '101', 'done');
    expect(await screen.findByText('Your inbox is clear.')).toBeTruthy();
  });

  it('labels handled read threads with where they were read', async () => {
    mock.getGitHubNotifications.mockResolvedValue({
      notifications: [
        { ...NOTIFICATION, unread: false },
        { ...NOTIFICATION, threadId: '102', title: 'Read elsewhere', unread: false, readOnGithub: true },
      ],
      counts: { 'needs-you': 0, handled: 2 }, sync: {},
    });
    await renderInbox();
    fireEvent.click(screen.getByRole('button', { name: /Handled/ }));
    expect(await screen.findByText('Read')).toBeTruthy();
    expect(screen.getByText('Read on GitHub')).toBeTruthy();
  });

  it('marks every finished or read thread done in one tap', async () => {
    mock.getGitHubNotifications.mockResolvedValue({
      notifications: [NOTIFICATION, { ...NOTIFICATION, threadId: '102', title: 'Folded CI notice', decision: 'duplicate' }],
      counts: { 'needs-you': 2, suspect: 0, handled: 0, all: 2, finished: 1, clearable: 3 },
      sync: {},
    });
    mock.clearFinishedGitHubNotifications.mockResolvedValue({ cleared: 1, failed: 0 });
    await renderInbox();
    // The inbox mirrors GitHub's, so a folded duplicate is listed with its pill.
    expect(await screen.findByText('Folded CI notice')).toBeTruthy();
    // Its suggestion is the action itself.
    expect(screen.getAllByRole('button', { name: 'Mark done' }).length).toBe(1);
    fireEvent.click(screen.getByRole('button', { name: 'Mark 3 finished or read done' }));
    await waitFor(() => expect(mock.clearFinishedGitHubNotifications).toHaveBeenCalledWith(null));
  });

  describe('after a server-side change', () => {
    const rowAt = (threadId, title, day) => ({ ...NOTIFICATION, threadId, title, updatedAt: `2026-10-${day}T10:00:00.000Z` });
    const newest = rowAt('103', 'Newest change', '03');
    const middle = rowAt('102', 'Middle change', '02');
    const oldest = rowAt('101', 'Oldest change', '01');
    const changed = () => act(async () => socket.emit('github:notifications:changed', { accountId: 'github-com' }));

    it('removes a row the server no longer lists, and an emptied view reads as clear', async () => {
      mock.getGitHubNotifications.mockResolvedValue({ notifications: [newest, middle], nextCursor: null, sync: {} });
      await renderInbox();
      expect(await screen.findByText('Middle change')).toBeTruthy();
      mock.getGitHubNotifications.mockResolvedValue({ notifications: [newest], nextCursor: null, sync: {} });
      await changed();
      await waitFor(() => expect(screen.queryByText('Middle change')).toBeNull());
      mock.getGitHubNotifications.mockResolvedValue({ notifications: [], nextCursor: null, sync: {} });
      await changed();
      expect(await screen.findByText('Your inbox is clear.')).toBeTruthy();
    });

    it('empties the list after Mark finished or read done, which only the changed event refreshes', async () => {
      mock.getGitHubNotifications.mockResolvedValue({
        notifications: [newest, middle], nextCursor: null, counts: { clearable: 2 }, sync: {},
      });
      mock.clearFinishedGitHubNotifications.mockResolvedValue({ cleared: 2, failed: 0 });
      await renderInbox();
      fireEvent.click(await screen.findByRole('button', { name: 'Mark 2 finished or read done' }));
      await waitFor(() => expect(mock.clearFinishedGitHubNotifications).toHaveBeenCalled());
      mock.getGitHubNotifications.mockResolvedValue({ notifications: [], nextCursor: null, counts: { clearable: 0 }, sync: {} });
      await changed();
      expect(await screen.findByText('Your inbox is clear.')).toBeTruthy();
    });

    it('keeps a row collapsing after Done when the changed event refreshes the list mid-collapse', async () => {
      mock.getGitHubNotifications.mockResolvedValue({ notifications: [newest, middle], nextCursor: null, sync: {} });
      mock.applyGitHubNotificationAction.mockResolvedValue({ ...middle, state: 'done', unread: false });
      await renderInbox();
      fireEvent.click((await screen.findAllByRole('button', { name: 'Done' }))[1]);
      mock.getGitHubNotifications.mockResolvedValue({ notifications: [newest], nextCursor: null, sync: {} });
      await changed();
      await waitFor(() => expect(screen.queryByText('Middle change')).toBeNull());
      expect(screen.getByText('Newest change')).toBeTruthy();
    });

    it('keeps rows from a loaded later page, and corrects one whose action fails because it left the view', async () => {
      mock.getGitHubNotifications.mockImplementation(async ({ cursor }) => (cursor
        ? { notifications: [oldest], nextCursor: null }
        : { notifications: [newest, middle], nextCursor: 'page-2', sync: {} }));
      await renderInbox();
      fireEvent.click(await screen.findByRole('button', { name: /Load more/ }));
      expect(await screen.findByText('Oldest change')).toBeTruthy();
      await changed();
      await waitFor(() => expect(mock.getGitHubNotifications.mock.calls.filter(([args]) => !args.cursor).length).toBeGreaterThanOrEqual(3));
      expect(screen.getByText('Oldest change')).toBeTruthy();

      // The server moved the later-page row out of the view; acting on it fails, then the row is re-read.
      mock.applyGitHubNotificationAction.mockRejectedValue(new Error('Notification already done'));
      mock.getGitHubNotification.mockResolvedValue({ ...oldest, state: 'done', unread: false });
      fireEvent.click(screen.getAllByRole('button', { name: 'Done' }).at(-1));
      await waitFor(() => expect(screen.queryByText('Oldest change')).toBeNull());
      expect(mock.getGitHubNotification).toHaveBeenCalledWith('github-com', '101', expect.objectContaining({ silent: true }));
      expect(screen.getByText('Newest change')).toBeTruthy();
    });
  });

  it('offers Resolve with agent on every open row, runs it on the picked agent, and says why when it cannot', async () => {
    mock.getProviders.mockResolvedValue({ providers: [{ id: 'example-provider', name: 'Example Provider', type: 'cli', enabled: true, models: ['example-model'], defaultModel: 'example-model' }] });
    mock.getGitHubNotifications.mockResolvedValue({
      notifications: [
        { ...NOTIFICATION, agent: { lane: 'notification-resolve', refused: null, pin: { provider: 'example-provider', model: 'example-model' } } },
        { ...NOTIFICATION, threadId: '102', title: 'Alert elsewhere', reason: 'security_alert', agent: { lane: 'dependency-updates', refused: 'no-managed-app', pin: null } },
        { ...NOTIFICATION, threadId: '103', title: 'Outside thread', agent: { lane: 'notification-resolve', refused: 'outside-content', pin: null } },
      ],
      sync: {},
    });
    mock.resolveGitHubNotificationWithAgent.mockResolvedValue({ ...NOTIFICATION, decision: 'handed-off', agent: { lane: 'notification-resolve', refused: 'handed-off', pin: null } });
    await renderInbox();
    expect(await screen.findByText('Add this repo as a PortOS app to resolve it with an agent')).toBeTruthy();
    expect(screen.getByText(/Outside content goes only to the screened/)).toBeTruthy();
    const buttons = screen.getAllByRole('button', { name: 'Resolve with agent' });
    expect(buttons.map((button) => button.disabled)).toEqual([false, true, true]);
    fireEvent.click(buttons[0]);
    // The picker starts from the rule pin or account defaults the server sent.
    const start = await screen.findByRole('button', { name: 'Start agent' });
    await waitFor(() => expect(start.disabled).toBe(false));
    await waitFor(() => expect(screen.getByLabelText(/^Provider/).value).toBe('example-provider'));
    fireEvent.click(start);
    await waitFor(() => expect(mock.resolveGitHubNotificationWithAgent).toHaveBeenCalledWith('github-com', '101', { provider: 'example-provider', model: 'example-model', effort: null }));
    // A handed-off thread stays in the inbox, as it does on GitHub, with its pill.
    expect(await screen.findByText('Handed off')).toBeTruthy();
    expect(screen.getByText('Example change')).toBeTruthy();
    expect(screen.getByText('An agent already has this thread')).toBeTruthy();
  });

  it('links an Agent failed pill to the run that failed', async () => {
    mock.getGitHubNotifications.mockResolvedValue({
      notifications: [{ ...NOTIFICATION, agent: { lane: 'notification-resolve', refused: null, pin: null }, agentFailed: { taskId: 'task-1', agentId: 'agent-7' } }],
      sync: {},
    });
    await renderInbox();
    expect((await screen.findByText('Agent failed')).closest('a').getAttribute('href')).toBe('/cos/agents/agent-7');
    expect(screen.getByRole('button', { name: 'Resolve with agent' }).disabled).toBe(false);
  });

  it('undoes Done locally and a mute by re-subscribing', async () => {
    mock.getGitHubNotifications.mockResolvedValue({
      notifications: [{ ...NOTIFICATION, state: 'done' }, { ...NOTIFICATION, threadId: '102', title: 'Muted change', state: 'muted' }],
      sync: {},
    });
    mock.applyGitHubNotificationAction.mockImplementation(async (_account, threadId) => ({ ...NOTIFICATION, threadId, state: 'open' }));
    await renderInbox();
    fireEvent.click(await screen.findByRole('button', { name: /^Handled/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Back to inbox' }));
    fireEvent.click(screen.getByRole('button', { name: 'Unmute' }));
    await waitFor(() => expect(mock.applyGitHubNotificationAction).toHaveBeenCalledTimes(2));
    expect(mock.applyGitHubNotificationAction).toHaveBeenCalledWith('github-com', '101', 'reopen');
    expect(mock.applyGitHubNotificationAction).toHaveBeenCalledWith('github-com', '102', 'resubscribe');
    await act(async () => {});
  });

  it('shows each view count in its tile and narrows the list to one repository', async () => {
    // Choosing a repository asks the server for just that repository's rows.
    mock.getGitHubNotifications.mockImplementation(async ({ repo }) => ({
      notifications: [NOTIFICATION, { ...NOTIFICATION, threadId: '102', title: 'Other repo change', repoFullName: 'octocat/other' }]
        .filter((row) => !repo || row.repoFullName === repo),
      counts: { 'needs-you': 2, suspect: 0, handled: 14, all: 16, 'with-agents': 3 },
      facets: [{ repoFullName: 'octocat/hello', count: 1 }, { repoFullName: 'octocat/other', count: 1 }],
      sync: {},
    }));
    await renderInbox();
    expect(await screen.findByRole('button', { name: 'Handled 14' })).toBeTruthy();
    expect(screen.getByText('3 with an agent now')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Repository'), { target: { value: 'octocat/other' } });
    await waitFor(() => expect(screen.queryByText('Example change')).toBeNull());
    expect(screen.getByText('Other repo change')).toBeTruthy();
    expect(mock.getGitHubNotifications).toHaveBeenLastCalledWith(expect.objectContaining({ repo: 'octocat/other' }), expect.anything());
  });

  it('shows a failed sync for the account instead of an empty inbox', async () => {
    mock.getGitHubNotifications.mockResolvedValue({
      notifications: [], sync: { 'github-com': { lastSyncAt: null, lastError: 'gh cannot act as github.com (not-authenticated).' } },
    });
    await renderInbox();
    expect((await screen.findByRole('alert')).textContent).toContain('not-authenticated');
  });
});

describe('GitHub inbox triage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mock.getGitHubAccounts.mockResolvedValue([IMPLICIT]);
    mock.syncGitHubNotifications.mockResolvedValue({ results: [] });
  });

  it('shows the recorded decision and trust, filters Suspect, and reloads when the server says the inbox changed', async () => {
    mock.getGitHubNotifications.mockResolvedValue({
      notifications: [{ ...NOTIFICATION, decision: 'suggest-untrusted-review', trust: 'outside', suspect: false, signals: [] }],
      sync: {},
    });
    renderTab('inbox');
    expect(await screen.findByRole('button', { name: 'Untrusted:Review' })).toBeTruthy();
    expect(screen.getByText('Outside')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /^Suspect/ }));
    await waitFor(() => expect(mock.getGitHubNotifications).toHaveBeenLastCalledWith(expect.objectContaining({ accountId: null, view: 'suspect' }), expect.objectContaining({ silent: true })));

    const calls = mock.getGitHubNotifications.mock.calls.length;
    await act(async () => socket.emit('github:notifications:changed', { accountId: 'github-com' }));
    await waitFor(() => expect(mock.getGitHubNotifications.mock.calls.length).toBeGreaterThan(calls));
  });

  it('opens a thread drawer with the rule, spam signals and history', async () => {
    mock.getGitHubNotifications.mockResolvedValue({ notifications: [], sync: {} });
    mock.getGitHubNotification.mockResolvedValue({
      ...NOTIFICATION, decision: 'suspect', trust: 'outside', suspect: true, signals: ['new-account'],
      evidence: { rule: 'spam-signal', actor: 'newcomer', signals: ['new-account'] },
      events: [{ actor: 'automation', kind: 'triaged', detail: { decision: 'suspect', mode: 'observe' }, at: '2026-10-01T10:05:00.000Z' }],
    });
    renderTab('inbox/github-com/101');
    expect(await screen.findByText('Actor account is less than 30 days old')).toBeTruthy();
    expect(screen.getByText(/nothing will act on it automatically/)).toBeTruthy();
    expect(screen.getByText('Triaged: Suspect (observe)')).toBeTruthy();
    expect(mock.getGitHubNotification).toHaveBeenCalledWith('github-com', '101', { silent: true });
  });

  it('shows which lane Autopilot handed a thread to, linked to its app', async () => {
    mock.getGitHubNotifications.mockResolvedValue({ notifications: [], sync: {} });
    mock.getGitHubNotification.mockResolvedValue({
      ...NOTIFICATION, decision: 'handed-off', trust: 'outside', suspect: false, signals: [],
      evidence: { rule: 'review-outside-author', actor: 'mallory', handoff: { lane: 'pr-reviewer', appId: 'app-acme', appName: 'Acme App', pullNumber: 101, requestId: 'demand-1' } },
      events: [{ actor: 'automation', kind: 'handed-off', detail: { lane: 'pr-reviewer', appId: 'app-acme' }, at: '2026-10-01T10:05:00.000Z' }],
    });
    renderTab('inbox/github-com/101');
    expect((await screen.findByRole('link', { name: 'Acme App' })).getAttribute('href')).toBe('/apps/app-acme/pull-requests');
    expect(screen.getByText('Handed off to Untrusted:Review by Autopilot')).toBeTruthy();
  });
});

describe('GitHub automations tab', () => {
  const OVERVIEW = {
    cadence: 'off', cronExpression: null, lastSummary: null,
    accounts: [{ id: 'github-com', label: 'github.com', host: 'github.com', trust: 'public', mode: 'observe', enabled: true, lastSyncAt: null, lastError: null, needsYou: 2, suspect: 1, pending: 0 }],
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mock.getGitHubAutomations.mockResolvedValue(OVERVIEW);
    mock.syncGitHubNotifications.mockResolvedValue({ results: [] });
    mock.getGitHubAutomationActivity.mockResolvedValue({ actions: [] });
    mock.getGitHubLearnedRules.mockResolvedValue({ rules: [] });
  });

  it('configures Dependabot merges with the shared merge options and can apply the saved rule now', async () => {
    mock.getProviders.mockReturnValue(new Promise(() => {}));
    mock.getGitHubAutomations.mockResolvedValue({ ...OVERVIEW, accounts: [{ ...OVERVIEW.accounts[0], mode: 'autopilot',
      agentRules: [], repos: ['octocat/hello'], openByKind: [{ kind: 'dependabot-pr', repo: 'octocat/hello', total: 2, actionable: 2 }] }] });
    mock.updateGitHubAccount.mockImplementation(async (id, data) => ({ id, ...data }));
    render(
      <MemoryRouter initialEntries={['/devtools/github/automations?ruleAccount=github-com&ruleKind=dependabot-pr&ruleRepo=octocat%2Fhello']}>
        <Routes><Route path="/devtools/github/:tab" element={<GitHub />} /></Routes>
      </MemoryRouter>,
    );
    const form = await screen.findByRole('form', { name: 'New automation rule' });
    expect(screen.getByLabelText('Then').value).toBe('merge');
    expect(screen.queryByText('Run with')).toBeNull();
    fireEvent.change(screen.getByLabelText('Merge method for automation'), { target: { value: 'squash' } });
    fireEvent.click(screen.getByLabelText('Delete branch'));
    fireEvent.click(screen.getByLabelText('Apply to these 2 now'));
    expect(screen.getByRole('button', { name: 'Save rule' })).toBeEnabled();
    fireEvent.submit(form);
    await waitFor(() => expect(mock.updateGitHubAccount).toHaveBeenCalledWith('github-com', { agentRules: [expect.objectContaining({
      kind: 'dependabot-pr', repo: 'octocat/hello', action: 'merge', mergeMethod: 'squash', deleteBranch: true,
    })] }));
    await waitFor(() => expect(mock.syncGitHubNotifications).toHaveBeenCalledWith('github-com'));
  });

  it('switches an account to Assist, undoes an action and forgets a learned rule', async () => {
    mock.updateGitHubAccount.mockResolvedValue({ id: 'github-com', mode: 'assist' });
    mock.getGitHubAutomationActivity.mockResolvedValue({ actions: [
      { id: '41', accountId: 'github-com', accountLabel: 'github.com', threadId: '9', action: 'done', title: 'CI failed on feature', repoFullName: 'octocat/hello', at: '2026-10-22T00:00:00Z', undoable: true },
      { id: '42', accountId: 'github-com', accountLabel: 'github.com', threadId: '10', action: 'read', title: 'Merged PR', repoFullName: 'octocat/hello', at: '2026-10-22T00:00:00Z', undoable: false },
    ] });
    mock.getGitHubLearnedRules.mockResolvedValue({ rules: [
      { id: '7', accountId: 'github-com', repoFullName: 'octocat/hello', reason: 'mention', actor: 'alice', decision: 'suggest-done', hits: 2 },
    ] });
    mock.undoGitHubAutomationAction.mockResolvedValue({ threadId: '9', state: 'open' });
    mock.deleteGitHubLearnedRule.mockResolvedValue({ ok: true });
    renderTab('automations');

    fireEvent.change(await screen.findByLabelText('Mode'), { target: { value: 'assist' } });
    await waitFor(() => expect(mock.updateGitHubAccount).toHaveBeenCalledWith('github-com', { mode: 'assist' }));
    expect(await screen.findByText(/Never acts on outside or suspect threads/)).toBeTruthy();

    expect(screen.getAllByRole('button', { name: /Undo/ })).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: /Undo/ }));
    await waitFor(() => expect(mock.undoGitHubAutomationAction).toHaveBeenCalledWith('41'));
    // The post-undo reload settles before the rule is forgotten; the static
    // mock would otherwise serve the rule again to a read that starts later.
    await waitFor(() => expect(mock.getGitHubLearnedRules).toHaveBeenCalledTimes(2));
    await act(async () => {});

    fireEvent.click(screen.getByRole('button', { name: 'Forget rule for octocat/hello' }));
    await waitFor(() => expect(screen.queryByText('octocat/hello', { selector: 'span' })).toBeNull());
    expect(mock.deleteGitHubLearnedRule).toHaveBeenCalledWith('7');
  });

  it('turns on the weekday check in one tap and runs one account now', async () => {
    mock.setGitHubNotificationCadence.mockResolvedValue({ ...OVERVIEW, cadence: 'weekdays-15m' });
    renderTab('automations');
    expect(await screen.findByText('Only when you tap Run now')).toBeTruthy();
    expect(screen.getByText(/2 open · 1 suspect/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Check every 15 min on weekdays' }));
    expect(await screen.findByText('Every 15 minutes on weekdays')).toBeTruthy();
    expect(mock.setGitHubNotificationCadence).toHaveBeenCalledWith('weekdays-15m');

    fireEvent.click(screen.getByRole('button', { name: /Run now/ }));
    await waitFor(() => expect(mock.syncGitHubNotifications).toHaveBeenCalledWith('github-com'));
    await waitFor(() => expect(mock.getGitHubAutomations).toHaveBeenCalledTimes(2));
  });

  it('shows agent rules on a Private account and allows agents, or stops, from its card', async () => {
    const enterprise = { ...OVERVIEW.accounts[0], id: 'ghe', label: 'ghe.example.com', host: 'ghe.example.com', trust: 'private', mode: 'autopilot', agentRules: [], repos: [] };
    mock.getGitHubAutomations.mockResolvedValue({ ...OVERVIEW, accounts: [{ ...enterprise, allowAgents: false }] });
    mock.updateGitHubAccount.mockImplementation(async (id, data) => ({ ...enterprise, id, ...data }));
    renderTab('automations');
    expect(await screen.findByRole('button', { name: /Add rule/ })).toBeTruthy();
    expect(screen.getByText(/start no agent until you allow agents/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Allow agents on this account' }));
    await waitFor(() => expect(mock.updateGitHubAccount).toHaveBeenCalledWith('ghe', { allowAgents: true }));
    fireEvent.click(await screen.findByRole('button', { name: 'Stop allowing agents' }));
    await waitFor(() => expect(mock.updateGitHubAccount).toHaveBeenCalledWith('ghe', { allowAgents: false }));
    expect(await screen.findByRole('button', { name: 'Allow agents on this account' })).toBeTruthy();
  });

  it('sets an account\'s agent defaults for Resolve with agent, and clears them back to CoS defaults', async () => {
    mock.getProviders.mockResolvedValue({ providers: [{ id: 'example-provider', name: 'Example Provider', type: 'cli', enabled: true, models: ['example-model'], defaultModel: 'example-model' }] });
    mock.getGitHubAutomations.mockResolvedValue({ ...OVERVIEW, accounts: [{ ...OVERVIEW.accounts[0], agentDefaults: { provider: 'example-provider', effort: 'high' }, agentRules: [], repos: [] }] });
    mock.updateGitHubAccount.mockImplementation(async (id, data) => ({ ...OVERVIEW.accounts[0], id, ...data }));
    renderTab('automations');
    expect(await screen.findByText(/^Example Provider · high effort/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^Edit$/ }));
    const save = await screen.findByRole('button', { name: 'Save defaults' });
    await waitFor(() => expect(save.disabled).toBe(false));
    await waitFor(() => expect(screen.getByLabelText(/^Provider/).value).toBe('example-provider'));
    fireEvent.change(screen.getByLabelText(/^Provider/), { target: { value: '' } });
    fireEvent.click(save);
    await waitFor(() => expect(mock.updateGitHubAccount).toHaveBeenCalledWith('github-com', { agentDefaults: null }));
    expect(await screen.findByText(/^CoS defaults/)).toBeTruthy();
  });

  it('adds a rule from an inbox row link, shows how many threads it matches and applies it now (#13192)', async () => {
    mock.getGitHubAutomations.mockResolvedValue({
      ...OVERVIEW,
      accounts: [{
        ...OVERVIEW.accounts[0], mode: 'assist', agentRules: [], repos: ['octocat/hello'],
        openByKind: [
          { kind: 'ci-activity', repo: 'octocat/hello', total: 2, actionable: 2 },
          { kind: 'ci-activity', repo: 'octocat/other', total: 3, actionable: 3 },
          { kind: 'mention', repo: 'octocat/hello', total: 4, actionable: 4 },
        ],
      }],
    });
    mock.updateGitHubAccount.mockImplementation(async (id, data) => ({ id, ...data }));
    render(
      <MemoryRouter initialEntries={['/devtools/github/automations?ruleAccount=github-com&ruleKind=ci-activity&ruleRepo=octocat%2Fhello']}>
        <Routes><Route path="/devtools/github/:tab" element={<GitHub />} /></Routes>
      </MemoryRouter>,
    );
    const form = await screen.findByRole('form', { name: 'New automation rule' });
    expect(screen.getByLabelText('When I get').value).toBe('ci-activity');
    expect(screen.getByLabelText('In').value).toBe('octocat/hello');
    expect(screen.getByLabelText('Then').value).toBe('done');
    expect(screen.getByText('Matches 2 open threads now.')).toBeTruthy();
    // All repos is one change away, and counts every repo.
    fireEvent.change(screen.getByLabelText('In'), { target: { value: '*' } });
    expect(screen.getByText('Matches 5 open threads now.')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('In'), { target: { value: 'octocat/hello' } });
    fireEvent.click(screen.getByLabelText('Apply to these 2 now'));
    fireEvent.submit(form);
    await waitFor(() => expect(mock.updateGitHubAccount).toHaveBeenCalledWith('github-com', {
      agentRules: [expect.objectContaining({ kind: 'ci-activity', repo: 'octocat/hello', action: 'done' })],
    }));
    await waitFor(() => expect(mock.syncGitHubNotifications).toHaveBeenCalledWith('github-com'));
    await waitFor(() => expect(screen.queryByRole('form', { name: 'New automation rule' })).toBeNull());
  });

  it('saves and edits owner rules while counting only threads without a repo override', async () => {
    mock.getGitHubAutomations.mockResolvedValue({
      ...OVERVIEW,
      accounts: [{ ...OVERVIEW.accounts[0], mode: 'autopilot',
        agentRules: [{ id: 'quiet', kind: 'review-request', repo: 'octocat/quiet', action: 'leave' }],
        repos: ['octocat/hello', 'octocat/quiet', 'watched/app'],
        openByKind: [
          { kind: 'review-request', repo: 'octocat/hello', total: 2, actionable: 2 },
          { kind: 'review-request', repo: 'octocat/future', total: 3, actionable: 3 },
          { kind: 'review-request', repo: 'octocat/quiet', total: 4, actionable: 4 },
          { kind: 'review-request', repo: 'watched/app', total: 8, actionable: 8 },
        ],
      }],
    });
    mock.updateGitHubAccount.mockImplementation(async (id, data) => ({ id, ...data }));
    renderTab('automations');
    const addOwnerRule = await screen.findByRole('button', { name: /Add rule/ });
    await act(async () => fireEvent.click(addOwnerRule));
    fireEvent.change(screen.getByLabelText('In'), { target: { value: 'octocat/*' } });
    expect(screen.getByText('Matches 5 open threads now.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Save rule' }));
    await waitFor(() => expect(mock.updateGitHubAccount).toHaveBeenCalledWith('github-com', {
      agentRules: [expect.objectContaining({ id: 'quiet' }), expect.objectContaining({ kind: 'review-request', repo: 'octocat/*', action: 'agent' })],
    }));
    const editOwnerRule = await screen.findByRole('button', { name: 'Edit Review requests rule for octocat (all repos)' });
    await act(async () => fireEvent.click(editOwnerRule));
    expect(screen.getByLabelText('In').value).toBe('octocat/*');
    fireEvent.change(screen.getByLabelText('In'), { target: { value: '__owner__' } });
    fireEvent.change(screen.getByLabelText('Account or organization name'), { target: { value: 'new-org' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save rule' }));
    await waitFor(() => expect(mock.updateGitHubAccount).toHaveBeenLastCalledWith('github-com', {
      agentRules: [expect.objectContaining({ id: 'quiet' }), expect.objectContaining({ repo: 'new-org/*', action: 'agent' })],
    }));
    const editCustomOwnerRule = await screen.findByRole('button', { name: 'Edit Review requests rule for new-org (all repos)' });
    await act(async () => fireEvent.click(editCustomOwnerRule));
    expect(screen.getByLabelText('Account or organization name').value).toBe('new-org');
    fireEvent.change(screen.getByLabelText('Account or organization name'), { target: { value: 'bad/name' } });
    expect(screen.getByRole('button', { name: 'Save rule' }).disabled).toBe(true);
  });

  it('adds an agent rule for review requests in one repo and refuses a duplicate', async () => {
    mock.getProviders.mockResolvedValue({ providers: [{ id: 'example-provider', name: 'Example Provider', type: 'cli', enabled: true, models: ['example-model'], defaultModel: 'example-model' }] });
    mock.getGitHubAutomations.mockResolvedValue({
      ...OVERVIEW,
      accounts: [{ ...OVERVIEW.accounts[0], mode: 'autopilot', agentRules: [{ id: 'rule-1', kind: 'review-request', repo: '*', agent: false }], repos: ['octocat/hello'] }],
    });
    mock.updateGitHubAccount.mockImplementation(async (id, data) => ({ id, ...data }));
    renderTab('automations');

    // A stored legacy `agent: false` rule reads as Leave in the inbox.
    expect(await screen.findByText('Leave in the inbox')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Add rule/ }));
    // Same kind and repo as the existing rule: refused until changed.
    expect(await screen.findByText(/There is already a rule/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('In'), { target: { value: 'octocat/hello' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save rule' }));
    await waitFor(() => expect(mock.updateGitHubAccount).toHaveBeenCalledWith('github-com', {
      agentRules: [
        { id: 'rule-1', kind: 'review-request', repo: '*', agent: false },
        expect.objectContaining({ kind: 'review-request', repo: 'octocat/hello', action: 'agent' }),
      ],
    }));
    expect(await screen.findByText('octocat/hello', { selector: 'span' })).toBeTruthy();
  });

  it.each(['agent', 'do-review', 'untrusted-review'])('preserves a saved %s rule pin while its provider catalog is loading', async (action) => {
    let resolveProviders;
    mock.getProviders.mockReturnValue(new Promise((resolve) => { resolveProviders = resolve; }));
    const rule = { id: 'rule-pinned', kind: 'review-request', repo: '*', action, provider: 'example-provider', model: 'example-model', effort: 'high' };
    mock.getGitHubAutomations.mockResolvedValue({ ...OVERVIEW, accounts: [{ ...OVERVIEW.accounts[0], agentRules: [rule], repos: [] }] });
    mock.updateGitHubAccount.mockImplementation(async (id, data) => ({ id, ...data }));
    renderTab('automations');
    const edit = await screen.findByRole('button', { name: 'Edit Review requests rule for All repos' });
    await act(async () => fireEvent.click(edit));
    const form = screen.getByRole('form', { name: 'Edit automation rule' });
    expect(screen.getByRole('button', { name: 'Save rule' })).toBeDisabled();
    fireEvent.submit(form);
    expect(mock.updateGitHubAccount).not.toHaveBeenCalled();

    await act(async () => resolveProviders({ providers: [{ id: 'example-provider', name: 'Example Provider', type: 'cli', enabled: true, models: ['example-model'], defaultModel: 'example-model' }] }));
    await waitFor(() => expect(screen.getByLabelText(/^Provider/)).toHaveValue('example-provider'));
    fireEvent.click(screen.getByRole('button', { name: 'Save rule' }));
    await waitFor(() => expect(mock.updateGitHubAccount).toHaveBeenCalledWith('github-com', { agentRules: [rule] }));
  });

  it('keeps a failed review-rule edit open and applies cleared inherited overrides only after a successful save', async () => {
    mock.getProviders.mockResolvedValue({ providers: [{ id: 'example-provider', name: 'Example Provider', type: 'cli', enabled: true, models: ['example-model'], defaultModel: 'example-model' }] });
    const rule = { id: 'rule-review', kind: 'review-request', repo: '*', action: 'do-review', provider: 'example-provider', model: 'example-model', effort: 'high' };
    mock.getGitHubAutomations.mockResolvedValue({ ...OVERVIEW, accounts: [{ ...OVERVIEW.accounts[0], mode: 'autopilot', agentRules: [rule], repos: [],
      openByKind: [{ kind: 'review-request', repo: 'octocat/hello', total: 1, actionable: 1 }] }] });
    mock.updateGitHubAccount.mockImplementation(async (id, data) => ({ id, ...data })).mockRejectedValueOnce(new Error('Rule save failed'));
    renderTab('automations');
    const edit = await screen.findByRole('button', { name: 'Edit Review requests rule for All repos' });
    await act(async () => fireEvent.click(edit));
    await waitFor(() => expect(screen.getByLabelText(/^Provider/)).toHaveValue('example-provider'));
    fireEvent.change(screen.getByLabelText(/^Provider/), { target: { value: '' } });
    fireEvent.click(screen.getByLabelText('Apply to this 1 now'));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Save rule' })));
    const clearedRule = { ...rule, provider: null, model: null, effort: null };
    expect(mock.updateGitHubAccount).toHaveBeenLastCalledWith('github-com', { agentRules: [clearedRule] });
    expect(screen.getByRole('form', { name: 'Edit automation rule' })).toBeTruthy();
    expect(mock.syncGitHubNotifications).not.toHaveBeenCalled();

    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Save rule' })));
    expect(mock.updateGitHubAccount).toHaveBeenLastCalledWith('github-com', { agentRules: [clearedRule] });
    expect(screen.queryByRole('form', { name: 'Edit automation rule' })).toBeNull();
    expect(mock.syncGitHubNotifications).toHaveBeenCalledWith('github-com');
  });

  it('allows non-agent rule edits while the provider catalog is loading', async () => {
    mock.getProviders.mockReturnValue(new Promise(() => {}));
    const rule = { id: 'rule-done', kind: 'ci-activity', repo: '*', action: 'done' };
    mock.getGitHubAutomations.mockResolvedValue({ ...OVERVIEW, accounts: [{ ...OVERVIEW.accounts[0], agentRules: [rule], repos: [] }] });
    mock.updateGitHubAccount.mockImplementation(async (id, data) => ({ id, ...data }));
    renderTab('automations');
    fireEvent.click(await screen.findByRole('button', { name: 'Edit CI activity rule for All repos' }));
    fireEvent.change(screen.getByLabelText('Then'), { target: { value: 'leave' } });
    const save = screen.getByRole('button', { name: 'Save rule' });
    expect(save).toBeEnabled();
    fireEvent.click(save);
    await waitFor(() => expect(mock.updateGitHubAccount).toHaveBeenCalledWith('github-com', { agentRules: [{ ...rule, action: 'leave' }] }));
  });
});

describe('GitHub audit tab', () => {
  const ACCOUNT = { id: 'github-com', label: 'github.com', host: 'github.com', trust: 'public', mode: 'observe', enabled: true };
  const AUDIT = {
    accountId: 'github-com', accountLabel: 'github.com', ranAt: '2026-10-22T00:00:00Z', windowDays: 30, watchedListed: true,
    summary: { total: 20, acted: 0, handled: 12, repos: 2 },
    suggestions: [
      { id: 'unwatch:acme/noisy', kind: 'unwatch', repo: 'acme/noisy', stats: { total: 8, acted: 0, handled: 0 }, apply: true, applied: false },
      { id: 'actions-failed-only', kind: 'actions-failed-only', repo: null, stats: { total: 12, acted: 0, handled: 12 }, link: 'https://github.com/settings/notifications', applied: false },
    ],
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mock.getGitHubAccounts.mockResolvedValue([ACCOUNT]);
    mock.getGitHubAudit.mockResolvedValue({ audit: null });
    mock.getGitHubAuditChanges.mockResolvedValue({ changes: [] });
  });

  it('runs an audit on tap, applies one change, links the rest, and undoes from the log', async () => {
    mock.runGitHubAudit.mockResolvedValue({ audit: AUDIT });
    mock.applyGitHubAuditSuggestion.mockResolvedValue({ id: '5', kind: 'unwatch', repo: 'acme/noisy' });
    renderTab('audit');
    expect(await screen.findByText(/No audit since PortOS started/)).toBeTruthy();
    expect(mock.runGitHubAudit).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /Run audit/ }));
    expect(await screen.findByText('Unwatch acme/noisy')).toBeTruthy();
    expect(screen.getByText(/20 notifications in 2 repos/)).toBeTruthy();
    expect(screen.getByRole('link', { name: /Open on GitHub/ }).getAttribute('href')).toBe('https://github.com/settings/notifications');

    mock.getGitHubAuditChanges.mockResolvedValue({ changes: [
      { id: '5', accountId: 'github-com', accountLabel: 'github.com', kind: 'unwatch', repo: 'acme/noisy', threadCount: null, appliedAt: '2026-10-22T00:00:00Z', undone: false },
    ] });
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
    expect(await screen.findByText('Applied')).toBeTruthy();
    expect(mock.applyGitHubAuditSuggestion).toHaveBeenCalledWith('github-com', 'unwatch:acme/noisy');

    mock.undoGitHubAuditChange.mockResolvedValue({ id: '5', undone: true });
    fireEvent.click(await screen.findByRole('button', { name: /Undo/ }));
    expect(await screen.findByText('Undone')).toBeTruthy();
    expect(mock.undoGitHubAuditChange).toHaveBeenCalledWith('5');
  });

  it('turns on the monthly audit report for the selected account', async () => {
    mock.updateGitHubAccount.mockResolvedValue({ ...ACCOUNT, auditReport: true });
    renderTab('audit');
    const toggle = await screen.findByLabelText(/Send me this audit monthly/);
    expect(toggle.checked).toBe(false);
    fireEvent.click(toggle);
    await waitFor(() => expect(screen.getByLabelText(/Send me this audit monthly/).checked).toBe(true));
    expect(mock.updateGitHubAccount).toHaveBeenCalledWith('github-com', { auditReport: true });
  });
});

describe('GitHub page shell and nav manifest tabs', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mock.getGitHubRepos.mockResolvedValue({});
    mock.getGitHubSecrets.mockResolvedValue({});
    mock.getGitHubStatus.mockResolvedValue({
      authenticated: false,
      status: 'not-authenticated',
      login: null,
      remedy: 'Run `gh auth login`.',
      githubUser: null,
      lastRepoSync: null,
    });
  });

  it('derives its tab bar from the nav manifest github tabGroup in page order', () => {
    expect(GITHUB_PAGE_TABS.map((tab) => `${tab.id}:${tab.label}:${tab.to}`)).toEqual([
      'inbox:Inbox:/devtools/github/inbox',
      'automations:Automations:/devtools/github/automations',
      'audit:Audit:/devtools/github/audit',
      'repos:Repos:/devtools/github/repos',
      'accounts:Accounts:/devtools/github/accounts',
    ]);
  });

  it('renders the route tab strip as a PageLayout navigation sibling outside PageHeader', async () => {
    const { container } = renderTab('repos');
    await screen.findByRole('heading', { level: 1, name: 'GitHub' });

    const shell = container.firstElementChild;
    const headerBar = shell.children[0];
    const navBar = shell.children[1];
    expect(headerBar).toContainElement(screen.getByRole('heading', { level: 1, name: 'GitHub' }));
    expect(headerBar).not.toContainElement(screen.getByLabelText('GitHub views'));
    expect(navBar).toContainElement(screen.getByLabelText('GitHub views'));
  });
});
