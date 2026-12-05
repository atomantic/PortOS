import { useCallback, useEffect, useRef, useState } from 'react';
import toast from '../../ui/Toast';
import useBeeperOutbox from './useBeeperOutbox';
import { safeReadJsonStorage, safeWriteJsonStorage } from '../../../lib/safeStorage';
import {
  getBeeperConversation,
  getBeeperMessages,
  purgeBeeperConversation,
} from '../../../services/apiBeeper.js';
import {
  createTribePersonFromBeeper,
  getTribePeople,
  linkBeeperParticipant,
  unlinkBeeperParticipant,
} from '../../../services/apiTribe.js';
import { pluralize } from '../../../lib/textUtils';

const DRAFTS_STORAGE_KEY = 'portos-beeper-drafts';

const withId = (ids, id) => new Set(ids).add(id);
const withoutId = (ids, id) => {
  const next = new Set(ids);
  next.delete(id);
  return next;
};

export default function useBeeperThread({
  conversationId, mountedRef, markSeen, loadList, clearSelection, onConversationPurged,
}) {
  const [conversation, setConversation] = useState(null);
  const [conversationMissing, setConversationMissing] = useState(false);
  const [messages, setMessages] = useState([]);
  const [messageCursor, setMessageCursor] = useState(null);
  const [threadLoading, setThreadLoading] = useState(false);
  const [threadError, setThreadError] = useState(null);
  const [loadingMore, setLoadingMore] = useState(false);

  const [people, setPeople] = useState([]);
  const [linkingId, setLinkingId] = useState(null);
  // The conversation ids whose rail write / purge is in flight, so a pending
  // write on one conversation never disables or spins another one's controls,
  // and one settling never re-enables another that is still in flight.
  const [writePendingIds, setWritePendingIds] = useState(() => new Set());
  const [purgingIds, setPurgingIds] = useState(() => new Set());

  // A PortOS-side draft buffer, keyed by conversation, so a half-written
  // message survives switching threads AND leaving the page. It is deliberately
  // NOT Beeper's own chat draft: that is a two-call clear-then-set dance on
  // PATCH, and syncing one before a send path exists would put half-written
  // text on the user's phone.
  const [drafts, setDrafts] = useState(() => safeReadJsonStorage(DRAFTS_STORAGE_KEY, {}) || {});

  const threadGenRef = useRef(0);
  // The conversation `conversation`/`messages` belong to. The composer sends to
  // the URL's conversation, so a write that settles for any other id must stay
  // off the thread, and a switch must not leave the previous conversation's
  // header, roster and messages on screen while the new one loads or fails.
  const threadIdRef = useRef(null);

  const loadThread = useCallback(async (id) => {
    if (!id) {
      threadIdRef.current = null;
      setConversation(null);
      setMessages([]);
      setMessageCursor(null);
      setConversationMissing(false);
      setThreadError(null);
      return;
    }
    const generation = ++threadGenRef.current;
    if (threadIdRef.current !== id) {
      threadIdRef.current = id;
      setConversation(null);
      setMessages([]);
      setMessageCursor(null);
      setConversationMissing(false);
    }
    setThreadLoading(true);
    setThreadError(null);
    const [result, error] = await Promise.all([
      getBeeperConversation(id, { silent: true }),
      getBeeperMessages(id, {}, { silent: true }),
    ]).then((value) => [value, null]).catch((err) => [null, err]);
    if (!mountedRef.current || generation !== threadGenRef.current) return;
    if (error) {
      // A 404 is "this id is gone or was never here" — a stale bookmark, not a
      // fault. It renders as not-found rather than as an error banner.
      if (error?.status === 404) {
        setConversationMissing(true);
        setConversation(null);
        setMessages([]);
      } else {
        setThreadError(error?.message || 'Could not load this conversation');
      }
    } else {
      const [detail, page] = result;
      setConversationMissing(false);
      setConversation(detail);
      setMessages(Array.isArray(page?.messages) ? page.messages : []);
      setMessageCursor(page?.nextCursor || null);
      // Opening the thread is what "seen" means here (#83) — mark it every
      // time a thread successfully loads, not only on the first open, so
      // re-navigating back into an already-open conversation still clears a
      // badge a sweep put back.
      markSeen(id);
    }
    setThreadLoading(false);
  }, [mountedRef, markSeen]);

  // The ADDITIVE counterpart to `loadThread` above, for a frame-scoped
  // invalidation refetch (findings PERF-6/BEEP-5): fetch just the first page
  // and merge it into the HEAD of `messages` by id, rather than replacing the
  // thread wholesale. `loadThread` is still correct for a real navigation (a
  // brand new conversation has no history to preserve); this one exists so an
  // invalidation on the OPEN thread never discards what the reader already
  // paged in — `messageCursor` is deliberately left untouched, since it still
  // points at the oldest page already loaded.
  //
  // Guarded like `loadMoreMessages` below (generation CAPTURED, not bumped):
  // this is compatible with an in-flight load-more for the same conversation,
  // and only needs to detect a real conversation SWITCH landing mid-fetch —
  // which `loadThread` marks by incrementing `threadGenRef` itself.
  const refreshThreadHead = useCallback(async (id) => {
    if (!id) return;
    const generation = threadGenRef.current;
    const page = await getBeeperMessages(id, {}, { silent: true }).catch(() => null);
    if (!mountedRef.current || generation !== threadGenRef.current || !page) return;
    const incoming = Array.isArray(page.messages) ? page.messages : [];
    if (incoming.length === 0) return;
    const existingIds = new Set(messages.map((message) => message.id));
    const hasNewMessage = incoming.some((message) => !existingIds.has(message.id));
    setMessages((prev) => {
      const incomingIds = new Set(incoming.map((message) => message.id));
      const rest = prev.filter((message) => !incomingIds.has(message.id));
      return [...incoming, ...rest];
    });
    if (hasNewMessage) markSeen(id);
  }, [mountedRef, markSeen, messages]);

  useEffect(() => { loadThread(conversationId); }, [conversationId, loadThread]);
  useEffect(() => {
    let active = true;
    getTribePeople({ silent: true })
      .then((data) => { if (active && mountedRef.current) setPeople(Array.isArray(data) ? data : (data?.people || [])); })
      .catch(() => {});
    return () => { active = false; };
  }, [mountedRef]);

  const setDraft = useCallback((value) => {
    if (!conversationId) return;
    setDrafts((prev) => {
      const next = { ...prev, [conversationId]: value };
      if (!value) delete next[conversationId];
      safeWriteJsonStorage(DRAFTS_STORAGE_KEY, next);
      return next;
    });
  }, [conversationId]);

  // The composer's send lifecycle (#36, wired here on #53).
  const outbox = useBeeperOutbox(conversationId, {
    onSent: (sentConversationId, body) => setDrafts((prev) => {
      // A send can finish after navigation or another draft edit. Clear only
      // the text actually sent, in the conversation that owned the request.
      if (prev[sentConversationId]?.trim() !== body?.trim()) return prev;
      const next = { ...prev };
      delete next[sentConversationId];
      safeWriteJsonStorage(DRAFTS_STORAGE_KEY, next);
      return next;
    }),
  });

  const loadMoreMessages = useCallback(async () => {
    if (!conversationId || !messageCursor) return;
    const generation = threadGenRef.current;
    setLoadingMore(true);
    try {
      const page = await getBeeperMessages(conversationId, { cursor: messageCursor }, { silent: true }).catch(() => null);
      // A conversation switch mid-load bumps `threadGenRef` (via `loadThread`),
      // and this response belongs to the conversation the reader left — it
      // must not land, but `loadingMore` still has to come back down, or
      // "Load earlier messages" on the NEW conversation renders permanently
      // disabled (finding T3). The `finally` below is what guarantees that.
      if (!mountedRef.current || generation !== threadGenRef.current) return;
      if (page) {
        setMessages((prev) => [...prev, ...(Array.isArray(page.messages) ? page.messages : [])]);
        setMessageCursor(page.nextCursor || null);
      }
    } finally {
      if (mountedRef.current) setLoadingMore(false);
    }
  }, [conversationId, messageCursor, mountedRef]);

  // Both wired rail controls go through one path: the write reaches Beeper, and
  // the response — not an optimistic guess — updates local state. A write never
  // retries, so a failure is reported once and left failed.
  const applyFlag = useCallback(async (writer, value, label) => {
    const id = conversationId;
    if (!id) return;
    setWritePendingIds((pending) => withId(pending, id));
    const updated = await writer(id, value, { silent: true }).catch((err) => {
      toast.error(err?.message || `Could not ${label} this conversation`);
      return null;
    });
    if (!mountedRef.current) return;
    setWritePendingIds((pending) => withoutId(pending, id));
    if (!updated) return;
    if (threadIdRef.current === id) setConversation(updated);
    loadList();
  }, [conversationId, loadList, mountedRef]);

  // Purging one conversation's mirror. Local state is updated from the result
  // rather than refetched: the row is gone, the thread has nothing left to
  // show, and the surface navigates back to the list it came from.
  const purgeMirror = useCallback(async () => {
    const id = conversationId;
    if (!id) return;
    setPurgingIds((pending) => withId(pending, id));
    const result = await purgeBeeperConversation(id, { silent: true }).catch((err) => {
      toast.error(err?.message || 'Could not purge this conversation');
      return null;
    });
    if (!mountedRef.current) return;
    setPurgingIds((pending) => withoutId(pending, id));
    if (!result) return;
    onConversationPurged(id);
    setDraft('');
    toast.success(`Mirror purged — ${pluralize(result.messagesRemoved, 'message')}, ${pluralize(result.filesRemoved, 'attachment file')} removed`);
    if (threadIdRef.current === id) clearSelection();
  }, [clearSelection, conversationId, mountedRef, onConversationPurged, setDraft]);

  // One attachment changed under the thread (a "fetch anyway", a keep toggle).
  // Merge it into the message it belongs to instead of refetching the page —
  // the rest of the thread has not moved.
  const applyAttachmentUpdate = useCallback((messageId, updated) => {
    setMessages((prev) => prev.map((message) => (
      message.id === messageId
        ? {
          ...message,
          attachments: (message.attachments || []).map((attachment) => (
            attachment.idx === updated.idx ? { ...attachment, ...updated } : attachment
          )),
        }
        : message
    )));
  }, []);

  const linkParticipant = useCallback(async (participant, personId) => {
    setLinkingId(participant.sourceUserId);
    const result = await linkBeeperParticipant({
      conversationId, sourceUserId: participant.sourceUserId, personId,
    }, { silent: true }).catch((err) => {
      toast.error(err?.message || 'Could not link this participant');
      return null;
    });
    if (!mountedRef.current) return;
    setLinkingId(null);
    if (!result) return;
    if (result.displacedPersonId) toast.success('Handle moved from another Tribe person');
    if (threadIdRef.current === conversationId) loadThread(conversationId);
  }, [conversationId, loadThread, mountedRef]);

  // The confirm-and-rename form (#97 part A) hands back the edited fields
  // rather than this callback inventing them from the participant's raw
  // display name.
  const createAndLinkParticipant = useCallback(async (participant, { name, ring, relationship } = {}) => {
    setLinkingId(participant.sourceUserId);
    const result = await createTribePersonFromBeeper({
      conversationId,
      sourceUserId: participant.sourceUserId,
      name: name || participant.displayName || participant.handle || undefined,
      ring,
      relationship,
    }, { silent: true }).catch((err) => {
      toast.error(err?.message || 'Could not create a Tribe person');
      return null;
    });
    if (!mountedRef.current) return;
    setLinkingId(null);
    if (!result) return;
    toast.success('Linked to a new Tribe person');
    if (threadIdRef.current === conversationId) loadThread(conversationId);
    getTribePeople({ silent: true })
      .then((data) => { if (mountedRef.current) setPeople(Array.isArray(data) ? data : (data?.people || [])); })
      .catch(() => {});
  }, [conversationId, loadThread, mountedRef]);

  // Unlink (#97 part B): flip the row's affordances optimistically, then
  // settle from the server via `loadThread`.
  const unlinkParticipant = useCallback(async (participant) => {
    setLinkingId(participant.sourceUserId);
    setConversation((prev) => (prev ? {
      ...prev,
      participants: (prev.participants || []).map((row) => (
        row.sourceUserId === participant.sourceUserId
          ? { ...row, tribePersonId: null, tribePersonName: null }
          : row
      )),
    } : prev));
    await unlinkBeeperParticipant({
      conversationId, sourceUserId: participant.sourceUserId,
    }, { silent: true }).catch((err) => {
      toast.error(err?.message || 'Could not unlink this participant');
      return null;
    });
    if (!mountedRef.current) return;
    setLinkingId(null);
    if (threadIdRef.current === conversationId) loadThread(conversationId);
  }, [conversationId, loadThread, mountedRef]);

  return {
    conversation,
    conversationMissing,
    messages,
    messageCursor,
    threadLoading,
    threadError,
    loadingMore,
    loadThread,
    refreshThreadHead,
    loadMoreMessages,
    applyAttachmentUpdate,
    draft: drafts[conversationId] || '',
    setDraft,
    outbox,
    people,
    linkingId,
    linkParticipant,
    createAndLinkParticipant,
    unlinkParticipant,
    writePending: writePendingIds.has(conversationId),
    purging: purgingIds.has(conversationId),
    applyFlag,
    purgeMirror,
  };
}
