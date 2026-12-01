import { useState, useLayoutEffect, useRef, useId } from 'react';
import { Plus, Trash2, RefreshCw, Globe, Calendar, Eye, EyeOff, ChevronDown, ChevronRight, Search, Key, ExternalLink } from '../icons';
import toast from '../ui/Toast';
import {
  clearGoogleAuth,
  updateCalendarAccount,
  createCalendarAccount,
  deleteCalendarAccount,
  updateSubcalendars,
  apiDiscoverCalendars,
  mcpDiscoverCalendars,
} from '../../services/apiCalendar.js';
import { formatDateTime, formatDateNumeric } from '../../utils/formatters';
import FeatureProviderPicker from '../FeatureProviderPicker';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import ListLoadError from '../ui/ListLoadError';
import BrailleSpinner from '../BrailleSpinner';
import { FormField } from '../ui/FormField';
import { useConfirmDelete } from '../../hooks/useConfirmDelete';
import { useGoogleAuthStatus } from '../../hooks/useGoogleAuthStatus';
import { useGoogleOAuthSetup } from '../../hooks/useGoogleOAuthSetup';
import GoogleOAuthSetupSection from '../GoogleOAuthSetupSection';
import { DEFAULT_AVATAR_COLOR } from '../../themes/portosThemes';

const TYPE_ICONS = { 'outlook-calendar': Globe, 'google-calendar': Calendar };
// A 'partial' sync (the CLI died mid-payload, so nothing was pruned) is a
// warning, not a failure — the events that DID arrive were saved. Only 'error'
// means the sync produced nothing.
const SYNC_STATUS_CLASS = { partial: 'text-port-warning', error: 'text-port-error' };
const TYPE_LABELS = { 'outlook-calendar': 'Outlook Calendar (API)', 'google-calendar': 'Google Calendar' };

function SubcalendarColor({ name, color, onSave }) {
  // Keep the preview out of the account so other controls cannot persist it.
  const [draft, setDraft] = useState(null);
  const displayedColor = draft ?? color;
  const inputId = useId();

  return (
    <label htmlFor={inputId} className="relative pointer-coarse:min-h-11 pointer-coarse:min-w-11 inline-flex items-center justify-center rounded-full shrink-0 cursor-pointer focus-within:ring-2 focus-within:ring-port-accent" title="Change color">
      <span className="w-4 h-4 rounded-full border border-port-border" style={{ backgroundColor: displayedColor }} />
      <input
        id={inputId}
        aria-label={`Change color for ${name}`}
        type="color"
        value={displayedColor}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={() => {
          setDraft(null);
          if (draft !== null && draft !== color.toLowerCase()) onSave(draft);
        }}
        className="absolute inset-0 opacity-0 w-full h-full cursor-pointer"
      />
    </label>
  );
}

export default function ConfigTab({ accounts, setAccounts }) {
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState({ name: '', type: 'outlook-calendar', email: '' });
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(null);
  const { isConfirming, requestDelete, cancelDelete, confirmDelete } = useConfirmDelete();
  const [expandedAccounts, setExpandedAccounts] = useState({});
  const accountsRef = useRef(accounts);
  const subcalendarQueues = useRef(new Map());
  const [discovering, setDiscovering] = useState(new Set());
  useLayoutEffect(() => {
    accountsRef.current = accounts;
  }, [accounts]);
  const { status: googleAuth, state: googleAuthState, error: googleAuthError, reload: fetchGoogleAuth, retry: retryGoogleAuth } = useGoogleAuthStatus();
  const [clearingGoogleAuth, setClearingGoogleAuth] = useState(false);
  const oauthSetup = useGoogleOAuthSetup({
    returnTo: 'calendar',
    testUserEmail: accounts.find(a => a.type === 'google-calendar')?.email,
    reload: fetchGoogleAuth,
  });

  const handleClearGoogleAuth = async () => {
    if (clearingGoogleAuth) return;
    setClearingGoogleAuth(true);
    const cleared = await clearGoogleAuth().then(() => true).catch(() => false);
    setClearingGoogleAuth(false);
    if (!cleared) return;
    toast.success('Google auth cleared');
    fetchGoogleAuth();
  };

  const handleSyncMethodChange = async (account, method) => {
    const result = await updateCalendarAccount(account.id, { syncMethod: method }, { silent: true }).catch(() => null);
    if (!result) return toast.error('Failed to update sync method');
    setAccounts(prev => prev.map(a => a.id === account.id ? { ...a, syncMethod: method } : a));
    toast.success(`Sync method set to ${method === 'google-api' ? 'Google API' : 'Claude MCP'}`);
  };

  const handleCreate = async () => {
    if (!form.name) return toast.error('Name is required');
    setSaving(true);
    const result = await createCalendarAccount(form, { silent: true }).catch(() => null);
    setSaving(false);
    if (!result) return toast.error('Failed to create account');
    setShowForm(false);
    setForm({ name: '', type: 'outlook-calendar', email: '' });
    toast.success('Account created');
    setAccounts(prev => [...prev, result]);
    // Auto-expand google-calendar accounts so user can discover calendars
    if (form.type === 'google-calendar') {
      setExpandedAccounts(prev => ({ ...prev, [result.id]: true }));
    }
  };

  const handleDelete = async (id) => {
    setDeleting(id);
    const ok = await deleteCalendarAccount(id).then(() => true).catch(() => false);
    setDeleting(null);
    if (!ok) return;
    toast.success('Account deleted');
    setAccounts(prev => prev.filter(a => a.id !== id));
  };

  const handleToggle = async (account) => {
    const result = await updateCalendarAccount(account.id, { enabled: !account.enabled }, { silent: true }).catch(() => null);
    if (!result) return toast.error('Failed to update account');
    toast.success(account.enabled ? 'Account disabled' : 'Account enabled');
    setAccounts(prev => prev.map(a => a.id === account.id ? { ...a, enabled: !a.enabled } : a));
  };

  const toggleExpand = (id) => {
    setExpandedAccounts(prev => ({ ...prev, [id]: !prev[id] }));
  };

  // Discovery and saves replace the entire list. Build each write from the
  // latest confirmed list, including responses React has yet to render.
  const enqueueSubcalendarChange = (id, change) => {
    const queues = subcalendarQueues.current;
    const pending = (queues.get(id) ?? Promise.resolve()).then(async () => {
      const account = accountsRef.current.find(a => a.id === id);
      if (!account) return;
      const subcalendars = await change(account);
      if (!subcalendars) return;
      const apply = list => list.map(a => a.id === id ? { ...a, subcalendars } : a);
      accountsRef.current = apply(accountsRef.current);
      setAccounts(apply);
    }).finally(() => {
      if (queues.get(id) === pending) queues.delete(id);
    });
    queues.set(id, pending);
    return pending;
  };

  const saveSubcalendars = (id, edit, successMessage) => enqueueSubcalendarChange(id, account => {
    const subcalendars = edit(account.subcalendars || []);
    if (!subcalendars) return;
    return updateSubcalendars(id, { subcalendars }, { silent: true }).then(result => {
      if (successMessage) toast.success(successMessage);
      return result.subcalendars;
    }).catch(() => {
      toast.error('Failed to update subcalendars');
    });
  });

  const handleSubcalendarChange = (id, calendarId, edit) => saveSubcalendars(id, subcalendars => {
    if (!subcalendars.some(sc => sc.calendarId === calendarId)) return;
    return subcalendars.map(sc => sc.calendarId === calendarId ? edit(sc) : sc);
  });

  const handleDiscoverCalendars = async (id) => {
    setDiscovering(prev => new Set(prev).add(id));
    try {
      await enqueueSubcalendarChange(id, async (account) => {
        const discover = account.syncMethod === 'google-api' ? apiDiscoverCalendars : mcpDiscoverCalendars;
        // The API helper already reports discovery errors.
        const result = await discover(id).catch(() => null);
        if (!result) return;
        toast.success(`Discovered ${result.calendars?.length || 0} calendars`);
        return result.calendars;
      });
    } finally {
      setDiscovering(prev => new Set([...prev].filter(accountId => accountId !== id)));
    }
  };

  return (
    <div className="space-y-8">
      <section>
        <div className="flex items-center justify-between mb-3">
          <h2 className="text-lg font-semibold text-white">Calendar Accounts</h2>
          <button
            onClick={() => setShowForm(!showForm)}
            className="flex items-center gap-2 px-3 py-2 bg-port-accent text-white rounded-lg text-sm hover:bg-port-accent/80 transition-colors"
          >
            <Plus size={16} />
            Add Account
          </button>
        </div>

        {showForm && (
          <div className="p-4 bg-port-card rounded-lg border border-port-border space-y-3 mb-4">
            <FormField label="Name">
              <input
                type="text"
                value={form.name}
                onChange={(e) => setForm(f => ({ ...f, name: e.target.value }))}
                placeholder="e.g. Work Calendar"
                className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-sm text-white placeholder-gray-500 focus:outline-none focus:border-port-accent"
              />
            </FormField>
            <FormField label="Type">
              <select
                value={form.type}
                onChange={(e) => setForm(f => ({ ...f, type: e.target.value }))}
                className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-sm text-white focus:outline-none focus:border-port-accent"
              >
                <option value="outlook-calendar">Outlook Calendar (API)</option>
                <option value="google-calendar">Google Calendar (MCP Push)</option>
              </select>
            </FormField>
            <FormField label={`Email${form.type === 'google-calendar' ? ' (used as OAuth test user)' : ''}`}>
              <input
                type="email"
                value={form.email}
                onChange={(e) => setForm(f => ({ ...f, email: e.target.value }))}
                placeholder="user@example.com"
                className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-sm text-white placeholder-gray-500 focus:outline-none focus:border-port-accent"
              />
            </FormField>
            <div className="flex gap-2">
              <button
                onClick={handleCreate}
                disabled={saving}
                className="px-4 py-2 bg-port-accent text-white rounded-lg text-sm hover:bg-port-accent/80 transition-colors disabled:opacity-50"
              >
                {saving ? 'Creating...' : 'Create'}
              </button>
              <button
                onClick={() => setShowForm(false)}
                className="px-4 py-2 bg-port-border text-gray-300 rounded-lg text-sm hover:bg-port-border/80 transition-colors"
              >
                Cancel
              </button>
            </div>
          </div>
        )}

        {accounts.length === 0 && !showForm && (
          <div className="text-center py-12 text-gray-500">
            <Globe size={48} className="mx-auto mb-4 opacity-50" />
            <p>No calendar accounts configured</p>
            <p className="text-sm mt-1">Add an Outlook or Google Calendar account to get started</p>
          </div>
        )}

        <div className="space-y-2">
          {accounts.map((account) => {
            const Icon = TYPE_ICONS[account.type] || Globe;
            const isExpanded = expandedAccounts[account.id];
            const isGoogle = account.type === 'google-calendar';
            const subcals = account.subcalendars || [];
            const enabledCount = subcals.filter(s => s.enabled && !s.dormant).length;
            return (
              <div key={account.id} className="bg-port-card rounded-lg border border-port-border">
                <div className="flex flex-wrap items-center justify-between gap-3 p-4">
                  <div className="flex items-center gap-3 min-w-0 flex-1">
                    {isGoogle && (
                      <button
                        onClick={() => toggleExpand(account.id)}
                        aria-label={isExpanded ? `Collapse calendars for ${account.name}` : `Expand calendars for ${account.name}`}
                        aria-expanded={isExpanded}
                        className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-0.5 text-gray-500 hover:text-white shrink-0"
                      >
                        {isExpanded ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
                      </button>
                    )}
                    <Icon size={20} className={`${account.enabled ? 'text-port-accent' : 'text-gray-600'} shrink-0`} />
                    <div className="min-w-0">
                      <div className="text-sm font-medium text-white truncate">{account.name}</div>
                      <div className="text-xs text-gray-500 break-words">
                        {TYPE_LABELS[account.type]} {account.email ? `· ${account.email}` : ''}
                        {isGoogle && subcals.length > 0 && ` · ${enabledCount}/${subcals.length} active`}
                        {isGoogle && subcals.length === 0 && ' · No calendars discovered'}
                      </div>
                      {account.lastSyncAt && (
                        <div className="text-xs text-gray-600">
                          Last sync: {formatDateTime(account.lastSyncAt)} (
                          <span className={SYNC_STATUS_CLASS[account.lastSyncStatus] || ''}>
                            {account.lastSyncStatus}
                          </span>
                          )
                        </div>
                      )}
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      onClick={() => handleToggle(account)}
                      className={`pointer-coarse:min-h-11 inline-flex items-center px-2 py-1 rounded text-xs transition-colors ${
                        account.enabled
                          ? 'bg-port-success/20 text-port-success'
                          : 'bg-gray-700 text-gray-400'
                      }`}
                    >
                      {account.enabled ? 'Enabled' : 'Disabled'}
                    </button>
                    <button
                      onClick={() => requestDelete(account.id)}
                      disabled={deleting === account.id}
                      className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 inline-flex items-center justify-center p-1 text-gray-500 hover:text-port-error transition-colors"
                      title="Delete account"
                      aria-label={`Delete account ${account.name}`}
                    >
                      {deleting === account.id ? (
                        <RefreshCw size={16} className="animate-spin" />
                      ) : (
                        <Trash2 size={16} />
                      )}
                    </button>
                  </div>
                </div>

                {isConfirming(account.id) && (
                  <InlineConfirmRow
                    className="mx-4 mb-3"
                    question="Remove this account? This cannot be undone."
                    confirmText="Remove"
                    confirmTitle="Remove account"
                    cancelTitle="Cancel"
                    onConfirm={() => confirmDelete(() => handleDelete(account.id))}
                    onCancel={cancelDelete}
                  />
                )}

                {/* Google Calendar expanded settings */}
                {isGoogle && isExpanded && (
                  <div className="border-t border-port-border px-4 py-3 space-y-3">
                    {/* Sync Method & OAuth Setup — first so user configures before discovering */}
                    <div className="space-y-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-xs text-gray-500 font-medium min-w-0">Sync Method</span>
                        <select
                          aria-label="Sync method"
                          value={account.syncMethod || 'claude-mcp'}
                          onChange={(e) => handleSyncMethodChange(account, e.target.value)}
                          className="max-w-full bg-port-bg border border-port-border rounded px-2 py-1 text-xs text-white"
                        >
                          <option value="claude-mcp">Claude MCP (zero config)</option>
                          <option value="google-api">Google API (direct, faster)</option>
                        </select>
                      </div>

                      {(account.syncMethod || 'claude-mcp') === 'claude-mcp' && (
                        <div className="space-y-2">
                          <div className="text-xs text-gray-600 px-2 py-1.5 bg-port-bg/50 rounded">
                            Runs the selected agentic CLI provider with the Google Calendar MCP integration.
                            Requires the chosen CLI installed and Google Calendar connected in its MCP settings
                            (e.g. Claude &gt; Settings &gt; Integrations).
                          </div>
                          <FeatureProviderPicker
                            featureKey="calendarSync"
                            hint="Shared across all Google (MCP) calendar accounts. Defaults to Claude Code when unset."
                          />
                        </div>
                      )}

                      {account.syncMethod === 'google-api' && (
                        <div className="space-y-2">
                          {googleAuthState === 'error' ? (
                            <ListLoadError what="Google API authorization status" error={googleAuthError} onRetry={retryGoogleAuth} />
                          ) : googleAuthState === 'loading' ? (
                            <BrailleSpinner text="Checking Google authorization" />
                          ) : googleAuth?.hasCredentials && googleAuth?.hasTokens ? (
                            <div className="space-y-2">
                              <div className="flex flex-wrap items-center justify-between gap-2 px-2 py-1.5 bg-port-success/5 rounded">
                                <div className="flex flex-wrap items-center gap-1.5 text-xs text-port-success min-w-0">
                                  <Key size={12} className="shrink-0" />
                                  <span>Google API authenticated</span>
                                  {googleAuth.expiryDate && (
                                    <span className="text-gray-600">
                                      (expires {formatDateNumeric(googleAuth.expiryDate)})
                                    </span>
                                  )}
                                </div>
                                <button
                                  onClick={() => requestDelete('google-auth')}
                                  disabled={clearingGoogleAuth}
                                  className="pointer-coarse:min-h-11 inline-flex items-center px-2 py-0.5 text-xs rounded text-gray-600 hover:text-port-error hover:bg-gray-800 shrink-0 disabled:opacity-50"
                                >
                                  Clear
                                </button>
                              </div>
                              {isConfirming('google-auth') && (
                                <InlineConfirmRow
                                  question="Clear Google API authorization? You will need to re-authorize to sync."
                                  confirmText="Clear auth"
                                  confirmTitle="Clear Google API authorization"
                                  cancelTitle="Cancel"
                                  onConfirm={() => confirmDelete(handleClearGoogleAuth)}
                                  onCancel={cancelDelete}
                                />
                              )}
                            </div>
                          ) : googleAuth?.hasCredentials ? (
                            <div className="space-y-2 px-2 py-1.5 bg-port-warning/5 rounded">
                              <div className="text-xs text-port-warning">Credentials saved but not authorized yet.</div>
                              <button
                                onClick={oauthSetup.reauthorize}
                                disabled={oauthSetup.reauthorizing}
                                className="flex items-center gap-1 px-2.5 py-1 text-xs rounded bg-port-accent/20 text-port-accent hover:bg-port-accent/30 disabled:opacity-50"
                              >
                                <ExternalLink size={12} /> Authorize with Google
                              </button>
                            </div>
                          ) : (
                            <GoogleOAuthSetupSection
                              setup={oauthSetup}
                              intro="Connect directly to Google Calendar API for fast, reliable syncing without Claude."
                            />
                          )}
                        </div>
                      )}
                    </div>

                    {/* Sub-calendars */}
                    <div className="border-t border-port-border pt-3 space-y-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="text-xs text-gray-500 font-medium min-w-0">
                          Sub-calendars {subcals.length > 0 && `(${subcals.length})`}
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          {subcals.length > 0 && (
                            <button
                              onClick={() => saveSubcalendars(account.id, list => list.map(sc => ({ ...sc, enabled: true, dormant: false })), 'All calendars enabled')}
                              className="pointer-coarse:min-h-11 inline-flex items-center px-2 py-0.5 text-xs rounded text-gray-500 hover:text-white hover:bg-gray-800"
                            >
                              Enable All
                            </button>
                          )}
                          <button
                            onClick={() => handleDiscoverCalendars(account.id)}
                            disabled={discovering.has(account.id)}
                            className="flex items-center gap-1 pointer-coarse:min-h-11 px-2 py-0.5 text-xs rounded bg-port-accent/20 text-port-accent hover:bg-port-accent/30 disabled:opacity-50"
                          >
                            {discovering.has(account.id) ? (
                              <RefreshCw size={12} className="animate-spin" />
                            ) : (
                              <Search size={12} />
                            )}
                            {discovering.has(account.id) ? 'Discovering...' : subcals.length > 0 ? 'Refresh' : 'Discover Calendars'}
                          </button>
                        </div>
                      </div>

                      {subcals.length === 0 && !discovering.has(account.id) && (
                        <div className="text-xs text-gray-600 py-2">
                          Click "Discover Calendars" to fetch your Google Calendar list.
                        </div>
                      )}

                      {subcals.map(sc => (
                        <div
                          key={sc.calendarId}
                          className={`flex flex-wrap items-center justify-between gap-2 py-1.5 px-2 rounded ${
                            sc.dormant ? 'opacity-50' : ''
                          }`}
                        >
                          <div className="flex items-center gap-2 min-w-0 flex-1">
                            <SubcalendarColor
                              name={sc.name}
                              color={sc.color || DEFAULT_AVATAR_COLOR}
                              onSave={(color) => handleSubcalendarChange(account.id, sc.calendarId, sc => ({ ...sc, color }))}
                            />
                            <div className="min-w-0">
                              <div className={`text-xs font-medium truncate ${sc.dormant ? 'text-gray-500' : 'text-gray-300'}`}>
                                {sc.name}
                              </div>
                              <div className="text-xs text-gray-600 truncate">{sc.calendarId}</div>
                            </div>
                          </div>
                          <div className="flex items-center gap-1.5 shrink-0">
                            {sc.dormant ? (
                              <button
                                onClick={() => handleSubcalendarChange(account.id, sc.calendarId, sc => ({ ...sc, dormant: false }))}
                                className="pointer-coarse:min-h-11 inline-flex items-center px-2 py-0.5 text-xs rounded bg-port-accent/20 text-port-accent hover:bg-port-accent/30"
                              >
                                Activate
                              </button>
                            ) : (
                              <>
                                <button
                                  onClick={() => handleSubcalendarChange(account.id, sc.calendarId, sc => ({ ...sc, enabled: !sc.enabled }))}
                                  className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 inline-flex items-center justify-center p-0.5"
                                  title={sc.enabled ? 'Disable' : 'Enable'}
                                  aria-label={`${sc.enabled ? 'Disable' : 'Enable'} ${sc.name}`}
                                  aria-pressed={sc.enabled}
                                >
                                  {sc.enabled ? (
                                    <Eye size={14} className="text-port-success" />
                                  ) : (
                                    <EyeOff size={14} className="text-gray-600" />
                                  )}
                                </button>
                                <button
                                  onClick={() => handleSubcalendarChange(account.id, sc.calendarId, sc => ({ ...sc, dormant: true }))}
                                  className="pointer-coarse:min-h-11 inline-flex items-center px-1.5 py-0.5 text-xs rounded text-gray-600 hover:text-gray-400 hover:bg-gray-800"
                                  title="Mark dormant"
                                >
                                  Dormant
                                </button>
                              </>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </section>
    </div>
  );
}
