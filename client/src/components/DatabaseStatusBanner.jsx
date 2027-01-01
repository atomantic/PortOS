// Inline top banner shown when PostgreSQL is unreachable, replacing stacked DB error toasts.

import { useEffect, useState, useSyncExternalStore } from 'react';
import { AlertTriangle, X } from './icons';
import { Link } from '../lib/router/index.js';
import { invalidateReads } from '../services/apiCore.js';
import { getDatabaseConnectivity } from '../services/apiDatabase.js';
import {
  dismissDatabaseBanner,
  getDatabaseStatusSnapshot,
  reportDatabaseAvailable,
  setDatabaseChecking,
  subscribeDatabaseStatus,
} from '../services/databaseStatus.js';
import { AdvisoryBanner, useRegisterGlobalAdvisory } from './GlobalAdvisoryBar.jsx';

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
        const database = await getDatabaseConnectivity({ silent: true });
        if (cancelled) return;
        if (database?.connected === true) {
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

  const active = unavailable && !dismissed;

  const handleRetry = async () => {
    if (checking) return;
    setRetryNote('');
    setDatabaseChecking(true);
    try {
      const database = await getDatabaseConnectivity({ silent: true });
      if (database?.connected === true) {
        invalidateReads('/');
        reportDatabaseAvailable();
        return;
      }
      setRetryNote(database?.connected === false ? 'Still unreachable.' : 'Could not check the database.');
    } catch {
      setRetryNote('Could not check the database.');
    } finally {
      setDatabaseChecking(false);
    }
  };

  const content = (
    <>
      <span>
        PostgreSQL is unreachable. Database features are paused. Open Database settings to start or repair it.
      </span>
      {retryNote && <span className="ml-1.5 font-medium">{retryNote}</span>}
    </>
  );

  const retryButton = (
    <button
      type="button"
      onClick={handleRetry}
      disabled={checking}
      className="min-h-[44px] rounded border border-port-error/50 bg-port-bg/80 px-3 py-1.5 text-xs font-medium text-port-error transition-colors hover:bg-port-error/15 disabled:opacity-60 pointer-fine:lg:min-h-0 pointer-fine:lg:py-1"
    >
      {checking ? 'Retrying…' : 'Retry'}
    </button>
  );

  const settingsLink = (
    <Link
      to="/settings/database"
      className="inline-flex min-h-[44px] items-center rounded border border-port-error/50 bg-port-bg/80 px-3 py-1.5 text-xs font-medium text-port-error transition-colors hover:bg-port-error/15 pointer-fine:lg:min-h-0 pointer-fine:lg:py-1"
    >
      Database settings
    </Link>
  );

  const actions = (
    <>
      {settingsLink}
      {retryButton}
    </>
  );

  const dismissButton = (
    <button
      type="button"
      onClick={dismissDatabaseBanner}
      aria-label="Dismiss database status banner"
      className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded text-port-error/80 transition-colors hover:bg-port-error/15 hover:text-port-error pointer-fine:lg:min-h-7 pointer-fine:lg:min-w-7"
    >
      <X size={14} aria-hidden="true" />
    </button>
  );

  const coordinated = useRegisterGlobalAdvisory(
    'database-status',
    active
      ? {
          severity: 'error',
          order: 10,
          tone: 'error',
          icon: AlertTriangle,
          role: 'alert',
          testId: 'database-status-banner',
          content,
          actions,
          dismissAction: dismissButton,
        }
      : null,
  );

  if (!active || coordinated) return null;

  return (
    <div className="shrink-0 px-3 pt-2 print:hidden">
      <AdvisoryBanner
        tone="error"
        icon={AlertTriangle}
        role="alert"
        testId="database-status-banner"
        actions={actions}
        dismissAction={dismissButton}
      >
        {content}
      </AdvisoryBanner>
    </div>
  );
}
