import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';

vi.mock('../../services/apiGithub.js', () => ({
  actOnGitHubNotificationPullRequest: vi.fn(),
  applyGitHubNotificationAction: vi.fn(),
  resolveGitHubNotificationWithAgent: vi.fn(),
}));
vi.mock('../../hooks/useCosTaskUpdates', () => ({ useCosTaskUpdates: () => {} }));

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
