import ListLoadError from '../ui/ListLoadError';
import { useEffect, useRef, useState } from 'react';
import { Link } from '../../lib/router/index.js';
import {
  Contact, Loader2, RefreshCw, ShieldCheck, ShieldAlert,
  Users, UserPlus, ExternalLink,
} from '../icons';
import toast from '../ui/Toast';
import FullDiskAccessSteps from '../ui/FullDiskAccessSteps';
import BrailleSpinner from '../BrailleSpinner';
import { formatCount, formatDateTime } from '../../lib/formatters';
import { pluralize } from '../../lib/textUtils';
import { failureMessage } from './failureMessage';
import {
  getContactsStatus,
  checkContactsSetup,
  syncContacts,
  enrichTribeFromContacts,
  suggestTribeFromContacts,
  importContactToTribe,
  clearContactsCache,
} from '../../services/apiContacts.js';
import useSwapFocus from '../../hooks/useSwapFocus.js';

// Comms → Contacts (#2415). Opt-in read of macOS AddressBook → local cache
// for iMessage name resolution + Tribe phone/email fill. Never writes Contacts.
export default function ContactsTab() {
  const [loading, setLoading] = useState(true);
  const [status, setStatus] = useState(null);
  const [statusError, setStatusError] = useState(null);
  const [setup, setSetup] = useState(null);
  const [checking, setChecking] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [enriching, setEnriching] = useState(false);
  const [suggestions, setSuggestions] = useState([]);
  const [loadingSuggest, setLoadingSuggest] = useState(false);
  const [importingId, setImportingId] = useState(null);
  // True only after a successful load, so an empty result reads as "No suggestions" and a failure does not.
  const [suggestionsLoaded, setSuggestionsLoaded] = useState(false);
  const [confirmingClear, setConfirmingClear] = useState(false);
  const clearRef = useSwapFocus(confirmingClear);
  const [clearing, setClearing] = useState(false);

  const statusRequest = useRef(0);
  const reload = async () => {
    const request = ++statusRequest.current;
    setLoading(true);
    await getContactsStatus({ silent: true })
      .then((data) => {
        if (request !== statusRequest.current) return;
        setStatus(data);
        setStatusError(null);
      })
      .catch((error) => { if (request === statusRequest.current) setStatusError(error); })
      .finally(() => { if (request === statusRequest.current) setLoading(false); });
  };

  useEffect(() => {
    reload();
  }, []);

  const handleCheck = async () => {
    setChecking(true);
    const report = await checkContactsSetup({ silent: true }).catch((err) => ({ ok: false, error: err.message, toasted: Boolean(err.toasted) }));
    setChecking(false);
    setSetup(report);
    if (report?.ok) toast.success(`Apple Contacts OK — ${pluralize(report.sourceCount ?? 0, 'source')}, ${pluralize(report.rawContactRows ?? 0, 'contact record')}`);
    else if (!report?.toasted) toast.error(report?.fullDiskAccessRequired ? 'Full Disk Access required' : (report?.error || 'Contacts not reachable'));
  };

  const handleSync = async () => {
    setSyncing(true);
    const result = await syncContacts({ silent: true }).catch((err) => ({ ok: false, error: err.message, toasted: Boolean(err.toasted) }));
    setSyncing(false);
    if (result?.ok) {
      toast.success(`Synced ${pluralize(result.contactCount, 'contact')} from ${pluralize(result.sourceCount, 'source')}`);
      await reload();
    } else {
      if (!result?.toasted) toast.error(result?.fullDiskAccessRequired ? 'Full Disk Access required' : (result?.error || 'Sync failed'));
      setSetup(result);
    }
  };

  const handleEnrich = async ({ dryRun }) => {
    setEnriching(true);
    let failure = null;
    const result = await enrichTribeFromContacts({ dryRun, silent: true }).catch((err) => { failure = err; return null; });
    setEnriching(false);
    if (!result) {
      toast.error(failureMessage('Could not enrich Tribe from Contacts', failure));
      return;
    }
    if (dryRun) {
      toast.success(`Would update ${result.matched === 1 ? '1 person' : `${result.matched} people`} in Tribe`);
    } else {
      toast.success(`Updated phones/emails for ${result.updated === 1 ? '1 person' : `${result.updated} people`} in Tribe`);
    }
  };

  const loadSuggestions = async () => {
    setLoadingSuggest(true);
    let failure = null;
    const res = await suggestTribeFromContacts({ limit: 30, silent: true }).catch((err) => { failure = err; return null; });
    setLoadingSuggest(false);
    setSuggestions(res?.suggestions || []);
    setSuggestionsLoaded(Boolean(res));
    if (!res) toast.error(failureMessage('Could not load Tribe suggestions', failure));
  };

  const handleClearCache = async () => {
    setClearing(true);
    let failure = null;
    const result = await clearContactsCache({ silent: true }).catch((err) => { failure = err; return null; });
    setClearing(false);
    setConfirmingClear(false);
    if (!result) {
      toast.error(failureMessage('Could not clear the Contacts cache', failure));
      return;
    }
    toast.success('Cleared cached contacts');
    setSuggestions([]);
    setSuggestionsLoaded(false);
    await reload();
  };

  const suggestionKey = (s, index) => s.contactId || s.handle || `${s.displayName}:${index}`;

  const handleImport = async (s, key) => {
    setImportingId(key);
    let failure = null;
    const result = await importContactToTribe({
      contactId: s.contactId || undefined,
      name: s.displayName,
      phones: s.phones,
      emails: s.emails,
      organization: s.organization || undefined,
      ring: 'tribe',
    }, { silent: true }).catch((err) => { failure = err; return null; });
    setImportingId(null);
    if (!result) {
      toast.error(failureMessage('Could not import the contact to Tribe', failure));
      return;
    }
    toast.success(result.created ? `Added ${result.person?.name} to Tribe` : `${result.person?.name} already in Tribe`);
    setSuggestions((prev) => prev.filter((x) => x !== s));
  };

  if (loading && !status && !statusError) return <BrailleSpinner />;

  const cache = status?.cache;
  const last = status?.state?.lastResult;
  // A failed or absent status read is `null` (unknown); only a successful read yields a real count, so 0 means fetched-and-empty.
  const statusReady = Boolean(status) && !statusError;
  const contactCount = statusReady ? (cache?.contactCount ?? 0) : null;
  const hasContacts = contactCount !== null && contactCount > 0;
  // The server takes turns between a sync and a clear; the UI refuses to start the other while one runs.
  const cacheBusy = syncing || clearing;

  return (
    <div className="space-y-6">
      <div className="bg-port-card border border-port-border rounded-lg p-4 sm:p-6">
        <div className="flex items-center gap-2 mb-2">
          <Contact size={16} className="text-port-accent" />
          <h2 className="text-lg font-semibold text-white">macOS Contacts</h2>
        </div>
        <p className="text-sm text-gray-400 mb-4">
          Reads your local Apple Contacts databases read-only into a machine-local cache.
          Used to show names (and companies) on{' '}
          <Link to="/messages/imessage" className="text-port-accent hover:underline">Comms → iMessage</Link>
          {' '}and to fill missing phones/emails on{' '}
          <Link to="/tribe" className="text-port-accent hover:underline">Tribe</Link>
          {' '}people. Never writes Apple Contacts. Requires{' '}
          <strong>Full Disk Access</strong> for the PortOS process (same as iMessage).
        </p>

        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={handleCheck}
            disabled={checking}
            className="inline-flex items-center justify-center gap-2 min-h-[40px] px-4 py-2 bg-port-bg border border-port-border hover:border-port-accent text-gray-200 rounded-lg text-sm transition-colors disabled:opacity-40"
          >
            {checking ? <Loader2 size={14} className="animate-spin" /> : <ShieldCheck size={14} />}
            Check setup
          </button>
          <button
            type="button"
            onClick={handleSync}
            disabled={cacheBusy}
            className="inline-flex items-center justify-center gap-2 min-h-[40px] px-4 py-2 bg-port-accent/20 hover:bg-port-accent/30 text-port-accent rounded-lg text-sm transition-colors disabled:opacity-40"
          >
            {syncing ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
            Sync Contacts now
          </button>
        </div>
      </div>

      {setup && (
        <div
          role={setup.ok ? 'status' : 'alert'}
          className={`bg-port-card border rounded-lg p-4 sm:p-6 ${setup.ok ? 'border-port-success/40' : 'border-port-error/40'}`}
        >
          <div className="flex items-center gap-2 mb-2">
            {setup.ok
              ? <ShieldCheck size={16} aria-hidden="true" className="text-port-success" />
              : <ShieldAlert size={16} aria-hidden="true" className="text-port-error" />}
            <h3 className="text-sm font-semibold text-white">{setup.ok ? 'Setup OK' : 'Setup blocked'}</h3>
          </div>
          {setup.ok ? (
            <p className="text-sm text-gray-300">
              {pluralize(setup.sourceCount ?? 0, 'Apple Contacts source')}, {pluralize(setup.rawContactRows ?? 0, 'contact record')} under{' '}
              <code className="text-gray-400 text-xs">{setup.root}</code>
            </p>
          ) : (
            <div className="text-sm text-gray-300 space-y-2">
              <p className="text-port-error">{setup.error}</p>
              {setup.fullDiskAccess
                ? <FullDiskAccessSteps target={setup.fullDiskAccess} onRecheck={handleCheck} rechecking={checking} />
                : setup.remediation && <p className="text-gray-400">{setup.remediation}</p>}
            </div>
          )}
        </div>
      )}

      <div className="bg-port-card border border-port-border rounded-lg p-4 sm:p-6">
        <h3 className="text-sm font-semibold text-white mb-2">Cache</h3>
        {statusError && <ListLoadError what="Contacts status" error={statusError} onRetry={reload} retrying={loading} className="mb-3" />}
        <dl className="grid grid-cols-2 sm:grid-cols-3 gap-3 text-sm">
          <div>
            <dt className="text-gray-500 text-xs uppercase">Contacts</dt>
            <dd className="text-gray-200">{formatCount(contactCount)}</dd>
          </div>
          <div>
            <dt className="text-gray-500 text-xs uppercase">Sources (last sync)</dt>
            <dd className="text-gray-200">{formatCount(cache?.sourceCount ?? last?.sourceCount)}</dd>
          </div>
          <div>
            <dt className="text-gray-500 text-xs uppercase">Last synced</dt>
            <dd className="text-gray-200">
              {formatDateTime(cache?.syncedAt, status && !statusError ? 'Never' : '—')}
            </dd>
          </div>
        </dl>
        {confirmingClear ? (
          <div className="mt-3 flex flex-wrap items-center gap-2 rounded border border-port-warning/40 bg-port-warning/10 px-3 py-2 text-sm text-gray-200">
            <span className="flex-1 min-w-[12rem]">Clear the cached contacts? Apple Contacts is unchanged; sync again to rebuild.</span>
            <button
              ref={clearRef}
              type="button"
              onClick={() => setConfirmingClear(false)}
              disabled={clearing}
              className="rounded border border-port-border bg-port-bg px-3 py-1.5 text-xs hover:border-port-accent disabled:opacity-40"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={handleClearCache}
              disabled={cacheBusy}
              className="rounded bg-port-error/20 px-3 py-1.5 text-xs font-medium text-port-error hover:bg-port-error/30 disabled:opacity-40"
            >
              {clearing ? 'Clearing…' : 'Confirm clear'}
            </button>
          </div>
        ) : (
          <button
            ref={clearRef}
            type="button"
            onClick={() => setConfirmingClear(true)}
            disabled={!statusReady || cacheBusy}
            className="mt-3 inline-flex items-center min-h-[40px] px-4 py-2 bg-port-bg border border-port-border hover:border-port-error text-gray-200 rounded-lg text-sm disabled:opacity-40"
          >
            Clear cached contacts
          </button>
        )}
        {contactCount === 0 && (
          <p className="mt-3 text-xs text-gray-500">
            Run <strong className="text-gray-400">Sync Contacts now</strong>, then open Comms → iMessage —
            conversation titles resolve at read time (no iMessage re-sync required).
          </p>
        )}
      </div>

      <div className="bg-port-card border border-port-border rounded-lg p-4 sm:p-6 space-y-3">
        <div className="flex items-center gap-2">
          <Users size={16} className="text-port-accent" />
          <h3 className="text-sm font-semibold text-white">Tribe phones &amp; emails</h3>
        </div>
        <p className="text-sm text-gray-400">
          Match cached Contacts to existing Tribe people (by phone, email, or exact unique name)
          and fill missing <code className="text-gray-300">phones[]</code> / <code className="text-gray-300">emails[]</code>.
          Does not create new Tribe people.
        </p>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => handleEnrich({ dryRun: true })}
            disabled={enriching || !hasContacts}
            className="inline-flex items-center gap-2 min-h-[40px] px-4 py-2 bg-port-bg border border-port-border hover:border-port-accent text-gray-200 rounded-lg text-sm disabled:opacity-40"
          >
            Preview matches
          </button>
          <button
            type="button"
            onClick={() => handleEnrich({ dryRun: false })}
            disabled={enriching || !hasContacts}
            className="inline-flex items-center gap-2 min-h-[40px] px-4 py-2 bg-port-accent/20 hover:bg-port-accent/30 text-port-accent rounded-lg text-sm disabled:opacity-40"
          >
            {enriching ? <Loader2 size={14} className="animate-spin" /> : <Users size={14} />}
            Fill Tribe phones/emails
          </button>
          <Link
            to="/tribe"
            className="inline-flex items-center gap-1 min-h-[40px] px-3 py-2 text-sm text-port-accent hover:underline"
          >
            Open Tribe <ExternalLink size={12} />
          </Link>
        </div>
      </div>

      <div className="bg-port-card border border-port-border rounded-lg p-4 sm:p-6 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <UserPlus size={16} className="text-port-accent" />
            <h3 className="text-sm font-semibold text-white">Suggest Tribe imports</h3>
          </div>
          <button
            type="button"
            onClick={loadSuggestions}
            disabled={loadingSuggest}
            className="inline-flex items-center gap-2 px-3 py-1.5 text-xs rounded border border-port-border bg-port-bg hover:border-port-accent text-gray-200 disabled:opacity-40"
          >
            {loadingSuggest ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />}
            Load suggestions
          </button>
        </div>
        <p className="text-sm text-gray-400">
          Frequent iMessage counterparts (and unmatched contacts) not yet in Tribe.
          Import only people you want in your relationship graph — not the whole address book.
        </p>
        {suggestionsLoaded && suggestions.length === 0 && (
          <p className="text-sm text-gray-500">No suggestions</p>
        )}
        {suggestions.length > 0 && (
          <ul className="divide-y divide-port-border rounded border border-port-border max-h-80 overflow-y-auto">
            {suggestions.map((s, index) => {
              const key = suggestionKey(s, index);
              return (
                <li key={key} className="flex items-center justify-between gap-2 px-3 py-2 text-sm">
                  <div className="min-w-0">
                    <div className="font-medium text-gray-100 truncate">{s.displayName}</div>
                    <div className="text-xs text-gray-500 truncate">
                      {[s.organization, s.phones?.[0], s.emails?.[0], s.eventCount ? `${formatCount(s.eventCount)} msgs` : null]
                        .filter(Boolean)
                        .join(' · ')}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleImport(s, key)}
                    disabled={importingId === key}
                    className="shrink-0 inline-flex items-center gap-1 rounded border border-port-border px-2 py-1 text-xs text-gray-200 hover:border-port-accent disabled:opacity-40"
                  >
                    {importingId === key ? <Loader2 size={12} className="animate-spin" /> : <UserPlus size={12} />}
                    Add to Tribe
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}
