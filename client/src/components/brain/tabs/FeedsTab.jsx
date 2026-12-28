import SourceWatchButton from '../watches/SourceWatchButton.jsx';
import SourceWatchDrawer from '../watches/SourceWatchDrawer.jsx';
import useSourceWatches from '../watches/useSourceWatches.js';
import { useState, useEffect, useCallback, useRef } from 'react';
import {
  getFeeds,
  getFeedItems,
  addFeed,
  removeFeed,
  refreshAllFeeds,
  refreshFeed,
  markFeedItemRead,
  markAllFeedItemsRead,
} from '../../../services/apiMessages.js';
import {
  Rss,
  Send,
  RefreshCw,
  ExternalLink,
  Trash2,
  CheckCheck,
  Circle
} from '../../icons';
import InlineConfirmRow from '../../ui/InlineConfirmRow';
import BrailleSpinner from '../../BrailleSpinner';
import { StackedCardsSkeleton } from '../../ui/TabSkeleton';
import toast from '../../ui/Toast';
import { timeAgo } from '../../../lib/formatters';
import { pluralize } from '../../../lib/textUtils';
import { isHttpUrl, normalizeUrl } from '../../../lib/urlNormalize';
import LoadFailedState from '../../ui/LoadFailedState';
import ListLoadError from '../../ui/ListLoadError';
import useLatestRequest from '../../../hooks/useLatestRequest.js';
import useSwapFocus from '../../../hooks/useSwapFocus.js';
import { isHostControlRefusal } from '../../../services/apiCore.js';

// Feeds are an operator read (#27449): a refused load says so here instead of reading as an empty list.
const OPERATOR_REFUSED_NOTE = 'Feeds are available on the PortOS computer, or after you sign in.';
const OPERATOR_OPTIONAL = { hostControlOptional: true };

export default function FeedsTab({ onRefresh }) {
  const [watchSourceId, setWatchSourceId] = useState(null);
  const watchResource = useSourceWatches('feed');
  const [inputUrl, setInputUrl] = useState('');
  const [adding, setAdding] = useState(false);
  const [feeds, setFeeds] = useState([]);
  const feedsRef = useSwapFocus(feeds.length);
  const watchSource = feeds.find(source => source.id === watchSourceId);
  const [items, setItems] = useState([]);
  const markedReadRef = useSwapFocus(items.some(i => !i.read));
  const [feedsLoading, setFeedsLoading] = useState(true);
  const [initialItemsLoading, setInitialItemsLoading] = useState(true);
  const [feedsFailed, setFeedsFailed] = useState(false);
  const [operatorRefused, setOperatorRefused] = useState(false);
  const [itemsError, setItemsError] = useState(null);
  const [refreshing, setRefreshing] = useState(false);
  const [selectedFeedId, setSelectedFeedId] = useState(null);
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [confirmingDeleteId, setConfirmingDeleteId] = useState(null);
  const inputRef = useRef(null);
  const pendingReads = useRef(new Set());
  const beginFeedsLoad = useLatestRequest();
  const beginItemsLoad = useLatestRequest();

  const fetchFeeds = useCallback(async () => {
    const isCurrent = beginFeedsLoad();
    try {
      const data = await getFeeds(OPERATOR_OPTIONAL);
      if (!isCurrent()) return;
      setFeedsFailed(false);
      setOperatorRefused(false);
      setFeeds(data || []);
    } catch (error) {
      if (!isCurrent()) return;
      if (isHostControlRefusal(error)) setOperatorRefused(true);
      else setFeedsFailed(true);
    } finally {
      if (isCurrent()) setFeedsLoading(false);
    }
  }, [beginFeedsLoad]);

  const fetchItems = useCallback(async () => {
    const isCurrent = beginItemsLoad();
    try {
      const data = await getFeedItems({ feedId: selectedFeedId, unreadOnly }, OPERATOR_OPTIONAL);
      if (!isCurrent()) return;
      setItems(data || []);
      setItemsError(null);
    } catch (error) {
      if (!isCurrent()) return;
      if (isHostControlRefusal(error)) setOperatorRefused(true);
      else setItemsError(error instanceof Error ? error : new Error('Request failed'));
    } finally {
      if (isCurrent()) setInitialItemsLoading(false);
    }
  }, [selectedFeedId, unreadOnly, beginItemsLoad]);

  useEffect(() => {
    fetchFeeds();
  }, [fetchFeeds]);

  useEffect(() => {
    fetchItems();
  }, [fetchItems]);

  const handleAddFeed = async (e) => {
    e.preventDefault();
    if (!inputUrl.trim() || adding) return;

    // FeedsTab intentionally does NOT treat git@ as already-normalized.
    const url = normalizeUrl(inputUrl, { allowGit: false });

    setAdding(true);
    const result = await addFeed(url).catch(() => null);
    setAdding(false);

    if (result) {
      toast.success(`Subscribed to ${result.title}`);
      setInputUrl('');
      fetchFeeds();
      fetchItems();
      onRefresh?.();
    }
  };

  const handleRemoveFeed = async (id) => {
    const ok = await removeFeed(id).then(() => true, () => false);
    if (!ok) return;
    toast.success('Feed removed');
    setConfirmingDeleteId(null);
    setFeeds(prev => prev.filter(f => f.id !== id));
    setItems(prev => prev.filter(i => i.feedId !== id));
    if (selectedFeedId === id) setSelectedFeedId(null);
    onRefresh?.();
  };

  const handleRefreshAll = async () => {
    setRefreshing(true);
    const result = await refreshAllFeeds().catch(() => null);
    setRefreshing(false);
    if (result) {
      // `refreshed` counts every subscription attempted, failures included.
      const failures = result.failures || 0;
      const succeeded = result.refreshed - failures;
      if (succeeded > 0 || !failures) toast.success(`Refreshed ${pluralize(succeeded, 'feed')} (+${result.newItems} new)`);
      if (failures > 0) toast.error(`Could not refresh ${pluralize(failures, 'feed')}`);
      fetchFeeds();
      fetchItems();
    }
  };

  const handleRefreshFeed = async (id) => {
    const result = await refreshFeed(id).catch(() => null);
    if (result) {
      toast.success(`+${result.newCount} new items`);
      fetchFeeds();
      fetchItems();
    }
  };

  const handleMarkRead = async ({ id, feedId }) => {
    if (pendingReads.current.has(id)) return;
    pendingReads.current.add(id);
    try {
      const ok = await markFeedItemRead(id).then(() => true, () => false);
      if (!ok) return;
      setItems(prev => prev.map(item => item.id === id ? { ...item, read: true } : item));
      setFeeds(prev => prev.map(feed =>
        feed.id === feedId ? { ...feed, unreadCount: Math.max(0, feed.unreadCount - 1) } : feed
      ));
    } finally {
      pendingReads.current.delete(id);
    }
  };

  const handleMarkAllRead = async () => {
    const ok = await markAllFeedItemsRead(selectedFeedId).then(() => true, () => false);
    if (!ok) return;
    setItems(prev => prev.map(i => {
      if (!selectedFeedId || i.feedId === selectedFeedId) return { ...i, read: true };
      return i;
    }));
    setFeeds(prev => prev.map(f => {
      if (!selectedFeedId || f.id === selectedFeedId) return { ...f, unreadCount: 0 };
      return f;
    }));
    toast.success('Marked all as read');
  };

  const handleItemClick = (item) => {
    if (!isHttpUrl(item.link)) {
      toast.error('Feed links must use HTTP or HTTPS.');
      return;
    }
    if (!item.read) handleMarkRead(item);
    window.open(item.link, '_blank', 'noopener,noreferrer');
  };

  const totalUnread = feeds.reduce((sum, f) => sum + (f.unreadCount || 0), 0);

  if (feedsLoading || initialItemsLoading) {
    return <StackedCardsSkeleton label="Loading feeds" cards={3} />;
  }

  return (
    <div className="flex flex-col h-full max-w-5xl mx-auto">
      {/* Quick-add input */}
      {watchSource && (
        <SourceWatchDrawer key={watchSource.id} source={watchSource} type="feed" resource={watchResource}
          onClose={() => setWatchSourceId(current => current === watchSource.id ? null : current)} />
      )}
      <form onSubmit={handleAddFeed} className="mb-4">
        <div className="flex gap-2">
          <input
            ref={inputRef}
            type="text"
            value={inputUrl}
            onChange={(e) => setInputUrl(e.target.value)}
            placeholder="Paste an RSS or Atom feed URL..."
            aria-label="RSS or Atom feed URL"
            className="flex-1 px-4 py-3 bg-port-card border border-port-border rounded-lg text-white placeholder-gray-500 focus:outline-hidden focus:border-port-accent"
            disabled={adding}
          />
          <button
            type="submit"
            disabled={adding || !inputUrl.trim()}
            className="port-btn port-btn-primary flex gap-2 min-h-[48px] py-3"
            aria-label={adding ? 'Subscribing...' : 'Subscribe to feed'}
            title={adding ? 'Subscribing...' : 'Subscribe to feed'}
          >
            {adding ? (
              <BrailleSpinner />
            ) : (
              <Send className="w-5 h-5" />
            )}
          </button>
        </div>
      </form>

      {/* Toolbar */}
      <div className="flex items-center justify-between mb-4 gap-2 flex-wrap">
        <div className="flex items-center gap-2">
          <button
            ref={markedReadRef}
            onClick={() => setSelectedFeedId(null)}
            aria-pressed={!selectedFeedId}
            className={`px-3 py-1.5 text-sm rounded-lg transition-colors min-h-[44px] pointer-fine:sm:min-h-[36px] ${
              !selectedFeedId
                ? 'bg-port-accent/20 text-port-accent border border-port-accent/30'
                : 'bg-port-card text-gray-400 hover:text-white border border-port-border'
            }`}
          >
            All feeds
            {totalUnread > 0 && (
              <span className="ml-1.5 px-1.5 py-0.5 text-xs bg-port-accent/30 rounded-full">{totalUnread}</span>
            )}
          </button>
          <button
            onClick={() => setUnreadOnly(!unreadOnly)}
            aria-pressed={unreadOnly}
            className={`flex items-center gap-1.5 px-3 py-1.5 text-sm rounded-lg transition-colors min-h-[44px] pointer-fine:sm:min-h-[36px] ${
              unreadOnly
                ? 'bg-port-warning/20 text-port-warning border border-port-warning/30'
                : 'bg-port-card text-gray-400 hover:text-white border border-port-border'
            }`}
          >
            <Circle size={12} className={unreadOnly ? 'fill-current' : ''} />
            Unread
          </button>
        </div>
        <div className="flex items-center gap-2">
          {items.some(i => !i.read) && (
            <button
              onClick={handleMarkAllRead}
              className="flex items-center justify-center gap-1.5 px-3 py-1.5 text-sm text-gray-400 hover:text-white bg-port-card border border-port-border rounded-lg transition-colors min-h-[44px] min-w-[44px] pointer-fine:sm:min-h-[36px] pointer-fine:sm:min-w-0"
              title="Mark all as read"
            >
              <CheckCheck size={14} />
              <span className="max-sm:sr-only">Mark all read</span>
            </button>
          )}
          {feeds.length > 0 && (
            <button
              onClick={handleRefreshAll}
              disabled={refreshing}
              className="flex items-center gap-1.5 px-3 py-1.5 text-sm text-gray-400 hover:text-white bg-port-card border border-port-border rounded-lg transition-colors disabled:opacity-50 min-h-[44px] min-w-[44px] pointer-fine:sm:min-h-[36px] pointer-fine:sm:min-w-0 justify-center"
              title="Refresh all feeds"
            >
              <RefreshCw size={14} className={refreshing ? 'animate-spin' : ''} />
              <span className="max-sm:sr-only">Refresh</span>
            </button>
          )}
        </div>
      </div>

      {operatorRefused ? (
        <p role="status" className="text-center py-12 text-sm text-gray-400">{OPERATOR_REFUSED_NOTE}</p>
      ) : feedsFailed ? (
        <LoadFailedState title="Could not load feeds." hint="Your subscriptions may still be available." onRetry={() => { setFeedsLoading(true); return fetchFeeds(); }} />
      ) : feeds.length === 0 ? (
        <div className="text-center py-12 text-gray-500">
          <Rss className="w-12 h-12 mx-auto mb-3 opacity-30" />
          <p>No feeds subscribed yet.</p>
          <p className="text-sm mt-1">Paste an RSS or Atom feed URL above to get started.</p>
        </div>
      ) : (
        <div className="flex flex-col md:flex-row gap-4 flex-1 min-h-0">
          {/* Feed sidebar */}
          <div ref={feedsRef} role="group" aria-label="Subscribed feeds" className="w-full md:w-64 shrink-0 space-y-1 overflow-y-auto">
            {feeds.map(feed => (
              <div key={feed.id} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-1">
                <button
                  onClick={() => setSelectedFeedId(selectedFeedId === feed.id ? null : feed.id)}
                  aria-pressed={selectedFeedId === feed.id}
                  className={`w-full text-left px-2 py-2 rounded-lg text-sm transition-colors flex items-center gap-2 ${
                    selectedFeedId === feed.id
                      ? 'bg-port-accent/20 text-port-accent'
                      : 'text-gray-400 hover:text-white hover:bg-port-card'
                  }`}
                  title={feed.title}
                >
                  <Rss size={12} className="shrink-0" />
                  <span className="truncate flex-1">{feed.title}</span>
                  {feed.unreadCount > 0 && (
                    <span className="text-xs px-1.5 py-0.5 bg-port-accent/30 text-port-accent rounded-full shrink-0">
                      {feed.unreadCount}<span className="sr-only"> unread</span>
                    </span>
                  )}
                </button>
                <div className="flex items-center gap-0.5">
                  <SourceWatchButton source={feed} watch={watchResource.watches[feed.id]} onOpen={setWatchSourceId} />
                  <button
                    onClick={(e) => { e.stopPropagation(); handleRefreshFeed(feed.id); }}
                    className="min-h-[44px] min-w-[44px] flex items-center justify-center p-1 text-gray-500 hover:text-white rounded"
                    title="Refresh feed" aria-label={`Refresh ${feed.title}`}
                  >
                    <RefreshCw size={10} />
                  </button>
                  <button
                    onClick={(e) => { e.stopPropagation(); setConfirmingDeleteId(feed.id); }}
                    className="min-h-[44px] min-w-[44px] flex items-center justify-center p-1 text-gray-500 hover:text-port-error rounded"
                    title="Remove feed" aria-label={`Remove ${feed.title}`}
                  >
                    <Trash2 size={10} />
                  </button>
                </div>

                {confirmingDeleteId === feed.id && (
                  <InlineConfirmRow
                    className="col-span-2 mt-1"
                    question="Remove this feed?"
                    confirmText="Remove"
                    onConfirm={() => handleRemoveFeed(feed.id)}
                    onCancel={() => setConfirmingDeleteId(null)}
                  />
                )}
              </div>
            ))}
          </div>

          {/* Items list */}
          <div className="flex-1 overflow-y-auto space-y-2 min-h-0">
            {itemsError ? (
              <ListLoadError what="feed items" error={itemsError} onRetry={fetchItems} />
            ) : items.length === 0 ? (
              <div className="text-center py-8 text-gray-500 text-sm">
                {unreadOnly ? 'No unread items' : 'No items yet — try refreshing your feeds'}
              </div>
            ) : (
              items.map(item => {
                const feedName = feeds.find(f => f.id === item.feedId)?.title;
                return (
                  <button
                    key={item.id}
                    onClick={() => handleItemClick(item)}
                    className={`w-full text-left p-3 rounded-lg border transition-colors group ${
                      item.read
                        ? 'bg-port-card/50 border-port-border/50'
                        : 'bg-port-card border-port-border hover:border-port-accent/50'
                    }`}
                  >
                    <div className="flex items-start gap-3">
                      {/* Unread dot */}
                      <div className="mt-1.5 shrink-0">
                        {!item.read ? (
                          <div className="w-2 h-2 rounded-full bg-port-accent"><span className="sr-only">Unread</span></div>
                        ) : (
                          <div className="w-2 h-2" />
                        )}
                      </div>

                      <div className="flex-1 min-w-0">
                        <h4 className={`text-sm font-medium truncate ${item.read ? 'text-gray-500' : 'text-white'}`}>
                          {item.title || 'Untitled'}
                        </h4>
                        {item.description && (
                          <p className="text-xs text-gray-500 mt-1 line-clamp-2 leading-relaxed">
                            {item.description}
                          </p>
                        )}
                        <div className="flex items-center gap-2 mt-1.5 text-xs text-gray-600">
                          {!selectedFeedId && feedName && (
                            <>
                              <span className="truncate max-w-[120px]">{feedName}</span>
                              <span>·</span>
                            </>
                          )}
                          {item.author && (
                            <>
                              <span className="truncate max-w-[100px]">{item.author}</span>
                              <span>·</span>
                            </>
                          )}
                          <span>{item.pubDate ? timeAgo(item.pubDate) : timeAgo(item.fetchedAt)}</span>
                        </div>
                      </div>

                      <ExternalLink size={14} className="mt-1 shrink-0 text-gray-600 group-hover:text-port-accent transition-colors" />
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </div>
      )}
    </div>
  );
}
