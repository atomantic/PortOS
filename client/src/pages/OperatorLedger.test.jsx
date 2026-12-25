import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { getUserActions } from '../services/apiRuns.js';
import OperatorLedger from './OperatorLedger';

vi.mock('../services/apiRuns.js', () => ({ getUserActions: vi.fn() }));

const happenedAt = '2026-03-01T12:00:00Z';
const dateWindow = { from: '2026-02-22T13:00:00Z', to: '2026-03-01T13:00:00Z' };
const action = {
  id: 'event-1', type: 'project.update', actor: 'operator', success: true, happenedAt,
  targetName: 'Rough cut', target: 'project-1', summary: 'Updated the timeline', payload: { revision: 2 },
};

beforeEach(() => vi.resetAllMocks());

it('applies draft filters on submit and displays a filtered empty result', async () => {
  getUserActions.mockResolvedValueOnce({
    events: [action], filterOptions: { types: [action.type], actors: [action.actor] },
  }).mockResolvedValueOnce({ events: [] });
  render(<OperatorLedger />);

  await screen.findByText('Rough cut');
  fireEvent.change(screen.getByLabelText('Action type'), { target: { value: action.type } });
  fireEvent.change(screen.getByLabelText('Actor'), { target: { value: action.actor } });
  fireEvent.change(screen.getByLabelText('Outcome'), { target: { value: 'false' } });
  fireEvent.change(screen.getByLabelText('Target ID'), { target: { value: '  project-1  ' } });
  fireEvent.change(screen.getByLabelText('Date range'), { target: { value: '7d' } });
  expect(getUserActions).toHaveBeenCalledOnce();

  fireEvent.click(screen.getByRole('button', { name: 'Apply filters' }));
  expect(await screen.findByText('No operator actions match these filters.')).toBeVisible();
  expect(getUserActions).toHaveBeenLastCalledWith({
    type: action.type, actor: action.actor, success: 'false', target: 'project-1', range: '7d', limit: 50, offset: 0,
  }, { signal: expect.any(AbortSignal), silent: true });
});

it('keeps displayed details when pagination fails and retries the original time window', async () => {
  const firstPage = Array.from({ length: 50 }, (_, index) => ({
    ...action, id: `page-one-${index}`, targetName: `Cut ${index + 1}`,
  }));
  getUserActions.mockResolvedValueOnce({ events: firstPage, dateWindow })
    .mockRejectedValueOnce(new Error('Network interrupted')).mockResolvedValueOnce({
      events: [{ ...action, targetName: 'The next cut' }],
    });
  render(<OperatorLedger />);

  const more = await screen.findByRole('button', { name: 'Load more' });
  const details = screen.getByRole('button', { name: /details for project.update on Cut 1 at/i });
  expect(details).toHaveTextContent('Details');
  fireEvent.click(details);
  expect(details).toHaveTextContent('Hide details');
  expect(details).toHaveAttribute('aria-label', expect.stringMatching(/^Details for project\.update on Cut 1 at/));
  expect(details).toHaveAttribute('aria-expanded', 'true');
  expect(screen.getByText(/"revision": 2/)).toBeVisible();
  fireEvent.click(more);
  const retry = await screen.findByRole('button', { name: 'Retry' });
  expect(screen.getByText(/"revision": 2/)).toBeVisible();
  fireEvent.click(retry);

  expect(await screen.findByText('The next cut')).toBeVisible();
  expect(screen.getByText('Cut 1')).toBeVisible();
  for (const [query] of getUserActions.mock.calls.slice(1)) {
    expect(query).toMatchObject({ ...dateWindow, offset: 50, limit: 50 });
    expect(query).not.toHaveProperty('range');
  }
  expect(getUserActions).toHaveBeenCalledTimes(3);
  expect(screen.queryByRole('button', { name: 'Load more' })).not.toBeInTheDocument();
});

it('shows Retry for an invalid first response and distinguishes a successful empty ledger', async () => {
  getUserActions.mockResolvedValueOnce({ events: null }).mockResolvedValueOnce({ events: [] });
  render(<OperatorLedger />);
  expect(await screen.findByText('Could not load operator actions.')).toBeVisible();
  expect(screen.queryByText('No operator actions recorded yet')).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByText('No operator actions recorded yet')).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Reset' })).not.toBeInTheDocument();
});

it('resets draft and applied filters, and uses the primary action only while the draft differs', async () => {
  getUserActions
    .mockResolvedValueOnce({
      events: [action], filterOptions: { types: [action.type], actors: [action.actor] },
    })
    .mockResolvedValueOnce({ events: [] })
    .mockResolvedValueOnce({
      events: [action], filterOptions: { types: [action.type], actors: [action.actor] },
    });
  render(<OperatorLedger />);

  await screen.findByText('Rough cut');
  const apply = screen.getByRole('button', { name: 'Apply filters' });
  expect(apply).not.toHaveClass('port-btn-primary');
  expect(screen.queryByRole('button', { name: 'Reset' })).not.toBeInTheDocument();

  fireEvent.change(screen.getByLabelText('Action type'), { target: { value: action.type } });
  expect(apply).toHaveClass('port-btn-primary');
  fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
  expect(screen.getByLabelText('Action type')).toHaveValue('');
  expect(apply).not.toHaveClass('port-btn-primary');
  expect(getUserActions).toHaveBeenCalledOnce();

  fireEvent.change(screen.getByLabelText('Target ID'), { target: { value: '  project-1  ' } });
  expect(apply).toHaveClass('port-btn-primary');
  fireEvent.click(apply);
  expect(await screen.findByText('No operator actions match these filters.')).toBeVisible();
  expect(apply).not.toHaveClass('port-btn-primary');
  expect(screen.getAllByRole('button', { name: 'Reset' })).toHaveLength(2);

  fireEvent.click(screen.getAllByRole('button', { name: 'Reset' })[1]);
  expect(await screen.findByText('Rough cut')).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Reset' })).not.toBeInTheDocument();
  expect(screen.queryByText('No operator actions match these filters.')).not.toBeInTheDocument();
  expect(getUserActions).toHaveBeenLastCalledWith({
    type: '', actor: '', success: '', target: '', range: 'all', limit: 50, offset: 0,
  }, { signal: expect.any(AbortSignal), silent: true });
});
