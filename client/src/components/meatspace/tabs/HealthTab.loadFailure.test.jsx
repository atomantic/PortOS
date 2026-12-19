import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';

vi.mock('../../../services/apiMeatspace.js', () => ({
  getWorkouts: vi.fn(),
  addWorkout: vi.fn(),
  removeWorkout: vi.fn().mockResolvedValue({}),
}));
vi.mock('../../../services/apiHealth.js', () => ({
  getAvailableHealthMetrics: vi.fn(),
  getAppleHealthCorrelation: vi.fn(),
  getAppleHealthMetrics: vi.fn(),
  getLatestHealthMetrics: vi.fn(),
}));
vi.mock('../ActivityBloodCorrelation', () => ({ default: () => null }));

import { getWorkouts, addWorkout } from '../../../services/apiMeatspace.js';
import {
  getAvailableHealthMetrics,
  getAppleHealthCorrelation,
  getAppleHealthMetrics,
  getLatestHealthMetrics,
} from '../../../services/apiHealth.js';
import HealthTab from './HealthTab';

const renderTab = (entry = '/') => render(
  <MemoryRouter initialEntries={[entry]}>
    <HealthTab />
  </MemoryRouter>
);

beforeEach(() => {
  getWorkouts.mockResolvedValue({ workouts: [] });
  getAppleHealthCorrelation.mockResolvedValue(null);
  getAppleHealthMetrics.mockResolvedValue([]);
  getLatestHealthMetrics.mockResolvedValue({});
});
afterEach(cleanup);

describe('HealthTab metric catalog load', () => {
  it('shows a retryable notice instead of an empty-looking page when the catalog read fails', async () => {
    getAvailableHealthMetrics.mockRejectedValueOnce(new Error('boom'));
    renderTab();

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the health metric list');
    expect(screen.queryByText('Core Vitals')).toBeNull();
    expect(screen.getByRole('heading', { name: /^Workouts/ })).toBeTruthy();

    getAvailableHealthMetrics.mockResolvedValueOnce([{ name: 'heart_rate' }]);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Core Vitals')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('expands the deep-linked section once a retried catalog load succeeds', async () => {
    getAvailableHealthMetrics.mockRejectedValueOnce(new Error('boom'));
    renderTab('/?section=sleep');
    expect(await screen.findByRole('alert')).toBeTruthy();

    getAvailableHealthMetrics.mockResolvedValueOnce([{ name: 'sleep_analysis' }]);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    const heading = await screen.findByRole('heading', { level: 2, name: /Sleep/ });
    expect(await within(heading).findByRole('button', { name: /Sleep/, expanded: true })).toBeInTheDocument();
    await waitFor(() => expect(getAppleHealthMetrics).toHaveBeenCalledWith('sleep_analysis', expect.any(String), expect.any(String), expect.anything()));
  });

  it('shows no category sections and no alert for a successful empty catalog', async () => {
    getAvailableHealthMetrics.mockResolvedValue([]);
    renderTab();

    await waitFor(() => expect(getAvailableHealthMetrics).toHaveBeenCalled());
    expect(await screen.findByRole('heading', { name: /^Workouts/ })).toBeTruthy();
    expect(screen.queryByText('Core Vitals')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('keeps the workout failure notice unchanged when only workouts fail', async () => {
    getAvailableHealthMetrics.mockResolvedValue([{ name: 'heart_rate' }]);
    getWorkouts.mockRejectedValueOnce(new Error('boom'));
    renderTab();

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load workouts. Retry.');
    expect(await screen.findByText('Core Vitals')).toBeTruthy();
  });
});

describe('HealthTab workout list', () => {
  it('shows the total and reveals older workouts on demand', async () => {
    getAvailableHealthMetrics.mockResolvedValue([]);
    getWorkouts.mockResolvedValue({
      workouts: Array.from({ length: 10 }, (_, i) => ({ id: `w${i}`, date: '2026-01-01', type: `Workout ${i}` })),
    });
    renderTab();

    expect(await screen.findByRole('heading', { name: 'Workouts (10)' })).toBeTruthy();
    expect(screen.queryByText('Workout 9')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
    expect(screen.getByText('Workout 9')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull();
  });

  it('adds a workout inline and updates the list without refetching', async () => {
    getAvailableHealthMetrics.mockResolvedValue([]);
    getWorkouts.mockResolvedValue({ workouts: [] });
    addWorkout.mockResolvedValueOnce({ id: 'w-new', date: '2026-05-01', type: 'Cycling', durationMinutes: 45 });
    renderTab();

    expect(await screen.findByRole('heading', { name: 'Workouts (0)' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Add Workout/i }));
    fireEvent.change(screen.getByLabelText('Date'), { target: { value: '2026-05-01' } });
    fireEvent.change(screen.getByLabelText('Type'), { target: { value: 'Cycling' } });
    fireEvent.change(screen.getByLabelText('Duration (min)'), { target: { value: '45' } });
    fireEvent.click(screen.getByRole('button', { name: /Save Workout/i }));

    expect(await screen.findByText('Cycling')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Workouts (1)' })).toBeTruthy();
    expect(getWorkouts).toHaveBeenCalledTimes(1);
    expect(addWorkout).toHaveBeenCalledWith(
      { date: '2026-05-01', type: 'Cycling', durationMinutes: 45 },
      { silent: true }
    );
  });

  it('shows schema validation errors beside the field and keeps typed input', async () => {
    getAvailableHealthMetrics.mockResolvedValue([]);
    getWorkouts.mockResolvedValue({ workouts: [] });
    const err = new Error('Validation failed');
    err.context = { details: [{ path: 'durationMinutes', message: 'Number must be less than or equal to 1440' }] };
    addWorkout.mockRejectedValueOnce(err);
    renderTab();

    expect(await screen.findByRole('heading', { name: 'Workouts (0)' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Add Workout/i }));
    fireEvent.change(screen.getByLabelText('Type'), { target: { value: 'Run' } });
    fireEvent.change(screen.getByLabelText('Duration (min)'), { target: { value: '2000' } });
    fireEvent.click(screen.getByRole('button', { name: /Save Workout/i }));

    expect(await screen.findByText('Number must be less than or equal to 1440')).toBeTruthy();
    expect(screen.getByLabelText('Type')).toHaveValue('Run');
    expect(screen.getByLabelText('Duration (min)')).toHaveValue(2000);
  });

  it('prevents double-submit while saving a workout', async () => {
    getAvailableHealthMetrics.mockResolvedValue([]);
    getWorkouts.mockResolvedValue({ workouts: [] });
    let resolveAdd;
    addWorkout.mockReturnValueOnce(new Promise(resolve => { resolveAdd = resolve; }));
    renderTab();

    expect(await screen.findByRole('heading', { name: 'Workouts (0)' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Add Workout/i }));
    fireEvent.change(screen.getByLabelText('Type'), { target: { value: 'Yoga' } });
    const saveBtn = screen.getByRole('button', { name: /Save Workout/i });
    fireEvent.click(saveBtn);
    await waitFor(() => expect(saveBtn).toBeDisabled());
    fireEvent.click(saveBtn);
    expect(addWorkout).toHaveBeenCalledTimes(1);

    resolveAdd({ id: 'w-yoga', date: '2026-05-01', type: 'Yoga' });
    expect(await screen.findByText('Yoga')).toBeTruthy();
  });
});
