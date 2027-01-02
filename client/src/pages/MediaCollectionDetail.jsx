import CollectionPromptAnalysis from '../components/media/CollectionPromptAnalysis.jsx';
import CollectionPrimaryControl from '../components/media/CollectionPrimaryControl';
import MediaBatchImport from '../components/media/MediaBatchImport';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useParams, BackLink, Link } from '../lib/router/index.js';
import { ArrowLeft, Cloud, CloudOff, CheckSquare, DatabaseZap, HardDrive, HardDriveDownload, ImageUp, Inbox, LayoutGrid, Lock, Pencil, Search } from '../components/icons';
import PageSkeleton from '../components/ui/PageSkeleton';
import PageHeader from '../components/PageHeader';
import toast from '../components/ui/Toast';
import ListLoadError from '../components/ui/ListLoadError';
import LoadFailedState from '../components/ui/LoadFailedState';
import OverflowMenu from '../components/ui/OverflowMenu';
import TabPills from '../components/ui/TabPills';
import MediaJobsQueue from '../components/media/MediaJobsQueue';
import MediaLibraryGrid from '../components/media/MediaLibraryGrid';
import MediaPreview from '../components/media/MediaPreview';
import VideoUpscaleDrawer from '../components/media/VideoUpscaleDrawer';
import CollectionSelectToolbar from '../components/media/CollectionSelectToolbar';
import { normalizeMediaRow } from '../components/media/normalize';
import { useMediaAnnotations } from '../hooks/useMediaAnnotations';
import { ITEM_KINDS } from '../../../server/lib/mediaItemKey.js';
import { useAsyncAction } from '../hooks/useAsyncAction';
import useGalleryPreviewResolver from '../hooks/useGalleryPreviewResolver';
import { UNSORTED_ID, buildUnsortedCollection } from '../lib/unsorted';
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
import useMediaLibraryActions from '../hooks/useMediaLibraryActions';
import useHydratedPreviewRoute from '../hooks/useHydratedPreviewRoute';
import { GALLERY_KINDS, galleryRowKey, useGalleryPage } from '../hooks/useGalleryPage';
import useListResource from '../hooks/useListResource';
import useCoalescedRead from '../hooks/useCoalescedRead';
import useMounted from '../hooks/useMounted';
import useRangePick from '../hooks/useRangePick';
import { safeReadStorage, safeWriteStorage } from '../lib/safeStorage';
import useRecordTitle from '../hooks/useRecordTitle.js';
import useUrlParams from '../hooks/useUrlParams';
import useSwapFocus from '../hooks/useSwapFocus.js';

const COLLECTION_GALLERY_KEY = 'portos:mediaCollectionGalleryView';
const GALLERY_DENSITY = { gridClassName: 'grid-cols-2 sm:grid-cols-3 md:grid-cols-5 lg:grid-cols-6 xl:grid-cols-8', gap: 6 };

const loadCollections = () => listMediaCollectionSummaries({}, { silent: true });

// Mutation responses omit GET-only peer locations. Keep those for existing
// members so remote-only thumbnails do not disappear.
const keepLocations = (previous, updated) => ({ ...updated, items: updated.items.map(member => ({
  ...previous?.items.find(existing => existing.kind === member.kind && existing.ref === member.ref),
  ...member,
})) });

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
  const isUnsorted = id === UNSORTED_ID;
  const [collection, setCollection] = useState(null);
  const applyUpdate = useCallback(updated => setCollection(previous => keepLocations(previous, updated)), []);
  useRecordTitle(collection?.name);
  // Full collections list — fetched once for the bulk move/copy picker so it
  // doesn't pay a per-mount listMediaCollectionSummaries() round-trip when opened.
  // Already loaded for the unsorted view as part of buildUnsortedCollection().
  const collectionsResource = useListResource(loadCollections);
  const {
    items: allCollections, state: collectionsState, error: collectionsError, retry: retryCollections,
  } = collectionsResource;
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(null);
  const [editingName, setEditingName] = useState(false);
  const renameRef = useSwapFocus(editingName);
  const [nameDraft, setNameDraft] = useState('');
  // Preview state is URL-driven (`?preview=<filename>`) — see `usePreviewRoute`
  // call below, declared after `items` so the resolver can match against it.
  const [selectMode, setSelectMode] = useState(false);
  const selectRef = useSwapFocus(selectMode);
  const [picked, setSelected] = useState(new Map());
  const [galleryView, setGalleryView] = useState(() => safeReadStorage(COLLECTION_GALLERY_KEY) === '1');
  const [storageOpen, setStorageOpen] = useState(false);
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
  const { annotations, toggleStar, updateAnnotation, updateAnnotationsBulk, getCardProps } = useMediaAnnotations({ kinds: ITEM_KINDS });

  // Compact rows (#8292): the full record is read when a card is opened or handed to a generator.
  // `summary` adds the count of each kind.
  const [searchParams, updateParams] = useUrlParams();
  const kindParam = searchParams.get('kind');
  const kind = GALLERY_KINDS.some(option => option.id === kindParam) ? kindParam : 'all';
  const page = useGalleryPage({ collectionId: id, kind, compact: true, summary: true }, { media: true, preserveLoadedOnRefresh: true });
  const refresh = useCallback(async () => {
    setLoading(true);
    page.refresh();
    retryCollections();
    const c = await (isUnsorted
      ? Promise.resolve(buildUnsortedCollection([], [], []))
      : getMediaCollection(id, { silent: true }).catch(err => { toast.error(err.message || 'Collection not found'); setLoadError(err); return null; }));
    // A failed read keeps the collection that is already on screen.
    if (c) setCollection(c);
    setLoading(false);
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
      .map(item => ({ kind: 'image', data: { filename: item.ref, prompt: '', pendingDelete: item.pendingDelete } }));
    return remoteStubs.length ? [...page.items, ...remoteStubs] : page.items;
  }, [page.items, collection, isUnsorted]);
  // An import or a derived copy joins the page before the reread, whatever its kind.
  const isMember = useCallback(row => (kind === 'all' || row.kind === kind) && (isUnsorted || locationByKey.has(galleryRowKey(row))), [kind, isUnsorted, locationByKey]);
  const items = useMemo(() => galleryRows.filter(isMember).map(normalizeMediaRow), [galleryRows, isMember]);
  const lastPagedRow = page.items.findLast(isMember);
  // The page drops its counts and total when the kind changes. Keeping the last counts holds the header and
  // the filter in place while the next items load.
  const lastCounts = useRef(null);
  if (page.counts) lastCounts.current = page.counts;
  const counts = lastCounts.current;
  const switchingKind = page.loading && page.total === null && counts !== null;
  const stubCount = galleryRows.length - page.items.length;
  const countOf = { all: counts && counts.all + stubCount, image: counts && counts.image + stubCount, video: counts?.video };
  const itemCount = countOf.all ?? page.total;
  // A bulk action must not reach items that the filter hides, however the filter changed and whenever a
  // failed action hands its items back.
  const selected = useMemo(
    () => (kind === 'all' ? picked : new Map([...picked].filter(([, item]) => item.kind === kind))),
    [picked, kind],
  );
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
  const [preview, setPreview] = useHydratedPreviewRoute(items, { resolveItem: resolvePreview });
  const [reveal, setReveal] = useState(null);
  const revealCard = useCallback(key => setReveal({ key }), []);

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
      applyUpdate(updated);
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
      applyUpdate(updated);
      toast.success(next ? 'Cover updated' : 'Cover reset to newest');
    }
  };

  // Per-card trash deletes the underlying file (matches MediaHistory). To
  // unfile an item from a single collection without deleting it, the user
  // either un-checks the current collection via **Add to collection**, or selects
  // it in select-mode and uses the bulk "Remove" action.
  const isRemoteImage = useCallback(item => item.kind === 'image' && locationByKey.get(item.key)?.location === 'remote', [locationByKey]);
  const actions = useMediaLibraryActions({
    page,
    items,
    notifyOnDelete: true,
    // The collection member supplies the pending marker for a peer-only image stub.
    onPending: useCallback((item, pendingDelete) => {
      if (isRemoteImage(item)) setCollection(current => current && ({
        ...current,
        items: current.items.map(member => member.kind === 'image' && member.ref === item.filename ? { ...member, pendingDelete: pendingDelete ?? undefined } : member),
      }));
    }, [isRemoteImage]),
    // Removing only the indexed row would immediately recreate the hosted stub.
    onRemoved: useCallback((item) => {
      if (isRemoteImage(item)) setCollection(current => current && ({
        ...current,
        items: current.items.filter(member => member.kind !== 'image' || member.ref !== item.filename),
      }));
    }, [isRemoteImage]),
    // The server files a clean, watermark-free or film-look copy into its
    // source's collections, so this add usually answers ERR_DUPLICATE; either
    // way the copy is a member now and shows without waiting for the reread.
    onDerived: useCallback(async ({ kind, data }) => {
      if (isUnsorted || !collection) return;
      const ref = kind === 'image' ? data.filename : data.id;
      const updated = await addMediaCollectionItem(collection.id, { kind, ref }, { silent: true }).catch(() => null);
      setCollection(current => updated ? keepLocations(current, updated) : current && !current.items.some(member => member.kind === kind && member.ref === ref)
        ? { ...current, items: [...current.items, { kind, ref, addedAt: new Date().toISOString() }] } : current);
      if (!updated) rereadCollection();
    }, [isUnsorted, collection, rereadCollection]),
  });

  // Keep selected records across page resets so partial moves remain retryable.
  const toggleSelect = useRangePick(items, setSelected, selectMode);
  const exitSelectMode = () => { setSelectMode(false); setSelected(new Map()); setPickerMode(null); };
  const selectedItems = useMemo(
    () => [...selected.values()].map(item => items.find(current => current.key === item.key) || item),
    [items, selected],
  );

  const { bulkBusy, ...bulkActions } = useCollectionBulkActions({
    collection, setCollection: applyUpdate, selectedItems, setSelected, updateAnnotationsBulk, isUnsorted,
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

  if (loading || (page.loading && page.total === null && page.items.length === 0 && !counts)) {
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
    <div className="text-center text-sm">
      {loadError?.status === 404
        ? <LoadFailedState title="This collection no longer exists." />
        : <LoadFailedState title="Could not load the collection" hint={loadError?.message} onRetry={refresh} />}
      <BackLink to="/media/collections" className="inline-flex items-center text-port-accent hover:underline pointer-coarse:min-h-11">← Back to collections</BackLink>
    </div>
  );

  const renderTitle = () => {
    if (isUnsorted) return collection.name;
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
        <span className="inline-flex items-center gap-2" title={lockMsg}>
          <span className="min-w-0 wrap-anywhere">{collection.name}</span>
          <Lock className="w-4 h-4 shrink-0 text-port-text-muted" aria-hidden="true" />
          <span className="sr-only">{lockMsg}</span>
        </span>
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
          if (e.key === 'Escape') setEditingName(false);
        }}
        maxLength={80}
        aria-label="Collection name"
        className="text-base sm:text-lg font-bold bg-port-card border border-port-border rounded px-2 py-0.5 text-port-text focus:outline-hidden focus:border-port-accent"
      />
    );
    return (
      <button ref={renameRef} type="button" onClick={() => { setNameDraft(collection.name); setEditingName(true); }} className="hover:text-port-accent max-w-full inline-flex items-center gap-2 pointer-coarse:min-h-11">
        <span className="min-w-0 wrap-anywhere">{collection.name}</span>
        <Pencil className="w-4 h-4 shrink-0 text-port-text-muted" />
      </button>
    );
  };

  const emptyMessage = kind !== 'all'
    ? `No ${isUnsorted ? `unsorted ${kind}s` : `${kind}s in this collection`}.`
    : isUnsorted
      ? 'Nothing unsorted — every image and video is in at least one collection.'
      : 'This collection is empty. In the Library, open the ··· menu of an image or video and choose Add to collection.';

  return (
    <div ref={pageFocusRef} tabIndex={-1} role="region" aria-label="Media collection" className="space-y-4">
      <PageHeader
        leading={
          <BackLink to="/media/collections" className="text-port-text-muted hover:text-port-text pointer-coarse:min-h-11 pointer-coarse:min-w-11 inline-flex items-center justify-center" title="Back" aria-label="Back">
            <ArrowLeft className="w-5 h-5" />
          </BackLink>
        }
        icon={isUnsorted ? Inbox : undefined}
        title={renderTitle()}
        subtitle={
          <span className="inline-flex items-center gap-2">
            <span>{itemCount ?? '—'} item{itemCount === 1 ? '' : 's'}</span>
            {remoteKeys.length > 0 && (
              <span className="text-port-accent inline-flex items-center gap-1" title="Hosted by a peer and streamed on demand — not stored on this machine">
                <Cloud className="w-3.5 h-3.5" /> {remoteKeys.length} on peer
              </span>
            )}
          </span>
        }
        actions={!selectMode ? (
          <>
            {isUnsorted && kind !== 'video' && (
              <button
                type="button"
                onClick={runPullPrompts}
                disabled={pullingPrompts || unsortedImageFilenames.length === 0}
                className="port-studio-btn port-btn-tint px-2.5 py-1 text-xs whitespace-nowrap rounded flex items-center gap-1.5 disabled:opacity-40"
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
                className="port-studio-btn port-btn-tint px-2.5 py-1 text-xs rounded flex items-center gap-1.5 disabled:opacity-40"
                title="Download the peer-hosted items so they are stored on this machine"
              >
                <HardDriveDownload className="w-3.5 h-3.5" />
                {localizing ? 'Copying…' : `Copy ${remoteKeys.length} to this machine`}
              </button>
            )}
            {(items.length > 0 || switchingKind) && (
              <>
                <button
                  type="button"
                  aria-pressed={galleryView}
                  onClick={toggleGalleryView}
                  className={`min-h-[44px] pointer-fine:sm:min-h-0 px-2.5 py-1 text-xs rounded border flex items-center gap-1.5 ${
                    galleryView
                      ? 'bg-port-accent/20 border-port-accent text-port-accent'
                      : 'border-port-border bg-port-card hover:bg-port-border/50 text-port-text-muted hover:text-port-text'
                  }`}
                  title={galleryView ? 'Show card metadata and actions' : 'Hide metadata and show full-bleed thumbnail grid'}
                >
                  <LayoutGrid className="w-3.5 h-3.5" /> Gallery
                </button>
                <button
                  ref={selectRef}
                  type="button"
                  onClick={() => setSelectMode(true)}
                  className="min-h-[44px] pointer-fine:sm:min-h-0 px-2.5 py-1 text-xs bg-port-border hover:bg-port-border/70 text-port-text rounded flex items-center gap-1.5"
                  title="Select multiple to move, copy, star, or remove. Shift-click selects a range"
                >
                  <CheckSquare className="w-3.5 h-3.5" /> Select
                </button>
                <Link
                  to={`/media/history?collection=${encodeURIComponent(id)}${kind === 'all' ? '' : `&kind=${kind}`}`}
                  className="min-h-[44px] pointer-fine:sm:min-h-0 px-2.5 py-1 text-xs bg-port-border hover:bg-port-border/70 text-port-text rounded flex items-center gap-1.5"
                  title="Search this collection in Media History"
                >
                  <Search className="w-3.5 h-3.5" /> Search
                </Link>
              </>
            )}
            <OverflowMenu
              label="Collection actions"
              items={[{ id: 'storage', label: 'Storage', icon: HardDrive, checked: storageOpen, onSelect: () => setStorageOpen((open) => !open) }]}
            />
          </>
        ) : undefined}
      />

      {(countOf.all > 0 || kind !== 'all') && (
        <TabPills
          variant="filter"
          size="sm"
          ariaLabel="Show"
          tabs={GALLERY_KINDS.map(option => ({ ...option, count: countOf[option.id] }))}
          activeTab={kind}
          onChange={next => updateParams({ kind: next === 'all' ? null : next }, { replace: true })}
          className="w-fit"
        />
      )}

      <CollectionPrimaryControl collectionId={id} oneShot={isUnsorted} open={storageOpen} />

      <MediaBatchImport key={id} collectionId={isUnsorted ? undefined : id} onImported={(item, updated) => {
        if (updated) setCollection(previous => {
          const next = keepLocations(previous, updated);
          return { ...next, items: next.items.map(member => member.kind === item.kind && member.ref === item.ref ? { ...member, location: 'local' } : member) };
        });
        page.setItems(previous => [item, ...previous.filter(row => !(row.kind === item.kind && row.data.filename === item.data.filename))]);
        page.refresh();
      }} />

      {!isUnsorted && <CollectionPromptAnalysis collectionId={id} onProgress={page.refresh} />}

      <MediaJobsQueue kind="video-upscale" allowClearFailed hideWhenEmpty practiceOffer />
      <MediaJobsQueue kind="video-erase" allowClearFailed hideWhenEmpty practiceOffer />

      {selectMode && (
        <CollectionSelectToolbar
          ref={selectRef}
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

      {items.length === 0 && page.error ? (
        <ListLoadError what="the items" error={{ message: page.error }} onRetry={page.retry} />
      ) : items.length === 0 && switchingKind ? (
        <PageSkeleton header="none" label="Loading media" layout="grid" cards={10} gridColsClass={GALLERY_DENSITY.gridClassName} />
      ) : items.length === 0 ? (
        <div className="text-port-text-muted text-sm bg-port-card border border-port-border rounded-lg p-6 text-center">
          {emptyMessage}
        </div>
      ) : (
        <MediaLibraryGrid
          items={items}
          page={page}
          actions={actions}
          galleryView={galleryView}
          density={GALLERY_DENSITY}
          selecting={selectMode}
          reveal={reveal}
          onPreview={setPreview}
          getCardProps={getCardProps}
          onToggleStar={toggleStar}
          itemProps={(item) => {
            const pendingPeerId = item.pendingDelete?.peerId;
            const location = locationByKey.get(item.key);
            const hostName = pendingPeerId && location?.hostPeerId === pendingPeerId ? location.hostPeerName : null;
            return {
              onClick: selectMode ? toggleSelect : undefined,
              selected: selected.has(item.key),
              marksHidden: true,
              canAnalyzePrompt: isUnsorted || location?.location === 'local' || location?.location == null,
              cornerControl: selectMode || !isUnsorted,
              ...(hostName ? { pendingPeerName: hostName } : {}),
            };
          }}
          renderOverlay={(item) => {
            const isCover = collection.coverKey === item.key;
            return <>
              <LocationBadge entry={locationByKey.get(item.key)} />
              {!selectMode && !isUnsorted && (
                <button
                  type="button"
                  onClick={() => handleSetCover(item)}
                  className={`pointer-coarse:min-h-11 pointer-coarse:min-w-11 absolute top-1.5 right-1.5 w-7 h-7 rounded-full flex items-center justify-center border transition-colors ${
                    isCover
                      ? 'bg-port-accent text-port-on-accent border-port-accent'
                      : 'port-media-overlay port-media-overlay-item text-port-text-muted border-port-border hover:text-port-text'
                  }`}
                  title={isCover ? 'Cover (click to reset to newest)' : 'Set as cover'} aria-label={isCover ? 'Cover (click to reset to newest)' : 'Set as cover'}
                >
                  <ImageUp className="w-3.5 h-3.5" />
                </button>
              )}
              {selectMode && selected.has(item.key) && (
                <div className="absolute top-1.5 right-1.5 w-7 h-7 rounded-full bg-port-accent text-port-on-accent border border-port-accent flex items-center justify-center pointer-events-none">
                  <CheckSquare className="w-4 h-4" />
                </div>
              )}
            </>;
          }}
        />
      )}

      <MediaPreview
        preview={preview}
        setPreview={setPreview}
        items={items}
        paging={{ ...page, lastPagedKey: lastPagedRow && galleryRowKey(lastPagedRow) }}
        onClosedAt={revealCard}
        annotations={annotations}
        updateAnnotation={updateAnnotation}
        {...actions.previewActions}
      />
      <VideoUpscaleDrawer {...actions.upscaleDrawer} />
    </div>
  );
}
