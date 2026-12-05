import { useMemo, useState } from 'react';
import ListLoadError from '../../ui/ListLoadError';
import {
  BellOff, Filter, Loader2, MoreHorizontal, Plus, RefreshCw, Search, X,
} from '../../icons';
import NetworkLogo from './BeeperNetworkLogo';
import BeeperAvatar from './BeeperAvatar';
import BeeperNewConversation from './BeeperNewConversation';
import ConnectionStatusDot from '../../ui/ConnectionStatusDot';
import { messagePreviewText } from '../../../lib/beeperMessageBody';
import { formatClockTime } from '../../../utils/formatters';

const PINNED_GRID_CAP = 6;
// #81: how long a conversation with no mirrored message is still read as
// "the mirror hasn't caught up yet" rather than "genuinely has no history".
// The mirror sweep (`beeperSync.js`) now retries an empty first page exactly
// once and settles within a sweep pass or two (minutes, not hours), so this
// is deliberately generous rather than tuned to that — it exists to cover a
// slow initial sweep across many accounts/chats, not to model the retry
// timing precisely.
const RECENT_ACTIVITY_WINDOW_MS = 24 * 60 * 60 * 1000;

const rowTime = (iso) => {
  if (!iso) return '';
  const date = new Date(iso);
  const days = Math.floor((Date.now() - date.getTime()) / 86400000);
  if (days === 0) return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (days === 1) return 'Yesterday';
  if (days < 7) return date.toLocaleDateString([], { weekday: 'short' });
  return date.toLocaleDateString([], { day: 'numeric', month: 'short' });
};

// #81: `lastActivity` is Beeper's own chat-level watermark, mirrored
// regardless of whether any message has been mirrored yet (`beeperSync.js`'s
// `normalizeChatRow`) — so a row can carry a recent one while `lastMessage`
// is still `null`. That combination is what distinguishes "still syncing"
// from "this chat has no history", and is the ONLY thing that does: nothing
// else in the row shape says whether the mirror has caught up.
const isRecentActivity = (iso) => {
  if (!iso) return false;
  const ts = new Date(iso).getTime();
  return Number.isFinite(ts) && Date.now() - ts < RECENT_ACTIVITY_WINDOW_MS;
};

/**
 * The list header's sweep-visibility strip (#80): "Syncing… N of M accounts"
 * while a sweep runs, "Last synced HH:MM" once one has finished, and nothing
 * at all before the first sweep has ever run (a fresh install with no `sweep`
 * snapshot yet, or one whose `accountsTotal` is not known yet mid-sweep still
 * says "Syncing…" alone rather than "0 of null accounts").
 */
function SyncStrip({ sweep }) {
  if (!sweep) return null;
  if (sweep.running) {
    const total = Number.isFinite(sweep.accountsTotal) ? sweep.accountsTotal : null;
    const done = Number.isFinite(sweep.accountsDone) ? sweep.accountsDone : 0;
    return (
      <div className="flex shrink-0 items-center gap-1.5 border-b border-port-border/60 px-3 py-1.5 text-[11px] text-gray-400">
        <Loader2 size={11} className="animate-spin" />
        {total === null ? 'Syncing…' : `Syncing… ${done} of ${total} account${total === 1 ? '' : 's'}`}
      </div>
    );
  }
  if (!sweep.finishedAt) return null;
  return (
    <div className="shrink-0 border-b border-port-border/60 px-3 py-1.5 text-[11px] text-gray-500">
      Last synced {formatClockTime(sweep.finishedAt, { seconds: false })}
    </div>
  );
}

function PinnedGrid({ conversations, unified, onSelect }) {
  if (conversations.length === 0) return null;
  return (
    <div className="grid shrink-0 grid-cols-3 gap-2 border-b border-port-border px-3 pb-3 pt-2">
      {conversations.map((conversation) => (
        <button
          key={conversation.id}
          type="button"
          onClick={() => onSelect(conversation.id)}
          className="relative flex flex-col items-center gap-1 pt-1"
        >
          <span className="relative">
            <BeeperAvatar name={conversation.title} size={48} />
            {conversation.unreadCount > 0 && (
              <span className="absolute -right-1 -top-1 z-10 min-w-4 rounded-full bg-port-accent px-1 text-center text-[10px] font-semibold text-port-bg ring-2 ring-port-bg">
                {conversation.unreadCount > 99 ? '99+' : conversation.unreadCount}
              </span>
            )}
            {unified && (
              <span data-testid="network-badge" className="absolute -bottom-0.5 -right-0.5 rounded-full ring-2 ring-port-bg">
                <NetworkLogo network={conversation.network} size={16} />
              </span>
            )}
          </span>
          <span className="flex w-full items-center justify-center gap-0.5">
            <span className="truncate text-[11px] text-gray-400">{(conversation.title || '—').split(' ')[0]}</span>
            {conversation.isMuted && <BellOff size={9} className="shrink-0 text-gray-600" />}
          </span>
        </button>
      ))}
    </div>
  );
}

function ConversationRow({ conversation, unified, selected, onSelect }) {
  const preview = conversation.lastMessage;
  // The same body the thread renders, flattened to one line: some networks
  // deliver HTML, and this row used to show the tags literally.
  //
  // #81: no mirrored message does not always mean "there is nothing to
  // mirror" — a chat whose first sweep came back empty is retried, and until
  // that lands the row used to look identical to a chat that is genuinely
  // history-less forever, sorting at the top (recency) while reading like a
  // stale placeholder. Beeper's Chat payload carries no preview/snippet text
  // of its own to show instead (only `beeperSync.js`'s own mirrored messages
  // do), so a recent `lastActivity` with no `lastMessage` reads as still
  // syncing; the honest copy is kept for everything else.
  const previewText = preview
    ? (preview.isUnsent ? 'Message unsent' : messagePreviewText(preview.body))
    : (isRecentActivity(conversation.lastActivity) ? 'Syncing…' : 'No messages mirrored yet');
  // The reference's leading state chip. Direction is the mirrored `isSender`,
  // never a comparison against the local user — there is nothing to compare
  // `senderId` against (#2).
  const outbound = preview?.isSender === true;
  return (
    <button
      type="button"
      onClick={() => onSelect(conversation.id)}
      aria-current={selected ? 'true' : undefined}
      className={`flex w-full items-center gap-2.5 px-3 py-2 text-left transition hover:bg-port-card ${selected ? 'bg-port-card' : ''}`}
    >
      <span className="relative shrink-0">
        <BeeperAvatar name={conversation.title} />
        {/* THE conditional rule from #9: badge only when the list spans networks. */}
        {unified && (
          <span data-testid="network-badge" className="absolute -bottom-0.5 -right-0.5 rounded-full ring-2 ring-port-bg">
            <NetworkLogo network={conversation.network} size={15} />
          </span>
        )}
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1">
          <span className={`truncate text-[13px] ${conversation.unreadCount > 0 ? 'font-semibold text-white' : 'text-gray-200'}`}>
            {conversation.title || 'Untitled conversation'}
          </span>
          {conversation.isMuted && <BellOff size={11} className="shrink-0 text-gray-600" />}
          <span className="ml-auto shrink-0 pl-1 text-[11px] text-gray-500">{rowTime(conversation.lastActivity)}</span>
        </span>
        <span className="mt-0.5 flex items-center gap-1">
          {outbound && <span className="shrink-0 text-xs text-gray-500">You:</span>}
          <span className="min-w-0 flex-1 truncate text-xs text-gray-400">{previewText}</span>
          {conversation.unreadCount > 0 && (
            <span className="shrink-0 rounded-full bg-port-accent px-1.5 py-px text-[10px] font-semibold text-port-bg">
              {conversation.unreadCount > 99 ? '99+' : conversation.unreadCount}
            </span>
          )}
        </span>
      </span>
    </button>
  );
}

export default function BeeperConversationList({
  conversationId,
  realtime,
  sweep,
  tokenConfigured,
  accounts,
  networks,
  conversations,
  listCursor,
  listLoading,
  listError,
  syncing,
  scopeLabel,
  savedScope,
  unreadOnly,
  searchRaw,
  search,
  unified,
  scopesError,
  onRefetchScopes,
  scopeEditor,
  scopeName,
  onScopeNameChange,
  scopeSaving,
  onEditScope,
  onCloseScopeEditor,
  onSaveScope,
  onDeleteScope,
  onSetParam,
  onSyncNow,
  onRetryList,
  onSelectConversation,
  onConversationCreated,
  onLoadMore,
  onOpenSettings,
}) {
  const [searchOpen, setSearchOpen] = useState(Boolean(search));
  const [creatingConversation, setCreatingConversation] = useState(false);

  const pinned = useMemo(
    () => conversations.filter((row) => row.isPinned).slice(0, PINNED_GRID_CAP),
    [conversations],
  );

  return (
    <div className={`flex min-h-0 w-full flex-col border-port-border md:w-[280px] md:shrink-0 md:border-r ${conversationId ? 'hidden md:flex' : 'flex'}`}>
      {/* Liveness renders on exactly two surfaces (#12 decision 4): this
          Moltworld-shape dot, and the settings card for an actionable fault.
          There is no global banner, and the dot lives at the head of the
          scope column rather than inside the 68px icon rail, where the
          component's status word has nowhere to go. `null` = the transport
          has not reported yet, and is never drawn as offline. */}
      {realtime?.state && (
        <div className="shrink-0 border-b border-port-border/60 px-3 py-1.5">
          <ConnectionStatusDot status={realtime.state} label="Realtime:" className="text-[11px]" />
        </div>
      )}

      <SyncStrip sweep={sweep} />

      <div className="flex shrink-0 items-center gap-1 px-3 py-2.5">
        <span className="flex min-w-0 items-center gap-1 text-sm font-semibold text-white">
          {/* No chevron here (audit cluster 08, COPY-3): a scope-picker menu
              does not exist, and an inert control that looks live is worse
              than an absent one — the file's own governing rule. */}
          <span className="truncate">{scopeLabel}</span>
        </span>
        {savedScope && (
          <button
            type="button"
            aria-label="More scope options"
            title="More scope options"
            onClick={onEditScope}
            className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center text-gray-500 hover:text-white"
          >
            <MoreHorizontal size={15} />
          </button>
        )}
        <button
          type="button"
          onClick={() => {
            if (searchOpen || search) onSetParam('q', savedScope ? '' : null);
            setSearchOpen(!(searchOpen || search));
          }}
          title="Search conversations"
          aria-label="Search conversations"
          aria-pressed={searchOpen || Boolean(search)}
          className={`ml-auto inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded p-1.5 ${searchOpen || search ? 'bg-port-accent text-port-bg' : 'text-gray-500 hover:text-white'}`}
        >
          <Search size={15} />
        </button>
        {tokenConfigured && accounts.length > 0 && (
          <button
            type="button"
            aria-label="New conversation"
            title="New conversation"
            onClick={() => setCreatingConversation(true)}
            className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded text-gray-500 hover:text-white"
          >
            <Plus size={15} />
          </button>
        )}
        <button
          type="button"
          onClick={() => onSetParam('unread', unreadOnly ? (savedScope ? '0' : null) : '1')}
          title="Unread only"
          aria-label="Unread only"
          aria-pressed={unreadOnly}
          className={`inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded p-1.5 ${unreadOnly ? 'bg-port-accent text-port-bg' : 'text-gray-500 hover:text-white'}`}
        >
          <Filter size={15} />
        </button>
        <button
          type="button"
          onClick={onSyncNow}
          disabled={syncing}
          title="Sync now — runs a Beeper sweep immediately, then refreshes this list"
          aria-label="Sync now"
          className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded p-1.5 text-gray-500 hover:text-white disabled:opacity-50"
        >
          <RefreshCw size={15} className={syncing || listLoading ? 'animate-spin' : undefined} />
        </button>
      </div>

      {creatingConversation && (
        <BeeperNewConversation
          accounts={accounts}
          onCancel={() => setCreatingConversation(false)}
          onCreated={(id) => {
            setCreatingConversation(false);
            onConversationCreated(id);
          }}
        />
      )}

      {scopeEditor && (
        <form
          className="space-y-2 border-b border-port-border p-3"
          onSubmit={(event) => {
            event.preventDefault();
            onSaveScope();
          }}
        >
          <label htmlFor="beeper-scope-name" className="block text-xs text-gray-300">Scope name</label>
          <input
            id="beeper-scope-name"
            value={scopeName}
            maxLength={60}
            required
            onChange={(event) => onScopeNameChange(event.target.value)}
            className="w-full rounded border border-port-border bg-port-bg p-2 text-sm text-white"
          />
          <p className="text-[11px] text-gray-500">Saves this conversation filter, including search and unread preferences.</p>
          <div className="flex flex-wrap gap-2 text-xs">
            <button type="submit" disabled={scopeSaving} className="min-h-[36px] rounded border border-port-border px-2">Save scope</button>
            <button type="button" disabled={scopeSaving} onClick={onCloseScopeEditor} className="min-h-[36px] px-2">Cancel</button>
            {scopeEditor.id && (
              <button
                type="button"
                disabled={scopeSaving}
                className="min-h-[36px] px-2 text-port-error"
                onClick={onDeleteScope}
              >
                Delete scope
              </button>
            )}
          </div>
        </form>
      )}

      {(searchOpen || search) && (
        <div className="relative shrink-0 px-3 pb-2">
          <input
            type="search"
            value={searchRaw}
            onChange={(event) => onSetParam('q', event.target.value || (savedScope ? '' : null))}
            placeholder="Search conversations"
            aria-label="Search conversations by name"
            autoFocus
            className="w-full rounded border border-port-border bg-port-bg px-2 py-1.5 pr-8 text-xs text-white placeholder:text-gray-500 focus:border-port-accent focus:outline-none"
          />
          {searchRaw && (
            <button
              type="button"
              onClick={() => onSetParam('q', savedScope ? '' : null)}
              aria-label="Clear search"
              className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 absolute right-4 top-1/2 -translate-y-1/2 -mt-1 text-gray-500 hover:text-white"
            >
              <X size={12} />
            </button>
          )}
        </div>
      )}

      {scopesError && (
        <div role="alert" className="px-3 py-2 text-xs text-port-error">
          Could not load saved scopes. <button type="button" onClick={onRefetchScopes} className="underline">Retry scopes</button>
        </div>
      )}
      {listError && (
        <ListLoadError className="mx-3 mb-2" what="conversations" error={{ message: listError }} onRetry={onRetryList} />
      )}

      {!unreadOnly && <PinnedGrid conversations={pinned} unified={unified} onSelect={onSelectConversation} />}

      {listLoading && conversations.length === 0 ? (
        <p className="flex flex-1 items-center justify-center gap-2 p-6 text-xs text-gray-500">
          <Loader2 size={12} className="animate-spin" /> Loading conversations…
        </p>
      ) : conversations.length === 0 ? !listError && (
        <div className="flex flex-1 flex-col items-center justify-center gap-1 p-6 text-center">
          <p className="text-sm text-gray-300">Nothing here</p>
          <p className="text-[11px] text-gray-500">
            {networks.length === 0 ? (
              // Branches on `tokenConfigured` (#80), not on `networks.length`
              // alone: a connected install whose first sweep just hasn't
              // written a network row yet is a different state from one
              // that was never told to connect anything, and telling the
              // first case to "open settings" sends a user who already did
              // that back to the same drawer for no reason.
              tokenConfigured ? (
                'First sync in progress — give it a moment and mirrored networks will start appearing here.'
              ) : (
                <>
                  Nothing is mirrored yet.{' '}
                  <button
                    type="button"
                    onClick={onOpenSettings}
                    className="text-port-accent underline underline-offset-2"
                  >
                    Open Beeper settings
                  </button>{' '}
                  to connect a network.
                </>
              )
            ) : unreadOnly ? (
              'The unread filter is on — nothing unread here.'
            ) : (
              <>
                {networks.length} network{networks.length === 1 ? '' : 's'} mirrored. History depth varies
                enormously per network, so an empty list is often correct rather than broken.
              </>
            )}
          </p>
        </div>
      ) : (
        <div className="min-h-0 flex-1 divide-y divide-port-border/50 overflow-y-auto">
          {conversations.map((row) => (
            <ConversationRow
              key={row.id}
              conversation={row}
              unified={unified}
              selected={conversationId === row.id}
              onSelect={onSelectConversation}
            />
          ))}
          {listCursor && (
            <div className="p-2 text-center">
              <button
                type="button"
                onClick={onLoadMore}
                className="min-h-[32px] rounded-full border border-port-border px-3 text-[11px] text-gray-300 transition-colors hover:border-port-accent"
              >
                Load more
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
