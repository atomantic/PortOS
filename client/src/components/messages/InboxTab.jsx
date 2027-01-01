import { messageSender } from './messageSender';
import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { Mail, RefreshCw, ChevronRight, Sparkles, Archive, Trash2, Reply, Eye, Flag, Pin, Loader2, Settings, FilterX, AlertTriangle } from '../icons';
import { useNavigate } from '../../lib/router/index.js';
import useUrlParams from '../../hooks/useUrlParams';
import SearchField from '../ui/SearchField';
import toast from '../ui/Toast';
import TabPills from '../ui/TabPills';
import {
  getMessageDetail,
  syncMessageAccount,
  evaluateMessages,
  generateMessageDraft,
  executeMessageAction,
  fetchFullContent,
} from '../../services/apiMessages.js';
import { timeAgo, formatDateNumeric } from '../../lib/formatters';
import { pluralize } from '../../lib/textUtils';
import MessageDetail from './MessageDetail';
import { supportedMessageActions } from './messageActionCapabilities';
import AddToThreadButton from '../threads/AddToThreadButton';
import { outcome } from '../../hooks/useAccountSyncStatus';
import { signInToast } from '../../lib/signInToast.js';
import { messageReadState, partitionAccountsBySyncMode } from '../../lib/messageSyncModes';
import LoadFailedState from '../ui/LoadFailedState';
import InfiniteScrollFooter from '../ui/InfiniteScrollFooter';
import useInboxPages, { INBOX_PAGE_SIZE } from './useInboxPages';
import { useSingleFlight } from '../../hooks/useSingleFlight';
import { isGmailMessage } from '../../lib/aiPrivate';

const ACTION_CONFIG = {
  reply:   { icon: Reply,   color: 'text-port-accent',  bg: 'bg-port-accent/10',  hoverBg: 'hover:bg-port-accent/20',  label: 'Reply' },
  archive: { icon: Archive,  color: 'text-gray-400',     bg: 'bg-gray-500/10',     hoverBg: 'hover:bg-gray-500/20',     label: 'Archive' },
  delete:  { icon: Trash2,   color: 'text-port-error',   bg: 'bg-port-error/10',   hoverBg: 'hover:bg-port-error/20',   label: 'Delete' },
  review:  { icon: Eye,      color: 'text-port-warning', bg: 'bg-port-warning/10', hoverBg: 'hover:bg-port-warning/20', label: 'Review' }
};

const ACTION_ORDER = ['reply', 'review', 'archive', 'delete'];
const INBOX_EVENTS = ['messages:sync:completed', 'messages:changed'];

const PRIORITY_DOT = {
  high: 'bg-port-error',
  medium: 'bg-port-warning',
  low: 'bg-gray-500'
};

const TRIAGE_TABS = [
  { key: 'all',       label: 'All',       icon: Mail,    filter: () => true },
  { key: 'reply',     label: 'Reply',     icon: Reply,   filter: m => m.evaluation?.action === 'reply' },
  { key: 'review',    label: 'Review',    icon: Eye,     filter: m => m.evaluation?.action === 'review' },
  { key: 'archive',   label: 'Archive',   icon: Archive, filter: m => m.evaluation?.action === 'archive' },
  { key: 'delete',    label: 'Delete',    icon: Trash2,  filter: m => m.evaluation?.action === 'delete' },
  { key: 'untriaged', label: 'Untriaged', icon: Mail,    filter: m => !m.evaluation },
];

const READ_STATE_FROM_CLASS = { unread: 'text-white font-medium', unknown: 'text-gray-300', read: 'text-gray-400' };
const READ_STATE_SUBJECT_CLASS = { unread: 'text-gray-300', unknown: 'text-gray-400', read: 'text-gray-500' };

const EMPTY_ACTION_CLASS = 'inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-sm transition-colors disabled:opacity-50';

/** Toast text for the fetch-full response: updated of total, plus a truncation note. */
export const fetchFullToastMessage = ({ updated = 0, total = 0, truncated = false } = {}) => {
  if (!total) return 'Nothing to fetch';
  const base = `Fetched full content for ${updated} of ${pluralize(total, 'message')}`;
  return truncated ? `${base} — more remain, run again to continue` : base;
};

// Compare parsed dates so timestamps with offsets sort correctly.
export function latestSyncAttempt(accounts) {
  if (!Array.isArray(accounts)) return null;
  let newest = null;
  let newestMs = -Infinity;
  for (const account of accounts) {
    const stamp = account?.lastSyncAt;
    if (!stamp) continue;
    const ms = new Date(stamp).getTime();
    if (!Number.isFinite(ms) || ms <= newestMs) continue;
    newest = account;
    newestMs = ms;
  }
  return newest;
}

/**
 * Empty state for the inbox list. The action the user still has to take depends
 * on where they actually are, so this branches instead of always telling them to
 * "add an account and sync" — advice that was wrong for every user who already
 * had an account configured (#3281).
 *
 * `accounts === null` is the load-failed / not-loaded sentinel and is distinct
 * from `[]` ("loaded, and there are genuinely no accounts"). A null
 * `lastAttempt` means the view has no recorded sync attempt.
 */
function InboxEmptyState({ accounts, lastAttempt, hasFilters, syncing, onSync, onClearFilters, syncMode = 'unread' }) {
  const navigate = useNavigate();
  const lastSyncAt = lastAttempt?.lastSyncAt;
  const lastOutcome = lastAttempt?.lastSyncStatus
    ? outcome({ status: lastAttempt.lastSyncStatus, reason: lastAttempt.reason }, 'Sync', () => '')
    : null;
  // The label names the mode `onSync` will actually run — a Teams-only view has no unread sync.
  const syncLabel = syncMode === 'full' ? 'Full Sync' : 'Sync Unread';

  const body = (() => {
    if (!Array.isArray(accounts)) return {
      Icon: AlertTriangle,
      title: 'Could not load your mail accounts',
      hint: 'The inbox cannot tell what is configured until that request succeeds.',
      action: (
        <button
          onClick={() => navigate('/messages/config')}
          className={`port-btn port-btn-tint ${EMPTY_ACTION_CLASS}`}
        >
          <Settings size={14} />
          Open Config
        </button>
      )
    };

    if (accounts.length === 0) return {
      Icon: Mail,
      title: 'No messages yet',
      hint: 'Add an account and sync to get started',
      action: (
        <button
          onClick={() => navigate('/messages/config')}
          className={`port-btn port-btn-tint ${EMPTY_ACTION_CLASS}`}
        >
          <Settings size={14} />
          Add an account
        </button>
      )
    };

    if (lastOutcome && !lastOutcome.refresh) return {
      Icon: AlertTriangle,
      title: 'Last sync did not finish',
      hint: `${lastAttempt.name}: ${lastOutcome.text}`,
      action: (
        <button
          onClick={() => navigate('/messages/sync')}
          className={`port-btn port-btn-tint ${EMPTY_ACTION_CLASS}`}
        >
          <RefreshCw size={14} />
          Open Sync
        </button>
      )
    };

    if (!lastSyncAt) return {
      Icon: RefreshCw,
      title: 'Nothing synced yet',
      hint: 'Pull your latest mail to fill the inbox',
      action: (
        <button
          onClick={onSync}
          disabled={syncing}
          className={`port-btn port-btn-tint ${EMPTY_ACTION_CLASS}`}
        >
          <RefreshCw size={14} className={syncing ? 'animate-spin' : ''} />
          {syncing ? 'Syncing...' : syncLabel}
        </button>
      )
    };

    if (hasFilters) return {
      Icon: Mail,
      title: 'No messages match this view',
      hint: `Last synced ${timeAgo(lastSyncAt)}`,
      action: (
        <button
          onClick={onClearFilters}
          className={`${EMPTY_ACTION_CLASS} bg-port-border text-gray-300 hover:bg-port-border/80`}
        >
          <FilterX size={14} />
          Clear filters
        </button>
      )
    };

    return {
      Icon: Mail,
      title: 'Your inbox is empty',
      hint: `The last sync brought back nothing new — last synced ${timeAgo(lastSyncAt)}`,
      action: (
        <button
          onClick={onSync}
          disabled={syncing}
          className={`port-btn port-btn-tint ${EMPTY_ACTION_CLASS}`}
        >
          <RefreshCw size={14} className={syncing ? 'animate-spin' : ''} />
          {syncing ? 'Syncing...' : syncLabel}
        </button>
      )
    };
  })();

  const { Icon, title, hint, action } = body;
  return (
    <div className="text-center py-12 px-4 text-gray-500">
      <Icon size={48} className="mx-auto mb-4 opacity-50" />
      <p className="text-gray-300">{title}</p>
      <p className="text-sm mt-1">{hint}</p>
      <div className="mt-4 flex justify-center">{action}</div>
    </div>
  );
}

export default function InboxTab({ accounts }) {
  // Everything below iterates the list; the `null` load-failed sentinel is only
  // meaningful to the empty state, which reads `accounts` directly.
  const accountList = useMemo(() => accounts || [], [accounts]);
  // Search and account filters live in the URL (?q=, ?filterAccount=) so they survive reload and Back.
  // `account` is taken by the open message's detail link.
  const [searchParams, updateParams] = useUrlParams();
  const search = searchParams.get('q') || '';
  const selectedAccount = searchParams.get('filterAccount') || '';
  const [debouncedSearch, setDebouncedSearch] = useState(search);
  const [loadedMessage, setLoadedMessage] = useState(null);
  const [detailError, setDetailError] = useState(null);
  const [detailAttempt, setDetailAttempt] = useState(0);
  const [evaluating, setEvaluating] = useState(false);
  const [syncing, setSyncing] = useState(false);
  // Keep local outcomes until the account list reflects the attempt.
  const [attemptsById, setAttemptsById] = useState({});
  const [fetchingFull, setFetchingFull] = useState(false);
  const [actionInProgress, setActionInProgress] = useState(null);
  const debounceRef = useRef(null);
  const navigate = useNavigate();
  const rawTriage = searchParams.get('triage');
  const messageId = searchParams.get('message');
  const messageAccountId = searchParams.get('account');
  const VALID_TRIAGE_KEYS = TRIAGE_TABS.map(t => t.key);
  const activeTab = VALID_TRIAGE_KEYS.includes(rawTriage) ? rawTriage : 'all';
  const setActiveTab = (key) => updateParams({ triage: key === 'all' ? null : key }, { replace: true });

  const openMessage = (message) => updateParams({ message: message.id, account: message.accountId });

  const closeMessage = useCallback(
    () => updateParams({ message: null, account: null }, { replace: true }),
    [updateParams],
  );

  useEffect(() => {
    clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => setDebouncedSearch(search), 300);
    return () => clearTimeout(debounceRef.current);
  }, [search]);

  // Cache invalidations carry no message bodies. Read the filtered summary
  // pages after a write and reconcile missed events on reconnect/tab show.
  const {
    messages, total, counts, loading, error, refetch: fetchMessages, updatePage,
    hasMore, loadMore, loadingMore, moreError,
  } = useInboxPages({
    accountId: selectedAccount,
    search: debouncedSearch,
    triage: activeTab === 'all' ? '' : activeTab,
    events: INBOX_EVENTS,
    // Cache changes can affect any account. A local sync batch owns its final
    // refresh, so only external completions for the active scope trigger a read.
    matchesEvent: (payload, event) => event === 'messages:changed'
      || (!syncing && (!selectedAccount || payload?.accountId === selectedAccount)),
  });
  const loadFailed = Boolean(error);

  // List rows are summaries. The selection URL is the only trigger for a full
  // body read, including when the selected message is already on this page.
  const resolvedMessageAccount = messageAccountId || messages.find(message => (
    String(message.id) === messageId
  ))?.accountId;

  useEffect(() => {
    let active = true;
    setLoadedMessage(null);
    setDetailError(null);
    if (!messageId || !resolvedMessageAccount) return undefined;

    getMessageDetail(resolvedMessageAccount, messageId, { silent: true })
      .then(message => {
        if (!active) return;
        if (message) setLoadedMessage(message);
        else closeMessage();
      })
      .catch((err) => {
        if (!active) return;
        // Only a link that names no message is stale; a failed read keeps the
        // selection in the URL and offers Retry instead of silently closing it.
        if (err?.status === 404 || err?.status === 400) closeMessage();
        else setDetailError(err instanceof Error ? err : new Error('Request failed'));
      });
    return () => { active = false; };
  }, [messageId, resolvedMessageAccount, closeMessage, detailAttempt]);

  // A legacy URL may omit its account; wait for the list to resolve it before
  // deciding that selection is stale. Keep the selection intact if the list read
  // itself failed so the user can retry without losing their deep link.
  useEffect(() => {
    if (messageId && !resolvedMessageAccount && !loading && !loadFailed) closeMessage();
  }, [messageId, resolvedMessageAccount, loading, loadFailed, closeMessage]);

  const handleSync = async (mode) => {
    if (syncTargets.length === 0) return toast.error('No enabled accounts to sync');
    // Aggregate unread sync only runs on accounts that can measure read state; say
    // which were left out so a skipped account never looks like a synced one.
    const { supported: targets, excluded } = partitionAccountsBySyncMode(syncTargets, mode);
    if (targets.length === 0) return toast.error(`Unread sync isn't available for ${excluded.map(a => a.name).join(', ')} — use Full Sync`);
    if (excluded.length > 0) toast.warning(`Skipping ${excluded.map(a => a.name).join(', ')} — unread sync isn't available for ${excluded.length === 1 ? 'it' : 'them'}; use Full Sync`);
    setSyncing(true);
    let totalNew = 0;
    let totalPruned = 0;
    let anySynced = false;
    const attempts = {};
    for (const acct of targets) {
      toast(`Syncing ${acct.name} (${mode})...`, { icon: '📧' });
      const result = await syncMessageAccount(acct.id, mode, { silent: true }).catch(err => {
        toast.error(`${acct.name}: ${err?.message || 'Sync failed'}`);
        return null;
      });
      if (!result) continue;
      const terminal = outcome(result, 'Sync', () => '');
      attempts[acct.id] = {
        name: acct.name,
        lastSyncAt: new Date().toISOString(),
        lastSyncStatus: result.status,
        reason: result.reason,
      };
      if (terminal.type !== 'success') signInToast(terminal.type, `${acct.name}: ${terminal.text}`, result.livePath);
      if (!terminal.refresh) continue;
      anySynced = true;
      if (result.newMessages) totalNew += result.newMessages;
      if (result.pruned) totalPruned += result.pruned;
    }
    setSyncing(false);
    // Reconcile any completion skipped during this local batch, even if an
    // HTTP response was lost after another account's cache was saved.
    fetchMessages();
    setAttemptsById(prev => ({ ...prev, ...attempts }));
    if (!anySynced) return;
    const parts = [`${totalNew} new`];
    if (totalPruned > 0) parts.push(`${totalPruned} removed`);
    toast.success(`Sync complete — ${parts.join(', ')}`);
  };

  const handleEvaluate = async () => {
    setEvaluating(true);
    const data = selectedAccount ? { accountId: selectedAccount } : {};
    const result = await evaluateMessages(data, { silent: true }).catch((err) => {
      toast.error(err?.message || 'Evaluation failed');
      return null;
    });
    setEvaluating(false);
    if (!result) return;
    const count = Object.keys(result.evaluations || {}).length;
    const skipped = [result.googleAccountsExcluded && 'Gmail', ...(result.chatAccountTypesExcluded || []).map(type => ({ telegram: 'Telegram', slack: 'Slack', signal: 'Signal', whatsapp: 'WhatsApp', imessage: 'iMessage' })[type] || type)].filter(Boolean);
    if (skipped.length) toast.warning(`Evaluated ${pluralize(count, 'message')}; ${skipped.map(name => `${name} is not included in triage`).join('; ')}.`);
    else toast.success(`Evaluated ${pluralize(count, 'message')}`);
    // Merge evaluations into local state
    updatePage(page => ({ ...page, messages: page.messages.map(m => {
      if (m.source === 'gmail' || accountList.some(account => account.id === m.accountId && account.type === 'gmail')) return m;
      const ev = result.evaluations?.[m.id];
      return ev ? { ...m, evaluation: ev } : m;
    }) }));
    // Tab membership and counts span unloaded rows, which only the server knows.
    fetchMessages();
  };

  const handleQuickReply = useSingleFlight(async (msg) => {
    const account = accountList.find(a => a.id === msg.accountId) || accountList[0];
    if (!account) return toast.error('No account available');
    if (account.type === 'gmail') return toast.error('Google Workspace AI access needs a separate Google-approved connector.');
    toast('Generating AI reply...', { icon: '✨' });
    const draft = await generateMessageDraft({
      accountId: account.id,
      replyToMessageId: msg.id,
      threadId: msg.threadId,
      context: `Replying to: "${msg.subject}" from ${messageSender(msg)}`,
      instructions: ''
    }).catch(() => null);
    if (draft) {
      toast.success('Draft created — opening Drafts');
      navigate('/messages/drafts');
    }
  }, (msg) => msg.id);

  const handleAction = async (msg, action, e) => {
    e.stopPropagation();
    if (actionInProgress) return;
    const account = accountList.find(a => a.id === msg.accountId);
    if (!account) return toast.error('No account found for this message');
    if (!supportedMessageActions(msg, account).includes(action)) {
      return toast.error(`${action} not supported for ${msg.source || account.type}`);
    }
    setActionInProgress(msg.id);
    toast(`${action === 'archive' ? 'Archiving' : 'Deleting'}...`, { icon: '📧' });
    const result = await executeMessageAction(msg.accountId, msg.id, action, { silent: true }).catch(err => {
      signInToast('error', err?.message || `${action} failed`, err?.context?.livePath);
      return null;
    });
    setActionInProgress(null);
    if (result?.success) {
      toast.success(`Message ${action === 'archive' ? 'archived' : 'deleted'}`);
      updatePage(page => {
        const messages = page.messages.filter(m => m.id !== msg.id);
        if (messages.length === page.messages.length) return page;
        const triage = msg.evaluation ? msg.evaluation.action : 'untriaged';
        return {
          messages,
          total: page.total - 1,
          counts: page.counts && {
            ...page.counts,
            all: page.counts.all - 1,
            ...(triage in page.counts && { [triage]: page.counts[triage] - 1 }),
          },
        };
      });
    }
  };

  // The active triage tab and its filtered message list are derived from
  // messages + activeTab; memoize so the O(n) filter runs once per change
  // instead of twice on every render (empty-state check + the rendered list).
  const currentTab = useMemo(
    () => TRIAGE_TABS.find(t => t.key === activeTab) || TRIAGE_TABS[0],
    [activeTab]
  );
  const visibleMessages = useMemo(
    () => messages.filter(currentTab.filter),
    [messages, currentTab]
  );

  // Badges are the server's mailbox-wide counts; unknown counts show no badge.
  const triagePills = useMemo(
    () => TRIAGE_TABS.map((tab) => ({
      id: tab.key,
      label: tab.label,
      icon: tab.icon,
      count: counts?.[tab.key],
    })),
    [counts]
  );

  // Enabled accounts a sync action in the current view would run on, and which
  // sync actions that scope still offers (no unread action for a Teams-only view).
  const supportsBodyRefresh = accountList.some(a => a.id === selectedAccount && a.supportsBodyRefresh === true);
  const syncTargets = useMemo(() => accountList.filter(a => a.enabled && (!selectedAccount || a.id === selectedAccount)), [accountList, selectedAccount]);
  const unreadSyncExcluded = useMemo(() => partitionAccountsBySyncMode(syncTargets, 'unread').excluded, [syncTargets]);
  const offerUnreadSync = syncTargets.length === 0 || unreadSyncExcluded.length < syncTargets.length;
  const lastAttempt = useMemo(() => {
    const scoped = selectedAccount
      ? accountList.filter(a => a.id === selectedAccount)
      : accountList;
    return latestSyncAttempt(scoped.flatMap(account => [account, attemptsById[account.id]]));
  }, [accountList, selectedAccount, attemptsById]);
  // Search, account and triage tab all narrow what the list can show, so any of
  // them makes "nothing here" a filtering result rather than an empty mailbox.
  const hasFilters = Boolean(debouncedSearch || selectedAccount || activeTab !== 'all');
  const clearFilters = () => {
    updateParams({ q: null, filterAccount: null, triage: null }, { replace: true });
  };

  const selectedMessage = loadedMessage
    && String(loadedMessage.id) === messageId
    && (!messageAccountId || String(loadedMessage.accountId) === messageAccountId)
    ? loadedMessage
    : null;

  if (messageId && detailError) {
    return (
      <div className="space-y-3">
        <button
          type="button"
          onClick={closeMessage}
          className="inline-flex items-center gap-1.5 rounded border border-port-border bg-port-card px-3 py-1.5 text-xs text-gray-300 hover:border-port-accent"
        >
          Back to inbox
        </button>
        <LoadFailedState
          title="Could not load this message"
          hint={detailError.message}
          onRetry={() => setDetailAttempt((n) => n + 1)}
        />
      </div>
    );
  }

  if (messageId && selectedMessage) {
    return (
      <MessageDetail
        key={`${selectedMessage.accountId}:${selectedMessage.id}`}
        message={selectedMessage}
        accounts={accountList}
        onBack={() => { closeMessage(); fetchMessages(); }}
      />
    );
  }

  const toolbarBtn = 'flex items-center justify-center gap-1 px-2.5 sm:px-3 py-2 pointer-coarse:min-h-11 pointer-coarse:px-3.5 rounded-lg text-sm whitespace-nowrap transition-colors disabled:opacity-50 shrink-0';

  return (
    <div className="space-y-4 min-w-0">
      <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:gap-3">
        <div className="flex items-center gap-2 min-w-0 w-full sm:flex-1">
          <SearchField
            label="Search messages"
            value={search}
            onChange={(next) => updateParams({ q: next }, { replace: true })}
            placeholder="Search messages..."
            className="min-w-0 flex-1"
          />
          <select
            aria-label="Account"
            value={selectedAccount}
            onChange={(e) => updateParams({ filterAccount: e.target.value }, { replace: true })}
            className="max-w-[40%] sm:max-w-[12rem] min-w-0 px-2 sm:px-3 py-2 pointer-coarse:min-h-11 bg-port-bg border border-port-border rounded-lg text-sm text-white focus:outline-hidden focus:border-port-accent"
          >
            <option value="">All accounts</option>
            {accountList.map(a => (
              <option key={a.id} value={a.id}>{a.name}</option>
            ))}
          </select>
        </div>
        <div className="flex flex-wrap items-center gap-2">
        <button
          onClick={handleEvaluate}
          disabled={evaluating || syncing}
          className={`${toolbarBtn} bg-port-accent-2/10 text-port-accent-2 hover:bg-port-accent-2/20`}
          title="AI triage — evaluate messages for recommended actions"
        >
          <Sparkles size={14} className={evaluating ? 'animate-pulse' : ''} />
          {evaluating ? 'Evaluating...' : 'Triage'}
        </button>
        {offerUnreadSync && (
          <button
            onClick={() => handleSync('unread')}
            disabled={syncing}
            className={`port-btn port-btn-tint ${toolbarBtn}`}
            title={unreadSyncExcluded.length > 0
              ? `Sync unread messages — skips ${unreadSyncExcluded.map(a => a.name).join(', ')} (read state unavailable; use Full Sync)`
              : 'Sync unread messages from all enabled accounts'}
          >
            <RefreshCw size={14} className={syncing ? 'animate-spin' : ''} />
            {syncing ? 'Syncing...' : 'Sync Unread'}
          </button>
        )}
        <button
          onClick={() => handleSync('full')}
          disabled={syncing}
          className={`${toolbarBtn} bg-port-border text-gray-300 hover:bg-port-border/80`}
          title="Full sync — fetch all messages (slower)"
        >
          Full Sync
        </button>
        {supportsBodyRefresh && (
          <button
            onClick={async () => {
              setFetchingFull(true);
              const result = await fetchFullContent(selectedAccount).catch(() => null);
              setFetchingFull(false);
              if (!result) return;
              toast.success(fetchFullToastMessage(result));
              fetchMessages();
            }}
            disabled={fetchingFull}
            className={`${toolbarBtn} bg-port-warning/10 text-port-warning hover:bg-port-warning/20`}
            title="Fetch full body content for messages with preview-only text"
          >
            <RefreshCw size={14} className={fetchingFull ? 'animate-spin' : ''} />
            {fetchingFull ? 'Fetching...' : 'Fetch Full Content'}
          </button>
        )}
        {supportsBodyRefresh && (
          <button
            onClick={async () => {
              setFetchingFull(true);
              const result = await fetchFullContent(selectedAccount, { force: true }).catch(() => null);
              setFetchingFull(false);
              if (!result) return;
              toast.success(`Re-fetched content for ${result.updated || 0} of ${pluralize(result.total || 0, 'message')}`);
              fetchMessages();
            }}
            disabled={fetchingFull}
            className={`${toolbarBtn} bg-port-error/10 text-port-error hover:bg-port-error/20`}
            title="Re-fetch body content for ALL messages (use if content was imported incorrectly)"
          >
            <RefreshCw size={14} className={fetchingFull ? 'animate-spin' : ''} />
            {fetchingFull ? 'Fetching...' : 'Re-fetch All Content'}
          </button>
        )}
        </div>
      </div>

      {/* Triage filter tabs — the shared TabPills owns the roving tabindex and
          arrow-key contract; its strip keeps the phone horizontal scroll so
          "All" / "Untriaged" never clip. */}
      <TabPills
        tabs={triagePills}
        activeTab={activeTab}
        onChange={setActiveTab}
        size="sm"
        ariaLabel="Triage filters"
        variant="filter"
        className="-mx-1 px-1"
      />

      {loadFailed && !loading && !moreError && (
        <LoadFailedState
          title="Could not load messages."
          hint="Retry. An empty inbox is shown only after the list loads."
          onRetry={fetchMessages}
        />
      )}

      {visibleMessages.length === 0 && !hasMore && !loading && !loadFailed && (
        <InboxEmptyState
          accounts={accounts}
          lastAttempt={lastAttempt}
          hasFilters={hasFilters}
          syncing={syncing}
          syncMode={offerUnreadSync ? 'unread' : 'full'}
          onSync={() => handleSync(offerUnreadSync ? 'unread' : 'full')}
          onClearFilters={clearFilters}
        />
      )}

      <div className="space-y-1">
        {visibleMessages.map((msg) => {
          const ev = msg.evaluation;
          const account = accountList.find(a => a.id === msg.accountId);
          const actions = supportedMessageActions(msg, account);
          // 'unknown' (provider can't measure read state) renders neutrally, never as read or unread.
          const readState = messageReadState(msg);
          return (
            <div
              key={msg.id}
              data-ai-private={isGmailMessage(msg, account) || undefined}
              className={`flex flex-col gap-2 p-3 rounded-lg transition-colors hover:bg-port-card group min-w-0 sm:flex-row sm:items-center sm:gap-3 ${
                readState === 'read' ? 'opacity-70' : ''
              }`}
            >
              <div className="flex items-start gap-2 min-w-0 sm:items-center sm:gap-3 sm:flex-1">
              {/* Priority dot + flags */}
              <div className="flex flex-col items-center gap-1 w-4 shrink-0 pt-1 sm:pt-0">
                {ev && <span className={`w-2 h-2 rounded-full ${PRIORITY_DOT[ev.priority] || PRIORITY_DOT.medium}`} title={`${ev.priority} priority`} />}
                {msg.isPinned && <Pin size={10} className="text-gray-500" />}
                {msg.isFlagged && <Flag size={10} className="text-port-warning" />}
              </div>

              {/* Message content — clickable */}
              <button
                onClick={() => openMessage(msg)}
                className="flex-1 min-w-0 text-left"
              >
                <div className="flex items-center gap-2 min-w-0">
                  <span className={`text-sm truncate min-w-0 ${READ_STATE_FROM_CLASS[readState]}`}>
                    {messageSender(msg)}
                  </span>
                  <span className="text-xs text-gray-600 shrink-0">
                    {formatDateNumeric(msg.date)}
                  </span>
                </div>
                <div className={`text-sm truncate ${READ_STATE_SUBJECT_CLASS[readState]}`}>
                  {msg.subject || '(no subject)'}
                </div>
                <div className="text-xs text-gray-600 truncate">
                  {msg.bodyText?.substring(0, 100) ?? msg.preview ?? ''}
                </div>
              </button>
              </div>

              {/* Action buttons — wrap under the preview on a phone so the sender isn't clipped. */}
              <div className="flex items-center gap-1 shrink-0 pl-6 sm:pl-0">
                {ACTION_ORDER.map(actionKey => {
                  const cfg = ACTION_CONFIG[actionKey];
                  const Icon = cfg.icon;
                  const isRecommended = ev?.action === actionKey;
                  const isMessageAction = actionKey === 'archive' || actionKey === 'delete';
                  if (isMessageAction && !actions.includes(actionKey)) return null;

                  const onClick = actionKey === 'reply'
                    ? (e) => { e.stopPropagation(); handleQuickReply(msg); }
                    : actionKey === 'review'
                      ? (e) => { e.stopPropagation(); openMessage(msg); }
                      : (e) => handleAction(msg, actionKey, e);

                  const title = isRecommended && ev?.reason
                    ? `AI: ${cfg.label} — ${ev.reason}`
                    : cfg.label;

                  return (
                    <button
                      key={actionKey}
                      onClick={onClick}
                      disabled={actionInProgress === msg.id}
                      className={`flex items-center p-1.5 rounded text-xs transition-colors cursor-pointer disabled:opacity-50 ${
                        isRecommended
                          ? `${cfg.bg} ${cfg.color} ring-1 ring-current`
                          : 'text-gray-500 hover:text-gray-300 hover:bg-port-border/50'
                      }`}
                      title={title} aria-label={title}
                    >
                      {actionInProgress === msg.id && isMessageAction
                        ? <Loader2 size={14} className="animate-spin" />
                        : <Icon size={14} />
                      }
                    </button>
                  );
                })}
                {msg.accountId && msg.id && (
                  <AddToThreadButton
                    refItem={{
                      kind: 'message',
                      id: `${msg.accountId}:${msg.id}`,
                      label: msg.subject || '(no subject)'
                    }}
                    className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1.5 rounded text-xs text-gray-500 hover:text-gray-300 hover:bg-port-border/50 transition-colors disabled:opacity-50"
                  />
                )}
                <ChevronRight size={16} className="text-gray-600 ml-1" />
              </div>
            </div>
          );
        })}
      </div>

      {(hasMore || total > INBOX_PAGE_SIZE) && (
        <div>
          <p className="text-center text-xs text-port-text-muted">
            Showing {messages.length} of {total}
          </p>
          <InfiniteScrollFooter
            hasMore={hasMore}
            loading={loadingMore}
            error={moreError && 'Could not load more messages.'}
            onLoadMore={loadMore}
            autoLoad={false}
            endLabel="All messages loaded"
          />
        </div>
      )}
    </div>
  );
}
