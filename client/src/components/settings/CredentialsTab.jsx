import { useEffect, useRef, useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { ExternalLink } from '../icons';
import PageSkeleton from '../ui/PageSkeleton';
import KeyFileButton from './KeyFileButton';
import ConfirmButtonPair from '../ui/ConfirmButtonPair';
import useConfirmDelete from '../../hooks/useConfirmDelete';
import { getCredentialInventory, saveCredential } from '../../services/apiSystem.js';

const SOURCE_LABEL = {
  settings: 'Settings',
  'env-file': '.env',
  'env-file-unread': '.env (not read)',
  env: 'Configured externally',
  cli: 'CLI / keychain',
  config: 'Instance config',
  none: 'Not configured',
};

const TIER_LABEL = {
  free: 'Free',
  metered: 'Metered',
  none: 'No key',
};

function statusOf(credential) {
  if (credential.verification === 'unavailable' || credential.configured == null) return 'unverified';
  return credential.configured ? 'configured' : 'missing';
}

function CredentialEditor({ credential, saving, saveKey }) {
  const [draft, setDraft] = useState('');
  const [fileNotice, setFileNotice] = useState('');
  const { isConfirming, requestDelete, cancelDelete } = useConfirmDelete();

  const submit = async value => {
    cancelDelete();
    setFileNotice('');
    if (await saveKey(credential, value)) setDraft('');
  };

  return (
    <div className="space-y-2">
      <label htmlFor={`credential-${credential.id}`} className="block text-sm">New {credential.label} key</label>
      <input id={`credential-${credential.id}`} type="password" autoComplete="new-password"
        value={draft} disabled={saving}
        onChange={event => setDraft(event.target.value)}
        className="w-full bg-port-bg border border-port-border rounded p-2" />
      {credential.keyFile && (
        <KeyFileButton id={`credential-${credential.id}-file`} accept={credential.keyFile} disabled={saving}
          ariaLabel={`Open ${credential.keyFile} key file for ${credential.label}`}
          onLoad={(text, name) => {
            setDraft(text);
            setFileNotice(`Loaded ${name}. Save key to store it.`);
          }} />
      )}
      <div className="flex flex-wrap gap-2">
        <button type="button" disabled={saving || !draft.trim()}
          aria-label={`Save key for ${credential.label}`}
          onClick={() => submit(draft)} className="port-btn port-btn-secondary">Save key</button>
        {isConfirming(credential.id) ? (
          <ConfirmButtonPair
            ariaLabel={`Clear the saved ${credential.label} key?`}
            prompt="Clear saved key?"
            confirmText="Clear key"
            onConfirm={() => submit('')}
            onCancel={cancelDelete}
          />
        ) : (
          <button type="button" disabled={saving || credential.source !== 'settings'}
            aria-label={`Clear saved key for ${credential.label}`}
            onClick={() => requestDelete(credential.id)} className="port-btn port-btn-secondary">Clear saved key</button>
        )}
      </div>
      {fileNotice && <p role="status" className="text-sm">{fileNotice}</p>}
    </div>
  );
}

export function CredentialsTab() {
  const [payload, setPayload] = useState(null);
  const [error, setError] = useState(null);
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState('all');
  const [editing, setEditing] = useState(null);
  const searchRef = useRef(null);
  const statusRef = useRef(null);
  const [saving, setSaving] = useState(null);
  const [receipt, setReceipt] = useState(null);

  const saveKey = async ({ id, label }, value) => {
    // The submit control is disabled during the request. Keep its keyboard position in the same card.
    const card = document.activeElement?.closest('[data-credential-id]');
    if (card?.dataset.credentialId === id) card.querySelector('button[aria-expanded]')?.focus();
    setSaving(id);
    setReceipt({ id, label, message: 'Saving…' });
    try {
      const row = await saveCredential(id, value, { silent: true });
      setPayload(previous => ({ ...previous, credentials: previous.credentials.map(item => item.id === id ? row : item) }));
      setReceipt({ id, label, message: value ? 'Key saved privately.' : 'Saved key cleared. External credentials may still apply.' });
      const currentFilter = statusRef.current?.value;
      if (currentFilter !== 'all' && currentFilter !== statusOf(row) && card?.contains(document.activeElement)) {
        searchRef.current?.focus();
      }
      return true;
    } catch (err) {
      setReceipt({ id, label, message: err.message });
      return false;
    } finally {
      setSaving(null);
    }
  };

  const load = () => {
    setError(null);
    getCredentialInventory({ silent: true })
      .then((data) => {
        if (!Array.isArray(data?.credentials)) throw new Error('Failed to load credentials');
        setPayload(data);
      })
      .catch((err) => {
        setError(err);
      });
  };

  useEffect(() => {
    load();
  }, []);

  if (error) {
    return (
      <div className="space-y-3 max-w-3xl">
        <p role="alert" className="text-sm text-port-error">{error.message || 'Failed to load credentials'}</p>
        <button
          type="button"
          onClick={load}
          className="port-btn port-btn-secondary"
        >
          Retry
        </button>
      </div>
    );
  }

  if (payload == null) return <PageSkeleton header="none" label="Loading credentials" layout="grid" gridColsClass="lg:grid-cols-2" cards={4} sidebar={false} />;

  // Cards read alphabetically by service name, whatever order the inventory arrives in.
  const credentials = [...payload.credentials].sort((a, b) => String(a.label ?? a.id).localeCompare(String(b.label ?? b.id), 'en', { sensitivity: 'base' }));

  const needle = query.trim().toLowerCase();
  const visible = credentials.filter(row =>
    (status === 'all' || statusOf(row) === status)
    && [row.label, row.id, row.unlocks].some(field => field?.toLowerCase().includes(needle))
  );
  const clearFilters = () => {
    setQuery('');
    setStatus('all');
    setEditing(null);
    searchRef.current?.focus();
  };

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-lg font-semibold text-port-text">Credentials</h2>
        <p className="text-sm text-port-text-muted mt-1">
          {payload.headline || 'Most of PortOS works with no key at all.'}
          {' '}
          Saved keys stay private on this install. Enter a new key to replace one.
        </p>
      </div>

      <div className="flex flex-wrap items-end gap-2">
        <label className="grid flex-auto gap-1 text-sm" htmlFor="credential-search">
          Search integrations
          <input ref={searchRef} id="credential-search" type="search" value={query}
            onChange={event => { setQuery(event.target.value); setEditing(null); }}
            className="min-h-[44px] min-w-0 rounded border border-port-border bg-port-bg px-3 text-base" />
        </label>
        <label className="grid gap-1 text-sm" htmlFor="credential-status">
          Status
          <select ref={statusRef} id="credential-status" value={status}
            onChange={event => { setStatus(event.target.value); setEditing(null); }}
            className="min-h-[44px] rounded border border-port-border bg-port-bg px-2 text-base">
            <option value="all">All statuses</option>
            <option value="configured">Configured keys</option>
            <option value="missing">Missing</option>
            <option value="unverified">Unverified</option>
          </select>
        </label>
        {(query || status !== 'all') && <button type="button" className="port-btn port-btn-secondary" onClick={clearFilters}>Clear filters</button>}
      </div>
      {receipt && !visible.some(row => row.id === receipt.id) && <p role="status" className="text-sm">{receipt.label}: {receipt.message}</p>}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3 items-start">
        {visible.map((credential) => {
          const configured = credential.configured === true;
          const verificationUnavailable = statusOf(credential) === 'unverified';
          return (
            <div
              key={credential.id}
              data-credential-id={credential.id}
              className="bg-port-card border border-port-border rounded-lg p-4 space-y-2"
            >
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0">
                  <h3 className="text-sm font-semibold text-port-text">{credential.label}</h3>
                  <p className="text-sm text-port-text-muted mt-1">{credential.unlocks}</p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <span className={`inline-flex items-center min-h-[28px] px-2 rounded text-xs ${
                    verificationUnavailable
                      ? 'bg-port-warning/15 text-port-warning'
                      : configured
                        ? 'bg-port-success/15 text-port-success'
                        : 'bg-port-border/60 text-port-text-muted'
                  }`}>
                    {verificationUnavailable ? 'Could not verify' : configured ? 'Configured' : 'Not configured'}
                  </span>
                  <span className="inline-flex items-center min-h-[28px] px-2 rounded text-xs bg-port-bg text-port-text-muted">
                    {verificationUnavailable && credential.source === 'none'
                      ? 'Status unknown'
                      : SOURCE_LABEL[credential.source] || SOURCE_LABEL.none}
                  </span>
                  {credential.tier && credential.tier !== 'none' && (
                    <span className="inline-flex items-center min-h-[28px] px-2 rounded text-xs bg-port-bg text-port-text-muted">
                      {TIER_LABEL[credential.tier] || credential.tier}
                    </span>
                  )}
                </div>
              </div>

              {credential.source === 'env-file-unread' && (
                <p className="text-xs text-port-warning">
                  A key is in .env, but this feature does not read it from there.
                  {' '}
                  {credential.editable ? 'Save it here.' : 'Add it on the provider instead.'}
                </p>
              )}

              {credential.unavailableFeatures?.length > 0 && (
                <p className="text-xs text-port-warning">
                  Currently unavailable:
                  {' '}
                  {credential.unavailableFeatures.map((feature) => feature.label).join(', ')}
                </p>
              )}

              <div className="flex flex-wrap items-center gap-2">
                {credential.editable && (
                  <button type="button" aria-expanded={editing === credential.id}
                    aria-label={`${editing === credential.id ? 'Close' : configured ? 'Edit' : 'Set up'} ${credential.label} key`}
                    onClick={() => setEditing(editing === credential.id ? null : credential.id)}
                    className="port-btn port-btn-secondary min-h-[44px] min-w-[44px]">
                    {editing === credential.id ? 'Close editor' : configured ? 'Edit key' : 'Set up key'}
                  </button>
                )}
                {credential.configurePath && credential.configurePath !== '/settings/credentials' && (
                  <Link
                    to={credential.configurePath}
                    className="inline-flex min-h-[44px] items-center text-sm text-port-accent hover:underline"
                  >
                    Open {credential.label} settings
                  </Link>
                )}
                {credential.getUrl && (
                  <a
                    href={credential.getUrl}
                    aria-label={`Get a key for ${credential.label}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center justify-center gap-1 min-h-[44px] px-3 text-sm text-port-accent hover:underline"
                  >
                    Get a key
                    <ExternalLink size={14} />
                  </a>
                )}
              </div>
              {credential.editable && editing === credential.id && (
                <CredentialEditor credential={credential} saving={saving !== null} saveKey={saveKey} />
              )}
              {receipt?.id === credential.id && <p role="status" className="text-sm">{receipt.message}</p>}
            </div>
          );
        })}
        {visible.length === 0 && credentials.length > 0 && <p className="text-sm text-port-text-muted">No integrations match these filters.</p>}
        {credentials.length === 0 && (
          <div className="bg-port-card border border-port-border rounded-lg p-4 text-sm text-port-text-muted">
            No credentials are registered for this version of PortOS.
          </div>
        )}
      </div>
    </div>
  );
}

export default CredentialsTab;
