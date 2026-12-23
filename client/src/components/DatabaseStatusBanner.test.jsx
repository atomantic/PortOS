import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react';

const getDatabaseStatus = vi.hoisted(() => vi.fn());
const invalidateReads = vi.hoisted(() => vi.fn());

vi.mock('../services/apiDatabase.js', () => ({ getDatabaseStatus }));
vi.mock('../services/apiCore.js', () => ({ invalidateReads }));

import DatabaseStatusBanner, {
  RECOVERY_POLL_INITIAL_MS,
  RECOVERY_POLL_MAX_MS,
} from './DatabaseStatusBanner.jsx';
import {
  getDatabaseStatusSnapshot,
  reportDatabaseUnavailable,
  resetDatabaseStatus,
} from '../services/databaseStatus.js';

beforeEach(() => {
  resetDatabaseStatus();
  getDatabaseStatus.mockReset();
  invalidateReads.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

describe('DatabaseStatusBanner', () => {
  it('renders nothing while the database is available', () => {
    render(<DatabaseStatusBanner />);
    expect(screen.queryByTestId('database-status-banner')).toBeNull();
  });

  it('shows inline guidance with npm run setup:db, Retry, and Dismiss when unavailable', () => {
    reportDatabaseUnavailable('PostgreSQL is not reachable');
    render(<DatabaseStatusBanner />);

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('PostgreSQL is unreachable');
    expect(alert).toHaveTextContent('npm run setup:db');
    expect(screen.getByRole('button', { name: 'Retry' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Dismiss database status banner' })).toBeVisible();
  });

  it('clears the banner and invalidates cached reads when Retry detects recovery', async () => {
    reportDatabaseUnavailable('PostgreSQL is not reachable');
    getDatabaseStatus.mockResolvedValueOnce({ mode: 'native', connected: true });

    render(<DatabaseStatusBanner />);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    await waitFor(() => {
      expect(screen.queryByTestId('database-status-banner')).toBeNull();
    });
    expect(getDatabaseStatus).toHaveBeenCalledWith({ silent: true });
    expect(invalidateReads).toHaveBeenCalledWith('/');
    expect(getDatabaseStatusSnapshot()).toMatchObject({
      unavailable: false,
      dismissed: false,
    });
  });

  it('keeps the banner visible with inline feedback when PostgreSQL is still unreachable', async () => {
    reportDatabaseUnavailable('PostgreSQL is not reachable');
    getDatabaseStatus.mockResolvedValueOnce({ mode: 'native', connected: false });

    render(<DatabaseStatusBanner />);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('Still unreachable.');
    });
    expect(invalidateReads).not.toHaveBeenCalled();
    expect(getDatabaseStatusSnapshot().unavailable).toBe(true);
  });

  it('dismisses the banner without clearing outage suppression for background requests', () => {
    reportDatabaseUnavailable('PostgreSQL is not reachable');
    render(<DatabaseStatusBanner />);

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss database status banner' }));
    expect(screen.queryByTestId('database-status-banner')).toBeNull();

    // Another background failure during the same outage keeps the banner dismissed.
    act(() => reportDatabaseUnavailable('PostgreSQL is not reachable'));
    expect(screen.queryByTestId('database-status-banner')).toBeNull();
  });

  it('polls with backoff while unavailable and auto-clears the banner on recovery', async () => {
    vi.useFakeTimers();
    getDatabaseStatus
      .mockResolvedValueOnce({ mode: 'native', connected: false })
      .mockRejectedValueOnce(new Error('network error'))
      .mockResolvedValueOnce({ mode: 'native', connected: true });

    reportDatabaseUnavailable('PostgreSQL is not reachable');
    render(<DatabaseStatusBanner />);
    expect(screen.getByTestId('database-status-banner')).toBeVisible();

    // 1st poll after initial delay (5s): still disconnected -> backs off to 10s
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RECOVERY_POLL_INITIAL_MS);
    });
    expect(getDatabaseStatus).toHaveBeenCalledTimes(1);
    expect(getDatabaseStatus).toHaveBeenLastCalledWith({ silent: true });
    expect(screen.getByTestId('database-status-banner')).toBeVisible();

    // Not yet polled after another 5s (backoff doubled to 10s)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RECOVERY_POLL_INITIAL_MS);
    });
    expect(getDatabaseStatus).toHaveBeenCalledTimes(1);

    // 2nd poll at +10s total: rejects -> backs off to 20s
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RECOVERY_POLL_INITIAL_MS);
    });
    expect(getDatabaseStatus).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('database-status-banner')).toBeVisible();

    // 3rd poll at +20s: connected -> clears banner, invalidates reads, stops polling
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RECOVERY_POLL_INITIAL_MS * 4);
    });
    expect(getDatabaseStatus).toHaveBeenCalledTimes(3);
    expect(invalidateReads).toHaveBeenCalledWith('/');
    expect(screen.queryByTestId('database-status-banner')).toBeNull();
    expect(getDatabaseStatusSnapshot().unavailable).toBe(false);

    // No further polls after recovery
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RECOVERY_POLL_MAX_MS * 2);
    });
    expect(getDatabaseStatus).toHaveBeenCalledTimes(3);
  });

  it('resets a dismissed banner when background polling detects recovery so future outages show again', async () => {
    vi.useFakeTimers();
    getDatabaseStatus.mockResolvedValueOnce({ mode: 'native', connected: true });

    reportDatabaseUnavailable('PostgreSQL is not reachable');
    render(<DatabaseStatusBanner />);

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss database status banner' }));
    expect(screen.queryByTestId('database-status-banner')).toBeNull();
    expect(getDatabaseStatusSnapshot()).toMatchObject({ unavailable: true, dismissed: true });

    // Background poll still runs while dismissed and resets outage + dismissed flags on recovery.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RECOVERY_POLL_INITIAL_MS);
    });
    expect(getDatabaseStatus).toHaveBeenCalledTimes(1);
    expect(invalidateReads).toHaveBeenCalledWith('/');
    expect(getDatabaseStatusSnapshot()).toMatchObject({ unavailable: false, dismissed: false });

    // A future outage displays the banner again.
    act(() => reportDatabaseUnavailable('PostgreSQL is not reachable'));
    expect(screen.getByTestId('database-status-banner')).toBeVisible();
  });
});
