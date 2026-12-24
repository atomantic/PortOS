import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from '../lib/router/index.js';
import { Activity, Gauge, Newspaper, Plus, RefreshCw, Shield, ShieldCheck, ShieldAlert, User } from '../components/icons';
import {
  getStackerNewsAccounts,
  getStackerNewsTerritories,
  getStackerNewsItems,
  getStackerNewsActions,
  createStackerNewsAccount,
  updateStackerNewsAccount,
  deleteStackerNewsAccount,
  createStackerNewsTerritory,
  updateStackerNewsTerritory,
  deleteStackerNewsTerritory,
  verifyStackerNewsAccount,
  getStackerNewsBrowserIdentity,
  syncStackerNewsAccount,
  analyzeStackerNewsItem,
  addStackerNewsAnalysisFeedback,
  createStackerNewsAction,
  reviewStackerNewsAction,
  executeStackerNewsAction,
} from '../services/apiStackerNews.js';
import { useSocketEvent } from '../hooks/useSocketEvent';
import Drawer from '../components/Drawer';
import PageHeader from '../components/PageHeader';
import InlineConfirmRow from '../components/ui/InlineConfirmRow';
import ConfirmButtonPair from '../components/ui/ConfirmButtonPair';
import PageSkeleton from '../components/ui/PageSkeleton';
import TabPills, { TabPanel } from '../components/ui/TabPills';
import useConfirmDelete from '../hooks/useConfirmDelete';
import useDrawerTab from '../hooks/useDrawerTab';
import useLocalModels from '../hooks/useLocalModels';
import useVisionModelIds from '../hooks/useVisionModelIds';
import { useValidTab } from '../hooks/useValidTab';
import { formatCount, formatDateTime, timeAgo } from '../lib/formatters';
import { visionLocalModelFilter } from '../lib/localModelHeuristics';

// Stacker News analysis is hard-wired to Ollama (every call site is
// `runOllamaAnalysis`), so the vision filter's provider key is always `ollama`.
// Module-level so the reference is stable across renders.
const OLLAMA_PROVIDER = { id: 'ollama' };
const TABS = [
  { id: 'review', label: 'Triage queue', icon: ShieldCheck },
  { id: 'territory', label: 'Communities', icon: Newspaper },
  { id: 'drafts', label: 'Compose', icon: Plus },
  { id: 'activity', label: 'Activity', icon: RefreshCw },
  { id: 'accounts', label: 'Automation & accounts', icon: ShieldAlert },
];
// The account form is a broad config surface, so it lives in the shared
// tabbed Drawer rather than a page-length flat scroll (client/src/AGENTS.md).
const ACCOUNT_TABS = [
  { id: 'identity', label: 'Identity', icon: User },
  { id: 'monitoring', label: 'Monitoring & models', icon: Activity },
  { id: 'stewardship', label: 'Stewardship', icon: Shield },
  { id: 'budgets', label: 'Budgets', icon: Gauge },
];
const ACCOUNT_TAB_IDS = ACCOUNT_TABS.map((accountTab) => accountTab.id);
// Every numeric account field, with the tab it lives on, so a Save fired from a
// different tab can still report which one is wrong.
const ACCOUNT_NUMBER_FIELDS = [
  { key: 'monitoringIntervalMinutes', label: 'Monitoring interval (minutes)', tab: 'monitoring', min: 5, max: 1440 },
  { key: 'syncItemLimit', label: 'Newest items per community', tab: 'monitoring', min: 1, max: 100 },
  { key: 'maxPerHour', label: 'Max/hour', tab: 'budgets', min: 1, max: 50 },
  { key: 'maxPerDay', label: 'Max/day', tab: 'budgets', min: 1, max: 200 },
  { key: 'minMinutesBetween', label: 'Spacing min', tab: 'budgets', min: 0, max: 1440 },
];
// The Drawer body remounts per tab, so fields on an inactive tab are unmounted
// and the browser's `required` / `min` / `max` constraint validation never runs
// for them. Re-check every rule here and return the tab to surface. Note the
// explicit digits test: `Number('')` is 0, so an emptied box would otherwise
// slip past a `min: 0` bound.
const validateAccountForm = (form) => {
  if (!String(form.label || '').trim() || !String(form.username || '').trim()) {
    return { tab: 'identity', message: 'Local label and Stacker News username are required.' };
  }
  const invalid = ACCOUNT_NUMBER_FIELDS.find((field) => {
    const raw = String(form[field.key] ?? '').trim();
    return !/^\d+$/.test(raw) || Number(raw) < field.min || Number(raw) > field.max;
  });
  return invalid ? { tab: invalid.tab, message: `${invalid.label} must be a whole number from ${invalid.min} to ${invalid.max}.` } : null;
};
const emptyAccount = { label: '', username: '', apiKey: '', clearApiKey: false, readTransport: 'browser', enabled: true, monitoringEnabled: false, monitoringIntervalMinutes: 30, syncItemLimit: 30, analysisEnabled: false, textModel: '', visionModel: '', guidance: '', tone: '', allowedThemes: '', disallowedThemes: '', escalationCues: '', desiredEngagement: '', maxPerHour: 3, maxPerDay: 12, minMinutesBetween: 5 };
const emptyTerritory = { slug: '', label: '', isOwned: false, monitoringEnabled: '', inheritAccountRules: true, guidance: '', tone: '', allowedThemes: '', disallowedThemes: '', escalationCues: '' };
const emptyDraft = { kind: 'publish_comment', itemId: '', territoryId: '', title: '', body: '', destination: 'item', intent: 'inspect' };
const stackerNewsItemUrl = (remoteId) => remoteId ? `https://stacker.news/items/${encodeURIComponent(String(remoteId))}` : '';
// Mirrors ACTION_MAX_AGE_MS and ACTION_EXECUTION_TIMEOUT_MS in
// server/services/stackerNews.js; the server stays authoritative.
const APPROVAL_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const EXECUTION_TIMEOUT_MS = 60 * 60 * 1000;
const olderThan = (timestamp, maxAgeMs) => !timestamp || Date.now() - new Date(timestamp).getTime() > maxAgeMs;
const isApprovalExpired = (action) => action.state === 'approved' && olderThan(action.approvedAt, APPROVAL_MAX_AGE_MS);
const isInterrupted = (action) => action.state === 'executing' && olderThan(action.updatedAt, EXECUTION_TIMEOUT_MS);
// An expired or interrupted action cannot run, so it does not block queueing another.
const isActiveAction = (action) => ['pending_review', 'approved', 'executing'].includes(action.state)
  && !isApprovalExpired(action) && !isInterrupted(action);
const fieldClass = 'w-full rounded border border-port-border bg-port-bg px-3 py-2 text-sm text-port-text';
const buttonClass = 'port-btn port-btn-primary';
const secondaryButton = 'rounded border border-port-border px-3 py-2 text-sm text-port-text disabled:opacity-50';
const splitList = (value) => value.split(',').map((entry) => entry.trim()).filter(Boolean);
const accountRules = (form) => ({ guidance: form.guidance, tone: form.tone, allowedThemes: splitList(form.allowedThemes), disallowedThemes: splitList(form.disallowedThemes), escalationCues: splitList(form.escalationCues), desiredEngagement: splitList(form.desiredEngagement), actionBudget: { maxPerHour: Number(form.maxPerHour), maxPerDay: Number(form.maxPerDay), minMinutesBetween: Number(form.minMinutesBetween) } });
const territoryRules = (form) => ({ guidance: form.guidance, tone: form.tone, allowedThemes: splitList(form.allowedThemes), disallowedThemes: splitList(form.disallowedThemes), escalationCues: splitList(form.escalationCues) });
const territoryPayload = (form) => ({
  slug: form.slug,
  label: form.label,
  isOwned: form.isOwned,
  monitoringEnabled: form.monitoringEnabled === '' ? null : form.monitoringEnabled === 'true',
  inheritAccountRules: form.inheritAccountRules,
  rules: territoryRules(form),
});
const accountToForm = (account) => ({
  label: account.label, username: account.username, apiKey: '', clearApiKey: false,
  readTransport: account.readTransport || 'browser', enabled: account.enabled,
  monitoringEnabled: account.monitoringEnabled, monitoringIntervalMinutes: account.monitoringIntervalMinutes,
  syncItemLimit: account.syncItemLimit ?? 30,
  analysisEnabled: account.analysisEnabled, textModel: account.textModel, visionModel: account.visionModel,
  guidance: account.rules?.guidance || '', tone: account.rules?.tone || '', allowedThemes: (account.rules?.allowedThemes || []).join(', '),
  disallowedThemes: (account.rules?.disallowedThemes || []).join(', '), escalationCues: (account.rules?.escalationCues || []).join(', '),
  desiredEngagement: (account.rules?.desiredEngagement || []).join(', '), maxPerHour: account.rules?.actionBudget?.maxPerHour ?? 3,
  maxPerDay: account.rules?.actionBudget?.maxPerDay ?? 12, minMinutesBetween: account.rules?.actionBudget?.minMinutesBetween ?? 5,
});
const territoryToForm = (territory) => ({
  slug: territory.slug,
  label: territory.label,
  isOwned: territory.isOwned,
  monitoringEnabled: territory.monitoringEnabled == null ? '' : String(territory.monitoringEnabled),
  inheritAccountRules: territory.inheritAccountRules,
  guidance: territory.rules?.guidance || '',
  tone: territory.rules?.tone || '',
  allowedThemes: (territory.rules?.allowedThemes || []).join(', '),
  disallowedThemes: (territory.rules?.disallowedThemes || []).join(', '),
  escalationCues: (territory.rules?.escalationCues || []).join(', '),
});
const sameAccountForm = (left, right) => JSON.stringify(left) === JSON.stringify(right);

export default function StackerNews() {
  const navigate = useNavigate();
  const { accountId } = useParams();
  const tab = useValidTab(TABS, 'review');
  const [searchParams, setSearchParams] = useSearchParams();
  const [accountDrawerTab, setAccountDrawerTab] = useDrawerTab('snAccountTab', 'identity', ACCOUNT_TAB_IDS);
  const localModels = useLocalModels();
  const { idsByProvider: visionIds, loaded: visionLoaded } = useVisionModelIds();
  const [accounts, setAccounts] = useState([]);
  const [territories, setTerritories] = useState([]);
  const [items, setItems] = useState([]);
  const [actions, setActions] = useState([]);
  const [resourcesAccountId, setResourcesAccountId] = useState(null);
  const [accountRead, setAccountRead] = useState({ status: 'loading' });
  const [resourceReads, setResourceReads] = useState({});
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [newAccount, setNewAccount] = useState(emptyAccount);
  const [editAccount, setEditAccount] = useState(emptyAccount);
  const [savedAccount, setSavedAccount] = useState(emptyAccount);
  const [newTerritory, setNewTerritory] = useState(emptyTerritory);
  const [editingTerritoryId, setEditingTerritoryId] = useState(null);
  const [editTerritory, setEditTerritory] = useState(emptyTerritory);
  const { isConfirming: isConfirmingTerritory, requestDelete: requestDeleteTerritory, cancelDelete: cancelDeleteTerritory } = useConfirmDelete();
  const [draft, setDraft] = useState(emptyDraft);
  const [accountFormError, setAccountFormError] = useState('');
  const [analysisResults, setAnalysisResults] = useState({});
  const [feedbackDrafts, setFeedbackDrafts] = useState({});
  // Feedback saved against an analysis that is not (yet) the stored latest one
  // in the loaded list, e.g. a run from this session. A stored latest analysis
  // always reads from the list, so another tab's later edit is never shadowed.
  const [sessionFeedback, setSessionFeedback] = useState({});
  const [confirmRemoveAccount, setConfirmRemoveAccount] = useState(false);
  const selectedLoadRef = useRef({});
  const accountsLoadRef = useRef(0);
  const currentAccountIdRef = useRef(accountId);
  const selectedAccountIdRef = useRef(null);
  const savedAccountRef = useRef(emptyAccount);
  currentAccountIdRef.current = accountId;

  const selected = accounts.find((account) => account.id === accountId) || null;
  const activeTab = selected ? tab : 'accounts';
  const accountPath = (id, nextTab = tab) => `/stacker-news/${id}/${nextTab}`;
  // Which account form the drawer is showing, in the URL so the open panel is
  // shareable and reload-safe. `edit` needs a selected account to edit; every
  // account switch navigates by path, which drops the param and closes the drawer.
  const accountFormMode = searchParams.get('snAccount');
  const accountDrawerOpen = accountFormMode === 'new' || (accountFormMode === 'edit' && Boolean(selected));
  const openAccountForm = useCallback((mode) => {
    setAccountFormError('');
    setSearchParams((previous) => {
      const next = new URLSearchParams(previous);
      if (mode) next.set('snAccount', mode);
      else { next.delete('snAccount'); next.delete('snAccountTab'); }
      return next;
    }, { replace: true });
  }, [setSearchParams]);
  const closeAccountForm = useCallback(() => openAccountForm(null), [openAccountForm]);
  const models = useMemo(() => [...new Set(localModels.ollama)], [localModels.ollama]);
  // The vision stage sends images to whatever id is configured, so only models
  // that can actually see one belong in that picker: the server's capability map
  // unioned with the id regex (the regex alone goes stale as new VLM families
  // ship). The text picker keeps the full installed list.
  const visionModels = useMemo(
    () => models.filter((id) => visionLocalModelFilter(id, OLLAMA_PROVIDER, visionIds)),
    [models, visionIds],
  );
  // Distinguish "still asking which models can see" from "asked, none installed" —
  // either fetch still in flight leaves the filtered list empty for a reason that
  // is not "you have no vision model".
  const visionPending = !visionLoaded || localModels.loading;
  const accountFormDirty = selected ? !sameAccountForm(editAccount, savedAccount) : false;
  const accountActionsDisabled = accountFormDirty || Boolean(busy);
  const visibleTerritories = resourcesAccountId === accountId && resourceReads.territories?.status === 'ready' ? territories : [];
  const visibleItems = resourcesAccountId === accountId && resourceReads.items?.status === 'ready' ? items : [];
  const visibleActions = resourcesAccountId === accountId && resourceReads.actions?.status === 'ready' ? actions : [];

  const resourceReady = (key) => resourcesAccountId === accountId && resourceReads[key]?.status === 'ready';

  const loadAccounts = useCallback(async (refresh = false) => {
    const requestId = ++accountsLoadRef.current;
    if (!refresh) setAccountRead({ status: 'loading' });
    const result = await getStackerNewsAccounts({ silent: true }).catch((err) => ({ error: err.message }));
    if (accountsLoadRef.current !== requestId) return;
    if (result?.error) setAccountRead({ status: 'error', error: result.error });
    else {
      setAccounts(result?.accounts || []);
      setAccountRead({ status: 'ready' });
    }
  }, []);

  const loadResource = useCallback(async (key, refresh = false) => {
    const requestedAccountId = accountId;
    const requestId = (selectedLoadRef.current[key] || 0) + 1;
    selectedLoadRef.current[key] = requestId;
    if (!refresh) setResourceReads((previous) => ({ ...previous, [key]: { status: 'loading' } }));
    const readers = { territories: getStackerNewsTerritories, items: getStackerNewsItems, actions: getStackerNewsActions };
    const setters = { territories: setTerritories, items: setItems, actions: setActions };
    const result = await readers[key](requestedAccountId, { silent: true }).catch((err) => ({ error: err.message }));
    if (selectedLoadRef.current[key] !== requestId || currentAccountIdRef.current !== requestedAccountId) return;
    if (result?.error) setResourceReads((previous) => ({ ...previous, [key]: { status: 'error', error: result.error } }));
    else {
      setters[key](result?.[key] || []);
      setResourceReads((previous) => ({ ...previous, [key]: { status: 'ready' } }));
    }
  }, [accountId]);

  const loadSelected = useCallback(async (refresh = false) => {
    // A long request started before an account switch must not take the page back.
    if (currentAccountIdRef.current !== accountId) return;
    setResourcesAccountId(accountId);
    if (!refresh) {
      setTerritories([]); setItems([]); setActions([]);
      setResourceReads({});
    }
    if (!accountId) return;
    await Promise.all(['territories', 'items', 'actions'].map((key) => loadResource(key, refresh)));
  }, [accountId, loadResource]);

  const renderReadStatus = (key) => {
    const read = key === 'accounts' ? accountRead : resourcesAccountId === accountId ? resourceReads[key] : null;
    if (read?.status === 'ready') return null;
    const label = { accounts: 'accounts', territories: 'communities', items: 'stored content', actions: 'actions' }[key];
    return read?.status === 'error'
      ? <div role="status" className="my-2 rounded border border-port-error p-3 text-sm text-port-error">Could not load {label}: {read.error} <button type="button" className={secondaryButton} onClick={() => key === 'accounts' ? loadAccounts() : loadResource(key)}>Retry {label}</button></div>
      : <p role="status" className="my-2 text-sm text-port-text-muted">Loading {label}…</p>;
  };

  useEffect(() => { loadAccounts(); }, [loadAccounts]);
  useEffect(() => { loadSelected(); }, [loadSelected]);
  const reconcile = () => {
    void loadAccounts(true);
    if (accountId) void loadSelected(true);
  };
  useSocketEvent('stacker-news:changed', payload => {
    void loadAccounts(true);
    if (accountId && (payload?.accountId == null || payload.accountId === accountId)) void loadSelected(true);
  }, { reconcile });
  useEffect(() => {
    setEditingTerritoryId(null);
    setEditTerritory(emptyTerritory);
    cancelDeleteTerritory();
    setConfirmRemoveAccount(false);
  }, [accountId, cancelDeleteTerritory]);
  useEffect(() => {
    if (!selected) {
      selectedAccountIdRef.current = null;
      return;
    }
    const nextSaved = accountToForm(selected);
    const switchedAccounts = selectedAccountIdRef.current !== selected.id;
    setEditAccount((current) => switchedAccounts || sameAccountForm(current, savedAccountRef.current) ? nextSaved : current);
    selectedAccountIdRef.current = selected.id;
    savedAccountRef.current = nextSaved;
    setSavedAccount(nextSaved);
  }, [selected]);

  const finish = (key, promise, onSuccess) => {
    setBusy(key); setError(''); setNotice('');
    promise.then(onSuccess, (err) => setError(err.message)).finally(() => setBusy(''));
  };

  // Save can fire from any drawer tab, so reject on the first invalid field and
  // switch to the tab that holds it rather than failing silently server-side.
  const rejectInvalidAccount = (form) => {
    const invalid = validateAccountForm(form);
    if (!invalid) { setAccountFormError(''); return false; }
    setAccountDrawerTab(invalid.tab);
    setAccountFormError(invalid.message);
    return true;
  };

  const createAccount = (event) => {
    event.preventDefault();
    if (rejectInvalidAccount(newAccount)) return;
    finish('create-account', createStackerNewsAccount({
      label: newAccount.label, username: newAccount.username, enabled: newAccount.enabled, ...(newAccount.apiKey ? { apiKey: newAccount.apiKey } : {}),
      readTransport: newAccount.readTransport,
      monitoringEnabled: newAccount.monitoringEnabled, monitoringIntervalMinutes: Number(newAccount.monitoringIntervalMinutes),
      syncItemLimit: Number(newAccount.syncItemLimit),
      analysisEnabled: newAccount.analysisEnabled, textModel: newAccount.textModel, visionModel: newAccount.visionModel,
      rules: accountRules(newAccount),
    }, { silent: true }), (result) => {
      setAccounts((previous) => [...previous, result]); setNewAccount(emptyAccount); navigate(accountPath(result.id, 'accounts'));
    });
  };

  const saveAccount = (event) => {
    event.preventDefault();
    if (!selected) return;
    if (rejectInvalidAccount(editAccount)) return;
    const savedAccountId = selected.id;
    finish('save-account', updateStackerNewsAccount(savedAccountId, {
      label: editAccount.label, username: editAccount.username, enabled: editAccount.enabled,
      ...(editAccount.clearApiKey ? { apiKey: '' } : editAccount.apiKey ? { apiKey: editAccount.apiKey } : {}),
      readTransport: editAccount.readTransport,
      monitoringEnabled: editAccount.monitoringEnabled, monitoringIntervalMinutes: Number(editAccount.monitoringIntervalMinutes),
      syncItemLimit: Number(editAccount.syncItemLimit),
      analysisEnabled: editAccount.analysisEnabled, textModel: editAccount.textModel, visionModel: editAccount.visionModel,
      rules: accountRules(editAccount),
    }, { silent: true }), (result) => {
      setAccounts((previous) => previous.map((candidate) => candidate.id === result.id ? result : candidate));
      if (currentAccountIdRef.current !== savedAccountId) return;
      const nextSaved = accountToForm(result);
      savedAccountRef.current = nextSaved;
      setSavedAccount(nextSaved);
      setEditAccount(nextSaved);
      closeAccountForm();
      setNotice('Account rules and schedule saved.');
    });
  };

  const removeAccount = () => {
    if (!selected) return;
    const removedId = selected.id;
    finish('delete-account', deleteStackerNewsAccount(removedId, { silent: true }), () => {
      setAccounts((previous) => previous.filter((candidate) => candidate.id !== removedId));
      setConfirmRemoveAccount(false);
      if (currentAccountIdRef.current === removedId) navigate('/stacker-news');
      setNotice('Account removed.');
    });
  };

  const createTerritory = (event) => {
    event.preventDefault();
    if (!selected) return;
    const createdForId = selected.id;
    finish('create-territory', createStackerNewsTerritory({
      accountId: createdForId, ...territoryPayload(newTerritory),
    }, { silent: true }), (result) => {
      if (currentAccountIdRef.current !== createdForId) return;
      setTerritories((previous) => [...previous, result]); setNewTerritory(emptyTerritory);
    });
  };

  const saveTerritory = (event) => {
    event.preventDefault();
    if (!editingTerritoryId) return;
    finish(`save-territory-${editingTerritoryId}`, updateStackerNewsTerritory(editingTerritoryId, territoryPayload(editTerritory), { silent: true }), (result) => {
      setTerritories((previous) => previous.map((territory) => territory.id === result.id ? result : territory));
      setEditingTerritoryId(null); setEditTerritory(emptyTerritory); setNotice('Community settings saved.');
    });
  };

  const removeTerritory = (territory) => finish(`delete-territory-${territory.id}`, deleteStackerNewsTerritory(territory.id, { silent: true }), () => {
    setTerritories((previous) => previous.filter((candidate) => candidate.id !== territory.id));
    cancelDeleteTerritory();
    if (editingTerritoryId === territory.id) { setEditingTerritoryId(null); setEditTerritory(emptyTerritory); }
    setNotice('Community removed.');
  });

  const checkConnection = () => selected && finish('verify', verifyStackerNewsAccount(selected.id, 'api', { silent: true }), (result) => {
    setNotice(!result.connected ? 'Add an API key before testing.' : `API identity: @${result.username}. ${result.matchesConfigured ? 'Matches this account.' : 'Mismatch: writes are blocked.'}`);
  });
  const checkBrowser = () => selected && finish('browser', getStackerNewsBrowserIdentity(selected.id, { silent: true }), (result) => {
    setNotice(`Pinned browser identity: @${result.username || 'unknown'}. ${result.matchesConfigured ? 'Matches this account.' : 'Mismatch: handoffs are blocked.'}`);
  });
  // The route's `stacker-news:changed` event drives the refresh; reloading here
  // as well would blank the visible lists to "Loading…".
  const syncNow = () => selected && finish('sync', syncStackerNewsAccount(selected.id, { silent: true }), (result) => {
    if (result.skipped) {
      setNotice(result.reason === 'monitoring_disabled' ? 'Sync skipped because monitoring is disabled.' : 'Sync was skipped.');
    } else if (result.error) {
      setError(`Sync finished with failures (${result.ingested} item(s) checked, ${result.analyzed} analyzed). ${result.error}`);
    } else {
      setNotice(`Sync complete via ${result.transport === 'api' ? 'the API key' : 'the pinned browser'}: ${result.ingested} newest item(s) checked, ${result.analyzed} analyzed (cap ${result.newestItemLimit || selected.syncItemLimit || 30} per community).`);
    }
  });
  const analyze = (item) => finish(`analyze-${item.id}`, analyzeStackerNewsItem(item.id, { silent: true }), (result) => {
    setAnalysisResults((previous) => ({ ...previous, [item.id]: result }));
    setNotice(result.stale ? 'Content changed during analysis; the stale result cannot drive an action.' : `Policy decision: ${result.policy?.decision || 'review'}.`);
  });
  // Feedback targets the newest policy-stage analysis, whether it was run by
  // hand this session or by a scheduled sync.
  const feedbackAnalysisId = (item) => analysisResults[item.id]?.analysisId
    || (item.latestAnalysis?.stage === 'policy' ? item.latestAnalysis.id : null);
  const feedbackFor = (item, analysisId) => (item.latestAnalysis?.id === analysisId
    ? item.latestAnalysis.moderatorFeedback
    : sessionFeedback[analysisId] || '');
  const saveFeedback = (item) => {
    const analysisId = feedbackAnalysisId(item);
    const feedback = feedbackDrafts[item.id]?.trim();
    if (!analysisId || !feedback) return;
    finish(`feedback-${item.id}`, addStackerNewsAnalysisFeedback(analysisId, feedback, { silent: true }), (result) => {
      setItems((previous) => previous.map((candidate) => candidate.latestAnalysis?.id === analysisId
        ? { ...candidate, latestAnalysis: { ...candidate.latestAnalysis, moderatorFeedback: result.moderatorFeedback } }
        : candidate));
      setSessionFeedback((previous) => ({ ...previous, [analysisId]: result.moderatorFeedback }));
      setFeedbackDrafts((previous) => ({ ...previous, [item.id]: '' })); setNotice('Moderator feedback recorded with the policy version.');
    });
  };

  const upsertAction = (action) => {
    setActions((previous) => [action, ...previous.filter((candidate) => candidate.id !== action.id)]);
  };

  const createAction = (event) => {
    event.preventDefault();
    if (!selected) return;
    const isPost = draft.kind.endsWith('_post');
    const isComment = draft.kind.endsWith('_comment');
    const isBrowserHandoff = draft.kind === 'open_browser';
    const needsTerritory = isPost || (isBrowserHandoff && draft.destination === 'territory_settings');
    const needsItem = isComment || (isBrowserHandoff && draft.destination === 'item');
    const data = {
      accountId: selected.id,
      kind: draft.kind,
      ...(needsTerritory && draft.territoryId ? { territoryId: draft.territoryId } : {}),
      ...(needsItem && draft.itemId ? { itemId: draft.itemId } : {}),
      ...(isBrowserHandoff ? { destination: draft.destination, payload: draft.destination === 'item' ? { intent: draft.intent } : {} } : {}),
      ...(isPost ? { payload: { title: draft.title, body: draft.body } } : {}),
      ...(isComment ? { payload: { body: draft.body } } : {}),
    };
    finish('create-action', createStackerNewsAction(data, { silent: true }), (result) => {
      if (currentAccountIdRef.current !== data.accountId) return;
      upsertAction(result);
      setDraft(emptyDraft);
      navigate(accountPath(selected.id, 'review'));
    });
  };

  const reviewAction = (action, state) => finish(`review-${action.id}`, reviewStackerNewsAction(action.id, { state }, { silent: true }), (result) => {
    setActions((previous) => previous.map((candidate) => candidate.id === result.id ? result : candidate));
  });
  const executeAction = (action) => finish(`execute-${action.id}`, executeStackerNewsAction(action.id, { silent: true }), (result) => {
    setActions((previous) => previous.map((candidate) => candidate.id === result.id ? result : candidate));
    setNotice(result.state === 'completed'
      ? result.result?.intent === 'zap' ? 'Zap handoff opened. Complete the zap manually in the verified browser.'
        : result.result?.intent === 'moderate' ? 'Moderation handoff opened. Complete the moderation manually in the verified browser.'
          : 'Reviewed action completed.'
      : `Action failed safely: ${result.error}`);
  });

  const queueItemHandoff = (item, intent) => {
    if (!selected) return;
    finish(`handoff-${item.id}-${intent}`, createStackerNewsAction({
      accountId: selected.id,
      itemId: item.id,
      territoryId: item.territoryId,
      kind: 'open_browser',
      destination: 'item',
      payload: { intent },
    }, { silent: true }), (result) => {
      upsertAction(result);
      setNotice(`${intent === 'zap' ? 'Zap' : 'Moderation'} handoff queued for human review.`);
    });
  };

  const prepareReply = (item) => {
    setDraft({ ...emptyDraft, kind: 'draft_comment', itemId: item.id, territoryId: item.territoryId || '' });
    navigate(accountPath(selected.id, 'drafts'));
  };

  const analysisForItem = (item) => analysisResults[item.id]?.policy
    || (item.latestAnalysis?.stage === 'policy' ? item.latestAnalysis.result : null);
  const activeItemIntent = (item, intent) => visibleActions.some((action) => action.itemId === item.id
    && (action.payload?.intent || 'inspect') === intent
    && isActiveAction(action));
  const itemNeedsAttention = (item) => {
    const policy = analysisForItem(item);
    return !policy || ['review', 'escalate'].includes(policy.decision);
  };

  // Every scoped list is filtered to the selected account, so each section says
  // whose workspace it is showing rather than reading as a global list.
  const scope = selected ? `@${selected.username}` : '';

  const renderReview = () => {
    const waitingActions = visibleActions.filter((action) => ['pending_review', 'approved'].includes(action.state));
    const attentionCount = visibleItems.filter(itemNeedsAttention).length;
    const imageCount = visibleItems.filter((item) => item.imageUrls?.length).length;
    return (
      <div className="space-y-3">
        <section className="grid gap-2 sm:grid-cols-3">
          <div className="rounded border border-port-border bg-port-card p-3"><div className="text-xs uppercase tracking-wide text-port-text-muted">Newest items</div><div className="mt-1 text-2xl font-semibold text-port-text">{resourceReady('items') ? formatCount(visibleItems.length) : '—'}</div><div className="text-xs text-port-text-muted">Showing the newest {selected.syncItemLimit || 30} per community</div></div>
          <div className="rounded border border-port-border bg-port-card p-3"><div className="text-xs uppercase tracking-wide text-port-text-muted">Needs attention</div><div className="mt-1 text-2xl font-semibold text-port-warning">{resourceReady('items') ? formatCount(attentionCount) : '—'}</div><div className="text-xs text-port-text-muted">Unanalyzed, review, or escalated</div></div>
          <div className="rounded border border-port-border bg-port-card p-3"><div className="text-xs uppercase tracking-wide text-port-text-muted">Image posts</div><div className="mt-1 text-2xl font-semibold text-port-text">{resourceReady('items') ? formatCount(imageCount) : '—'}</div><div className="text-xs text-port-text-muted">Ollama vision is {selected.visionModel ? 'configured' : 'not configured'}</div></div>
        </section>
        <section className="flex flex-wrap items-center justify-between gap-3 rounded border border-port-border bg-port-card p-3 text-sm"><div><span className="font-medium text-port-text">Automation:</span> <span className="text-port-text">{selected.monitoringEnabled ? `syncs every ${selected.monitoringIntervalMinutes} minutes` : 'scheduled sync is off'}</span><span className="text-port-text-muted"> · </span><span className="text-port-text">{selected.analysisEnabled ? 'new items are analyzed automatically' : 'analysis runs only when requested'}</span><span className="text-port-text-muted"> · </span><span className="text-port-text">cap {selected.syncItemLimit || 30} per community</span><SyncStatus account={selected} /></div><button className={secondaryButton} onClick={() => navigate(`${accountPath(selected.id, 'accounts')}?snAccount=edit&snAccountTab=monitoring`)}>Configure automation</button></section>
        <div className="grid gap-3 xl:grid-cols-2">
          <section className="rounded border border-port-border bg-port-card p-4">
            <div className="flex items-center justify-between gap-2"><div><h2 className="font-semibold text-port-text">Approval queue for {scope}</h2><p className="mt-1 text-sm text-port-text-muted">Human approval comes before every reply, zap, or moderation handoff.</p></div><span className="rounded-full bg-port-bg px-2 py-1 text-xs text-port-text">{resourceReady('actions') ? `${formatCount(waitingActions.length)} waiting` : 'Unavailable'}</span></div>
            <div className="mt-3 space-y-2">
              {renderReadStatus('actions')}{waitingActions.map((action) => (
                <div key={action.id} className="rounded border border-port-border p-3 text-sm">
                  <div className="flex items-center justify-between gap-2"><span className="font-medium text-port-text">{action.payload?.intent ? `${action.payload.intent} handoff` : action.kind.replaceAll('_', ' ')}</span><span className="text-xs text-port-text-muted">{action.state.replaceAll('_', ' ')}</span></div>
                  <div className="mt-1 whitespace-pre-wrap text-port-text-muted">{action.payload?.title || action.payload?.body || `Fixed ${action.destination || 'local'} action`}</div>
                  <div className="mt-1 text-xs text-port-text-muted">Reviewed target: @{action.reviewedTarget?.username || selected.username}{action.reviewedTarget?.territorySlug ? ` · ${action.reviewedTarget.territorySlug}` : ''}{action.reviewedTarget?.remoteItemId ? ` · item ${action.reviewedTarget.remoteItemId}` : ''}</div>
                  <div className="mt-1 font-mono text-[11px] text-port-text-muted">content {action.sourceContentHash?.slice(0, 10) || 'n/a'} · rules {action.rulesHash?.slice(0, 10) || 'n/a'} · {action.policyVersion}</div>
                  {action.state === 'pending_review' && <div className="mt-2 flex gap-2"><button className={buttonClass} disabled={busy === `review-${action.id}`} data-voice-guard="exclude" onClick={() => reviewAction(action, 'approved')}>Approve</button><button className={secondaryButton} onClick={() => reviewAction(action, 'rejected')}>Reject</button></div>}
                  {action.state === 'approved' && (isApprovalExpired(action)
                    ? <div className="mt-2 flex flex-wrap items-center gap-2"><span className="text-xs text-port-warning">Approval expired</span><button type="button" className={secondaryButton} disabled={busy === `review-${action.id}`} onClick={() => reviewAction(action, 'pending_review')}>Re-submit for review</button></div>
                    : <button className={`${buttonClass} mt-2`} disabled={busy === `execute-${action.id}`} data-voice-guard="exclude" onClick={() => executeAction(action)}>Open verified handoff</button>)}
                </div>
              ))}
              {resourceReady('actions') && !waitingActions.length && <p className="text-sm text-port-text-muted">No actions are waiting for {scope}. Use the newest-item buttons to queue a reply, zap, or moderation handoff.</p>}
            </div>
          </section>
          <section className="rounded border border-port-border bg-port-card p-4">
            <div className="flex flex-wrap items-center justify-between gap-2"><div><h2 className="font-semibold text-port-text">Monitored content for {scope}</h2><p className="text-sm text-port-text-muted">Remote text and images remain untrusted data. The queue is newest first.</p></div><button className={secondaryButton} disabled={accountActionsDisabled} onClick={syncNow}>Sync newest</button></div>
            <div className="mt-3 space-y-3">
              {renderReadStatus('items')}{visibleItems.map((item) => {
                const policy = analysisForItem(item);
                const hasImages = Boolean(item.imageUrls?.length);
                const itemUrl = stackerNewsItemUrl(item.remoteId);
                const queuedZap = activeItemIntent(item, 'zap');
                const queuedModeration = activeItemIntent(item, 'moderate');
                return <article key={item.id} className="rounded border border-port-border p-3">
                  <div className="flex items-start justify-between gap-2"><div><h3 className="font-medium text-port-text">{item.title || `${item.kind} by @${item.authorName}`}</h3><div className="mt-1 text-xs text-port-text-muted">@{item.authorName || 'unknown'} · {timeAgo(item.remoteCreatedAt || item.receivedAt, 'unknown time')}{hasImages ? ` · ${item.imageUrls.length} image${item.imageUrls.length === 1 ? '' : 's'}` : ''}</div></div><span className={`rounded-full px-2 py-1 text-xs ${policy?.decision === 'escalate' ? 'bg-port-error/20 text-port-error' : policy?.decision === 'review' ? 'bg-port-warning/20 text-port-warning' : policy ? 'bg-port-bg text-port-text' : 'bg-port-accent/20 text-port-accent'}`}>{policy?.decision || 'new'}</span></div>
                  <div className="mt-2 line-clamp-3 text-sm text-port-text-muted">{item.body || (hasImages ? 'Image-first post; run the configured Ollama vision model before deciding.' : 'No text content.')}</div>
                  {hasImages && <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-port-text-muted"><span>Image evidence is normalized before Ollama sees it.</span>{itemUrl && <a className="text-port-accent underline" href={itemUrl} target="_blank" rel="noreferrer">Open item</a>}</div>}
                  {policy?.reasons?.length ? <div className="mt-2 text-xs text-port-warning">Why: {policy.reasons.join(', ')}</div> : null}
                  {(analysisResults[item.id] || feedbackAnalysisId(item)) && <div className="mt-2 rounded bg-port-bg p-2 text-xs text-port-text">{analysisResults[item.id] && <div>Latest run: {analysisResults[item.id].stale ? 'stale result discarded' : policy?.decision || 'review'}</div>}{feedbackAnalysisId(item) && <>{feedbackFor(item, feedbackAnalysisId(item)) && <div className="mt-2 whitespace-pre-wrap text-port-text-muted">Saved feedback: {feedbackFor(item, feedbackAnalysisId(item))}</div>}<div className="mt-2 flex flex-wrap gap-2"><input aria-label={`Feedback for ${item.title || item.id}`} className={`${fieldClass} min-w-0 flex-1`} placeholder="Moderator feedback" value={feedbackDrafts[item.id] || ''} onChange={(event) => setFeedbackDrafts((previous) => ({ ...previous, [item.id]: event.target.value }))} /><button className={secondaryButton} disabled={busy === `feedback-${item.id}`} onClick={() => saveFeedback(item)}>Save feedback</button></div></>}</div>}
                  <div className="mt-3 flex flex-wrap gap-2"><button className={buttonClass} disabled={accountActionsDisabled || busy === `analyze-${item.id}`} onClick={() => analyze(item)}>{hasImages ? 'Analyze image with Ollama' : 'Analyze with Ollama'}</button><button className={secondaryButton} disabled={accountActionsDisabled} onClick={() => prepareReply(item)}>Prepare reply</button><button className={secondaryButton} disabled={accountActionsDisabled || !resourceReady('actions') || queuedZap || busy === `handoff-${item.id}-zap`} onClick={() => queueItemHandoff(item, 'zap')}>{queuedZap ? 'Zap queued' : 'Queue zap'}</button><button className={secondaryButton} disabled={accountActionsDisabled || !resourceReady('actions') || queuedModeration || busy === `handoff-${item.id}-moderate`} onClick={() => queueItemHandoff(item, 'moderate')}>{queuedModeration ? 'Moderation queued' : 'Queue moderation'}</button></div>
                </article>;
              })}
              {resourceReady('items') && !visibleItems.length && <p className="text-sm text-port-text-muted">No stored content for {scope}. Add a community, then sync newest explicitly or enable scheduled monitoring.</p>}
            </div>
          </section>
        </div>
      </div>
    );
  };

  const renderTerritory = () => (
    <div className="grid gap-3 lg:grid-cols-2">
      <section className="rounded border border-port-border bg-port-card p-4">
        <h2 className="font-semibold text-port-text">Communities for {scope}</h2>
        <div className="mt-3 space-y-2">
          {renderReadStatus('territories')}{visibleTerritories.map((territory) => editingTerritoryId === territory.id ? (
            <TerritoryForm key={territory.id} prefix={`edit-territory-${territory.id}`} title={`Edit ${territory.label || territory.slug}`} form={editTerritory} setForm={setEditTerritory} onSubmit={saveTerritory} busy={busy === `save-territory-${territory.id}`} onCancel={() => { setEditingTerritoryId(null); setEditTerritory(emptyTerritory); }} submitLabel="Save community" />
          ) : (
            <div key={territory.id} className="rounded border border-port-border p-3">
              <div className="flex justify-between gap-2"><span className="font-medium text-port-text">{territory.label || territory.slug}</span><span className="text-xs text-port-text-muted">{territory.isOwned ? (territory.remoteSettings?.ownershipVerified ? 'Ownership verified' : 'Owned · not verified') : 'Monitored'}</span></div>
              <p className="mt-1 text-sm text-port-text-muted">{territory.rules?.guidance || (territory.inheritAccountRules ? 'Inherits account rules.' : 'No custom guidance.')}</p>
              <div className="mt-1 text-xs text-port-text-muted">Monitoring: {territory.monitoringEnabled == null ? 'inherit account' : territory.monitoringEnabled ? 'on' : 'off'}</div>
              <div className="mt-2 flex flex-wrap gap-2">
                <button type="button" className={secondaryButton} onClick={() => { setEditingTerritoryId(territory.id); setEditTerritory(territoryToForm(territory)); cancelDeleteTerritory(); }}>Edit</button>
                {isConfirmingTerritory(territory.id) ? (
                  <ConfirmButtonPair
                    confirmText="Confirm delete"
                    busy={busy === `delete-territory-${territory.id}`}
                    ariaLabel={`Confirm delete community ${territory.label || territory.slug}`}
                    onConfirm={() => removeTerritory(territory)}
                    onCancel={cancelDeleteTerritory}
                  />
                ) : (
                  <button type="button" className={secondaryButton} onClick={() => requestDeleteTerritory(territory.id)}>Delete</button>
                )}
              </div>
            </div>
          ))}
          {resourceReady('territories') && !visibleTerritories.length && <p className="text-sm text-port-text-muted">Add communities {scope} monitors or owns.</p>}
        </div>
      </section>
      <TerritoryForm prefix="new-territory" title={`Add community to ${scope}`} form={newTerritory} setForm={setNewTerritory} onSubmit={createTerritory} busy={busy === 'create-territory' || !resourceReady('territories')} submitLabel="Add community" />
    </div>
  );

  const renderDrafts = () => {
    const post = draft.kind.endsWith('_post');
    const comment = draft.kind.endsWith('_comment');
    return <form className="mx-auto max-w-2xl rounded border border-port-border bg-port-card p-4" onSubmit={createAction}><h2 className="font-semibold text-port-text">Prepare a review-gated action for {scope}</h2><p className="mt-1 text-sm text-port-text-muted">Wallet actions are browser handoffs only. Publishing uses the constrained API after separate approval.</p><div className="mt-3 space-y-3"><Field id="action-kind" label="Action"><select id="action-kind" className={fieldClass} value={draft.kind} onChange={(event) => setDraft({ ...draft, kind: event.target.value })}><option value="draft_comment">Local comment draft</option><option value="publish_comment">Publish comment after review</option><option value="draft_post">Local post draft</option><option value="publish_post">Publish post after review</option><option value="open_browser">Open fixed browser handoff</option></select></Field>{draft.kind === 'open_browser' && <Field id="action-destination" label="Handoff"><select id="action-destination" className={fieldClass} value={draft.destination} onChange={(event) => setDraft({ ...draft, destination: event.target.value })}><option value="item">Item (inspect, zap, or moderate manually)</option><option value="territory_settings">Territory settings</option></select></Field>}{draft.kind === 'open_browser' && draft.destination === 'item' && <Field id="action-intent" label="Human task"><select id="action-intent" className={fieldClass} value={draft.intent} onChange={(event) => setDraft({ ...draft, intent: event.target.value })}><option value="inspect">Inspect item</option><option value="zap">Zap item</option><option value="moderate">Moderate item</option></select><p className="mt-1 text-xs text-port-text-muted">The approved step opens the verified item page; you still complete the zap or moderation yourself.</p></Field>}{(comment || (draft.kind === 'open_browser' && draft.destination === 'item')) && <Field id="action-item" label="Source item">{renderReadStatus('items')}<select id="action-item" disabled={!resourceReady('items')} required className={fieldClass} value={draft.itemId} onChange={(event) => setDraft({ ...draft, itemId: event.target.value })}><option value="">Choose item</option>{visibleItems.map((item) => <option key={item.id} value={item.id}>{item.title || `${item.kind} by ${item.authorName}`}</option>)}</select></Field>}{(post || (draft.kind === 'open_browser' && draft.destination === 'territory_settings')) && <Field id="action-territory" label="Territory">{renderReadStatus('territories')}<select id="action-territory" disabled={!resourceReady('territories')} required className={fieldClass} value={draft.territoryId} onChange={(event) => setDraft({ ...draft, territoryId: event.target.value })}><option value="">Choose territory</option>{visibleTerritories.map((territory) => <option key={territory.id} value={territory.id}>{territory.label || territory.slug}</option>)}</select></Field>}{post && <Field id="action-title" label="Title"><input id="action-title" required className={fieldClass} value={draft.title} onChange={(event) => setDraft({ ...draft, title: event.target.value })} /></Field>}{(post || comment) && <Field id="action-body" label="Draft text"><textarea id="action-body" required className={fieldClass} rows="6" value={draft.body} onChange={(event) => setDraft({ ...draft, body: event.target.value })} /></Field>}<button type="submit" className={buttonClass} disabled={busy === 'create-action' || !resourceReady(post || (draft.kind === 'open_browser' && draft.destination === 'territory_settings') ? 'territories' : 'items')}>Send to approval queue</button></div></form>;
  };

  const renderAccounts = () => (
    <div className="grid gap-3 lg:grid-cols-2">
      <section className="rounded border border-port-border bg-port-card p-4">
        <div className="flex flex-wrap items-center justify-between gap-2"><h2 className="font-semibold text-port-text">Accounts</h2><button type="button" className={buttonClass} onClick={() => openAccountForm('new')}>Add account</button></div>
        <div className="mt-3 space-y-2">{accountRead.status === 'loading' && renderReadStatus('accounts')}{accounts.map((account) => <button key={account.id} className={`block w-full rounded border p-3 text-left ${account.id === selected?.id ? 'border-port-accent' : 'border-port-border'}`} onClick={() => navigate(accountPath(account.id, 'accounts'))}><div className="flex justify-between gap-2"><span className="font-medium text-port-text">{account.label}</span><span className="text-xs text-port-text-muted">{account.apiKeyConfigured ? 'Key protected' : 'No key'}</span></div><div className="mt-1 text-sm text-port-text-muted">@{account.username} · {account.monitoringEnabled ? `every ${account.monitoringIntervalMinutes}m · newest ${account.syncItemLimit || 30}/community` : 'monitoring off'}</div><SyncStatus account={account} /></button>)}{accountRead.status === 'ready' && !accounts.length && <p className="text-sm text-port-text-muted">No accounts configured.</p>}</div>
      </section>
      {selected ? (
        <section className="rounded border border-port-border bg-port-card p-4">
          <h2 className="font-semibold text-port-text">Settings and safety for {scope}</h2>
          <p className="mt-1 text-sm text-port-text-muted">{selected.label} · {selected.monitoringEnabled ? `monitored every ${selected.monitoringIntervalMinutes}m, newest ${selected.syncItemLimit || 30}/community` : 'monitoring off'} · reads via {selected.readTransport === 'api' ? 'API key' : 'pinned browser'} · {selected.apiKeyConfigured ? 'API key stored' : 'no API key stored'}</p>
          <div className="mt-3 flex flex-wrap gap-2">
            <button type="button" className={buttonClass} onClick={() => openAccountForm('edit')}>Edit account settings</button>
            {/* The API check is the one action that genuinely needs a stored
                key; reads and the browser check do not. Disable it with a
                reason rather than letting it fail with a bare error. */}
            <button type="button" className={secondaryButton} disabled={accountActionsDisabled || !selected.apiKeyConfigured} title={selected.apiKeyConfigured ? 'Test the stored API key against Stacker News' : 'No API key stored. Reads use the signed-in pinned browser; a key is only needed for reviewed publishing.'} onClick={checkConnection}>Check API identity</button>
            <button type="button" className={secondaryButton} disabled={accountActionsDisabled} onClick={checkBrowser}>Check browser identity</button>
            <button type="button" className={secondaryButton} disabled={accountActionsDisabled} onClick={syncNow}>Sync now</button>
            {!confirmRemoveAccount && <button type="button" className={secondaryButton} disabled={Boolean(busy)} onClick={() => setConfirmRemoveAccount(true)}>Remove account</button>}
          </div>
          {confirmRemoveAccount && <InlineConfirmRow className="mt-3" autoFocus question={`Remove ${scope} and its stored API key? Stored content, communities and actions for this account are deleted too.`} confirmText="Remove account" confirmDisabled={busy === 'delete-account'} cancelDisabled={busy === 'delete-account'} onConfirm={removeAccount} onCancel={() => setConfirmRemoveAccount(false)} />}
          {/* These three read server-side saved state, so an unsaved edit would
              silently not apply — say why they are disabled instead of leaving
              the user to guess (the checks are also disabled mid-save). Closing
              the drawer deliberately keeps the draft so a half-finished account
              edit survives reopening it, which means the only way back out of
              the disabled state has to be an explicit discard. (Selecting a
              different account still loads that account's saved form — there is
              one draft slot, not one per account.) */}
          {accountFormDirty && <div className="mt-3 flex flex-wrap items-center gap-2"><p className="text-sm text-port-warning">Unsaved changes to {scope}. Save the account before running these checks.</p><button type="button" className={secondaryButton} disabled={Boolean(busy)} onClick={() => { setEditAccount(savedAccount); setAccountFormError(''); }}>Discard changes</button></div>}
        </section>
      ) : <div className="rounded border border-port-border bg-port-card p-4 text-sm text-port-text-muted">Choose an account to edit its independent rules, models, and monitoring schedule.</div>}
    </div>
  );

  const accountDrawer = accountDrawerOpen && (
    <AccountDrawer
      mode={accountFormMode}
      username={accountFormMode === 'edit' ? selected?.username : ''}
      activeTab={accountDrawerTab}
      onTabChange={setAccountDrawerTab}
      onClose={closeAccountForm}
      formError={accountFormError}
      form={accountFormMode === 'edit' ? editAccount : newAccount}
      setForm={accountFormMode === 'edit' ? setEditAccount : setNewAccount}
      models={models}
      visionModels={visionModels}
      visionPending={visionPending}
      onSubmit={accountFormMode === 'edit' ? saveAccount : createAccount}
      busy={busy === (accountFormMode === 'edit' ? 'save-account' : 'create-account')}
      submitLabel={accountFormMode === 'edit' ? 'Save account' : 'Add protected account'}
      canClearCredential={accountFormMode === 'edit' && Boolean(selected?.apiKeyConfigured)}
    />
  );

  // Rendered into the page header, so the account in scope is switchable from
  // every tab instead of only from Accounts & Safety. Switching keeps the
  // current tab (accountPath defaults to it) and drops the drawer search params.
  const accountSwitcher = accounts.length ? (
    <>
      <label htmlFor="sn-account-switcher" className="sr-only">Stacker News account in scope</label>
      <select id="sn-account-switcher" className="max-w-[16rem] rounded border border-port-border bg-port-bg px-2 py-1 text-sm text-port-text" value={selected?.id || ''} onChange={(event) => navigate(accountPath(event.target.value, activeTab))}>
        {!selected && <option value="">Choose an account</option>}
        {accounts.map((account) => <option key={account.id} value={account.id}>{account.label} · @{account.username}</option>)}
      </select>
    </>
  ) : null;

  if (accountRead.status === 'loading' && !accounts.length) return <PageSkeleton header="bar" label="Loading Stacker News" tabs={TABS.length} cards={3} />;
  const notFound = accountRead.status === 'ready' && accountId && !selected;
  return <div className="flex h-full min-h-0 flex-col"><PageHeader icon={Newspaper} title="Stacker News" subtitle="Review-gated multi-account community stewardship" actions={accountSwitcher} /><TabPills tabs={TABS} activeTab={activeTab} onChange={(nextTab) => selected ? navigate(accountPath(selected.id, nextTab)) : navigate('/stacker-news')} ariaLabel="Stacker News sections" controlsIdPrefix="stacker-panel" /><TabPanel prefix="stacker-panel" tabId={activeTab} className="flex-1 overflow-auto p-4">{accountRead.status === 'error' && renderReadStatus('accounts')}{error && <div role="status" className="mb-3 rounded border border-port-error p-3 text-sm text-port-error">{error}</div>}{notice && <div className="mb-3 rounded border border-port-border p-3 text-sm text-port-text">{notice}</div>}{notFound && <div role="status" className="mb-3 rounded border border-port-error p-4 text-sm text-port-error">This Stacker News account was not found. <button className="underline" onClick={() => navigate('/stacker-news')}>Return to accounts.</button></div>}{activeTab === 'review' && selected && renderReview()}{activeTab === 'territory' && selected && renderTerritory()}{activeTab === 'drafts' && selected && renderDrafts()}{activeTab === 'activity' && selected && <section className="rounded border border-port-border bg-port-card p-4"><h2 className="font-semibold text-port-text">Action ledger for {scope}</h2><div className="mt-3 space-y-2">{renderReadStatus('actions')}{visibleActions.map((action) => <div key={action.id} className="rounded border border-port-border p-3 text-sm text-port-text"><div>{action.kind.replaceAll('_', ' ')} · {action.state}</div>{isApprovalExpired(action) && <div className="mt-1 text-port-warning">Approval expired. Re-submit it from the triage queue.</div>}{isInterrupted(action) && <div className="mt-1 text-port-warning">Interrupted before completion. Check Stacker News before queueing it again.</div>}{action.error &&<div role="status" className="mt-1 text-port-error">{action.error}</div>}{action.result?.handoffOpened && <div className="mt-1 text-port-text-muted">Fixed browser handoff opened.</div>}</div>)}{resourceReady('actions') && !visibleActions.length && <p className="text-sm text-port-text-muted">No actions recorded for {scope}.</p>}</div></section>}{activeTab === 'accounts' && renderAccounts()}</TabPanel>{accountDrawer}</div>;
}

// A failed sync must not read as a quiet community: show when it last ran and why it
// failed. Spans only, because the account card is a button.
function SyncStatus({ account }) {
  return (
    <span className="mt-1 block text-xs">
      <span className="block text-port-text-muted">Last sync: {account.lastSyncAt ? formatDateTime(account.lastSyncAt) : 'never'}</span>
      {account.lastError && <span role="status" className="block break-words text-port-error">Sync failed{account.lastErrorAt ? ` ${formatDateTime(account.lastErrorAt)}` : ''}: {account.lastError}</span>}
    </span>
  );
}

function Field({ id, label, children }) {
  return <div><label htmlFor={id} className="mb-1 block text-sm text-port-text">{label}</label>{children}</div>;
}

// The account config is grouped into Drawer tabs. All of its state lives
// in the page (newAccount / editAccount) because the Drawer body remounts on
// every tab switch (`key={currentTab}`) — an uncontrolled input here would
// silently lose what the user typed the moment they changed tabs.
function AccountDrawer({ mode, username, activeTab, onTabChange, onClose, formError, form, setForm, models, visionModels, visionPending, onSubmit, busy, submitLabel, canClearCredential }) {
  const update = (key, value) => setForm((previous) => ({
    ...previous,
    [key]: value,
    ...(key === 'apiKey' && value ? { clearApiKey: false } : {}),
    ...(key === 'clearApiKey' && value ? { apiKey: '' } : {}),
  }));
  const isNew = mode !== 'edit';
  const prefix = isNew ? 'new-account' : 'edit-account';
  const checkbox = (key, label) => <label className="flex gap-2 text-sm text-port-text"><input type="checkbox" checked={form[key]} onChange={(event) => update(key, event.target.checked)} /> {label}</label>;
  const textField = (id, label, key) => <Field id={`${prefix}-${id}`} label={label}><input id={`${prefix}-${id}`} className={fieldClass} value={form[key]} onChange={(event) => update(key, event.target.value)} /></Field>;
  const numberField = (id, label, key, min, max) => <Field id={`${prefix}-${id}`} label={label}><input id={`${prefix}-${id}`} type="number" min={min} max={max} className={fieldClass} value={form[key]} onChange={(event) => update(key, event.target.value)} /></Field>;
  return (
    <Drawer
      open
      onClose={onClose}
      title={isNew ? 'Add account' : 'Edit account'}
      subtitle={isNew ? 'Credentials are encrypted separately and never sent to a model.' : `@${username}`}
      size="lg"
      tabs={ACCOUNT_TABS}
      activeTab={activeTab}
      onTabChange={onTabChange}
      // Long-lived form: an Esc keystroke or a stray backdrop click mid-edit
      // must not discard 19 fields of configuration.
      closeOnEsc={false}
      closeOnBackdrop={false}
      closeLabel="Close account settings"
    >
      {formError && <div role="alert" className="mb-3 rounded border border-port-error p-3 text-sm text-port-error">{formError}</div>}
      <form className="space-y-3" onSubmit={onSubmit}>
        {activeTab === 'identity' && <>
          <Field id={`${prefix}-label`} label="Local label"><input id={`${prefix}-label`} required className={fieldClass} value={form.label} onChange={(event) => update('label', event.target.value)} /></Field>
          <Field id={`${prefix}-username`} label="Stacker News username"><input id={`${prefix}-username`} required className={fieldClass} value={form.username} onChange={(event) => update('username', event.target.value)} /></Field>
          <Field id={`${prefix}-read-transport`} label="Read transport">
            <select id={`${prefix}-read-transport`} className={fieldClass} value={form.readTransport} onChange={(event) => update('readTransport', event.target.value)}>
              <option value="browser">Signed-in pinned browser (no key needed)</option>
              <option value="api">Stacker News API key</option>
            </select>
            <p className="mt-1 text-xs text-port-text-muted">Identity checks and syncs read through the pinned browser by default. Choose the API only if a key is stored.</p>
          </Field>
          <Field id={`${prefix}-api-key`} label={isNew ? 'API key (optional)' : 'Replace API key (leave blank to keep)'}>
            <input id={`${prefix}-api-key`} type="password" className={fieldClass} disabled={form.clearApiKey} value={form.apiKey} onChange={(event) => update('apiKey', event.target.value)} />
            <p className="mt-1 text-xs text-port-text-muted">Optional. Stacker News grants API keys on request only — there is no self-serve setting — so PortOS needs one just for reviewed publishing, never for reads.</p>
          </Field>
          {canClearCredential && checkbox('clearApiKey', 'Remove stored API key when saving')}
          {checkbox('enabled', 'Account enabled')}
        </>}
        {activeTab === 'monitoring' && <>
          {checkbox('monitoringEnabled', 'Enable scheduled monitoring')}
          <div className="grid gap-2 sm:grid-cols-2">
            {numberField('interval', 'Monitoring interval (minutes)', 'monitoringIntervalMinutes', 5, 1440)}
            {numberField('sync-limit', 'Newest items per community', 'syncItemLimit', 1, 100)}
          </div>
          <p className="text-xs text-port-text-muted">Each sync reads only this many items from each community, newest first. Older snapshots remain stored but are not pulled into the active queue.</p>
          {checkbox('analysisEnabled', 'Analyze new or changed items automatically during monitoring')}
          <div className="grid gap-2 sm:grid-cols-2">
            <Field id={`${prefix}-text-model`} label="Ollama text model"><ModelSelect id={`${prefix}-text-model`} value={form.textModel} models={models} onChange={(value) => update('textModel', value)} /></Field>
            <Field id={`${prefix}-vision-model`} label="Ollama vision model"><ModelSelect id={`${prefix}-vision-model`} value={form.visionModel} models={visionModels} onChange={(value) => update('visionModel', value)} />{visionPending ? <p className="mt-1 text-xs text-port-text-muted">Checking which installed Ollama models can read an image…</p> : !visionModels.length ? <p className="mt-1 text-xs text-port-warning">No vision-capable Ollama model installed. Install one (e.g. a qwen-vl or llava model) to analyze images.</p> : null}</Field>
          </div>
        </>}
        {activeTab === 'stewardship' && <>
          <Field id={`${prefix}-guidance`} label="Stewardship guidance"><textarea id={`${prefix}-guidance`} className={fieldClass} rows="3" value={form.guidance} onChange={(event) => update('guidance', event.target.value)} /></Field>
          {textField('tone', 'Tone', 'tone')}
          {textField('allowed', 'Allowed themes', 'allowedThemes')}
          {textField('disallowed', 'Disallowed themes', 'disallowedThemes')}
          {textField('escalation', 'Escalation cues', 'escalationCues')}
          {textField('engagement', 'Desired engagement', 'desiredEngagement')}
        </>}
        {activeTab === 'budgets' && <div className="grid gap-2 sm:grid-cols-3">
          {numberField('hour-budget', 'Max/hour', 'maxPerHour', 1, 50)}
          {numberField('day-budget', 'Max/day', 'maxPerDay', 1, 200)}
          {numberField('spacing', 'Spacing min', 'minMinutesBetween', 0, 1440)}
        </div>}
        <div className="flex flex-wrap justify-end gap-2 pt-2">
          <button type="button" className={secondaryButton} onClick={onClose}>Close</button>
          <button type="submit" className={buttonClass} disabled={busy}>{submitLabel}</button>
        </div>
      </form>
    </Drawer>
  );
}

function TerritoryForm({ prefix, title, form, setForm, onSubmit, busy, submitLabel, onCancel = null }) {
  const update = (key, value) => setForm((previous) => ({ ...previous, [key]: value }));
  return <form className="rounded border border-port-border bg-port-card p-4" onSubmit={onSubmit}><h2 className="font-semibold text-port-text">{title}</h2><div className="mt-3 space-y-3"><Field id={`${prefix}-slug`} label="Territory slug"><input id={`${prefix}-slug`} required className={fieldClass} value={form.slug} onChange={(event) => update('slug', event.target.value)} /></Field><Field id={`${prefix}-label`} label="Local label"><input id={`${prefix}-label`} className={fieldClass} value={form.label} onChange={(event) => update('label', event.target.value)} /></Field><label className="flex gap-2 text-sm text-port-text"><input type="checkbox" checked={form.isOwned} onChange={(event) => update('isOwned', event.target.checked)} /> This account owns this community</label><label className="flex gap-2 text-sm text-port-text"><input type="checkbox" checked={form.inheritAccountRules} onChange={(event) => update('inheritAccountRules', event.target.checked)} /> Inherit account rules</label><Field id={`${prefix}-monitoring`} label="Monitoring override"><select id={`${prefix}-monitoring`} className={fieldClass} value={form.monitoringEnabled} onChange={(event) => update('monitoringEnabled', event.target.value)}><option value="">Inherit account</option><option value="true">Enabled</option><option value="false">Disabled</option></select></Field><Field id={`${prefix}-rules`} label="Territory guidance"><textarea id={`${prefix}-rules`} className={fieldClass} rows="3" value={form.guidance} onChange={(event) => update('guidance', event.target.value)} /></Field><Field id={`${prefix}-tone`} label="Tone override"><input id={`${prefix}-tone`} className={fieldClass} value={form.tone} onChange={(event) => update('tone', event.target.value)} /></Field><Field id={`${prefix}-allowed`} label="Allowed themes"><input id={`${prefix}-allowed`} className={fieldClass} value={form.allowedThemes} onChange={(event) => update('allowedThemes', event.target.value)} /></Field><Field id={`${prefix}-disallowed`} label="Disallowed themes"><input id={`${prefix}-disallowed`} className={fieldClass} value={form.disallowedThemes} onChange={(event) => update('disallowedThemes', event.target.value)} /></Field><Field id={`${prefix}-escalation`} label="Escalation cues"><input id={`${prefix}-escalation`} className={fieldClass} value={form.escalationCues} onChange={(event) => update('escalationCues', event.target.value)} /></Field><div className="flex gap-2">{onCancel && <button type="button" className={secondaryButton} onClick={onCancel}>Cancel</button>}<button type="submit" className={buttonClass} disabled={busy}>{submitLabel}</button></div></div></form>;
}

function ModelSelect({ id, value, models, onChange }) {
  return <select id={id} className={fieldClass} value={value} onChange={(event) => onChange(event.target.value)}><option value="">Disabled</option>{value && !models.includes(value) && <option value={value}>{value} (configured)</option>}{models.map((model) => <option key={model} value={model}>{model}</option>)}</select>;
}
