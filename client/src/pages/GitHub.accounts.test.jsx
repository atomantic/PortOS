import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from '../lib/router/index.js';

const mock = vi.hoisted(() => ({
  startGitHubSignIn: vi.fn(async () => ({ jobId: 'job-1', host: 'github.com', adopted: false })),
  getGitHubLogins: vi.fn(async () => ({ host: 'github.com', logins: [{ login: 'example-user', active: true }, { login: 'example-other', active: false }] })),
  switchGitHubAccount: vi.fn(async () => ({ host: 'github.com', login: 'example-other', logins: [] })),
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
  getGitHubLogins: mock.getGitHubLogins,
  switchGitHubAccount: mock.switchGitHubAccount,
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
  startGitHubSignIn: mock.startGitHubSignIn,
  gitHubSignInEventsUrl: (jobId) => `/api/github/sign-in/${jobId}/events`,
  cancelGitHubSignIn: vi.fn(),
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

import toast from '../components/ui/Toast';
import GitHub from './GitHub';
import { IMPLICIT } from '../test/githubAccountFixtures.js';
import { expectDistinctButtonNames } from '../test/buttonNames.js';

const renderTab = (tab) => render(
  <MemoryRouter initialEntries={[`/devtools/github/${tab}`]}>
    <Routes>
      <Route path="/devtools/github" element={<GitHub />} />
      <Route path="/devtools/github/:tab" element={<GitHub />} />
      <Route path="/devtools/github/:tab/:accountId/:threadId" element={<GitHub />} />
    </Routes>
  </MemoryRouter>,
);

it('shows the read queue and lowest observed budget without polling GitHub', async () => {
  mock.getGitHubRepos.mockResolvedValue({});
  mock.getGitHubSecrets.mockResolvedValue({});
  mock.getGitHubStatus.mockResolvedValue({
    authenticated: true, status: 'ok',
    requestQueue: { active: 1, queued: 3, waitingForReset: 1, budgets: [
      { resource: 'graphql', remaining: 2, limit: 5000, resetAt: '2026-12-19T19:00:00Z' },
    ] },
  });
  renderTab('repos');
  expect(await screen.findByText('GitHub request queue · 1 running · 3 queued')).toBeInTheDocument();
  expect(screen.getByText(/graphql · 2 of 5,000 available/)).toBeInTheDocument();
  expect(screen.getByText(/background reads are held/)).toBeInTheDocument();
});

// The sign-in job streams its one-time code over SSE; a silent stream is enough to start it.
class SilentEventSource {
  close() {}
  addEventListener() {}
}

beforeEach(() => vi.stubGlobal('EventSource', SilentEventSource));
afterEach(() => vi.unstubAllGlobals());

describe('GitHub account setup', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mock.getGitHubRepos.mockResolvedValue({});
    mock.getGitHubSecrets.mockResolvedValue({});
    mock.getGitHubStatus.mockResolvedValue({
      authenticated: false,
      status: 'not-authenticated',
      login: null,
      remedy: 'Sign in from GitHub › Accounts.',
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

    fireEvent.click(await screen.findByRole('button', { name: 'Sign in with GitHub' }));
    await waitFor(() => expect(mock.startGitHubSignIn).toHaveBeenCalledWith('github.com', { silent: true }));
    // The job's stream opens once the kickoff answers; the code it waits for never arrives here.
    expect(await screen.findByText('Waiting for a code from GitHub')).toBeInTheDocument();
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
      remedy: 'Sign in from GitHub › Accounts.',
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
    expect(screen.getByRole('button', { name: 'Add GitHub account' })).toBeTruthy();
    expect(mock.getGitHubLogins).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Switch GitHub account' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Use @example-other' }));
    await waitFor(() => expect(mock.switchGitHubAccount).toHaveBeenCalledWith('github.com', 'example-other'));
    expect(screen.queryByRole('button', { name: 'Use @example-user' })).toBeNull();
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

  it.each(['cli', 'env'])('shows a quota wait rather than a rejected %s credential', async (credentialSource) => {
    mock.getGitHubStatus.mockResolvedValue({
      authenticated: false, status: 'rate-limited', login: null, credentialSource,
      retryAt: Date.now() + 60_000, remedy: 'Wait for the GitHub quota to reset. Signing in again won’t reset the quota.',
      githubUser: 'legacy-owner', lastRepoSync: null,
    });
    renderTab('repos');
    expect(await screen.findByText('GitHub quota waiting')).toBeInTheDocument();
    expect(screen.getByText(/Retry after/)).toBeInTheDocument();
    expect(screen.getByText(/cached from @legacy-owner/i)).not.toHaveTextContent('Sign in and sync');
    expect(screen.queryByRole('button', { name: 'Sign in with GitHub' })).toBeNull();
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
    fireEvent.click(await screen.findByRole('button', { name: 'Sync to Repos: EXAMPLE_SECRET' }));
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
    expect(screen.getByRole('button', { name: 'Archive: legacy-owner/old-repo' })).toBeDisabled();
    expect(screen.getByRole('checkbox', { name: 'NPM: legacy-owner/old-repo' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Sync to Repos: EXAMPLE_SECRET' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Sync Repos' })).not.toBeDisabled();
  });
});

const renderAccounts = () => renderTab('accounts');

describe('GitHub accounts tab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mock.getGitHubAccounts.mockResolvedValue([IMPLICIT]);
    mock.getGitHubAccountStatus.mockResolvedValue({ id: 'github-com', host: 'github.com', status: 'ok', login: 'octocat', remedy: null, canSignIn: false });
    mock.getProviders.mockResolvedValue({ providers: [
      { id: 'local-llm', name: 'Local LLM', type: 'api' },
      { id: 'cloud-api', name: 'Cloud API', type: 'api' },
      { id: 'cli-agent', name: 'CLI agent', type: 'cli' },
    ] });
  });

  it('lets a Private account allow a cloud provider for AI sorting, local only by default', async () => {
    mock.updateGitHubAccount.mockImplementation(async (id, body) => ({ ...IMPLICIT, ...body, id }));
    renderAccounts();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit: github.com' }));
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
    fireEvent.click(await screen.findByRole('button', { name: 'Edit: github.com' }));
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
    fireEvent.click(await screen.findByRole('button', { name: 'Edit: github.com' }));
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
    fireEvent.click(await screen.findByRole('button', { name: 'Edit: github.com' }));
    fireEvent.change(screen.getByLabelText('Trust'), { target: { value: 'public' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mock.updateGitHubAccount).toHaveBeenCalledWith('github-com', expect.objectContaining({ trust: 'public', allowedProviders: ['cloud-api'] })));
    await waitFor(() => expect(screen.getByText('Public')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: 'Edit: github.com' }));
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
      ? { id, host: 'ghe.example.com', status: 'not-authenticated', login: null, remedy: 'Sign in.', canSignIn: true }
      : { id, host: 'github.com', status: 'ok', login: 'octocat', remedy: null, canSignIn: false }));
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
    fireEvent.click(await screen.findByRole('button', { name: 'Sign in on ghe.example.com: alice @ ghe.example.com' }));
    await waitFor(() => expect(mock.startGitHubSignIn).toHaveBeenCalledWith('ghe.example.com', { silent: true }));
    // The job's stream opens once the kickoff answers; the code it waits for never arrives here.
    expect(await screen.findByText('Waiting for a code from GitHub')).toBeInTheDocument();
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
    expect(screen.queryByLabelText('Trusted authors')).toBeNull();

    fireEvent.click(screen.getByLabelText('Trust every bot on this instance too'));
    fireEvent.change(screen.getByLabelText('Trusted authors'), { target: { value: 'Example-App[bot]\nother-app[bot], ' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Add account' }).at(-1));

    expect(mock.createGitHubAccount).toHaveBeenCalledWith(expect.objectContaining({
      trustInstanceUsers: true, trustInstanceBots: false, trustedBots: ['Example-App[bot]', 'other-app[bot]'],
    }));
    await act(async () => {});
  });

  it('names the account in every card button and announces a rechecked sign-in', async () => {
    const work = { ...IMPLICIT, id: 'acct-2', label: 'Work', host: 'ghe.example.com' };
    mock.getGitHubAccounts.mockResolvedValue([IMPLICIT, work, { ...work, id: 'acct-3', label: 'Lab' }]);
    mock.getGitHubAccountStatus.mockImplementation(async (id) => (id === 'github-com'
      ? { id, host: 'github.com', status: 'ok', login: 'octocat', remedy: null, canSignIn: false }
      : { id, host: 'ghe.example.com', status: 'wrong-account', login: null, remedy: 'Switch.', canSignIn: true }));
    renderAccounts();
    const recheck = await screen.findByRole('button', { name: 'Recheck sign-in: github.com' });
    expect(await screen.findByRole('button', { name: 'Switch GitHub account: Lab' })).toBeInTheDocument();
    expectDistinctButtonNames();

    // The checks that run on arrival stay quiet; only a recheck is announced.
    const region = screen.getAllByRole('status').find((element) => element.textContent === '');
    fireEvent.click(recheck);
    await waitFor(() => expect(region).toHaveTextContent('github.com: Signed in, @octocat'));
    mock.getGitHubAccountStatus.mockRejectedValue(new Error('offline'));
    fireEvent.click(screen.getByRole('button', { name: 'Recheck sign-in: Work' }));
    await waitFor(() => expect(region).toHaveTextContent('Work: Check failed'));
  });

  it('removes an account only after an inline confirmation', async () => {
    mock.deleteGitHubAccount.mockResolvedValue({ id: 'github-com' });
    renderAccounts();
    fireEvent.click(await screen.findByRole('button', { name: 'Remove: github.com' }));
    expect(mock.deleteGitHubAccount).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    expect(mock.deleteGitHubAccount).toHaveBeenCalledWith('github-com');
    expect(await screen.findByText('No GitHub accounts yet.')).toBeTruthy();
  });
});
