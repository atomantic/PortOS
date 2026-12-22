import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  DATABASE_RECOVERED_EVENT,
  dismissDatabaseBanner,
  getDatabaseStatusSnapshot,
  isDatabaseUnavailable,
  reportDatabaseAvailable,
  reportDatabaseUnavailable,
  resetDatabaseStatus,
  setDatabaseChecking,
  subscribeDatabaseStatus,
} from './databaseStatus.js';

beforeEach(() => {
  resetDatabaseStatus();
});

describe('databaseStatus store', () => {
  it('starts available and marks unavailable when reported', () => {
    expect(isDatabaseUnavailable()).toBe(false);
    expect(getDatabaseStatusSnapshot()).toMatchObject({
      unavailable: false,
      dismissed: false,
      checking: false,
      recoveryCount: 0,
    });

    const listener = vi.fn();
    const unsub = subscribeDatabaseStatus(listener);

    reportDatabaseUnavailable('PostgreSQL is not reachable');
    expect(isDatabaseUnavailable()).toBe(true);
    expect(getDatabaseStatusSnapshot()).toMatchObject({
      unavailable: true,
      dismissed: false,
      message: 'PostgreSQL is not reachable',
    });
    expect(listener).toHaveBeenCalledTimes(1);

    // Repeating the same outage report is a no-op notification.
    reportDatabaseUnavailable('PostgreSQL is not reachable');
    expect(listener).toHaveBeenCalledTimes(1);

    unsub();
  });

  it('keeps the banner dismissed during the same outage and resets on recovery', () => {
    reportDatabaseUnavailable('PostgreSQL is not reachable');
    dismissDatabaseBanner();
    expect(getDatabaseStatusSnapshot().dismissed).toBe(true);

    // Further background failures during the same outage must not re-open it.
    reportDatabaseUnavailable('PostgreSQL is not reachable');
    expect(getDatabaseStatusSnapshot().dismissed).toBe(true);

    const recovered = vi.fn();
    window.addEventListener(DATABASE_RECOVERED_EVENT, recovered);
    try {
      setDatabaseChecking(true);
      reportDatabaseAvailable();
      expect(getDatabaseStatusSnapshot()).toMatchObject({
        unavailable: false,
        dismissed: false,
        checking: false,
        message: null,
        recoveryCount: 1,
      });
      expect(recovered).toHaveBeenCalledTimes(1);

      // A new outage later shows the banner again.
      reportDatabaseUnavailable('PostgreSQL is not reachable');
      expect(getDatabaseStatusSnapshot().dismissed).toBe(false);
    } finally {
      window.removeEventListener(DATABASE_RECOVERED_EVENT, recovered);
    }
  });
});
