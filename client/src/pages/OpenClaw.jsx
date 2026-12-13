/**
 * OpenClaw — operator chat surface (streaming, context, attachments).
 *
 * The selected session is deep-linked as `?session=<id>`. The runtime stays the
 * source of truth for which sessions exist: an unknown/stale id is normalized
 * (replace) to the runtime default, while user selections push history so
 * Browser Back returns to the previous session.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from '../lib/router/index.js';
import {
  Bot,
  RefreshCw,
  Send,
  Square,
  AlertCircle,
  MessageSquareText,
  PlugZap,
  Paperclip,
  Image as ImageIcon,
  X,
  ChevronDown,
  ChevronRight,
  SlidersHorizontal
} from '../components/icons';
import AppContextPicker from '../components/AppContextPicker';
import FilePickerButton from '../components/ui/FilePickerButton';
import SettingsTabsHeader from '../components/settings/SettingsTabsHeader';
import PageHeader from '../components/PageHeader';
import * as api from '../services/apiOpenClaw';
import { getApps } from '../services/apiApps.js';
import { formatCount, formatDateTime } from '../lib/formatters';
import { useOpenClawAttachments, OPENCLAW_ATTACHMENT_ACCEPT } from '../hooks/useOpenClawAttachments';
import { useOpenClawStream } from '../hooks/useOpenClawStream';
import { modKey } from '../lib/platform';
import { useInstanceFeatures } from '../hooks/useInstanceFeatures.js';
import useListResource from '../hooks/useListResource';
import ListLoadError from '../components/ui/ListLoadError';

const NO_APPS = Object.freeze([]);
const fetchActiveApps = () => getApps({ silent: true }).then(data => (data || []).filter(app => !app.archived));

function getRuntimeState(status, featureEnabled) {
  if (!featureEnabled || status?.featureEnabled === false) {
    return {
      label: 'Disabled',
      classes: 'bg-gray-500/15 text-gray-300 border-gray-500/30'
    };
  }

  if (!status?.configured) {
    return {
      label: 'Unconfigured',
      classes: 'bg-gray-500/15 text-gray-300 border-gray-500/30'
    };
  }

  if (status.reachable) {
    return {
      label: 'Connected',
      classes: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
    };
  }

  return {
    label: 'Unavailable',
    classes: 'bg-amber-500/15 text-amber-300 border-amber-500/30'
  };
}

function ensureDefaultSession(sessions, status) {
  const nextSessions = Array.isArray(sessions) ? [...sessions] : [];
  const defaultSessionId = status?.defaultSession;
  if (!defaultSessionId) return nextSessions;
  if (nextSessions.some(session => session.id === defaultSessionId)) return nextSessions;

  return [
    {
      id: defaultSessionId,
      title: status?.label ? `${status.label} (default)` : 'Default PortOS session',
      label: 'Default PortOS session',
      status: 'default',
      messageCount: null,
      lastMessageAt: null,
      synthetic: true
    },
    ...nextSessions
  ];
}

function getSessionSortTime(session) {
  const value = session?.lastMessageAt;
  const timestamp = value ? new Date(value).getTime() : 0;
  return Number.isFinite(timestamp) ? timestamp : 0;
}

function isSessionEmpty(session) {
  return !session?.synthetic && !session?.lastMessageAt && Number(session?.messageCount || 0) === 0;
}

function partitionSessions(sessions = [], selectedSessionId = '', defaultSessionId = '') {
  const sorted = [...sessions].sort((left, right) => {
    const leftPinned = left.id === selectedSessionId || left.id === defaultSessionId;
    const rightPinned = right.id === selectedSessionId || right.id === defaultSessionId;
    if (leftPinned !== rightPinned) return leftPinned ? -1 : 1;
    return getSessionSortTime(right) - getSessionSortTime(left);
  });

  const primary = [];
  const older = [];

  for (const session of sorted) {
    const pinned = session.id === selectedSessionId || session.id === defaultSessionId;
    const empty = isSessionEmpty(session);
    if (pinned || (!empty && primary.length < 6)) {
      primary.push(session);
    } else {
      older.push(session);
    }
  }

  return { primary, older };
}

export default function OpenClaw() {
  const { isFeatureEnabled } = useInstanceFeatures();
  const featureEnabled = isFeatureEnabled('openclaw');
  const [status, setStatus] = useState(null);
  const [sessions, setSessions] = useState([]);
  const { items: loadedApps, state: appsState, error: appsError, retry: retryApps } = useListResource(fetchActiveApps, { enabled: featureEnabled });
  const apps = featureEnabled ? loadedApps : NO_APPS;
  const [searchParams, setSearchParams] = useSearchParams();
  const urlSessionId = searchParams.get('session') || '';
  const urlSessionIdRef = useRef(urlSessionId);
  urlSessionIdRef.current = urlSessionId;
  const [selectedSessionId, setSelectedSessionId] = useState('');
  const [composer, setComposer] = useState('');
  const [context, setContext] = useState({
    appId: '',
    directoryPath: '',
    extraInstructions: ''
  });
  const [statusLoading, setStatusLoading] = useState(true);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [pageError, setPageError] = useState('');
  // The sessions endpoint answers an unreachable runtime with 200 + `error`.
  const [sessionsError, setSessionsError] = useState('');
  const [showOlderChats, setShowOlderChats] = useState(false);
  // Below `lg` the side panel (runtime status + sessions) would stack above the
  // conversation and push the composer off-screen, so it's collapsed by default
  // and toggled from the header. On `lg`+ it's always visible.
  const [showSidePanel, setShowSidePanel] = useState(false);
  const [showRuntimeDetails, setShowRuntimeDetails] = useState(false);
  const [showContextFields, setShowContextFields] = useState(false);
  // sending is hoisted to the component so both hooks share the same boolean without a
  // circular hook dependency: useOpenClawAttachments reads it; useOpenClawStream updates it.
  const [sending, setSending] = useState(false);
  // messagesError is hoisted so it can be written by both hooks and read in the JSX.
  const [messagesError, setMessagesError] = useState('');
  const selectedSessionIdRef = useRef(selectedSessionId);

  const {
    attachments,
    setAttachments,
    isDragActive,
    removeAttachment,
    handleAttachmentSelect,
    handlePaste,
    handleDragEnter,
    handleDragOver,
    handleDragLeave,
    handleDrop
  } = useOpenClawAttachments({
    sending,
    onError: setMessagesError
  });

  const handleSendComplete = useCallback(({ sessionId }) => {
    const now = new Date().toISOString();
    setSessions(prev => prev.map(s =>
      s.id === sessionId ? { ...s, lastMessageAt: now } : s
    ));
  }, []);

  const {
    messages,
    activityLabel,
    messagesLoading,
    messagesEndRef,
    loadMessages,
    handleSend,
    handleStop
  } = useOpenClawStream({
    selectedSessionId,
    attachments,
    setAttachments,
    composer,
    setComposer,
    context,
    apps,
    sending,
    setSending,
    onError: setMessagesError,
    onSendComplete: handleSendComplete,
    featureEnabled,
  });

  const runtimeState = useMemo(() => getRuntimeState(status, featureEnabled), [status, featureEnabled]);
  const visibleSessions = useMemo(
    () => partitionSessions(sessions, selectedSessionId, status?.defaultSession),
    [sessions, selectedSessionId, status?.defaultSession]
  );

  const loadRuntime = useCallback(async () => {
    setStatusLoading(true);
    setSessionsLoading(true);
    setPageError('');
    setSessionsError('');

    if (!featureEnabled) {
      setStatus({
        configured: false,
        enabled: false,
        featureEnabled: false,
        reachable: false,
        label: 'OpenClaw Runtime',
        defaultSession: null,
        message: 'OpenClaw is disabled for this PortOS instance.'
      });
      setSessions([]);
      setSelectedSessionId('');
      loadMessages('');
      setStatusLoading(false);
      setSessionsLoading(false);
      return;
    }

    try {
      const statusData = await api.getOpenClawStatus();
      setStatus(statusData);

      if (!statusData?.configured) {
        setSessions([]);
        setSelectedSessionId('');
        loadMessages('');
        return;
      }

      try {
        const sessionsData = await api.getOpenClawSessions();
        if (sessionsData?.reachable === false && sessionsData.error) setSessionsError(sessionsData.error);
        const nextSessions = ensureDefaultSession(sessionsData?.sessions || [], statusData);
        setSessions(nextSessions);

        const validIds = new Set(nextSessions.map(session => session.id).filter(Boolean));
        const preferredSessionId = [
          urlSessionIdRef.current,
          selectedSessionIdRef.current,
          statusData.defaultSession,
          nextSessions[0]?.id
        ].find(id => id && (validIds.size === 0 || validIds.has(id)));

        const resolvedSessionId = preferredSessionId || statusData.defaultSession || '';
        setSelectedSessionId(resolvedSessionId);
        // Normalize a stale/unknown ?session= to the resolved session without adding history.
        if (urlSessionIdRef.current && urlSessionIdRef.current !== resolvedSessionId) {
          setSearchParams(prev => {
            const next = new URLSearchParams(prev);
            if (resolvedSessionId) next.set('session', resolvedSessionId); else next.delete('session');
            return next;
          }, { replace: true });
        }
      } catch (sessErr) {
        setSessions([]);
        setSelectedSessionId('');
        setPageError(sessErr instanceof Error ? sessErr.message : String(sessErr) || 'Failed to load sessions');
      }
    } catch (err) {
      setStatus(null);
      setSessions([]);
      setSelectedSessionId('');
      loadMessages('');
      setPageError(err instanceof Error ? err.message : String(err) || 'Failed to load OpenClaw status');
    } finally {
      setStatusLoading(false);
      setSessionsLoading(false);
    }
  }, [featureEnabled, loadMessages, setSearchParams]);

  useEffect(() => {
    loadRuntime();
  }, [loadRuntime]);

  useEffect(() => {
    selectedSessionIdRef.current = selectedSessionId;
  }, [selectedSessionId]);

  useEffect(() => {
    if (!status?.configured || !selectedSessionId) {
      loadMessages('');
      return;
    }

    loadMessages(selectedSessionId);
  }, [loadMessages, selectedSessionId, status?.configured]);

  // Browser Back/Forward (or a pasted link) changes ?session=; follow it once the
  // runtime has told us which sessions are valid. An absent param means the default.
  useEffect(() => {
    if (!status?.configured || sessions.length === 0) return;
    const target = urlSessionId || status.defaultSession || '';
    if (!target || target === selectedSessionIdRef.current) return;
    if (sessions.some(session => session.id === target)) setSelectedSessionId(target);
  }, [urlSessionId, sessions, status]);

  const handleSelectSession = useCallback((sessionId) => {
    if (sending) return;
    if (sessionId !== urlSessionIdRef.current) {
      setSearchParams(prev => {
        const next = new URLSearchParams(prev);
        next.set('session', sessionId);
        return next;
      });
    }
    // Re-tapping the active session is still a dismissal of the mobile panel,
    // so the side panel closes even when the selection doesn't change.
    if (sessionId !== selectedSessionIdRef.current) setSelectedSessionId(sessionId);
    setShowSidePanel(false);
  }, [sending, setSearchParams]);

  const activeContextCount = Object.values(context).filter(value => String(value || '').trim()).length;

  const handleComposerKeyDown = (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault();
      handleSend();
    }
  };

  const selectedSession = sessions.find(session => session.id === selectedSessionId);

  return (
    <div className="flex h-full flex-col">
      <PageHeader
        icon={Bot}
        title="OpenClaw"
        subtitle="Operator chat surface with streaming, context, and attachments."
        actions={(
          <>
            <button
              type="button"
              onClick={() => setShowSidePanel(current => !current)}
              aria-expanded={showSidePanel}
              className="inline-flex items-center gap-2 rounded-lg border border-port-border bg-port-card px-3 py-2 text-sm text-gray-200 transition-colors hover:border-gray-500 hover:text-white lg:hidden"
            >
              <MessageSquareText size={16} />
              Sessions
              <span className="text-xs text-gray-500">{sessions.length}</span>
            </button>
            <span className={`inline-flex items-center rounded-full border px-3 py-1 text-sm font-medium ${runtimeState.classes}`}>
              {runtimeState.label}
            </span>
            <button
              type="button"
              onClick={loadRuntime}
              disabled={statusLoading || sessionsLoading}
              className="inline-flex items-center gap-2 rounded-lg border border-port-border bg-port-card px-3 py-2 text-sm text-gray-200 transition-colors hover:border-gray-500 hover:text-white disabled:cursor-not-allowed disabled:opacity-60"
            >
              <RefreshCw size={16} className={statusLoading || sessionsLoading ? 'animate-spin' : ''} />
              Refresh
            </button>
          </>
        )}
      />

      <SettingsTabsHeader activeTab="openclaw" />

      <div className="grid min-h-0 flex-1 gap-4 overflow-hidden p-4 lg:grid-cols-[320px_minmax(0,1fr)]">
        <aside className={`min-h-0 flex-col gap-4 ${showSidePanel ? 'flex' : 'hidden lg:flex'}`}>
          <section className="rounded-xl border border-port-border bg-port-card p-4">
            <button
              type="button"
              onClick={() => setShowRuntimeDetails(current => !current)}
              aria-expanded={showRuntimeDetails}
              className="flex w-full items-center gap-2 text-left text-gray-400 transition-colors hover:text-white"
            >
              <PlugZap size={16} className="text-port-accent" />
              <h2 className="text-sm font-semibold text-white">Runtime Status</h2>
              <span className="ml-auto text-xs">{status?.label || 'OpenClaw Runtime'}</span>
              {showRuntimeDetails ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            </button>

            {!showRuntimeDetails ? null : statusLoading ? (
              <div className="mt-3 flex items-center gap-2 text-sm text-gray-400">
                <RefreshCw size={14} className="animate-spin" />
                Loading runtime status…
              </div>
            ) : (
              <div className="mt-3 space-y-2 text-sm text-gray-300">
                <div className="flex justify-between gap-3">
                  <span className="text-gray-500">Label</span>
                  <span className="text-right text-white">{status?.label || 'OpenClaw Runtime'}</span>
                </div>
                <div className="flex justify-between gap-3">
                  <span className="text-gray-500">Configured</span>
                  <span>{status?.configured ? 'Yes' : 'No'}</span>
                </div>
                <div className="flex justify-between gap-3">
                  <span className="text-gray-500">Reachable</span>
                  <span>{status?.reachable ? 'Yes' : 'No'}</span>
                </div>
                <div className="flex justify-between gap-3">
                  <span className="text-gray-500">Default Session</span>
                  <span className="text-right">{status?.defaultSession || 'None'}</span>
                </div>
                {status?.message && (
                  <div className="rounded-lg border border-port-border bg-port-bg px-3 py-2 text-xs text-gray-400">
                    {status.message}
                  </div>
                )}
              </div>
            )}
          </section>

          <section className="flex min-h-0 flex-1 flex-col rounded-xl border border-port-border bg-port-card">
            <div className="flex items-center justify-between border-b border-port-border px-4 py-3">
              <div className="flex items-center gap-2">
                <MessageSquareText size={16} className="text-port-accent" />
                <h2 className="text-sm font-semibold text-white">Sessions</h2>
              </div>
              <span className="text-xs text-gray-500">{sessions.length}</span>
            </div>

            <div className="min-h-0 flex-1 overflow-auto">
              {sessionsLoading ? (
                <div className="flex items-center gap-2 p-4 text-sm text-gray-400">
                  <RefreshCw size={14} className="animate-spin" />
                  Loading sessions…
                </div>
              ) : !featureEnabled || status?.featureEnabled === false ? (
                <div className="p-4 text-sm text-gray-400">
                  Enable OpenClaw in Settings &gt; Features to discover sessions.
                </div>
              ) : !status?.configured ? (
                <div className="p-4 text-sm text-gray-400">
                  Add local OpenClaw config to enable session discovery.
                </div>
              ) : sessionsError ? (
                <div role="alert" className="flex flex-col items-start gap-3 p-4 text-sm text-red-200">
                  <span>{sessionsError}</span>
                  <button type="button" onClick={loadRuntime} className="px-3 py-1.5 rounded text-sm bg-port-accent hover:bg-port-accent/80 text-white transition-colors">
                    Retry
                  </button>
                </div>
              ) : sessions.length === 0 ? (
                <div className="p-4 text-sm text-gray-400">
                  No sessions available.
                </div>
              ) : (
                <>
                  {visibleSessions.primary.map((session) => {
                    const isActive = session.id === selectedSessionId;
                    return (
                      <button
                        key={session.id}
                        type="button"
                        disabled={sending}
                        onClick={() => handleSelectSession(session.id)}
                        className={`block w-full border-b border-port-border px-4 py-3 text-left transition-colors last:border-b-0 ${
                          isActive ? 'bg-port-accent/10 text-white' : 'text-gray-300 hover:bg-port-border/20 hover:text-white'
                        } ${sending ? 'cursor-not-allowed opacity-60' : ''}`}
                      >
                        <div className="truncate text-sm font-medium">{session.title || session.label || session.id}</div>
                        <div className="mt-1 flex items-center justify-between gap-3 text-xs text-gray-500">
                          <span className="truncate">{session.id}</span>
                          <span>{formatCount(session.messageCount, { fallback: '0' })} msgs</span>
                        </div>
                      </button>
                    );
                  })}

                  {visibleSessions.older.length > 0 && (
                    <div className="border-t border-port-border">
                      <button
                        type="button"
                        onClick={() => setShowOlderChats(current => !current)}
                        className="flex w-full items-center justify-between px-4 py-3 text-left text-sm text-gray-400 transition-colors hover:bg-port-border/20 hover:text-white"
                      >
                        <span>{showOlderChats ? 'Hide older chats' : `Show older chats (${visibleSessions.older.length})`}</span>
                        <span className="text-xs text-gray-500">{showOlderChats ? 'expanded' : 'collapsed'}</span>
                      </button>

                      {showOlderChats && visibleSessions.older.map((session) => {
                        const isActive = session.id === selectedSessionId;
                        return (
                          <button
                            key={session.id}
                            type="button"
                            disabled={sending}
                            onClick={() => handleSelectSession(session.id)}
                            className={`block w-full border-t border-port-border/60 px-4 py-3 text-left transition-colors ${
                              isActive ? 'bg-port-accent/10 text-white' : 'text-gray-400 hover:bg-port-border/20 hover:text-white'
                            } ${sending ? 'cursor-not-allowed opacity-60' : ''}`}
                          >
                            <div className="truncate text-sm font-medium">{session.title || session.label || session.id}</div>
                            <div className="mt-1 flex items-center justify-between gap-3 text-xs text-gray-500">
                              <span className="truncate">{session.id}</span>
                              <span>{formatCount(session.messageCount, { fallback: '0' })} msgs</span>
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </>
              )}
            </div>
          </section>
        </aside>

        <section className="flex min-h-0 flex-col rounded-xl border border-port-border bg-port-card">
          <div className="border-b border-port-border px-4 py-3">
            <div className="flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <h2 className="text-base font-semibold text-white">
                  {selectedSession?.title || selectedSession?.label || selectedSessionId || 'No session selected'}
                </h2>
                <p className="text-sm text-gray-500">
                  {selectedSessionId ? `Session ID: ${selectedSessionId}` : 'Choose a session to load recent messages.'}
                </p>
              </div>
              <div className="text-right text-xs text-gray-500">
                {selectedSession?.lastMessageAt && <div>Last activity {formatDateTime(selectedSession.lastMessageAt)}</div>}
                {activityLabel && <div className="mt-1 text-port-accent">{activityLabel}</div>}
              </div>
            </div>
          </div>

          {pageError && (
            <div role="alert" className="mx-4 mt-4 flex items-start gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-sm text-red-200">
              <AlertCircle size={16} className="mt-0.5 shrink-0" />
              <span>{pageError}</span>
            </div>
          )}

          {messagesError && (
            <div role="status" className="mx-4 mt-4 flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-sm text-amber-100">
              <AlertCircle size={16} className="mt-0.5 shrink-0" />
              <span>{messagesError}</span>
            </div>
          )}

          <div className="min-h-0 flex-1 overflow-auto p-4">
            {messagesLoading ? (
              <div className="flex h-full items-center justify-center gap-2 text-sm text-gray-400">
                <RefreshCw size={16} className="animate-spin" />
                Loading messages…
              </div>
            ) : !featureEnabled || status?.featureEnabled === false ? (
              <div className="flex h-full items-center justify-center rounded-xl border border-dashed border-port-border bg-port-bg/40 p-6 text-center text-sm text-gray-400">
                OpenClaw is disabled for this PortOS instance. Enable it in Settings &gt; Features to use operator chat.
              </div>
            ) : !status?.configured ? (
              <div className="flex h-full items-center justify-center rounded-xl border border-dashed border-port-border bg-port-bg/40 p-6 text-center text-sm text-gray-400">
                OpenClaw is not configured for this PortOS instance.
              </div>
            ) : !selectedSessionId ? (
              <div className="flex h-full items-center justify-center rounded-xl border border-dashed border-port-border bg-port-bg/40 p-6 text-center text-sm text-gray-400">
                Select a session to load recent messages.
              </div>
            ) : messages.length === 0 ? (
              <div className="flex h-full items-center justify-center rounded-xl border border-dashed border-port-border bg-port-bg/40 p-6 text-center text-sm text-gray-400">
                No recent messages found for this session.
              </div>
            ) : (
              <div className="space-y-3">
                {messages.map((message, index) => {
                  const role = message.role || 'assistant';
                  const isUser = role === 'user';
                  const key = message.id || `${message.createdAt || 'message'}-${index}`;
                  const messageAttachments = Array.isArray(message.attachments) ? message.attachments : [];

                  return (
                    <div
                      key={key}
                      className={`rounded-xl border px-4 py-3 ${
                        isUser
                          ? 'ml-auto max-w-3xl border-port-accent/30 bg-port-accent/10'
                          : 'max-w-3xl border-port-border bg-port-bg/60'
                      }`}
                    >
                      <div className="mb-2 flex items-center justify-between gap-3 text-xs uppercase tracking-wide">
                        <span className={isUser ? 'text-port-accent' : 'text-gray-400'}>{role}</span>
                        <span className="text-gray-500">{formatDateTime(message.createdAt)}</span>
                      </div>
                      <div className="whitespace-pre-wrap text-sm leading-6 text-gray-100">
                        {message.content || (message.status === 'streaming' ? '…' : '[Empty message]')}
                      </div>
                      {messageAttachments.length > 0 && (
                        <div className="mt-3 flex flex-wrap gap-2">
                          {messageAttachments.map((attachment) => (
                            <div key={attachment.id || attachment.name} className="rounded-lg border border-port-border bg-port-card px-3 py-2 text-xs text-gray-300">
                              {attachment.kind === 'image' ? <ImageIcon size={12} className="mr-1 inline" /> : <Paperclip size={12} className="mr-1 inline" />}
                              {attachment.name || attachment.filename}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
                <div ref={messagesEndRef} />
              </div>
            )}
          </div>

          <form onSubmit={handleSend} className="shrink-0 border-t border-port-border p-4">
            <button
              type="button"
              onClick={() => setShowContextFields(current => !current)}
              aria-expanded={showContextFields}
              className="mb-3 inline-flex items-center gap-2 text-xs text-gray-400 transition-colors hover:text-white"
            >
              <SlidersHorizontal size={14} />
              Context
              {activeContextCount > 0 && (
                <span className="rounded-full bg-port-accent/20 px-2 py-0.5 text-port-accent">{activeContextCount}</span>
              )}
              {showContextFields ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            </button>

            {featureEnabled && appsState === 'error' && (
              <ListLoadError what="apps for context" error={appsError} onRetry={retryApps} className="mb-3" />
            )}

            <div className={`mb-3 gap-3 md:grid-cols-2 xl:grid-cols-3 ${showContextFields ? 'grid' : 'hidden'}`}>
              <AppContextPicker
                apps={apps}
                value={context.appId}
                onChange={(appId) => setContext(current => ({ ...current, appId }))}
                label="App context"
                placeholder="PortOS (default)"
                showRepoPath
              />
              <label className="block text-xs text-gray-400">
                Directory context
                <input
                  value={context.directoryPath}
                  onChange={(event) => setContext(current => ({ ...current, directoryPath: event.target.value }))}
                  placeholder="client/src/pages"
                  className="mt-1 w-full rounded-lg border border-port-border bg-port-bg px-3 py-2 text-sm text-white focus:border-port-accent focus:outline-hidden"
                />
              </label>
              <label className="block text-xs text-gray-400">
                Extra context
                <input
                  value={context.extraInstructions}
                  onChange={(event) => setContext(current => ({ ...current, extraInstructions: event.target.value }))}
                  placeholder="What to pay attention to"
                  className="mt-1 w-full rounded-lg border border-port-border bg-port-bg px-3 py-2 text-sm text-white focus:border-port-accent focus:outline-hidden"
                />
              </label>
            </div>

            <div
              onDragEnter={handleDragEnter}
              onDragOver={handleDragOver}
              onDragLeave={handleDragLeave}
              onDrop={handleDrop}
              className={`rounded-xl border p-3 transition-colors ${
                isDragActive
                  ? 'border-port-accent bg-port-accent/10'
                  : 'border-port-border bg-port-bg/20'
              }`}
            >
              <label className="sr-only" htmlFor="openclaw-composer">
                Send message
              </label>
              <textarea
                id="openclaw-composer"
                value={composer}
                onChange={(event) => setComposer(event.target.value)}
                onPaste={handlePaste}
                onKeyDown={handleComposerKeyDown}
                rows={3}
                placeholder={!featureEnabled || status?.featureEnabled === false ? 'OpenClaw is disabled' : (status?.configured ? 'Send a message, paste an image, or drop files here…' : 'OpenClaw is not configured')}
                disabled={!status?.configured || !selectedSessionId || sending}
                className="w-full resize-none rounded-lg border border-port-border bg-port-bg px-3 py-3 text-sm text-white focus:border-port-accent focus:outline-hidden disabled:cursor-not-allowed disabled:opacity-60"
              />
            </div>

            {attachments.length > 0 && (
              <div className="mt-3 grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
                {attachments.map((attachment) => (
                  <div key={attachment.id} className="rounded-xl border border-port-border bg-port-bg/40 p-3">
                    <div className="mb-2 flex items-start justify-between gap-2">
                      <div className="min-w-0 text-xs text-gray-300">
                        <div className="truncate font-medium text-white">{attachment.name}</div>
                        <div className="truncate text-gray-500">{attachment.mediaType}</div>
                      </div>
                      <button
                        type="button"
                        onClick={() => { if (!sending) removeAttachment(attachment.id); }}
                        disabled={sending}
                        className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 text-gray-400 hover:text-white disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:text-gray-400"
                        aria-label={sending ? `${attachment.name} is locked while sending` : `Remove ${attachment.name}`}
                        title={sending ? 'Attachments are locked while sending' : `Remove ${attachment.name}`}
                      >
                        <X size={14} />
                      </button>
                    </div>

                    {attachment.kind === 'image' && attachment.previewUrl ? (
                      <img
                        src={attachment.previewUrl}
                        alt={attachment.name}
                        className="h-32 w-full rounded-lg border border-port-border object-cover"
                      />
                    ) : (
                      <div className="flex h-32 items-center justify-center rounded-lg border border-port-border bg-port-card text-xs text-gray-400">
                        <Paperclip size={16} className="mr-2" />
                        File attached
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}

            <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-2 text-xs text-gray-500">
                <span>
                  {!featureEnabled || status?.featureEnabled === false ? 'Enable OpenClaw in Settings > Features to send messages.' : (status?.configured && selectedSessionId ? `Stream via PortOS · ${modKey}+↵ to send` : 'Select a configured session to send.')}
                </span>
                <FilePickerButton
                  multiple
                  accept={OPENCLAW_ATTACHMENT_ACCEPT}
                  onChange={handleAttachmentSelect}
                  disabled={!status?.configured || !selectedSessionId || sending}
                  className="inline-flex items-center gap-2 rounded-lg border border-port-border bg-port-card px-3 py-2 text-xs text-gray-200 hover:border-gray-500 hover:text-white"
                >
                  <Paperclip size={14} />
                  Add file/image
                </FilePickerButton>
              </div>
              <div className="flex items-center gap-2">
                {sending && (
                  <button
                    type="button"
                    onClick={handleStop}
                    className="inline-flex items-center gap-2 rounded-lg border border-port-border bg-port-card px-4 py-2 text-sm font-medium text-gray-200 transition-colors hover:border-red-500/50 hover:text-red-300"
                  >
                    <Square size={14} />
                    Stop
                  </button>
                )}
                <button
                  type="submit"
                  disabled={(!composer.trim() && attachments.length === 0) || !status?.configured || !selectedSessionId || sending}
                  className="inline-flex items-center gap-2 rounded-lg bg-port-accent px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-port-accent/80 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {sending ? <RefreshCw size={16} className="animate-spin" /> : <Send size={16} />}
                  {sending ? (activityLabel || 'Working…') : 'Send'}
                </button>
              </div>
            </div>

          </form>
        </section>
      </div>
    </div>
  );
}
