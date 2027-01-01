import { describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from '../../lib/router/index.js';

vi.mock('../../services/apiGithub.js', () => ({
  actOnGitHubNotificationPullRequest: vi.fn(),
  applyGitHubNotificationAction: vi.fn(),
  claimGitHubNotificationIssue: vi.fn(),
  getGitHubDeploymentReview: vi.fn(async () => ({ environments: [{ environmentId: 1, name: 'production', canApprove: true, reviewers: [] }] })),
  resolveGitHubNotificationWithAgent: vi.fn(),
}));
vi.mock('../../hooks/useRunWithPicker', () => ({ default: () => ({ providers: [], pin: {}, selectorProps: {} }) }));
vi.mock('../ProviderModelSelector', () => ({ default: () => <select aria-label="Provider" /> }));
vi.mock('../../hooks/useCosTaskUpdates', () => ({ useCosTaskUpdates: () => {} }));

const { claimGitHubNotificationIssue } = await import('../../services/apiGithub.js');
const GitHubNotificationCard = (await import('./GitHubNotificationCard')).default;

// Your PR into someone else's repo, as the inbox lists it.
const upstreamPr = (subjectStatus) => ({
  accountId: 'acct-a', threadId: '1701', repoFullName: 'example-org/project', reason: 'comment',
  subjectType: 'PullRequest', title: 'Example change', htmlUrl: 'https://github.com/example-org/project/pull/1701',
  unread: true, state: 'open', decision: 'surface', trust: 'yours', updatedAt: '2026-11-06T10:00:00Z',
  subjectStatus: { state: 'open', draft: false, canMerge: false, awaitingReply: false, ...subjectStatus },
  agent: { lane: 'notification-resolve', refused: null, pin: null },
  pullRequest: { number: 1701, mergeEligible: false, doReviewEligible: true, reviewEligible: false },
});

const renderCard = (notification) => render(<MemoryRouter><GitHubNotificationCard notification={notification} /></MemoryRouter>);

describe('GitHubNotificationCard on your PR into another repo', () => {
  it('never reads as ready to merge while it conflicts or waits on your reply, and offers Resolve with agent', () => {
    renderCard(upstreamPr({ mergeState: 'dirty', awaitingReply: true }));
    expect(screen.getByText('Merge conflicts')).toBeTruthy();
    expect(screen.getByText('Reply needed')).toBeTruthy();
    expect(screen.queryByText('Ready to merge')).toBeNull();
    expect(screen.getByRole('button', { name: /Resolve with agent/ }).disabled).toBe(false);
    expect(screen.queryByRole('button', { name: 'Merge: Example change' })).toBeNull();
  });

  it('shows a clean PR it cannot merge as awaiting the maintainer, and a reply first when one is owed', () => {
    const { unmount } = renderCard(upstreamPr({ mergeState: 'clean' }));
    expect(screen.getByText('Awaiting maintainer')).toBeTruthy();
    expect(screen.queryByText('Ready to merge')).toBeNull();
    unmount();
    renderCard(upstreamPr({ mergeState: 'clean', awaitingReply: true }));
    expect(screen.getAllByText('Reply needed')).toHaveLength(1);
    expect(screen.queryByText('Awaiting maintainer')).toBeNull();
  });
});

describe('GitHubNotificationCard automatic merge refusals', () => {
  const refusedPr = (attempt, extra = {}) => ({
    ...upstreamPr({ mergeState: 'clean', canMerge: true }),
    pullRequest: { number: 1701, mergeEligible: true, doReviewEligible: true, reviewEligible: false },
    pullRequestAttempt: { action: 'merge', at: new Date(Date.now() - 60_000).toISOString(), ...attempt },
    ...extra,
  });

  it('shows why an auto-merge was refused on a pull request that is not from Dependabot', () => {
    renderCard(refusedPr({ reason: 'GITHUB_PR_NOT_DEPENDABOT' }));
    expect(screen.getByText(/only takes verified Dependabot pull requests/)).toBeTruthy();
  });

  it('shows the general sentence for an old general code', () => {
    renderCard(refusedPr({ reason: 'GITHUB_PR_ACTION_REFUSED' }));
    expect(screen.getByText(/The automatic action was refused/)).toBeTruthy();
  });

  it('hides the refusal once a later action succeeded', () => {
    renderCard(refusedPr({ reason: 'GITHUB_PR_NOT_DEPENDABOT', at: '2026-12-01T10:00:00Z' },
      { pullRequestAction: { action: 'do-review', at: '2026-12-02T10:00:00Z' } }));
    expect(screen.queryByText(/only takes verified Dependabot pull requests/)).toBeNull();
  });
});

describe('GitHubNotificationCard merge button visibility', () => {
  const mergeablePr = (subjectStatus) => ({
    ...upstreamPr(subjectStatus),
    subjectStatus: { state: 'open', draft: false, canMerge: true, awaitingReply: false, ...subjectStatus },
    pullRequest: { number: 1701, mergeEligible: true, doReviewEligible: true, reviewEligible: false },
  });

  it('hides Merge when the PR is blocked on reviews or checks, and shows it when clean', () => {
    const { unmount } = renderCard(mergeablePr({ mergeState: 'blocked' }));
    expect(screen.getByText('Blocked: needs review or checks')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Merge: Example change' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Do:Review: Example change' })).toBeTruthy();
    unmount();
    renderCard(mergeablePr({ mergeState: 'clean' }));
    expect(screen.getByText('Ready to merge')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Merge: Example change' })).toBeTruthy();
  });
});

describe('GitHubNotificationCard keyboard focus around its forms', () => {
  const thread = {
    accountId: 'acct-a', threadId: '9', repoFullName: 'example-org/project', reason: 'comment', subjectType: 'Issue',
    title: 'Example thread', state: 'open', unread: true, decision: 'surface', updatedAt: '2026-11-06T10:00:00Z',
  };
  const agent = { lane: 'notification-resolve', refused: null, pin: null };
  const cases = [
    { opener: 'Resolve with agent: Example thread', extra: { agent }, form: ['form', { name: 'Agent for Example thread' }], first: ['combobox', { name: 'Provider' }] },
    { opener: 'Review deployment: Example thread', extra: { deployment: { name: 'Deploy' } }, form: ['group', { name: 'Review deployment for Example thread' }], first: ['checkbox', { name: /production/ }] },
    { opener: 'Claim issue: Example thread', extra: { claimIssue: 12 }, form: ['form', { name: 'Claim GitHub issue #12' }], first: ['combobox', { name: 'Provider' }] },
  ];

  it.each(cases)('moves focus into the "$opener" form and back on Cancel', async ({ opener, extra, form, first }) => {
    const user = userEvent.setup();
    renderCard({ ...thread, ...extra });
    screen.getByRole('button', { name: opener }).focus();
    await user.keyboard('{Enter}');
    const opened = screen.getByRole(...form);
    expect(opened).toHaveFocus();
    const field = await within(opened).findByRole(...first);
    await user.tab();
    expect(field).toHaveFocus();
    within(opened).getByRole('button', { name: 'Cancel' }).focus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('button', { name: opener })).toHaveFocus();
  });

  it.each(cases)('leaves focus alone when the mouse opens the "$opener" form', async ({ opener, extra, form }) => {
    const user = userEvent.setup();
    renderCard({ ...thread, ...extra });
    await user.click(screen.getByRole('button', { name: opener }));
    expect(screen.getByRole(...form)).not.toHaveFocus();
  });

  it('moves focus to the queued claim link that replaces the form', async () => {
    const user = userEvent.setup();
    vi.mocked(claimGitHubNotificationIssue).mockResolvedValue({ taskId: 'task-1' });
    renderCard({ ...thread, claimIssue: 12 });
    screen.getByRole('button', { name: 'Claim issue: Example thread' }).focus();
    await user.keyboard('{Enter}');
    screen.getByRole('button', { name: 'Queue claim' }).focus();
    await user.keyboard('{Enter}');
    expect(await screen.findByRole('link', { name: 'Claim queued' })).toHaveFocus();
  });

  it('returns focus to the suggestion button when that opened the agent form', async () => {
    const user = userEvent.setup();
    renderCard({ ...thread, agent, decision: 'suggest-review' });
    const suggestion = screen.getByRole('button', { name: 'Do:Review: Example thread' });
    suggestion.focus();
    await user.keyboard('{Enter}');
    expect(suggestion).toHaveFocus();
    await user.tab();
    const form = screen.getByRole('form', { name: 'Agent for Example thread' });
    expect(within(form).getByRole('combobox', { name: 'Provider' })).toHaveFocus();
    within(form).getByRole('button', { name: 'Cancel' }).focus();
    await user.keyboard('{Enter}');
    expect(suggestion).toHaveFocus();
  });
});
