import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from '../../../lib/router/index.js';
import BeeperThread from './BeeperThread';
import BeeperRail from './BeeperRail';
import BeeperConversationList from './BeeperConversationList';
import useBeeperScopes from './useBeeperScopes';
import useBeeperThread from './useBeeperThread';
import toast from '../../ui/Toast';
import useMounted from '../../../hooks/useMounted';
import {
  getBeeperConversations,
  getBeeperNetworks,
  markBeeperConversationSeen,
  setBeeperConversationArchived,
  setBeeperConversationLowPriority,
  syncBeeperNow,
} from '../../../services/apiBeeper.js';

/**
 * The Beeper chat surface (#35): rail, pinned grid, conversation rows, thread
 * and composer, ported from the #9 prototype onto the real mirror.
 *
 * Selection lives in the URL (`/messages/beeper/:conversationId`), as does the
 * scope and the unread-only filter, so a conversation is shareable, bookmarkable
 * and reachable from ⌘K and voice — and a cold load on a deep link opens the
 * thread directly rather than the index.
 *
 * Realtime is invalidation-driven (#33): a frame never carries rows, so the
 * surface refetches from the PortOS mirror. Every fetch is generation-guarded,
 * so a response that lands after the user has moved on is dropped rather than
 * rendered over the newer one.
 */

// One coalescing window for a burst of invalidation frames. A busy account can
// emit several per second; refetching per frame would hammer the mirror for a
// list that has not finished rendering the previous answer.
const INVALIDATION_DEBOUNCE_MS = 350;
// A CEILING on how long the debounce above may keep resetting itself, anchored
// to the FIRST frame of the current window rather than the last (finding PERF-10).
const INVALIDATION_MAX_WAIT_MS = 2000;

export default function BeeperChatSurface({
  conversationId = null, realtime = null, invalidationSeq = 0, invalidationFrames = null, breaker = null,
  sweep = null, tokenConfigured = false, accounts = [], onOpenSettings,
}) {
  const navigate = useNavigate();
  const mountedRef = useMounted();

  const scopes = useBeeperScopes({ mountedRef });
  const {
    scope, savedScopes, scopesReady, scopesError, refetchScopes, savedScope,
    unreadOnly, searchRaw, search, unified, filters, scopePending, scopeLabel,
    querySuffix, setParam, selectScope, scopeEditor, scopeName, setScopeName,
    scopeSaving, openNewScopeEditor, openEditScopeEditor, closeScopeEditor,
    saveScope, deleteScope,
  } = scopes;

  const [networks, setNetworks] = useState([]);
  const [conversations, setConversations] = useState([]);
  const [listCursor, setListCursor] = useState(null);
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState(null);
  const [syncing, setSyncing] = useState(false);

  const listGenRef = useRef(0);
  const loadingListRef = useRef(false);

  const loadNetworks = useCallback(async () => {
    const data = await getBeeperNetworks({ silent: true }).catch(() => null);
    if (!mountedRef.current) return;
    setNetworks(Array.isArray(data?.networks) ? data.networks : []);
  }, [mountedRef]);

  const loadList = useCallback(async () => {
    if (scopePending) return;
    const generation = ++listGenRef.current;
    setListLoading(true);
    setListError(null);
    const [data, error] = await getBeeperConversations(filters, { silent: true })
      .then((value) => [value, null])
      .catch((err) => [null, err]);
    if (!mountedRef.current || generation !== listGenRef.current) return;
    if (error || !Array.isArray(data?.conversations)) {
      setListError(error?.message || 'Invalid conversation list');
    } else {
      setConversations(data.conversations);
      setListCursor(data?.nextCursor || null);
    }
    setListLoading(false);
  }, [filters, mountedRef, scopePending]);

  // "Sync now" (#79): runs one sweep first, then refetches the mirror.
  const syncNow = useCallback(async () => {
    setSyncing(true);
    const result = await syncBeeperNow({ silent: true }).catch((err) => {
      toast.error(err?.message || 'Beeper sync failed');
      return null;
    });
    if (!mountedRef.current) return;
    setSyncing(false);
    if (result?.skipped) toast('A sync is already running');
    loadList();
    loadNetworks();
  }, [loadList, loadNetworks, mountedRef]);

  // LOCAL "seen in PortOS" watermark (#83): fire the mark-seen POST and clear
  // the row's own badge immediately (optimistic). NEVER touches Beeper.
  const markSeen = useCallback((id) => {
    if (!id) return;
    markBeeperConversationSeen(id, { silent: true }).catch(() => {});
    setConversations((prev) => (
      prev.some((row) => row.id === id && row.unreadCount > 0)
        ? prev.map((row) => (row.id === id ? { ...row, unreadCount: 0 } : row))
        : prev
    ));
  }, []);

  const selectConversation = useCallback((id) => {
    navigate(`/messages/beeper/${encodeURIComponent(id)}${querySuffix}`);
  }, [navigate, querySuffix]);

  const clearSelection = useCallback(() => {
    navigate(`/messages/beeper${querySuffix}`);
  }, [navigate, querySuffix]);

  const handleConversationCreated = useCallback((id) => {
    navigate(`/messages/beeper/${encodeURIComponent(id)}`);
  }, [navigate]);

  // The Tribe link (#98 parts A/C): jump to the Tribe page pre-selected on that person.
  const openTribePerson = useCallback((personId) => {
    if (!personId) return;
    navigate(`/tribe?person=${encodeURIComponent(personId)}`);
  }, [navigate]);

  const removeConversation = useCallback((id) => {
    setConversations((prev) => prev.filter((row) => row.id !== id));
  }, []);

  const thread = useBeeperThread({
    conversationId,
    mountedRef,
    markSeen,
    loadList,
    clearSelection,
    onConversationPurged: removeConversation,
  });

  useEffect(() => { loadNetworks(); }, [loadNetworks]);
  useEffect(() => { loadList(); }, [loadList]);

  // Invalidation-driven refetch (#33). The list and networks refetch on ANY
  // frame; the open thread refetches additively via `refreshThreadHead` only
  // when a frame names its `sourceChatId` or carries no chatID.
  const refetchRef = useRef({
    loadList,
    loadThread: thread.loadThread,
    loadNetworks,
    refreshThreadHead: thread.refreshThreadHead,
    conversationId,
    sourceChatId: thread.conversation?.sourceChatId ?? null,
  });
  refetchRef.current = {
    loadList,
    loadThread: thread.loadThread,
    loadNetworks,
    refreshThreadHead: thread.refreshThreadHead,
    conversationId,
    sourceChatId: thread.conversation?.sourceChatId ?? null,
  };

  // Anchors the MAX-WAIT ceiling to the first frame of the current window.
  const invalidationWindowStartRef = useRef(null);
  useEffect(() => {
    if (!invalidationSeq) return undefined;
    const now = Date.now();
    if (invalidationWindowStartRef.current === null) invalidationWindowStartRef.current = now;
    const elapsed = now - invalidationWindowStartRef.current;
    const wait = Math.max(0, Math.min(INVALIDATION_DEBOUNCE_MS, INVALIDATION_MAX_WAIT_MS - elapsed));
    const timer = setTimeout(() => {
      invalidationWindowStartRef.current = null;
      if (!mountedRef.current) return;
      const current = refetchRef.current;
      current.loadList();
      current.loadNetworks();
      const frames = invalidationFrames?.current || [];
      if (invalidationFrames) invalidationFrames.current = [];
      const inScope = frames.some((frame) => (
        !frame || frame.chatID === null || frame.chatID === undefined || frame.chatID === current.sourceChatId
      ));
      if (current.conversationId && inScope) current.refreshThreadHead(current.conversationId);
    }, wait);
    return () => clearTimeout(timer);
  }, [invalidationSeq, mountedRef, invalidationFrames]);

  // Synchronous in-flight latch (finding T5) prevents double-click pagination.
  const loadMoreConversations = useCallback(async () => {
    if (!listCursor || loadingListRef.current) return;
    loadingListRef.current = true;
    const generation = listGenRef.current;
    try {
      const page = await getBeeperConversations({ ...filters, cursor: listCursor }, { silent: true }).catch(() => null);
      if (!mountedRef.current || generation !== listGenRef.current) return;
      if (page) {
        setConversations((prev) => [...prev, ...(Array.isArray(page.conversations) ? page.conversations : [])]);
        setListCursor(page.nextCursor || null);
      }
    } finally {
      loadingListRef.current = false;
    }
  }, [filters, listCursor, mountedRef]);

  const totalUnread = useMemo(
    () => networks.reduce((sum, entry) => sum + (entry.unreadCount || 0), 0),
    [networks],
  );

  return (
    <div className="flex h-full min-h-0 flex-col sm:flex-row">
      <BeeperRail
        networks={networks}
        scope={scope}
        onScope={selectScope}
        savedScopes={savedScopes}
        scopesReady={scopesReady}
        onAddScope={openNewScopeEditor}
        totalUnread={totalUnread}
        onOpenSettings={onOpenSettings}
      />

      <BeeperConversationList
        conversationId={conversationId}
        realtime={realtime}
        sweep={sweep}
        tokenConfigured={tokenConfigured}
        accounts={accounts}
        networks={networks}
        conversations={conversations}
        listCursor={listCursor}
        listLoading={listLoading}
        listError={listError}
        syncing={syncing}
        scopeLabel={scopeLabel}
        savedScope={savedScope}
        unreadOnly={unreadOnly}
        searchRaw={searchRaw}
        search={search}
        unified={unified}
        scopesError={scopesError}
        onRefetchScopes={refetchScopes}
        scopeEditor={scopeEditor}
        scopeName={scopeName}
        onScopeNameChange={setScopeName}
        scopeSaving={scopeSaving}
        onEditScope={openEditScopeEditor}
        onCloseScopeEditor={closeScopeEditor}
        onSaveScope={saveScope}
        onDeleteScope={deleteScope}
        onSetParam={setParam}
        onSyncNow={syncNow}
        onRetryList={loadList}
        onSelectConversation={selectConversation}
        onConversationCreated={handleConversationCreated}
        onLoadMore={loadMoreConversations}
        onOpenSettings={onOpenSettings}
      />

      <div className={`min-h-0 flex-1 ${conversationId ? 'flex flex-col' : 'hidden md:flex md:flex-col'}`}>
        {thread.conversationMissing ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
            <p className="text-sm text-gray-300">Conversation not found</p>
            <p className="max-w-sm text-[11px] text-gray-500">
              This link points at a conversation that is not in the mirror — it may have been removed, or belong to an
              account that is no longer connected.
            </p>
            <button
              type="button"
              onClick={clearSelection}
              className="min-h-[36px] rounded-lg border border-port-border px-3 text-xs text-gray-200 transition-colors hover:border-port-accent"
            >
              Back to conversations
            </button>
          </div>
        ) : (
          <BeeperThread
            conversation={thread.conversation}
            messages={thread.messages}
            loading={thread.threadLoading}
            error={thread.threadError}
            hasMore={Boolean(thread.messageCursor)}
            loadingMore={thread.loadingMore}
            onLoadMore={thread.loadMoreMessages}
            draft={thread.draft}
            onDraftChange={thread.setDraft}
            outboxEntries={thread.outbox.entries}
            outboxLoadState={thread.outbox.loadState}
            outboxLoadError={thread.outbox.loadError}
            onRetryOutbox={thread.outbox.refresh}
            sending={thread.outbox.sending}
            confirmation={thread.outbox.confirmation}
            onSend={thread.outbox.submit}
            confirmAndSend={thread.outbox.confirmAndSend}
            cancelConfirmation={thread.outbox.cancelConfirmation}
            retryOutboxEntry={thread.outbox.retry}
            dismissOutboxEntry={thread.outbox.dismiss}
            reconcileOutboxEntry={thread.outbox.reconcile}
            breaker={breaker}
            people={thread.people}
            linkingId={thread.linkingId}
            onLinkParticipant={thread.linkParticipant}
            onCreateAndLinkParticipant={thread.createAndLinkParticipant}
            onUnlinkParticipant={thread.unlinkParticipant}
            onOpenTribePerson={openTribePerson}
            onBack={clearSelection}
            onRetry={conversationId ? () => thread.loadThread(conversationId) : null}
            writePending={thread.writePending}
            onArchive={(value) => thread.applyFlag(setBeeperConversationArchived, value, 'archive')}
            onLowPriority={(value) => thread.applyFlag(setBeeperConversationLowPriority, value, 'update')}
            onPurge={thread.purgeMirror}
            purging={thread.purging}
            onAttachmentUpdated={thread.applyAttachmentUpdate}
          />
        )}
      </div>
    </div>
  );
}
