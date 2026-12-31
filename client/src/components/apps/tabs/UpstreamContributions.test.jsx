import { beforeEach, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import UpstreamContributions from './UpstreamContributions';
import { followUpAppUpstreamContribution, getAppUpstreamContributions } from '../../../services/apiApps.js';

vi.mock('../../../services/apiApps.js', () => ({ getAppUpstreamContributions: vi.fn(), followUpAppUpstreamContribution: vi.fn() }));
const payload = (contributions, nextCursor = null) => ({
  enabled: true, origin: 'example/fork', upstream: 'upstream/widget', originRepo: 'github.com/example/fork', upstreamRepo: 'github.com/upstream/widget', originRepositoryId: 1, upstreamRepositoryId: 2, contributions, nextCursor,
});
const row = (number, extra = {}) => ({
  number, title: 'Fix widget', url: `https://github.com/upstream/widget/pull/${number}`, state: 'open',
  isDraft: false, headBranch: 'fix', baseBranch: 'main', reviewDecision: 'CHANGES_REQUESTED', checkState: 'FAILURE',
  updatedAt: '2026-10-01T12:00:00Z', ...extra,
});
beforeEach(() => vi.resetAllMocks());

it('reserves layout and announces loading while discovering upstream contributions', async () => {
  let finish;
  getAppUpstreamContributions.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  render(<UpstreamContributions appId="example" />);
  expect(await screen.findByRole('status', { name: 'Loading upstream contributions' })).toHaveAttribute('aria-busy', 'true');
  finish(payload([]));
  await screen.findByText('No contributions found in the scanned upstream history.');
  expect(screen.queryByRole('status', { name: 'Loading upstream contributions' })).toBeNull();
});

it('shows review/check, draft and historical states with upstream links but no merge action', async () => {
  getAppUpstreamContributions.mockResolvedValue(payload([
    row(1), row(2, { isDraft: true }), row(3, { state: 'merged' }), row(4, { state: 'closed' }),
    row(5, { reviewDecision: 'REVIEW_REQUIRED', checkState: 'PENDING' }),
  ]));
  render(<UpstreamContributions appId="example" />);
  const list = await screen.findByRole('list');
  expect(within(list).getByRole('link', { name: '#1 Fix widget' })).toHaveAttribute('href', 'https://github.com/upstream/widget/pull/1');
  expect(within(list).getByText('Changes requested')).toBeInTheDocument();
  expect(within(list).getByText('Awaiting maintainer review')).toBeInTheDocument();
  expect(within(list).getByText('Checks pending')).toBeInTheDocument();
  expect(within(list).getByText('Merged')).toBeInTheDocument();
  expect(within(list).getByText('Closed')).toBeInTheDocument();
  expect(within(list).getByText('Draft')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /merge|review|resolve/i })).toBeNull();
});

it('allows more history even on an empty filtered page, retries failure and deduplicates matching rows', async () => {
  getAppUpstreamContributions.mockResolvedValueOnce(payload([], 'first'))
    .mockRejectedValueOnce(new Error('Could not connect'))
    .mockResolvedValueOnce(payload([row(1)], 'second'))
    .mockResolvedValueOnce(payload([row(1, { state: 'merged' }), row(2)]));
  render(<UpstreamContributions appId="example" />);
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: 'Load more upstream history' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not connect');
  await user.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByRole('link', { name: '#1 Fix widget' })).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Load more upstream history' }));
  expect(await screen.findByRole('link', { name: '#2 Fix widget' })).toBeInTheDocument();
  expect(screen.getAllByRole('link', { name: '#1 Fix widget' })).toHaveLength(1);
  expect(screen.getByText('Merged')).toBeInTheDocument();
  expect(getAppUpstreamContributions.mock.calls.map(call => call[1])).toEqual([null, 'first', 'first', 'second']);
});

it('queues only an eligible upstream PR at its displayed exact head and links to the created task', async () => {
  const headSha = 'a'.repeat(40);
  getAppUpstreamContributions.mockResolvedValue(payload([
    row(1, { headSha, followUpEligible: true }),
    row(2, { state: 'merged', headSha, followUpEligible: false }),
  ]));
  followUpAppUpstreamContribution.mockResolvedValue({ task: { id: 'task-1' }, started: true });
  render(<UpstreamContributions appId="example" />);
  await userEvent.click(await screen.findByRole('button', { name: 'Follow up on fork' }));
  expect(followUpAppUpstreamContribution).toHaveBeenCalledExactlyOnceWith('example', 1, { headSha, headBranch: 'fix', baseBranch: 'main', originRepo: 'github.com/example/fork', upstreamRepo: 'github.com/upstream/widget', originRepositoryId: 1, upstreamRepositoryId: 2 });
  expect(await screen.findByRole('link', { name: 'View follow-up task' })).toHaveAttribute('href', '/cos/tasks?task=task-1&source=user');
  expect(screen.queryByRole('button', { name: 'Follow up on fork' })).toBeNull();
});
