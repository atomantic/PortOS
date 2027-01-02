import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from '../lib/router/index.js';

const APPS = [
  { id: 'app-alpha', name: 'Alpha' },
  { id: 'app-beta', name: 'Beta' },
  { id: 'app-gamma', name: 'Gamma' },
  { id: 'app-delta', name: 'Delta' },
];

const appsState = vi.hoisted(() => ({ current: null }));
vi.mock('../hooks/useSidebarApps', () => ({ useSidebarAppsState: () => appsState.current }));

const api = vi.hoisted(() => ({
  getAppIssues: vi.fn(),
  getAppClaimReviewers: vi.fn(),
  getAppPullRequests: vi.fn(),
  getAppsIssues: vi.fn(),
  getAppsPullRequests: vi.fn(),
  getAppsGitCheckouts: vi.fn(),
  getAppGitCheckout: vi.fn(),
  resolveAppPullRequest: vi.fn(),
  reviewAppPullRequest: vi.fn(),
  doReviewAppPullRequest: vi.fn(),
  mergeAppPullRequest: vi.fn(),
}));
vi.mock('../services/apiApps.js', () => api);
vi.mock('../components/apps/ScopeAdherenceCheck', () => ({ default: () => null }));
const createSlashdoTask = vi.hoisted(() => vi.fn());
vi.mock('../services/apiAgents.js', () => ({ createSlashdoTask }));
const getProviders = vi.hoisted(() => vi.fn());
vi.mock('../services/apiProviders.js', () => ({ getProviders }));
vi.mock('../services/apiLocalLlm', async (importOriginal) => ({
  ...await importOriginal(),
  getToolUseModels: vi.fn().mockResolvedValue({ models: [] }),
  getLocalLlmStatus: vi.fn().mockResolvedValue(null),
  getVisionModels: vi.fn().mockResolvedValue({ models: [] }),
}));

const { default: AppsMaintenance } = await import('./AppsMaintenance.jsx');

const issue = (number, title, extra = {}) => ({
  number, title, url: `https://example.com/issues/${number}`, labels: [], assignees: [], author: 'someone',
  updatedAt: '2026-01-01T00:00:00Z', ...extra,
});

function renderAt(path) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/apps/issues" element={<AppsMaintenance />} />
        <Route path="/apps/pull-requests" element={<AppsMaintenance />} />
        <Route path="/apps/git" element={<AppsMaintenance />} />
      </Routes>
    </MemoryRouter>,
  );
}

// The batch endpoints answer { results, errors } keyed by app id; build them from
// the per-app fixtures below so each scenario states one answer per app.
const batchOf = perApp => async (ids) => {
  const results = {};
  const errors = {};
  await Promise.all(ids.map(id => perApp(id).then(
    data => { results[id] = data; },
    err => { errors[id] = err.message; },
  )));
  return { results, errors };
};

beforeEach(() => {
  createSlashdoTask.mockReset().mockResolvedValue({ id: "issue-run", status: "pending" });
  getProviders.mockReset().mockResolvedValue({ providers: [] });
  api.getAppClaimReviewers.mockReset();
  api.doReviewAppPullRequest.mockReset().mockResolvedValue({ doReviewAction: { taskId: "review-run", status: "pending" } });
  api.mergeAppPullRequest.mockReset().mockResolvedValue({ deletedBranch: false });
  appsState.current = { apps: APPS, loaded: true, error: null, refetch: vi.fn() };
  api.getAppIssues.mockReset().mockImplementation((id) => {
    if (id === 'app-alpha') return Promise.resolve({ forge: 'github', reason: 'ok', transient: false, issues: [issue(1, 'Older bug'), issue(2, 'Newer bug', { updatedAt: '2026-02-01T00:00:00Z', labels: [{ name: 'bug' }] })] });
    if (id === 'app-beta') return Promise.resolve({ forge: 'github', reason: 'gh-unauthenticated', transient: true, headline: 'GitHub CLI is not signed in', remedy: 'run gh auth login', issues: [] });
    if (id === 'app-gamma') return Promise.resolve({ forge: null, reason: 'no-repo-path', transient: false, issues: [] });
    return Promise.reject(new Error('Server unavailable'));
  });
  api.getAppPullRequests.mockReset().mockImplementation((id) => Promise.resolve(id === 'app-beta'
    ? { forge: 'gitlab', reason: 'ok', transient: false, pullRequests: [{ number: 7, title: 'Add widget', url: 'https://example.com/mr/7', isDraft: true, checks: [{ status: 'FAILURE' }], author: 'dev' }] }
    : { forge: 'github', reason: 'no-open-pull-requests', transient: false, pullRequests: [] }));
  api.getAppsIssues.mockReset().mockImplementation(batchOf(id => api.getAppIssues(id)));
  api.getAppsPullRequests.mockReset().mockImplementation(batchOf(id => api.getAppPullRequests(id)));
  api.getAppsGitCheckouts.mockReset().mockResolvedValue({ results: {}, errors: {} });
  api.getAppGitCheckout.mockReset().mockResolvedValue(null);
});

describe('AppsMaintenance', () => {
  it('lists every app’s open issues, newest first, with failures and forge-less apps kept apart', async () => {
    renderAt('/apps/issues');

    const alpha = await screen.findByRole('region', { name: 'Alpha' });
    const titles = within(alpha).getAllByRole('button', { name: /^(Newer|Older) bug$/ }).map(button => button.textContent);
    expect(titles).toEqual(['Newer bug', 'Older bug']);
    expect(within(alpha).getByRole('link', { name: /^Alpha/ })).toHaveAttribute('href', '/apps/app-alpha/issues');
    expect(within(alpha).getByText('bug')).toBeInTheDocument();

    expect(await screen.findByText(/GitHub CLI is not signed in — run gh auth login/)).toBeInTheDocument();
    expect(screen.getByText(/Server unavailable/)).toBeInTheDocument();
    expect(screen.getByText(/Not listed: Gamma \(no repo\)/)).toBeInTheDocument();
    expect(api.getAppPullRequests).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('tab', { name: /Pull Requests/ }));
    expect(await screen.findByRole('region', { name: 'Beta' })).toHaveTextContent('Add widget');
    await userEvent.click(screen.getByRole('tab', { name: /Issues/ }));
    expect(await screen.findByRole('region', { name: 'Alpha' })).toHaveTextContent('Newer bug');
    await userEvent.click(screen.getByRole('tab', { name: /Pull Requests/ }));
    expect(await screen.findByRole('region', { name: 'Beta' })).toHaveTextContent('Add widget');
    expect(api.getAppIssues).toHaveBeenCalledTimes(APPS.length);
    expect(api.getAppPullRequests).toHaveBeenCalledTimes(APPS.length);
  });

  it('filters labels across apps without losing groups, counts or existing search', async () => {
    const bug = { name: 'bug', color: '#d73a4a' };
    const blocked = { name: 'blocked' };
    const enhancement = { name: 'enhancement' };
    api.getAppIssues.mockImplementation(async id => ({
      forge: id === 'app-beta' ? 'gitlab' : 'github',
      issues: id === 'app-alpha' ? [
        issue(1, 'Alpha bug', { labels: [bug] }),
        issue(2, 'Blocked bug', { labels: [bug, blocked] }),
        issue(3, 'No label'),
      ] : id === 'app-beta' ? [
        issue(1, 'Beta bug', { labels: [bug, enhancement] }),
        issue(2, 'New feature', { labels: [enhancement] }),
        issue(3, 'In progress', { labels: [{ name: 'in-progress' }] }),
      ] : [],
      enumeration: { capped: id === 'app-beta' },
    }));
    renderAt('/apps/issues');
    await screen.findByRole('region', { name: 'Beta' });
    const filters = screen.getByRole('group', { name: 'Label filters' });
    const label = name => within(filters).getByRole('button', { name });
    expect(label('bug (3)')).toHaveAttribute('aria-pressed', 'true');
    expect(label('blocked (1)')).toHaveAttribute('aria-pressed', 'false');
    expect(label('in-progress (1)')).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByText(/Showing 4 of 6 loaded open issues/)).toHaveTextContent('Some apps have more open issues');
    expect(screen.queryByText('Blocked bug')).not.toBeInTheDocument();
    expect(screen.queryByText('In progress')).not.toBeInTheDocument();

    await userEvent.click(label('bug (3)'));
    expect(screen.queryByText('Alpha bug')).not.toBeInTheDocument();
    expect(screen.queryByText('Beta bug')).not.toBeInTheDocument();
    expect(screen.getByText('No label')).toBeInTheDocument();
    expect(screen.getByText('New feature')).toBeInTheDocument();

    await userEvent.click(label('Hide all labels'));
    expect(screen.queryByRole('region', { name: 'Alpha' })).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Beta' })).not.toBeInTheDocument();
    expect(screen.getByText(/No open issues match the current label filters/)).toBeInTheDocument();
    await userEvent.click(label('bug (3)'));
    expect(screen.getByText('Alpha bug')).toBeInTheDocument();
    expect(screen.getByText('Blocked bug')).toBeInTheDocument();
    expect(screen.getByText('Beta bug')).toBeInTheDocument();
    expect(screen.queryByText('New feature')).not.toBeInTheDocument();

    const search = screen.getByRole('searchbox', { name: 'Search issues' });
    await userEvent.type(search, 'Beta');
    expect(screen.queryByRole('region', { name: 'Alpha' })).not.toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Beta' })).toHaveTextContent('Beta bug');
    expect(label('bug (3)')).toBeInTheDocument();
    await userEvent.clear(search);
    await userEvent.click(screen.getByRole('tab', { name: /Pull Requests/ }));
    expect(screen.queryByRole('group', { name: 'Label filters' })).not.toBeInTheDocument();
    expect(await screen.findByText('Add widget')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('tab', { name: /Issues/ }));
    expect(screen.getByRole('button', { name: 'bug (3)' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'enhancement (2)' })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.queryByText('New feature')).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(api.getAppsIssues).toHaveBeenLastCalledWith(APPS.map(app => app.id), { refresh: true }));
    expect(screen.getByRole('button', { name: 'enhancement (2)' })).toHaveAttribute('aria-pressed', 'false');
    await userEvent.click(within(screen.getByRole('group', { name: 'Label filters' })).getByRole('button', { name: 'Show all labels' }));
    expect(screen.getByText('In progress')).toBeInTheDocument();
    expect(screen.getByText('No label')).toBeInTheDocument();
    expect(screen.getByText(/Showing 6 of 6 loaded open issues/)).toBeInTheDocument();
    expect(api.getAppsIssues).toHaveBeenCalledTimes(2);
  });

  it('offers recovery when label or search filters hide every loaded issue, without hiding failures', async () => {
    api.getAppIssues.mockImplementation(async id => {
      if (id === 'app-alpha') return {
        forge: 'github', issues: [issue(1, 'Parked', { labels: [{ name: 'needs-input' }] })],
      };
      if (id === 'app-beta') throw new Error('Unavailable');
      return { forge: 'github', issues: [] };
    });
    renderAt('/apps/issues');
    expect(await screen.findByText(/No open issues match the current label filters among the 1 loaded/)).toBeInTheDocument();
    expect(screen.getByText(/Unavailable/)).toBeInTheDocument();
    const empty = () => screen.getByText(/No open issues match/).parentElement;
    await userEvent.click(within(empty()).getByRole('button', { name: 'Show all labels' }));
    expect(screen.getByText('Parked')).toBeInTheDocument();
    await userEvent.type(screen.getByRole('searchbox', { name: 'Search issues' }), 'missing');
    await userEvent.click(within(empty()).getByRole('button', { name: 'Reset filters' }));
    expect(screen.getByRole('searchbox', { name: 'Search issues' })).toHaveValue('');
    expect(screen.queryByText('Parked')).not.toBeInTheDocument();
    expect(screen.getByText(/Unavailable/)).toBeInTheDocument();
  });

  it('loads the active tab with one batch request, the other tab lazily, and Refresh bypasses the cache', async () => {
    renderAt('/apps/issues');
    await screen.findByRole('region', { name: 'Alpha' });

    const ids = APPS.map(app => app.id);
    expect(api.getAppsIssues).toHaveBeenCalledTimes(1);
    expect(api.getAppsIssues).toHaveBeenCalledWith(ids, { refresh: false });
    expect(api.getAppsPullRequests).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole('tab', { name: /Pull Requests/ }));
    await screen.findByRole('region', { name: 'Beta' });
    expect(api.getAppsPullRequests).toHaveBeenCalledTimes(1);
    expect(api.getAppsPullRequests).toHaveBeenCalledWith(ids, { refresh: false });

    await userEvent.click(screen.getByRole('button', { name: /Refresh/ }));
    await waitFor(() => expect(api.getAppsPullRequests).toHaveBeenCalledTimes(2));
    expect(api.getAppsPullRequests).toHaveBeenLastCalledWith(ids, { refresh: true });
    expect(api.getAppsIssues).toHaveBeenCalledTimes(1);
  });

  it('shows the whole page as failed when the batch request itself fails', async () => {
    api.getAppsIssues.mockRejectedValueOnce(new Error('Batch unavailable'));
    renderAt('/apps/issues');

    expect(await screen.findAllByText(/Batch unavailable/)).toHaveLength(APPS.length);
  });

  it('counts down a GitHub quota pause without calling either API again', async () => {
    vi.useFakeTimers();
    try {
      const retryAt = new Date(Date.now() + 3000).toISOString();
      api.getAppIssues.mockImplementation(async () => ({
        forge: 'github', transient: true, reason: 'gh-rate-limited', retryAt,
      }));
      await act(async () => { renderAt('/apps/issues'); });
      expect(screen.getAllByText(/GitHub rate limit reached · Retry in 3s/)).toHaveLength(APPS.length);
      expect(screen.getAllByRole('button', { name: /^Retry$/ })[0]).toBeDisabled();
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(screen.getAllByText(/Retry in 2s/)).toHaveLength(APPS.length);
      await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
      expect(screen.getAllByText(/You can retry now/)).toHaveLength(APPS.length);
      expect(screen.getAllByRole('button', { name: /^Retry$/ })[0]).toBeEnabled();
      expect(api.getAppIssues).toHaveBeenCalledTimes(APPS.length);
      expect(api.getAppPullRequests).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries one failed app without reloading the rest', async () => {
    renderAt('/apps/issues');
    await screen.findByText(/Server unavailable/);
    const callsBefore = api.getAppIssues.mock.calls.length;
    api.getAppIssues.mockImplementationOnce(() => Promise.resolve({ forge: 'github', reason: 'ok', transient: false, issues: [issue(9, 'Recovered')] }));

    const deltaRow = screen.getByText(/Server unavailable/).closest('div.flex');
    await userEvent.click(within(deltaRow).getByRole('button', { name: 'Retry' }));

    expect(await screen.findByRole('region', { name: 'Delta' })).toHaveTextContent('Recovered');
    expect(api.getAppIssues.mock.calls.slice(callsBefore).map(([id]) => id)).toEqual(['app-delta']);
  });

  it('shows open PRs/MRs with draft and check status, and filters by search', async () => {
    renderAt('/apps/pull-requests');
    const beta = await screen.findByRole('region', { name: 'Beta' });
    expect(within(beta).getByRole('link', { name: /^Beta/ })).toHaveAttribute('href', '/apps/app-beta/pull-requests');
    expect(within(beta).getByText('Draft')).toBeInTheDocument();
    expect(within(beta).getByText('Checks failing')).toBeInTheDocument();

    await userEvent.type(screen.getByRole('searchbox', { name: /Search pull requests/ }), 'nothing-matches');
    expect(screen.queryByRole('region', { name: 'Beta' })).not.toBeInTheDocument();
    expect(screen.getByText(/No pull requests match/)).toBeInTheDocument();
  });

  it('binds aggregate contribution issues to their cached upstream URL even when nav records lack contribution mode', async () => {
    const first = issue(42, 'Upstream first', { url: 'https://github.com/example/upstream-a/issues/42' });
    const second = issue(42, 'Upstream second', { url: 'https://github.com/example/upstream-b/issues/42' });
    api.getAppIssues.mockImplementation(id => Promise.resolve({
      forge: 'github', repositoryScope: 'upstream', issues: id === 'app-alpha' ? [first] : id === 'app-beta' ? [second] : [],
    }));
    renderAt('/apps/issues');
    await userEvent.click(within(await screen.findByRole('region', { name: 'Alpha' })).getByRole('button', { name: 'Claim' }));
    await userEvent.click(within(await screen.findByRole('region', { name: 'Beta' })).getByRole('button', { name: 'Replan' }));
    expect(createSlashdoTask).toHaveBeenNthCalledWith(1, 'next', 'app-alpha',
      expect.objectContaining({ target: '42', repositoryScope: 'upstream', expectedIssueUrl: first.url }), { silent: true });
    expect(createSlashdoTask).toHaveBeenNthCalledWith(2, 'replan', 'app-beta',
      expect.objectContaining({ target: '42', repositoryScope: 'upstream', expectedIssueUrl: second.url }), { silent: true });
  });

  it('runs the shared Claim and Replan actions for the selected app and issue', async () => {
    api.getAppIssues.mockImplementation(id => Promise.resolve({
      forge: 'github', issues: ['app-alpha', 'app-beta'].includes(id) ? [issue(2, id)] : [],
    }));
    renderAt('/apps/issues');
    const alpha = await screen.findByRole('region', { name: 'Alpha' });
    const beta = await screen.findByRole('region', { name: 'Beta' });
    await userEvent.click(within(beta).getByRole('button', { name: 'Claim' }));
    await userEvent.click(within(alpha).getByRole('button', { name: 'Replan' }));
    expect(createSlashdoTask).toHaveBeenNthCalledWith(1, 'next', 'app-beta', expect.objectContaining({ target: '2' }), { silent: true });
    expect(createSlashdoTask).toHaveBeenNthCalledWith(2, 'replan', 'app-alpha', expect.objectContaining({ target: '2' }), { silent: true });
    expect(within(alpha).getByRole('button', { name: 'Claim' })).toBeEnabled();
    expect(within(beta).getByRole('link', { name: /Claim #2: Queued/ })).toBeInTheDocument();
  });

  it('lets the user choose a provider, model, and effort for Claim and Replan across apps', async () => {
    getProviders.mockResolvedValue({
      activeProvider: 'codex',
      providers: [
        {
          id: 'codex', name: 'Codex', type: 'cli', command: 'codex', enabled: true,
          models: ['gpt-5', 'gpt-5-mini'], defaultModel: 'gpt-5', effort: 'high',
        },
        {
          id: 'claude', name: 'Claude', type: 'cli', command: 'claude', enabled: true,
          models: ['claude-opus-5', 'claude-sonnet-5'], defaultModel: 'claude-sonnet-5',
        },
      ],
    });
    api.getAppIssues.mockImplementation(id => Promise.resolve({
      forge: 'github', issues: ['app-alpha', 'app-beta'].includes(id) ? [issue(2, id)] : [],
    }));

    renderAt('/apps/issues');
    const alpha = await screen.findByRole('region', { name: 'Alpha' });
    const beta = await screen.findByRole('region', { name: 'Beta' });

    // Settings start collapsed on /apps/issues so open issues surface above the fold.
    expect(screen.queryByLabelText('Provider')).not.toBeInTheDocument();
    const changeButton = screen.getByRole('button', { name: 'Change' });
    expect(changeButton).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(changeButton);

    await waitFor(() => expect(screen.getByLabelText('Provider')).toHaveValue('codex'));
    expect(screen.getByLabelText('Model')).toHaveValue('gpt-5');

    await userEvent.selectOptions(screen.getByLabelText('Provider'), 'claude');
    await userEvent.selectOptions(screen.getByLabelText('Model'), 'claude-opus-5');
    await userEvent.selectOptions(screen.getByLabelText('Thinking effort'), 'high');

    await userEvent.click(within(beta).getByRole('button', { name: 'Claim' }));
    await userEvent.click(within(alpha).getByRole('button', { name: 'Replan' }));
    expect(createSlashdoTask).toHaveBeenNthCalledWith(
      1, 'next', 'app-beta',
      expect.objectContaining({ target: '2', provider: 'claude', model: 'claude-opus-5', effort: 'high' }),
      { silent: true },
    );
    expect(createSlashdoTask).toHaveBeenNthCalledWith(
      2, 'replan', 'app-alpha',
      expect.objectContaining({ target: '2', provider: 'claude', model: 'claude-opus-5', effort: 'high' }),
      { silent: true },
    );

    // Switching to Pull Requests and back keeps the chosen pin without refetching providers.
    await userEvent.click(screen.getByRole('tab', { name: /Pull Requests/ }));
    expect(screen.queryByLabelText('Provider')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('tab', { name: /Issues/ }));
    expect(screen.getByLabelText('Provider')).toHaveValue('claude');
    expect(screen.getByLabelText('Model')).toHaveValue('claude-opus-5');
    expect(screen.getByLabelText('Thinking effort')).toHaveValue('high');
    expect(getProviders).toHaveBeenCalledTimes(1);

    // Clearing back to Auto removes the provider/model/effort override.
    await userEvent.selectOptions(screen.getByLabelText('Provider'), '');
    const alphaAfterReturn = await screen.findByRole('region', { name: 'Alpha' });
    await userEvent.click(within(alphaAfterReturn).getByRole('button', { name: 'Claim' }));
    expect(createSlashdoTask).toHaveBeenNthCalledWith(
      3, 'next', 'app-alpha',
      expect.objectContaining({ target: '2', provider: undefined, model: undefined, effort: undefined }),
      { silent: true },
    );
  });

  it('uses each app’s own PR policy and roster until the shared controls are explicitly overridden', async () => {
    api.getAppIssues.mockImplementation(id => Promise.resolve({
      forge: 'github', issues: ['app-alpha', 'app-beta'].includes(id) ? [issue(2, id), issue(3, 'Other')] : [],
    }));
    renderAt('/apps/issues');
    const alpha = await screen.findByRole('region', { name: 'Alpha' });
    const beta = await screen.findByRole('region', { name: 'Beta' });
    expect(screen.queryByLabelText('After opening PR')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Change' }));
    const policy = screen.getByLabelText('After opening PR');
    expect(policy).toHaveValue('');
    expect(screen.getByText('Use each app’s configured reviewers')).toBeInTheDocument();
    expect(api.getAppClaimReviewers).not.toHaveBeenCalled();
    await userEvent.click(within(alpha).getAllByRole('button', { name: 'Claim' })[0]);
    expect(createSlashdoTask.mock.calls[0][2]).not.toHaveProperty('prCompletion');
    expect(createSlashdoTask.mock.calls[0][2]).not.toHaveProperty('reviewers');

    await userEvent.selectOptions(policy, 'merge-then-review');
    await userEvent.click(screen.getByRole('button', { name: 'Override reviewers for all apps' }));
    // Clicking Override opens a local draft without emitting an alert or disabling Claim.
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(within(beta).getAllByRole('button', { name: 'Claim' })[0]).toBeEnabled();
    // Clicking Done with an empty draft discards it and restores inherited app reviewers.
    await userEvent.click(screen.getByRole('button', { name: 'Done editing reviewers' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByText('Use each app’s configured reviewers')).toBeInTheDocument();
    expect(within(beta).getAllByRole('button', { name: 'Claim' })[0]).toBeEnabled();

    // Re-open Override, pick a reviewer, then verify Replan stays unaffected and Claim uses the override.
    await userEvent.click(screen.getByRole('button', { name: 'Override reviewers for all apps' }));
    await userEvent.click(within(beta).getAllByRole('button', { name: 'Replan' })[0]);
    expect(createSlashdoTask.mock.calls[1][2]).not.toHaveProperty('prCompletion');
    expect(createSlashdoTask.mock.calls[1][2]).not.toHaveProperty('reviewers');
    await userEvent.selectOptions(screen.getByLabelText('Add local / CLI'), 'antigravity');
    await userEvent.selectOptions(screen.getByLabelText('Reasoning effort for Antigravity'), 'high');
    // A valid override keeps Hide visible and reflects the active roster in the summary.
    expect(screen.getByRole('button', { name: 'Hide' })).toBeInTheDocument();
    expect(screen.getByTestId('run-settings-summary')).toHaveTextContent('antigravity~effort=high');
    await userEvent.type(screen.getByLabelText('Extra context'), 'Keep this scoped.');
    await userEvent.click(within(beta).getAllByRole('button', { name: 'Claim' })[0]);
    expect(createSlashdoTask.mock.calls[2].slice(0, 2)).toEqual(['next', 'app-beta']);
    expect(createSlashdoTask.mock.calls[2][2]).toMatchObject({
      prCompletion: 'merge-then-review', reviewers: ['antigravity'], usernames: [],
      reviewerEfforts: { antigravity: 'high' }, overrideContext: 'Keep this scoped.',
    });
    await userEvent.click(within(alpha).getAllByRole('button', { name: 'Claim' })[0]);
    expect(createSlashdoTask.mock.calls[3][2]).toMatchObject({ prCompletion: 'merge-then-review', reviewers: ['antigravity'] });

    await userEvent.click(screen.getByRole('tab', { name: /Pull Requests/ }));
    expect(screen.queryByLabelText('After opening PR')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('tab', { name: /Issues/ }));
    expect(screen.getByLabelText('After opening PR')).toHaveValue('merge-then-review');
    expect(screen.getByLabelText('Reasoning effort for Antigravity')).toHaveValue('high');
    await userEvent.click(screen.getByRole('button', { name: 'Use configured reviewers' }));
    await userEvent.selectOptions(screen.getByLabelText('After opening PR'), '');
    const betaAfterReturn = await screen.findByRole('region', { name: 'Beta' });
    await userEvent.click(within(betaAfterReturn).getAllByRole('button', { name: 'Claim' })[0]);
    expect(createSlashdoTask.mock.calls[4][2]).not.toHaveProperty('prCompletion');
    expect(createSlashdoTask.mock.calls[4][2]).not.toHaveProperty('reviewers');
    expect(createSlashdoTask.mock.calls[4][2]).not.toHaveProperty('reviewerEfforts');
  });

  it('does not send a saved reviewer override when the chosen PR policy skips review', async () => {
    renderAt('/apps/issues');
    const alpha = await screen.findByRole('region', { name: 'Alpha' });
    await userEvent.click(screen.getByRole('button', { name: 'Change' }));
    await userEvent.click(screen.getByRole('button', { name: 'Override reviewers for all apps' }));
    await userEvent.selectOptions(screen.getByLabelText('Add local / CLI'), 'antigravity');
    await userEvent.selectOptions(screen.getByLabelText('After opening PR'), 'merge-on-green');
    expect(screen.queryByLabelText('Add local / CLI')).not.toBeInTheDocument();
    await userEvent.click(within(alpha).getAllByRole('button', { name: 'Claim' })[0]);
    expect(createSlashdoTask.mock.calls[0][2]).toHaveProperty('prCompletion', 'merge-on-green');
    expect(createSlashdoTask.mock.calls[0][2]).not.toHaveProperty('reviewers');
    await userEvent.selectOptions(screen.getByLabelText('After opening PR'), 'review-then-merge');
    await userEvent.click(within(alpha).getByRole('button', { name: 'Claim' }));
    expect(createSlashdoTask.mock.calls[1][2]).toMatchObject({ prCompletion: 'review-then-merge', reviewers: ['antigravity'] });
  });

  it('discards an untouched aggregate draft on Done, but preserves an intentionally empty or Copilot-only override until Reset or a valid reviewer is added', async () => {
    api.getAppIssues.mockImplementation(id => Promise.resolve({
      forge: 'github', issues: id === 'app-alpha' ? [issue(2, 'Alpha issue')] : [],
    }));
    renderAt('/apps/issues');
    const alpha = await screen.findByRole('region', { name: 'Alpha' });
    await userEvent.click(screen.getByRole('button', { name: 'Change' }));

    // Untouched Override -> Done discards the draft and restores inherited app reviewers.
    await userEvent.click(screen.getByRole('button', { name: 'Override reviewers for all apps' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(within(alpha).getByRole('button', { name: 'Claim' })).toBeEnabled();
    await userEvent.click(screen.getByRole('button', { name: 'Done editing reviewers' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByText('Use each app’s configured reviewers')).toBeInTheDocument();
    expect(within(alpha).getByRole('button', { name: 'Claim' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Hide' })).toBeInTheDocument();

    // Add then remove a reviewer -> explicit empty override triggers alert, disables Claim, and stays locked on Done.
    await userEvent.click(screen.getByRole('button', { name: 'Override reviewers for all apps' }));
    await userEvent.selectOptions(screen.getByLabelText('Add local / CLI'), 'antigravity');
    await userEvent.click(screen.getByRole('button', { name: /Remove Antigravity/i }));
    expect(screen.getByRole('alert')).toHaveTextContent('Add an AI reviewer or a GitHub/GitLab user.');
    expect(within(alpha).getByRole('button', { name: 'Claim' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Hide' })).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Done editing reviewers' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Add an AI reviewer or a GitHub/GitLab user.');
    expect(screen.queryByText('Use each app’s configured reviewers')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Hide' })).not.toBeInTheDocument();
    const disabledClaim = within(alpha).getByRole('button', { name: 'Claim' });
    expect(disabledClaim).toBeDisabled();
    await userEvent.click(disabledClaim);
    expect(createSlashdoTask).not.toHaveBeenCalled();

    // Replan stays available while Claim is blocked.
    await userEvent.click(within(alpha).getByRole('button', { name: 'Replan' }));
    expect(createSlashdoTask).toHaveBeenCalledTimes(1);
    expect(createSlashdoTask.mock.calls[0][0]).toBe('replan');
    expect(createSlashdoTask.mock.calls[0][2]).not.toHaveProperty('reviewers');

    // Reset restores inherited app reviewers and re-enables Claim.
    await userEvent.click(screen.getByRole('button', { name: 'Use configured reviewers' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByText('Use each app’s configured reviewers')).toBeInTheDocument();
    expect(within(alpha).getByRole('button', { name: 'Claim' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Hide' })).toBeInTheDocument();

    // Selecting only Copilot also stays locked after Done until a valid reviewer is added.
    await userEvent.click(screen.getByRole('button', { name: 'Override reviewers for all apps' }));
    await userEvent.selectOptions(screen.getByLabelText('Add local / CLI'), 'copilot');
    expect(screen.getByRole('alert')).toHaveTextContent('Add an AI reviewer or a GitHub/GitLab user.');
    expect(within(alpha).getByRole('button', { name: 'Claim' })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Done editing reviewers' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Add an AI reviewer or a GitHub/GitLab user.');
    expect(within(alpha).getByRole('button', { name: 'Claim' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Hide' })).not.toBeInTheDocument();

    // Adding a valid reviewer clears the warning and re-enables Claim and Hide.
    await userEvent.click(screen.getByRole('button', { name: 'Edit reviewers' }));
    await userEvent.selectOptions(screen.getByLabelText('Add local / CLI'), 'antigravity');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(within(alpha).getByRole('button', { name: 'Claim' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Hide' })).toBeInTheDocument();
  });

  it('does not fetch providers when visiting only Pull Requests', async () => {
    renderAt('/apps/pull-requests');
    await screen.findByRole('region', { name: 'Beta' });
    expect(screen.queryByLabelText('Provider')).not.toBeInTheDocument();
    expect(getProviders).not.toHaveBeenCalled();
  });

  it('binds aggregate contribution PR review and merge to the displayed fork even with identical numbers and heads', async () => {
    const first = { number: 7, title: 'Fork A', url: 'https://github.com/example/fork-a/pull/7', headSha: 'a'.repeat(40), mergeEligible: true, doReviewEligible: true };
    const second = { ...first, title: 'Fork B', url: 'https://github.com/example/fork-b/pull/7' };
    api.getAppPullRequests.mockImplementation(id => Promise.resolve({
      forge: 'github', repositoryScope: 'origin', pullRequests: id === 'app-alpha' ? [first] : id === 'app-beta' ? [second] : [],
    }));
    renderAt('/apps/pull-requests');
    const alpha = within(await screen.findByRole('region', { name: 'Alpha' }));
    const beta = within(await screen.findByRole('region', { name: 'Beta' }));
    await userEvent.click(alpha.getByRole('button', { name: 'Do:Review' }));
    await userEvent.click(beta.getByRole('button', { name: /^Merge$/ }));
    await userEvent.click(beta.getByRole('button', { name: 'Merge #7' }));
    expect(api.doReviewAppPullRequest).toHaveBeenCalledWith('app-alpha', 7, expect.objectContaining({ expectedPullRequestUrl: first.url }));
    expect(api.mergeAppPullRequest).toHaveBeenCalledWith('app-beta', 7, expect.objectContaining({ expectedPullRequestUrl: second.url }));
  });

  it('uses the shared review and confirmed merge controls without refetching other apps', async () => {
    const pullRequest = { number: 7, title: 'Ready to merge', headSha: 'a'.repeat(40), mergeEligible: true, doReviewEligible: true };
    api.getAppPullRequests.mockImplementation(id => Promise.resolve({
      forge: 'github',
      pullRequests: ['app-alpha', 'app-beta'].includes(id) && !(id === 'app-beta' && api.mergeAppPullRequest.mock.calls.length)
        ? [pullRequest] : [],
    }));
    renderAt('/apps/pull-requests');
    const alpha = await screen.findByRole('region', { name: 'Alpha' });
    const beta = await screen.findByRole('region', { name: 'Beta' });
    await waitFor(() => expect(api.getAppPullRequests).toHaveBeenCalledTimes(APPS.length));
    await userEvent.click(within(alpha).getByRole('button', { name: 'Do:Review' }));
    expect(api.doReviewAppPullRequest).toHaveBeenCalledWith('app-alpha', 7, expect.objectContaining({ reviewMode: 'delegated' }));
    await userEvent.click(within(beta).getByRole('button', { name: /^Merge$/ }));
    expect(api.mergeAppPullRequest).not.toHaveBeenCalled();
    await userEvent.click(within(beta).getByRole('button', { name: 'Merge #7' }));
    expect(api.mergeAppPullRequest).toHaveBeenCalledWith('app-beta', 7, expect.objectContaining({ method: expect.any(String) }));
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Beta' })).not.toBeInTheDocument());
    expect(within(alpha).getByText('Ready to merge')).toBeInTheDocument();
    expect(api.getAppPullRequests.mock.calls.slice(APPS.length).map(([id]) => id)).toEqual(['app-beta']);
  });

  it('reloads only the affected pull-request list when its displayed head changes', async () => {
    api.getAppPullRequests.mockImplementation(id => Promise.resolve({
      forge: 'github',
      pullRequests: id === 'app-beta' ? [{
        number: 7,
        title: api.mergeAppPullRequest.mock.calls.length ? 'Updated pull request' : 'Ready to merge',
        headSha: (api.mergeAppPullRequest.mock.calls.length ? 'b' : 'a').repeat(40),
        mergeEligible: true,
      }] : [],
    }));
    api.mergeAppPullRequest.mockRejectedValueOnce(Object.assign(new Error('Request #7 has new commits'), { code: 'PULL_REQUEST_HEAD_CHANGED' }));

    renderAt('/apps/pull-requests');
    const beta = await screen.findByRole('region', { name: 'Beta' });
    await waitFor(() => expect(api.getAppPullRequests).toHaveBeenCalledTimes(APPS.length));
    expect(api.getAppIssues).not.toHaveBeenCalled();
    await userEvent.click(within(beta).getByRole('button', { name: /^Merge$/ }));
    await userEvent.click(within(beta).getByRole('button', { name: 'Merge #7' }));

    expect(await within(beta).findByText('Updated pull request')).toBeInTheDocument();
    expect(api.getAppPullRequests.mock.calls.slice(APPS.length).map(([id]) => id)).toEqual(['app-beta']);
    expect(api.getAppIssues).not.toHaveBeenCalled();
  });

  it('waits for the app list instead of claiming there are no apps', async () => {
    appsState.current = { apps: [], loaded: false, error: null, refetch: vi.fn() };
    renderAt('/apps/issues');
    await act(async () => {});
    expect(screen.getAllByText('Loading apps').length).toBeGreaterThan(0);
    expect(screen.queryByText(/No managed apps/)).not.toBeInTheDocument();
    expect(screen.queryByText(/No open issues/)).not.toBeInTheDocument();
  });

  it('shows an inline warning and Retry button when provider loading fails and recovers on Retry', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      getProviders.mockRejectedValueOnce(new Error('Provider service down'));
      renderAt('/apps/issues');
      await userEvent.click(screen.getByRole('button', { name: 'Change' }));

      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent(/Could not load AI providers/);
      expect(alert).toHaveTextContent(/Provider service down/);
      expect(screen.queryByLabelText('Provider')).not.toBeInTheDocument();

      getProviders.mockResolvedValueOnce({
        activeProvider: 'claude',
        providers: [
          {
            id: 'claude', name: 'Claude Code TUI', type: 'cli', command: 'claude', enabled: true,
            models: ['claude-opus-5-6'], defaultModel: 'claude-opus-5-6',
          },
        ],
      });

      await userEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
      await waitFor(() => expect(screen.getByLabelText('Provider')).toHaveValue('claude'));
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    } finally {
      warn.mockRestore();
    }
  });

  it('renders plain English copy without forge jargon for transient GitHub errors and retries the app', async () => {
    api.getAppIssues.mockImplementation((id) => {
      if (id === 'app-alpha') {
        return Promise.resolve({
          forge: 'github',
          reason: 'gh-error',
          transient: true,
          headline: null,
          remedy: null,
          issues: [],
        });
      }
      return Promise.resolve({ forge: 'github', reason: 'ok', transient: false, issues: [] });
    });

    renderAt('/apps/issues');

    const failureText = await screen.findByText(/Could not reach GitHub\. Check your connection and try again\./);
    const row = failureText.closest('div.flex');
    expect(row.textContent).not.toMatch(/forge|\(gh-error\)|unrecognised|`/i);

    const callsBefore = api.getAppIssues.mock.calls.length;
    api.getAppIssues.mockImplementationOnce(() => Promise.resolve({
      forge: 'github', reason: 'ok', transient: false, issues: [issue(11, 'Recovered issue')],
    }));

    await userEvent.click(within(row).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('region', { name: 'Alpha' })).toHaveTextContent('Recovered issue');
    expect(api.getAppIssues.mock.calls.slice(callsBefore).map(([id]) => id)).toEqual(['app-alpha']);
  });

  it('loads only git checkouts on /apps/git and does not fetch issues or pull requests', async () => {
    api.getAppsGitCheckouts.mockResolvedValue({
      results: {
        'app-alpha': {
          appId: 'app-alpha',
          appName: 'Alpha',
          repoPath: '/repos/alpha',
          reason: 'ok',
          isRepo: true,
          canRecoverWorldSave: false,
          gitInfo: { isRepo: true, branch: 'main', baseBranch: 'main', status: { clean: true, files: [] }, pendingOperations: [] },
          branches: [],
          repositorySources: null,
        },
      },
      errors: {},
    });

    renderAt('/apps/git');
    const alpha = await screen.findByRole('region', { name: 'Alpha' });
    expect(within(alpha).getByText('main')).toBeInTheDocument();
    expect(api.getAppsGitCheckouts).toHaveBeenCalledTimes(1);
    expect(api.getAppsIssues).not.toHaveBeenCalled();
    expect(api.getAppsPullRequests).not.toHaveBeenCalled();
  });
});
