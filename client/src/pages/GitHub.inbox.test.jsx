import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from '../lib/router/index.js';

// A completed sync: an empty list reads as clear only once the inbox has been checked.
const SYNCED = { 'github-com': { lastSyncAt: '2026-10-01T09:00:00.000Z', lastError: null } };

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

import GitHub from './GitHub';
import { IMPLICIT } from '../test/githubAccountFixtures.js';

const renderTab = (tab) => render(
  <MemoryRouter initialEntries={[`/devtools/github/${tab}`]}>
    <Routes>
      <Route path="/devtools/github" element={<GitHub />} />
      <Route path="/devtools/github/:tab" element={<GitHub />} />
      <Route path="/devtools/github/:tab/:accountId/:threadId" element={<GitHub />} />
    </Routes>
  </MemoryRouter>,
);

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
    expect(screen.getByRole('button', { name: 'Do:Review: Example change' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Resolve with agent: Example change' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Merge: Example change' }));
    expect(mock.actOnGitHubNotificationPullRequest).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('Merge method for #7'), { target: { value: 'squash' } });
    fireEvent.click(screen.getByRole('button', { name: 'Merge #7' }));
    await waitFor(() => expect(mock.actOnGitHubNotificationPullRequest).toHaveBeenCalledWith('github-com', '101',
      { action: 'merge', method: 'squash', deleteBranch: false }, { silent: true }));
    expect(await screen.findByRole('button', { name: 'Mark done: Example change' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Merge: Example change' })).toBeNull();
  });

  it('keeps a refused merge visible and offers screened review only where the server allows it', async () => {
    mock.getGitHubNotifications.mockResolvedValue({ notifications: [{ ...NOTIFICATION,
      pullRequest: { number: 7, mergeEligible: true, doReviewEligible: false, reviewEligible: true } }], sync: {} });
    mock.actOnGitHubNotificationPullRequest.mockRejectedValue(new Error('Checks are still pending'));
    await renderInbox();
    expect(screen.getByRole('button', { name: 'Untrusted:Review: Example change' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Do:Review: Example change' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Merge: Example change' }));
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
    fireEvent.click(screen.getByRole('button', { name: 'Merge: Example change' }));
    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Merge #7' }));
      fireEvent.click(screen.getByRole('button', { name: 'Done: Example change' }));
    });
    try {
      expect(screen.getByRole('button', { name: 'Done: Example change' })).toBeDisabled();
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
    fireEvent.click(screen.getByRole('button', { name: 'Merge: Example change' }));
    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Done: Example change' }));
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
    expect(screen.getByRole('button', { name: 'Do:Review: Example change' })).toBeTruthy();
  });

  it('hides Do:Review while a review is active and restores it after completion', async () => {
    mock.getGitHubNotifications.mockResolvedValue({ notifications: [{ ...NOTIFICATION,
      pullRequest: { number: 7, doReviewEligible: true },
      pullRequestAction: { action: 'do-review', taskId: 'user-review', status: 'active', at: 'review-start' } }], sync: {} });
    await renderInbox();
    expect(screen.getByRole('link', { name: 'Review: Active — view' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Do:Review: Example change' })).toBeNull();

    act(() => { socket.emit('cos:tasks:changed', { task: { id: 'user-review', status: 'completed' } }); });
    expect(screen.getByRole('button', { name: 'Do:Review: Example change' })).toBeTruthy();
  });

  it('opens by default, syncs on arrival, and links only to the stored GitHub page', async () => {
    await renderInbox('');
    expect(await screen.findByText('Example change')).toBeTruthy();
    expect(screen.getByText('Review requested')).toBeTruthy();
    expect(screen.getByText('Your repo')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open: Example change' }).getAttribute('href')).toBe(NOTIFICATION.htmlUrl);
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
    expect(screen.getByRole('link', { name: 'Open: Someone requested your review to deploy to an environment' }).getAttribute('href')).toBe(runUrl);
  });

  it('shows the server message and a Retry when a deployment review fails', async () => {
    const deployment = { runId: 4242, name: 'Deploy (prod)', headBranch: 'main', displayTitle: 'Example change', htmlUrl: 'https://github.com/octocat/hello/actions/runs/4242' };
    mock.getGitHubNotifications.mockResolvedValue({
      notifications: [{ ...NOTIFICATION, reason: 'approval_requested', subjectType: 'WorkflowRun', decision: 'surface-high', htmlUrl: deployment.htmlUrl, deployment }],
      sync: SYNCED,
    });
    mock.getGitHubDeploymentReview.mockResolvedValue({
      runId: 4242,
      environments: [{ environmentId: 11, name: 'prod', canApprove: true, waitTimer: 0, reviewers: ['octocat'] }],
    });
    mock.reviewGitHubDeployment.mockRejectedValueOnce(new Error('GitHub refused the review'));
    mock.reviewGitHubDeployment.mockResolvedValue({ ...NOTIFICATION, state: 'done' });
    await renderInbox();
    fireEvent.click(await screen.findByRole('button', { name: 'Review deployment: Example change' }));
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
      sync: SYNCED,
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
    fireEvent.click(await screen.findByRole('button', { name: 'Review deployment: Example change' }));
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
    fireEvent.click(await screen.findByRole('button', { name: 'Mute: Quiet thread' }));
    expect(mock.applyGitHubNotificationAction).toHaveBeenCalledWith('github-com', '201', 'mute');
    // A suggestion whose lane is refused is a disabled button that says why.
    const review = screen.getByRole('button', { name: 'Untrusted:Review: Outside PR' });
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
    fireEvent.click(await screen.findByRole('button', { name: 'Do:Review: Example change' }));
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
    const claim = await screen.findByRole('button', { name: 'Claim issue: Open issue' });
    expect(screen.getAllByRole('button', { name: /^Claim issue/ })).toHaveLength(1);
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
    mock.getGitHubNotifications.mockResolvedValue({ notifications: [NOTIFICATION], sync: SYNCED });
    mock.applyGitHubNotificationAction.mockResolvedValue({ ...NOTIFICATION, state: 'done', unread: false });
    await renderInbox();
    fireEvent.click(await screen.findByRole('button', { name: 'Done: Example change' }));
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
    expect(screen.getAllByRole('button', { name: /^Mark done/ }).map((button) => button.getAttribute('aria-label'))).toEqual(['Mark done: Folded CI notice']);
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
      mock.getGitHubNotifications.mockResolvedValue({ notifications: [newest, middle], nextCursor: null, sync: SYNCED });
      await renderInbox();
      expect(await screen.findByText('Middle change')).toBeTruthy();
      mock.getGitHubNotifications.mockResolvedValue({ notifications: [newest], nextCursor: null, sync: SYNCED });
      await changed();
      await waitFor(() => expect(screen.queryByText('Middle change')).toBeNull());
      mock.getGitHubNotifications.mockResolvedValue({ notifications: [], nextCursor: null, sync: SYNCED });
      await changed();
      expect(await screen.findByText('Your inbox is clear.')).toBeTruthy();
    });

    it('empties the list after Mark finished or read done, which only the changed event refreshes', async () => {
      mock.getGitHubNotifications.mockResolvedValue({
        notifications: [newest, middle], nextCursor: null, counts: { clearable: 2 }, sync: SYNCED,
      });
      mock.clearFinishedGitHubNotifications.mockResolvedValue({ cleared: 2, failed: 0 });
      await renderInbox();
      fireEvent.click(await screen.findByRole('button', { name: 'Mark 2 finished or read done' }));
      await waitFor(() => expect(mock.clearFinishedGitHubNotifications).toHaveBeenCalled());
      mock.getGitHubNotifications.mockResolvedValue({ notifications: [], nextCursor: null, counts: { clearable: 0 }, sync: SYNCED });
      await changed();
      expect(await screen.findByText('Your inbox is clear.')).toBeTruthy();
    });

    it('keeps a row collapsing after Done when the changed event refreshes the list mid-collapse', async () => {
      mock.getGitHubNotifications.mockResolvedValue({ notifications: [newest, middle], nextCursor: null, sync: {} });
      mock.applyGitHubNotificationAction.mockResolvedValue({ ...middle, state: 'done', unread: false });
      await renderInbox();
      fireEvent.click(await screen.findByRole('button', { name: 'Done: Middle change' }));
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
      fireEvent.click(screen.getByRole('button', { name: 'Done: Oldest change' }));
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
    const buttons = ['Example change', 'Alert elsewhere', 'Outside thread']
      .map((title) => screen.getByRole('button', { name: `Resolve with agent: ${title}` }));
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
    expect(screen.getByRole('button', { name: 'Resolve with agent: Example change' }).disabled).toBe(false);
  });

  it('undoes Done locally and a mute by re-subscribing', async () => {
    mock.getGitHubNotifications.mockResolvedValue({
      notifications: [{ ...NOTIFICATION, state: 'done' }, { ...NOTIFICATION, threadId: '102', title: 'Muted change', state: 'muted' }],
      sync: {},
    });
    mock.applyGitHubNotificationAction.mockImplementation(async (_account, threadId) => ({ ...NOTIFICATION, threadId, state: 'open' }));
    await renderInbox();
    fireEvent.click(await screen.findByRole('button', { name: /^Handled/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Back to inbox: Example change' }));
    fireEvent.click(screen.getByRole('button', { name: 'Unmute: Muted change' }));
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
    expect(await screen.findByRole('button', { name: 'Untrusted:Review: Example change' })).toBeTruthy();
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
