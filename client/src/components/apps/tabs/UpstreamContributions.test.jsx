import { beforeEach, expect, it, vi } from 'vitest';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from '../../../lib/router/index.js';
import UpstreamContributions from './UpstreamContributions';
import { followUpAppUpstreamContribution, getAppUpstreamContributions } from '../../../services/apiApps.js';

vi.mock('../../../services/apiApps.js', () => ({ getAppUpstreamContributions: vi.fn(), followUpAppUpstreamContribution: vi.fn() }));
const payload = (contributions, nextCursor = null, extra = {}) => ({
  enabled: true, origin: 'example/fork', upstream: 'upstream/widget', originRepo: 'github.com/example/fork', upstreamRepo: 'github.com/upstream/widget', originRepositoryId: 1, upstreamRepositoryId: 2, contributions, nextCursor, ...extra,
});
const row = (number, extra = {}) => ({
  number, title: 'Fix widget', url: `https://github.com/upstream/widget/pull/${number}`, state: 'open',
  isDraft: false, headBranch: 'fix', baseBranch: 'main', reviewDecision: 'CHANGES_REQUESTED', checkState: 'FAILURE',
  updatedAt: '2026-10-01T12:00:00Z', ...extra,
});

function LocationProbe() {
  const { pathname, search } = useLocation();
  return <output data-testid="location">{pathname}{search}</output>;
}

function renderContributions(appId = 'example') {
  return render(
    <MemoryRouter initialEntries={[`/apps/${appId}/pull-requests`]}>
      <LocationProbe />
      <Routes>
        <Route path="/apps/:appId/pull-requests" element={<UpstreamContributions appId={appId} />} />
        <Route path="/cos/tasks" element={<div>CoS Tasks Destination</div>} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => vi.resetAllMocks());

it('reserves layout and announces loading while discovering upstream contributions', async () => {
  let finish;
  getAppUpstreamContributions.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  renderContributions();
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
  renderContributions();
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
  renderContributions();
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

it('queues only an eligible upstream PR at its displayed exact head and navigates to the created task via client router', async () => {
  const headSha = 'a'.repeat(40);
  getAppUpstreamContributions.mockResolvedValue(payload([
    row(1, { headSha, followUpEligible: true }),
    row(2, { state: 'merged', headSha, followUpEligible: false }),
  ]));
  followUpAppUpstreamContribution.mockResolvedValue({ task: { id: 'task-1' }, started: true });
  renderContributions();
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: 'Follow up on fork' }));
  expect(followUpAppUpstreamContribution).toHaveBeenCalledExactlyOnceWith('example', 1, { headSha, headBranch: 'fix', baseBranch: 'main', originRepo: 'github.com/example/fork', upstreamRepo: 'github.com/upstream/widget', originRepositoryId: 1, upstreamRepositoryId: 2 });
  const taskLink = await screen.findByRole('link', { name: 'View follow-up task' });
  expect(taskLink).toHaveAttribute('href', '/cos/tasks?task=task-1&source=user');
  expect(screen.queryByRole('button', { name: 'Follow up on fork' })).toBeNull();

  await user.click(taskLink);
  expect(await screen.findByText('CoS Tasks Destination')).toBeInTheDocument();
  expect(screen.getByTestId('location')).toHaveTextContent('/cos/tasks?task=task-1&source=user');
});

it('keeps rows and queued follow-up links visible during refresh and clears links only when head commit or topology changes', async () => {
  const sha1 = 'a'.repeat(40);
  const sha2 = 'b'.repeat(40);
  let resolveRefresh;
  getAppUpstreamContributions
    .mockResolvedValueOnce(payload([row(1, { headSha: sha1, followUpEligible: true })]))
    .mockImplementationOnce(() => new Promise(resolve => { resolveRefresh = resolve; }))
    .mockResolvedValueOnce(payload([row(1, { headSha: sha2, followUpEligible: true })]))
    .mockResolvedValueOnce(payload([row(1, { headSha: sha2, followUpEligible: true })], null, { upstream: 'other/widget', upstreamRepositoryId: 99 }));
  followUpAppUpstreamContribution
    .mockResolvedValueOnce({ task: { id: 'task-1' }, started: true })
    .mockResolvedValueOnce({ task: { id: 'task-2' }, started: true });

  renderContributions();
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: 'Follow up on fork' }));
  expect(await screen.findByRole('link', { name: 'View follow-up task' })).toHaveAttribute('href', '/cos/tasks?task=task-1&source=user');

  await user.click(screen.getByRole('button', { name: 'Refresh' }));
  const refreshingBtn = screen.getByRole('button', { name: 'Refreshing…' });
  expect(refreshingBtn).toBeDisabled();
  expect(refreshingBtn).toHaveAttribute('aria-busy', 'true');
  expect(screen.queryByRole('status', { name: 'Loading upstream contributions' })).toBeNull();
  expect(screen.getByRole('link', { name: '#1 Fix widget' })).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'View follow-up task' })).toHaveAttribute('href', '/cos/tasks?task=task-1&source=user');

  resolveRefresh(payload([row(1, { headSha: sha1, checkState: 'SUCCESS', followUpEligible: true })]));
  expect(await screen.findByText('Checks passed')).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'View follow-up task' })).toHaveAttribute('href', '/cos/tasks?task=task-1&source=user');

  await user.click(screen.getByRole('button', { name: 'Refresh' }));
  expect(await screen.findByRole('button', { name: 'Follow up on fork' })).toBeInTheDocument();
  expect(screen.queryByRole('link', { name: 'View follow-up task' })).toBeNull();

  await user.click(screen.getByRole('button', { name: 'Follow up on fork' }));
  expect(await screen.findByRole('link', { name: 'View follow-up task' })).toHaveAttribute('href', '/cos/tasks?task=task-2&source=user');

  await user.click(screen.getByRole('button', { name: 'Refresh' }));
  expect(await screen.findByText('example/fork → other/widget')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Follow up on fork' })).toBeInTheDocument();
  expect(screen.queryByRole('link', { name: 'View follow-up task' })).toBeNull();
});

it('shows an inline warning alert with Retry above the existing snapshot when refresh fails and recovers on Retry', async () => {
  const headSha = 'a'.repeat(40);
  getAppUpstreamContributions
    .mockResolvedValueOnce(payload([row(1, { headSha, followUpEligible: true })]))
    .mockRejectedValueOnce(new Error('GitHub rate limited'))
    .mockResolvedValueOnce(payload([row(1, { headSha, checkState: 'SUCCESS', followUpEligible: true })]));
  followUpAppUpstreamContribution.mockResolvedValue({ task: { id: 'task-1' }, started: true });

  renderContributions();
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: 'Follow up on fork' }));
  expect(await screen.findByRole('link', { name: 'View follow-up task' })).toBeInTheDocument();

  await user.click(screen.getByRole('button', { name: 'Refresh' }));
  const alert = await screen.findByRole('alert');
  expect(alert).toHaveTextContent('GitHub rate limited — showing the last loaded snapshot.');
  expect(screen.getByRole('link', { name: '#1 Fix widget' })).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'View follow-up task' })).toHaveAttribute('href', '/cos/tasks?task=task-1&source=user');

  await user.click(within(alert).getByRole('button', { name: 'Retry' }));
  expect(await screen.findByText('Checks passed')).toBeInTheDocument();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByRole('link', { name: 'View follow-up task' })).toHaveAttribute('href', '/cos/tasks?task=task-1&source=user');
});

it('ignores stale follow-up receipts and errors when a refresh with a new head settles in the same React batch', async () => {
  const sha1 = 'a'.repeat(40);
  const sha2 = 'b'.repeat(40);
  const sha3 = 'c'.repeat(40);
  let resolveRefresh1;
  let resolveFollowUp1;
  let resolveRefresh2;
  let rejectFollowUp2;

  getAppUpstreamContributions
    .mockResolvedValueOnce(payload([row(1, { title: 'Head A', headSha: sha1, followUpEligible: true })]))
    .mockImplementationOnce(() => new Promise(resolve => { resolveRefresh1 = resolve; }))
    .mockImplementationOnce(() => new Promise(resolve => { resolveRefresh2 = resolve; }));
  followUpAppUpstreamContribution
    .mockImplementationOnce(() => new Promise(resolve => { resolveFollowUp1 = resolve; }))
    .mockImplementationOnce(() => new Promise((_, reject) => { rejectFollowUp2 = reject; }));

  renderContributions();
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: 'Follow up on fork' }));
  expect(screen.getByRole('button', { name: 'Queuing…' })).toBeDisabled();

  await user.click(screen.getByRole('button', { name: 'Refresh' }));
  await act(async () => {
    resolveRefresh1(payload([row(1, { title: 'Head B', headSha: sha2, followUpEligible: true })]));
    resolveFollowUp1({ task: { id: 'old-head-task' }, started: true });
  });

  expect(screen.getByRole('link', { name: '#1 Head B' })).toBeInTheDocument();
  expect(screen.queryByRole('link', { name: 'View follow-up task' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Follow up on fork' })).toBeEnabled();

  await user.click(screen.getByRole('button', { name: 'Follow up on fork' }));
  expect(screen.getByRole('button', { name: 'Queuing…' })).toBeDisabled();

  await user.click(screen.getByRole('button', { name: 'Refresh' }));
  await act(async () => {
    resolveRefresh2(payload([row(1, { title: 'Head C', headSha: sha3, followUpEligible: true })]));
    rejectFollowUp2(new Error('Old head failed'));
  });

  expect(screen.getByRole('link', { name: '#1 Head C' })).toBeInTheDocument();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.queryByRole('link', { name: 'View follow-up task' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Follow up on fork' })).toBeEnabled();
});
