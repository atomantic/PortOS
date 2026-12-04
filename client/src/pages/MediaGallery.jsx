/**
 * Media Gallery — full-bleed visual grid of generated images and video
 * thumbnails with all card metadata and action rows hidden so the whole
 * viewport is dedicated to browsing output. Clicking any tile opens
 * MediaPreview where full metadata and actions live.
 */

import { useCallback, useMemo, useState } from 'react';
import { Link } from '../lib/router/index.js';
import { Search, X } from '../components/icons';
import PageSkeleton from '../components/ui/PageSkeleton';
import InfiniteScrollFooter from '../components/ui/InfiniteScrollFooter';
import MediaGalleryTile from '../components/media/MediaGalleryTile';
import MediaHistoryGrid from '../components/media/MediaHistoryGrid';
import MediaPreview from '../components/media/MediaPreview';
import FavoritesFilterChip from '../components/media/FavoritesFilterChip';
import RatingFilterChips from '../components/media/RatingFilterChips';
import { normalizeImage, normalizeMediaRow } from '../components/media/normalize';
import { useMediaCompletionRefresh } from '../hooks/useMediaCompletionRefresh';
import { useMediaAnnotations } from '../hooks/useMediaAnnotations';
import { useMediaDelete } from '../hooks/useMediaDelete';
import { useMediaHideToggle } from '../hooks/useMediaHideToggle';
import useMediaPreviewActions from '../hooks/useMediaPreviewActions';
import useHydratedPreviewRoute from '../hooks/useHydratedPreviewRoute';
import { useGalleryPage } from '../hooks/useGalleryPage';
import useListResource from '../hooks/useListResource';
import { listMediaCollections } from '../services/apiImageVideo.js';
import { safeReadStorage, safeWriteStorage } from '../lib/safeStorage';

const DENSITY_STORAGE_KEY = 'portos:mediaGalleryDensity';

const FILTERS = [
  { id: 'all', label: 'All' },
  { id: 'image', label: 'Images' },
  { id: 'video', label: 'Videos' },
];

const DENSITIES = [
  { id: 'compact', label: 'S', title: 'Compact tiles (more per row)', gridClassName: 'grid-cols-3 sm:grid-cols-4 md:grid-cols-6 lg:grid-cols-8', gap: 6 },
  { id: 'medium', label: 'M', title: 'Medium tiles', gridClassName: 'grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6', gap: 8 },
  { id: 'large', label: 'L', title: 'Large tiles', gridClassName: 'grid-cols-2 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4', gap: 10 },
];

const loadCollections = () => listMediaCollections({ silent: true });

function readInitialDensity() {
  const saved = safeReadStorage(DENSITY_STORAGE_KEY);
  return DENSITIES.some((d) => d.id === saved) ? saved : 'medium';
}

export default function MediaGallery() {
  const [filter, setFilter] = useState('all');
  const [query, setQuery] = useState('');
  const [collectionId, setCollectionId] = useState('');
  const [favoritesOnly, setFavoritesOnly] = useState(false);
  const [ratingFilter, setRatingFilter] = useState(null);
  const [densityId, setDensityId] = useState(readInitialDensity);

  const density = DENSITIES.find((d) => d.id === densityId) || DENSITIES[1];
  const handleDensityChange = useCallback((id) => {
    setDensityId(id);
    safeWriteStorage(DENSITY_STORAGE_KEY, id);
  }, []);

  const collectionsResource = useListResource(loadCollections);
  const collections = useMemo(
    () => [...collectionsResource.items].sort((a, b) => (a.name || '').localeCompare(b.name || '')),
    [collectionsResource.items],
  );

  const { annotations, updateAnnotation: saveAnnotation, getCardProps } = useMediaAnnotations();
  const [annotationSaves, setAnnotationSaves] = useState(0);
  const updateAnnotation = useCallback(async (...args) => {
    setAnnotationSaves((n) => n + 1);
    return saveAnnotation(...args).finally(() => setAnnotationSaves((n) => n - 1));
  }, [saveAnnotation]);
  const toggleStar = useCallback(
    (item) => item?.key && updateAnnotation(item.key, { starred: !annotations[item.key]?.starred }),
    [annotations, updateAnnotation],
  );
  const annotationRevision = favoritesOnly || ratingFilter
    ? JSON.stringify(Object.entries(annotations).map(([key, value]) => [key, value.starred, value.rating, value.updatedAt]).sort())
    : '';

  const page = useGalleryPage({
    kind: filter,
    q: query,
    collectionId: collectionId || undefined,
    starred: favoritesOnly,
    rating: ratingFilter || undefined,
    summary: true,
    hidden: false,
    compact: true,
  }, {
    media: true,
    preserveLoadedOnRefresh: true,
    revision: annotationRevision,
    paused: (favoritesOnly || !!ratingFilter) && annotationSaves > 0,
  });

  const { loading, counts, refresh } = page;
  const items = useMemo(() => page.items.map(normalizeMediaRow), [page.items]);
  const setItems = useCallback((updater) => page.setItems((previous) => {
    const normalized = previous.map(normalizeMediaRow);
    const next = typeof updater === 'function' ? updater(normalized) : updater;
    return next.map((item) => ({ kind: item.kind, data: { ...item.raw, prompt: item.prompt } }));
  }), [page.setItems]);

  const [preview, setPreview] = useHydratedPreviewRoute(items);
  useMediaCompletionRefresh({ onImageCompleted: refresh, onVideoCompleted: refresh });

  const removeFromPage = useCallback((item) => {
    setItems((all) => all.filter((entry) => entry.key !== item.key));
    page.setTotal((total) => Math.max(0, total - 1));
    refresh();
  }, [setItems, page.setTotal, refresh]);

  const { deleteItem: handleDelete, cancelPendingDelete, pendingPeerNames } = useMediaDelete({
    rows: items,
    onPending: useCallback((item, pendingDelete) => setItems((all) => all.map((entry) => {
      if (entry.key !== item.key) return entry;
      const { pendingDelete: _previous, ...raw } = entry.raw;
      return { ...entry, pendingDelete, raw: pendingDelete ? { ...raw, pendingDelete } : raw };
    })), [setItems]),
    onRemoved: removeFromPage,
  });

  const handleToggleHidden = useMediaHideToggle(useCallback((item, hidden) => {
    if (hidden) removeFromPage(item);
  }, [removeFromPage]));

  const handlePromptSaved = useCallback((item, prompt) => {
    setItems((all) => all.map((current) => (current.key === item.key ? { ...current, prompt } : current)));
    refresh();
  }, [setItems, refresh]);

  const handleCleanComplete = useCallback((cleaned) => {
    const normalized = normalizeImage(cleaned);
    setItems((prev) => [normalized, ...prev.filter((x) => x.key !== normalized.key)]);
    refresh();
  }, [setItems, refresh]);

  const {
    handleRemix,
    handleSendToImage,
    handleSendToVideo,
    handleSendTo3d,
    handleContinue,
    handleClean,
    handleRemoveWatermark,
    handleFilmLookComplete,
  } = useMediaPreviewActions({ onCleanComplete: handleCleanComplete });

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2 flex-1 min-w-[200px]">
          <div className="relative flex-1 max-w-sm">
            <Search className="absolute left-2 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-gray-500 pointer-events-none" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              aria-label="Search media gallery"
              placeholder="Search prompt, model, character, place…"
              className="w-full pl-7 pr-7 py-1 bg-port-bg border border-port-border rounded text-xs text-white placeholder-gray-500 focus:outline-none focus:border-port-accent"
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery('')}
                className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center absolute right-1 top-1/2 -translate-y-1/2 p-0.5 text-gray-500 hover:text-white"
                title="Clear search"
                aria-label="Clear search"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
          {collections.length > 0 && (
            <select
              aria-label="Filter by collection"
              value={collectionId}
              onChange={(e) => setCollectionId(e.target.value)}
              className="min-h-[44px] pointer-fine:sm:min-h-0 max-w-[220px] rounded-lg border border-port-border bg-port-card px-2.5 py-1 text-xs text-port-text truncate"
            >
              <option value="">All media</option>
              {collections.map((c) => (
                <option key={c.id} value={c.id}>{c.name}</option>
              ))}
            </select>
          )}
        </div>

        <div className="flex items-center gap-1 flex-wrap text-xs">
          {FILTERS.map((f) => (
            <button
              key={f.id}
              type="button"
              onClick={() => setFilter(f.id)}
              className={`min-h-[44px] pointer-fine:sm:min-h-0 px-2.5 py-1 rounded-full border ${
                filter === f.id
                  ? 'bg-port-accent/20 border-port-accent text-port-accent'
                  : 'border-port-border text-gray-400 hover:text-white hover:bg-port-border/50'
              }`}
            >
              {f.label} <span className="opacity-60">{counts?.[f.id] ?? '—'}</span>
            </button>
          ))}
          <FavoritesFilterChip active={favoritesOnly} onToggle={() => setFavoritesOnly((v) => !v)} size="md" />
          <RatingFilterChips value={ratingFilter} onChange={setRatingFilter} />
          <div role="group" aria-label="Grid density" className="inline-flex items-center rounded-lg border border-port-border overflow-hidden">
            {DENSITIES.map((d) => (
              <button
                key={d.id}
                type="button"
                aria-pressed={densityId === d.id}
                title={d.title}
                onClick={() => handleDensityChange(d.id)}
                className={`min-h-[44px] min-w-[36px] pointer-fine:sm:min-h-0 pointer-fine:sm:min-w-[28px] px-2 py-1 text-xs font-medium transition-colors ${
                  densityId === d.id
                    ? 'bg-port-accent/25 text-port-accent'
                    : 'bg-port-card text-gray-400 hover:text-white hover:bg-port-border/50'
                }`}
              >
                {d.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {page.error && items.length === 0 && (
        <p role="alert" className="text-port-error">
          {page.error}{' '}
          <button type="button" onClick={page.retry} className="underline">Retry</button>
        </p>
      )}

      {loading && items.length === 0 ? (
        <PageSkeleton
          header="none"
          label="Loading media gallery"
          layout="grid"
          cards={18}
          gridColsClass={density.gridClassName}
        />
      ) : items.length === 0 ? (
        <div className="bg-port-card border border-port-border rounded-xl p-8 text-center text-gray-500 text-sm">
          {query.trim()
            ? <>No matches for <span className="text-gray-300">"{query}"</span>. <button type="button" onClick={() => setQuery('')} className="text-port-accent hover:underline">Clear search</button></>
            : collectionId
              ? 'No matching media in this collection.'
              : filter === 'video'
                ? <>No videos yet. <Link to="/media/video" className="text-port-accent hover:underline">Generate one →</Link></>
                : filter === 'image'
                  ? <>No images yet. <Link to="/media/image" className="text-port-accent hover:underline">Generate one →</Link></>
                  : <>Nothing here yet. Try <Link to="/media/image" className="text-port-accent hover:underline">Image</Link> or <Link to="/media/video" className="text-port-accent hover:underline">Video</Link>.</>}
        </div>
      ) : (
        <>
          <MediaHistoryGrid
            items={items}
            gridClassName={density.gridClassName}
            gap={density.gap}
            estimateExtra={0}
          >
            {(it) => (
              <MediaGalleryTile
                key={it.key}
                item={it}
                onPreview={setPreview}
                starred={getCardProps(it.key).starred}
                onToggleStar={toggleStar}
                onCancelPendingDelete={cancelPendingDelete}
                pendingPeerName={it.pendingDelete?.peerId ? pendingPeerNames[it.pendingDelete.peerId] : null}
              />
            )}
          </MediaHistoryGrid>
          <InfiniteScrollFooter
            hasMore={page.hasMore}
            loading={loading}
            error={page.error}
            onLoadMore={page.error ? page.retry : page.loadMore}
            autoLoad
            label={`Show more (${page.total - items.length} remaining)`}
          />
        </>
      )}

      <MediaPreview
        preview={preview}
        setPreview={setPreview}
        items={items}
        annotations={annotations}
        updateAnnotation={updateAnnotation}
        onPromptSaved={handlePromptSaved}
        onPosterSaved={(item, result) => setItems((all) => all.map((current) => (current.key === item.key
          ? { ...current, raw: { ...current.raw, thumbnail: result.thumbnail, posterSec: result.posterSec } } : current)))}
        onRemix={handleRemix}
        onSendToImage={handleSendToImage}
        onSendToVideo={handleSendToVideo}
        onSendTo3d={handleSendTo3d}
        onContinue={handleContinue}
        onClean={(item) => handleClean(item?.raw)}
        onRemoveWatermark={(item) => handleRemoveWatermark(item?.raw)}
        onFilmLookComplete={handleFilmLookComplete}
        onDelete={handleDelete}
        onToggleHidden={handleToggleHidden}
      />
    </div>
  );
}
