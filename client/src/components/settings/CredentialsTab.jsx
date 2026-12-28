import { useEffect, useState } from 'react';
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

export function CredentialsTab() {
  const [payload, setPayload] = useState(null);
  const [error, setError] = useState(null);
  const [drafts, setDrafts] = useState({});
  const [saving, setSaving] = useState(null);
  const [receipt, setReceipt] = useState(null);
  const { isConfirming, requestDelete, cancelDelete } = useConfirmDelete();

  const saveKey = (id, value) => {
    cancelDelete();
    setSaving(id);
    setReceipt({ id, message: 'Saving…' });
    saveCredential(id, value, { silent: true }).then(row => {
      setPayload(previous => ({ ...previous, credentials: previous.credentials.map(item => item.id === id ? row : item) }));
      setDrafts(previous => ({ ...previous, [id]: '' }));
      setReceipt({ id, message: value ? 'Key saved privately.' : 'Saved key cleared. External credentials may still apply.' });
    }).catch(err => setReceipt({ id, message: err.message })).finally(() => setSaving(null));
  };

  const load = () => {
    setError(null);
    getCredentialInventory({ silent: true })
      .then((data) => {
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
          className="inline-flex items-center justify-center min-h-[44px] px-3 text-sm bg-port-border hover:bg-port-border/70 text-port-text rounded transition-colors"
        >
          Retry
        </button>
      </div>
    );
  }

  if (payload == null) return <PageSkeleton header="none" label="Loading credentials" layout="grid" gridColsClass="lg:grid-cols-2" cards={4} sidebar={false} />;

  // Cards read alphabetically by service name, whatever order the inventory arrives in.
  const credentials = [...(payload.credentials || [])].sort((a, b) => String(a.label ?? a.id).localeCompare(String(b.label ?? b.id), 'en', { sensitivity: 'base' }));

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-lg font-semibold text-port-text">Credentials</h2>
        <p className="text-sm text-port-text-muted mt-1">
          {payload.headline || 'Most of PortOS works with no key at all.'}
          {' '}
          This page shows presence and where a value resolved from — never the value itself. Save or rotate supported integration keys here. Keys stay on this install in the private data store; blank inputs never reveal saved values.
        </p>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
        {credentials.map((credential) => {
          const configured = credential.configured === true;
          const verificationUnavailable = credential.verification === 'unavailable';
          return (
            <div
              key={credential.id}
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
                      ? 'bg-amber-500/15 text-amber-300'
                      : configured
                        ? 'bg-emerald-500/15 text-emerald-300'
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
                <p className="text-xs text-amber-300/90">
                  A key is in .env, but this feature does not read it from there.
                  {' '}
                  {credential.editable ? 'Save it here.' : 'Add it on the provider instead.'}
                </p>
              )}

              {credential.unavailableFeatures?.length > 0 && (
                <p className="text-xs text-amber-300/90">
                  Currently unavailable:
                  {' '}
                  {credential.unavailableFeatures.map((feature) => feature.label).join(', ')}
                </p>
              )}

              {credential.editable && (
                <div className="space-y-2">
                  <label htmlFor={`credential-${credential.id}`} className="block text-sm">New {credential.label} key</label>
                  <input id={`credential-${credential.id}`} type="password" autoComplete="new-password"
                    value={drafts[credential.id] || ''} disabled={saving !== null}
                    onChange={event => setDrafts(previous => ({ ...previous, [credential.id]: event.target.value }))}
                    className="w-full bg-port-bg border border-port-border rounded p-2" />
                  {credential.keyFile && (
                    <KeyFileButton id={`credential-${credential.id}-file`} accept={credential.keyFile} disabled={saving !== null}
                      ariaLabel={`Open ${credential.keyFile} key file for ${credential.label}`}
                      onLoad={(text, name) => {
                        setDrafts(previous => ({ ...previous, [credential.id]: text }));
                        setReceipt({ id: credential.id, message: `Loaded ${name}. Save key to store it.` });
                      }} />
                  )}
                  <div className="flex flex-wrap gap-2">
                    <button type="button" disabled={saving !== null || !drafts[credential.id]?.trim()}
                      aria-label={`Save key for ${credential.label}`}
                      onClick={() => saveKey(credential.id, drafts[credential.id])} className="px-3 py-2 rounded bg-port-border disabled:opacity-50">Save key</button>
                    {isConfirming(credential.id) ? (
                      <ConfirmButtonPair
                        ariaLabel={`Clear the saved ${credential.label} key?`}
                        prompt="Clear saved key?"
                        confirmText="Clear key"
                        onConfirm={() => saveKey(credential.id, '')}
                        onCancel={cancelDelete}
                      />
                    ) : (
                      <button type="button" disabled={saving !== null || credential.source !== 'settings'}
                        aria-label={`Clear saved key for ${credential.label}`}
                        onClick={() => requestDelete(credential.id)} className="px-3 py-2 rounded bg-port-border disabled:opacity-50">Clear saved key</button>
                    )}
                  </div>
                  {receipt?.id === credential.id && <p role="status" className="text-sm">{receipt.message}</p>}
                </div>
              )}
              <div className="flex flex-wrap gap-2 pt-1">
                {credential.configurePath && credential.configurePath !== '/settings/credentials' && (
                  <Link
                    to={credential.configurePath}
                    className="inline-flex items-center justify-center min-h-[44px] px-3 text-sm bg-port-border hover:bg-port-border/70 text-port-text rounded transition-colors"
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
            </div>
          );
        })}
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
