import { useEffect, useState } from 'react';
import { getApps } from '../../services/apiApps.js';
import { getSettings } from '../../services/apiSystem.js';
import {
  getManagedUntrustedCredentials,
  issueManagedUntrustedCredential,
  revokeManagedUntrustedCredential,
} from '../../services/apiManagedUntrusted.js';
import { copyToClipboard } from '../../lib/clipboard.js';
import { formatDateNumeric } from '../../lib/formatters';
import toast from '../ui/Toast';
import { UNTRUSTED_CONTENT_SOURCES, UNTRUSTED_CONTENT_SOURCE_LABELS } from '../../lib/untrustedContentSources';

const INPUT_CLASS = 'w-full min-w-0 px-3 py-2 bg-port-bg border border-port-border rounded-lg text-sm text-port-text pointer-coarse:min-h-11';
const BUTTON_CLASS = 'px-3 py-2 text-xs pointer-coarse:min-h-11 rounded border border-port-border text-gray-300 hover:bg-port-border/40 disabled:opacity-50';
const DEFAULT_SOURCES = ['social-message', 'social-reply'];
const toggle = (list, value) => (list.includes(value) ? list.filter(item => item !== value) : [...list, value]);

/**
 * Issue and revoke the scoped `mu1_` credentials managed apps use for the
 * managed untrusted-content API (docs/MANAGED_UNTRUSTED_API.md). A new token is
 * shown once, held only in this component's state, and cleared on dismiss.
 *
 * `savedPresetIds` is the actor preset list the policy panel just stored. When
 * it changes, the card offers that list in place of the one it read on mount.
 */
export default function ManagedUntrustedCredentialsCard({ savedPresetIds } = {}) {
  const [credentials, setCredentials] = useState(null);
  const [apps, setApps] = useState([]);
  const [presetIds, setPresetIds] = useState([]);
  const [error, setError] = useState('');
  const [appId, setAppId] = useState('');
  const [sources, setSources] = useState(DEFAULT_SOURCES);
  const [actorPresets, setActorPresets] = useState([]);
  const [repoScan, setRepoScan] = useState(false);
  const [ttlDays, setTtlDays] = useState(30);
  const [busy, setBusy] = useState(false);
  const [issued, setIssued] = useState(null);
  const [confirmRevoke, setConfirmRevoke] = useState(null);

  const load = () => Promise.all([
    getManagedUntrustedCredentials({ silent: true }),
    getApps({ silent: true }),
    getSettings({ silent: true }),
  ]).then(([list, appList, settings]) => {
    setCredentials(list.credentials || []);
    setApps((Array.isArray(appList) ? appList : []).filter(app => !app.archived));
    setPresetIds((settings.untrustedContent?.actorPresets || []).map(preset => preset.id));
    setError('');
  }).catch(() => setError('Could not load managed app credentials.'));
  useEffect(() => { load(); }, []);
  useEffect(() => {
    if (!Array.isArray(savedPresetIds)) return;
    setPresetIds(savedPresetIds);
    // A preset that was removed can no longer be granted.
    setActorPresets(current => current.filter(id => savedPresetIds.includes(id)));
  }, [savedPresetIds]);

  const appName = id => apps.find(app => app.id === id)?.name || id;
  const issue = () => {
    setBusy(true);
    issueManagedUntrustedCredential(appId, { sources, actorPresets, repoScan, ttlDays: Number(ttlDays) })
      .then(({ credential, ...record }) => {
        setIssued({ appId: record.appId, credential });
        setCredentials(current => [...(current || []).filter(entry => entry.appId !== record.appId), record]);
      })
      .catch(() => {})
      .finally(() => setBusy(false));
  };
  const revoke = id => {
    setBusy(true);
    revokeManagedUntrustedCredential(id)
      .then(() => {
        setCredentials(current => (current || []).filter(entry => entry.appId !== id));
        if (issued?.appId === id) setIssued(null);
        toast.success('Credential revoked');
      })
      .catch(() => {})
      .finally(() => { setBusy(false); setConfirmRevoke(null); });
  };
  const canIssue = appId && sources.length > 0 && Number(ttlDays) >= 1 && Number(ttlDays) <= 365;

  return (
    <div className="border-t border-port-border pt-4 space-y-3 min-w-0" data-testid="managed-untrusted-credentials">
      <h3 className="text-sm font-medium text-white">Managed app credentials</h3>
      <p className="text-sm text-gray-300 max-w-2xl">A managed app that reads untrusted social content uses a scoped credential for screened analysis, actor presets, reply classification and repository scans. The credential works only for a local app on this machine and never grants host control.</p>
      {error && <p role="alert" className="text-xs text-port-warning">{error} <button type="button" onClick={load} className="underline pointer-coarse:min-h-11 pointer-coarse:px-2">Retry</button></p>}
      {issued && (
        <div className="rounded-lg border border-port-warning p-3 space-y-2" data-testid="managed-untrusted-issued">
          <p className="text-xs text-port-warning">Copy this credential for {appName(issued.appId)} now. It is shown once and PortOS keeps only its digest.</p>
          <code className="block break-all text-xs text-white bg-port-bg p-2 rounded" data-testid="managed-untrusted-token">{issued.credential}</code>
          <div className="flex flex-wrap gap-2">
            <button type="button" className={BUTTON_CLASS} data-testid="managed-untrusted-copy"
              onClick={() => copyToClipboard(issued.credential, 'Credential copied')}>Copy</button>
            <button type="button" className={BUTTON_CLASS} data-testid="managed-untrusted-dismiss" onClick={() => setIssued(null)}>Done</button>
          </div>
        </div>
      )}
      {credentials && (
        <ul className="space-y-2" data-testid="managed-untrusted-list">
          {credentials.length === 0 && <li className="text-xs text-gray-500">No managed app credentials.</li>}
          {credentials.map(entry => (
            <li key={entry.appId} className="flex flex-wrap items-center gap-2 justify-between rounded-lg border border-port-border p-2 min-w-0">
              <div className="min-w-0 text-xs text-gray-300">
                <span className="text-white">{appName(entry.appId)}</span>{' · '}
                {entry.sources.map(source => UNTRUSTED_CONTENT_SOURCE_LABELS[source] || source).join(', ')}
                {entry.actorPresets.length > 0 && ` · presets: ${entry.actorPresets.join(', ')}`}
                {entry.repoScan && ' · repository scans'}
                {' · expires '}{formatDateNumeric(entry.expiresAt)}
              </div>
              {confirmRevoke === entry.appId ? (
                <span className="flex gap-2">
                  <button type="button" className={BUTTON_CLASS} disabled={busy} data-testid={`managed-untrusted-revoke-confirm-${entry.appId}`} onClick={() => revoke(entry.appId)}>Confirm revoke</button>
                  <button type="button" className={BUTTON_CLASS} disabled={busy} onClick={() => setConfirmRevoke(null)}>Cancel</button>
                </span>
              ) : (
                <button type="button" className={BUTTON_CLASS} disabled={busy} data-testid={`managed-untrusted-revoke-${entry.appId}`} onClick={() => setConfirmRevoke(entry.appId)}>Revoke</button>
              )}
            </li>
          ))}
        </ul>
      )}
      <form className="space-y-3 max-w-3xl" onSubmit={event => { event.preventDefault(); if (canIssue) issue(); }}>
        <fieldset disabled={busy || !credentials} className="space-y-3 min-w-0">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label htmlFor="managed-untrusted-app" className="block text-xs text-gray-400 mb-1">Managed app</label>
              <select id="managed-untrusted-app" data-testid="managed-untrusted-app" className={INPUT_CLASS} value={appId} onChange={event => setAppId(event.target.value)}>
                <option value="">Choose an app</option>
                {apps.map(app => <option key={app.id} value={app.id}>{app.name || app.id}</option>)}
              </select>
            </div>
            <div>
              <label htmlFor="managed-untrusted-ttl" className="block text-xs text-gray-400 mb-1">Lifetime (days)</label>
              <input id="managed-untrusted-ttl" data-testid="managed-untrusted-ttl" className={INPUT_CLASS} type="number" min={1} max={365} step={1} required
                value={ttlDays} onChange={event => setTtlDays(event.target.value)} />
            </div>
          </div>
          <fieldset className="min-w-0">
            <legend className="text-xs text-gray-400 mb-1">Sources</legend>
            <div className="flex flex-wrap gap-x-4 gap-y-1">
              {UNTRUSTED_CONTENT_SOURCES.map(source => (
                <label key={source} className="flex items-center gap-2 text-xs text-port-text pointer-coarse:min-h-11">
                  <input type="checkbox" data-testid={`managed-untrusted-source-${source}`} checked={sources.includes(source)} onChange={() => setSources(current => toggle(current, source))} />
                  {UNTRUSTED_CONTENT_SOURCE_LABELS[source] || source}
                </label>
              ))}
            </div>
          </fieldset>
          <fieldset className="min-w-0">
            <legend className="text-xs text-gray-400 mb-1">Actor presets</legend>
            {presetIds.length === 0 ? <p className="text-xs text-gray-500">No saved actor presets. Add one under Content safety policies, then select “Save content policies”.</p> : (
              <div className="flex flex-wrap gap-x-4 gap-y-1">
                {presetIds.map(id => (
                  <label key={id} className="flex items-center gap-2 text-xs text-port-text pointer-coarse:min-h-11">
                    <input type="checkbox" data-testid={`managed-untrusted-preset-${id}`} checked={actorPresets.includes(id)} onChange={() => setActorPresets(current => toggle(current, id))} />
                    {id}
                  </label>
                ))}
              </div>
            )}
          </fieldset>
          <label className="flex items-center gap-2 text-xs text-port-text pointer-coarse:min-h-11">
            <input type="checkbox" data-testid="managed-untrusted-repo-scan" checked={repoScan} onChange={event => setRepoScan(event.target.checked)} />
            Allow repository malware scans (each scan queues a Chief of Staff agent)
          </label>
        </fieldset>
        <button type="submit" data-testid="managed-untrusted-issue" disabled={busy || !canIssue} className="port-studio-btn port-studio-btn-primary">
          {credentials?.some(entry => entry.appId === appId) ? 'Rotate credential' : 'Issue credential'}
        </button>
      </form>
    </div>
  );
}
