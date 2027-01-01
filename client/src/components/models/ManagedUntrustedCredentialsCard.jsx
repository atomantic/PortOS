import { useEffect, useRef, useState } from 'react';
import { getApps } from '../../services/apiApps.js';
import { getSettings } from '../../services/apiSystem.js';
import {
  getManagedUntrustedCredentials,
  issueManagedUntrustedCredential,
  revokeManagedUntrustedCredential,
} from '../../services/apiManagedUntrusted.js';
import { copyToClipboard } from '../../lib/clipboard.js';
import GuardDisclosure from './GuardDisclosure.jsx';
import { KeyRound } from '../icons';
import { formatCount, formatDateNumeric } from '../../lib/formatters';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import toast from '../ui/Toast';
import { UNTRUSTED_CONTENT_SOURCES, UNTRUSTED_CONTENT_SOURCE_LABELS } from '../../lib/untrustedContentSources';

const INPUT_CLASS = 'w-full min-w-0 px-3 py-2 bg-port-bg border border-port-border rounded-lg text-sm text-port-text pointer-coarse:min-h-11 pointer-coarse:text-base';
const BUTTON_CLASS = 'port-btn port-btn-secondary text-xs whitespace-normal';
const DEFAULT_SOURCES = ['social-message', 'social-reply'];
const toggle = (list, value) => (list.includes(value) ? list.filter(item => item !== value) : [...list, value]);

function describeScopeChanges(existing, next) {
  const existingSources = Array.isArray(existing.sources) ? existing.sources : [];
  const existingPresets = Array.isArray(existing.actorPresets) ? existing.actorPresets : [];
  const added = [
    ...next.sources.filter(source => !existingSources.includes(source)).map(source => UNTRUSTED_CONTENT_SOURCE_LABELS[source] || source),
    ...next.actorPresets.filter(preset => !existingPresets.includes(preset)).map(preset => `preset ${preset}`),
    ...(next.repoScan && !existing.repoScan ? ['repository scans'] : []),
  ];
  const removed = [
    ...existingSources.filter(source => !next.sources.includes(source)).map(source => UNTRUSTED_CONTENT_SOURCE_LABELS[source] || source),
    ...existingPresets.filter(preset => !next.actorPresets.includes(preset)).map(preset => `preset ${preset}`),
    ...(!next.repoScan && existing.repoScan ? ['repository scans'] : []),
  ];
  if (added.length === 0 && removed.length === 0) return 'Scopes unchanged.';
  return [
    added.length > 0 ? `Added: ${added.join(', ')}.` : '',
    removed.length > 0 ? `Removed: ${removed.join(', ')}.` : '',
  ].filter(Boolean).join(' ');
}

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
  const [loadedPresetIds, setLoadedPresetIds] = useState([]);
  const presetIds = savedPresetIds ?? loadedPresetIds;
  const [error, setError] = useState('');
  const [appId, setAppId] = useState('');
  const [sources, setSources] = useState(DEFAULT_SOURCES);
  const [actorPresets, setActorPresets] = useState([]);
  const [repoScan, setRepoScan] = useState(false);
  const [ttlDays, setTtlDays] = useState(30);
  const [busy, setBusy] = useState(false);
  const [issued, setIssued] = useState(null);
  const [confirmRevoke, setConfirmRevoke] = useState(null);
  const [confirmRotate, setConfirmRotate] = useState(false);
  const [conflict, setConflict] = useState('');
  const issueButtonRef = useRef(null);

  const load = () => Promise.all([
    getManagedUntrustedCredentials({ silent: true }),
    getApps({ silent: true, view: 'nav' }),
    getSettings({ silent: true }),
  ]).then(([list, appList, settings]) => {
    if (!Array.isArray(list?.credentials) || !Array.isArray(appList)) throw new Error('Invalid managed app list');
    setCredentials(list.credentials);
    setApps(appList.filter(app => !app.archived));
    setLoadedPresetIds((settings.untrustedContent?.actorPresets || []).map(preset => preset.id));
    setError('');
  }).catch(() => setError('Could not load managed app credentials.'));
  useEffect(() => { load(); }, []);
  useEffect(() => {
    if (!Array.isArray(savedPresetIds)) return;
    // A preset that was removed can no longer be granted.
    setActorPresets(current => current.filter(id => savedPresetIds.includes(id)));
  }, [savedPresetIds]);

  const appName = id => apps.find(app => app.id === id)?.name || id;
  const existingCredential = credentials?.find(entry => entry.appId === appId) || null;
  const selectApp = nextAppId => {
    const existing = credentials?.find(entry => entry.appId === nextAppId);
    setConfirmRotate(false);
    setConflict('');
    if (existing) {
      setSources(Array.isArray(existing.sources) ? [...existing.sources] : DEFAULT_SOURCES);
      setActorPresets(Array.isArray(existing.actorPresets) ? existing.actorPresets.filter(id => presetIds.includes(id)) : []);
      setRepoScan(Boolean(existing.repoScan));
    } else if (appId) {
      setSources(DEFAULT_SOURCES);
      setActorPresets([]);
      setRepoScan(false);
    }
    setAppId(nextAppId);
  };
  const issue = () => {
    setBusy(true);
    const expectedCreatedAt = existingCredential ? existingCredential.createdAt : null;
    issueManagedUntrustedCredential(appId, { sources, actorPresets, repoScan, ttlDays: Number(ttlDays), expectedCreatedAt })
      .then(({ credential, ...record }) => {
        setIssued({ appId: record.appId, credential });
        setCredentials(current => [...(current || []).filter(entry => entry.appId !== record.appId), record]);
        setConfirmRotate(false);
        setConflict('');
      })
      .catch(err => {
        if (err?.status === 409 || err?.code === 'MANAGED_UNTRUSTED_CREDENTIAL_CONFLICT') {
          setConfirmRotate(false);
          setConflict(err.message || 'Credentials changed in another session. Review the updated list before continuing.');
          return load();
        }
      })
      .finally(() => setBusy(false));
  };
  const revoke = id => {
    setBusy(true);
    revokeManagedUntrustedCredential(id)
      .then(() => {
        setCredentials(current => (current || []).filter(entry => entry.appId !== id));
        if (issued?.appId === id) setIssued(null);
        if (appId === id) {
          setConfirmRotate(false);
          setConflict('');
        }
        toast.success('Credential revoked');
      })
      .catch(() => {})
      .finally(() => { setBusy(false); setConfirmRevoke(null); });
  };
  const canIssue = appId && sources.length > 0 && Number(ttlDays) >= 1 && Number(ttlDays) <= 365;

  return (
    <GuardDisclosure icon={KeyRound} title="Managed app credentials" data-testid="managed-untrusted-credentials"
      value={error ? <span className="text-port-warning">Unavailable</span> : issued ? 'Copy credential' : credentials ? formatCount(credentials.length) : 'Loading…'}>
      <p className="text-xs text-port-text-muted max-w-2xl">Grant a local app access to selected sources, presets and scans. Credentials work only on this machine and never grant host control.</p>
      {error && <p role="alert" className="text-xs text-port-warning">{error} <button type="button" onClick={load} className="underline pointer-coarse:min-h-11 pointer-coarse:px-2">Retry</button></p>}
      {conflict && <p role="alert" data-testid="managed-untrusted-conflict" className="text-xs text-port-warning">{conflict}</p>}
      {issued && (
        <div className="rounded-lg border border-port-warning p-3 space-y-2" data-testid="managed-untrusted-issued">
          <p className="text-xs text-port-warning">Copy this credential for {appName(issued.appId)} now. It is shown once and PortOS keeps only its digest.</p>
          <code className="block break-all text-xs text-port-text bg-port-bg p-2 rounded" data-testid="managed-untrusted-token">{issued.credential}</code>
          <div className="flex flex-wrap gap-2">
            <button type="button" className={BUTTON_CLASS} data-testid="managed-untrusted-copy"
              onClick={() => copyToClipboard(issued.credential, 'Credential copied')}>Copy</button>
            <button type="button" className={BUTTON_CLASS} data-testid="managed-untrusted-dismiss" onClick={() => setIssued(null)}>Done</button>
          </div>
        </div>
      )}
      {credentials && (
        <ul className="space-y-2" data-testid="managed-untrusted-list">
          {credentials.length === 0 && <li className="text-xs text-port-text-muted">No managed app credentials.</li>}
          {credentials.map(entry => (
            <li key={entry.appId} className="flex flex-wrap items-center gap-2 justify-between rounded-lg border border-port-border p-2 min-w-0">
              <div className="min-w-0 text-xs text-port-text">
                <span className="text-port-text">{appName(entry.appId)}</span>{' · '}
                {entry.sources.map(source => UNTRUSTED_CONTENT_SOURCE_LABELS[source] || source).join(', ')}
                {entry.actorPresets.length > 0 && ` · presets: ${entry.actorPresets.join(', ')}`}
                {entry.repoScan && ' · repository scans'}
                {' · expires '}{formatDateNumeric(entry.expiresAt)}
              </div>
              {confirmRevoke === entry.appId ? (
                <InlineConfirmRow
                  tone="error"
                  dismissOnEscape
                  question={`Revoke credential for ${appName(entry.appId)}?`}
                  confirmText="Confirm revoke"
                  confirmDisabled={busy}
                  cancelDisabled={busy}
                  onConfirm={() => revoke(entry.appId)}
                  onCancel={() => setConfirmRevoke(null)}
                  className="w-full"
                  data-testid={`managed-untrusted-revoke-confirm-${entry.appId}`}
                />
              ) : (
                <button type="button" className={BUTTON_CLASS} disabled={busy} data-testid={`managed-untrusted-revoke-${entry.appId}`} onClick={() => setConfirmRevoke(entry.appId)}>Revoke</button>
              )}
            </li>
          ))}
        </ul>
      )}
      <form className="space-y-3 max-w-3xl" onSubmit={event => {
        event.preventDefault();
        if (!canIssue) return;
        if (existingCredential) setConfirmRotate(true);
        else issue();
      }}>
        <fieldset disabled={busy || !credentials} className="space-y-3 min-w-0">
          <div className="grid grid-cols-1 @xl/guard:grid-cols-2 gap-3">
            <div>
              <label htmlFor="managed-untrusted-app" className="block text-xs text-port-text-muted mb-1">Managed app</label>
              <select id="managed-untrusted-app" data-testid="managed-untrusted-app" className={INPUT_CLASS} value={appId} onChange={event => selectApp(event.target.value)}>
                <option value="">Choose an app</option>
                {apps.map(app => <option key={app.id} value={app.id}>{app.name || app.id}</option>)}
              </select>
            </div>
            <div>
              <label htmlFor="managed-untrusted-ttl" className="block text-xs text-port-text-muted mb-1">Lifetime (days)</label>
              <input id="managed-untrusted-ttl" data-testid="managed-untrusted-ttl" className={INPUT_CLASS} type="number" min={1} max={365} step={1} required
                value={ttlDays} onChange={event => setTtlDays(event.target.value)} />
            </div>
          </div>
          <fieldset className="min-w-0">
            <legend className="text-xs text-port-text-muted mb-1">Sources</legend>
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
            <legend className="text-xs text-port-text-muted mb-1">Actor presets</legend>
            {presetIds.length === 0 ? <p className="text-xs text-port-text-muted">No saved actor presets. Add one under Actor presets and select Save.</p> : (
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
        {confirmRotate && existingCredential ? (
          <InlineConfirmRow
            tone="warning"
            dismissOnEscape
            returnFocusRef={issueButtonRef}
            question={`Rotate credential for ${appName(appId)}? The current token stops working immediately (HTTP 401).`}
            description={describeScopeChanges(existingCredential, { sources, actorPresets, repoScan })}
            confirmText={busy ? 'Rotating…' : 'Rotate credential'}
            confirmDisabled={busy || !canIssue}
            cancelDisabled={busy}
            onConfirm={issue}
            onCancel={() => setConfirmRotate(false)}
            data-testid="managed-untrusted-rotate-confirm"
          />
        ) : (
          <button ref={issueButtonRef} type="submit" data-testid="managed-untrusted-issue" disabled={busy || !canIssue} className="port-btn port-btn-tint whitespace-normal">
            {existingCredential ? 'Rotate credential' : 'Issue credential'}
          </button>
        )}
      </form>
    </GuardDisclosure>
  );
}
