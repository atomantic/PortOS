import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, act, within } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';

const { socketHandlers, socketMock } = vi.hoisted(() => {
  const handlers = new Map();
  const mock = {
    connected: true,
    on: vi.fn((event, handler) => handlers.set(event, handler)),
    off: vi.fn((event, handler) => {
      if (handlers.get(event) === handler) handlers.delete(event);
    }),
    emit: vi.fn(),
  };
  return { socketHandlers: handlers, socketMock: mock };
});

const { toastMock } = vi.hoisted(() => {
  const fn = vi.fn();
  fn.success = vi.fn();
  fn.error = vi.fn();
  return { toastMock: fn };
});

vi.mock('../../../services/socket', () => ({ default: socketMock }));
vi.mock('../../../services/apiLocalLlm', () => ({
  getToolUseModels: vi.fn().mockResolvedValue({ models: [] }),
  getVisionModels: vi.fn().mockResolvedValue({ models: [] }),
  getLocalLlmStatus: vi.fn(),
  // Each row's scope check reads whether a decision classifier can answer.
  getDecisionClassifiers: vi.fn().mockResolvedValue({ availability: { profiles: { accurate: { available: true } } } }),
}));
vi.mock('../../ui/Toast', () => ({ default: toastMock }));
// The refresh slot is SSE-backed; its own behavior is the server state machine's
// contract. Here the tab only has to offer it, drive it and react to its outcome.
const { refreshSlot, refreshOptions } = vi.hoisted(() => ({
  refreshSlot: { active: false, pending: false, device: null, start: vi.fn(), cancel: vi.fn() },
  refreshOptions: {},
}));
vi.mock('../useForgeScopeRefresh', () => ({
  default: (options) => { refreshOptions.current = options; return refreshSlot; },
}));
const { getInstanceFeatures } = vi.hoisted(() => ({
  getInstanceFeatures: vi.fn().mockResolvedValue({ features: {} }),
}));
vi.mock('../../../services/apiApps.js', () => ({
  getAppPullRequests: vi.fn(),
  getAppUpstreamPullRequests: vi.fn(),
  resolveAppPullRequest: vi.fn(),
  proposeAppPullRequestRepair: vi.fn(),
  startAppPullRequestResolution: vi.fn(),
  getAppPullRequestResolution: vi.fn(),
  applyAppPullRequestRepair: vi.fn(),
  reviewAppPullRequest: vi.fn(),
  doReviewAppPullRequest: vi.fn(),
  mergeAppPullRequest: vi.fn(),
}));
vi.mock('../../../services/apiProviders.js', () => ({
  getProviders: vi.fn(),
}));
vi.mock('../../../services/apiReview.js', () => ({
  getCodeReviewDefaults: vi.fn(),
}));

// useInstanceFeatures reads apiAppShell.js directly (#16562), so wire the same mock there.
vi.mock('../../../services/apiAppShell.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getInstanceFeatures: (...args) => getInstanceFeatures(...args),
}));

import {
  getAppPullRequests,
  getAppUpstreamPullRequests,
  resolveAppPullRequest,
  proposeAppPullRequestRepair,
  startAppPullRequestResolution,
  applyAppPullRequestRepair,
  reviewAppPullRequest,
  doReviewAppPullRequest,
  mergeAppPullRequest,
} from '../../../services/apiApps.js';
import { getProviders } from '../../../services/apiProviders.js';
import { getCodeReviewDefaults } from '../../../services/apiReview.js';
import { getLocalLlmStatus } from '../../../services/apiLocalLlm.js';
import PullRequestsTab from './PullRequestsTab';

const PULL_REQUEST = {
  number: 17,
  title: 'Fix the save path',
  url: 'https://github.com/acme/widget/pull/17',
  state: 'open',
  author: 'alice',
  createdAt: '2026-08-01T00:00:00Z',
  updatedAt: '2026-08-02T00:00:00Z',
  isDraft: false,
  headSha: 'a'.repeat(40),
  headBranch: 'fix/save-path',
  baseBranch: 'main',
  reviewDecision: 'CHANGES_REQUESTED',
  mergeStateStatus: 'DIRTY',
  mergeable: 'CONFLICTING',
  labels: ['bug'],
  resolveEligible: true,
  reviewEligible: true,
  doReviewEligible: true,
  mergeEligible: true,
  checks: [
    { name: 'unit', status: 'SUCCESS', url: null },
    { name: 'lint', status: 'SUCCESS', url: null },
  ],
};

const okPayload = (pullRequests) => ({
  forge: 'github',
  fullName: 'acme/widget',
  pullRequests,
  reason: pullRequests.length ? 'ok' : 'no-open-pull-requests',
  transient: false,
  headline: null,
  remedy: null,
});

const renderTab = async () => {
  const result = render(
    <MemoryRouter>
      <PullRequestsTab appId="app-1" appName="Widget" />
    </MemoryRouter>,
  );
  await act(async () => {});
  return result;
};

beforeEach(() => {
  socketHandlers.clear();
  socketMock.on.mockClear();
  socketMock.off.mockClear();
  socketMock.emit.mockClear();
  getAppPullRequests.mockResolvedValue(okPayload([PULL_REQUEST]));
  resolveAppPullRequest.mockResolvedValue({
    task: { id: 'task-1', status: 'pending' },
    duplicate: false,
    started: true,
    queueReason: null,
  });
  reviewAppPullRequest.mockResolvedValue({
    requestId: 'demand-abc',
    reviewAction: { taskId: null, status: 'pending' },
    duplicate: false,
  });
  doReviewAppPullRequest.mockResolvedValue({
    number: 17,
    doReviewAction: { taskId: 'task-doreview-1', status: 'pending' },
    duplicate: false,
    started: true,
    queueReason: null,
  });
  mergeAppPullRequest.mockResolvedValue({ number: 17, merged: true, method: 'merge', deletedBranch: true });
  getProviders.mockResolvedValue({ activeProvider: '', providers: [] });
  getCodeReviewDefaults.mockResolvedValue({
    reviewers: ['codex'], usernames: [], optionalReviewers: [], reviewerMaxRounds: {},
    stopMode: 'all', reviewerApplies: false, installed: {},
  });
  getLocalLlmStatus.mockResolvedValue({ backends: {} });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('PullRequestsTab', () => {
  it('renders upstream rows with no mutation controls even when the server advertises eligibility', async () => {
    const upstream = { ...PULL_REQUEST, title: 'Upstream change', url: 'https://github.com/acme/upstream/pull/17' };
    getAppUpstreamPullRequests.mockResolvedValue(okPayload([upstream]));
    render(<MemoryRouter><PullRequestsTab appId="app-1" appName="Widget" repositoryScope="upstream" /></MemoryRouter>);
    expect(await screen.findByText('Upstream change')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /review|merge|resolve/i })).not.toBeInTheDocument();
    expect(getAppPullRequests).not.toHaveBeenCalled();
    expect(getAppUpstreamPullRequests).toHaveBeenCalled();
    expect(screen.getByRole('link', { name: /open.*forge|view.*pull|#17|open.*github/i })).toHaveAttribute('href', upstream.url);
  });

  it('offers one-click search clearing when no pull requests match', async () => {
    await renderTab();
    const search = screen.getByRole('searchbox', { name: 'Filter pull requests' });
    fireEvent.change(search, { target: { value: 'missing request' } });

    expect(await screen.findByText(/No open .* match/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));

    expect(await screen.findByText('Fix the save path')).toBeInTheDocument();
    expect(search).toHaveValue('');
  });

  it('loads open requests and renders review, check, merge, author, and branch state', async () => {
    await renderTab();

    expect(await screen.findByText('Fix the save path')).toBeInTheDocument();
    expect(getAppPullRequests).toHaveBeenCalledWith('app-1', { silent: true });
    expect(screen.getByText('#17')).toBeInTheDocument();
    expect(screen.getByText('Changes requested')).toBeInTheDocument();
    expect(screen.getByText('Checks passing')).toBeInTheDocument();
    expect(screen.getByText('Conflicts')).toBeInTheDocument();
    expect(screen.getByText(/alice/)).toBeInTheDocument();
    expect(screen.getByText(/fix\/save-path/)).toBeInTheDocument();
    expect(screen.getByText('acme/widget')).toBeInTheDocument();
  });

  it('sends the page-level provider/model/effort pin along with a resolve action', async () => {
    getProviders.mockResolvedValue({
      providers: [{
        id: 'claude', name: 'Claude', type: 'cli', enabled: true,
        models: ['claude-opus-5', 'claude-sonnet-5'], defaultModel: 'claude-sonnet-5',
      }],
    });
    await renderTab();

    await screen.findByText('Fix the save path');
    fireEvent.change(await screen.findByLabelText('Provider'), { target: { value: 'claude' } });
    fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'claude-opus-5' } });

    fireEvent.click(screen.getByRole('button', { name: /Resolve & merge/ }));

    await waitFor(() => expect(resolveAppPullRequest).toHaveBeenCalledWith(
      'app-1', 17, { provider: 'claude', model: 'claude-opus-5', effort: undefined, reviewMode: 'delegated' },
    ));
  });

  it('preserves scheduled review stages unless the user explicitly enables the override', async () => {
    getProviders.mockResolvedValue({
      providers: [{
        id: 'claude', name: 'Claude', type: 'cli', enabled: true,
        models: ['claude-opus-5', 'claude-sonnet-5'], defaultModel: 'claude-sonnet-5',
      }],
    });
    await renderTab();

    await screen.findByText('Fix the save path');
    fireEvent.change(await screen.findByLabelText('Provider'), { target: { value: 'claude' } });
    fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'claude-opus-5' } });

    fireEvent.click(screen.getByRole('button', { name: /Untrusted:Review/ }));

    await waitFor(() => expect(reviewAppPullRequest).toHaveBeenCalledWith(
      'app-1', 17, {},
    ));
  });

  // Untrusted:Review hands its run to the `pr-reviewer` scheduled task, so it takes the
  // provider pin only when the user opts in — and never the Code review setting,
  // which governs the two actions PortOS composes here.
  it('passes the Run with pin to Untrusted:Review once the opt-in is ticked, and nothing else', async () => {
    getProviders.mockResolvedValue({
      providers: [{
        id: 'claude', name: 'Claude', type: 'cli', enabled: true,
        models: ['claude-opus-5', 'claude-sonnet-5'], defaultModel: 'claude-sonnet-5',
      }],
    });
    await renderTab();

    await screen.findByText('Fix the save path');
    fireEvent.change(await screen.findByLabelText('Provider'), { target: { value: 'claude' } });
    fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'claude-opus-5' } });
    fireEvent.change(screen.getByLabelText('Code review'), { target: { value: 'self' } });

    expect(screen.getByText(/The security scan always uses the Abuse Guard model/)).toBeTruthy();
    fireEvent.click(screen.getByLabelText('Also run Untrusted:Review on the Run with provider'));
    fireEvent.click(screen.getByRole('button', { name: /Untrusted:Review/ }));

    await waitFor(() => expect(reviewAppPullRequest).toHaveBeenCalledWith(
      'app-1', 17, { provider: 'claude', model: 'claude-opus-5', effort: undefined },
    ));
  });
  it('queues a review-loop resolve action and shows its task state', async () => {
    await renderTab();

    fireEvent.click(await screen.findByRole('button', { name: /Resolve & merge/ }));

    await waitFor(() => expect(resolveAppPullRequest).toHaveBeenCalledWith(
      'app-1', 17, { provider: undefined, model: undefined, effort: undefined, reviewMode: 'delegated' },
    ));
    expect(await screen.findByRole('link', { name: /Queued/ })).toBeInTheDocument();
  });

  // The server starts the follow-up on the click, so the toast must say so —
  // and must NOT claim an agent is on it when the dispatch was refused.
  it('reports that the resolve agent started', async () => {
    await renderTab();

    fireEvent.click(await screen.findByRole('button', { name: /Resolve & merge/ }));

    await waitFor(() => expect(toastMock.success).toHaveBeenCalledWith(
      expect.stringContaining('Started an agent to resolve and merge'),
    ));
  });

  it('surfaces why a resolve task is queued but not yet running', async () => {
    resolveAppPullRequest.mockResolvedValue({
      task: { id: 'task-1', status: 'pending' },
      duplicate: false,
      started: false,
      queueReason: 'No available agent slots (3/3)',
    });
    await renderTab();

    fireEvent.click(await screen.findByRole('button', { name: /Resolve & merge/ }));

    await waitFor(() => expect(toastMock).toHaveBeenCalledWith(
      expect.stringContaining('No available agent slots (3/3)'),
    ));
    expect(toastMock.success).not.toHaveBeenCalled();
    expect(await screen.findByRole('link', { name: /Queued/ })).toBeInTheDocument();
  });

  it('tracks queued, active, and completed action states from the CoS socket', async () => {
    await renderTab();

    fireEvent.click(await screen.findByRole('button', { name: /Resolve & merge/ }));
    expect(await screen.findByRole('link', { name: /Queued/ })).toBeInTheDocument();

    act(() => socketHandlers.get('cos:tasks:changed')({
      task: { id: 'task-1', status: 'in_progress' },
    }));
    expect(await screen.findByRole('link', { name: /Active/ })).toBeInTheDocument();

    act(() => socketHandlers.get('cos:tasks:changed')({
      task: { id: 'task-1', status: 'completed' },
    }));
    expect(await screen.findByRole('link', { name: /Completed/ })).toBeInTheDocument();
  });

  it('does not treat a failed agent completion as a completed action', async () => {
    await renderTab();

    fireEvent.click(await screen.findByRole('button', { name: /Resolve & merge/ }));
    expect(await screen.findByRole('link', { name: /Queued/ })).toBeInTheDocument();

    act(() => socketHandlers.get('cos:agent:completed')({
      taskId: 'task-1', result: { success: false },
    }));

    expect(screen.getByRole('link', { name: /Queued/ })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Completed/ })).not.toBeInTheDocument();
  });

  it('applies every task update that arrives in the same tick', async () => {
    const SECOND_PULL_REQUEST = {
      ...PULL_REQUEST,
      number: 18,
      title: 'Repair the sync path',
      url: 'https://github.com/acme/widget/pull/18',
    };
    getAppPullRequests.mockResolvedValue(okPayload([PULL_REQUEST, SECOND_PULL_REQUEST]));
    resolveAppPullRequest
      .mockResolvedValueOnce({ task: { id: 'task-1', status: 'pending' }, duplicate: false })
      .mockResolvedValueOnce({ task: { id: 'task-2', status: 'pending' }, duplicate: false });
    await renderTab();

    const resolveButtons = await screen.findAllByRole('button', { name: /Resolve & merge/ });
    fireEvent.click(resolveButtons[0]);
    fireEvent.click(resolveButtons[1]);
    await waitFor(() => expect(resolveAppPullRequest).toHaveBeenCalledTimes(2));

    act(() => {
      socketHandlers.get('cos:tasks:changed')({ task: { id: 'task-1', status: 'completed' } });
      socketHandlers.get('cos:tasks:changed')({ task: { id: 'task-2', status: 'completed' } });
    });

    await waitFor(() => expect(screen.getAllByRole('link', { name: /Completed/ })).toHaveLength(2));
  });

  it('removes every CoS socket listener when unmounted', async () => {
    const listenerCountBeforeMount = socketHandlers.size;
    const { unmount } = await renderTab();

    // Four CoS listeners, plus the two engine status events the row's scope check follows while it is mounted.
    expect(socketHandlers.size).toBe(listenerCountBeforeMount + 6);
    unmount();
    expect(socketHandlers.size).toBe(listenerCountBeforeMount);
  });

  it('hydrates an active server-side resolve action without offering another button', async () => {
    getAppPullRequests.mockResolvedValue(okPayload([{
      ...PULL_REQUEST,
      agentAction: { taskId: 'task-active', status: 'in_progress' },
    }]));

    await renderTab();

    expect(await screen.findByRole('link', { name: /Active/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Resolve & merge/ })).not.toBeInTheDocument();
  });

  it('queues a pr-reviewer run scoped to the row it was pressed on', async () => {
    await renderTab();

    fireEvent.click(await screen.findByRole('button', { name: /Untrusted:Review/ }));

    await waitFor(() => expect(reviewAppPullRequest).toHaveBeenCalledWith(
      'app-1', 17, {},
    ));
    expect(await screen.findByRole('link', { name: /Untrusted:Review: Queued/ })).toBeInTheDocument();
    // The resolve action is a separate lane and must stay offered.
    expect(screen.getByRole('button', { name: /Resolve & merge/ })).toBeInTheDocument();
  });

  it('binds a pr-reviewer task update to the row by its target PR number', async () => {
    await renderTab();

    fireEvent.click(await screen.findByRole('button', { name: /Untrusted:Review/ }));
    expect(await screen.findByRole('link', { name: /Untrusted:Review: Queued/ })).toBeInTheDocument();

    act(() => socketHandlers.get('cos:tasks:changed')({
      task: {
        id: 'app-improve-17',
        status: 'in_progress',
        metadata: { app: 'app-1', analysisType: 'pr-reviewer', targetPullRequest: 17 },
      },
    }));

    expect(await screen.findByRole('link', { name: /Untrusted:Review: Active/ })).toBeInTheDocument();
  });

  it('restores the preflight explanation after reloading the PR list', async () => {
    getAppPullRequests.mockResolvedValue(okPayload([{ ...PULL_REQUEST,
      reviewAction: { taskId: 'preflight-17', status: 'failed', error: 'Prompt Guard stopped before an agent started.' },
    }]));
    await renderTab();
    expect(await screen.findByRole('alert')).toHaveTextContent('Prompt Guard stopped');
    expect(screen.getByRole('button', { name: 'Retry Untrusted:Review' })).toBeInTheDocument();
  });

  it.each(['security-guard-process-failed', 'untrusted-content-reasoner-failed'])('replaces a queued review with a durable preflight explanation and retry (%s)', async failureReason => {
    await renderTab();
    fireEvent.click(await screen.findByRole('button', { name: /Untrusted:Review/ }));
    await screen.findByRole('link', { name: /Untrusted:Review: Queued/ });
    act(() => socketHandlers.get('cos:tasks:changed')({ task: {
      id: 'preflight-17', status: 'completed',
      metadata: { app: 'app-1', analysisType: 'pr-reviewer', targetPullRequest: 17,
        preflightFailure: failureReason, note: 'Security assessment stopped before an agent started.' },
    } }));
    expect(screen.getByRole('alert')).toHaveTextContent('before an agent started');
    expect(screen.getByRole('link', { name: 'View failure record' })).toHaveAttribute('href', '/cos/tasks?task=preflight-17&source=internal');
    fireEvent.click(screen.getByRole('button', { name: 'Retry Untrusted:Review' }));
    await waitFor(() => expect(reviewAppPullRequest).toHaveBeenCalledTimes(2));
    expect(await screen.findByRole('link', { name: /Untrusted:Review: Queued/ })).toBeInTheDocument();
  });

  it('shows an inconclusive security receipt without claiming that a review was posted', async () => {
    getAppPullRequests.mockResolvedValue(okPayload([{ ...PULL_REQUEST,
      reviewAction: { taskId: 'preflight-17', status: 'withheld', error: 'No review was posted.' },
    }]));
    await renderTab();
    expect(await screen.findByRole('link', { name: 'View screening record' }))
      .toHaveAttribute('href', '/cos/tasks?task=preflight-17&source=internal');
    expect(screen.getByText('Review withheld: screening inconclusive')).toBeInTheDocument();
    expect(screen.getByText('No review was posted.')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Abuse Guard setup' })).not.toBeInTheDocument();
  });

  it('restores the feedback record after reloading the PR list', async () => {
    getAppPullRequests.mockResolvedValue(okPayload([{ ...PULL_REQUEST,
      reviewAction: { taskId: 'preflight-17', status: 'feedback', error: 'Posted a comment review.' },
    }]));
    await renderTab();
    expect(await screen.findByRole('link', { name: 'View feedback record' }))
      .toHaveAttribute('href', '/cos/tasks?task=preflight-17&source=internal');
    expect(screen.getByRole('button', { name: 'Run Untrusted:Review again' })).toBeInTheDocument();
  });

  it('shows delivered feedback without preventing review of a corrected patch', async () => {
    await renderTab();
    fireEvent.click(await screen.findByRole('button', { name: /Untrusted:Review/ }));
    await screen.findByRole('link', { name: /Untrusted:Review: Queued/ });

    act(() => socketHandlers.get('cos:tasks:changed')({ task: {
      id: 'preflight-demand-1', status: 'completed',
      metadata: { app: 'app-1', analysisType: 'pr-reviewer', targetPullRequest: 17,
        preflight: { outcome: 'programmatic', reason: 'patch-conflict-markers', note: 'Posted a comment review.' } },
    } }));
    expect(screen.getByText('Posted a comment review.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'View feedback record' }))
      .toHaveAttribute('href', '/cos/tasks?task=preflight-demand-1&source=internal');

    fireEvent.click(screen.getByRole('button', { name: 'Run Untrusted:Review again' }));
    await waitFor(() => expect(reviewAppPullRequest).toHaveBeenCalledTimes(2));
    expect(await screen.findByRole('link', { name: /Untrusted:Review: Queued/ })).toBeInTheDocument();
  });

  // #7258: the preflight card is the programmatic phase of this row's run, and
  // it COMPLETES the moment the review agent task is created. Reading that as
  // the row's own completion would freeze it at "Completed" and ignore every
  // later update, because a row binds to one task id for good.
  it('follows a finished preflight card onto the review task it started', async () => {
    await renderTab();
    fireEvent.click(await screen.findByRole('button', { name: /Untrusted:Review/ }));
    await screen.findByRole('link', { name: /Untrusted:Review: Queued/ });
    act(() => socketHandlers.get('cos:tasks:changed')({ task: {
      id: 'preflight-demand-1', status: 'in_progress',
      metadata: { app: 'app-1', analysisType: 'pr-reviewer', targetPullRequest: 17,
        preflight: { phase: 'preparing', steps: [] } },
    } }));
    expect(await screen.findByRole('link', { name: /Untrusted:Review: Active/ })).toBeInTheDocument();

    act(() => socketHandlers.get('cos:tasks:changed')({ task: {
      id: 'preflight-demand-1', status: 'completed',
      metadata: { app: 'app-1', analysisType: 'pr-reviewer', targetPullRequest: 17,
        preflightResultTaskId: 'app-improve-17',
        preflight: { phase: 'done', outcome: 'handed-off', steps: [] } },
    } }));
    expect(await screen.findByRole('link', { name: /Untrusted:Review: Active/ })).toBeInTheDocument();

    act(() => socketHandlers.get('cos:tasks:changed')({ task: {
      id: 'app-improve-17', status: 'completed',
      metadata: { app: 'app-1', analysisType: 'pr-reviewer', targetPullRequest: 17 },
    } }));
    expect(await screen.findByRole('link', { name: /Untrusted:Review: Completed/ }))
      .toHaveAttribute('href', '/cos/tasks?task=app-improve-17&source=internal');
  });

  it('offers Do:Review on a row pr-reviewer will not touch, and queues it', async () => {
    // The screenshot case: a code contributor's PR, ineligible for the
    // pr-reviewer sweep, previously left with Resolve & merge as its only action.
    getAppPullRequests.mockResolvedValue(okPayload([{ ...PULL_REQUEST, reviewEligible: false }]));
    await renderTab();

    expect(await screen.findByText('Fix the save path')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Untrusted:Review' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Do:Review' }));

    await waitFor(() => expect(doReviewAppPullRequest).toHaveBeenCalledWith(
      'app-1', 17, { provider: undefined, model: undefined, effort: undefined, reviewMode: 'delegated' },
    ));
    expect(await screen.findByRole('link', { name: /Do:Review: Queued/ })).toBeInTheDocument();
    expect(toastMock.success).toHaveBeenCalledWith('Started an agent to run /do:review against GitHub #17');
  });

  it('confirms when Do:Review owns delivery instead of only posting findings', async () => {
    doReviewAppPullRequest.mockResolvedValueOnce({
      doReviewAction: { taskId: 'task-delivery', status: 'pending' },
      started: true, deliveryMode: 'fix-and-merge',
    });
    await renderTab();
    await screen.findByText('Fix the save path');
    fireEvent.click(screen.getByRole('button', { name: 'Do:Review' }));
    await waitFor(() => expect(toastMock.success).toHaveBeenCalledWith(
      'Started an agent to review, fix, and merge when ready: GitHub #17',
    ));
    expect(await screen.findByRole('link', { name: /Do:Review: Queued/ })).toBeInTheDocument();
  });

  it('marks a fork and offers only the actions the server allows for its author', async () => {
    getAppPullRequests.mockResolvedValue(okPayload([{ ...PULL_REQUEST, isCrossRepository: true, resolveEligible: false }]));
    await renderTab();

    expect(await screen.findByText('from a fork')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Resolve & merge' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Untrusted:Review' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Merge/ })).toBeInTheDocument();
  });

  it('offers the read-only repair proposal for an approved failing outside fork, and renders exact edit evidence', async () => {
    getAppPullRequests.mockResolvedValue(okPayload([{ ...PULL_REQUEST, isCrossRepository: true, resolveEligible: false, repairProposalEligible: true, reviewDecision: 'APPROVED', checks: [{ name: 'CI', status: 'FAILURE' }] }]));
    proposeAppPullRequestRepair.mockResolvedValue({
      headSha: PULL_REQUEST.headSha, canEdit: true,
      diagnosis: 'The save test expects a different path.',
      edits: [{ path: 'test/save.js', before: 'old', after: 'new' }], rejected: [],
      verification: 'Run the save test',
    });
    await renderTab();
    fireEvent.click(await screen.findByRole('button', { name: 'Preview repair proposal' }));
    expect(await screen.findByText('The save test expects a different path.')).toBeInTheDocument();
    expect(screen.getByText('test/save.js')).toBeInTheDocument();
    expect(proposeAppPullRequestRepair).toHaveBeenCalledWith('app-1', 17, expect.objectContaining({ expectedHeadSha: PULL_REQUEST.headSha }));
    expect(resolveAppPullRequest).not.toHaveBeenCalled();
    expect(mergeAppPullRequest).not.toHaveBeenCalled();
  });

  it('starts the durable screened repair by default and shows its persisted status', async () => {
    getAppPullRequests.mockResolvedValue(okPayload([{ ...PULL_REQUEST, isCrossRepository: true, resolveEligible: false, repairProposalEligible: true, checks: [{ name: 'CI', status: 'FAILURE' }] }]));
    startAppPullRequestResolution.mockResolvedValue({ id: 'repair-run', status: 'queued', active: true, message: 'Queued screened repair.' });
    await renderTab();
    fireEvent.click(await screen.findByRole('button', { name: 'Resolve with agent' }));
    expect(await screen.findByText(/Queued screened repair/)).toBeInTheDocument();
    expect(startAppPullRequestResolution).toHaveBeenCalledWith('app-1', 17, expect.objectContaining({ expectedHeadSha: PULL_REQUEST.headSha }));
    expect(proposeAppPullRequestRepair).not.toHaveBeenCalled();
    expect(applyAppPullRequestRepair).not.toHaveBeenCalled();
  });

  it('requires a separate explicit confirmation to publish a complete patch, without merge', async () => {
    getAppPullRequests.mockResolvedValue(okPayload([{ ...PULL_REQUEST, isCrossRepository: true, resolveEligible: false, repairProposalEligible: true, reviewDecision: 'APPROVED', checks: [{ name: 'CI', status: 'FAILURE' }] }]));
    const proposal = { id: 'proposal-id', digest: 'e'.repeat(64), repository: 'contributor/widget', branch: 'fix',
      headSha: PULL_REQUEST.headSha, paths: ['test/save.js'] };
    proposeAppPullRequestRepair.mockResolvedValue({
      headSha: PULL_REQUEST.headSha, canEdit: true, diagnosis: 'A test mismatch.',
      edits: [{ path: 'test/save.js', before: 'old', after: 'new' }], rejected: [],
      verification: 'Run the save test', patch: 'verified patch', applyProposal: proposal,
    });
    applyAppPullRequestRepair.mockResolvedValue({ applied: true, commit: 'b'.repeat(40), pullRequestCurrent: true });
    await renderTab();
    fireEvent.click(await screen.findByRole('button', { name: 'Preview repair proposal' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Apply verified patch' }));
    expect(screen.getByText(/Commit the complete patch to contributor\/widget\/fix/)).toBeInTheDocument();
    expect(applyAppPullRequestRepair).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Commit verified patch' }));
    await waitFor(() => expect(applyAppPullRequestRepair).toHaveBeenCalledExactlyOnceWith('app-1', 17, {
      proposalId: proposal.id, digest: proposal.digest, expectedHeadSha: PULL_REQUEST.headSha,
    }));
    expect(mergeAppPullRequest).not.toHaveBeenCalled();
  });

  it('hides Do:Review on a GitLab forge, where slashdo PR mode cannot run', async () => {
    getAppPullRequests.mockResolvedValue({
      ...okPayload([{ ...PULL_REQUEST, reviewEligible: false, doReviewEligible: false }]),
      forge: 'gitlab',
    });
    await renderTab();

    expect(await screen.findByText('Fix the save path')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Do:Review' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Resolve & merge' })).toBeInTheDocument();
  });

  it('binds a /do:review socket update to the row that queued it', async () => {
    await renderTab();
    await screen.findByText('Fix the save path');
    fireEvent.click(screen.getByRole('button', { name: 'Do:Review' }));
    await screen.findByRole('link', { name: /Do:Review: Queued/ });

    act(() => socketHandlers.get('cos:tasks:changed')({ task: {
      id: 'task-doreview-1', status: 'in_progress',
      metadata: { app: 'app-1', slashdoCommand: 'review', targetPullRequest: 17 },
    } }));

    expect(await screen.findByRole('link', { name: /Do:Review: Active/ }))
      .toHaveAttribute('href', '/cos/tasks?task=task-doreview-1&source=user');
    // The resolve row is backed by a different task and must not follow along.
    expect(screen.getByRole('button', { name: 'Resolve & merge' })).toBeInTheDocument();
  });

  it('names a failed resolve retry as a merge action and retries that same action', async () => {
    getAppPullRequests.mockResolvedValue(okPayload([{
      ...PULL_REQUEST,
      agentAction: { taskId: 'resolve-failed', status: 'failed' },
    }]));
    await renderTab();

    expect(await screen.findByRole('alert')).toHaveTextContent('Resolve & merge failed');
    expect(screen.queryByRole('link', { name: 'Abuse Guard setup' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry Untrusted:Review' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry Resolve & merge' }));
    await waitFor(() => expect(resolveAppPullRequest).toHaveBeenCalledWith(
      'app-1', 17, { provider: undefined, model: undefined, effort: undefined, reviewMode: 'delegated' },
    ));
    expect(reviewAppPullRequest).not.toHaveBeenCalled();
    expect(await screen.findByRole('link', { name: /Resolve & merge: Queued/ })).toBeInTheDocument();
  });

  it('hydrates an in-flight pr-reviewer run without offering the button again', async () => {
    getAppPullRequests.mockResolvedValue(okPayload([{
      ...PULL_REQUEST,
      reviewAction: { taskId: 'app-improve-17', status: 'in_progress' },
    }]));

    await renderTab();

    expect(await screen.findByRole('link', { name: /Untrusted:Review: Active/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Untrusted:Review/ })).not.toBeInTheDocument();
  });

  it('omits the pr-reviewer action on a row the server marked ineligible', async () => {
    getAppPullRequests.mockResolvedValue(okPayload([{ ...PULL_REQUEST, reviewEligible: false }]));

    await renderTab();

    expect(await screen.findByRole('button', { name: /Resolve & merge/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Untrusted:Review/ })).not.toBeInTheDocument();
  });

  it('merges a request directly once the inline confirm is answered', async () => {
    await renderTab();
    // The row must clear on the merge itself, not on the reload behind it — a
    // merged request still offering a Merge button is the misleading state.
    getAppPullRequests.mockImplementation(() => new Promise(() => {}));

    fireEvent.click(await screen.findByRole('button', { name: /^Merge$/ }));
    // Arming alone must not merge — the confirm row is the approval.
    expect(mergeAppPullRequest).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText('Merge method for #17'), { target: { value: 'squash' } });
    fireEvent.click(screen.getByRole('button', { name: /Merge #17/ }));

    await waitFor(() => expect(mergeAppPullRequest).toHaveBeenCalledWith(
      'app-1', 17, { method: 'squash', deleteBranch: true, expectedHeadSha: PULL_REQUEST.headSha },
    ));
    expect(toastMock.success).toHaveBeenCalledWith(expect.stringContaining('Merged GitHub #17'));
    await waitFor(() => expect(screen.queryByText('Fix the save path')).not.toBeInTheDocument());
  });

  it('honors an unchecked delete-branch box', async () => {
    await renderTab();

    fireEvent.click(await screen.findByRole('button', { name: /^Merge$/ }));
    fireEvent.click(screen.getByLabelText('Delete branch'));
    fireEvent.click(screen.getByRole('button', { name: /Merge #17/ }));

    await waitFor(() => expect(mergeAppPullRequest).toHaveBeenCalledWith(
      'app-1', 17, { method: 'merge', deleteBranch: false, expectedHeadSha: PULL_REQUEST.headSha },
    ));
  });

  it('refreshes a stale head and requires a new confirmation', async () => {
    const newHead = 'b'.repeat(40);
    const message = 'Request #17 has new commits. Review the current request before merging.';
    getAppPullRequests.mockResolvedValueOnce(okPayload([PULL_REQUEST]))
      .mockResolvedValueOnce(okPayload([{ ...PULL_REQUEST, headSha: newHead, title: 'Fix the save path (updated)' }]));
    mergeAppPullRequest.mockRejectedValueOnce(Object.assign(new Error(message), { code: 'PULL_REQUEST_HEAD_CHANGED' }));

    await renderTab();
    fireEvent.click(await screen.findByRole('button', { name: /^Merge$/ }));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Merge #17/ }));
    });

    await screen.findByText('Fix the save path (updated)');
    expect(toastMock.error).toHaveBeenCalledWith(message);
    expect(screen.queryByRole('button', { name: /Merge #17/ })).not.toBeInTheDocument();
    expect(mergeAppPullRequest).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: /^Merge$/ }));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Merge #17/ }));
    });
    expect(mergeAppPullRequest).toHaveBeenLastCalledWith(
      'app-1', 17, { method: 'merge', deleteBranch: true, expectedHeadSha: newHead },
    );
  });

  it('refuses to submit an unpinned merge when the row has no head', async () => {
    getAppPullRequests.mockResolvedValue(okPayload([{ ...PULL_REQUEST, headSha: null }]));

    await renderTab();
    fireEvent.click(await screen.findByRole('button', { name: /^Merge$/ }));
    fireEvent.click(screen.getByRole('button', { name: /Merge #17/ }));

    expect(toastMock.error).toHaveBeenCalledWith(expect.stringContaining('commit for #17 is unavailable'));
    expect(mergeAppPullRequest).not.toHaveBeenCalled();
  });

  describe('a merge refused for a missing token scope', () => {
    const scopeError = () => Object.assign(new Error('GraphQL: refusing to allow an OAuth App to create or update workflow without `workflow` scope'), {
      code: 'FORGE_TOKEN_SCOPE_MISSING',
      context: { host: 'ghe.example.com', scopes: ['workflow'], command: 'gh auth refresh -h ghe.example.com -s workflow', refreshable: true },
    });
    const mergeOnce = async () => {
      mergeAppPullRequest.mockRejectedValue(scopeError());
      await renderTab();
      fireEvent.click(await screen.findByRole('button', { name: /^Merge$/ }));
      fireEvent.click(screen.getByRole('button', { name: /Merge #17/ }));
      await screen.findByText(/token is missing the workflow scope/);
    };

    beforeEach(() => {
      Object.assign(refreshSlot, { active: false, pending: false, device: null });
      refreshSlot.start.mockClear();
    });

    it('offers the enterprise host\'s fix instead of a bare error toast', async () => {
      await mergeOnce();

      expect(screen.getByText(/ghe\.example\.com token is missing/)).toBeInTheDocument();
      expect(screen.getByText('gh auth refresh -h ghe.example.com -s workflow')).toBeInTheDocument();
      expect(toastMock.error).not.toHaveBeenCalled();
      // The confirm row stays, so the merge can be retried straight after the fix.
      expect(screen.getByLabelText('Merge method for #17')).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: /Authorize workflow/ }));
      expect(refreshSlot.start).toHaveBeenCalledWith(['workflow']);
    });

    it('shows the one-time code to approve while gh waits, and can cancel the flow', async () => {
      Object.assign(refreshSlot, { active: true, device: { code: 'ABCD-1234', url: 'https://ghe.example.com/login/device' } });
      await mergeOnce();

      expect(screen.getByText('ABCD-1234')).toBeInTheDocument();
      expect(screen.getByRole('link', { name: /Open ghe\.example\.com/ })).toHaveAttribute('href', 'https://ghe.example.com/login/device');
      expect(screen.queryByRole('button', { name: /Authorize workflow/ })).not.toBeInTheDocument();

      // The merge confirm row has its own Cancel; this one belongs to the banner.
      const banner = screen.getByText(/token is missing the workflow scope/).closest('[role="status"]');
      fireEvent.click(within(banner).getByRole('button', { name: 'Cancel' }));
      expect(refreshSlot.cancel).toHaveBeenCalled();
    });

    it('clears the banner and points back at Merge once the scope is granted', async () => {
      await mergeOnce();

      act(() => refreshOptions.current.onRefreshed());

      expect(screen.queryByText(/token is missing the workflow scope/)).not.toBeInTheDocument();
      expect(toastMock).toHaveBeenCalledWith(expect.stringContaining('press Merge again'));
    });
  });

  it('keeps the confirm row open so a refused merge method can be changed', async () => {
    mergeAppPullRequest.mockRejectedValue(new Error('Squash merges are not allowed on this repository'));

    await renderTab();

    fireEvent.click(await screen.findByRole('button', { name: /^Merge$/ }));
    fireEvent.click(screen.getByRole('button', { name: /Merge #17/ }));

    await waitFor(() => expect(toastMock.error).toHaveBeenCalledWith(expect.stringContaining('Squash merges are not allowed')));
    expect(screen.getByLabelText('Merge method for #17')).toBeInTheDocument();
    expect(screen.getByText('Fix the save path')).toBeInTheDocument();
  });

  it('omits the merge action on a row the server marked unmergeable', async () => {
    getAppPullRequests.mockResolvedValue(okPayload([{ ...PULL_REQUEST, mergeEligible: false }]));

    await renderTab();

    expect(await screen.findByRole('button', { name: /Resolve & merge/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Merge$/ })).not.toBeInTheDocument();
  });

  it('keeps forge failures distinct from a healthy empty list without exposing raw reason slugs', async () => {
    getAppPullRequests.mockResolvedValue({
      forge: 'github',
      fullName: 'acme/widget',
      pullRequests: [],
      reason: 'gh-unauthenticated',
      transient: true,
      headline: "Couldn't reach GitHub",
      remedy: 'run gh auth login',
    });

    await renderTab();

    expect(await screen.findByText(/Couldn't reach GitHub/)).toBeInTheDocument();
    expect(screen.queryByText(/gh-unauthenticated/)).not.toBeInTheDocument();
    expect(screen.queryByText('No open pull requests or merge requests.')).not.toBeInTheDocument();
  });

  it('omits raw kebab-case slugs when headline explains the failure and maps known slugs when headline is absent', async () => {
    getAppPullRequests.mockResolvedValueOnce({
      forge: 'github',
      fullName: 'acme/widget',
      pullRequests: [],
      reason: 'unreadable-response',
      transient: true,
      headline: 'The forge returned an unreadable pull-request list',
      remedy: 'retry the request after checking the forge CLI version',
    });

    const { unmount } = await renderTab();
    expect(await screen.findByText(/The forge returned an unreadable pull-request list/)).toBeInTheDocument();
    expect(screen.queryByText(/unreadable-response/)).not.toBeInTheDocument();
    unmount();

    getAppPullRequests.mockResolvedValueOnce({
      forge: 'github',
      fullName: 'acme/widget',
      pullRequests: [],
      reason: 'gh-not-authenticated',
      transient: true,
      headline: null,
      remedy: 'run gh auth login',
    });

    const second = await renderTab();
    expect(await screen.findByText(/GitHub CLI is not authenticated/)).toBeInTheDocument();
    expect(screen.queryByText(/gh-not-authenticated/)).not.toBeInTheDocument();
    second.unmount();

    getAppPullRequests.mockResolvedValueOnce({
      forge: 'github',
      fullName: 'acme/widget',
      pullRequests: [],
      reason: 'fetch-failed',
      transient: true,
      headline: null,
      remedy: null,
    });

    await renderTab();
    expect(await screen.findByText(/Couldn't reach GitHub \(request failed\)/)).toBeInTheDocument();
    expect(screen.queryByText(/fetch-failed/)).not.toBeInTheDocument();
  });

  it('shows a healthy empty state when the forge answers with no open requests', async () => {
    getAppPullRequests.mockResolvedValue(okPayload([]));

    await renderTab();

    expect(await screen.findByText('No open pull requests or merge requests.')).toBeInTheDocument();
  });

  // Four permanently-expanded paragraphs of reference text used to push the run
  // settings and the first request off a laptop screen.
  it('keeps the action explainer collapsed until asked for', async () => {
    await renderTab();

    const disclosure = await screen.findByRole('button', { name: /What each action does/ });
    expect(disclosure).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText(/Merge lands the request on the forge immediately/)).not.toBeInTheDocument();

    fireEvent.click(disclosure);

    expect(disclosure).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText(/Merge lands the request on the forge immediately/)).toBeInTheDocument();
  });

  it('sends the self-review mode with the two actions PortOS composes itself', async () => {
    await renderTab();
    await screen.findByText('Fix the save path');

    fireEvent.change(screen.getByLabelText('Code review'), { target: { value: 'self' } });
    fireEvent.click(screen.getByRole('button', { name: 'Resolve & merge' }));
    await waitFor(() => expect(resolveAppPullRequest).toHaveBeenCalledWith(
      'app-1', 17, expect.objectContaining({ reviewMode: 'self' }),
    ));

    fireEvent.click(screen.getByRole('button', { name: 'Do:Review' }));
    await waitFor(() => expect(doReviewAppPullRequest).toHaveBeenCalledWith(
      'app-1', 17, expect.objectContaining({ reviewMode: 'self' }),
    ));
  });

  // The roster only travels when the user actually edited it — an untouched
  // picker must leave the server resolving the defaults at spawn time rather
  // than freezing whatever this tab happened to render.
  it('omits the reviewer roster while the picker is untouched', async () => {
    await renderTab();
    await screen.findByText('Fix the save path');

    fireEvent.click(screen.getByRole('button', { name: /Reviewer override/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Resolve & merge' }));

    await waitFor(() => expect(resolveAppPullRequest).toHaveBeenCalled());
    expect(resolveAppPullRequest.mock.calls[0][2]).not.toHaveProperty('reviewers');
  });

  // Dropping the seeded `codex` row is an edit, so the (now empty) roster has to
  // be sent — otherwise the run silently reviews with the very default the user
  // just removed.
  it('sends an edited roster, including one edited down to empty', async () => {
    await renderTab();
    await screen.findByText('Fix the save path');

    fireEvent.click(screen.getByRole('button', { name: /Reviewer override/ }));
    fireEvent.click(await screen.findByRole('button', { name: /^Remove codex$/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Resolve & merge' }));

    await waitFor(() => expect(resolveAppPullRequest).toHaveBeenCalled());
    expect(resolveAppPullRequest.mock.calls[0][2]).toMatchObject({ reviewers: [] });
  });

  // The picker emits a partial against its baseline, so editing a field back to
  // the default empties that partial — the override has to disappear with it,
  // or the panel keeps claiming an override the run no longer has.
  it('drops the override once every edit is undone', async () => {
    await renderTab();
    await screen.findByText('Fix the save path');

    fireEvent.click(screen.getByRole('button', { name: /Reviewer override/ }));
    fireEvent.click(await screen.findByRole('button', { name: /^Remove codex$/i }));
    expect(screen.getByRole('button', { name: /Reviewer override \(active\)/ })).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Add local / CLI'), { target: { value: 'codex' } });
    expect(screen.getByRole('button', { name: /^Reviewer override$/ })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Resolve & merge' }));
    await waitFor(() => expect(resolveAppPullRequest).toHaveBeenCalled());
    expect(resolveAppPullRequest.mock.calls[0][2]).not.toHaveProperty('reviewers');
  });

  // A picker whose every edit would be discarded reads as a setting being
  // ignored, so self-review hides it rather than disabling it.
  it('hides the reviewer override under self-review', async () => {
    await renderTab();
    await screen.findByText('Fix the save path');

    expect(screen.getByRole('button', { name: /Reviewer override/ })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Code review'), { target: { value: 'self' } });
    expect(screen.queryByRole('button', { name: /Reviewer override/ })).not.toBeInTheDocument();
  });
});
