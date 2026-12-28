import { useCallback, useEffect, useRef, useState } from 'react';
import { Lock, ShieldCheck, ShieldOff } from '../icons';
import toast from '../ui/Toast';
import Banner from '../ui/Banner';
import FormField from '../ui/FormField';
import PageSkeleton from '../ui/PageSkeleton';
import ListLoadError from '../ui/ListLoadError';
import useListResource from '../../hooks/useListResource';
import AgentKeyCard from './AgentKeyCard';
import {
  getAuthStatus,
  setAuthPassword,
  clearAuthPassword,
  listAuthSessions,
  revokeAuthSession,
  revokeAllAgentSessions,
} from '../../services/apiAuth.js';
import { formatDateShort, formatDateTime } from '../../lib/formatters';
import useSwapFocus from '../../hooks/useSwapFocus.js';

const COLLAPSED_SESSION_COUNT = 5;

const fetchAgentSessions = () => listAuthSessions({ silent: true })
  .then((res) => (Array.isArray(res?.sessions) ? res.sessions : []).filter((s) => s?.label === 'agent')
  // Every session has the same lifetime, so latest expiry is newest, with or without `createdAt`.
  .sort((a, b) => b.expiresAt - a.expiresAt));

// The current session plus the newest others, keeping the list's order.
const collapseSessions = (sessions) => {
  let others = COLLAPSED_SESSION_COUNT - (sessions.some((s) => s.current) ? 1 : 0);
  return sessions.filter((s) => s.current || others-- > 0);
};

// PortOS is single-user and normally trusted because it's tailnet-only — auth
// here is opt-in defense against an attacker on the same network (a sidecar
// on the same tailnet, an unattended workstation). When off, every request
// is accepted as it always was. When on, every /api request needs a valid
// session cookie obtained by /api/auth/login.
export function SecurityTab() {
  const [loading, setLoading] = useState(true);
  const [enabled, setEnabled] = useState(null);
  const [loadError, setLoadError] = useState(false);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [saving, setSaving] = useState(false);
  const [showDisable, setShowDisable] = useState(false);
  const disableRef = useSwapFocus(showDisable);
  const [disablePassword, setDisablePassword] = useState('');
  const [disabling, setDisabling] = useState(false);
  const statusRequestRef = useRef(0);
  const [revokingId, setRevokingId] = useState(null);
  const [confirmRevokeAll, setConfirmRevokeAll] = useState(false);
  const revokeAllRef = useSwapFocus(confirmRevokeAll);
  const [revokingAll, setRevokingAll] = useState(false);
  const [showAllSessions, setShowAllSessions] = useState(false);
  // Sessions only exist while auth is on (agentApiAuth only mints a token when
  // isAuthEnabled(), and disabling clears every session) — skip the fetch otherwise.
  const {
    items: agentSessions, state: sessionsState, error: sessionsError, retry: loadSessions, setItems: setAgentSessions,
  } = useListResource(fetchAgentSessions, { enabled: !!enabled });

  const loadAuthStatus = useCallback(() => {
    const requestId = ++statusRequestRef.current;
    setLoading(true);
    setLoadError(false);
    setEnabled(null);
    getAuthStatus({ silent: true })
      .then((status) => {
        if (requestId !== statusRequestRef.current) return;
        if (typeof status?.enabled !== 'boolean') {
          setLoadError(true);
          return;
        }
        setEnabled(status.enabled);
      })
      .catch(() => {
        if (requestId === statusRequestRef.current) setLoadError(true);
      })
      .finally(() => {
        if (requestId === statusRequestRef.current) setLoading(false);
      });
  }, []);

  useEffect(() => {
    loadAuthStatus();
  }, [loadAuthStatus]);

  const handleRevokeSession = async (id) => {
    setRevokingId(id);
    const result = await revokeAuthSession(id).catch((err) => err);
    setRevokingId(null);
    if (result instanceof Error) {
      toast.error(result.message || 'Revoke failed');
      return;
    }
    setAgentSessions((prev) => prev.filter((s) => s.id !== id));
    toast.success('Session revoked');
  };

  const handleRevokeAll = async () => {
    if (revokingAll) return;
    setRevokingAll(true);
    const result = await revokeAllAgentSessions().catch((err) => err);
    setRevokingAll(false);
    if (result instanceof Error) {
      toast.error(result.message || 'Revoke failed');
      return;
    }
    setConfirmRevokeAll(false);
    setAgentSessions([]);
    toast.success(`Revoked ${result?.revoked ?? 0} agent session${result?.revoked === 1 ? '' : 's'}`);
  };

  const handleSubmit = async (event) => {
    event.preventDefault();
    if (saving) return;
    if (newPassword.length < 8) {
      toast.error('Password must be at least 8 characters');
      return;
    }
    if (newPassword !== confirmPassword) {
      toast.error('Passwords do not match');
      return;
    }
    if (enabled && !currentPassword) {
      toast.error('Enter your current password to change it');
      return;
    }
    setSaving(true);
    const result = await setAuthPassword({
      newPassword,
      currentPassword: enabled ? currentPassword : undefined,
    }).catch((err) => err);
    setSaving(false);
    if (result instanceof Error) {
      toast.error(result.code === 'AUTH_BAD_CURRENT' ? 'Current password is incorrect' : (result.message || 'Save failed'));
      return;
    }
    setEnabled(true);
    window.dispatchEvent(new Event('portos:auth-changed'));
    setCurrentPassword('');
    setNewPassword('');
    setConfirmPassword('');
    loadSessions();
    toast.success(enabled ? 'Password updated' : 'Login password enabled');
  };

  const cancelDisable = () => {
    setShowDisable(false);
    setDisablePassword('');
  };

  const handleDisable = async () => {
    if (!disablePassword) {
      toast.error('Enter your current password to disable auth');
      return;
    }
    setDisabling(true);
    const result = await clearAuthPassword({ currentPassword: disablePassword }).catch((err) => err);
    setDisabling(false);
    if (result instanceof Error) {
      toast.error(result.code === 'AUTH_BAD_CURRENT' ? 'Current password is incorrect' : (result.message || 'Disable failed'));
      return;
    }
    setEnabled(false);
    window.dispatchEvent(new Event('portos:auth-changed'));
    setShowDisable(false);
    setDisablePassword('');
    toast.success('Login password disabled');
  };

  if (loading) {
    return <PageSkeleton header="none" label="Loading security settings" cards={3} sidebar={false} />;
  }

  if (loadError || enabled === null) {
    return (
      <Banner
        tone="error"
        size="md"
        title="Authentication status unknown"
        role="alert"
        actions={
          <button
            type="button"
            onClick={loadAuthStatus}
            className="min-h-11 px-4 py-2 text-sm font-medium bg-port-error/20 hover:bg-port-error/30 text-port-error rounded transition-colors"
          >
            Retry
          </button>
        }
      >
        PortOS could not confirm whether login protection is enabled. Retry before changing security settings.
      </Banner>
    );
  }

  return (
    <div className="space-y-6">
      <div className="bg-port-card border border-port-border rounded-lg p-4">
        <div className="flex items-start gap-3">
          {enabled
            ? <ShieldCheck className="w-6 h-6 text-port-success shrink-0" />
            : <ShieldOff className="w-6 h-6 text-port-warning shrink-0" />}
          <div>
            <h2 className="text-lg font-semibold text-port-text">
              Login password {enabled ? 'enabled' : 'disabled'}
            </h2>
            <p className="text-sm text-port-text-muted mt-1">
              PortOS can execute commands and access files on this computer.
              Without a password, host control stays restricted to loopback on this
              machine, while ordinary reads remain open to reachable LAN or Tailscale
              devices and remote operator sign-in is unavailable. Set a strong,
              unique password to gate all API and data access and sign in remotely.
              Keep PortOS private: a password does not make public tunnels, gateways,
              or port forwarding safe.
            </p>
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-start">
      <form onSubmit={handleSubmit} className="bg-port-card border border-port-border rounded-lg p-4 space-y-4">
        <h3 className="text-md font-semibold text-port-text flex items-center gap-2">
          <Lock className="w-4 h-4" /> {enabled ? 'Change password' : 'Set a password'}
        </h3>
        {!enabled && (
          <p className="text-xs text-port-text-muted">
            First-time setup requires a loopback URL on the PortOS host (for example{' '}
            <code className="text-port-text/85">http://localhost:5555</code> or{' '}
            <code className="text-port-text/85">http://localhost:5553</code> with HTTPS).
          </p>
        )}
        {enabled && (
          <FormField label="Current password" labelClassName="block text-sm text-port-text/85 mb-1">
            <input
              id="security-current"
              type="password"
              autoComplete="current-password"
              value={currentPassword}
              onChange={(e) => setCurrentPassword(e.target.value)}
              className="w-full bg-port-bg border border-port-border rounded px-3 py-2 text-port-text focus:border-port-accent focus:outline-hidden"
            />
          </FormField>
        )}
        <FormField label="New password" labelClassName="block text-sm text-port-text/85 mb-1">
          <input
            id="security-new"
            aria-describedby="security-new-hint"
            type="password"
            autoComplete="new-password"
            minLength={8}
            value={newPassword}
            onChange={(e) => setNewPassword(e.target.value)}
            className="w-full bg-port-bg border border-port-border rounded px-3 py-2 text-port-text focus:border-port-accent focus:outline-hidden"
          />
          <p id="security-new-hint" className="text-xs text-port-text-muted mt-1">Minimum 8 characters.</p>
        </FormField>
        <FormField label="Confirm new password" labelClassName="block text-sm text-port-text/85 mb-1">
          <input
            id="security-confirm"
            type="password"
            autoComplete="new-password"
            value={confirmPassword}
            onChange={(e) => setConfirmPassword(e.target.value)}
            className="w-full bg-port-bg border border-port-border rounded px-3 py-2 text-port-text focus:border-port-accent focus:outline-hidden"
          />
        </FormField>
        <button
          type="submit"
          disabled={saving || !newPassword || !confirmPassword || (enabled && !currentPassword)}
          className="port-btn port-btn-primary"
        >
          {saving ? 'Saving…' : (enabled ? 'Update password' : 'Enable login')}
        </button>
      </form>

      {enabled && (
        <div className="bg-port-card border border-port-border rounded-lg p-4 space-y-3">
          <h3 className="text-md font-semibold text-port-text">Disable login password</h3>
          <p className="text-sm text-port-text-muted">
            Turn auth back off. PortOS will be reachable without a password again.
          </p>
          {!showDisable ? (
            <button
              ref={disableRef}
              type="button"
              onClick={() => setShowDisable(true)}
              className="bg-port-bg border border-port-border text-port-error px-3 py-2 rounded hover:border-port-error"
            >
              Disable login
            </button>
          ) : (
            <div
              className="space-y-3"
              onKeyDown={(event) => {
                if (event.key !== 'Escape' || event.defaultPrevented || disabling) return;
                event.preventDefault();
                event.stopPropagation();
                cancelDisable();
              }}
            >
              <FormField label="Enter current password to confirm" labelClassName="block text-sm text-port-text/85 mb-1">
                <input
                  ref={disableRef}
                  id="security-disable"
                  type="password"
                  autoComplete="current-password"
                  value={disablePassword}
                  onChange={(e) => setDisablePassword(e.target.value)}
                  className="w-full bg-port-bg border border-port-border rounded px-3 py-2 text-port-text focus:border-port-accent focus:outline-hidden"
                />
              </FormField>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={handleDisable}
                  disabled={disabling || !disablePassword}
                  className="bg-port-error text-port-on-error px-3 py-2 rounded disabled:opacity-50 hover:opacity-90"
                >
                  {disabling ? 'Disabling…' : 'Confirm disable'}
                </button>
                <button
                  type="button"
                  onClick={cancelDisable}
                  className="bg-port-bg border border-port-border text-port-text/85 px-3 py-2 rounded"
                >
                  Cancel
                </button>
              </div>
            </div>
          )}
        </div>
      )}
      </div>

      {enabled && <AgentKeyCard />}

      {enabled && sessionsState === 'error' && (
        <ListLoadError what="agent sessions" error={sessionsError} onRetry={loadSessions} />
      )}

      {enabled && agentSessions.length > 0 && (
        <div className="bg-port-card border border-port-border rounded-lg p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-md font-semibold text-port-text">
              {agentSessions.length} agent session{agentSessions.length === 1 ? '' : 's'}
            </h3>
            {confirmRevokeAll ? (
              <div
                className="flex flex-wrap items-center gap-2"
                onKeyDown={(event) => {
                  if (event.key !== 'Escape' || event.defaultPrevented || revokingAll) return;
                  event.preventDefault();
                  event.stopPropagation();
                  setConfirmRevokeAll(false);
                }}
              >
                <span className="text-sm text-port-text/85">
                  Revoke all {agentSessions.length}? Running agents lose API access.
                </span>
                <button
                  type="button"
                  onClick={handleRevokeAll}
                  disabled={revokingAll}
                  className="min-h-9 pointer-coarse:min-h-11 text-sm bg-port-error text-port-on-error px-3 py-1.5 rounded hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {revokingAll ? 'Revoking…' : 'Confirm revoke all'}
                </button>
                <button
                  ref={revokeAllRef}
                  type="button"
                  onClick={() => setConfirmRevokeAll(false)}
                  disabled={revokingAll}
                  className="min-h-9 pointer-coarse:min-h-11 text-sm bg-port-bg border border-port-border text-port-text/85 px-3 py-1.5 rounded hover:border-port-text-muted disabled:opacity-50"
                >
                  Cancel
                </button>
              </div>
            ) : (
              <button
                ref={revokeAllRef}
                type="button"
                onClick={() => setConfirmRevokeAll(true)}
                className="min-h-9 pointer-coarse:min-h-11 text-sm bg-port-bg border border-port-border text-port-error px-3 py-1.5 rounded hover:border-port-error"
              >
                Revoke all agent sessions
              </button>
            )}
          </div>
          <p className="text-sm text-port-text-muted">
            Loopback API credentials PortOS minted for spawned agents. Revoking one does not
            sign you out of the browser.
          </p>
          <p className="text-sm text-port-text-muted">
            PortOS shares one session between agents and creates another after a server restart, or
            when that one is revoked or about to expire. Older ones stay valid until they expire
            because an agent started earlier may still be using them.
          </p>
          <ul className={`space-y-2 ${showAllSessions ? 'max-h-72 overflow-y-auto' : ''}`} aria-label="Agent sessions">
            {(showAllSessions ? agentSessions : collapseSessions(agentSessions)).map((session, index) => {
              const sessionLabel = session.createdAt
                ? `Started ${formatDateTime(session.createdAt)}, expires ${formatDateShort(session.expiresAt)}`
                : `Expires ${formatDateShort(session.expiresAt)}`;
              const revokeLabel = revokingId === session.id ? 'Revoking…' : 'Revoke';
              return (
                <li
                  key={session.id}
                  className="flex items-center justify-between gap-3 bg-port-bg border border-port-border rounded px-3 py-2"
                >
                  <span className="text-sm text-port-text/85">
                    {sessionLabel}
                    {session.current && <span className="block text-port-success">Given to new agents</span>}
                  </span>
                  <button
                    type="button"
                    aria-label={`${revokeLabel} ${session.current ? 'current ' : ''}agent session ${index + 1} (${sessionLabel})`}
                    onClick={() => handleRevokeSession(session.id)}
                    disabled={revokingId === session.id}
                    className="min-h-9 pointer-coarse:min-h-11 text-sm bg-port-bg border border-port-border text-port-error px-3 py-1.5 rounded hover:border-port-error disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    {revokeLabel}
                  </button>
                </li>
              );
            })}
          </ul>
          {agentSessions.length > COLLAPSED_SESSION_COUNT && (
            <button
              type="button"
              onClick={() => setShowAllSessions((prev) => !prev)}
              aria-expanded={showAllSessions}
              className="min-h-9 pointer-coarse:min-h-11 text-sm bg-port-bg border border-port-border text-port-text/85 px-3 py-1.5 rounded hover:border-port-text-muted"
            >
              {showAllSessions ? 'Show fewer' : `Show all ${agentSessions.length}`}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
