import { beforeEach, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { cancelPostReminder, getPostReminders, schedulePostReminder } from '../../../services/apiMusicVideoPublishing.js';
import PostReminder from './PostReminder.jsx';

vi.mock('../../../services/apiMusicVideoPublishing.js', () => ({
  getPostReminders: vi.fn(async () => ({ actions: [] })),
  schedulePostReminder: vi.fn(async plan => ({ created: plan.steps })),
  cancelPostReminder: vi.fn(async planKey => ({ planKey, cancelled: 1 })),
}));

const PROJECT = { id: 'mp-example', name: 'Example', source: { timelineId: 'cut' } };
const ENTRY = { target: 'x', label: 'X' };

beforeEach(() => {
  vi.clearAllMocks();
  getPostReminders.mockImplementation(async () => ({ actions: [] }));
  schedulePostReminder.mockImplementation(async plan => ({ created: plan.steps }));
  cancelPostReminder.mockImplementation(async planKey => ({ planKey, cancelled: 1 }));
});

it('saves a local reminder for this render and replaces it on reschedule', async () => {
  render(<PostReminder project={PROJECT} entry={ENTRY} />);
  await act(async () => { fireEvent.click(screen.getByText('Set posting reminder')); });
  const input = screen.getByLabelText(/^X ·/);
  const save = screen.getByRole('button', { name: 'Save reminder' });
  fireEvent.change(input, { target: { value: '2000-01-01T09:30' } });
  await waitFor(() => expect(save).toBeEnabled());
  fireEvent.click(save);
  expect(screen.getByRole('alert')).toHaveTextContent('future time');
  expect(schedulePostReminder).not.toHaveBeenCalled();
  fireEvent.change(input, { target: { value: '2099-01-01T09:30' } });
  fireEvent.click(save);
  const reschedule = await screen.findByRole('button', { name: 'Reschedule reminder' });
  const plan = schedulePostReminder.mock.calls[0][0];
  expect(plan.steps[0].dueAt).toBe(new Date(2099, 0, 1, 9, 30).toISOString());
  expect(plan.steps[0].links[0].url).toContain('/media/publish/mp-example');
  fireEvent.change(input, { target: { value: '2099-01-01T10:00' } });
  fireEvent.click(reschedule);
  await screen.findByRole('button', { name: 'Reschedule reminder' });
  expect(schedulePostReminder.mock.calls[1][0].planKey).toBe(plan.planKey);
});

it('loads an active reminder on mount so the collapsed summary shows its date', async () => {
  const dueAt = new Date(2099, 5, 15, 14, 30).toISOString();
  getPostReminders.mockResolvedValueOnce({ actions: [{ id: 't1', dueAt }] });
  const { container } = render(<PostReminder project={PROJECT} entry={ENTRY} />);
  const details = container.querySelector('details');
  expect(details).not.toHaveAttribute('open');
  expect(await screen.findByText(/^Reminder · /)).toBeInTheDocument();
  expect(getPostReminders).toHaveBeenCalledTimes(1);
});

it('shows loading feedback while initial reminder data is pending instead of flashing Save reminder', async () => {
  let resolveFetch;
  getPostReminders.mockImplementationOnce(() => new Promise(resolve => { resolveFetch = resolve; }));
  render(<PostReminder project={PROJECT} entry={ENTRY} />);
  fireEvent.click(screen.getByText('Set posting reminder'));
  await waitFor(() => expect(getPostReminders).toHaveBeenCalledTimes(1));
  expect(screen.getByRole('status')).toHaveTextContent('Loading reminder…');
  expect(screen.queryByRole('button', { name: 'Save reminder' })).toBeNull();
  const dueAt = new Date(2099, 5, 15, 14, 30).toISOString();
  await act(async () => { resolveFetch({ actions: [{ id: 't1', dueAt }] }); });
  expect(screen.getByRole('button', { name: 'Reschedule reminder' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Cancel reminder' })).toBeInTheDocument();
});

it('cancels a scheduled reminder and surfaces cancel errors in the alert', async () => {
  const dueAt = new Date(2099, 5, 15, 14, 30).toISOString();
  getPostReminders.mockResolvedValueOnce({ actions: [{ id: 't1', dueAt }] });
  cancelPostReminder.mockRejectedValueOnce(new Error('network error'));
  render(<PostReminder project={PROJECT} entry={ENTRY} />);
  await screen.findByText(/^Reminder · /);
  fireEvent.click(screen.getByText(/^Reminder · /));
  const cancelBtn = screen.getByRole('button', { name: 'Cancel reminder' });
  fireEvent.click(cancelBtn);
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not cancel the reminder');
  expect(screen.getByRole('button', { name: 'Cancel reminder' })).toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: 'Cancel reminder' }));
  await screen.findByRole('button', { name: 'Save reminder' });
  expect(cancelPostReminder).toHaveBeenCalledTimes(2);
  expect(cancelPostReminder.mock.calls[0][0]).toMatch(/^post-x-mpexample-/);
  expect(screen.queryByRole('button', { name: 'Cancel reminder' })).toBeNull();
  expect(screen.getByText('Set posting reminder')).toBeInTheDocument();
});

it('reconciles with a concurrent peer reschedule after cancelling', async () => {
  const originalDue = new Date(2099, 5, 15, 14, 30).toISOString();
  const peerDue = new Date(2099, 6, 20, 16, 0).toISOString();
  getPostReminders
    .mockResolvedValueOnce({ actions: [{ id: 't1', dueAt: originalDue }] })
    .mockResolvedValueOnce({ actions: [{ id: 't2', dueAt: peerDue }] });
  render(<PostReminder project={PROJECT} entry={ENTRY} />);
  await screen.findByText(/^Reminder · /);
  fireEvent.click(screen.getByText(/^Reminder · /));
  fireEvent.click(screen.getByRole('button', { name: 'Cancel reminder' }));
  await waitFor(() => expect(getPostReminders).toHaveBeenCalledTimes(2));
  expect(await screen.findByRole('button', { name: 'Reschedule reminder' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Cancel reminder' })).toBeInTheDocument();
});
