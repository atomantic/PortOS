import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from '../../lib/router/index.js';
import {
  getStitchReporting, getStitchWorkspaces, saveCredential, saveStitchWorkspace, saveStitchReportingEnabled, sendStitchReport, startStitchLogin,
} from '../../services/apiSystem.js';
import { timeAgo } from '../../lib/formatters';
import useListResource from '../../hooks/useListResource.js';
import ListLoadError from '../ui/ListLoadError.jsx';

const AUTH_LABEL = {
  cli: 'Signed in to Stitch with Google.',
  settings: 'Using the Stitch API key saved here.',
  env: 'Using STITCH_API_KEY from the PortOS environment.',
  'env-file': 'Using STITCH_API_KEY from the PortOS .env file.',
};

const fieldClass = 'w-full rounded border border-port-border bg-port-bg px-2 py-1.5 text-sm text-port-text';

// Stable fetcher for useListResource — the hook re-runs on identity change.
const fetchStitchWorkspaces = () => getStitchWorkspaces({ silent: true })
  .then(({ workspaces: list } = {}) => {
    if (!Array.isArray(list)) throw new Error('Stitch returned an incomplete workspace list. Try again.');
    return list;
  });

// Optional outbound reporting: sign-in, workspace and sending in one place.
// Shown only as a pointer while the instance feature is off.
export default function StitchReportingCard() {
  const [status, setStatus] = useState(null);
  const [refreshing, setRefreshing] = useState(false);
  const refreshingRef = useRef(false);
  const [reportConfigOpen, setReportConfigOpen] = useState(false);
  const [connectionCheck, setConnectionCheck] = useState(null);
  const [manualId, setManualId] = useState('');
  const [choiceState, setChoiceState] = useState({ authSource: null, id: '' });
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState(null);

  const authSource = status?.auth?.source || 'none';
  const signedIn = authSource !== 'none';
  const showReportConfig = reportConfigOpen || Boolean(status?.workspaceId);
  const authSourceRef = useRef(authSource);
  authSourceRef.current = authSource;
  const prevAuthSourceRef = useRef(authSource);

  const refresh = useCallback(() => {
    if (refreshingRef.current) return Promise.resolve();
    refreshingRef.current = true;
    setRefreshing(true);
    return getStitchReporting({ silent: true })
      .then((next) => setStatus(next))
      .catch((err) => setStatus((current) => (current && !current.unreadable
        ? current
        : { enabled: false, unreadable: true, error: err instanceof Error ? err : null })))
      .finally(() => {
        refreshingRef.current = false;
        setRefreshing(false);
      });
  }, []);

  useEffect(() => { refresh(); }, [refresh]);

  // Coming back from the Google sign-in tab is the moment the session may have landed.
  useEffect(() => {
    if (!status?.enabled || signedIn) return undefined;
    const onFocus = () => { refresh(); };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [status?.enabled, signedIn, refresh]);

  // Key workspace discovery to authSource so switching credentials while staying signed in
  // (e.g. clearing a saved settings API key and falling back to CLI auth) reloads workspaces.
  const fetchWorkspaces = useCallback(
    () => (authSource === 'none' ? Promise.resolve([]) : fetchStitchWorkspaces()),
    [authSource],
  );

  // Once signed in and reporting configuration is open, list the workspaces.
  // A lone workspace is only preselected: where this install's metrics go is the owner's explicit choice.
  const {
    items: listed,
    state: workspacesState,
    error: workspacesError,
    retry: retryWorkspaces,
    hydrate: hydrateWorkspaces,
  } = useListResource(fetchWorkspaces, {
    enabled: Boolean(status?.enabled && signedIn && showReportConfig),
  });

  // Reconcile unsaved dropdown choice when auth source changes or the refreshed workspace list
  // no longer contains the previously chosen id.
  useEffect(() => {
    if (!choiceState.id) return;
    if (choiceState.authSource !== authSource) {
      setChoiceState({ authSource: null, id: '' });
      return;
    }
    if (workspacesState === 'ready'
      && !listed.some((item) => item.id === choiceState.id)
      && choiceState.id !== status?.workspaceId) {
      setChoiceState({ authSource: null, id: '' });
    }
  }, [choiceState, authSource, workspacesState, listed, status?.workspaceId]);

  useEffect(() => {
    if (prevAuthSourceRef.current !== authSource) {
      prevAuthSourceRef.current = authSource;
      setManualId('');
    }
  }, [authSource]);

  if (!status) return null;
  if (status.unreadable) {
    return (
      <div className="space-y-1.5">
        <ListLoadError
          what="Stitch status"
          error={status.error}
          onRetry={refresh}
          retrying={refreshing}
        />
        <p className="text-xs text-port-text-muted">
          <Link to="/settings/features" className="text-port-accent hover:underline">Features</Link>
        </p>
      </div>
    );
  }
  if (!status.enabled) {
    return (
      <p className="text-xs text-port-text-muted">
        Stitch is off on this install.{' '}
        <Link to="/settings/features" className="text-port-accent hover:underline">Features</Link>
      </p>
    );
  }

  const run = (label, action) => {
    setBusy(label);
    setError(null);
    return action()
      .then((next) => {
        if (next) setStatus((current) => ({ ...current, ...next }));
        return true;
      })
      .catch((err) => {
        setError(err?.message || 'Request failed');
        return false;
      })
      .finally(() => setBusy(null));
  };

  const signIn = () => {
    setConnectionCheck(null);
    // Open the tab inside the click so the browser does not block it, then point it at Google.
    const tab = window.open('', '_blank');
    return run('login', () => startStitchLogin({ silent: true })
      .then(({ url }) => {
        if (tab) tab.location.href = url;
        else window.location.assign(url);
        return null;
      })
      .catch((err) => { tab?.close(); throw err; }));
  };

  const checkConnection = () => {
    setConnectionCheck(null);
    const checkAuthSource = status.auth.source;
    return run('connection', () => getStitchWorkspaces({ silent: true }).then(({ workspaces: list, complete }) => {
      if (!Array.isArray(list)) throw new Error('Stitch returned an incomplete workspace list. Try again.');
      if (showReportConfig && authSourceRef.current === checkAuthSource) hydrateWorkspaces(list);
      setConnectionCheck({ authSource: checkAuthSource, complete: complete === true });
      return null;
    }).catch(err => {
      setConnectionCheck({ authSource: checkAuthSource, error: err?.message || 'Could not verify Stitch connection.' });
      return null;
    }));
  };

  const clearKey = () => {
    setConnectionCheck(null);
    return run('key', () => saveCredential('stitch', '', { silent: true }).then(() => getStitchReporting({ silent: true })));
  };

  const setChoice = (id) => setChoiceState(id ? { authSource, id } : { authSource: null, id: '' });
  const chooseWorkspace = (id) => run('workspace', () => saveStitchWorkspace(id || null, { silent: true }));
  const savedListed = listed.some((item) => item.id === status.workspaceId);
  const rawChoice = choiceState.authSource === authSource ? choiceState.id : '';
  const validChoice = signedIn && workspacesState === 'ready' && rawChoice
    && (listed.some((item) => item.id === rawChoice) || rawChoice === status.workspaceId)
    ? rawChoice
    : '';
  const preselected = signedIn && workspacesState === 'ready' && !status.workspaceId && listed.length === 1
    ? listed[0].id
    : '';
  const picked = validChoice || status.workspaceId || preselected;
  const unsavedChoice = Boolean(picked) && picked !== status.workspaceId;
  const showManual = signedIn && workspacesState === 'ready' && listed.length === 0;

  return (
    <div className="space-y-2 rounded-lg border border-port-border bg-port-card p-3">
      <h3 className="text-sm font-semibold text-port-text">Stitch connection</h3>
      <div className="flex flex-wrap items-center gap-2">
        <p className="min-w-0 flex-1 text-xs text-port-text-muted">
          {signedIn ? AUTH_LABEL[status.auth.source] : 'Not signed in to Stitch.'}
        </p>
        <button
          type="button"
          className={signedIn ? 'text-xs text-port-text-muted hover:text-port-text' : 'port-btn port-btn-primary'}
          disabled={busy !== null}
          onClick={signIn}
        >
          {busy === 'login' ? 'Opening Google…' : signedIn ? 'Sign in again' : 'Sign in with Google'}
        </button>
        {status.auth?.source === 'settings' && (
          <button type="button" className="text-xs text-port-text-muted hover:text-port-text" disabled={busy !== null}
            onClick={clearKey}>
            Clear saved key
          </button>
        )}
      </div>
      {!signedIn && (
        <p className="text-xs text-port-text-muted">Opens Google in a new tab. Use a browser on the computer PortOS runs on, since Google returns there to finish.</p>
      )}

      {signedIn && <div className="space-y-1">
        <button type="button" className="port-btn port-btn-secondary" disabled={busy !== null} onClick={checkConnection}>
          {busy === 'connection' ? 'Checking Stitch connection…' : 'Prepare / check Stitch connection'}
        </button>
        <p className="text-xs text-port-text-muted">Prepare the pinned optional Stitch CLI if needed, then verify access by listing workspaces. This does not send metrics or select a reporting workspace.</p>
        {connectionCheck?.authSource === status.auth.source && (connectionCheck.error ? <p role="alert" className="text-xs text-port-warning">{connectionCheck.error}</p> : <p role="status" className="text-xs text-port-success">Workspace request succeeded. {connectionCheck.complete ? 'Use loop discovery to verify access to an individual app.' : 'Workspace list may be incomplete; verify app access with loop discovery.'}</p>)}
      </div>}
      <p className="text-xs text-port-text-muted">Use this connection for app loop discovery and automation. <Link to="/apps/stitch" className="text-port-accent hover:underline">Stitch configuration and health</Link></p>
      <div className="border-t border-port-border pt-3 space-y-2">
        <h3 className="text-sm font-semibold text-port-text">Daily PortOS Metrics reporting (optional)</h3>
        <p className="text-xs text-port-text-muted">Send aggregate PortOS Metrics, including Brain Training activity, counts and score trends, to a chosen Stitch workspace. Off by default; not required for Stitch automation. Changing the destination turns reporting off until enabled again.</p>
        {!showReportConfig && <button type="button" className="port-btn port-btn-secondary" onClick={() => setReportConfigOpen(true)}>Configure metrics reporting</button>}
      {showReportConfig && signedIn && workspacesState === 'loading' && <p className="text-xs text-port-text-muted">Finding your Stitch workspaces…</p>}
      {showReportConfig && signedIn && workspacesState === 'error' && (
        <ListLoadError
          what="Stitch workspaces"
          error={workspacesError}
          onRetry={retryWorkspaces}
          retrying={workspacesState === 'loading'}
        />
      )}
      {showReportConfig && signedIn && workspacesState === 'ready' && listed.length > 0 && (
        <div>
          <label htmlFor="stitch-workspace" className="block text-xs text-port-text-muted">Stitch Loop workspace</label>
          <div className="flex flex-wrap items-center gap-2">
            <select id="stitch-workspace" className={`${fieldClass} min-w-0 flex-1`} value={picked} disabled={busy !== null}
              onChange={(event) => setChoice(event.target.value)}>
              <option value="">Choose a workspace</option>
              {listed.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
              {status.workspaceId && !savedListed && <option value={status.workspaceId}>{status.workspaceId}</option>}
            </select>
            <button type="button" className="port-btn port-btn-secondary" disabled={!picked || picked === status.workspaceId || busy !== null}
              onClick={() => chooseWorkspace(picked).then((ok) => { if (ok) setChoice(''); })}>
              Save reporting workspace
            </button>
          </div>
        </div>
      )}
      {showReportConfig && showManual && (
        <div className="flex flex-wrap items-end gap-2">
          <div className="min-w-0 flex-1">
            <label htmlFor="stitch-workspace-id" className="block text-xs text-port-text-muted">Stitch Loop workspace id</label>
            <input id="stitch-workspace-id" value={manualId} placeholder={status.workspaceId || ''} onChange={(event) => setManualId(event.target.value)}
              className={fieldClass} autoComplete="off" spellCheck={false} />
          </div>
          <button type="button" className="port-btn port-btn-secondary" disabled={!manualId.trim() || busy !== null}
            onClick={() => chooseWorkspace(manualId.trim()).then((ok) => { if (ok) setManualId(''); })}>
            Save
          </button>
        </div>
      )}

      {showReportConfig && <>
      {!signedIn && (
        <p className="text-xs text-port-text-muted">
          Sign in to Stitch above to choose a workspace, enable daily reporting, or send a report.
        </p>
      )}
      <label className="flex items-center gap-2 text-sm text-port-text">
        <input type="checkbox" checked={status.reportingEnabled === true} disabled={busy !== null || (!status.reportingEnabled && (!status.workspaceId || !signedIn || unsavedChoice))}
          onChange={event => run('reporting', () => saveStitchReportingEnabled(event.target.checked, status.workspaceId, { silent: true }))} /> Enable daily metrics reporting
      </label>
      <div className="flex flex-wrap items-center gap-2">
        <p className="min-w-0 flex-1 text-xs text-port-text-muted">
          {status.lastSentAt ? `Last sent ${timeAgo(status.lastSentAt)}.` : 'Not sent yet.'} {status.reportingEnabled ? 'Scheduled once a day.' : 'Reporting disabled.'}
        </p>
        <button
          type="button"
          className="port-btn port-btn-secondary"
          disabled={!status.reportingEnabled || !status.workspaceId || !signedIn || unsavedChoice || busy !== null}
          onClick={() => run('send', () => sendStitchReport(false, { silent: true }))}
        >
          {busy === 'send' ? 'Sending…' : 'Send now'}
        </button>
      </div>
      </>}
      </div>
      {(error || status.lastError) && <p role="alert" className="text-xs text-port-warning">{error || status.lastError}</p>}
    </div>
  );
}
