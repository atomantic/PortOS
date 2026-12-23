// Inline top banner shown when PostgreSQL is unreachable, replacing stacked DB error toasts.

import { useEffect, useState, useSyncExternalStore } from 'react';
import { AlertTriangle, X } from './icons';
import { invalidateReads } from '../services/apiCore.js';
import { getDatabaseStatus } from '../services/apiDatabase.js';
import {
  dismissDatabaseBanner,
  getDatabaseStatusSnapshot,
  reportDatabaseAvailable,
  setDatabaseChecking,
  subscribeDatabaseStatus,
} from '../services/databaseStatus.js';
import Banner from './ui/Banner';

export const RECOVERY_POLL_INITIAL_MS = 5_000;
export const RECOVERY_POLL_MAX_MS = 30_000;

export default function DatabaseStatusBanner() {
  const { unavailable, dismissed, checking } = useSyncExternalStore(
    subscribeDatabaseStatus,
    getDatabaseStatusSnapshot,
    getDatabaseStatusSnapshot,
  );
  const [retryNote, setRetryNote] = useState('');

  useEffect(() => {
    if (!unavailable) {
      setRetryNote('');
      return;
    }

    let cancelled = false;
    let timerId = null;
    let delayMs = RECOVERY_POLL_INITIAL_MS;

    const schedule = () => {
      if (cancelled) return;
      timerId = setTimeout(poll, delayMs);
    };

    const poll = async () => {
      if (cancelled) return;
      if (getDatabaseStatusSnapshot().checking) {
        schedule();
        return;
      }
      try {
        const status = await getDatabaseStatus({ silent: true });
        if (cancelled) return;
        if (status?.connected) {
          invalidateReads('/');
          reportDatabaseAvailable();
          return;
        }
      } catch {
        // Still unreachable; back off and check again.
      }
      delayMs = Math.min(delayMs * 2, RECOVERY_POLL_MAX_MS);
      schedule();
    };

    schedule();
    return () => {
      cancelled = true;
      if (timerId !== null) clearTimeout(timerId);
    };
  }, [unavailable]);

  if (!unavailable || dismissed) return null;

  const handleRetry = async () => {
    if (checking) return;
    setRetryNote('');
    setDatabaseChecking(true);
    try {
      const status = await getDatabaseStatus({ silent: true });
      if (status?.connected) {
        invalidateReads('/');
        reportDatabaseAvailable();
        return;
      }
      setRetryNote('Still unreachable.');
    } catch {
      setRetryNote('Still unreachable.');
    } finally {
      setDatabaseChecking(false);
    }
  };

  return (
    <div className="shrink-0 px-3 pt-2 print:hidden" data-testid="database-status-banner">
      <Banner
        tone="error"
        icon={AlertTriangle}
        align="center"
        actions={(
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={handleRetry}
              disabled={checking}
              className="min-h-[44px] rounded border border-port-error/50 bg-port-bg/80 px-3 py-1.5 text-xs font-medium text-port-error transition-colors hover:bg-port-error/15 disabled:opacity-60 pointer-fine:lg:min-h-0 pointer-fine:lg:py-1"
            >
              {checking ? 'Retrying…' : 'Retry'}
            </button>
            <button
              type="button"
              onClick={dismissDatabaseBanner}
              aria-label="Dismiss database status banner"
              className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded text-port-error/80 transition-colors hover:bg-port-error/15 hover:text-port-error pointer-fine:lg:min-h-7 pointer-fine:lg:min-w-7"
            >
              <X size={14} aria-hidden="true" />
            </button>
          </div>
        )}
      >
        <span>
          PostgreSQL is unreachable. Database features are paused. Run{' '}
          <code className="rounded bg-port-error/15 px-1 py-0.5 font-mono text-[11px]">npm run setup:db</code>{' '}
          to start it.
        </span>
        {retryNote && <span className="ml-1.5 font-medium">{retryNote}</span>}
      </Banner>
    </div>
  );
}
