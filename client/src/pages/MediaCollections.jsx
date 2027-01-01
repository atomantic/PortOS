import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from '../lib/router/index.js';
import { Plus, FolderOpen, Inbox, Trash2, Image as ImageIcon, Film, AlertTriangle } from '../components/icons';
import InfiniteScrollFooter from '../components/ui/InfiniteScrollFooter';
import useIncrementalWindow from '../hooks/useIncrementalWindow';
import SearchField from '../components/ui/SearchField';
import PageSkeleton from '../components/ui/PageSkeleton';
import Banner from '../components/ui/Banner';
import CollapsibleListItem from '../components/ui/CollapsibleListItem';
import ConfirmButtonPair from '../components/ui/ConfirmButtonPair';
import EmptyState from '../components/EmptyState';
import toast from '../components/ui/Toast';
import {
  listMediaCollectionSummaries,
  autoOrganizeMediaCollections,
  createMediaCollection,
  joinMediaCollections,
  deleteMediaCollection,
  listGalleryCollectionSummaries,
} from '../services/apiImageVideo.js';
import { buildUnsortedCollection } from '../lib/unsorted';
import {
  applyCollectionView, splitCollectionName, collectionItemCount,
  COLLECTION_SORTS, DEFAULT_COLLECTION_SORT, normalizeCollectionSort,
} from '../lib/mediaCollectionList';
import { formatCount, middleTruncate } from '../lib/formatters';
import MediaImage from '../components/MediaImage';
import ApplePhotosImport from '../components/media/ApplePhotosImport';
import SyncBadge from '../components/sync/SyncBadge';
import { useSyncIntegrity, syncBadgeStatus } from '../hooks/useSyncIntegrity';
import { useSocketResource } from '../hooks/useSocketResource';
import useUrlParams from '../hooks/useUrlParams';
import useCancelableDebounce from '../hooks/useCancelableDebounce';
import { useConfirmDelete } from '../hooks/useConfirmDelete';
import useSwapFocus from '../hooks/useSwapFocus.js';
import { useStickyTopOffset } from '../hooks/useStickyTopOffset';

// Cap for the card title AFTER the auto-creator prefix moves to its badge.
// Middle-truncating at this length keeps the trailing date/qualifier — the only
// thing distinguishing sibling auto-generated names — visible, which a plain
// end-clip (`line-clamp`) always eats.
const COLLECTIONS_PAGE_SIZE = 48;
const TITLE_MAX_CHARS = 34;

const COLLECTION_EVENTS = [
  'media-collection:changed',
  'media:history:changed',
  'media:collection-primary:changed',
  'image-gen:completed',
  'video-gen:completed',
  'peerSync:asset-arrived',
];

// Completion events fire once per finished render; only one filed into a
// collection this page lists changes a card that the other events don't cover.
const COMPLETION_EVENTS = new Set(['image-gen:completed', 'video-gen:completed']);

async function readCollections({ signal }) {
  // Wait for both legs even if one fails, so a queued refresh can't overlap
  // the other request. Keep the previous snapshot on a partial failure.
  const options = { signal, silent: true };
  const [collections, summaries] = await Promise.allSettled([
    listMediaCollectionSummaries({}, options),
    listGalleryCollectionSummaries(options),
  ]);
  if (collections.status === 'rejected') throw collections.reason;
  if (!Array.isArray(collections.value)) throw new Error('The collections list could not be loaded.');
  if (summaries.status === 'rejected' || !Array.isArray(summaries.value)) {
    throw new Error('Could not load collection covers and counts.');
  }
  return { collections: collections.value, summaries: summaries.value };
}

const selectId = (id) => `select-collection-${id}`;

// A card's cover and title open the collection. While collections are being selected they tick its checkbox instead:
// opening one would drop the selection.
function CardTarget({ collection, selecting, className, children, 'aria-label': ariaLabel, title }) {
  if (!selecting) return <Link to={`/media/collections/${encodeURIComponent(collection.id)}`} aria-label={ariaLabel} title={title} className={className}>{children}</Link>;
  if (collection.synthetic) return <div className={`${className} opacity-40`}>{children}</div>;
  return <label htmlFor={selectId(collection.id)} className={`${className} cursor-pointer`} title={title}>{children}</label>;
}

function HiddenEmptyLine({ count, onShow }) {
  return (
    <div className="text-xs text-port-text-muted">
      {count} empty {count === 1 ? 'collection' : 'collections'} hidden.{' '}
      <button type="button" onClick={onShow} className="pointer-coarse:min-h-11 pointer-coarse:px-2 text-port-accent hover:underline">
        Show
      </button>
    </div>
  );
}

export default function MediaCollections() {
  const joinBarRef = useStickyTopOffset();
  // Focus target for the empty state's call to action — the create form sits
  // above the list, so the button has to point back up at it.
  const nameInputRef = useRef(null);
  const navigate = useNavigate();
  const [searchParams, updateParams] = useUrlParams();
  const listedIdsRef = useRef(new Set());
  const { data, error, loading, refetch: refresh, updateData } = useSocketResource(readCollections, {
    events: COLLECTION_EVENTS,
    matchesEvent: (payload, event) => !COMPLETION_EVENTS.has(event)
      || (typeof payload?.collectionId === 'string' && listedIdsRef.current.has(payload.collectionId)),
  });
  listedIdsRef.current = new Set(data?.collections?.map((c) => c.id));
  const { collections, summaries } = data ?? {};
  const collectionsError = error && (error.message || 'The collections list could not be loaded.');
  const [creating, setCreating] = useState(false);
  const [organizing, setOrganizing] = useState(false);
  const [name, setName] = useState('');
  const [selectedIds, setSelectedIds] = useState(null);
  const [joinedName, setJoinedName] = useState('');
  const [joining, setJoining] = useState(false);
  const [keepOriginals, setKeepOriginals] = useState(false);
  const [deletingId, setDeletingId] = useState(null);
  const [removedId, setRemovedId] = useState(null);
  const { isConfirming, requestDelete, cancelDelete } = useConfirmDelete();
  // null is the ordinary browsing mode. Selection survives changes to the
  // search and sort, but only collections still present in the list can join.
  const selecting = selectedIds !== null;
  const selectionRef = useSwapFocus(selecting);
  const setJoinFormRef = useCallback((node) => {
    selectionRef.current = node;
    joinBarRef(node);
  }, [selectionRef, joinBarRef]);
  const selected = selecting ? collections?.filter((c) => selectedIds.has(c.id)) ?? [] : [];
  const deleting = deletingId !== null || removedId !== null;

  // Sync integrity — no peers prop (the page doesn't fetch peers itself),
  // so the hook fetches instances internally.
  const sync = useSyncIntegrity('mediaCollection');

  const handleCreate = async (e) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return;
    setCreating(true);
    const created = await createMediaCollection({ name: trimmed }, { silent: true }).catch((err) => {
      toast.error(err.message || 'Failed to create');
      return null;
    });
    setCreating(false);
    if (created) {
      // Only extend a list we actually have — fabricating one from a single
      // record while the fetch is still failed would clear the sentinel and
      // resurrect the "everything is unsorted" lie.
      updateData((prev) => prev && { ...prev, collections: [...prev.collections.filter(c => c.id !== created.id), created] });
      setName('');
      toast.success(`Created "${created.name}"`);
      // Open the new collection instead of dropping the user back on the grid.
      // A new collection is always empty, so any filter state that hides
      // empties — or an active search it doesn't match — would swallow it and
      // make the create read as broken. Navigating is the one feedback that
      // holds regardless of the filter row, and an empty bucket exists to be
      // filled anyway.
      // Drop any pending query→URL mirror write first — it would otherwise be
      // free to fire after this navigation and clobber the detail route back
      // to the list route (#8187).
      cancelQueryMirror();
      navigate(`/media/collections/${encodeURIComponent(created.id)}`);
    }
  };

  const handleOrganize = async () => {
    cancelDelete();
    setOrganizing(true);
    try {
      const { added, updatedCollections, missingAssets, failedCollections, mergedCollections } = await autoOrganizeMediaCollections({ silent: true });
      const filed = added
        ? `Added ${formatCount(added)} memberships across ${formatCount(updatedCollections)} collections.`
        : 'No new collection memberships found.';
      const summary = mergedCollections
        ? `Merged ${formatCount(mergedCollections)} Creative Director run collections into their jobs. ${filed}`
        : filed;
      const missing = missingAssets ? ` ${formatCount(missingAssets)} unavailable assets skipped.` : '';
      if (failedCollections) toast.error(`${summary}${missing} ${formatCount(failedCollections)} collections could not be updated.`);
      else toast.success(summary + missing);
      await refresh();
    } catch (error) {
      toast.error(error.message || 'Could not auto-organize media.');
    } finally {
      setOrganizing(false);
    }
  };

  const handleDelete = async (collection) => {
    setDeletingId(collection.id);
    const deleted = await deleteMediaCollection(collection.id, { silent: true }).then(() => true).catch((err) => {
      toast.error(err.message || 'Delete failed');
      return false;
    });
    if (!deleted) {
      setDeletingId(null);
      refresh();
      return;
    }
    setRemovedId(collection.id);
    cancelDelete();
    setDeletingId(null);
  };

  const finishDelete = useCallback((id) => {
    updateData((prev) => prev && { ...prev, collections: prev.collections.filter(c => c.id !== id) });
    setRemovedId(null);
    // The server projection moves media with no remaining membership to Unsorted.
    refresh();
  }, [refresh, updateData]);

  const toggleSelection = (id) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleJoin = async (e) => {
    e.preventDefault();
    if (joining || selected.length < 2 || !joinedName.trim()) return;
    setJoining(true);
    try {
      const { removedCollectionIds = [], keptCollectionIds = [], ...joined } = await joinMediaCollections({
        name: joinedName.trim(),
        collectionIds: selected.map((c) => c.id),
        keepOriginals,
      }, { silent: true });
      const removed = new Set(removedCollectionIds);
      updateData((prev) => prev && {
        ...prev,
        collections: [...prev.collections.filter((c) => c.id !== joined.id && !removed.has(c.id)), joined],
      });
      setSelectedIds(null);
      setJoinedName('');
      const retired = removed.size ? `; merged and removed ${formatCount(removed.size)} original${removed.size === 1 ? '' : 's'}` : '';
      const kept = !keepOriginals && keptCollectionIds.length
        ? `; kept ${formatCount(keptCollectionIds.length)} owned by a project or board` : '';
      toast.success(`Joined into "${joined.name}"${retired}${kept}`);
      cancelQueryMirror();
      navigate(`/media/collections/${encodeURIComponent(joined.id)}`);
    } catch (err) {
      toast.error(err.message || 'Could not join collections.');
    } finally {
      setJoining(false);
    }
  };

  const unsorted = useMemo(() => ({ ...buildUnsortedCollection([], [], []),
    ...(summaries?.find(s => s.id === 'unsorted') || {}),
  }), [summaries]);

  const enriched = useMemo(() => {
    if (!collections) return [];
    // Pinned synthetic "Unsorted" entry first, then real collections.
    const all = [unsorted, ...collections];
    return all.map((c) => {
      const summary = summaries.find(s => s.id === c.id);
      const counts = summary?.counts || c.counts || { image: 0, video: 0 };
      // Lift the shared auto-creator prefix ("Creative Director: ") out of the
      // title into its own badge, then middle-truncate what's left — otherwise
      // every auto-generated card renders the same clipped prefix and the
      // trailing project name/date that tells them apart is what gets cut.
      const { badge, title } = splitCollectionName(c.name);
      return {
        ...c,
        cover: summary?.cover,
        itemCount: summary?.total ?? c.itemCount ?? 0,
        counts,
        badge,
        displayTitle: middleTruncate(title, TITLE_MAX_CHARS),
      };
    });
  }, [collections, unsorted, summaries]);

  // Filter/sort state lives in the URL so a filtered grid is shareable and
  // survives a back-navigation from a collection. `empty=1` OPTS IN to showing
  // empty collections — the default (param absent) hides them, because an empty
  // auto-created collection has nothing to open.
  const sort = normalizeCollectionSort(searchParams.get('sort'));
  const hideEmpty = searchParams.get('empty') !== '1';

  // Two-stage search (same shape as Catalog): `query` is what the user is
  // typing and drives the client-side filter instantly; `mirroredQuery` is the
  // debounced copy written to the URL, so a shareable `?q=` doesn't cost a
  // history write + full route re-render per keystroke.
  const [query, setQuery] = useState(() => searchParams.get('q') || '');
  const [mirroredQuery, setMirroredQuery] = useState(() => searchParams.get('q') || '');
  // Cancelable so a route change (opening the just-created collection) can
  // drop a still-pending mirror write before it fires — otherwise the stale
  // write can land after the navigation and clobber it back to the list
  // route (#8187). React's own unmount cleanup isn't enough: it runs
  // asynchronously relative to the `navigate()` call in `handleCreate`, and
  // under load the gap can outlast the 300ms debounce.
  const [scheduleQueryMirror, cancelQueryMirror] = useCancelableDebounce();
  useEffect(() => {
    scheduleQueryMirror(() => {
      const trimmed = query.trim();
      setMirroredQuery(trimmed);
      updateParams({ q: trimmed }, { replace: true });
    }, 300);
  }, [query, updateParams, scheduleQueryMirror]);

  // Adopt an externally-changed `?q=` (Back/Forward, or a ⌘K/voice link while
  // this page stays mounted). Our own debounced write lands `urlQuery ===
  // mirroredQuery`, so this is a no-op for typing and only fires on a real
  // external change.
  const urlQuery = searchParams.get('q') || '';
  useEffect(() => {
    if (urlQuery !== mirroredQuery) {
      setQuery(urlQuery);
      setMirroredQuery(urlQuery);
    }
  }, [urlQuery, mirroredQuery]);

  // Search + sort first, then apply "hide empty" as a slice of that result, so
  // the "N empty hidden" count only ever names rows the toggle removed — not
  // rows the search already dropped.
  const matching = useMemo(
    () => applyCollectionView(enriched, { query, sort }),
    [enriched, query, sort],
  );
  const visible = useMemo(
    () => (hideEmpty ? matching.filter((c) => collectionItemCount(c) > 0) : matching),
    [matching, hideEmpty],
  );
  const collectionWindow = useIncrementalWindow(visible.length, COLLECTIONS_PAGE_SIZE, `${query}\n${sort}\n${hideEmpty}`);
  const hiddenEmptyCount = matching.length - visible.length;
  const removingCardVisible = !loading && visible.some((c) => c.id === removedId);
  useEffect(() => {
    // A filter change can unmount the card before its exit callback.
    if (removedId && !removingCardVisible) finishDelete(removedId);
  }, [removedId, removingCardVisible, finishDelete]);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-2 items-center">
        <form onSubmit={handleCreate} className="flex basis-full sm:basis-auto flex-1 min-w-0 gap-2 items-center">
          <input
            ref={nameInputRef}
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={80}
            aria-label="New collection name"
            placeholder="New collection name"
            className="min-w-0 flex-1 bg-port-card border border-port-border rounded-lg px-3 py-2 text-sm text-port-text focus:outline-hidden focus:border-port-accent"
          />
          <button
            type="submit"
            disabled={creating || joining || !name.trim()}
            className="port-btn port-btn-tint px-3 py-2 rounded-lg text-sm flex items-center gap-1.5 disabled:opacity-40"
          >
            <Plus className="w-4 h-4" /> Create
          </button>
        </form>
        <button
          type="button"
          disabled={organizing || joining || deleting}
          onClick={handleOrganize}
          title="File existing project media using saved project records and render history"
          className="pointer-coarse:min-h-11 px-3 py-2 rounded-lg border border-port-border bg-port-card hover:bg-port-border text-sm disabled:opacity-40"
        >
          {organizing ? 'Organizing…' : 'Auto-organize'}
        </button>
        {collections?.length >= 2 && !selecting && (
          <button
            ref={selectionRef}
            type="button"
            onClick={() => {
              cancelDelete();
              setSelectedIds(new Set());
            }}
            disabled={deleting}
            className="pointer-coarse:min-h-11 px-3 py-2 rounded-lg border border-port-border bg-port-card hover:bg-port-border text-sm disabled:opacity-40"
          >
            Select collections
          </button>
        )}
        <ApplePhotosImport />
      </div>

      {selecting && (
        <p id="join-collections-help" className="text-sm text-port-text-muted">
          Join at least two collections. Items go into the selected collection with this name, or a new one,
          and the other selected collections are merged away unless you keep them. Collections owned by a
          mood board, music video or project are always kept.
        </p>
      )}
      {/* Stays in view while the grid scrolls, so the button that finishes the selection is always reachable. */}
      {selecting && (
        <form
          ref={setJoinFormRef}
          aria-label="Join collections"
          aria-describedby="join-collections-help"
          onSubmit={handleJoin}
          className="sticky top-0 z-30 flex flex-wrap items-center gap-2 rounded-lg border border-port-border bg-port-card p-3"
        >
          <span role="status" className="text-sm text-port-text-muted">{formatCount(selected.length)} selected</span>
          <label htmlFor="join-keep-originals" className="flex items-center gap-2 text-sm text-port-text pointer-coarse:min-h-11">
            <input
              id="join-keep-originals"
              type="checkbox"
              checked={keepOriginals}
              onChange={(e) => setKeepOriginals(e.target.checked)}
              disabled={joining}
            />
            Keep originals
          </label>
          <label htmlFor="joined-collection-name" className="sr-only">Joined collection name</label>
          <input
            id="joined-collection-name"
            value={joinedName}
            onChange={(e) => setJoinedName(e.target.value)}
            maxLength={80}
            disabled={joining}
            placeholder="Joined collection name"
            className="min-w-0 flex-1 basis-full sm:basis-60 bg-port-bg border border-port-border rounded-lg px-3 py-2 text-sm focus:border-port-accent"
          />
          <button
            type="submit"
            disabled={joining || creating || organizing || loading || selected.length < 2 || !joinedName.trim()}
            className="port-btn port-btn-tint px-3 py-2 rounded-lg text-sm disabled:opacity-40"
          >
            {joining ? 'Joining…' : 'Join collections'}
          </button>
          <button
            type="button"
            disabled={joining}
            onClick={() => {
              setSelectedIds(null);
              setJoinedName('');
            }}
            className="pointer-coarse:min-h-11 px-3 py-2 rounded-lg border border-port-border hover:bg-port-border text-sm disabled:opacity-40"
          >
            Cancel selection
          </button>
        </form>
      )}

      {/* Filter row. Stacks under `sm` so the search box keeps a usable width
          on a phone instead of sharing one line with the sort + toggle. */}
      <div className="flex flex-col sm:flex-row gap-2 sm:items-center">
        <SearchField label="Search collections" value={query} onChange={setQuery} placeholder="Search collections…" className="flex-1 sm:max-w-none" />
        <label htmlFor="collection-sort" className="sr-only">Sort collections</label>
        <select
          id="collection-sort"
          value={sort}
          onChange={(e) => updateParams({ sort: e.target.value === DEFAULT_COLLECTION_SORT ? '' : e.target.value })}
          className="pointer-coarse:min-h-11 bg-port-card border border-port-border rounded-lg px-3 py-2 text-sm text-port-text focus:outline-hidden focus:border-port-accent"
        >
          {COLLECTION_SORTS.map((s) => (
            <option key={s.id} value={s.id}>{s.label}</option>
          ))}
        </select>
        <label htmlFor="collection-hide-empty" className="pointer-coarse:min-h-11 flex items-center gap-2 text-sm text-port-text-muted px-1 py-2 cursor-pointer whitespace-nowrap">
          <input
            id="collection-hide-empty"
            type="checkbox"
            checked={hideEmpty}
            onChange={(e) => updateParams({ empty: e.target.checked ? '' : '1' })}
            className="accent-port-accent"
          />
          Hide empty
        </label>
      </div>

      {collectionsError && (
        <Banner
          tone="error"
          size="md"
          icon={AlertTriangle}
          title="Couldn't load collections"
          actions={(
            <button
              type="button"
              onClick={() => refresh()}
              disabled={loading || joining || deleting}
              className="px-2.5 py-1 bg-port-error/20 hover:bg-port-error/40 text-port-error rounded text-xs disabled:opacity-40"
            >
              Retry
            </button>
          )}
        >
          <div className="break-words">{collectionsError}</div>
          {/* A read failed — say so, or the missing grid reads as data loss. */}
          <div className="opacity-80">Nothing was deleted; the list just couldn't be read.</div>
        </Banner>
      )}

      {loading ? (
        <PageSkeleton header="none" label="Loading collections" cards={4} sidebar={false} />
      ) : collections ? (
        <div className="space-y-2">
          {/* Precedence chain, not independent gates. First run wins only when
              no search is active — gated on the REAL collections, since the
              synthetic "Unsorted" entry is always prepended and an
              `enriched.length === 0` test would never fire. Otherwise the
              hidden-empties notice and the empty-result panel render TOGETHER,
              so the panel's "use Show above" can never point at a link that
              isn't on screen. The grid is independent of both — a fresh install
              with loose media shows the onboarding copy AND its Unsorted card. */}
          {collections.length === 0 && !query ? (
            <EmptyState
              icon={FolderOpen}
              title="No collections yet"
              message="Group images and videos into a collection — name one above, or open the ··· menu of an image or video in the Library and choose Add to collection."
              actionLabel="Name your first collection"
              onAction={() => nameInputRef.current?.focus()}
            />
          ) : (
            <>
              {hiddenEmptyCount > 0 && (
                <HiddenEmptyLine count={hiddenEmptyCount} onShow={() => updateParams({ empty: '1' })} />
              )}
              {visible.length === 0 && (
                <div className="text-port-text-muted text-sm bg-port-card border border-port-border rounded-lg p-6 text-center">
                  {/* "No match" is only true when the search itself came up
                      empty. When it matched rows that "Hide empty" then
                      removed, saying that would contradict the "N empty hidden
                      — Show" line above and send the user hunting for a
                      collection that does exist. */}
                  {matching.length === 0
                    ? 'No collections match that search.'
                    : 'Every collection here is empty — use Show above to see them.'}
                </div>
              )}
            </>
          )}
          {visible.length > 0 && (
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3">
              {visible.slice(0, collectionWindow.count).map((c) => (
                <CollapsibleListItem key={c.id} removing={removedId === c.id} onExited={() => finishDelete(c.id)} spacing="0">
                  <div className={`bg-port-card border rounded-xl overflow-hidden flex flex-col ${selectedIds?.has(c.id) ? 'border-port-accent' : c.synthetic ? 'border-port-accent/40' : 'border-port-border'}`}>
                    <CardTarget collection={c} selecting={selecting} aria-label={c.name} className="block aspect-square overflow-hidden bg-port-bg relative">
                      {c.cover ? (
                        // A cover can point at a pruned video thumbnail or an unpulled
                        // peer asset; MediaImage degrades to the syncing tile instead
                        // of the browser's broken-image icon.
                        <MediaImage thumbnail src={c.cover} alt={c.name} className="w-full h-full object-cover" loading="lazy" />
                      ) : (
                        <div className="w-full h-full flex items-center justify-center text-port-text-muted" aria-hidden="true">
                          {c.synthetic ? <Inbox className="w-12 h-12" /> : <FolderOpen className="w-12 h-12" />}
                        </div>
                      )}
                    </CardTarget>
                    <div className="p-2 space-y-1.5 flex-1 flex flex-col">
                      {c.badge && (
                        <span className="inline-block self-start text-[9px] uppercase tracking-wide text-port-text-muted bg-port-bg border border-port-border rounded px-1.5 py-0.5">
                          {c.badge}
                        </span>
                      )}
                      <CardTarget collection={c} selecting={selecting} title={c.name} className="text-sm text-port-text hover:text-port-accent break-words">
                        {c.displayTitle}
                      </CardTarget>
                      <div className="flex-1" />
                      <div className="flex flex-wrap items-center gap-1">
                        <div className="mr-auto flex items-center gap-2 text-[10px] text-port-text-muted">
                          {c.counts.image > 0 && (
                            <span className="flex items-center gap-1">
                              <ImageIcon className="w-3 h-3" aria-hidden="true" />
                              {c.counts.image}
                              <span className="sr-only"> {c.counts.image === 1 ? 'image' : 'images'}</span>
                            </span>
                          )}
                          {c.counts.video > 0 && (
                            <span className="flex items-center gap-1">
                              <Film className="w-3 h-3" aria-hidden="true" />
                              {c.counts.video}
                              <span className="sr-only"> {c.counts.video === 1 ? 'video' : 'videos'}</span>
                            </span>
                          )}
                          {c.counts.image === 0 && c.counts.video === 0 && <span>Empty</span>}
                        </div>
                        {!c.synthetic && (
                          <SyncBadge
                            status={syncBadgeStatus(sync, c.id)}
                            configuredPeerCount={sync.configuredPeerCount}
                            reportedPeerCount={sync.byPeer?.get(c.id)?.length}
                            onClick={() => navigate(`/media/collections/${encodeURIComponent(c.id)}/sync`)}
                          />
                        )}
                        {!c.synthetic && selecting && (
                          <label className="flex items-center gap-2 px-2 min-h-9 pointer-coarse:min-h-11 rounded border border-port-border cursor-pointer text-xs">
                            <input
                              id={selectId(c.id)}
                              type="checkbox"
                              aria-label={`Select ${c.name}`}
                              checked={selectedIds.has(c.id)}
                              disabled={joining}
                              onChange={() => toggleSelection(c.id)}
                              className="accent-port-accent"
                            />
                            Select
                          </label>
                        )}
                        {!c.synthetic && !selecting && isConfirming(c.id) && (
                          <ConfirmButtonPair
                            ariaLabel={`Delete ${c.name}`}
                            busy={deletingId === c.id}
                            busyText="Deleting…"
                            onConfirm={() => handleDelete(c)}
                            onCancel={cancelDelete}
                            className="w-full"
                          />
                        )}
                        {!c.synthetic && !selecting && !isConfirming(c.id) && (
                          <button
                            type="button"
                            onClick={() => requestDelete(c.id)}
                            disabled={deleting || organizing}
                            className="ml-auto -my-1 -mr-1 inline-flex items-center justify-center p-2 rounded-lg text-port-text-muted transition-colors hover:bg-port-error/15 hover:text-port-error disabled:opacity-40 pointer-coarse:-my-2 pointer-coarse:-mr-2 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
                            title="Delete collection" aria-label={`Delete collection ${c.name}`}
                          >
                            <Trash2 className="w-4 h-4" aria-hidden="true" />
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                </CollapsibleListItem>
              ))}
              {collectionWindow.remaining > 0 && (
                <InfiniteScrollFooter
                  hasMore
                  onLoadMore={collectionWindow.showMore}
                  label={`Show more collections (${collectionWindow.remaining} remaining)`}
                />
              )}
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}
