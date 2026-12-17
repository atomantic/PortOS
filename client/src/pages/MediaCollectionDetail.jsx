import CollectionPrimaryControl from '../components/media/CollectionPrimaryControl';
import MediaBatchImport from '../components/media/MediaBatchImport';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useParams, Link, useNavigate } from '../lib/router/index.js';
import { ArrowLeft, Cloud, CloudOff, CheckSquare, DatabaseZap, HardDriveDownload, Inbox, LayoutGrid, Lock, Pencil, Star } from '../components/icons';
import PageSkeleton from '../components/ui/PageSkeleton';
import toast from '../components/ui/Toast';
import MediaCard from '../components/media/MediaCard';
import MediaGalleryTile from '../components/media/MediaGalleryTile';
import MediaPreview from '../components/media/MediaPreview';
import CollectionSelectToolbar from '../components/media/CollectionSelectToolbar';
import { normalizeMediaRow } from '../components/media/normalize';
import { useMediaAnnotations } from '../hooks/useMediaAnnotations';
import { useAsyncAction } from '../hooks/useAsyncAction';
import useGalleryPreviewResolver from '../hooks/useGalleryPreviewResolver';
import { UNSORTED_ID, buildUnsortedCollection } from '../lib/unsorted';
import { useMediaDelete } from '../hooks/useMediaDelete';
import useCollectionBulkActions from '../components/media/useCollectionBulkActions';
import {
  getMediaCollection,
  updateMediaCollection,
  listMediaCollectionSummaries,
  addMediaCollectionItem,
  localizeMediaCollection,
} from '../services/apiImageVideo.js';
import { pullMissingMetadata } from '../services/apiPeerSync.js';
import { subscribeSocketEvent, subscribeSocketReconcile } from '../hooks/useSocketEvent';
import useMediaPreviewActions from '../hooks/useMediaPreviewActions';
import usePreviewRoute from '../hooks/usePreviewRoute';
import { useGalleryPage } from '../hooks/useGalleryPage';
import useListResource from '../hooks/useListResource';
import useCoalescedRead from '../hooks/useCoalescedRead';
import useMounted from '../hooks/useMounted';
import { safeReadStorage, safeWriteStorage } from '../lib/safeStorage';

const COLLECTION_GALLERY_KEY = 'portos:mediaCollectionGalleryView';

const loadCollections = () => listMediaCollectionSummaries({}, { silent: true });

const matchesGalleryRow = (row, item) => row.kind === item.kind
  && (row.kind === 'image' ? row.data.filename === item.filename : row.data.id === item.id);

// Local-vs-remote state of one collection item. Local files (the normal case)
// carry no badge; the header summarizes the peer-hosted count.
function LocationBadge({ entry }) {
  if (entry?.location === 'remote') {
    const host = entry.hostPeerName || 'peer';
    if (entry.pendingDelete) {
      return (
        <span
          className="absolute top-1.5 left-1.5 z-10 px-1.5 py-0.5 rounded bg-black/70 text-port-warning text-[10px] flex items-center gap-1 pointer-events-none"
          title={`Delete pending until ${host} is reachable — it still hosts this file`}
        >
          <Cloud className="w-3 h-3" /> Delete pending · {host}
        </span>
      );
    }
    return (
      <span
        className="absolute top-1.5 left-1.5 z-10 px-1.5 py-0.5 rounded bg-black/70 text-port-accent text-[10px] flex items-center gap-1 pointer-events-none"
        title={`Hosted by ${host} — streamed on demand, not stored on this machine`}
      >
        <Cloud className="w-3 h-3" /> {host}
      </span>
    );
  }
  if (entry?.location === 'missing') {
    return (
      <span
        className="absolute top-1.5 left-1.5 z-10 px-1.5 py-0.5 rounded bg-black/70 text-port-warning text-[10px] flex items-center gap-1 pointer-events-none"
        title="The file is not on this machine and no peer is known to host it"
      >
        <CloudOff className="w-3 h-3" /> Not here
      </span>
    );
  }
  return null;
}

// Keyed by collection id: `collections/:id` is one route, so A → B (back/forward,
// ⌘K, a move target) would otherwise keep this component, and A's late
// `getMediaCollection` answer would land under B — with rename and cover writes
// then aimed at A's `collection.id` while the URL shows B.
export default function MediaCollectionDetail() {
  const { id } = useParams();
  return <MediaCollectionDetailContent key={id} />;
}

function MediaCollectionDetailContent() {
  const { id } = useParams();
  const navigate = useNavigate();
  const isUnsorted = id === UNSORTED_ID;
  const [collection, setCollection] = useState(null);
  // Full collections list — fetched once for the bulk move/copy picker so it
  // doesn't pay a per-mount listMediaCollectionSummaries() round-trip when opened.
  // Already loaded for the unsorted view as part of buildUnsortedCollection().
  const collectionsResource = useListResource(loadCollections);
  const {
    items: allCollections, state: collectionsState, error: collectionsError, retry: retryCollections,
  } = collectionsResource;
  const [loading, setLoading] = useState(true);
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState('');
  // Preview state is URL-driven (`?preview=<filename>`) — see `usePreviewRoute`
  // call below, declared after `items` so the resolver can match against it.
  const [selectMode, setSelectMode] = useState(false);
  const [selected, setSelected] = useState(new Map());
  const [galleryView, setGalleryView] = useState(() => safeReadStorage(COLLECTION_GALLERY_KEY) === '1');
  const toggleGalleryView = useCallback(() => {
    setGalleryView((prev) => {
      const next = !prev;
      safeWriteStorage(COLLECTION_GALLERY_KEY, next ? '1' : '0');
      return next;
    });
  }, []);
  // 'move' = add to target + remove from current; 'copy' = add only.
  const [pickerMode, setPickerMode] = useState(null);
  const pageFocusRef = useRef(null);
  const returningBulkFocus = useRef(false);
  const { annotations, toggleStar, updateAnnotation, getCardProps } = useMediaAnnotations();

  const page = useGalleryPage({ collectionId: id, kind: 'all' }, { media: true, preserveLoadedOnRefresh: true });
  const refresh = useCallback(async () => {
    setLoading(true);
    page.refresh();
    retryCollections();
    const c = await (isUnsorted
      ? Promise.resolve(buildUnsortedCollection([], [], []))
      : getMediaCollection(id, { silent: true }).catch(err => { toast.error(err.message || 'Collection not found'); return null; }));
    setCollection(c); setNameDraft(c?.name || ''); setLoading(false);
  }, [id, isUnsorted, page.refresh, retryCollections]);
  useEffect(() => { refresh(); }, [refresh]);
  // Where each item's bytes live (server-annotated): 'local' | 'remote' (hosted
  // by a peer and streamed on demand) | 'missing'. Items without an annotation
  // (older server, unsorted view) read as local.
  const locationByKey = useMemo(() => new Map((collection?.items || []).map(item => [`${item.kind}:${item.ref}`, item])), [collection]);
  // The gallery index is built from local disk, so a peer-hosted image never
  // appears in `page.items`. Append a stub row for each so it still renders
  // (its /data/images URL falls through to the peer server-side). Videos need
  // no stub: their rows arrive with the synced video history.
  const galleryRows = useMemo(() => {
    if (isUnsorted) return page.items;
    const present = new Set(page.items.filter(row => row.kind === 'image').map(row => row.data.filename));
    const remoteStubs = (collection?.items || [])
      .filter(item => item.kind === 'image' && item.location === 'remote' && !present.has(item.ref))
      .map(item => ({ kind: 'image', data: { filename: item.ref, prompt: '', createdAt: item.addedAt, pendingDelete: item.pendingDelete } }));
    return remoteStubs.length ? [...page.items, ...remoteStubs] : page.items;
  }, [page.items, collection, isUnsorted]);
  const items = useMemo(() => galleryRows.filter(row => isUnsorted || collection?.items?.some(ref => ref.kind === row.kind && ref.ref === (row.kind === 'image' ? row.data.filename : row.data.id)))
    .map(normalizeMediaRow), [galleryRows, collection, isUnsorted]);
  const remoteKeys = useMemo(() => (collection?.items || []).filter(item => item.location === 'remote').map(item => `${item.kind}:${item.ref}`), [collection]);
  const [runLocalize, localizing] = useAsyncAction(async () => {
    const result = await localizeMediaCollection(id, remoteKeys, { silent: true });
    toast.success(`Copying ${result?.started ?? remoteKeys.length} hosted item(s) to this machine…`);
  });
  // Re-read the record and gallery rows in place when either changes elsewhere.
  // No skeleton, and a failed read keeps what is shown.
  const mounted = useMounted();
  const readInBackground = useCallback(async () => {
    page.refresh();
    if (isUnsorted) return;
    const next = await getMediaCollection(id, { silent: true }).catch(() => null);
    if (next && mounted.current) setCollection(next);
  }, [id, isUnsorted, page.refresh, mounted]);
  const rereadCollection = useCoalescedRead(readInBackground);
  useEffect(() => {
    // Unsorted is derived from every collection's membership, so any change applies to it.
    const onCollectionChanged = (event) => { if (isUnsorted || event?.id === id) rereadCollection(); };
    const unsubscribe = [
      subscribeSocketEvent('media-collection:changed', onCollectionChanged),
      subscribeSocketEvent('media:collection-primary:changed', onCollectionChanged),
      subscribeSocketEvent('peerSync:asset-arrived', rereadCollection),
      subscribeSocketEvent('media:holders:changed', rereadCollection),
      subscribeSocketEvent('media:history:changed', rereadCollection),
      subscribeSocketReconcile(rereadCollection),
    ];
    return () => unsubscribe.forEach(stop => stop());
  }, [id, isUnsorted, rereadCollection]);
  const resolvePreview = useGalleryPreviewResolver({ collectionId: id });
  const [preview, setPreview] = usePreviewRoute(items, { resolveItem: resolvePreview });

  // Unsorted-only action: pull gen-params sidecars for bare images from peers.
  const unsortedImageFilenames = useMemo(() => isUnsorted ? items.filter(item => item.kind === 'image').map(item => item.filename) : [], [items, isUnsorted]);
  const [runPullPrompts, pullingPrompts] = useAsyncAction(async () => {
    const result = await pullMissingMetadata(unsortedImageFilenames, { silent: true });
    if (!result) return null;
    const { attempted = 0, recovered = 0 } = result;
    if (recovered > 0) {
      toast.success(`Recovered prompts for ${recovered}/${attempted} image${attempted === 1 ? '' : 's'}`);
    } else {
      toast(`No missing prompts found (${attempted} checked)`);
    }
    await refresh();
    return result;
  }, { errorMessage: 'Pull missing prompts failed' });

  const handleRename = async () => {
    const trimmed = nameDraft.trim();
    if (!trimmed || trimmed === collection.name) { setEditingName(false); return; }
    const updated = await updateMediaCollection(collection.id, { name: trimmed }, { silent: true }).catch((err) => {
      toast.error(err.message || 'Rename failed');
      return null;
    });
    if (updated) {
      setCollection(updated);
      setEditingName(false);
    }
  };

  const handleSetCover = async (item) => {
    const next = collection.coverKey === item.key ? null : item.key;
    const updated = await updateMediaCollection(collection.id, { coverKey: next }, { silent: true }).catch((err) => {
      toast.error(err.message || 'Failed to set cover');
      return null;
    });
    if (updated) {
      setCollection(updated);
      toast.success(next ? 'Cover updated' : 'Cover reset to newest');
    }
  };

  // Per-card trash deletes the underlying file (matches MediaHistory). To
  // unfile an item from a single collection without deleting it, the user
  // either un-checks the current collection via the folder+ menu, or selects
  // it in select-mode and uses the bulk "Remove" action. Dropping the file
  // from the loaded page removes it immediately; refreshing then restores
  // a contiguous page after the server changes its ordering.
  const { deleteItem: handleDelete, cancelPendingDelete, pendingPeerNames } = useMediaDelete({
    rows: items,
    notifyOnDelete: true,
    onPending: useCallback((item, pendingDelete) => {
      // The collection member supplies the pending marker for a peer-only image stub.
      if (item.kind === 'image' && locationByKey.get(item.key)?.location === 'remote') {
        setCollection(current => current && ({
          ...current,
          items: current.items.map(member => member.kind === 'image' && member.ref === item.filename
            ? { ...member, pendingDelete: pendingDelete ?? undefined }
            : member),
        }));
      }
      page.setItems(rows => rows.map((row) => {
        if (!matchesGalleryRow(row, item)) return row;
        const { pendingDelete: _previous, ...data } = row.data;
        return { ...row, data: pendingDelete ? { ...data, pendingDelete } : data };
      }));
    }, [locationByKey, page.setItems]),
    onRemoved: useCallback((item) => {
      page.setItems(rows => rows.filter(row => !matchesGalleryRow(row, item)));
      if (page.items.some(row => matchesGalleryRow(row, item))) {
        page.setTotal(total => total === null ? null : Math.max(0, total - 1));
      }
      if (item.kind === 'image' && locationByKey.get(item.key)?.location === 'remote') {
        // Removing only the indexed row would immediately recreate the hosted stub.
        setCollection(current => current && ({
          ...current,
          items: current.items.filter(member => member.kind !== 'image' || member.ref !== item.filename),
        }));
      }
      page.refresh();
    }, [locationByKey, page.items, page.setItems, page.setTotal, page.refresh]),
  });

  const handlePromptSaved = useCallback((item, prompt) => {
    page.setItems(rows => rows.map(row => matchesGalleryRow(row, item)
      ? { ...row, data: { ...row.data, prompt: prompt === '(no prompt)' ? '' : prompt } } : row));
    page.refresh();
  }, [page.setItems, page.refresh]);

  // Keep selected records across page resets so partial moves remain retryable.
  const toggleSelect = useCallback((item) => setSelected((prev) => {
    const next = new Map(prev);
    if (next.has(item.key)) next.delete(item.key); else next.set(item.key, item);
    return next;
  }), []);
  const handleSelectCard = useCallback((item) => toggleSelect(item), [toggleSelect]);
  const handleAnnotate = useCallback((item) => {
    navigate(`/media/annotate/${encodeURIComponent(item.key)}`);
  }, [navigate]);
  const exitSelectMode = () => { setSelectMode(false); setSelected(new Map()); setPickerMode(null); };
  const selectedItems = useMemo(
    () => [...selected.values()].map(item => items.find(current => current.key === item.key) || item),
    [items, selected],
  );

  const { bulkBusy, ...bulkActions } = useCollectionBulkActions({
    collection, setCollection, selectedItems, setSelected, updateAnnotation, isUnsorted,
    pickerMode, setPickerMode, returningBulkFocus, exitSelectMode, refresh, refreshPage: page.refresh,
  });

  // Bulk selection disables its opener, then removes that toolbar on success.
  // The page region survives loading and selection changes as a safe fallback.
  useEffect(() => {
    if (!returningBulkFocus.current) return;
    if (document.activeElement === document.body || document.activeElement?.disabled) {
      pageFocusRef.current?.focus({ preventScroll: true });
    }
    if (!bulkBusy) returningBulkFocus.current = false;
  }, [bulkBusy, loading]);

  // Remix / SendToVideo / Continue / Clean share a single implementation
  // with MediaHistory, ImageGen, and the Universe Builder lightbox via
  // `useMediaPreviewActions`. The collection-specific post-clean step (add
  // the cleaned image to THIS collection and refresh its page) is wired through
  // `onCleanComplete`.
  const { handleRemix, handleSendToImage, handleSendToVideo, handleContinue, handleClean, handleRemoveWatermark } = useMediaPreviewActions({
    onCleanComplete: async (cleaned) => {
      // The server's clean route auto-files the cleaned filename into every
      // collection that contained the source — including this one — so this
      // client-side add usually returns ERR_DUPLICATE. Catch both shapes:
      // when the add wins (cleaning from outside any collection containing
      // the source) we get an updated collection; when it loses to the
      // server's pre-fill we get null and need to refresh from the server
      // so collection.items picks up the new entry.
      const updated = await addMediaCollectionItem(collection.id, {
        kind: 'image',
        ref: cleaned.filename,
      }).catch(() => null);
      if (updated) setCollection(updated);
      else await refresh();
      page.setItems(rows => [{ kind: 'image', data: cleaned }, ...rows.filter(row => row.kind !== 'image' || row.data.filename !== cleaned.filename)]);
      page.refresh();
    },
  });

  if (loading || (page.loading && page.total === null && page.items.length === 0)) {
    return (
      <div ref={pageFocusRef} tabIndex={-1} role="region" aria-label="Media collection">
        <PageSkeleton
          label="Loading collection"
          titleWidthClass="w-56"
          layout="grid"
          cards={10}
          gridColsClass="grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5"
        />
      </div>
    );
  }
  if (!collection) return (
    <div className="text-gray-500 text-sm">
      <Link to="/media/collections" className="text-port-accent hover:underline">← Back to collections</Link>
    </div>
  );

  const renderTitle = () => {
    if (isUnsorted) return (
      <h1 className="text-xl font-semibold text-white flex items-center gap-2">
        <Inbox className="w-5 h-5 text-port-accent" />
        {collection.name}
      </h1>
    );
    // Universe-linked collections own their visible name — the user-facing
    // identity follows the universe (renaming the universe cascades here).
    // Routing is by `universeId` server-side regardless of name; this lock
    // exists to keep the displayed name consistent with the universe. The
    // server enforces it independently via the rename-lock in
    // updateCollection. The lock state is exposed visually (icon + title
    // tooltip for sighted users) and programmatically via the `sr-only`
    // span — real text content screen readers announce after the
    // collection name. An `aria-label` on the heading would override the
    // visible name; the `sr-only` text adds context without clobbering it.
    if (collection.universeId) {
      const lockMsg = 'Linked to a Universe — rename the universe to rename this collection.';
      return (
        <h1
          className="text-xl font-semibold text-white flex items-center gap-2"
          title={lockMsg}
        >
          {collection.name}
          <Lock className="w-4 h-4 text-gray-500" aria-hidden="true" />
          <span className="sr-only">{lockMsg}</span>
        </h1>
      );
    }
    if (editingName) return (
      <input
        autoFocus
        type="text"
        value={nameDraft}
        onChange={(e) => setNameDraft(e.target.value)}
        onBlur={handleRename}
        onKeyDown={(e) => {
          if (e.key === 'Enter') handleRename();
          if (e.key === 'Escape') { setNameDraft(collection.name); setEditingName(false); }
        }}
        maxLength={80}
        aria-label="Collection name"
        className="text-xl font-semibold bg-port-card border border-port-border rounded px-2 py-1 text-white focus:outline-none focus:border-port-accent"
      />
    );
    return (
      <h1 className="text-xl font-semibold text-white">
        <button type="button" onClick={() => setEditingName(true)} className="hover:text-port-accent flex items-center gap-2 pointer-coarse:min-h-11">
          {collection.name}
          <Pencil className="w-4 h-4 text-gray-500" />
        </button>
      </h1>
    );
  };

  return (
    <div ref={pageFocusRef} tabIndex={-1} role="region" aria-label="Media collection" className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <Link to="/media/collections" className="text-gray-400 hover:text-white pointer-coarse:min-h-11 pointer-coarse:min-w-11 inline-flex items-center justify-center" title="Back">
          <ArrowLeft className="w-5 h-5" />
        </Link>
        {renderTitle()}
        <span className="text-xs text-gray-500">{page.total ?? '—'} item{page.total === 1 ? '' : 's'}</span>
        {remoteKeys.length > 0 && (
          <span className="text-xs text-port-accent flex items-center gap-1" title="Hosted by a peer and streamed on demand — not stored on this machine">
            <Cloud className="w-3.5 h-3.5" /> {remoteKeys.length} on peer
          </span>
        )}
        {!selectMode && (
          <div className="ml-auto w-full sm:w-auto flex flex-wrap items-center gap-2">
            {isUnsorted && (
              <button
                type="button"
                onClick={runPullPrompts}
                disabled={pullingPrompts || unsortedImageFilenames.length === 0}
                className="px-2.5 py-1 text-xs whitespace-nowrap bg-port-accent/20 hover:bg-port-accent/40 text-port-accent rounded flex items-center gap-1.5 disabled:opacity-40"
                title={unsortedImageFilenames.length === 0
                  ? 'No unsorted images to check'
                  : 'Fetch gen-params sidecars for images that synced without prompts'}
              >
                <DatabaseZap className="w-3.5 h-3.5" />
                {pullingPrompts ? 'Pulling…' : 'Pull missing prompts'}
              </button>
            )}
            {remoteKeys.length > 0 && (
              <button
                type="button"
                onClick={runLocalize}
                disabled={localizing}
                className="px-2.5 py-1 text-xs bg-port-accent/20 hover:bg-port-accent/40 text-port-accent rounded flex items-center gap-1.5 disabled:opacity-40"
                title="Download the peer-hosted items so they are stored on this machine"
              >
                <HardDriveDownload className="w-3.5 h-3.5" />
                {localizing ? 'Copying…' : `Copy ${remoteKeys.length} to this machine`}
              </button>
            )}
            {items.length > 0 && (
              <>
                <button
                  type="button"
                  aria-pressed={galleryView}
                  onClick={toggleGalleryView}
                  className={`min-h-[44px] pointer-fine:sm:min-h-0 px-2.5 py-1 text-xs rounded border flex items-center gap-1.5 ${
                    galleryView
                      ? 'bg-port-accent/20 border-port-accent text-port-accent'
                      : 'border-port-border bg-port-card hover:bg-port-border/50 text-gray-300 hover:text-white'
                  }`}
                  title={galleryView ? 'Show card metadata and actions' : 'Hide metadata and show full-bleed thumbnail grid'}
                >
                  <LayoutGrid className="w-3.5 h-3.5" /> Gallery
                </button>
                <button
                  type="button"
                  onClick={() => setSelectMode(true)}
                  className="min-h-[44px] pointer-fine:sm:min-h-0 px-2.5 py-1 text-xs bg-port-border hover:bg-port-border/70 text-white rounded flex items-center gap-1.5"
                  title="Select multiple to move, copy, star, or remove"
                >
                  <CheckSquare className="w-3.5 h-3.5" /> Select
                </button>
              </>
            )}
          </div>
        )}
      </div>

      <CollectionPrimaryControl collectionId={id} oneShot={isUnsorted} />

      <MediaBatchImport key={id} collectionId={isUnsorted ? undefined : id} onImported={(item, updated) => {
        // Mutation responses omit GET-only peer locations. Keep those for
        // existing members so remote-only thumbnails do not disappear.
        if (updated) setCollection(previous => ({ ...updated, items: updated.items.map(member => ({
          ...previous?.items.find(existing => existing.kind === member.kind && existing.ref === member.ref),
          ...member,
          ...(member.kind === item.kind && member.ref === item.ref ? { location: 'local' } : {}),
        })) }));
        page.setItems(previous => [item, ...previous.filter(row => !(row.kind === item.kind && row.data.filename === item.data.filename))]);
        page.refresh();
      }} />

      {selectMode && (
        <CollectionSelectToolbar
          items={items}
          hasMore={page.hasMore}
          selected={selected}
          setSelected={setSelected}
          selectedItems={selectedItems}
          isUnsorted={isUnsorted}
          collectionId={collection.id}
          pickerMode={pickerMode}
          setPickerMode={setPickerMode}
          collections={collectionsState === 'ready' ? allCollections : null}
          collectionsError={collectionsError}
          retryCollections={retryCollections}
          bulkBusy={bulkBusy}
          {...bulkActions}
          exitSelectMode={exitSelectMode}
        />
      )}

      {items.length === 0 ? (
        <div className="text-gray-500 text-sm bg-port-card border border-port-border rounded-lg p-6 text-center">
          {isUnsorted
            ? 'Nothing unsorted — every image and video is in at least one collection.'
            : 'This collection is empty. Use the folder icon on any image/video card to add items here.'}
        </div>
      ) : (
        <div className={galleryView ? 'grid grid-cols-2 sm:grid-cols-3 md:grid-cols-5 lg:grid-cols-6 xl:grid-cols-8 gap-1.5' : 'grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-3'}>
          {items.map((item) => {
            const key = item.key;
            const location = locationByKey.get(key);
            const pendingPeerId = item.pendingDelete?.peerId;
            const hostName = pendingPeerId && location?.hostPeerId === pendingPeerId ? location.hostPeerName : null;
            const pendingPeerName = pendingPeerId ? hostName || pendingPeerNames[pendingPeerId] : null;
            const isCover = collection.coverKey === key;
            const isSelected = selected.has(key);
            return (
              <div key={key} className="relative">
                {galleryView ? (
                  <MediaGalleryTile
                    item={item}
                    onPreview={selectMode ? undefined : setPreview}
                    onClick={selectMode ? handleSelectCard : undefined}
                    selected={isSelected}
                    starred={getCardProps(key).starred}
                    onToggleStar={!selectMode ? toggleStar : undefined}
                    onCancelPendingDelete={!selectMode ? cancelPendingDelete : undefined}
                    pendingPeerName={pendingPeerName}
                  />
                ) : (
                  <MediaCard
                    item={item}
                    onPreview={selectMode ? undefined : setPreview}
                    onClick={selectMode ? handleSelectCard : undefined}
                    onRemix={!selectMode ? handleRemix : undefined}
                    onSendToImage={!selectMode && item.kind === 'image' ? handleSendToImage : undefined}
                    onSendToVideo={!selectMode && item.kind === 'image' ? handleSendToVideo : undefined}
                    onContinue={!selectMode && item.kind === 'video' ? handleContinue : undefined}
                    onDelete={!selectMode ? handleDelete : undefined}
                    onCancelPendingDelete={!selectMode ? cancelPendingDelete : undefined}
                    pendingPeerName={pendingPeerName}
                    hideActions={selectMode}
                    selected={isSelected}
                    {...getCardProps(key)}
                    onToggleStar={!selectMode ? toggleStar : undefined}
                    onAnnotate={!selectMode && item.kind === 'image' ? handleAnnotate : undefined}
                  />
                )}
                <LocationBadge entry={location} />
                {!selectMode && !isUnsorted && (
                  <button
                    type="button"
                    onClick={() => handleSetCover(item)}
                    className={`pointer-coarse:min-h-11 pointer-coarse:min-w-11 absolute top-1.5 right-1.5 w-7 h-7 rounded-full flex items-center justify-center border transition-colors ${
                      isCover
                        ? 'bg-port-accent text-white border-port-accent'
                        : 'port-media-overlay port-media-overlay-item text-port-text-muted border-port-border hover:text-port-text'
                    }`}
                    title={isCover ? 'Cover (click to reset to newest)' : 'Set as cover'} aria-label={isCover ? 'Cover (click to reset to newest)' : 'Set as cover'}
                  >
                    <Star className="w-3.5 h-3.5" fill={isCover ? 'currentColor' : 'none'} />
                  </button>
                )}
                {selectMode && isSelected && (
                  <div className="absolute top-1.5 right-1.5 w-7 h-7 rounded-full bg-port-accent text-white border border-port-accent flex items-center justify-center pointer-events-none">
                    <CheckSquare className="w-4 h-4" />
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {page.error && <p role="alert" className="text-port-error">{page.error} <button type="button" onClick={page.retry}>Retry</button></p>}
      {page.hasMore && <button type="button" disabled={page.loading} onClick={page.loadMore} className="w-full min-h-[44px] text-port-accent">{page.loading ? 'Loading…' : `Show more (${page.total - items.length} remaining)`}</button>}

      <MediaPreview
        preview={preview}
        setPreview={setPreview}
        items={items}
        annotations={annotations}
        updateAnnotation={updateAnnotation}
        onPromptSaved={handlePromptSaved}
        onRemix={handleRemix}
        onSendToImage={handleSendToImage}
        onSendToVideo={handleSendToVideo}
        onContinue={(i) => handleContinue(i.raw || i)}
        onClean={(i) => handleClean(i?.raw || i)}
        onRemoveWatermark={(i) => handleRemoveWatermark(i?.raw || i)}
        onDelete={handleDelete}
      />
    </div>
  );
}
