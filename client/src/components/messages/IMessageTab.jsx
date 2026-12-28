import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from '../../lib/router/index.js';
import {
  RefreshCw, Search, Trash2, Ban, ChevronLeft,
  Loader2, ExternalLink, ShieldOff, Settings, CalendarClock, Users,
} from '../icons';
import BrailleSpinner from '../BrailleSpinner';
import Drawer from '../Drawer';
import toast from '../ui/Toast';
import ListLoadError from '../ui/ListLoadError';
import {
  purgeImessageConversation,
  addImessageBlocklist,
  deleteImessageEvent,
  getImessageBlocklist,
  removeImessageBlocklist,
  getImessageStats,
  getImessageConversations,
  getImessageConversationEvents,
  syncImessage,
} from '../../services/apiMessages.js';
import { formatClockTime, formatCount, timeAgo, formatDateNumeric, localDateKey } from '../../lib/formatters';
import useDrawerTab from '../../hooks/useDrawerTab';
import { IMessageSettingsPanel } from './IMessageSettingsPanel';
import useLatestRequest from '../../hooks/useLatestRequest';
import { pluralize } from '../../lib/textUtils';
import { failureMessage } from './failureMessage';

// Comms → Messages → iMessage (#2413). Browse / manage PortOS-side activity
// ingested from macOS chat.db. Deletes and blocklists never write Apple's Messages database.

const BASE = '/messages/imessage';

function formatWhen(iso) {
  if (!iso) return '—';
  try {
    return timeAgo(new Date(iso));
  } catch {
    return '—';
  }
}

function ConfirmBar({ message, confirmLabel, onConfirm, onCancel, danger, busy = false }) {
  return (
    <div className="flex flex-wrap items-center gap-2 rounded border border-port-warning/40 bg-port-warning/10 px-3 py-2 text-sm text-gray-200">
      <span className="flex-1 min-w-[12rem]">{message}</span>
      <button
        type="button"
        onClick={onCancel}
        disabled={busy}
        className="rounded border border-port-border bg-port-bg px-3 py-1.5 text-xs hover:border-port-accent disabled:opacity-40"
      >
        Cancel
      </button>
      <button
        type="button"
        onClick={onConfirm}
        disabled={busy}
        className={`rounded px-3 py-1.5 text-xs font-medium disabled:opacity-40 ${
          danger
            ? 'bg-port-error/20 text-port-error hover:bg-port-error/30'
            : 'bg-port-accent/20 text-port-accent hover:bg-port-accent/30'
        }`}
      >
        {confirmLabel}
      </button>
    </div>
  );
}

// Events arrive newest-first. Older pages append; a re-read of the newest page prepends what is new.
const appendUnseen = (loaded, incoming = []) => {
  const seen = new Set(loaded.map((e) => e.id));
  return [...loaded, ...incoming.filter((e) => !seen.has(e.id))];
};
const mergeNewest = (loaded, newest = []) => {
  const seen = new Set(loaded.map((e) => e.id));
  const fresh = newest.filter((e) => !seen.has(e.id));
  return fresh.length ? [...fresh, ...loaded] : loaded;
};

function ConversationList({ conversations, totalCount, selectedKey, onSelect, query, onQueryChange, loading, error, onRetry }) {
  return (
    <div className="flex h-full min-h-0 flex-col border border-port-border bg-port-card rounded-lg overflow-hidden">
      <div className="border-b border-port-border p-2">
        <label htmlFor="imessage-search" className="sr-only">Search conversations</label>
        <div className="relative">
          <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-500" />
          <input
            id="imessage-search"
            type="search"
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            placeholder="Search title, handle, summary…"
            className="w-full rounded border border-port-border bg-port-bg py-2 pl-8 pr-3 text-sm text-white placeholder:text-gray-600 outline-hidden focus:border-port-accent"
          />
        </div>
      </div>
      <div className="flex-1 overflow-y-auto">
        {error ? (
          <ListLoadError what="conversations" error={error} onRetry={onRetry} retrying={loading} className="m-2" />
        ) : loading ? (
          <div className="py-10 text-center text-sm"><BrailleSpinner text="Loading…" /></div>
        ) : conversations.length === 0 ? (
          <div className="px-4 py-10 text-center text-sm text-gray-500">
            No conversations yet.
            <div className="mt-1 text-xs text-gray-600">
              Run a sync from the Settings panel above, then refresh.
            </div>
          </div>
        ) : (
          <ul className="divide-y divide-port-border">
            {conversations.map((c) => {
              const active = c.chatKey === selectedKey;
              return (
                <li key={c.chatKey || c.chatGuid || c.title}>
                  <button
                    type="button"
                    onClick={() => onSelect(c.chatKey)}
                    className={`w-full text-left px-3 py-2.5 transition-colors ${
                      active ? 'bg-port-accent/15' : 'hover:bg-port-bg/80'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate font-medium text-sm text-gray-100">
                            {c.displayName || c.title}
                          </span>
                          {c.identitySource === 'tribe' && (
                            <span className="shrink-0 rounded bg-port-accent/15 px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-port-accent">
                              Tribe
                            </span>
                          )}
                          {c.identitySource === 'contacts' && (
                            <span className="shrink-0 rounded bg-port-bg px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-gray-500 border border-port-border">
                              Contact
                            </span>
                          )}
                          {c.blocked && (
                            <span className="shrink-0 rounded bg-port-error/15 px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-port-error">
                              Blocked
                            </span>
                          )}
                        </div>
                        <div className="mt-0.5 truncate text-xs text-gray-500">
                          {[
                            c.organization && c.organization !== (c.displayName || c.title) ? c.organization : null,
                            c.handle && c.handle !== (c.displayName || c.title) ? c.handle : null,
                            c.lastSummary,
                          ].filter(Boolean).join(' · ')}
                        </div>
                      </div>
                      <div className="shrink-0 text-right">
                        <div className="text-[10px] text-gray-500">{formatWhen(c.lastAt)}</div>
                        <div className="text-[10px] text-gray-600">{c.eventCount}</div>
                      </div>
                    </div>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        {!error && !loading && totalCount != null && conversations.length < totalCount && (
          <div className="py-2 text-center text-xs text-gray-500">
            Showing {formatCount(conversations.length)} of {formatCount(totalCount)} conversations
          </div>
        )}
      </div>
    </div>
  );
}

function ConversationDetail({
  chatKey,
  conversation,
  events,
  identity,
  loading,
  eventsError,
  onRetryEvents,
  loadingOlder,
  hasOlder,
  onLoadOlder,
  busy,
  runPending,
  onBack,
  onPurged,
  onEventDeleted,
  onBlocked,
}) {
  const [confirm, setConfirm] = useState(null); // 'purge' | 'block-purge' | null

  const handle = conversation?.handle;
  const displayTitle = conversation?.displayName
    || identity?.displayName
    || conversation?.title
    || 'Conversation';
  const organization = conversation?.organization || identity?.organization;
  const personId = conversation?.personId || identity?.personId;
  const total = Number.isFinite(conversation?.eventCount) ? conversation.eventCount : null;

  const runPurge = () => runPending(chatKey, async () => {
    let failure = null;
    const result = await purgeImessageConversation(chatKey, { silent: true }).catch((err) => { failure = err; return null; });
    setConfirm(null);
    if (!result) {
      toast.error(failureMessage('Could not purge the conversation', failure));
      return;
    }
    toast.success(`Removed ${pluralize(result.deleted, 'event')} from PortOS`);
    onPurged?.(chatKey);
  });

  const runBlock = ({ purgeExisting }) => {
    if (!handle) {
      toast.error('No handle to block on this conversation');
      setConfirm(null);
      return;
    }
    return runPending(chatKey, async () => {
      let failure = null;
      const result = await addImessageBlocklist(handle, { purgeExisting, silent: true }).catch((err) => { failure = err; return null; });
      setConfirm(null);
      if (!result) {
        toast.error(failureMessage('Could not update the blocklist', failure));
        return;
      }
      const purged = result.purged || 0;
      toast.success(
        purged > 0
          ? `Blocked ${handle} — removed ${pluralize(purged, 'PortOS event')}`
          : `Blocked ${handle} — future syncs will skip it`,
      );
      onBlocked?.(chatKey, { purged });
    });
  };

  const deleteEvent = async (id) => {
    let failure = null;
    const result = await deleteImessageEvent(id, { silent: true }).catch((err) => { failure = err; return null; });
    if (!result) {
      toast.error(failureMessage('Could not delete the event', failure));
      return;
    }
    if (result.deleted > 0) {
      toast.success('Event removed from PortOS');
      onEventDeleted?.(id);
    } else {
      toast.error('Event not found');
    }
  };

  if (!chatKey) {
    return (
      <div className="flex h-full min-h-[16rem] items-center justify-center rounded-lg border border-dashed border-port-border text-sm text-gray-500">
        Select a conversation to inspect summaries and manage PortOS copies.
      </div>
    );
  }

  const lastDay = conversation?.lastAt
    ? localDateKey(new Date(conversation.lastAt))
    : null;

  return (
    <div className="flex h-full min-h-0 flex-col rounded-lg border border-port-border bg-port-card overflow-hidden">
      <div className="border-b border-port-border p-3 space-y-2">
        <div className="flex items-start gap-2">
          <button
            type="button"
            onClick={onBack}
            className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center md:hidden rounded border border-port-border p-1.5 hover:border-port-accent"
            aria-label="Back to conversations"
          >
            <ChevronLeft size={16} />
          </button>
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-base font-semibold text-white">
              {displayTitle}
            </h2>
            <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-gray-500">
              {organization && <span>{organization}</span>}
              {handle && <span className="font-mono">{handle}</span>}
              {conversation?.eventCount != null && (
                <span>{pluralize(conversation.eventCount, 'event')}</span>
              )}
              {(conversation?.identitySource || identity?.identitySource) && (
                <span className="rounded bg-port-bg border border-port-border px-1.5 py-0.5 text-[10px] uppercase">
                  {conversation?.identitySource || identity?.identitySource}
                </span>
              )}
              {conversation?.blocked && (
                <span className="rounded bg-port-error/15 px-1.5 py-0.5 text-[10px] uppercase text-port-error">
                  Blocked
                </span>
              )}
            </div>
          </div>
        </div>

        <p className="text-[11px] text-gray-600">
          Deletes remove PortOS activity only — Apple Messages is never modified.
        </p>

        {confirm === 'purge' && (
          <ConfirmBar
            message="Purge all PortOS events for this conversation? Messages.app is unchanged."
            confirmLabel={busy ? 'Purging…' : 'Purge from PortOS'}
            danger
            busy={busy}
            onCancel={() => setConfirm(null)}
            onConfirm={runPurge}
          />
        )}
        {confirm === 'block-purge' && (
          <ConfirmBar
            message={`Block ${handle || 'this handle'} and remove matching PortOS events?`}
            confirmLabel={busy ? 'Blocking and purging…' : 'Block and purge'}
            danger
            busy={busy}
            onCancel={() => setConfirm(null)}
            onConfirm={() => runBlock({ purgeExisting: true })}
          />
        )}

        {!confirm && (
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => setConfirm('purge')}
              disabled={busy}
              className="inline-flex items-center gap-1.5 rounded border border-port-border bg-port-bg px-2.5 py-1.5 text-xs text-gray-200 hover:border-port-error hover:text-port-error disabled:opacity-40"
            >
              <Trash2 size={12} />
              Purge from PortOS
            </button>
            {handle && !conversation?.blocked && (
              <>
                <button
                  type="button"
                  onClick={() => runBlock({ purgeExisting: false })}
                  disabled={busy}
                  className="inline-flex items-center gap-1.5 rounded border border-port-border bg-port-bg px-2.5 py-1.5 text-xs text-gray-200 hover:border-port-accent disabled:opacity-40"
                >
                  <Ban size={12} />
                  Block handle
                </button>
                <button
                  type="button"
                  onClick={() => setConfirm('block-purge')}
                  disabled={busy}
                  className="inline-flex items-center gap-1.5 rounded border border-port-border bg-port-bg px-2.5 py-1.5 text-xs text-gray-200 hover:border-port-error hover:text-port-error disabled:opacity-40"
                >
                  <Ban size={12} />
                  Block + purge
                </button>
              </>
            )}
            {lastDay && (
              <Link
                to={`/timeline/${lastDay}`}
                className="inline-flex items-center gap-1.5 rounded border border-port-border bg-port-bg px-2.5 py-1.5 text-xs text-gray-200 hover:border-port-accent"
              >
                <CalendarClock size={12} />
                Timeline day
                <ExternalLink size={10} className="opacity-60" />
              </Link>
            )}
            {personId ? (
              <Link
                to={`/tribe?person=${encodeURIComponent(personId)}`}
                className="inline-flex items-center gap-1.5 rounded border border-port-border bg-port-bg px-2.5 py-1.5 text-xs text-gray-200 hover:border-port-accent"
              >
                <Users size={12} />
                Open Tribe
              </Link>
            ) : (
              <Link
                to="/messages/contacts"
                className="inline-flex items-center gap-1.5 rounded border border-port-border bg-port-bg px-2.5 py-1.5 text-xs text-gray-200 hover:border-port-accent"
              >
                <Users size={12} />
                Resolve names
              </Link>
            )}
          </div>
        )}
      </div>

      <div className="flex-1 overflow-y-auto p-2 space-y-1.5">
        {loading ? (
          <div className="py-10 text-center text-gray-500 text-sm">Loading events…</div>
        ) : eventsError ? (
          <ListLoadError what="conversation events" error={eventsError} onRetry={onRetryEvents} retrying={loading} />
        ) : events.length === 0 ? (
          <div className="py-10 text-center text-sm text-gray-500">No events in PortOS for this chat.</div>
        ) : (
          <>
          {events.map((ev) => (
            <div
              key={ev.id}
              className="flex gap-2 rounded border border-port-border bg-port-bg/50 px-2.5 py-2"
            >
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2 text-[10px] text-gray-500">
                  <span className="font-mono">
                    {formatClockTime(new Date(ev.happenedAt))}
                  </span>
                  <span className="uppercase tracking-wide">
                    {ev.kind === 'message.sent' ? 'Sent' : ev.kind === 'message.received' ? 'Received' : ev.kind}
                  </span>
                </div>
                <div className="mt-0.5 text-sm text-gray-200 break-words">
                  {ev.summary || <span className="text-gray-600 italic">(no summary)</span>}
                </div>
              </div>
              <button
                type="button"
                onClick={() => deleteEvent(ev.id)}
                className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center shrink-0 self-start rounded p-1.5 text-gray-500 hover:bg-port-error/15 hover:text-port-error"
                aria-label="Delete event from PortOS"
                title="Delete from PortOS only"
              >
                <Trash2 size={14} />
              </button>
            </div>
          ))}
          {hasOlder && (
            <div className="flex flex-wrap items-center justify-center gap-2 py-2 text-xs text-gray-500">
              <span>
                Showing {formatCount(events.length)}
                {total != null && <> of {formatCount(Math.max(total, events.length + 1))}</>}
              </span>
              <button
                type="button"
                onClick={onLoadOlder}
                disabled={loadingOlder}
                className="rounded border border-port-border bg-port-bg px-3 py-1.5 text-gray-200 hover:border-port-accent disabled:opacity-40"
              >
                {loadingOlder ? 'Loading…' : 'Load older'}
              </button>
            </div>
          )}
          </>
        )}
      </div>
    </div>
  );
}

function BlocklistPanel({ onChanged }) {
  const [handles, setHandles] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    setLoading(true);
    getImessageBlocklist({ silent: true })
      .then((res) => {
        if (!active) return;
        setHandles(res?.handles || []);
        setLoadError(null);
      })
      .catch((err) => {
        if (active) setLoadError(err instanceof Error ? err : new Error('Request failed'));
      })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [attempt]);

  const unblock = async (handle) => {
    let failure = null;
    const res = await removeImessageBlocklist(handle, { silent: true }).catch((err) => { failure = err; return null; });
    if (!res) {
      toast.error(failureMessage(`Could not unblock ${handle}`, failure));
      return;
    }
    setHandles(res.handles || []);
    toast.success(`Unblocked ${handle}`);
    onChanged?.();
  };

  // A failed read must not look like "nobody is blocked".
  if (loadError) {
    return <ListLoadError what="blocked handles" error={loadError} onRetry={() => setAttempt((n) => n + 1)} retrying={loading} className="shrink-0" />;
  }
  if (loading || handles.length === 0) return null;

  return (
    <div className="shrink-0 rounded-lg border border-port-border bg-port-card p-3">
      <div className="mb-2 flex items-center gap-2 text-xs font-medium uppercase tracking-wide text-gray-500">
        <ShieldOff size={12} />
        Blocked handles
      </div>
      <ul className="flex flex-wrap gap-2">
        {handles.map((h) => (
          <li key={h} className="inline-flex items-center gap-1.5 rounded border border-port-border bg-port-bg px-2 py-1 text-xs text-gray-300">
            <span className="font-mono">{h}</span>
            <button
              type="button"
              onClick={() => unblock(h)}
              className="text-gray-500 hover:text-port-accent"
              aria-label={`Unblock ${h}`}
            >
              Unblock
            </button>
          </li>
        ))}
      </ul>
      <p className="mt-2 text-[11px] text-gray-600">
        Unblocking does not re-import past messages (the sync cursor only moves forward).
      </p>
    </div>
  );
}

export default function IMessageTab() {
  const { chatKey: chatKeyParam } = useParams();
  const navigate = useNavigate();
  // Route is /messages/imessage/:chatKey — the router already decodes.
  const selectedKey = chatKeyParam || null;
  const selectedKeyRef = useRef(selectedKey);
  selectedKeyRef.current = selectedKey;

  const [stats, setStats] = useState(null);
  const [conversations, setConversations] = useState([]);
  const [listLoading, setListLoading] = useState(true);
  // A failed read must not render as "No conversations yet" / "0 events".
  const [listError, setListError] = useState(null);
  const [statsError, setStatsError] = useState(null);
  const [query, setQuery] = useState('');
  const [debouncedQ, setDebouncedQ] = useState('');
  const [events, setEvents] = useState([]);
  const eventsRef = useRef(events);
  eventsRef.current = events;
  const [conversationIdentity, setConversationIdentity] = useState(null);
  const [eventsLoading, setEventsLoading] = useState(false);
  // A failed read must not render as "No events in PortOS for this chat."
  const [eventsError, setEventsError] = useState(null);
  const [eventsAttempt, setEventsAttempt] = useState(0);
  const [loadingOlder, setLoadingOlder] = useState(false);
  // Opaque keyset cursor from the server; non-null exactly when older events exist beyond the loaded pages.
  const [nextCursor, setNextCursor] = useState(null);
  const [syncing, setSyncing] = useState(false);
  const pendingKeysRef = useRef(new Set());
  const [pendingKeys, setPendingKeys] = useState(() => new Set());

  const runPending = useCallback(async (key, task) => {
    if (!key || pendingKeysRef.current.has(key)) return;
    pendingKeysRef.current.add(key);
    setPendingKeys(new Set(pendingKeysRef.current));
    try {
      await task();
    } finally {
      pendingKeysRef.current.delete(key);
      setPendingKeys(new Set(pendingKeysRef.current));
    }
  }, []);

  // Ingestion config lives in a right-side drawer over this page (not its own
  // Settings page), deep-linked as ?settings=1 so ⌘K / voice can open it. The
  // drawer has a single section, so the "tab" id list is just ['1'] — a
  // hand-edited ?settings=xyz degrades to closed, and the hook's `replace`
  // writes keep opening/closing it out of the browser history.
  const [settingsParam, setSettingsParam] = useDrawerTab('settings', null, ['1']);
  const settingsOpen = settingsParam === '1';
  const openSettings = () => setSettingsParam('1');
  const closeSettings = () => setSettingsParam(null);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedQ(query.trim()), 250);
    return () => clearTimeout(t);
  }, [query]);

  const beginListRequest = useLatestRequest();
  const loadList = useCallback(async () => {
    const isCurrent = beginListRequest();
    setListLoading(true);
    const settle = (promise) => promise.then((value) => [value, null], (err) => [null, err instanceof Error ? err : new Error('Request failed')]);
    const [[statsRes, statsErr], [convRes, convErr]] = await Promise.all([
      settle(getImessageStats({ silent: true })),
      settle(getImessageConversations({ q: debouncedQ || undefined, silent: true })),
    ]);
    if (!isCurrent()) return;
    if (!statsErr) setStats(statsRes);
    setStatsError(statsErr);
    // Rows from an earlier query would mislabel this one, so a failure clears them
    // and the error row stands in for the list.
    setConversations(convErr ? [] : (convRes?.conversations || []));
    setListError(convErr);
    setListLoading(false);
  }, [debouncedQ, beginListRequest]);

  useEffect(() => {
    loadList();
  }, [loadList]);

  useEffect(() => {
    if (!selectedKey) {
      setEvents([]);
      setEventsError(null);
      setNextCursor(null);
      setConversationIdentity(null);
      return undefined;
    }
    let active = true;
    setEventsLoading(true);
    setEventsError(null);
    setLoadingOlder(false);
    getImessageConversationEvents(selectedKey, { limit: 200, silent: true })
      .then((res) => {
        if (active) {
          setEvents(res?.events || []);
          setNextCursor(res?.nextCursor || null);
          setConversationIdentity(res?.identity || null);
        }
      })
      .catch((err) => {
        if (active) {
          setEvents([]);
          setNextCursor(null);
          setConversationIdentity(null);
          setEventsError(err instanceof Error ? err : new Error('Request failed'));
        }
      })
      .finally(() => {
        if (active) setEventsLoading(false);
      });
    return () => { active = false; };
  }, [selectedKey, eventsAttempt]);

  const loadOlder = async () => {
    const key = selectedKey;
    if (!key || !nextCursor || loadingOlder) return;
    setLoadingOlder(true);
    let failure = null;
    const res = await getImessageConversationEvents(key, { limit: 200, cursor: nextCursor, silent: true }).catch((err) => { failure = err; return null; });
    if (selectedKeyRef.current !== key) return;
    if (!res && failure?.code === 'INVALID_CURSOR') {
      // A cursor minted before a server upgrade no longer decodes: restart paging from the newest page, keeping what is loaded.
      const first = await getImessageConversationEvents(key, { limit: 200, silent: true }).catch((err) => { failure = err; return null; });
      if (selectedKeyRef.current !== key) return;
      setLoadingOlder(false);
      if (first) {
        applyNewestPage(first, { adoptCursor: true });
        return;
      }
    }
    setLoadingOlder(false);
    if (!res) {
      toast.error(failureMessage('Could not load older events', failure));
      return;
    }
    setEvents((prev) => appendUnseen(prev, res.events));
    setNextCursor(res.nextCursor || null);
  };

  // Fold a freshly read newest page into the loaded list. A sync can import more than a page of new events: if the
  // newest page does not touch what is loaded and more rows exist beyond it, merging would hide the gap between them,
  // so start over from that page and its cursor. Otherwise merge; `adoptCursor` also takes the page's cursor when the
  // held one is dead (a nothing-loaded chat always adopts the page and its cursor).
  const applyNewestPage = (res, { adoptCursor = false } = {}) => {
    const loaded = eventsRef.current;
    const loadedIds = new Set(loaded.map((e) => e.id));
    const overlaps = (res.events || []).some((e) => loadedIds.has(e.id));
    if (loaded.length === 0 || (!overlaps && res.nextCursor)) {
      setEvents(res.events || []);
      setNextCursor(res.nextCursor || null);
      return;
    }
    setEvents((prev) => mergeNewest(prev, res.events));
    if (adoptCursor) setNextCursor(res.nextCursor || null);
  };

  // After a sync the newest page may hold rows the loaded list lacks. Merge it in
  // without discarding pages already loaded, and keep the older-pages cursor.
  const refreshNewest = async (key) => {
    const res = await getImessageConversationEvents(key, { limit: 200, silent: true }).catch(() => null);
    if (!res || selectedKeyRef.current !== key) return;
    applyNewestPage(res);
  };

  const selectedConversation = useMemo(
    () => conversations.find((c) => c.chatKey === selectedKey) || null,
    [conversations, selectedKey],
  );

  const select = (key) => {
    navigate(key ? `${BASE}/${encodeURIComponent(key)}` : BASE);
  };

  const handleSync = async () => {
    setSyncing(true);
    const result = await syncImessage({ silent: true }).catch((err) => ({ ok: false, error: err.message, toasted: Boolean(err.toasted) }));
    setSyncing(false);
    if (result?.ok) {
      toast.success(
        `Synced: ${pluralize(result.recorded, 'event')}`
          + (result.blockedSkipped ? `, ${result.blockedSkipped} blocked` : '')
          + (result.hasMore ? ' — more history remains' : ''),
      );
      await Promise.all([loadList(), selectedKeyRef.current ? refreshNewest(selectedKeyRef.current) : null]);
    } else {
      if (!result?.toasted) toast.error(result?.fullDiskAccessRequired ? 'Full Disk Access required' : (result?.error || 'Sync failed'));
    }
  };

  const onPurged = (key) => {
    setConversations((prev) => prev.filter((c) => c.chatKey !== key));
    if (selectedKeyRef.current === key) {
      setEvents([]);
      navigate(BASE);
    }
    loadList();
  };

  const onEventDeleted = (id) => {
    setEvents((prev) => prev.filter((e) => e.id !== id));
    setConversations((prev) => prev.map((c) => (
      c.chatKey === selectedKey
        ? { ...c, eventCount: Math.max(0, (c.eventCount || 1) - 1) }
        : c
    )));
  };

  const onBlocked = (key, { purged }) => {
    if (purged > 0) {
      setConversations((prev) => prev.filter((c) => c.chatKey !== key));
      if (selectedKeyRef.current === key) {
        setEvents([]);
        navigate(BASE);
      }
    } else {
      setConversations((prev) => prev.map((c) => (
        c.chatKey === key ? { ...c, blocked: true } : c
      )));
    }
    loadList();
  };

  // The latest stats read is authoritative: after a failed refresh, older counts are not shown.
  const statsReady = Boolean(stats) && !statsError;
  const hasMore = statsReady && stats.sync?.state?.lastResult?.hasMore;
  const showDetailMobile = !!selectedKey;

  // Rendered in both branches so a ?settings=1 deep link opens the drawer
  // immediately instead of waiting on the conversation list.
  const settingsDrawer = (
    <Drawer open={settingsOpen} onClose={closeSettings} title="iMessage Settings" size="md">
      <IMessageSettingsPanel onSynced={loadList} />
    </Drawer>
  );

  if (listLoading && conversations.length === 0 && !stats) {
    return (
      <div className="flex h-full items-center justify-center">
        <BrailleSpinner text="Loading iMessage" />
        {settingsDrawer}
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 p-3 sm:p-4">
      <div className="flex flex-wrap items-start justify-between gap-2 shrink-0">
        <p className="text-sm text-gray-500 max-w-xl">
          Browse and manage PortOS copies of your local Messages activity. Full bodies stay in Apple&apos;s chat.db — deletes never write back.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <Link
            to="/messages/contacts"
            className="inline-flex items-center gap-1.5 rounded border border-port-border bg-port-card px-3 py-1.5 text-xs text-gray-300 hover:border-port-accent"
          >
            <Users size={12} />
            Contacts
          </Link>
          <button
            type="button"
            onClick={openSettings}
            className="inline-flex items-center gap-1.5 rounded border border-port-border bg-port-card px-3 py-1.5 text-xs text-gray-300 hover:border-port-accent"
          >
            <Settings size={12} />
            Settings
          </button>
          <button
            type="button"
            onClick={handleSync}
            disabled={syncing}
            className="inline-flex items-center gap-1.5 rounded border border-port-border bg-port-card px-3 py-1.5 text-xs text-gray-200 hover:border-port-accent disabled:opacity-40"
          >
            {syncing ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />}
            {hasMore ? 'Sync more history' : 'Sync now'}
          </button>
        </div>
      </div>

      {statsError && (
        <ListLoadError what="iMessage stats" error={statsError} onRetry={loadList} retrying={listLoading} className="shrink-0" />
      )}
      {statsReady && (
        <div className="flex flex-wrap gap-2 text-xs text-gray-400 shrink-0">
          <span className="rounded border border-port-border bg-port-card px-2 py-1">
            {formatCount(stats?.eventCount, { fallback: '0' })} events
          </span>
          <span className="rounded border border-port-border bg-port-card px-2 py-1">
            {formatCount(stats?.conversationCount, { fallback: '0' })} conversations
          </span>
          <span className="rounded border border-port-border bg-port-card px-2 py-1">
            {formatCount(stats?.blockedCount, { fallback: '0' })} blocked
          </span>
          {stats?.earliestAt && (
            <span className="rounded border border-port-border bg-port-card px-2 py-1">
              {formatDateNumeric(stats.earliestAt)} → {formatDateNumeric(stats.latestAt, '—')}
            </span>
          )}
          {hasMore && (
            <span className="rounded border border-port-warning/40 bg-port-warning/10 px-2 py-1 text-port-warning">
              More history remains — run Sync more
            </span>
          )}
        </div>
      )}

      {statsReady && stats.eventCount === 0 && (
        <div className="shrink-0 rounded border border-dashed border-port-border px-4 py-3 text-sm text-gray-500">
          Nothing ingested yet. Grant Full Disk Access if needed, then open{' '}
          <button type="button" onClick={openSettings} className="text-port-accent hover:underline">Settings</button>
          {' '}or hit <strong className="text-gray-400">Sync now</strong> above. Data also appears on the{' '}
          <Link to="/timeline" className="text-port-accent hover:underline">Timeline</Link>
          {' '}day view (navigate to the date range of your messages).
        </div>
      )}

      <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 md:grid-cols-[minmax(16rem,22rem)_minmax(0,1fr)]">
        <div className={`min-h-0 min-w-0 ${showDetailMobile ? 'hidden md:block' : 'block'} h-[min(50vh,28rem)] md:h-auto`}>
          <ConversationList
            conversations={conversations}
            totalCount={statsReady && !debouncedQ ? stats.conversationCount : null}
            selectedKey={selectedKey}
            onSelect={select}
            query={query}
            onQueryChange={setQuery}
            loading={listLoading}
            error={listError}
            onRetry={loadList}
          />
        </div>
        <div className={`min-h-0 min-w-0 ${showDetailMobile ? 'block' : 'hidden md:block'} h-[min(50vh,28rem)] md:h-auto`}>
          <ConversationDetail
            key={selectedKey || 'none'}
            chatKey={selectedKey}
            conversation={selectedConversation}
            events={events}
            eventsError={eventsError}
            onRetryEvents={() => setEventsAttempt((n) => n + 1)}
            loadingOlder={loadingOlder}
            hasOlder={Boolean(nextCursor)}
            onLoadOlder={loadOlder}
            identity={conversationIdentity}
            loading={eventsLoading}
            busy={Boolean(selectedKey && pendingKeys.has(selectedKey))}
            runPending={runPending}
            onBack={() => select(null)}
            onPurged={onPurged}
            onEventDeleted={onEventDeleted}
            onBlocked={onBlocked}
          />
        </div>
      </div>

      {(stats?.blockedCount > 0) && (
        <BlocklistPanel onChanged={loadList} />
      )}

      {settingsDrawer}
    </div>
  );
}
