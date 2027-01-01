import { useCallback, useEffect, useState } from 'react';
import { Plus, RefreshCw } from '../icons';
import toast from '../ui/Toast';
import GitHubSignIn from './GitHubSignIn';
import GitHubAccountSwitch from './GitHubAccountSwitch';
import Pill from '../ui/Pill';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import LoadFailedState from '../ui/LoadFailedState';
import PageSkeleton from '../ui/PageSkeleton';
import { SkeletonLines, SkeletonRegion } from '../ui/Skeleton';
import EmptyState from '../EmptyState';
import { FormField } from '../ui/FormField';
import ListLoadError from '../ui/ListLoadError';
import useListResource from '../../hooks/useListResource';
import {
  getGitHubAccounts,
  createGitHubAccount,
  updateGitHubAccount,
  deleteGitHubAccount,
  getGitHubAccountStatus,
} from '../../services/apiGithub.js';
import { getProviders } from '../../services/apiProviders.js';

const GITHUB_DOT_COM = 'github.com';
// Public/Private is where thread text may go; who counts as trusted is the
// separate instance-trust switch below.
const TRUST_OPTIONS = [
  { value: 'public', label: 'Public', hint: 'Thread text may go to cloud AI providers; outside content is always screened' },
  { value: 'private', label: 'Private', hint: 'Thread text stays on local or allowed AI providers; org members are trusted' },
];
const MODE_LABELS = { disabled: 'Disabled', observe: 'Observe', assist: 'Assist', autopilot: 'Autopilot' };
const STATUS_VIEW = {
  ok: { tone: 'success', label: 'Signed in' },
  'wrong-account': { tone: 'warning', label: 'Other login active' },
  'not-authenticated': { tone: 'warning', label: 'Signed out' },
  'not-installed': { tone: 'error', label: 'gh missing' },
  unreachable: { tone: 'error', label: 'Unreachable' },
  error: { tone: 'error', label: 'Check failed' },
};
const statusView = (status) => STATUS_VIEW[status.status] || STATUS_VIEW.error;

const defaultTrustForHost = (host) => (host.trim().toLowerCase() === GITHUB_DOT_COM ? 'public' : 'private');
const isEnterpriseHost = (host) => Boolean(host.trim()) && host.trim().toLowerCase() !== GITHUB_DOT_COM;
const emptyForm = () => ({ host: GITHUB_DOT_COM, login: '', label: '', trust: 'public', trustTouched: false, allowedProviders: [], allowAgents: false, trustInstanceUsers: false, trustInstanceBots: true, trustedBotsText: '' });
const formFromAccount = (account) => ({
  host: account.host,
  login: account.login || '',
  label: account.label || '',
  trust: account.trust,
  trustTouched: true,
  allowedProviders: account.allowedProviders || [],
  allowAgents: account.allowAgents === true,
  trustInstanceUsers: account.trustInstanceUsers === true,
  trustInstanceBots: account.trustInstanceBots !== false,
  trustedBotsText: (account.trustedBots || []).join('\n'),
});
const parseBotList = (text) => text.split(/[\s,]+/).filter(Boolean);
// Wholesale trust makes the explicit list redundant; otherwise it is the only way a bot counts.
const trustsAllBots = (form) => isEnterpriseHost(form.host) && form.trustInstanceUsers && form.trustInstanceBots;
// No provider ticked = the Private default, local providers only (null).
const payloadFromForm = (form) => ({
  host: form.host.trim(),
  login: form.login.trim() || null,
  label: form.label.trim(),
  trust: form.trust,
  allowedProviders: form.allowedProviders.length ? form.allowedProviders : null,
  allowAgents: form.allowAgents,
  trustInstanceUsers: isEnterpriseHost(form.host) && form.trustInstanceUsers,
  trustInstanceBots: form.trustInstanceBots,
  trustedBots: parseBotList(form.trustedBotsText),
});

const fetchApiProviders = () => getProviders({ silent: true })
  .then((data) => (data?.providers || []).filter((provider) => provider.type === 'api'));

function AllowedProviders({ form, setForm }) {
  const { items: providers, state, error, retry } = useListResource(fetchApiProviders);
  const toggle = (id) => setForm((prev) => ({
    ...prev,
    allowedProviders: prev.allowedProviders.includes(id) ? prev.allowedProviders.filter((value) => value !== id) : [...prev.allowedProviders, id],
  }));
  return (
    <fieldset className="space-y-1">
      <legend className="text-sm text-gray-300">AI providers allowed to read this account's notifications</legend>
      <p className="text-xs text-gray-500">None ticked keeps it to local providers on this machine.</p>
      {state === 'loading' && (
        <SkeletonRegion label="Loading AI providers" className="py-2">
          <SkeletonLines widths={['w-40', 'w-32']} heightClass="h-3.5" />
        </SkeletonRegion>
      )}
      {state === 'error' && <ListLoadError what="AI providers" error={error} onRetry={retry} />}
      {state === 'ready' && providers.length === 0 && (
        <div className="rounded-lg border border-port-border bg-port-bg">
          <EmptyState
            headingLevel={3}
            title="No API providers configured"
            message="Configure an AI API provider to allow it to read notifications for this account."
            messageClassName="max-w-sm"
            actionLabel="Configure AI Providers"
            actionTo="/ai"
          />
        </div>
      )}
      {providers.map((provider) => {
        const id = `github-allowed-${provider.id}`;
        return (
          <div key={provider.id} className="flex items-center gap-2">
            <input id={id} type="checkbox" checked={form.allowedProviders.includes(provider.id)} onChange={() => toggle(provider.id)} />
            <label htmlFor={id} className="min-w-0 truncate text-sm text-gray-300">{provider.name || provider.id}</label>
          </div>
        );
      })}
    </fieldset>
  );
}

function AccountForm({ form, setForm, onSubmit, onCancel, saving, submitLabel }) {
  const setField = (field) => (event) => {
    const value = event.target.value;
    setForm((prev) => {
      const next = { ...prev, [field]: value };
      if (field === 'host' && !prev.trustTouched) next.trust = defaultTrustForHost(value);
      if (field === 'trust') next.trustTouched = true;
      return next;
    });
  };
  const inputClass = 'w-full px-3 py-2 bg-port-bg border border-port-border rounded text-white text-sm';
  return (
    <form
      className="space-y-3"
      onSubmit={(event) => { event.preventDefault(); onSubmit(); }}
    >
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <FormField label="Host" hint="github.com or your Enterprise hostname">
          <input type="text" value={form.host} onChange={setField('host')} autoCapitalize="none" autoCorrect="off" spellCheck={false} className={`${inputClass} font-mono`} required />
        </FormField>
        <FormField label="Login" hint="Leave empty to use whoever gh has signed in">
          <input type="text" value={form.login} onChange={setField('login')} autoCapitalize="none" autoCorrect="off" spellCheck={false} placeholder="octocat" className={`${inputClass} font-mono`} />
        </FormField>
        <FormField label="Name">
          <input type="text" value={form.label} onChange={setField('label')} placeholder="Shown on the account card" maxLength={80} className={inputClass} />
        </FormField>
        <FormField label="Trust" hint={TRUST_OPTIONS.find((option) => option.value === form.trust)?.hint}>
          <select value={form.trust} onChange={setField('trust')} className={inputClass}>
            {TRUST_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select>
        </FormField>
      </div>
      {form.trust === 'private' && <AllowedProviders form={form} setForm={setForm} />}
      {form.trust === 'private' && (
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <input id="github-allow-agents" type="checkbox" checked={form.allowAgents} onChange={(event) => setForm((prev) => ({ ...prev, allowAgents: event.target.checked }))} />
            <label htmlFor="github-allow-agents" className="text-sm text-gray-300">Allow agents to work on this account's threads</label>
          </div>
          <p className="text-xs text-gray-500">Lets Autopilot and Resolve with agent hand threads to agents. They run on the providers set in PortOS, not the list above, so this code and discussion may reach those providers.</p>
        </div>
      )}
      {isEnterpriseHost(form.host) && (
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <input id="github-trust-instance" type="checkbox" checked={form.trustInstanceUsers} onChange={(event) => setForm((prev) => ({ ...prev, trustInstanceUsers: event.target.checked }))} />
            <label htmlFor="github-trust-instance" className="text-sm text-gray-300">Trust everyone on this instance</label>
          </div>
          <p className="text-xs text-gray-500">Every person signed in to this Enterprise host counts as trusted, as a collaborator would: no spam checks, and their pull requests and issues go to the trusted agent lanes. Turn it off for an instance strangers can join.</p>
          {form.trustInstanceUsers && (
            <div className="flex items-center gap-2 pt-1">
              <input id="github-trust-bots" type="checkbox" checked={form.trustInstanceBots} onChange={(event) => setForm((prev) => ({ ...prev, trustInstanceBots: event.target.checked }))} />
              <label htmlFor="github-trust-bots" className="text-sm text-gray-300">Trust every bot on this instance too</label>
            </div>
          )}
        </div>
      )}
      {!trustsAllBots(form) && (
        <FormField label="Trusted authors" hint="One GitHub login per line. A bot login ends in [bot], such as google-labs-stitch[bot] (app/google-labs-stitch also works). Listed authors' pull requests and issues count as trusted instead of Outside, so they are not sent to the screened Untrusted:Review lane. Collaborators with write access are trusted without being listed.">
          <textarea value={form.trustedBotsText} onChange={setField('trustedBotsText')} rows={3} autoCapitalize="none" autoCorrect="off" spellCheck={false} placeholder="google-labs-stitch[bot]" className={`${inputClass} font-mono`} />
        </FormField>
      )}
      <div className="flex flex-wrap gap-2">
        <button type="submit" disabled={saving || !form.host.trim()} className="port-btn port-btn-primary">
          {saving ? 'Saving…' : submitLabel}
        </button>
        <button type="button" onClick={onCancel} disabled={saving} className="px-4 py-2 rounded border border-port-border text-gray-300 text-sm">
          Cancel
        </button>
      </div>
    </form>
  );
}

function AccountStatus({ accountLabel, status, onRecheck }) {
  if (!status) return <p className="text-xs text-gray-500">Checking sign-in…</p>;
  const view = statusView(status);
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <Pill tone={view.tone}>{view.label}</Pill>
        {status.login && <span className="min-w-0 truncate font-mono text-xs text-gray-300">@{status.login}</span>}
        <button type="button" onClick={onRecheck} className="ml-auto inline-flex items-center gap-1 rounded px-2 py-1 text-xs text-gray-400 hover:text-white" aria-label={`Recheck sign-in: ${accountLabel}`}>
          <RefreshCw size={12} aria-hidden="true" /> Recheck
        </button>
      </div>
      {status.remedy && <p className="text-xs text-gray-400 break-words">{status.remedy}</p>}
      {status.status === 'wrong-account' && (
        <div className="max-w-xs rounded border border-port-border">
          <GitHubAccountSwitch host={status.host} itemLabel={accountLabel} onSwitched={onRecheck} />
        </div>
      )}
      {status.canSignIn && <GitHubSignIn host={status.host} itemLabel={accountLabel} onSignedIn={onRecheck} className="port-studio-btn port-studio-btn-primary inline-block" />}
    </div>
  );
}

export default function GitHubAccountsTab() {
  const [accounts, setAccounts] = useState(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [statuses, setStatuses] = useState({});
  const [adding, setAdding] = useState(false);
  const [editingId, setEditingId] = useState(null);
  const [form, setForm] = useState(emptyForm);
  const [saving, setSaving] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(null);
  // The last rechecked sign-in, for screen readers.
  const [outcome, setOutcome] = useState('');

  const checkStatus = useCallback((id) => {
    setStatuses((prev) => ({ ...prev, [id]: null }));
    return getGitHubAccountStatus(id, { silent: true })
      .catch((err) => ({ id, status: 'error', remedy: err.message }))
      .then((status) => {
        setStatuses((prev) => ({ ...prev, [id]: status }));
        return status;
      });
  }, []);

  const recheck = async (account) => {
    // Cleared first, so the same result twice is read twice.
    setOutcome('');
    const status = await checkStatus(account.id);
    setOutcome(`${account.label}: ${statusView(status).label}${status.login ? `, @${status.login}` : ''}`);
  };

  const load = useCallback(async () => {
    setLoadFailed(false);
    const list = await getGitHubAccounts({ silent: true }).catch(() => null);
    if (!list) {
      setLoadFailed(true);
      return;
    }
    setAccounts(list);
    list.forEach((account) => checkStatus(account.id));
  }, [checkStatus]);

  useEffect(() => { load(); }, [load]);

  const closeForm = () => {
    setAdding(false);
    setEditingId(null);
    setForm(emptyForm());
  };

  const handleCreate = async () => {
    setSaving(true);
    const created = await createGitHubAccount(payloadFromForm(form)).catch(() => null);
    setSaving(false);
    if (!created) return;
    setAccounts((prev) => [...(prev || []), created]);
    checkStatus(created.id);
    closeForm();
    toast.success(`Added ${created.label}`);
  };

  const handleUpdate = async () => {
    setSaving(true);
    const updated = await updateGitHubAccount(editingId, payloadFromForm(form)).catch(() => null);
    setSaving(false);
    if (!updated) return;
    setAccounts((prev) => prev.map((account) => (account.id === updated.id ? updated : account)));
    checkStatus(updated.id);
    closeForm();
  };

  const handleDelete = async (id) => {
    const removed = await deleteGitHubAccount(id).catch(() => null);
    setConfirmingDelete(null);
    if (!removed) return;
    if (removed.cleanupFailed) toast.warning('Account removed, but its stored notifications could not be deleted. The next account removal retries.');
    setAccounts((prev) => prev.filter((account) => account.id !== id));
  };

  if (loadFailed) return <LoadFailedState title="Could not load GitHub accounts." hint="Retry the local account read." onRetry={load} />;
  if (!accounts) return <PageSkeleton label="Loading GitHub accounts" titleWidthClass="w-40" showAction={false} cards={2} />;

  return (
    <div className="min-w-0 space-y-4">
      <p role="status" className="sr-only">{outcome}</p>
      <div className="flex items-center justify-between gap-3">
        <p className="text-sm text-gray-400">Each account is one login on one GitHub host.</p>
        {!adding && !editingId && (
          <button
            type="button"
            onClick={() => { setForm(emptyForm()); setAdding(true); }}
            className="port-btn port-btn-primary shrink-0 gap-1.5"
          >
            <Plus size={14} aria-hidden="true" /> Add account
          </button>
        )}
      </div>

      {adding && (
        <section className="rounded-lg border border-port-border bg-port-card p-4" aria-label="Add GitHub account">
          <h2 className="mb-3 font-semibold text-white">Add account</h2>
          <AccountForm form={form} setForm={setForm} onSubmit={handleCreate} onCancel={closeForm} saving={saving} submitLabel="Add account" />
        </section>
      )}

      {accounts.length === 0 && !adding && (
        <div className="rounded-lg border border-port-border bg-port-card">
          <EmptyState
            icon={Plus}
            headingLevel={2}
            title="No GitHub accounts yet."
            message="Add a GitHub account to monitor notifications, pull requests, and repositories."
            messageClassName="max-w-md"
            actionLabel="Add account"
            onAction={() => { setForm(emptyForm()); setAdding(true); }}
          />
        </div>
      )}

      <ul className="grid grid-cols-1 gap-3 @3xl/page:grid-cols-2">
        {accounts.map((account) => (
          <li key={account.id} className="min-w-0 rounded-lg border border-port-border bg-port-card p-4">
            {editingId === account.id ? (
              <AccountForm form={form} setForm={setForm} onSubmit={handleUpdate} onCancel={closeForm} saving={saving} submitLabel="Save" />
            ) : (
              <div className="space-y-3">
                <div className="flex flex-wrap items-start gap-2">
                  <div className="min-w-0 flex-1">
                    <h2 className="truncate font-semibold text-white">{account.label}</h2>
                    <p className="truncate font-mono text-xs text-gray-400">
                      {account.host}{account.login ? ` · @${account.login}` : ' · active gh login'}
                    </p>
                  </div>
                  <Pill tone={account.trust === 'private' ? 'accent' : 'muted'}>{account.trust === 'private' ? 'Private' : 'Public'}</Pill>
                  {account.trustInstanceUsers && <Pill tone="success">Trusts its instance</Pill>}
                  {account.trustInstanceUsers && account.trustInstanceBots === false && <Pill tone="muted">Listed bots only</Pill>}
                  <Pill tone="muted">{MODE_LABELS[account.mode] || account.mode}</Pill>
                </div>
                <AccountStatus accountLabel={account.label} status={statuses[account.id]} onRecheck={() => recheck(account)} />
                {confirmingDelete === account.id ? (
                  <InlineConfirmRow
                    question={`Remove ${account.label}? Its stored notifications and history are deleted. gh keeps its sign-in.`}
                    confirmText="Remove"
                    onConfirm={() => handleDelete(account.id)}
                    onCancel={() => setConfirmingDelete(null)}
                  />
                ) : (
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() => { setAdding(false); setForm(formFromAccount(account)); setEditingId(account.id); }}
                      disabled={adding || Boolean(editingId)}
                      aria-label={`Edit: ${account.label}`}
                      className="rounded border border-port-border px-3 py-1.5 text-xs text-gray-300 disabled:opacity-50"
                    >
                      Edit
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmingDelete(account.id)}
                      aria-label={`Remove: ${account.label}`}
                      className="rounded border border-port-border px-3 py-1.5 text-xs text-gray-300"
                    >
                      Remove
                    </button>
                  </div>
                )}
              </div>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
