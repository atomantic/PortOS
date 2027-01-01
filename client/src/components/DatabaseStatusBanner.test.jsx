import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react';
import { MemoryRouter } from '../lib/router/index.js';

const apiDatabase = vi.hoisted(() => ({ getDatabaseConnectivity: vi.fn() }));
const invalidateReads = vi.hoisted(() => vi.fn());
const toastError = vi.hoisted(() => vi.fn());

vi.mock('./ui/Toast', () => ({ default: { error: toastError } }));
vi.mock('../services/apiDatabase.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getDatabaseConnectivity: apiDatabase.getDatabaseConnectivity,
}));
vi.mock('../services/apiCore.js', async (importOriginal) => ({
  ...(await importOriginal()),
  invalidateReads,
}));

import DatabaseStatusBanner, {
  RECOVERY_POLL_INITIAL_MS,
  RECOVERY_POLL_MAX_MS,
} from './DatabaseStatusBanner.jsx';
import {
  getDatabaseStatusSnapshot,
  reportDatabaseUnavailable,
  resetDatabaseStatus,
} from '../services/databaseStatus.js';

const { getDatabaseConnectivity } = apiDatabase;

function renderBanner() {
  return render(
    <MemoryRouter initialEntries={['/cos/dashboard']}>
      <DatabaseStatusBanner />
    </MemoryRouter>,
  );
}

const jsonResponse = (status, body) => new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json' },
});

beforeEach(() => {
  resetDatabaseStatus();
  getDatabaseConnectivity.mockReset();
  invalidateReads.mockReset();
  toastError.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  cleanup();
});

describe('DatabaseStatusBanner', () => {
  it('renders nothing while the database is available', () => {
    renderBanner();
    expect(screen.queryByTestId('database-status-banner')).toBeNull();
  });

  it('points to Database settings instead of a terminal command when unavailable', () => {
    reportDatabaseUnavailable('PostgreSQL is not reachable');
    renderBanner();

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('PostgreSQL is unreachable. Database features are paused. Open Database settings to start or repair it.');
    expect(alert.textContent).not.toContain('npm run setup:db');
    expect(screen.getByRole('link', { name: 'Database settings' })).toHaveAttribute('href', '/settings/database');
    expect(screen.getByRole('button', { name: 'Retry' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Dismiss database status banner' })).toBeVisible();
  });

  it('clears the banner and invalidates cached reads when Retry detects recovery', async () => {
    reportDatabaseUnavailable('PostgreSQL is not reachable');
    getDatabaseConnectivity.mockResolvedValueOnce({ connected: true });

    renderBanner();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    await waitFor(() => {
      expect(screen.queryByTestId('database-status-banner')).toBeNull();
    });
    expect(getDatabaseConnectivity).toHaveBeenCalledWith({ silent: true });
    expect(invalidateReads).toHaveBeenCalledWith('/');
    expect(getDatabaseStatusSnapshot()).toMatchObject({
      unavailable: false,
      dismissed: false,
    });
  });

  it('says "Still unreachable." when Retry is answered connected: false', async () => {
    reportDatabaseUnavailable('PostgreSQL is not reachable');
    getDatabaseConnectivity.mockResolvedValueOnce({ connected: false });

    renderBanner();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('Still unreachable.');
    });
    expect(invalidateReads).not.toHaveBeenCalled();
    expect(getDatabaseStatusSnapshot().unavailable).toBe(true);
  });

  it('says "Could not check the database." when the Retry check fails', async () => {
    reportDatabaseUnavailable('PostgreSQL is not reachable');
    getDatabaseConnectivity.mockRejectedValueOnce(new Error('network down'));

    renderBanner();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('Could not check the database.');
    });
    expect(screen.getByRole('alert')).not.toHaveTextContent('Still unreachable.');
    expect(getDatabaseStatusSnapshot().unavailable).toBe(true);
  });

  it('says "Could not check the database." when the answer has no boolean connected', async () => {
    reportDatabaseUnavailable('PostgreSQL is not reachable');
    getDatabaseConnectivity.mockResolvedValueOnce({});

    renderBanner();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('Could not check the database.');
    });
    expect(screen.getByRole('alert')).not.toHaveTextContent('Still unreachable.');
    expect(invalidateReads).not.toHaveBeenCalled();
  });

  it('dismisses the banner without clearing outage suppression for background requests', () => {
    reportDatabaseUnavailable('PostgreSQL is not reachable');
    renderBanner();

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss database status banner' }));
    expect(screen.queryByTestId('database-status-banner')).toBeNull();

    // Another background failure during the same outage keeps the banner dismissed.
    act(() => reportDatabaseUnavailable('PostgreSQL is not reachable'));
    expect(screen.queryByTestId('database-status-banner')).toBeNull();
  });

  it('keeps the banner and the backoff delays while the health read answers connected: false', async () => {
    vi.useFakeTimers();
    getDatabaseConnectivity
      .mockResolvedValueOnce({ connected: false })
      .mockRejectedValueOnce(new Error('network error'))
      .mockResolvedValueOnce({ connected: true });

    reportDatabaseUnavailable('PostgreSQL is not reachable');
    renderBanner();
    expect(screen.getByTestId('database-status-banner')).toBeVisible();

    // 1st poll after the initial delay (5s): still disconnected -> backs off to 10s
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RECOVERY_POLL_INITIAL_MS);
    });
    expect(getDatabaseConnectivity).toHaveBeenCalledTimes(1);
    expect(getDatabaseConnectivity).toHaveBeenLastCalledWith({ silent: true });
    expect(screen.getByTestId('database-status-banner')).toBeVisible();

    // Not yet polled after another 5s (backoff doubled to 10s)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RECOVERY_POLL_INITIAL_MS);
    });
    expect(getDatabaseConnectivity).toHaveBeenCalledTimes(1);

    // 2nd poll at +10s total: rejects -> backs off to 20s
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RECOVERY_POLL_INITIAL_MS);
    });
    expect(getDatabaseConnectivity).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('database-status-banner')).toBeVisible();

    // 3rd poll at +20s: connected -> clears banner, invalidates reads, stops polling
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RECOVERY_POLL_INITIAL_MS * 4);
    });
    expect(getDatabaseConnectivity).toHaveBeenCalledTimes(3);
    expect(invalidateReads).toHaveBeenCalledWith('/');
    expect(screen.queryByTestId('database-status-banner')).toBeNull();
    expect(getDatabaseStatusSnapshot().unavailable).toBe(false);

    // No further polls after recovery
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RECOVERY_POLL_MAX_MS * 2);
    });
    expect(getDatabaseConnectivity).toHaveBeenCalledTimes(3);
  });

  it('resets a dismissed banner when background polling detects recovery so future outages show again', async () => {
    vi.useFakeTimers();
    getDatabaseConnectivity.mockResolvedValueOnce({ connected: true });

    reportDatabaseUnavailable('PostgreSQL is not reachable');
    renderBanner();

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss database status banner' }));
    expect(screen.queryByTestId('database-status-banner')).toBeNull();
    expect(getDatabaseStatusSnapshot()).toMatchObject({ unavailable: true, dismissed: true });

    // Background poll still runs while dismissed and resets outage + dismissed flags on recovery.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RECOVERY_POLL_INITIAL_MS);
    });
    expect(getDatabaseConnectivity).toHaveBeenCalledTimes(1);
    expect(invalidateReads).toHaveBeenCalledWith('/');
    expect(getDatabaseStatusSnapshot()).toMatchObject({ unavailable: false, dismissed: false });

    // A future outage displays the banner again.
    act(() => reportDatabaseUnavailable('PostgreSQL is not reachable'));
    expect(screen.getByTestId('database-status-banner')).toBeVisible();
  });
});

describe('DatabaseStatusBanner over the real request layer', () => {
  // Drives services/apiDatabase.js and services/apiCore.js unmocked with a fake
  // fetch, so the refusal a device without host control receives is the real one.
  let fetchMock;

  beforeEach(async () => {
    const actual = await vi.importActual('../services/apiDatabase.js');
    getDatabaseConnectivity.mockImplementation(actual.getDatabaseConnectivity);
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  it('clears the banner from the health read when /api/database/status refuses this device, with no error toast', async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation(async (url) => (
      String(url).includes('/api/database/status')
        ? jsonResponse(403, { error: 'Host control requires an operator session', code: 'HOST_CONTROL_FORBIDDEN' })
        : jsonResponse(200, { database: { connected: true } })
    ));

    reportDatabaseUnavailable('PostgreSQL is not reachable');
    renderBanner();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(RECOVERY_POLL_INITIAL_MS);
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toContain('/api/system/health/details');
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/api/database/status'))).toBe(false);
    expect(toastError).not.toHaveBeenCalled();
    expect(screen.queryByTestId('database-status-banner')).toBeNull();
    expect(invalidateReads).toHaveBeenCalledWith('/');
  });

  it('keeps the banner quietly while the health read reports a database outage code', async () => {
    vi.useFakeTimers();
    fetchMock.mockResolvedValue(jsonResponse(503, { error: 'PostgreSQL is not reachable', code: 'DATABASE_UNAVAILABLE' }));

    reportDatabaseUnavailable('PostgreSQL is not reachable');
    renderBanner();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(RECOVERY_POLL_INITIAL_MS);
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(toastError).not.toHaveBeenCalled();
    expect(screen.getByTestId('database-status-banner')).toBeVisible();
    expect(invalidateReads).not.toHaveBeenCalled();
  });
});
