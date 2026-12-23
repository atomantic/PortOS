import { useEffect, useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { getStitchReporting, saveCredential, saveStitchWorkspace, sendStitchReport } from '../../services/apiSystem.js';
import { timeAgo } from '../../lib/formatters';

const AUTH_LABEL = {
  settings: 'Signed in with the API key saved here.',
  env: 'Signed in with STITCH_API_KEY from the PortOS environment.',
  'env-file': 'Signed in with STITCH_API_KEY from the PortOS .env file.',
  cli: 'Signed in with the stitch login on this machine.',
};

// Optional outbound reporting: workspace, sign-in and sending, all in one place.
// Shown only as a pointer while the instance feature is off.
export default function StitchReportingCard() {
  const [status, setStatus] = useState(null);
  const [draft, setDraft] = useState('');
  const [keyDraft, setKeyDraft] = useState('');
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    let live = true;
    getStitchReporting({ silent: true })
      .then((next) => {
        if (!live) return;
        setStatus(next);
        setDraft(next.workspaceId || '');
      })
      .catch(() => { if (live) setStatus({ enabled: false, unreadable: true }); });
    return () => { live = false; };
  }, []);

  if (!status) return null;
  if (!status.enabled) {
    return (
      <p className="text-xs text-gray-500">
        {status.unreadable ? 'Stitch Loop reporting status could not be read.' : 'Stitch Loop reporting is off on this install.'}{' '}
        <Link to="/settings/features" className="text-port-accent hover:underline">Features</Link>
      </p>
    );
  }

  const run = (label, action) => {
    setBusy(label);
    setError(null);
    action()
      .then((next) => {
        setStatus((current) => ({ ...current, ...next }));
        if (next.workspaceId !== undefined) setDraft(next.workspaceId || '');
      })
      .catch((err) => setError(err?.message || 'Request failed'))
      .finally(() => setBusy(null));
  };
  // The credential route answers with presence only; re-read status for the source the CLI will use.
  const saveKey = (value) => run('key', async () => {
    await saveCredential('stitch', value, { silent: true });
    setKeyDraft('');
    return getStitchReporting({ silent: true });
  });
  const trimmed = draft.trim();
  const dirty = trimmed !== (status.workspaceId || '');
  const authSource = status.auth?.source || 'none';
  const signedIn = authSource !== 'none';

  return (
    <div className="space-y-2 rounded-lg border border-port-border bg-port-card p-3">
      <div className="flex flex-wrap items-end gap-2">
        <div className="min-w-0 flex-1">
          <label htmlFor="stitch-workspace-id" className="block text-xs text-gray-400">Stitch Loop workspace id</label>
          <input
            id="stitch-workspace-id"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            className="w-full rounded border border-port-border bg-port-bg px-2 py-1.5 text-sm text-white"
            autoComplete="off"
            spellCheck={false}
          />
        </div>
        <button
          type="button"
          className="port-btn-secondary text-sm"
          disabled={!dirty || busy !== null}
          onClick={() => run('save', () => saveStitchWorkspace(trimmed || null, { silent: true }))}
        >
          Save
        </button>
        <button
          type="button"
          className="port-btn-primary text-sm"
          disabled={dirty || !status.workspaceId || !signedIn || busy !== null}
          onClick={() => run('send', () => sendStitchReport(false, { silent: true }))}
        >
          {busy === 'send' ? 'Sending…' : 'Send now'}
        </button>
      </div>
      <div className="flex flex-wrap items-end gap-2">
        <div className="min-w-0 flex-1">
          <label htmlFor="stitch-api-key" className="block text-xs text-gray-400">Stitch API key</label>
          <input
            id="stitch-api-key"
            type="password"
            value={keyDraft}
            onChange={(event) => setKeyDraft(event.target.value)}
            placeholder={authSource === 'settings' ? 'Saved' : ''}
            className="w-full rounded border border-port-border bg-port-bg px-2 py-1.5 text-sm text-white"
            autoComplete="new-password"
            spellCheck={false}
          />
        </div>
        <button
          type="button"
          className="port-btn-secondary text-sm"
          disabled={!keyDraft.trim() || busy !== null}
          onClick={() => saveKey(keyDraft.trim())}
        >
          {busy === 'key' ? 'Saving…' : 'Save key'}
        </button>
        {authSource === 'settings' && (
          <button type="button" className="text-xs text-gray-400 hover:text-white" disabled={busy !== null} onClick={() => saveKey('')}>
            Clear key
          </button>
        )}
      </div>
      <p className="text-xs text-gray-500">
        {signedIn ? AUTH_LABEL[authSource] : (
          <>Not signed in. Get an API key from <a href="https://stitch.withgoogle.com" target="_blank" rel="noreferrer" className="text-port-accent hover:underline">Stitch</a> and save it here.</>
        )}{' '}
        {status.lastSentAt ? `Last sent ${timeAgo(status.lastSentAt)}.` : 'Not sent yet.'} Sends this report once a day.
      </p>
      {(error || status.lastError) && <p role="alert" className="text-xs text-port-warning">{error || status.lastError}</p>}
    </div>
  );
}
