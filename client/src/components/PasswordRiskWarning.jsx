/**
 * Password-free access warning shown until the operator accepts the risk or sets a password.
 *
 * Browser storage: acceptance is a per-origin `localStorage` preference under the
 * versioned `portos-password-risk-v1` key, bound to the server's revision — not an
 * app record, never federated or backed up, and no API can acknowledge it for
 * another browser. Missing or unreadable storage asks for consent again.
 */
import { Suspense, createContext, useCallback, useEffect, useRef, useState } from 'react';
import { Link, useLocation } from '../lib/router/index.js';
import { readShellBootstrap } from '../services/shellBootstrap.js';
import { getAuthStatus, getPasswordRiskStatus } from '../services/apiAuth.js';
import { isServerUnreachable } from '../services/apiCore.js';
import { CircleAlert } from './icons';
import { safeReadSession, safeReadStorage, safeWriteSession, safeWriteStorage, safeRemoveStorage } from '../lib/safeStorage.js';
import socket from '../services/socket.js';
import { subscribeSocketEvent, subscribeSocketReconcile } from '../hooks/useSocketEvent';
import { lazyWithReload } from '../lib/lazyWithReload';
import Banner from './ui/Banner.jsx';
import { useRegisterGlobalAdvisory } from './GlobalAdvisoryBar.jsx';

// Keep Modal out of the cold-load bundle unless the unacknowledged risk prompt must be shown.
const LazyPasswordRiskModal = lazyWithReload(() => import('./PasswordRiskModal.jsx'));

const ACKNOWLEDGEMENT_KEY = 'portos-password-risk-v1';
const CHECK_DISMISSED_KEY = 'portos-password-check-dismissed-v1';

// null while the first check is in flight, then whether the warning is shown.
export const PasswordRiskBlocksWelcome = createContext(false);
// Host password protection posture: 'checking' | 'protected' | 'risk_accepted' | 'unprotected' | 'unknown'.
export const HostSecurityStatus = createContext('unknown');

export default function PasswordRiskWarning({ children }) {
  const { pathname } = useLocation();
  const [status, setStatus] = useState(null);
  const [initialCheckPending, setInitialCheckPending] = useState(true);
  const [error, setError] = useState('');
  const [checkDismissed, setCheckDismissed] = useState(() => safeReadSession(CHECK_DISMISSED_KEY) === 'true');
  const [accepted, setAccepted] = useState(false);
  const [acknowledgedRevision, setAcknowledgedRevision] = useState(null);
  const generation = useRef(0);
  const needsRetry = useRef(false);
  const onSecurityPage = /^\/settings\/security\/?$/.test(pathname);
  const wasOnSecurityPage = useRef(onSecurityPage);
  const applyStatus = useCallback((value) => {
    needsRetry.current = false;
    if (value.enabled) safeRemoveStorage(ACKNOWLEDGEMENT_KEY);
    setAcknowledgedRevision(value.enabled ? null : safeReadStorage(ACKNOWLEDGEMENT_KEY));
    setAccepted(false);
    setStatus(value);
    setInitialCheckPending(false);
    setError('');
  }, []);
  const load = useCallback((initial = false) => {
    const current = ++generation.current;
    const showCheckError = async (initialErr) => {
      // Older servers and transient failures may make the risk endpoint unavailable.
      // The login gate's public endpoint can still confirm password protection.
      needsRetry.current = true;
      try {
        const auth = await getAuthStatus({ silent: true });
        if (current !== generation.current) return;
        if (auth?.enabled === true) {
          applyStatus({ enabled: true });
          return;
        }
        setStatus(null);
        setError('PortOS could not confirm whether this host is password protected. Do not assume it is protected: retry or check Security settings.');
      } catch (authErr) {
        if (current !== generation.current) return;
        if (isServerUnreachable(authErr) || isServerUnreachable(initialErr)) {
          // If the server is unreachable (restarting, updating, offline),
          // do not clear known status or show a confusing warning about setting a password.
          setError('');
          return;
        }
        setStatus(null);
        setError('PortOS could not confirm whether this host is password protected. Do not assume it is protected: retry or check Security settings.');
      }
    };
    const read = () => getPasswordRiskStatus({ silent: true });
    (initial === true ? readShellBootstrap('passwordRisk', read) : read()).then((value) => {
      if (current !== generation.current) return;
      if (typeof value?.enabled !== 'boolean' || (value.enabled === false && (typeof value?.revision !== 'string' || !value.revision))) {
        return showCheckError();
      }
      applyStatus(value);
    }).catch((err) => {
      if (current !== generation.current) return;
      if (isServerUnreachable(err)) {
        needsRetry.current = true;
        setError('');
        return;
      }
      return showCheckError(err);
    }).finally(() => {
      if (current === generation.current) setInitialCheckPending(false);
    });
  }, [applyStatus]);

  useEffect(() => {
    load(true);
    let connected = socket.connected;
    const retry = () => { if (needsRetry.current) load(); };
    const reconnect = () => {
      if (connected || needsRetry.current) load();
      connected = true;
    };
    const onPasswordChanged = ({ enabled } = {}) => {
      if (enabled === true) {
        // The writer's new session cookie can still be in transit.
        generation.current += 1;
        applyStatus({ enabled });
      } else if (enabled === false) {
        // Invalidate a previously confirmed protected posture before rechecking so an
        // unreachable refresh cannot leave HostSecurityStatus stuck on 'protected'.
        setStatus((prev) => (prev?.enabled === true ? null : prev));
        load();
      }
    };
    window.addEventListener('focus', retry);
    window.addEventListener('online', retry);
    window.addEventListener('portos:auth-changed', load);
    const stopReconcile = subscribeSocketReconcile(reconnect);
    const stopRiskChanged = subscribeSocketEvent('auth:password-risk:changed', onPasswordChanged);
    return () => {
      generation.current += 1;
      window.removeEventListener('focus', retry);
      window.removeEventListener('online', retry);
      window.removeEventListener('portos:auth-changed', load);
      stopReconcile();
      stopRiskChanged();
    };
  }, [applyStatus, load]);

  useEffect(() => {
    if (wasOnSecurityPage.current && !onSecurityPage) load();
    wasOnSecurityPage.current = onSecurityPage;
  }, [load, onSecurityPage]);

  const dismissCheck = () => {
    safeWriteSession(CHECK_DISMISSED_KEY, 'true');
    setCheckDismissed(true);
  };

  const acknowledge = () => {
    if (!accepted || status?.enabled !== false) return;
    safeWriteStorage(ACKNOWLEDGEMENT_KEY, status.revision);
    if (safeReadStorage(ACKNOWLEDGEMENT_KEY) !== status.revision) {
      setError('Risk acceptance could not be saved in this browser. Try again or set a password.');
      return;
    }
    setAcknowledgedRevision(status.revision);
    setError('');
    setAccepted(false);
  };

  // Leave the password form usable without silently acknowledging the risk.
  // Leaving this route rechecks server state; a failed/cancelled setup warns again.
  const required = !onSecurityPage && status?.enabled === false && acknowledgedRevision !== status.revision;
  const hostSecurityStatus = initialCheckPending
    ? 'checking'
    : status?.enabled === true
      ? 'protected'
      : status?.enabled === false
        ? (acknowledgedRevision === status.revision ? 'risk_accepted' : 'unprotected')
        : 'unknown';
  // A failed check is a diagnostic; only confirmed, unacknowledged risk blocks the app.
  const showCheckError = !onSecurityPage && !required && error && !checkDismissed;
  const bannerButton = 'min-h-[44px] rounded px-3 py-2 text-xs pointer-fine:lg:min-h-0 lg:py-1';
  const checkErrorActions = (
    <div className="flex flex-col gap-1 sm:flex-row sm:gap-2">
      <button type="button" onClick={load}
        className={`${bannerButton} bg-port-warning font-medium text-black hover:bg-port-warning/80`}>Retry</button>
      <Link to="/settings/security"
        className={`${bannerButton} bg-gray-600 text-center text-white hover:bg-gray-500`}>Open Security settings</Link>
      <button type="button" onClick={dismissCheck}
        className={`${bannerButton} bg-gray-600 text-white hover:bg-gray-500`}>Dismiss</button>
    </div>
  );
  const coordinated = useRegisterGlobalAdvisory(
    'password-risk-check-error',
    showCheckError
      ? {
          severity: 'warning',
          order: 30,
          tone: 'warning',
          icon: CircleAlert,
          role: 'alert',
          content: error,
          actions: (
            <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
              <button type="button" onClick={load}
                className={`${bannerButton} bg-port-warning font-medium text-black hover:bg-port-warning/80`}>Retry</button>
              <Link to="/settings/security"
                className={`${bannerButton} inline-flex items-center bg-gray-600 text-center text-white hover:bg-gray-500`}>Open Security settings</Link>
              <button type="button" onClick={dismissCheck}
                className={`${bannerButton} bg-gray-600 text-white hover:bg-gray-500`}>Dismiss</button>
            </div>
          ),
        }
      : null,
  );
  return (
    <PasswordRiskBlocksWelcome.Provider value={initialCheckPending ? null : required}>
      <HostSecurityStatus.Provider value={hostSecurityStatus}>
        {!coordinated && showCheckError && (
          <div className="shrink-0 px-3 pt-2 print:hidden">
            <Banner tone="warning" icon={CircleAlert} align="center" role="alert" actions={checkErrorActions}>
              {error}
            </Banner>
          </div>
        )}
        {required && (
          <Suspense fallback={null}>
            <LazyPasswordRiskModal
              error={error}
              accepted={accepted}
              onAcceptedChange={setAccepted}
              onAcknowledge={acknowledge}
            />
          </Suspense>
        )}
        {children}
      </HostSecurityStatus.Provider>
    </PasswordRiskBlocksWelcome.Provider>
  );
}
