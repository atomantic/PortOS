import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from '../../lib/router/index.js';
import { expectDistinctButtonNames } from '../../test/buttonNames.js';

const api = vi.hoisted(() => ({
  deleteGitHubLearnedRule: vi.fn(),
  getGitHubAutomationActivity: vi.fn(),
  getGitHubAutomations: vi.fn(),
  getGitHubLearnedRules: vi.fn(),
  setGitHubNotificationCadence: vi.fn(),
  syncGitHubNotifications: vi.fn(),
  undoGitHubAutomationAction: vi.fn(),
  updateGitHubAccount: vi.fn(),
}));
const socket = vi.hoisted(() => ({ handlers: {}, on: vi.fn(), off: vi.fn() }));
socket.on.mockImplementation((event, handler) => { socket.handlers[event] = handler; });

vi.mock('../../services/apiGithub.js', () => ({
  deleteGitHubLearnedRule: api.deleteGitHubLearnedRule,
  getGitHubAutomationActivity: api.getGitHubAutomationActivity,
  getGitHubAutomations: api.getGitHubAutomations,
  getGitHubLearnedRules: api.getGitHubLearnedRules,
  setGitHubNotificationCadence: api.setGitHubNotificationCadence,
  syncGitHubNotifications: api.syncGitHubNotifications,
  undoGitHubAutomationAction: api.undoGitHubAutomationAction,
  updateGitHubAccount: api.updateGitHubAccount,
}));
vi.mock('../../services/socket', () => ({ default: socket }));
// The rules editor loads the provider catalog on mount; out of scope here.
vi.mock('../../hooks/useRunWithPicker', () => ({ default: () => ({ providers: [], pin: {}, selectorProps: {} }) }));
vi.mock('../ProviderModelSelector', () => ({ default: () => null }));

const GitHubAutomationsTab = (await import('./GitHubAutomationsTab')).default;

const overview = { cadence: 'off', accounts: [], lastSummary: null };
const action = (id, title) => ({
  id, title, accountId: 'acct-1', threadId: `t-${id}`, action: 'done', repoFullName: 'example/repo', at: new Date().toISOString(), undoable: true,
});

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

const renderTab = () => render(<MemoryRouter><GitHubAutomationsTab /></MemoryRouter>);

describe('GitHubAutomationsTab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    socket.handlers = {};
    api.getGitHubAutomations.mockResolvedValue(overview);
    api.getGitHubLearnedRules.mockResolvedValue({ rules: [] });
  });

  it('moves focus into the agent defaults form and back on Cancel', async () => {
    const user = userEvent.setup();
    api.getGitHubAutomationActivity.mockResolvedValue({ actions: [] });
    api.getGitHubAutomations.mockResolvedValue({ ...overview, accounts: [{ id: 'acct-1', label: 'Example', mode: 'observe', enabled: true }] });
    renderTab();
    (await screen.findByRole('button', { name: 'Edit agent defaults: Example' })).focus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('form', { name: 'Agent defaults for Example' })).toHaveFocus();
    screen.getByRole('button', { name: 'Cancel' }).focus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('button', { name: 'Edit agent defaults: Example' })).toHaveFocus();
  });

  const ruleAccount = {
    id: 'acct-1', label: 'Example', mode: 'observe', enabled: true,
    agentRules: [{ id: 'rule-1', kind: 'ci-activity', repo: '*', action: 'done' }],
    defaultAgentRules: [{ id: 'default-1', kind: 'security-alert', repo: '*', action: 'agent' }],
  };
  const withRules = () => {
    api.getGitHubAutomationActivity.mockResolvedValue({ actions: [] });
    api.getGitHubAutomations.mockResolvedValue({ ...overview, accounts: [ruleAccount] });
  };
  const prefillUrl = '/devtools/github/automations?ruleAccount=acct-1&ruleKind=ci-activity&ruleRepo=example%2Frepo';
  const renderPrefilled = (outside) => render(<MemoryRouter initialEntries={[prefillUrl]}>{outside}<GitHubAutomationsTab /></MemoryRouter>);

  it.each(['Add rule: Example', 'Override default Security alerts rule: Example'])('moves focus into the new rule that "%s" opens, and to Add rule on Cancel', async (opener) => {
    const user = userEvent.setup();
    withRules();
    renderTab();
    (await screen.findByRole('button', { name: opener })).focus();
    await user.keyboard('{Enter}');
    const form = screen.getByRole('form', { name: 'New automation rule' });
    expect(form).toHaveFocus();
    await user.tab();
    expect(within(form).getByRole('combobox', { name: 'When I get' })).toHaveFocus();
    within(form).getByRole('button', { name: 'Cancel' }).focus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('button', { name: 'Add rule: Example' })).toHaveFocus();
  });

  it.each([
    ['the page body', null],
    ['the main content', <main key="main" id="main-content" tabIndex={-1} aria-label="Main" />],
  ])('scrolls a prefilled rule into view once and focuses it from %s', async (_from, main) => {
    const user = userEvent.setup();
    withRules();
    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView');
    renderPrefilled(main);
    if (main) screen.getByRole('main').focus();
    const form = await screen.findByRole('form', { name: 'New automation rule' });
    expect(form).toHaveFocus();
    expect(scroll.mock.contexts).toEqual([form]);

    await user.tab();
    expect(within(form).getByRole('combobox', { name: 'When I get' })).toHaveFocus();
    api.getGitHubAutomations.mockResolvedValue({ ...overview, accounts: [{ ...ruleAccount, label: 'Renamed' }] });
    await act(async () => socket.handlers['github:notifications:changed']());
    await screen.findByText('Renamed');
    expect(scroll).toHaveBeenCalledTimes(1);

    within(form).getByRole('button', { name: 'Cancel' }).focus();
    await user.keyboard('{Enter}');
    expect(await screen.findByRole('button', { name: 'Add rule: Renamed' })).toHaveFocus();
    scroll.mockRestore();
  });

  it('shows a prefilled rule without taking focus from what the user moved to', async () => {
    withRules();
    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView');
    renderPrefilled(<button type="button">Elsewhere</button>);
    screen.getByRole('button', { name: 'Elsewhere' }).focus();
    const form = await screen.findByRole('form', { name: 'New automation rule' });
    expect(scroll.mock.contexts).toEqual([form]);
    expect(screen.getByRole('button', { name: 'Elsewhere' })).toHaveFocus();
    scroll.mockRestore();
  });

  it('shows a failed activity read as an error with Retry, not as "nothing yet"', async () => {
    api.getGitHubAutomationActivity.mockRejectedValueOnce(new Error('offline'));
    api.getGitHubLearnedRules.mockRejectedValueOnce(new Error('offline'));
    renderTab();

    expect(await screen.findByText(/Could not load recent actions/)).toBeTruthy();
    expect(screen.getByText(/Could not load learned rules/)).toBeTruthy();
    expect(screen.queryByText(/have not acted on anything yet/)).toBeNull();
    expect(screen.queryByText(/None yet\. When you handle/)).toBeNull();

    api.getGitHubAutomationActivity.mockResolvedValue({ actions: [action(1, 'Fix flaky test')] });
    fireEvent.click(screen.getAllByRole('button', { name: 'Retry' })[0]);

    expect(await screen.findByText('Fix flaky test')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Undo/ })).toBeTruthy();
    expect(screen.queryByText(/Could not load recent actions/)).toBeNull();
  });

  it('drops a read that a newer change made obsolete and shows the trailing read', async () => {
    api.getGitHubAutomationActivity.mockResolvedValueOnce({ actions: [] });
    renderTab();
    await screen.findByText(/have not acted on anything yet/);

    const older = deferred();
    const newer = deferred();
    api.getGitHubAutomationActivity.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
    await act(async () => { socket.handlers['github:notifications:changed'](); });
    await waitFor(() => expect(api.getGitHubAutomationActivity).toHaveBeenCalledTimes(2));
    await act(async () => { socket.handlers['github:notifications:changed'](); });

    // useSocketResource single-flights: the burst's trailing read starts once
    // the active (now obsolete) read settles, and only it may write.
    await act(async () => { older.resolve({ actions: [] }); });
    await act(async () => { newer.resolve({ actions: [action(2, 'Newest action')] }); });
    await screen.findByText('Newest action');

    await waitFor(() => expect(screen.getByText('Newest action')).toBeTruthy());
    expect(screen.queryByText(/have not acted on anything yet/)).toBeNull();
  });
  describe('Run now gating', () => {
    const account = (over = {}) => ({
      id: 'acct-1', label: 'Example', host: 'github.com', enabled: true, mode: 'observe',
      needsYou: 0, pending: 0, suspect: 0, agentRules: [], ...over,
    });
    const withAccount = (over) => {
      api.getGitHubAutomations.mockResolvedValue({ ...overview, accounts: [account(over)] });
      api.getGitHubAutomationActivity.mockResolvedValue({ actions: [] });
    };

    it('blocks Run now with a visible reason while a mode save is in flight, then re-enables', async () => {
      withAccount();
      const save = deferred();
      api.updateGitHubAccount.mockReturnValue(save.promise);
      renderTab();
      const run = await screen.findByRole('button', { name: 'Run now: Example' });
      expect(run.disabled).toBe(false);

      fireEvent.change(screen.getByLabelText('Mode'), { target: { value: 'assist' } });
      await waitFor(() => expect(screen.getByRole('button', { name: 'Run now: Example' }).disabled).toBe(true));
      expect(screen.getAllByText('Saving changes…').length).toBeGreaterThan(0);

      await act(async () => { save.resolve(account({ mode: 'assist' })); });
      await waitFor(() => expect(screen.getByRole('button', { name: 'Run now: Example' }).disabled).toBe(false));
      expect(screen.queryByText('Saving changes…')).toBeNull();
    });

    it('blocks Run now with a reason when the account mode is disabled', async () => {
      withAccount({ mode: 'disabled' });
      renderTab();
      const run = await screen.findByRole('button', { name: 'Run now: Example' });
      expect(run.disabled).toBe(true);
      expect(screen.getByText(/Choose a mode other than Disabled/)).toBeTruthy();
      expect(screen.getByText(/in Autopilot, security alerts in your owned repos \(including outside managed apps\) and outside review requests in your apps go to their usual agents when those app automations are enabled, while outside issues and other review requests stay in the inbox/i)).toBeTruthy();
    });

    it('states that Private accounts with agents disallowed do not hand threads off when no custom rules exist', async () => {
      withAccount({ trust: 'private', allowAgents: false, mode: 'autopilot' });
      renderTab();
      expect(await screen.findByText(/Private accounts do not hand threads off to agents until you allow agents above/i)).toBeTruthy();
    });
  });
});

describe('GitHubAutomationsTab screen reader output', () => {
  const account = (id, label, over = {}) => ({
    id, label, host: 'github.com', enabled: true, mode: 'autopilot', trust: 'private', allowAgents: true, needsYou: 2, pending: 0, suspect: 0,
    agentRules: [{ id: `${id}-rule`, kind: 'mention', repo: '*', action: 'done' }],
    defaultAgentRules: [{ id: 'default-ci-activity', kind: 'ci-activity', repo: '*', action: 'done' }], ...over,
  });
  const learned = (id, reason, actor) => ({ id, accountId: 'acct-1', repoFullName: 'example/repo', reason, actor, decision: 'suggest-done', hits: 2 });

  beforeEach(() => {
    vi.clearAllMocks();
    api.getGitHubAutomations.mockResolvedValue({ ...overview, cadence: 'weekdays-15m', accounts: [account('acct-1', 'Work'), account('acct-2', 'Home')] });
    api.getGitHubAutomationActivity.mockResolvedValue({ actions: [action(1, 'Fix flaky test'), action(2, 'Bump example')] });
    api.getGitHubLearnedRules.mockResolvedValue({ rules: [learned('1', 'mention', 'octocat'), learned('2', 'comment', null)] });
  });

  it('names the account, action or rule in every row button, and reports no pressed state on buttons that name their action', async () => {
    renderTab();
    expect(await screen.findByRole('button', { name: 'Run now: Work' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Mode: Home' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Undo: Bump example' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Forget rule for example/repo: mention, @octocat' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Turn off schedule' })).not.toHaveAttribute('aria-pressed');
    expect(screen.getByRole('button', { name: 'Stop allowing agents: Work' })).not.toHaveAttribute('aria-pressed');
    expectDistinctButtonNames();
  });

  it('announces a finished check with the count that check produced, each time it runs', async () => {
    api.syncGitHubNotifications.mockResolvedValue({ results: [] });
    renderTab();
    const run = await screen.findByRole('button', { name: 'Run now: Work' });
    const regions = screen.getAllByRole('status');
    api.getGitHubAutomations.mockResolvedValue({ ...overview, accounts: [account('acct-1', 'Work', { needsYou: 5 }), account('acct-2', 'Home')] });
    fireEvent.click(run);
    expect(regions).toContain(await screen.findByText('Checked Work: 5 open'));

    const sync = deferred();
    api.syncGitHubNotifications.mockReturnValueOnce(sync.promise);
    fireEvent.click(screen.getByRole('button', { name: 'Run now: Work' }));
    expect(screen.queryByText('Checked Work: 5 open')).toBeNull();
    await act(async () => { sync.resolve({ results: [] }); });
    expect(await screen.findByText('Checked Work: 5 open')).toBeInTheDocument();
  });

  it('announces nothing when the check fails, which already shows a toast', async () => {
    api.syncGitHubNotifications.mockRejectedValue(new Error('offline'));
    renderTab();
    fireEvent.click(await screen.findByRole('button', { name: 'Run now: Work' }));
    await waitFor(() => expect(api.getGitHubAutomations).toHaveBeenCalledTimes(2));
    await act(async () => {});
    expect(screen.queryByText(/^Checked Work/)).toBeNull();
  });

  it('announces an undone action and a forgotten rule', async () => {
    api.undoGitHubAutomationAction.mockResolvedValue({ state: 'open' });
    api.deleteGitHubLearnedRule.mockResolvedValue({ ok: true });
    renderTab();
    fireEvent.click(await screen.findByRole('button', { name: 'Undo: Fix flaky test' }));
    expect(await screen.findByText('Undone: Fix flaky test')).toHaveAttribute('role', 'status');
    expect(api.undoGitHubAutomationAction).toHaveBeenCalledWith(1);
    await waitFor(() => expect(api.getGitHubLearnedRules).toHaveBeenCalledTimes(2));
    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: 'Forget rule for example/repo: comment' }));
    expect(await screen.findByText('Forgot the rule for example/repo')).toHaveAttribute('role', 'status');
    expect(api.deleteGitHubLearnedRule).toHaveBeenCalledWith('2');
  });
});

describe('GitHubAutomationsTab recent actions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.getGitHubAutomations.mockResolvedValue(overview);
    api.getGitHubLearnedRules.mockResolvedValue({ rules: [] });
  });

  it('lists an automatic merge and a failed agent run with labels and no Undo', async () => {
    const merged = { ...action(1, 'Bump lodash'), action: 'merged', undoable: false };
    const failed = { ...action(2, 'Fix flaky test'), action: 'agent-failed', undoable: false };
    api.getGitHubAutomationActivity.mockResolvedValue({ actions: [merged, failed] });
    renderTab();
    expect(await screen.findByText('Bump lodash')).toBeTruthy();
    expect(screen.getByText(/^Merged · example\/repo/)).toBeTruthy();
    expect(screen.getByText(/^Agent run failed · example\/repo/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Undo/ })).toBeNull();
  });
});
