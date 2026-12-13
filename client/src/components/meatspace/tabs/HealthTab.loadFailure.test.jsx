import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';

vi.mock('../../../services/apiMeatspace.js', () => ({
  getWorkouts: vi.fn(),
  removeWorkout: vi.fn().mockResolvedValue({}),
}));
vi.mock('../../../services/apiHealth.js', () => ({
  getAvailableHealthMetrics: vi.fn(),
  getAppleHealthCorrelation: vi.fn(),
  getAppleHealthMetrics: vi.fn(),
  getLatestHealthMetrics: vi.fn(),
}));
vi.mock('../ActivityBloodCorrelation', () => ({ default: () => null }));

import { getWorkouts } from '../../../services/apiMeatspace.js';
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
});
