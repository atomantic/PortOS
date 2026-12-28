import { expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { schedulePostReminder } from '../../../services/apiMusicVideoPublishing.js';
import PostReminder from './PostReminder.jsx';

vi.mock('../../../services/apiMusicVideoPublishing.js', () => ({
  getPostReminders: async () => ({ actions: [] }),
  schedulePostReminder: vi.fn(async plan => ({ created: plan.steps })),
}));

it('saves a local reminder for this render and replaces it on reschedule', async () => {
  render(<PostReminder project={{ id: 'mp-example', name: 'Example', source: { timelineId: 'cut' } }} entry={{ target: 'x', label: 'X' }} />);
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
