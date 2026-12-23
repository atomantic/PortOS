import { useCallback, useMemo, useState } from 'react';
import SourceWatchDrawer from '../watches/SourceWatchDrawer.jsx';
import useSourceWatches from '../watches/useSourceWatches.js';
import {
  DndContext, DragOverlay, KeyboardSensor, PointerSensor, useSensor, useSensors,
} from '../../../lib/dnd/index.js';
import {
  AlertCircle,
  FileText,
  FolderClosed,
  GitBranch,
  Link2,
  RefreshCw,
  Search,
  X,
} from '../../icons';
import BrailleSpinner from '../../BrailleSpinner';
import InfiniteScrollFooter from '../../ui/InfiniteScrollFooter';
import useIncrementalWindow from '../../../hooks/useIncrementalWindow';
import Banner from '../../ui/Banner';
import ReorderControls, { ReorderLiveRegion, useReorderFeedback } from '../../ui/ReorderControls.jsx';
import BucketBoard from '../links/BucketBoard';
import LinkChip from '../links/LinkChip';
import LinkQuickAddForm from '../links/LinkQuickAddForm';
import LinkCard from '../links/LinkCard';
import useBrainLinksState, { hasScanReport } from '../links/useBrainLinksState';
import { reorderLinksInBucket } from '../links/bucketReorder';
import {
  BUCKET_KIND,
  LINK_KIND,
  LINK_SLOT_KIND,
  linksCollisionDetection,
  linksKeyboardCoordinates,
} from '../links/bucketDnd';

const LINKS_PAGE_SIZE = 40;

export default function LinksTab({ onRefresh }) {
  const [watchSourceId, setWatchSourceId] = useState(null);
  const watchResource = useSourceWatches('link');
  const [activeDrag, setActiveDrag] = useState(null);
  const { announcement, registerControl, announceMove } = useReorderFeedback();

  const {
    links,
    buckets,
    setBuckets,
    loading,
    unavailable,
    retryRead,
    filter,
    setFilter,
    search,
    setSearch,
    query,
    visibleLinks,
    editingId,
    editForm,
    setEditForm,
    confirmingDeleteId,
    setConfirmingDeleteId,
    scanningId,
    studyingId,
    setStudyingId,
    handleLinkCreated,
    handleAssignLink,
    handleMoveLinkToIndex,
    handleAddLinkToBucket,
    handleEdit,
    handleSaveEdit,
    handleCancelEdit,
    handleDelete,
    handleClone,
    handlePull,
    handleOpenFolder,
    handleScan,
    handleReorderBuckets,
    handleBucketDeleted,
    handleRepoStudyQueued,
  } = useBrainLinksState({ onRefresh });

  const linkWindow = useIncrementalWindow(visibleLinks.length, LINKS_PAGE_SIZE, `${filter}\n${query}`);

  const watchSource = links.find((source) => source.id === watchSourceId);

  // --- Drag-and-drop: buckets (reorder) and links (file/reorder into a
  // bucket, from the flat list or from another chip) share ONE DndContext so
  // a link picked up in the list can be dropped straight into a bucket at a
  // specific position. See bucketDnd.js for the coordinate/collision logic.
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: linksKeyboardCoordinates }),
  );

  const handleDragStart = useCallback((event) => {
    setActiveDrag(event.active.data.current || null);
  }, []);

  const handleDragEnd = useCallback((event) => {
    const { active, over } = event;
    setActiveDrag(null);
    if (!over || !active) return;
    const activeData = active.data.current || {};
    const overData = over.data.current || {};
    if (activeData.kind === BUCKET_KIND && overData.kind === BUCKET_KIND) {
      handleReorderBuckets(activeData.bucket?.id, overData.bucketId);
      return;
    }
    if (activeData.kind === LINK_KIND && overData.kind === LINK_SLOT_KIND && activeData.link) {
      handleMoveLinkToIndex(activeData.link, overData.bucketId, overData.index);
    }
  }, [handleReorderBuckets, handleMoveLinkToIndex]);

  const handleDragCancel = useCallback(() => setActiveDrag(null), []);

  const renderBucketReorder = useCallback((bucket, bucketIndex) => {
    if (buckets.length <= 1) return null;
    return (
      <ReorderControls
        itemLabel={`bucket ${bucket.name}`}
        canMoveUp={bucketIndex > 0}
        canMoveDown={bucketIndex < buckets.length - 1}
        onMoveUp={() => {
          const prev = buckets[bucketIndex - 1];
          if (!prev) return;
          handleReorderBuckets(bucket.id, prev.id);
          announceMove(`Moved bucket ${bucket.name} to position ${bucketIndex} of ${buckets.length}.`, `bucket:${bucket.id}`);
        }}
        onMoveDown={() => {
          const next = buckets[bucketIndex + 1];
          if (!next) return;
          handleReorderBuckets(bucket.id, next.id);
          announceMove(`Moved bucket ${bucket.name} to position ${bucketIndex + 2} of ${buckets.length}.`, `bucket:${bucket.id}`);
        }}
        controlRef={registerControl(`bucket:${bucket.id}`)}
        stopPropagation
      />
    );
  }, [buckets, handleReorderBuckets, announceMove, registerControl]);

  const renderChipReorder = useCallback((link, bucket, index, totalInBucket) => {
    const bucketDestinations = [
      ...buckets.map((target) => ({
        id: target.id,
        label: target.name,
        disabled: target.id === bucket.id,
        onSelect: () => {
          handleAssignLink(link, target.id);
          announceMove(`Moved ${link.title} to bucket ${target.name}.`, `chip:${link.id}`);
        },
      })),
      {
        id: 'unfile',
        label: 'Remove from bucket',
        onSelect: () => {
          handleAssignLink(link, null);
          announceMove(`Removed ${link.title} from ${bucket.name}.`);
        },
      },
    ];
    return (
      <ReorderControls
        itemLabel={link.title}
        canMoveUp={index > 0}
        canMoveDown={index < totalInBucket - 1}
        onMoveUp={() => {
          handleMoveLinkToIndex(link, bucket.id, index - 1);
          announceMove(`Moved ${link.title} to position ${index} of ${totalInBucket} in ${bucket.name}.`, `chip:${link.id}`);
        }}
        onMoveDown={() => {
          handleMoveLinkToIndex(link, bucket.id, index + 2);
          announceMove(`Moved ${link.title} to position ${index + 2} of ${totalInBucket} in ${bucket.name}.`, `chip:${link.id}`);
        }}
        destinationsLabel="Move to bucket"
        destinations={bucketDestinations}
        controlRef={registerControl(`chip:${link.id}`)}
        stopPropagation
      />
    );
  }, [buckets, handleAssignLink, handleMoveLinkToIndex, announceMove, registerControl]);

  // The default drag announcements only say "draggable item N" (an id). Name
  // the bucket/link and its destination instead, using the live counts so
  // "position 2 of 5" stays accurate as buckets fill up.
  const dndAccessibility = useMemo(() => {
    const bucketName = (id) => buckets.find((b) => b.id === id)?.name || 'Unfiled';
    const describeBucketTarget = (over) => {
      const bucketId = over?.data?.current?.bucketId;
      if (!bucketId) return null;
      const idx = buckets.findIndex((b) => b.id === bucketId);
      return idx === -1 ? null : `position ${idx + 1} of ${buckets.length}`;
    };
    const describeLinkTarget = (active, over) => {
      const data = over?.data?.current;
      if (!data || data.kind !== LINK_SLOT_KIND) return null;
      const link = active?.data?.current?.link;
      if (!link) return null;
      const { renumbered } = reorderLinksInBucket(links, link, data.bucketId, data.index);
      const finalIndex = renumbered.findIndex((r) => r.id === link.id);
      if (finalIndex === -1) return null;
      return `position ${finalIndex + 1} of ${renumbered.length} in ${bucketName(data.bucketId)}`;
    };
    const itemLabel = (active) => {
      const data = active?.data?.current;
      if (!data) return 'item';
      return data.kind === BUCKET_KIND ? `bucket ${data.bucket?.name || ''}`.trim() : (data.link?.title || 'link');
    };
    const destinationFor = (active, over) => (active?.data?.current?.kind === BUCKET_KIND
      ? describeBucketTarget(over)
      : describeLinkTarget(active, over));
    return {
      announcements: {
        onDragStart: ({ active }) => (active?.data?.current?.kind === BUCKET_KIND
          ? `Picked up ${itemLabel(active)}. Use the arrow keys to choose a new position, Space to drop it there, or Escape to cancel.`
          : `Picked up ${itemLabel(active)}. Use the arrow keys to choose a bucket and position, Space to file it there, or Escape to cancel.`),
        onDragOver: ({ active, over }) => {
          const dest = destinationFor(active, over);
          return dest ? `${itemLabel(active)} is over ${dest}.` : `${itemLabel(active)} is not over a valid destination.`;
        },
        onDragEnd: ({ active, over }) => {
          const dest = destinationFor(active, over);
          return dest ? `Moved ${itemLabel(active)} to ${dest}.` : `${itemLabel(active)} was dropped outside a valid destination and did not move.`;
        },
        onDragCancel: ({ active }) => `Cancelled moving ${itemLabel(active)}. It stayed where it was.`,
      },
      screenReaderInstructions: {
        draggable: 'To move this item, press Space or Enter. While dragging, use the arrow keys to choose a destination, then press Space to drop it there, or Escape to cancel.',
      },
    };
  }, [links, buckets]);

  if (loading) {
    return (
      <div className="flex items-center justify-center h-64">
        <BrailleSpinner text="Loading" />
      </div>
    );
  }

  return (
    <div className="flex flex-col h-full">
      <DndContext
        sensors={sensors}
        collisionDetection={linksCollisionDetection}
        accessibility={dndAccessibility}
        onDragStart={handleDragStart}
        onDragEnd={handleDragEnd}
        onDragCancel={handleDragCancel}
      >
        {unavailable && (
          <Banner
            tone="error"
            icon={AlertCircle}
            title="Links unavailable"
            className="mb-4"
            actions={(
              <button
                type="button"
                onClick={retryRead}
                className="flex items-center gap-1 px-3 py-1.5 min-h-[40px] rounded border border-port-error/40 text-port-error hover:bg-port-error/10 text-xs"
              >
                <RefreshCw size={12} /> Retry
              </button>
            )}
          >
            {links.length > 0 || buckets.length > 0
              ? 'Could not refresh your saved links. The list below may be out of date.'
              : 'Could not load your saved links. This does not mean the collection is empty.'}
          </Banner>
        )}
        <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_minmax(340px,440px)] gap-6 items-start">
          {/* Left column: entry form, filters, and the full link list */}
          <div className="min-w-0 flex flex-col">
            <div className="flex items-center gap-2 mb-3">
              <Link2 size={16} className="text-gray-400 shrink-0" />
              <h2 className="text-sm font-semibold text-gray-300">All Links</h2>
            </div>

            <LinkQuickAddForm onCreated={handleLinkCreated} />

            {/* Filter tabs */}
            <div className="flex gap-2 mb-4 flex-wrap">
              {[
                { id: 'all', label: 'All', count: links.length },
                { id: 'repo', label: 'Repos', icon: GitBranch, count: links.filter((l) => l.isRepo).length },
                { id: 'scanned', label: 'Scan Reports', icon: FileText, count: links.filter(hasScanReport).length },
                { id: 'other', label: 'Other Links', icon: Link2, count: links.filter((l) => !l.isRepo).length },
                { id: 'ungrouped', label: 'Ungrouped', icon: FolderClosed, count: links.filter((l) => !l.bucketId).length },
              ].map((tab) => {
                const Icon = tab.icon;
                const isActive = filter === tab.id;
                return (
                  <button
                    key={tab.id}
                    onClick={() => setFilter(tab.id)}
                    className={`flex items-center gap-2 px-3 py-2 text-sm rounded-lg transition-colors min-h-[40px] ${
                      isActive
                        ? 'bg-port-accent/20 text-port-accent border border-port-accent/30'
                        : 'bg-port-card text-gray-400 hover:text-white border border-port-border'
                    }`}
                  >
                    {Icon && <Icon size={14} />}
                    {tab.label}
                    {tab.count !== undefined && (
                      <span className="text-xs opacity-60">({tab.count})</span>
                    )}
                  </button>
                );
              })}
            </div>

            {/* Search */}
            <div className="relative mb-4">
              <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-500 pointer-events-none" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search links by title, URL, note, description, or tag..."
                aria-label="Search links"
                className="w-full pl-9 pr-9 py-2 bg-port-card border border-port-border rounded-lg text-white text-sm placeholder-gray-500 focus:outline-hidden focus:border-port-accent"
              />
              {search && (
                <button
                  onClick={() => setSearch('')}
                  className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center absolute right-2 top-1/2 -translate-y-1/2 p-1 text-gray-500 hover:text-white transition-colors"
                  title="Clear search"
                  aria-label="Clear search"
                >
                  <X size={14} />
                </button>
              )}
            </div>

            {/* Links list */}
            <div className="space-y-3">
              {visibleLinks.slice(0, linkWindow.count).map((link) => (
                <LinkCard
                  key={link.id}
                  link={link}
                  buckets={buckets}
                  watch={watchResource.watches[link.id]}
                  isEditing={editingId === link.id}
                  editForm={editForm}
                  onEditFormChange={setEditForm}
                  isConfirmingDelete={confirmingDeleteId === link.id}
                  isScanning={scanningId === link.id}
                  isStudying={studyingId === link.id}
                  onOpenWatch={setWatchSourceId}
                  onEdit={handleEdit}
                  onSaveEdit={handleSaveEdit}
                  onCancelEdit={handleCancelEdit}
                  onRequestDelete={setConfirmingDeleteId}
                  onConfirmDelete={handleDelete}
                  onCancelDelete={() => setConfirmingDeleteId(null)}
                  onAssignLink={handleAssignLink}
                  onClone={handleClone}
                  onOpenFolder={handleOpenFolder}
                  onPull={handlePull}
                  onToggleStudy={(id) => setStudyingId((current) => (current === id ? null : id))}
                  onCloseStudy={() => setStudyingId(null)}
                  onRepoStudyQueued={handleRepoStudyQueued}
                  onScan={handleScan}
                />
              ))}

              {linkWindow.remaining > 0 && (
                <InfiniteScrollFooter
                  hasMore
                  onLoadMore={linkWindow.showMore}
                  label={`Show more links (${linkWindow.remaining} remaining)`}
                />
              )}

              {visibleLinks.length === 0 && query && (
                <div className="text-center py-12 text-gray-500">
                  <Search className="w-12 h-12 mx-auto mb-3 opacity-30" />
                  <p>No links match "{search.trim()}".</p>
                  <button
                    onClick={() => setSearch('')}
                    className="text-sm mt-1 text-port-accent hover:underline"
                  >
                    Clear search
                  </button>
                </div>
              )}

              {links.length === 0 && !unavailable && (
                <div className="text-center py-12 text-gray-500">
                  <Link2 className="w-12 h-12 mx-auto mb-3 opacity-30" />
                  <p>No links saved yet.</p>
                  <p className="text-sm mt-1">Paste a URL above to get started.</p>
                </div>
              )}

              {links.length > 0 && visibleLinks.length === 0 && !query && (
                <div className="text-center py-12 text-gray-500">
                  <FolderClosed className="w-12 h-12 mx-auto mb-3 opacity-30" />
                  <p>No links in this view.</p>
                  <button
                    onClick={() => setFilter('all')}
                    className="text-sm mt-1 text-port-accent hover:underline"
                  >
                    Show all links
                  </button>
                </div>
              )}
            </div>
          </div>

          {/* Right column: bucket boards as a vertical grid */}
          <aside className="min-w-0">
            <div className="flex items-center gap-2 mb-3 flex-wrap">
              <FolderClosed size={16} className="text-port-accent shrink-0" />
              <h2 className="text-sm font-semibold text-gray-300">Buckets</h2>
              <span className="text-xs text-gray-500">Group links — drag chips (or use a chip/bucket's grip handle with the keyboard) to reorder or move between buckets.</span>
            </div>
            <BucketBoard
              links={links}
              buckets={buckets}
              setBuckets={setBuckets}
              onAssignLink={handleAssignLink}
              onAddLinkToBucket={handleAddLinkToBucket}
              watches={watchResource.watches}
              onOpenWatch={setWatchSourceId}
              onBucketDeleted={handleBucketDeleted}
              renderBucketReorder={renderBucketReorder}
              renderChipReorder={renderChipReorder}
            />
          </aside>
        </div>
        <DragOverlay>
          {activeDrag?.kind === LINK_KIND && activeDrag.link && (
            <div className="rotate-1 shadow-lg">
              <LinkChip link={activeDrag.link} />
            </div>
          )}
          {activeDrag?.kind === BUCKET_KIND && activeDrag.bucket && (
            <div className="flex items-center gap-2 px-3 py-1.5 rounded bg-port-card border border-port-accent text-sm text-port-accent shadow-lg">
              {activeDrag.bucket.icon && <span className="text-base leading-none">{activeDrag.bucket.icon}</span>}
              {activeDrag.bucket.name}
            </div>
          )}
        </DragOverlay>
        {watchSource && (
          <SourceWatchDrawer
            key={watchSource.id}
            source={watchSource}
            type="link"
            resource={watchResource}
            onClose={() => setWatchSourceId((current) => (current === watchSource.id ? null : current))}
          />
        )}
        <ReorderLiveRegion announcement={announcement} />
      </DndContext>
    </div>
  );
}
