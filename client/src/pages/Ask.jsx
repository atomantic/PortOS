import useListResource from '../hooks/useListResource';
import ListLoadError from '../components/ui/ListLoadError';
import { useEffect, useRef, useState, useCallback, memo } from 'react';
import { useParams, useNavigate, useSearchParams } from '../lib/router/index.js';
import { Send, Loader2, MessageCircle, Trash2, Pin, Brain, Calendar, Target, BookOpen, FileText, ExternalLink, ListTodo, CheckCircle2, AlertTriangle, ChevronDown } from '../components/icons';
import PageHeader from '../components/PageHeader';
import PageLayout from '../components/PageLayout';
import {
  promoteAskTurn,
  listAskConversations,
  getAskConversation,
  deleteAskConversation,
  promoteAskConversation,
  streamAskTurn,
  stopAskTurn,
} from '../services/apiAsk.js';
import { getGoals } from '../services/apiGoals.js';
import BrailleSpinner from '../components/BrailleSpinner';
import InlineStatus from '../components/ui/InlineStatus';
import toast from '../components/ui/Toast';
import ConfirmButtonPair from '../components/ui/ConfirmButtonPair';
import { useConfirmDelete } from '../hooks/useConfirmDelete';
import useMounted from '../hooks/useMounted';
import useStickToBottom from '../hooks/useStickToBottom';
import useDefaultModel, { defaultModelSelection, hydrateBrowserPickToolFree } from '../hooks/useDefaultModel';
import { pickedSelection } from '../lib/providers/providerModels';
import { DefaultModelRunsOn, describeDefaultModel } from '../components/models/DefaultModelWidget';
import { modKey } from '../lib/platform';
import AskReport from './AskReport.jsx';
import AskScope, { askScopePayload, validAskScope } from './AskScope.jsx';
import MarkdownOutput from '../components/cos/MarkdownOutput.jsx';
import { taskPath } from '../components/cos/crossLinks.js';
import { copyToClipboard } from '../lib/clipboard.js';
import { openExternalUrl } from '../lib/openExternalUrl.js';

import { ID_RE as CONV_ID_RE, formatAskId } from '../../../server/lib/askConversationIds.js';
import { uuidv4 } from '../lib/uuid.js';
import useSwapFocus from '../hooks/useSwapFocus.js';

const ASK_MODES = [
  { id: 'ask', label: 'Ask', help: 'Answer as yourself, grounded in your own notes and goals.' },
  { id: 'advise', label: 'Advise', help: 'Coach you using your goals and constraints — push back where they conflict.' },
  { id: 'draft', label: 'Draft', help: 'Produce text in your voice for the recipient/platform you specify.' },
];

const KIND_META = {
  memory: { icon: Brain, label: 'Memory', tone: 'text-purple-400' },
  'brain-note': { icon: FileText, label: 'Brain note', tone: 'text-blue-400' },
  autobiography: { icon: BookOpen, label: 'Autobiography', tone: 'text-amber-400' },
  goal: { icon: Target, label: 'Goal', tone: 'text-emerald-400' },
  calendar: { icon: Calendar, label: 'Calendar', tone: 'text-cyan-400' },
  research: { icon: FileText, label: 'Research report', tone: 'text-port-accent' },
};

function SourceChip({ source, index }) {
  const meta = KIND_META[source.kind] || { icon: FileText, label: source.kind, tone: 'text-port-text-muted' };
  const Icon = meta.icon;
  const navigate = useNavigate();
  if (source.erased) {
    return (
      <span className="inline-flex items-center min-h-[44px] gap-1.5 px-2 py-1 rounded-md bg-port-bg border border-port-border text-xs text-port-text-muted">
        <span>[{index + 1}]</span>
        <span>Source deleted</span>
      </span>
    );
  }
  const onClick = () => {
    const { kind, meta } = source;
    let { href } = source;
    // Older conversations stored the section URL alongside record metadata.
    if (href === '/brain/memory') {
      if (kind === 'memory' && meta?.id) href += `/memories/${encodeURIComponent(meta.id)}`;
      if (kind === 'brain-note' && ['idea', 'project'].includes(meta?.subkind) && meta.recordId) {
        href += `/${meta.subkind}s/${encodeURIComponent(meta.recordId)}`;
      }
    }
    const base = window.location.href;
    // A leading slash can also introduce a network-path reference.
    if (typeof href === 'string' && href.startsWith('/') && !href.startsWith('//')
        && URL.canParse(href, base) && new URL(href, base).origin === window.location.origin) {
      navigate(href);
    } else {
      openExternalUrl(href);
    }
  };
  return (
    <button
      type="button"
      onClick={onClick}
      title={source.snippet || source.title}
      className="inline-flex items-center min-h-[44px] min-w-[44px] gap-1.5 max-w-[260px] truncate px-2 py-1 rounded-md bg-port-bg border border-port-border hover:border-port-accent/60 transition-colors text-xs"
    >
      <span className="text-port-text-muted">[{index + 1}]</span>
      <Icon size={12} className={meta.tone} />
      <span className="truncate">{source.title}</span>
      {source.href && <ExternalLink size={10} className="text-port-text-muted shrink-0" />}
    </button>
  );
}

const fetchConversations = async () => (await listAskConversations({ silent: true })).conversations;

const fetchGoals = async () => {
  const data = await getGoals({ silent: true });
  const list = Array.isArray(data?.goals) ? data.goals : [];
  // Pre-sort so the dropdown is alphabetical without forcing PromoteBar
  // to sort on every render.
  return [...list].sort((a, b) => (a.title || '').localeCompare(b.title || ''));
};

function Sidebar({ conversations, activeId, onPick, onNew, isConfirmingDelete, onRequestDelete, onConfirmDelete, onCancelDelete, listState, listError, onRetry, streaming, mobileOpen = false }) {
  const [search, setSearch] = useState('');
  const query = search.trim().toLowerCase();
  const filtered = conversations.filter((conversation) => conversation.title.toLowerCase().includes(query));
  return (
    <aside
      id="ask-conversations-sidebar"
      aria-label="Conversations"
      className={`${mobileOpen || listState === 'error' ? 'block' : 'hidden'} md:block w-full shrink-0 max-h-[40vh] overflow-y-auto md:w-64 md:max-h-none border-b md:border-b-0 md:border-r border-port-border bg-port-card md:h-full`}
    >
      <div className="p-3 border-b border-port-border flex items-center gap-2">
        <button
          onClick={onNew}
          disabled={streaming}
          className="port-btn port-btn-tint flex-1 min-h-[44px] flex items-center justify-center gap-2 px-3 py-2 rounded-md text-sm font-medium disabled:opacity-50 disabled:cursor-not-allowed"
        >
          <MessageCircle size={14} /> New conversation
        </button>
      </div>
      <div className="px-3 pt-2">
        <input type="search" aria-label="Search conversations" placeholder="Search titles…" value={search}
          onChange={(event) => setSearch(event.target.value)}
          className="w-full min-h-[44px] rounded-md bg-port-bg border border-port-border px-2 text-sm" />
      </div>
      <div className="py-1">
        {listState === 'error' && <ListLoadError what="conversations" error={listError} onRetry={onRetry} className="m-2" />}
        {listState === 'loading' && <div className="p-3 text-xs"><BrailleSpinner text="Loading…" /></div>}
        {listState === 'ready' && conversations.length === 0 && (
          <div className="p-3 text-xs text-port-text-muted">No conversations yet. Ask yourself something.</div>
        )}
        {listState === 'ready' && conversations.length > 0 && filtered.length === 0 && (
          <div className="p-3 text-xs text-port-text-muted">No matching conversations.</div>
        )}
        {filtered.map((c) => {
          // Lock conversation switching while a stream is in flight on a
          // different conversation — switching mid-stream would race the
          // assistant turn into the wrong local state and URL.
          const lockedSwitch = streaming && c.id !== activeId;
          return (
            <div
              key={c.id}
              className={`group relative flex items-center justify-between gap-2 ${c.id === activeId ? 'bg-port-border/40' : ''}`}
            >
              <button
                type="button"
                disabled={lockedSwitch}
                aria-current={c.id === activeId ? 'page' : undefined}
                onClick={() => onPick(c.id)}
                title={lockedSwitch ? 'Wait for the current answer to finish' : c.title}
                className="flex-1 min-w-0 min-h-[44px] text-left pl-3 pr-14 py-2 hover:bg-port-border/30 disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:bg-transparent focus:outline-hidden focus-visible:ring-1 focus-visible:ring-port-accent"
              >
                <div className="text-sm truncate">{c.title}</div>
                <div className="text-xs text-port-text-muted flex items-center gap-1.5">
                  <span>{c.mode}</span>
                  <span>·</span>
                  <span>{c.turnCount} turns</span>
                  {c.promoted && <Pin size={10} className="text-port-warning" />}
                </div>
              </button>
              {isConfirmingDelete(c.id) ? (
                <div className="absolute inset-y-0 right-0 flex items-center pr-2 bg-port-card/95 rounded">
                  <ConfirmButtonPair
                    largeTouchTargets
                    prompt="Delete?"
                    ariaLabel={`Confirm delete conversation: ${c.title}`}
                    onConfirm={() => onConfirmDelete(c.id)}
                    onCancel={onCancelDelete}
                  />
                </div>
              ) : (
                <button
                  type="button"
                  disabled={streaming && c.id === activeId}
                  onClick={() => onRequestDelete(c.id)}
                  className="absolute right-2 top-1/2 -translate-y-1/2 min-h-[44px] min-w-[44px] inline-flex items-center justify-center opacity-40 sm:opacity-0 sm:group-hover:opacity-100 pointer-coarse:opacity-100 focus-visible:opacity-100 text-port-text-muted hover:text-port-error transition-opacity disabled:opacity-30 disabled:cursor-not-allowed disabled:hover:text-port-text-muted"
                  aria-label={`Delete conversation: ${c.title}`}
                  title="Delete conversation"
                >
                  <Trash2 size={14} />
                </button>
              )}
            </div>
          );
        })}
      </div>
    </aside>
  );
}

function PromoteBar({ conversationId, turn, goals, goalsState, goalsError, retryGoals, onPromoted }) {
  const [pending, setPending] = useState(null);
  const saved = Object.fromEntries((turn.promotions || []).map((promotion) => [promotion.target, promotion]));
  const [pickingGoal, setPickingGoal] = useState(false);

  const promote = useCallback(async (payload) => {
    setPending(payload.target);
    const data = await promoteAskTurn(conversationId, turn.id, payload, { silent: true }).catch((err) => {
      toast.error(err?.message || 'Promote failed');
      return null;
    });
    setPending(null);
    if (!data?.ok) return;
    setPickingGoal(false);
    onPromoted?.(data, turn.id);
    if (payload.target === 'brain') toast.success('Saved to Brain inbox');
    else if (payload.target === 'task') toast.success('Created Chief of Staff task');
    else if (payload.target === 'goal') toast.success('Attached to goal');
  }, [conversationId, turn.id, onPromoted]);

  const savedGoal = saved.goal && goals?.find((g) => g.id === saved.goal.targetId);

  return (
    <div className="mt-3 pt-3 border-t border-port-border flex flex-wrap items-center gap-1.5">
      <PromoteButton
        label="Save to Brain"
        savedLabel="Saved to Brain"
        icon={Brain}
        savedRef={saved.brain}
        pending={pending === 'brain'}
        disabled={!!pending}
        onClick={() => promote({ target: 'brain' })}
        href={saved.brain ? '/brain/inbox' : null}
      />
      <PromoteButton
        label="Create task"
        savedLabel="Task created"
        icon={ListTodo}
        savedRef={saved.task}
        pending={pending === 'task'}
        disabled={!!pending}
        onClick={() => promote({ target: 'task' })}
        href={saved.task?.targetId ? taskPath(saved.task.targetId) : null}
      />
      {saved.goal ? (
        <PromoteButton
          label="Attach to goal"
          savedLabel={savedGoal ? `Attached: ${savedGoal.title}` : 'Attached to goal'}
          icon={Target}
          savedRef={saved.goal}
          pending={false}
          href={`/goals/list/${encodeURIComponent(saved.goal.targetId)}`}
        />
      ) : (
        <GoalPicker
          goals={goals}
          goalsState={goalsState}
          goalsError={goalsError}
          retryGoals={retryGoals}
          pending={pending === 'goal'}
          disabled={!!pending}
          open={pickingGoal}
          onToggle={() => setPickingGoal((v) => !v)}
          onPick={(goalId) => promote({ target: 'goal', goalId })}
        />
      )}
    </div>
  );
}

function PromoteButton({ label, savedLabel, icon: Icon, savedRef, pending, disabled, onClick, href }) {
  const navigate = useNavigate();
  const isSaved = !!savedRef;
  const text = isSaved ? savedLabel : label;
  const cls = `inline-flex items-center min-h-[44px] min-w-[44px] gap-1.5 px-2 py-1 rounded-md text-xs font-medium transition-colors border ${
    isSaved
      ? 'bg-port-success/15 border-port-success/40 text-port-success hover:bg-port-success/20'
      : 'bg-port-bg border-port-border text-port-text hover:border-port-accent/60 disabled:opacity-50 disabled:cursor-not-allowed'
  }`;
  const handleClick = () => {
    if (isSaved && href) navigate(href);
    else if (!disabled && !isSaved) onClick();
  };
  return (
    <button type="button" onClick={handleClick} disabled={disabled && !isSaved} className={cls} title={text}>
      {pending ? <Loader2 size={12} className="animate-spin" /> : isSaved ? <CheckCircle2 size={12} /> : <Icon size={12} />}
      <span className="truncate max-w-[200px]">{text}</span>
    </button>
  );
}

function GoalPicker({ goals, goalsState, goalsError, retryGoals, pending, disabled, open, onToggle, onPick }) {
  const toggleRef = useSwapFocus(open);
  if (!open) {
    return (
      <button
        ref={toggleRef}
        type="button"
        onClick={onToggle}
        disabled={disabled}
        className="inline-flex items-center min-h-[44px] min-w-[44px] gap-1.5 px-2 py-1 rounded-md text-xs font-medium bg-port-bg border border-port-border text-port-text hover:border-port-accent/60 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
      >
        {pending ? <Loader2 size={12} className="animate-spin" /> : <Target size={12} />}
        <span>Attach to goal…</span>
      </button>
    );
  }
  if (goalsState === 'error') {
    return (
      <div className="inline-flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
        <ListLoadError what="goals" error={goalsError} onRetry={retryGoals} />
        <button
          ref={toggleRef}
          type="button"
          onClick={onToggle}
          className="min-h-[44px] min-w-[44px] text-xs text-port-text-muted hover:text-port-text"
          aria-label="Cancel goal picker"
        >
          Cancel
        </button>
      </div>
    );
  }
  if (goalsState === 'loading') {
    return (
      <div className="inline-flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
        <span className="text-xs text-port-text-muted"><BrailleSpinner text="Loading goals…" /></span>
        <button
          ref={toggleRef}
          type="button"
          onClick={onToggle}
          className="min-h-[44px] min-w-[44px] text-xs text-port-text-muted hover:text-port-text"
          aria-label="Cancel goal picker"
        >
          Cancel
        </button>
      </div>
    );
  }
  return (
    <div className="inline-flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
      <select
        aria-label="Attach to goal"
        defaultValue=""
        onChange={(e) => {
          const id = e.target.value;
          if (id) onPick(id);
        }}
        disabled={pending}
        className="min-h-[44px] min-w-[44px] max-w-full px-2 py-1 rounded-md text-xs bg-port-bg border border-port-border text-port-text focus:outline-hidden focus:border-port-accent/60"
      >
        <option value="" disabled>Pick a goal…</option>
        {(goals || []).map((g) => (
          <option key={g.id} value={g.id}>{g.title}</option>
        ))}
      </select>
      <button
        ref={toggleRef}
        type="button"
        onClick={onToggle}
        className="min-h-[44px] min-w-[44px] text-xs text-port-text-muted hover:text-port-text"
        aria-label="Cancel goal picker"
      >
        Cancel
      </button>
    </div>
  );
}

// Labelled chip stating how much earlier conversation the model was sent for this answer.
function HistoryChip({ context }) {
  const { turnsSent, turnsOmitted } = context || {};
  if (!Number.isFinite(turnsSent) || !Number.isFinite(turnsOmitted) || turnsSent + turnsOmitted === 0) return null;
  const omitted = turnsOmitted > 0;
  return (
    <span
      data-testid="ask-history-chip"
      className={`text-xs px-1.5 py-0.5 rounded ${omitted ? 'bg-port-warning/20 text-port-warning' : 'bg-port-border text-port-text-muted'}`}
    >
      {omitted
        ? `Sent the last ${turnsSent} earlier turns; ${turnsOmitted} older ${turnsOmitted === 1 ? 'turn was' : 'turns were'} not sent`
        : `Sent all ${turnsSent} earlier ${turnsSent === 1 ? 'turn' : 'turns'}`}
    </span>
  );
}

// Memoized so previously-rendered turns don't re-render on every streaming
// delta — only the actively-streaming Turn at the bottom flips on each chunk.
const Turn = memo(function Turn({ turn, sources, context, conversationId, goals, goalsState, goalsError, retryGoals, canPromote, onPromoted }) {
  const isUser = turn.role === 'user';
  const turnSources = turn.sources || sources || [];
  const turnContext = turn.context || context;
  // Local-only partial turns (set when a stream errors mid-flight) carry no
  // server-side id, so promotion would 404 — gate the bar on a real persisted
  // id rather than hide it for every assistant turn.
  const showPromote = !isUser && canPromote && turn.content && turn.id && !String(turn.id).startsWith('partial-') && !String(turn.id).startsWith('streaming') && !String(turn.id).startsWith('optimistic-');
  return (
    <div className={`flex ${isUser ? 'justify-end' : 'justify-start'}`}>
      <div className={`min-w-0 max-w-[85%] rounded-lg px-4 py-3 ${isUser ? 'bg-port-accent/15 border border-port-accent/30' : 'bg-port-card border border-port-border'}`}>
        {isUser ? (
          <div className="text-sm whitespace-pre-wrap break-words">{turn.content}</div>
        ) : turn.content ? (
          <MarkdownOutput content={turn.content} preserveLineBreaks allowImages={false} />
        ) : (
          <InlineStatus className="text-sm text-port-text-muted gap-1">thinking…</InlineStatus>
        )}
        {!isUser && turn.id !== 'streaming' && turn.content && (
          <button type="button" onClick={() => copyToClipboard(turn.content, 'Answer copied')}
            className="mt-2 min-h-[44px] rounded-md border border-port-border px-2 text-xs text-port-text hover:border-port-accent">
            Copy
          </button>
        )}
        {!isUser && turnContext && <div className="mt-2"><HistoryChip context={turnContext} /></div>}
        {!isUser && turnContext?.googleCalendarExcluded && (
          <InlineStatus icon={AlertTriangle} spin={false} className="mt-2 text-xs text-port-warning">
            Google Calendar was not searched. Google Workspace AI access requires a separate Google-approved connector; open Calendar to check those events.
          </InlineStatus>
        )}
        {!isUser && turnContext?.externalSourcesExcludedForTools && (
          <InlineStatus icon={AlertTriangle} spin={false} className="mt-2 text-xs text-port-warning">
            {turnContext.reportExcludedForTools && 'The attached report was not sent, so this answer does not use it. '}Calendar events and Activity Digests were not searched. {turnContext.reportExcludedForTools ? 'All of these' : 'They'} can contain text from other people, and this provider can use tools on this computer. Choose an API provider to include them.
          </InlineStatus>
        )}
        {!isUser && turnSources.length > 0 && (
          <div className="mt-3 pt-3 border-t border-port-border flex flex-wrap gap-1.5">
            {turnSources.map((s, i) => <SourceChip key={s.id} source={s} index={i} />)}
          </div>
        )}
        {showPromote && (
          <PromoteBar
            conversationId={conversationId}
            turn={turn}
            goals={goals}
            goalsState={goalsState}
            goalsError={goalsError}
            retryGoals={retryGoals}
            onPromoted={onPromoted}
          />
        )}
      </div>
    </div>
  );
});

export default function Ask() {
  const { conversationId } = useParams();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  // `/ask?report=<id>` starts a conversation about that report. A saved conversation keeps its own.
  const newReportId = conversationId ? null : searchParams.get('report');

  const {
    items: conversations, state: listState, error: listError, retry: refreshList, setItems: setConversations,
  } = useListResource(fetchConversations, { retainOnRetry: true });
  const [activeConv, setActiveConv] = useState(null);
  const [loadingConv, setLoadingConv] = useState(false);
  const [convLoadError, setConvLoadError] = useState(null);
  const [convLoadAttempt, setConvLoadAttempt] = useState(0);
  const {
    items: goals, state: goalsState, error: goalsError, retry: retryGoals,
  } = useListResource(fetchGoals);
  // streamingTurn === null means "not streaming". Storing the partial content
  // and sources in a single object is enough to drive both the UI and the
  // disabled-while-streaming guards.
  const [streamingTurn, setStreamingTurn] = useState(null);
  const [question, setQuestion] = useState('');
  const [unavailableSelection, setUnavailableSelection] = useState(null);
  const [mode, setMode] = useState('ask');
  const [scope, setScope] = useState({});
  const [stopping, setStopping] = useState(false);
  const [modelDialogOpen, setModelDialogOpen] = useState(false);
  const [reportLoad, setReportLoad] = useState({ reportId: null, status: 'loading' });
  const stopRef = useRef(null);
  const questionRef = useRef(null);
  const abortRef = useRef(null);
  // The stream follows its own navigation to the server-assigned ID.
  // Navigating anywhere else detaches it from the visible transcript.
  const streamingConvIdRef = useRef(undefined);
  const scrollRef = useRef(null);
  const streaming = streamingTurn !== null;
  const scopeValid = validAskScope(scope);
  const defaultModel = useDefaultModel();
  const { providerId, model, effort } = defaultModelSelection(defaultModel);
  const showProviderRefusal = unavailableSelection?.providerId === providerId && unavailableSelection.model === model;
  const handleReportStatusChange = useCallback((status, id) => {
    setReportLoad((prev) => (prev.reportId === id && prev.status === status ? prev : { reportId: id, status }));
  }, []);

  // Effects run after render, so a route switch can otherwise render the old
  // conversation once under the new URL before the fetch effect clears it.
  const visibleConv = activeConv?.id === 'pending'
    ? (!conversationId || conversationId === activeConv.id ? activeConv : null)
    : activeConv?.id === conversationId ? activeConv : null;
  const attachedReportId = visibleConv?.reportId ?? newReportId;
  const reportStatus = !attachedReportId
    ? 'none'
    : (reportLoad.reportId === attachedReportId ? reportLoad.status : 'loading');
  const capabilityChecking = Boolean(attachedReportId)
    && defaultModel.toolFreeOneShot === null
    && (defaultModel.status === 'loading' || Boolean(defaultModel.refreshing));
  const reportBlocked = Boolean(attachedReportId) && (reportStatus !== 'ready' || capabilityChecking);

  useEffect(() => {
    if (
      attachedReportId
      && defaultModel.status === 'ready'
      && !defaultModel.refreshing
      && defaultModel.source === 'browser'
      && defaultModel.toolFreeOneShot === null
    ) {
      hydrateBrowserPickToolFree();
    }
  }, [attachedReportId, defaultModel]);

  // Fired by PromoteBar after a successful promotion: the server already pins
  // the conversation, so reflect that locally without a refetch.
  const handlePromoted = useCallback((data, turnId) => {
    if (data?.conversation) {
      const savedTurn = data.conversation.turns?.find((turn) => turn.id === turnId);
      setActiveConv((prev) => prev?.id === data.conversation.id ? {
        ...prev,
        promoted: !!data.conversation.promoted,
        turns: prev.turns.map((turn) => {
          if (turn.id !== savedTurn?.id) return turn;
          const promotions = new Map((turn.promotions || []).map((entry) => [`${entry.target}:${entry.targetId}`, entry]));
          for (const entry of savedTurn.promotions || []) promotions.set(`${entry.target}:${entry.targetId}`, entry);
          return { ...turn, promotions: [...promotions.values()] };
        }),
      } : prev);
      setConversations((prev) => prev.map((c) => c.id === data.conversation.id
        ? { ...c, promoted: !!data.conversation.promoted }
        : c));
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    const isStreamNavigation = abortRef.current && streamingConvIdRef.current === conversationId;
    if (isStreamNavigation) {
      setConvLoadError(null);
      setLoadingConv(false);
      return undefined;
    }
    setActiveConv(null);
    setConvLoadError(null);
    setLoadingConv(!!conversationId);
    if (!conversationId) return undefined;
    getAskConversation(conversationId, { silent: true }).then((data) => {
      if (cancelled) return;
      if (data?.conversation) {
        setActiveConv(data.conversation);
        setConvLoadError(null);
        // Mode is per-turn (each turn carries the mode it was sent with);
        // initialise the UI to whatever the last turn used so a refresh
        // restores the user's most-recent mode rather than the
        // conversation's original creation mode.
        const turns = data.conversation.turns || [];
        const lastModeTurn = [...turns].reverse().find((t) => t.mode);
        setMode(lastModeTurn?.mode || data.conversation.mode || 'ask');
      } else {
        setActiveConv(null);
        setConvLoadError('Conversation not found.');
      }
    }).catch((err) => {
      if (!cancelled) {
        setActiveConv(null);
        setConvLoadError(err?.message || 'Failed to load conversation.');
      }
    }).finally(() => {
      if (!cancelled) setLoadingConv(false);
    });
    return () => { cancelled = true; };
  }, [conversationId, convLoadAttempt]);

  // Follow new turns and the answer being written, until the reader scrolls up.
  const followTranscript = useStickToBottom(scrollRef, {
    revision: `${activeConv?.turns?.length}:${streamingTurn?.content.length}`,
  });

  // Abort the in-flight stream only when the user navigates *away* from the
  // conversation it belongs to. Brand-new conversations transition through
  // `/ask` → `/ask/<id>` once the server's `open` event arrives — that
  // self-navigation must NOT cancel the stream, so we compare against the
  // ref the stream populates. Covers the `/ask/<id>` → `/ask` case too:
  // `conversationId` becomes undefined and `streamingConvIdRef` is still
  // set, so the inequality fires and we abort.
  useEffect(() => {
    const streamConvId = streamingConvIdRef.current;
    if (abortRef.current && streamConvId !== conversationId) {
      abortRef.current?.abort();
      abortRef.current = null;
      streamingConvIdRef.current = undefined;
      stopRef.current = null;
      setStreamingTurn(null);
      setStopping(false);
    }
  }, [conversationId]);

  // Checked from `handleSend`'s post-stream cleanup so it can skip state writes
  // if we get there after unmount.
  const mountedRef = useMounted();

  // Separately, kill any in-flight stream on real unmount so we don't leak
  // a fetch + state-update closure into a torn-down tree.
  useEffect(() => () => {
    abortRef.current?.abort();
    abortRef.current = null;
    streamingConvIdRef.current = undefined;
    stopRef.current = null;
  }, []);

  const startNew = useCallback(() => {
    if (streaming) return;
    navigate('/ask');
    setActiveConv(null);
    setConvLoadError(null);
    setQuestion('');
  }, [navigate, streaming]);

  // Inline delete confirm (no window.confirm, no two-click-arm) — the trash
  // button arms the row and an explicit Delete?/Cancel row fires it.
  const { isConfirming: isConfirmingDelete, requestDelete, cancelDelete, confirmDelete } = useConfirmDelete();
  const handleRequestDelete = useCallback((id) => {
    if (streaming && id === activeConv?.id) return;
    requestDelete(id);
  }, [activeConv?.id, requestDelete, streaming]);
  const handleDelete = useCallback((id) => confirmDelete(async () => {
    // Re-check the streaming guard at confirm time too: the row could have been
    // armed while idle and then a stream started on this same conversation
    // before the user clicked confirm — deleting the active stream mid-flight
    // would race the assistant turn into a deleted record.
    if (streaming && id === activeConv?.id) return;
    // Only mutate local state if the server confirms the delete — otherwise
    // a transient failure would hide a row that's still on disk and would
    // pop back on the next list refresh.
    const ok = await deleteAskConversation(id, { silent: true }).then(() => true, (err) => {
      toast.error(err?.message || 'Failed to delete conversation');
      return false;
    });
    if (!ok) return;
    setConversations((prev) => prev.filter((c) => c.id !== id));
    if (id === conversationId) navigate('/ask');
  }), [activeConv?.id, conversationId, confirmDelete, navigate, streaming]);

  const handlePromote = useCallback(async () => {
    if (!activeConv) return;
    const next = !activeConv.promoted;
    const data = await promoteAskConversation(activeConv.id, next).catch(() => null);
    if (data?.conversation) {
      setActiveConv((prev) => prev?.id === activeConv.id ? { ...prev, promoted: next } : prev);
      setConversations((prev) => prev.map((c) => c.id === activeConv.id ? { ...c, promoted: next } : c));
    }
  }, [activeConv]);

  const handleSend = useCallback(async (e) => {
    e?.preventDefault?.();
    const trimmed = question.trim();
    const routeConv = activeConv?.id === conversationId ? activeConv : null;
    if (!trimmed || abortRef.current || !scopeValid || convLoadError || reportBlocked || (conversationId && (!routeConv || loadingConv))) return;
    setQuestion('');
    setUnavailableSelection(null);
    followTranscript();
    setStreamingTurn({ content: '', sources: [], context: null });
    const controller = new AbortController();
    abortRef.current = controller;
    streamingConvIdRef.current = conversationId;
    const requestId = formatAskId(Date.now(), uuidv4());
    let stopRequested = false;
    stopRef.current = () => {
      stopRequested = true;
      setStopping(true);
      controller.abort();
    };

    // Optimistic user turn so the UI doesn't sit blank between submit and
    // the first SSE 'open' event (gather-sources + provider connect = 100s
    // of ms).
    const nowIso = new Date().toISOString();
    const optimisticUserTurn = { id: requestId, role: 'user', content: trimmed, createdAt: nowIso };
    setActiveConv((prev) => prev
      ? { ...prev, turns: [...(prev.turns || []), optimisticUserTurn] }
      : { id: 'pending', title: trimmed.slice(0, 80), mode, turns: [optimisticUserTurn], createdAt: nowIso, updatedAt: nowIso, ...(newReportId ? { reportId: newReportId } : {}) },
    );

    // Only forward conversationId when it's a real persisted id. The
    // optimistic 'pending' placeholder (set when sending in a fresh
    // conversation) would fail server-side regex validation as a 400; in that
    // case we omit the field so the server creates a new conversation.
    const persistedConvId = routeConv?.id && CONV_ID_RE.test(routeConv.id) ? routeConv.id : undefined;
    let collectedSources = [];
    let collectedContext = null;
    // Accumulate deltas into an array; concat-on-state would be O(n²) since
    // each render also pays the React diff for an ever-growing string. We
    // join() only when flushing to state, and we batch state flushes with
    // requestAnimationFrame so the render rate is bounded by the display
    // refresh, not by the SSE delta rate.
    const chunks = [];
    let pendingFrame = 0;
    const flushStreamingTurn = () => {
      pendingFrame = 0;
      setStreamingTurn({ content: chunks.join(''), sources: collectedSources, context: collectedContext });
    };
    let persistedTurn = null;
    // Tracks whether the SSE stream actually opened — until the first 'open'
    // event lands, the optimistic state isn't backed by a server record. A
    // network/4xx failure before then must roll back local state so a refresh
    // doesn't ghost a turn that was never persisted.
    let openedConversationId;
    let streamFailure = null;
    // Captures the message from any in-stream `event: error` frame so we can
    // preserve partial assistant text + flag the failure on the local turn
    // when the server bails after streaming some deltas (provider 5xx, etc.).
    let sseErrorMessage = null;
    // The server drops a question it refused for exceeding the model window (code below).
    let questionRefused = false;

    await streamAskTurn(
      {
        conversationId: persistedConvId,
        requestId,
        question: trimmed,
        mode,
        ...(newReportId ? { reportId: newReportId } : {}),
        ...askScopePayload(scope),
        ...pickedSelection({ providerId, model, effort }),
      },
      {
        signal: controller.signal,
        onEvent: ({ event, data }) => {
          // Drop events that arrive after the user navigated away / aborted —
          // otherwise we'd write into a stale conversation's local state.
          if (controller.signal.aborted) return;
          if (event === 'open') {
            openedConversationId = data.conversationId;
            setActiveConv((prev) => prev && {
              ...prev,
              id: data.conversationId,
              turns: prev.turns.map((turn) => turn.id === optimisticUserTurn.id && data.turn ? data.turn : turn),
            });
            // Pin the stream to its conversation id so the navigate() below
            // (which fires on first send) doesn't get treated as a
            // switch-away by the conversationId-change effect.
            streamingConvIdRef.current = data.conversationId;
            if (!persistedConvId) {
              navigate(`/ask/${data.conversationId}`, { replace: true });
            }
          } else if (event === 'sources') {
            collectedSources = data.sources || [];
            if (!pendingFrame) pendingFrame = requestAnimationFrame(flushStreamingTurn);
          } else if (event === 'context') {
            collectedContext = data;
            if (!pendingFrame) pendingFrame = requestAnimationFrame(flushStreamingTurn);
          } else if (event === 'delta') {
            if (data.text) chunks.push(data.text);
            if (!pendingFrame) pendingFrame = requestAnimationFrame(flushStreamingTurn);
          } else if (event === 'done') {
            persistedTurn = data.turn || null;
          } else if (event === 'error') {
            sseErrorMessage = data.error || 'Stream error';
            if (data.code === 'PIPELINE_CONTENT_OVER_WINDOW') questionRefused = true;
            toast.error(sseErrorMessage);
          }
        },
      },
    ).catch((err) => {
      if (!controller.signal.aborted && err.name !== 'AbortError') {
        streamFailure = err;
        if (err.code !== 'ASK_PROVIDER_UNAVAILABLE') toast.error(err.message || 'Ask failed');
      }
    });

    // Cancel any rAF queued after the last delta so a flush can't race with
    // the cleanup `setStreamingTurn(null)` below.
    if (pendingFrame) {
      cancelAnimationFrame(pendingFrame);
      pendingFrame = 0;
    }

    if (!mountedRef.current || abortRef.current !== controller) return;

    const serverConvId = openedConversationId ?? persistedConvId;
    let stoppedConversation;
    if (stopRequested) {
      // A follow-up already has its conversation ID before the server opens
      // the stream. Only a first question uses the reserved request ID here.
      const stopConversationId = serverConvId ?? requestId;
      const outcome = await stopAskTurn(stopConversationId, requestId, {
        silent: true, signal: AbortSignal.timeout(10_000),
      }).then((result) => ({ result }), (error) => ({ error }));
      if (!mountedRef.current || abortRef.current !== controller) return;
      if (outcome.result) stoppedConversation = outcome.result.conversation;
      else if (outcome.error && !outcome.error.toasted) {
        toast.error(`Could not reload the stopped answer: ${outcome.error.message}`);
      }
    }

    setStreamingTurn(null);
    setStopping(false);
    stopRef.current = null;
    abortRef.current = null;
    streamingConvIdRef.current = undefined;
    if (stoppedConversation !== undefined) {
      const savedQuestion = stoppedConversation?.turns?.some((turn) => turn.id === requestId);
      setActiveConv(serverConvId || savedQuestion ? stoppedConversation : null);
      if (!savedQuestion) setQuestion((draft) => draft || trimmed);
      if (savedQuestion && !serverConvId) navigate(`/ask/${stoppedConversation.id}`, { replace: true });
      refreshList();
      return;
    }

    // If the stream failed before the server even acknowledged it (network
    // error, 4xx, transport hiccup), roll back the optimistic state — the
    // user turn was never persisted, so leaving it in local state would
    // ghost it on refresh / cause a duplicate when the user retries.
    if (questionRefused) {
      setActiveConv((prev) => {
        if (!prev || prev.id === 'pending' || !persistedConvId) return null;
        return { ...prev, turns: (prev.turns || []).filter((t) => t.id !== optimisticUserTurn.id) };
      });
      if (!persistedConvId) navigate(newReportId ? `/ask?report=${encodeURIComponent(newReportId)}` : '/ask', { replace: true });
      setQuestion((draft) => draft || question);
      refreshList();
      return;
    }

    if ((streamFailure || stopRequested) && !openedConversationId) {
      setActiveConv((prev) => {
        if (!prev) return prev;
        // Brand-new 'pending' conversation: drop the whole conversation so
        // the empty state returns; the user can retry without artifacts.
        if (prev.id === 'pending') return null;
        // Existing conversation: pop just the optimistic user turn.
        const turns = (prev.turns || []).filter((t) => t.id !== optimisticUserTurn.id);
        return { ...prev, turns };
      });
      // Restore the question so the user can retry without re-typing.
      setQuestion((draft) => draft || question);
      if (streamFailure?.code === 'ASK_PROVIDER_UNAVAILABLE') setUnavailableSelection({ providerId, model });
      if (stopRequested) refreshList();
      return;
    }

    // Append the persisted assistant turn locally rather than refetching the
    // whole conversation — server returned the canonical record in 'done'.
    // Guard against double-append: the URL-change effect may have already
    // GET'd the conversation after the server persisted the turn, so the
    // turn id can already be present in `prev.turns`.
    if (persistedTurn && serverConvId) {
      setActiveConv((prev) => {
        if (!prev || (prev.id !== 'pending' && prev.id !== serverConvId)) return prev;
        const existingTurns = prev.turns || [];
        if (existingTurns.some((t) => t.id === persistedTurn.id)) {
          return prev.id === serverConvId ? prev : { ...prev, id: serverConvId };
        }
        return { ...prev, id: serverConvId, turns: [...existingTurns, persistedTurn], updatedAt: persistedTurn.createdAt };
      });
    } else if ((sseErrorMessage || stopRequested) && chunks.length && serverConvId) {
      // Provider/server bailed mid-stream after we already received content.
      // Preserve the partial answer as a local-only assistant turn (no
      // `persistedTurn` from the server) so the user can still read/copy
      // what arrived. Tag with `error` so a future render can style it.
      const partialContent = chunks.join('');
      const partialTurn = {
        id: `partial-${Date.now()}`,
        role: 'assistant',
        content: partialContent,
        sources: collectedSources,
        ...(collectedContext ? { context: collectedContext } : {}),
        error: sseErrorMessage,
        createdAt: new Date().toISOString(),
      };
      setActiveConv((prev) => {
        if (!prev || (prev.id !== 'pending' && prev.id !== serverConvId)) return prev;
        return { ...prev, id: serverConvId, turns: [...(prev.turns || []), partialTurn], updatedAt: partialTurn.createdAt };
      });
    }
    refreshList();
  }, [activeConv, convLoadError, conversationId, effort, followTranscript, loadingConv, mode, model, navigate, newReportId, providerId, question, refreshList, reportBlocked, scope, scopeValid]);

  const turns = visibleConv?.turns || [];
  const showEmptyState = !conversationId && !streaming;
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const showMobileSidebarToggle = conversations.length > 0 || listState === 'error';
  const activeMode = ASK_MODES.find((m) => m.id === mode) || ASK_MODES[0];

  return (
    <PageLayout
      header={(
        <PageHeader
          icon={MessageCircle}
          title="Ask Yourself"
          actions={(
            <div className="flex items-center gap-1">
              {ASK_MODES.map((m) => (
                <button
                  key={m.id}
                  onClick={() => setMode(m.id)}
                  title={m.help}
                  className={`min-h-[44px] min-w-[44px] px-2.5 py-1 rounded-md text-xs font-medium transition-colors ${
                    mode === m.id ? 'bg-port-accent/20 text-port-accent border border-port-accent/40' : 'text-port-text-muted hover:text-port-text border border-transparent'
                  }`}
                >
                  {m.label}
                </button>
              ))}
              {visibleConv && visibleConv.id !== 'pending' && (
                <button
                  onClick={handlePromote}
                  aria-label={visibleConv.promoted ? 'Unpin conversation' : 'Pin conversation'}
                  title={visibleConv.promoted ? 'Unpin (allow auto-expiry after 30d)' : 'Pin (exempt from auto-expiry)'}
                  className={`min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1.5 rounded-md transition-colors ${visibleConv.promoted ? 'text-port-warning' : 'text-port-text-muted hover:text-port-text'}`}
                >
                  <Pin size={14} />
                </button>
              )}
            </div>
          )}
        />
      )}
      bodyClassName="flex flex-col md:flex-row overflow-hidden"
    >
      {showMobileSidebarToggle && (
        <div className="md:hidden shrink-0 border-b border-port-border bg-port-card px-3 py-1.5 flex items-center justify-between gap-2">
          {listState === 'error' ? (
            <div className="min-h-[44px] flex-1 inline-flex items-center gap-1.5 px-2 py-1 text-xs font-medium text-port-text truncate">
              <MessageCircle size={14} className="text-port-accent shrink-0" aria-hidden="true" />
              <span className="truncate">Conversations (load failed)</span>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setMobileSidebarOpen((open) => !open)}
              aria-expanded={mobileSidebarOpen}
              aria-controls="ask-conversations-sidebar"
              className="min-h-[44px] flex-1 inline-flex items-center justify-between gap-2 px-2 py-1 rounded-md text-xs font-medium text-port-text hover:bg-port-border/40 transition-colors"
            >
              <span className="inline-flex items-center gap-1.5 truncate">
                <MessageCircle size={14} className="text-port-accent shrink-0" aria-hidden="true" />
                <span>Conversations ({conversations.length})</span>
              </span>
              <ChevronDown
                size={14}
                aria-hidden="true"
                className={`shrink-0 text-port-text-muted transition-transform ${mobileSidebarOpen ? 'rotate-180' : ''}`}
              />
            </button>
          )}
          {conversationId && (
            <button
              type="button"
              onClick={() => { startNew(); setMobileSidebarOpen(false); }}
              disabled={streaming}
              className="port-btn port-btn-tint min-h-[44px] shrink-0 px-2.5 py-1 rounded-md text-xs font-medium disabled:opacity-50 disabled:cursor-not-allowed"
            >
              New
            </button>
          )}
        </div>
      )}
      <Sidebar
        conversations={conversations}
        activeId={conversationId}
        onPick={(id) => { setMobileSidebarOpen(false); navigate(`/ask/${id}`); }}
        onNew={() => { setMobileSidebarOpen(false); startNew(); }}
        isConfirmingDelete={isConfirmingDelete}
        onRequestDelete={handleRequestDelete}
        onConfirmDelete={handleDelete}
        onCancelDelete={cancelDelete}
        listState={listState}
        listError={listError}
        onRetry={refreshList}
        streaming={streaming}
        mobileOpen={mobileSidebarOpen}
      />

      <section className="flex-1 flex flex-col min-w-0 min-h-0">

        <div ref={scrollRef} data-scroll-restore="off" className="flex-1 overflow-y-auto px-4 md:px-6 py-4 space-y-3">
          {loadingConv && <div className="text-sm"><BrailleSpinner text="Loading…" /></div>}
          {conversationId && !loadingConv && !visibleConv && convLoadError && (
            <div
              role="alert"
              className="max-w-lg mx-auto mt-8 rounded-lg border border-port-error/30 bg-port-error/5 p-5 text-center space-y-3"
            >
              <AlertTriangle size={28} className="mx-auto text-port-error opacity-80" aria-hidden="true" />
              <div className="space-y-1">
                <h2 className="text-sm font-medium text-port-error">Could not load conversation</h2>
                <p className="text-xs text-port-text-muted break-words">{convLoadError}</p>
              </div>
              <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setConvLoadAttempt((n) => n + 1)}
                  className="port-btn port-btn-tint min-h-[44px]"
                >
                  Retry
                </button>
                <button
                  type="button"
                  onClick={startNew}
                  disabled={streaming}
                  className="port-btn port-btn-secondary min-h-[44px]"
                >
                  Start new conversation
                </button>
              </div>
            </div>
          )}
          {showEmptyState && (
            <div className="max-w-2xl mx-auto mt-4 sm:mt-8 text-center text-port-text-muted space-y-3">
              <h2 className="text-xl text-port-text">Talk to your digital twin.</h2>
              <p className="text-sm">
                Every question pulls from your memory, brain notes, autobiography, goals, and calendar in parallel — answers come back in your voice with the sources cited.
              </p>
              <p className="text-xs text-port-text-muted sm:hidden" data-testid="ask-active-mode-help">
                <span className="font-medium text-port-text">{activeMode.label}:</span> {activeMode.help}
              </p>
              <div className="hidden sm:grid sm:grid-cols-3 gap-2 text-left mt-6">
                {ASK_MODES.map((m) => (
                  <button type="button" key={m.id} aria-pressed={mode === m.id}
                    onClick={() => { setMode(m.id); questionRef.current?.focus(); }}
                    className="p-3 text-left bg-port-card border border-port-border rounded-lg hover:border-port-accent aria-pressed:border-port-accent">
                    <div className="text-sm text-port-text font-medium">{m.label}</div>
                    <div className="text-xs text-port-text-muted mt-1">{m.help}</div>
                  </button>
                ))}
              </div>
            </div>
          )}
          {turns.map((t) => (
            <Turn
              key={t.id}
              turn={t}
              conversationId={visibleConv?.id}
              goals={goals}
              goalsState={goalsState}
              goalsError={goalsError}
              retryGoals={retryGoals}
              canPromote={!streaming && visibleConv?.id && visibleConv.id !== 'pending'}
              onPromoted={handlePromoted}
            />
          ))}
          {streaming && streamingTurn && (
            <Turn turn={{ id: 'streaming', role: 'assistant', content: streamingTurn.content }} sources={streamingTurn.sources} context={streamingTurn.context} />
          )}
        </div>

        <form onSubmit={handleSend} className="shrink-0 border-t border-port-border bg-port-card p-3 md:p-4">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <DefaultModelRunsOn open={modelDialogOpen} onOpenChange={setModelDialogOpen} />
          </div>
          {showProviderRefusal && (
            <p role="alert" className="mb-2 break-words text-sm text-port-error">
              {describeDefaultModel(defaultModel)} is unavailable. Choose another model or use the system default.
            </p>
          )}
          {attachedReportId && (
            <AskReport
              reportId={attachedReportId}
              toolFreeOneShot={defaultModel.toolFreeOneShot}
              checkingCapability={capabilityChecking}
              onStatusChange={handleReportStatusChange}
              onChangeModel={() => setModelDialogOpen(true)}
              onRemove={visibleConv ? undefined : () => navigate('/ask', { replace: true })}
              onStartNew={visibleConv ? startNew : undefined}
              disableStartNew={streaming}
            />
          )}
          <AskScope scope={scope} setScope={setScope} disabled={streaming} />
          <div className="flex items-end gap-2">
            <textarea
              ref={questionRef}
              aria-label="Question"
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) handleSend(e);
              }}
              placeholder={mode === 'draft' ? 'Describe what you want drafted (recipient, tone, key points)…' : 'Ask yourself anything…'}
              rows={2}
              className="flex-1 resize-none rounded-md bg-port-bg border border-port-border px-3 py-2 text-sm focus:outline-hidden focus:border-port-accent/60"
            />
            {streaming ? (
              <button type="button" onClick={() => stopRef.current?.()} disabled={stopping}
                className="min-h-[44px] px-3 py-2 rounded-md border border-port-border hover:border-port-accent disabled:opacity-50 text-sm font-medium">
                {stopping ? 'Stopping…' : 'Stop'}
              </button>
            ) : (
              <button type="submit"
                disabled={!scopeValid || !question.trim() || !!convLoadError || reportBlocked || (!!conversationId && (!visibleConv || loadingConv))}
                className="port-btn port-btn-primary min-h-[44px] min-w-[44px] flex gap-1.5">
                <Send size={14} /> Send
              </button>
            )}
          </div>
          <div className="mt-1.5 hidden sm:block pointer-coarse:hidden text-xs text-port-text-muted">{modKey}+Enter to send</div>
        </form>
      </section>
    </PageLayout>
  );
}
