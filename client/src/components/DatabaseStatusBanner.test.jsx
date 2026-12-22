import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react';

const getDatabaseStatus = vi.hoisted(() => vi.fn());
const invalidateReads = vi.hoisted(() => vi.fn());

vi.mock('../services/apiDatabase.js', () => ({ getDatabaseStatus }));
vi.mock('../services/apiCore.js', () => ({ invalidateReads }));

import DatabaseStatusBanner from './DatabaseStatusBanner.jsx';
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

afterEach(cleanup);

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
      recoveryCount: 1,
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
});
