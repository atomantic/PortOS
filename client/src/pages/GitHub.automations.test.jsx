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

    fireEvent.click(screen.getByRole('button', { name: 'Forget rule for octocat/hello: mention, @alice' }));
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
    fireEvent.click(screen.getByRole('button', { name: 'Allow agents on this account: ghe.example.com' }));
    await waitFor(() => expect(mock.updateGitHubAccount).toHaveBeenCalledWith('ghe', { allowAgents: true }));
    fireEvent.click(await screen.findByRole('button', { name: 'Stop allowing agents: ghe.example.com' }));
    await waitFor(() => expect(mock.updateGitHubAccount).toHaveBeenCalledWith('ghe', { allowAgents: false }));
    expect(await screen.findByRole('button', { name: 'Allow agents on this account: ghe.example.com' })).toBeTruthy();
  });

  it('sets an account\'s agent defaults for Resolve with agent, and clears them back to CoS defaults', async () => {
    mock.getProviders.mockResolvedValue({ providers: [{ id: 'example-provider', name: 'Example Provider', type: 'cli', enabled: true, models: ['example-model'], defaultModel: 'example-model' }] });
    mock.getGitHubAutomations.mockResolvedValue({ ...OVERVIEW, accounts: [{ ...OVERVIEW.accounts[0], agentDefaults: { provider: 'example-provider', effort: 'high' }, agentRules: [], repos: [] }] });
    mock.updateGitHubAccount.mockImplementation(async (id, data) => ({ ...OVERVIEW.accounts[0], id, ...data }));
    renderTab('automations');
    expect(await screen.findByText(/^Example Provider · high effort/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Edit agent defaults: github.com' }));
    const save = await screen.findByRole('button', { name: 'Save defaults' });
    await waitFor(() => expect(save.disabled).toBe(false));
    await waitFor(() => expect(screen.getByLabelText(/^Provider/).value).toBe('example-provider'));
    fireEvent.change(screen.getByLabelText(/^Provider/), { target: { value: '' } });
    fireEvent.click(save);
    await waitFor(() => expect(mock.updateGitHubAccount).toHaveBeenCalledWith('github-com', { agentDefaults: null }));
    expect(await screen.findByText(/^Chief of Staff defaults/)).toBeTruthy();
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
    const editOwnerRule = await screen.findByRole('button', { name: 'Edit Review requests rule for octocat (all repos): github.com' });
    await act(async () => fireEvent.click(editOwnerRule));
    expect(screen.getByLabelText('In').value).toBe('octocat/*');
    fireEvent.change(screen.getByLabelText('In'), { target: { value: '__owner__' } });
    fireEvent.change(screen.getByLabelText('Account or organization name'), { target: { value: 'new-org' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save rule' }));
    await waitFor(() => expect(mock.updateGitHubAccount).toHaveBeenLastCalledWith('github-com', {
      agentRules: [expect.objectContaining({ id: 'quiet' }), expect.objectContaining({ repo: 'new-org/*', action: 'agent' })],
    }));
    const editCustomOwnerRule = await screen.findByRole('button', { name: 'Edit Review requests rule for new-org (all repos): github.com' });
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
    const edit = await screen.findByRole('button', { name: 'Edit Review requests rule for All repos: github.com' });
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
    const edit = await screen.findByRole('button', { name: 'Edit Review requests rule for All repos: github.com' });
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
    fireEvent.click(await screen.findByRole('button', { name: 'Edit CI activity rule for All repos: github.com' }));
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
    expect(screen.getByText(/20 notifications in 2 repos .* audited /)).toBeTruthy();
    expect(screen.getByRole('link', { name: /Open on GitHub/ }).getAttribute('href')).toBe('https://github.com/settings/notifications');

    mock.getGitHubAuditChanges.mockResolvedValue({ changes: [
      { id: '5', accountId: 'github-com', accountLabel: 'github.com', kind: 'unwatch', repo: 'acme/noisy', threadCount: null, appliedAt: '2026-10-22T00:00:00Z', undone: false },
    ] });
    fireEvent.click(screen.getByRole('button', { name: 'Apply: Unwatch acme/noisy' }));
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
