/**
 * Media History — unified timeline of generated images + videos with filter
 * chips, ffmpeg stitching (videos only), Remix for images and videos,
 * Send-to-Video for images, and "continue from last frame" piping back
 * into Video Gen.
 *
 * Also serves /media/gallery: the same list with the Gallery view on, shown as
 * a full-bleed tile grid with the History-only tools (stitch, verify, hosting,
 * import) hidden so the viewport is dedicated to browsing.
 */

import { useState, useId, useCallback, useEffect, useMemo, useRef } from 'react';
import { Link, useNavigate } from '../lib/router/index.js';
import { CheckSquare, Combine, EyeOff, ShieldCheck, HardDrive, LayoutGrid, Upload, RefreshCw, Columns, History as HistoryIcon } from '../components/icons';
import MediaBatchImport from '../components/media/MediaBatchImport';
import CollectionFilterSelect from '../components/media/CollectionFilterSelect';
import MediaCompareDialog from '../components/media/MediaCompareDialog';
import { comparablePair } from '../lib/mediaSettingsDiff';
import FilePickerButton from '../components/ui/FilePickerButton';
import Banner from '../components/ui/Banner';
import SearchField from '../components/ui/SearchField';
import UrlDateInput from '../components/ui/UrlDateInput';
import useUrlParams from '../hooks/useUrlParams';
import { UPLOAD_IMAGE_ACCEPT, validateImageFile } from '../lib/fileUpload';
import PageSkeleton from '../components/ui/PageSkeleton';
import toast from '../components/ui/Toast';
import MediaLibraryGrid from '../components/media/MediaLibraryGrid';
import MediaPreview from '../components/media/MediaPreview';
import UnusedMediaBar from '../components/media/unused/UnusedMediaBar';
import UnusedTileMarks from '../components/media/unused/UnusedTileMarks';
import VideoUpscaleDrawer from '../components/media/VideoUpscaleDrawer';
import MediaJobsQueue from '../components/media/MediaJobsQueue';
import FavoritesFilterChip from '../components/media/FavoritesFilterChip';
import RatingFilterChips from '../components/media/RatingFilterChips';
import BatchVerificationBar from '../components/media/BatchVerificationBar';
import CollectionSelectToolbar from '../components/media/CollectionSelectToolbar';
import useCollectionBulkActions from '../components/media/useCollectionBulkActions';
import CollectionPrimaryControl, { SHARED_MEDIA_ID } from '../components/media/CollectionPrimaryControl';
import useMediaCollectionList from '../hooks/useMediaCollectionList';
import useBatchImageVerification from '../hooks/useBatchImageVerification';
import { DEFAULT_VERIFICATION_PROFILE } from '../lib/imageVerificationProfiles';
import { normalizeMediaRow } from '../components/media/normalize';
import { useMediaCompletionRefresh } from '../hooks/useMediaCompletionRefresh';
import { useMediaAnnotations } from '../hooks/useMediaAnnotations';
import useMediaLibraryActions from '../hooks/useMediaLibraryActions';
import useHydratedPreviewRoute from '../hooks/useHydratedPreviewRoute';
import ListLoadError from '../components/ui/ListLoadError';
import { useGalleryPage } from '../hooks/useGalleryPage';
import { subscribeSocketEvent, subscribeSocketReconcile, useSocketEvent } from '../hooks/useSocketEvent';
import useKeepFocusPlace from '../hooks/useKeepFocusPlace';
import useMounted from '../hooks/useMounted';
import useRangePick from '../hooks/useRangePick';
import useUnusedMedia from '../hooks/useUnusedMedia';
import { useStickyTopOffset } from '../hooks/useStickyTopOffset';
import { formatDateShort, localDateKey, plural } from '../lib/formatters';
import { UNSORTED_ID } from '../lib/unsorted';
import { getMediaJob } from '../services/apiMediaJobs';
import { stitchVideos, uploadGalleryImage } from '../services/apiImageVideo.js';
import { safeReadStorage, safeWriteStorage } from '../lib/safeStorage';

const HISTORY_GALLERY_KEY = 'portos:mediaHistoryGalleryView';
const DENSITY_STORAGE_KEY = 'portos:mediaGalleryDensity';

const DENSITIES = [
  { id: 'compact', label: 'S', title: 'Compact tiles (more per row)', gridClassName: 'grid-cols-3 sm:grid-cols-4 md:grid-cols-6 lg:grid-cols-8', gap: 6 },
  { id: 'medium', label: 'M', title: 'Medium tiles', gridClassName: 'grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6', gap: 8 },
  { id: 'large', label: 'L', title: 'Large tiles', gridClassName: 'grid-cols-2 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4', gap: 10 },
];

function readInitialDensity() {
  const saved = safeReadStorage(DENSITY_STORAGE_KEY);
  return DENSITIES.some((d) => d.id === saved) ? saved : 'medium';
}

// Match the binary thresholds used by the Media History size badges.
const VIDEO_SIZE_FILTERS = [
  [25 * 1024 ** 2, '25 MB'], [100 * 1024 ** 2, '100 MB'], [500 * 1024 ** 2, '500 MB'],
  [1024 ** 3, '1 GB'], [5 * 1024 ** 3, '5 GB'],
];

const FILTERS = [
  { id: 'all', label: 'All' },
  { id: 'image', label: 'Images' },
  { id: 'video', label: 'Videos' },
];

// The start of the day after `until` in local time, or undefined unless it is a real YYYY-MM-DD day.
// setHours, not + 24 h: a day on which the clock changes is longer or shorter.
function startOfNextDay(until) {
  const day = new Date(`${until}T00:00`);
  if (Number.isNaN(day.getTime()) || localDateKey(day) !== until) return undefined;
  day.setHours(24, 0, 0, 0);
  return day.toISOString();
}

const UNUSED = ['unused', 'replaced', 'unlinked'];

function announceCleanup({ deleted, elsewhere, skipped, failed, stopped }) {
  const notes = [
    elsewhere && `${plural(elsewhere, 'file')} kept because another machine owns ${elsewhere === 1 ? 'it' : 'them'}. Clean up there`,
    skipped && `${plural(skipped, 'file')} kept because something uses ${skipped === 1 ? 'it' : 'them'} now`,
    failed && `${plural(failed, 'file')} could not be deleted`,
    stopped && 'stopped before the rest',
  ].filter(Boolean);
  if (deleted) toast.success(`Moved ${plural(deleted, 'file')} to the Trash. Empty it to free the space.`);
  if (notes.length) (failed ? toast.error : toast)(`${notes.join('; ')}.`);
}

// Leaves the bar when it is turned off with nothing hidden, so the keyboard has to keep its place there.
function HiddenFilterChip({ active, total, onToggle }) {
  const ref = useKeepFocusPlace();
  return (
    <button
      ref={ref}
      type="button"
      aria-pressed={active}
      title="Show only what Hide took out of this page"
      onClick={onToggle}
      className={`flex items-center gap-1 min-h-[44px] pointer-fine:sm:min-h-0 px-2.5 py-1 rounded-full border ${
        active
          ? 'bg-port-accent/20 border-port-accent text-port-accent'
          : 'border-port-border text-port-text-muted hover:text-port-text hover:bg-port-border/50'
      }`}
    >
      <EyeOff className="w-3 h-3" aria-hidden="true" /> Hidden ({total ?? '—'})
    </button>
  );
}

// Clear filters and Show hidden take the empty list away with them.
function EmptyList({ children }) {
  return <div ref={useKeepFocusPlace()} className="bg-port-card border border-port-border rounded-xl p-8 text-center text-port-text-muted text-sm">{children}</div>;
}

export default function MediaHistory() {
  const stitchBarRef = useStickyTopOffset();
  const compareBarRef = useStickyTopOffset();
  const navigate = useNavigate();
  const [searchParams, updateParams] = useUrlParams();
  const viewParam = searchParams.get('view');
  const kind = searchParams.get('kind');
  const filter = FILTERS.some(f => f.id === kind) ? kind : 'all';
  // Keep the location current even when navigation beats the existing 250ms
  // request debounce in useGalleryPage.
  const query = searchParams.get('q') || '';
  const minBytes = searchParams.get('minBytes');
  const videoSizeOverBytes = filter === 'video' && VIDEO_SIZE_FILTERS.some(([bytes]) => String(bytes) === minBytes) ? minBytes : '';
  const collectionList = useMediaCollectionList(searchParams.get('collection') || '');
  const { collections, collectionId } = collectionList;
  const favoritesOnly = searchParams.get('fav') === '1';
  const localOnly = searchParams.get('local') === '1';
  const rating = searchParams.get('rating');
  const ratingFilter = rating === 'good' || rating === 'bad' ? rating : null;
  const useParam = searchParams.get('use');
  const use = UNUSED.includes(useParam) ? useParam : undefined;
  const project = (use && searchParams.get('project')) || undefined;
  // The cleanup list holds visible files only.
  const hiddenOnly = !use && searchParams.get('hidden') === '1';
  const until = searchParams.get('until') || '';
  const before = startOfNextDay(until);
  const hasOtherFilters = filter !== 'all' || Boolean(use || hiddenOnly || query || collectionId || favoritesOnly || localOnly || ratingFilter || videoSizeOverBytes);
  const hasFilters = hasOtherFilters || Boolean(before);
  // The filters that a narrow screen folds away.
  const foldedFilters = [favoritesOnly, hiddenOnly, localOnly, use, ratingFilter, videoSizeOverBytes, before].filter(Boolean).length;
  const setFilters = patch => updateParams(patch, { replace: true });
  const setQuery = value => setFilters({ q: value });
  const [stitchMode, setStitchMode] = useState(false);
  const [showHosting, setShowHosting] = useState(false);
  // `?view=gallery` (including redirects from /media/gallery) opens Grid mode;
  // `?view=timeline` opens Cards; otherwise restore the stored preference.
  const [galleryView, setGalleryView] = useState(() => (
    viewParam === 'gallery' ? true
      : viewParam === 'timeline' ? false
        : safeReadStorage(HISTORY_GALLERY_KEY) === '1'
  ));
  useEffect(() => {
    if (viewParam === 'gallery') setGalleryView(true);
    else if (viewParam === 'timeline') setGalleryView(false);
  }, [viewParam]);
  const pageLabel = galleryView ? 'media gallery' : 'media history';
  const [densityId, setDensityId] = useState(readInitialDensity);
  const density = DENSITIES.find((d) => d.id === densityId) || DENSITIES[1];
  const handleDensityChange = useCallback((id) => {
    setDensityId(id);
    safeWriteStorage(DENSITY_STORAGE_KEY, id);
  }, []);
  // History-only tools are shown with Cards and hidden in full-bleed Grid mode.
  const showTools = !galleryView;
  const [showFiltersAndTools, setShowFiltersAndTools] = useState(false);
  const filtersAndToolsId = useId();
  const untilId = useId();
  const [selected, setSelected] = useState([]); // video ids
  const [compareMode, setCompareMode] = useState(false);
  const [comparePickedItems, setComparePickedItems] = useState([]); // picked media items, in pick order
  const [comparing, setComparing] = useState(false);
  const [stitching, setStitching] = useState(false);
  const stitchToggleRef = useRef(null);
  const compareToggleRef = useRef(null);
  const [selectMode, setSelectMode] = useState(false);
  const [bulkSelected, setBulkSelected] = useState(() => new Map()); // picked media items by key, for the bulk bar
  const [pickerMode, setPickerMode] = useState(null);
  const selectToggleRef = useRef(null);
  const returningBulkFocus = useRef(false);
  const [galleryUploading, setGalleryUploading] = useState(false);
  // Stitch job ids still running server-side; the toast waits for the job's own
  // terminal event rather than the enqueue response (#13000). The button frees
  // at enqueue: a repeat POST of the same ids returns the live job server-side.
  const stitchJobsRef = useRef(new Set());
  const mounted = useMounted();
  const { annotations, updateAnnotation: saveAnnotation, updateAnnotationsBulk: saveAnnotations, getCardProps } = useMediaAnnotations();
  const [annotationSaves, setAnnotationSaves] = useState(0);
  const countSave = useCallback(async (save) => {
    setAnnotationSaves(n => n + 1);
    return save().finally(() => setAnnotationSaves(n => n - 1));
  }, []);
  const updateAnnotation = useCallback((...args) => countSave(() => saveAnnotation(...args)), [countSave, saveAnnotation]);
  const updateAnnotationsBulk = useCallback((...args) => countSave(() => saveAnnotations(...args)), [countSave, saveAnnotations]);
  const toggleStar = useCallback(item => item?.key && updateAnnotation(item.key, { starred: !annotations[item.key]?.starred }), [annotations, updateAnnotation]);
  const annotationRevision = favoritesOnly || ratingFilter ? JSON.stringify(Object.entries(annotations).map(([key, value]) => [key, value.starred, value.rating, value.updatedAt]).sort()) : '';
  // Visible rows only, as compact cards (#8292): the full record — prompt,
  // negative prompt, settings — is read when a card is opened or handed to a
  // generator, never for the whole page. Search and counts stay server-side
  // over the full metadata.
  const galleryFilters = {
    kind: filter, q: query, collectionId: collectionId || undefined, starred: favoritesOnly, localOnly: localOnly || undefined,
    rating: ratingFilter || undefined, videoSizeOverBytes: videoSizeOverBytes ? Number(videoSizeOverBytes) : undefined,
    summary: true, hidden: hiddenOnly, compact: true, use, project, before,
  };
  // A new file joins the list on screen only when no filter could leave it out.
  const listsNew = newKind => (filter === 'all' || filter === newKind)
    && !use && !hiddenOnly && !query && !collectionId && !favoritesOnly && !ratingFilter && !videoSizeOverBytes && !before;
  const page = useGalleryPage(galleryFilters, { media: true, preserveLoadedOnRefresh: true, revision: annotationRevision, paused: (favoritesOnly || !!ratingFilter) && annotationSaves > 0 });
  const { loading, counts, refresh } = page;
  // For an empty list only.
  const onlyHiddenMatch = !use && !hiddenOnly && page.hiddenTotal > 0;
  const items = useMemo(() => page.items.map(normalizeMediaRow), [page.items]);
  const dropPick = useCallback((item) => {
    setComparePickedItems((picks) => picks.filter((pick) => pick.key !== item.key));
    setBulkSelected((picks) => new Map([...picks].filter(([key]) => key !== item.key)));
  }, []);
  // A new image copy cannot match a video-size filter, is neither unused nor hidden, and is made now.
  const actions = useMediaLibraryActions({ page, items, listsHidden: hiddenOnly, prependDerived: !videoSizeOverBytes && !use && !hiddenOnly && !before, onRemoved: dropPick });
  const cleanup = useUnusedMedia({ filters: galleryFilters, page, annotations, onDeleted: announceCleanup });
  const [preview, setPreview, previewMissing] = useHydratedPreviewRoute(items);
  const [reveal, setReveal] = useState(null);
  const revealCard = useCallback(key => setReveal({ key }), []);
  useMediaCompletionRefresh({ onImageCompleted: refresh, onVideoCompleted: refresh, refreshOnHolderChange: localOnly });

  useSocketEvent('media-collection:changed', (event) => {
    // Unsorted holds what no collection has, so any change applies to it.
    if (collectionId && (collectionId === UNSORTED_ID || event?.id === collectionId)) refresh();
  });

  const toggleComparePick = useCallback((item) => {
    setComparePickedItems((picks) => picks.some((pick) => pick.key === item.key) ? picks.filter((pick) => pick.key !== item.key) : [...picks, item]);
  }, []);
  const exitCompare = useCallback(() => {
    setCompareMode(false);
    setComparePickedItems([]);
    setComparing(false);
  }, []);
  // A pick stays in the pair when search or a filter takes its row off screen: the kept item stands in for it.
  // Deletion removes it (dropPick); hiding does not.
  const comparePicks = useMemo(
    () => comparePickedItems.map((pick) => items.find((it) => it.key === pick.key) ?? pick),
    [comparePickedItems, items],
  );
  const comparePair = comparablePair(comparePicks);

  const toggleSelect = useCallback((videoId) => {
    setSelected((s) => s.includes(videoId) ? s.filter((x) => x !== videoId) : [...s, videoId]);
  }, []);

  const [verifyMode, setVerifyMode] = useState(false);
  // Picking files for another job has its own bar.
  const cleaningUp = Boolean(use) && !stitchMode && !verifyMode && !compareMode && !selectMode;
  const [verifyProfile, setVerifyProfile] = useState(DEFAULT_VERIFICATION_PROFILE);
  const verification = useBatchImageVerification({
    onVerified: (filename, result) => actions.updateRow({ key: `image:${filename}` }, data => ({ ...data, verification: result })),
    onSettled: refresh,
  });
  const { selected: selectedVerify, setSelected: setSelectedVerify, toggle: toggleSelectVerify } = verification;

  const handleCancelVerify = () => {
    verification.cancel();
    setVerifyMode(false);
  };

  const toggleBulkPick = useRangePick(items, setBulkSelected, selectMode);
  const bulkItems = useMemo(
    () => [...bulkSelected.values()].map((pick) => items.find((it) => it.key === pick.key) ?? pick),
    [bulkSelected, items],
  );
  const exitSelect = () => {
    setSelectMode(false);
    setBulkSelected(new Map());
    setPickerMode(null);
  };
  const { bulkBusy, ...bulkActions } = useCollectionBulkActions({
    selectedItems: bulkItems, setSelected: setBulkSelected, updateAnnotationsBulk,
    pickerMode, setPickerMode, returningBulkFocus, exitSelectMode: exitSelect, refreshPage: refresh,
  });
  // Leaving by a tool button also stops a running verification: its bar with Cancel goes away.
  const leaveSelect = () => {
    if (bulkActions.verifying) bulkActions.cancelVerify();
    exitSelect();
  };
  // The bar's buttons are disabled while an action runs, and the bar goes away when it succeeds.
  useEffect(() => {
    if (bulkBusy || !returningBulkFocus.current) return;
    returningBulkFocus.current = false;
    if (document.activeElement === document.body) selectToggleRef.current?.focus({ preventScroll: true });
  }, [bulkBusy]);

  const setLibraryView = useCallback((nextGallery) => {
    safeWriteStorage(HISTORY_GALLERY_KEY, nextGallery ? '1' : '0');
    setGalleryView(nextGallery);
    if (nextGallery) {
      setStitchMode(false);
      setSelected([]);
      exitCompare();
      if (verifyMode) handleCancelVerify();
    }
    updateParams({ view: nextGallery ? 'gallery' : null }, { replace: true });
  }, [exitCompare, handleCancelVerify, updateParams, verifyMode]);

  const visibleImages = useMemo(() => items.filter((it) => it.kind === 'image' && it.filename), [items]);

  const handleSelectAllImages = () => {
    setSelectedVerify(visibleImages.map((it) => it.filename));
  };

  const handleClearVerifySelection = () => {
    setSelectedVerify([]);
  };

  const settleStitch = useCallback((id, error = null) => {
    if (!stitchJobsRef.current.delete(id)) return false;
    if (error) toast.error(error);
    else {
      // Search and filters can hide the new video, so the toast opens it over the list as it stands.
      toast.success(({ id: toastId }) => (
        <span className="flex items-center gap-3">
          Stitched videos
          <button
            type="button"
            className="port-btn port-btn-secondary"
            onClick={() => {
              const params = new URLSearchParams(window.location.pathname === '/media/history' ? window.location.search : '');
              params.set('preview', `video:${id}`);
              navigate(`/media/history?${params}`);
              toast.dismiss(toastId);
            }}
          >
            Open
          </button>
        </span>
      ), { duration: 10000 });
    }
    return true;
  }, [navigate]);

  const recheckStitch = useCallback(async (jobId) => {
    const current = await getMediaJob(jobId).catch(() => null);
    if (!mounted.current) return;
    if (!current?.status && stitchJobsRef.current.has(jobId)) {
      toast('Stitch status unknown — check media history');
    } else if (current?.status === 'completed' && settleStitch(jobId)) refresh();
    else if (current?.status === 'failed' || current?.status === 'canceled') {
      settleStitch(jobId, current.error || (current.status === 'canceled' ? 'Stitch canceled' : 'Stitch failed'));
    }
  }, [mounted, refresh, settleStitch]);

  useEffect(() => {
    const onCompleted = (event) => settleStitch(event?.generationId);
    const onFailed = (event) => settleStitch(event?.generationId, event?.error || 'Stitch failed');
    const onReconnect = () => { for (const id of stitchJobsRef.current) void recheckStitch(id); };
    const stopGenCompleted = subscribeSocketEvent('video-gen:completed', onCompleted);
    const stopGenFailed = subscribeSocketEvent('video-gen:failed', onFailed);
    const stopGenCanceled = subscribeSocketEvent('video-gen:canceled', (event) => settleStitch(event?.generationId, 'Stitch canceled'));
    const stopReconcile = subscribeSocketReconcile(onReconnect);
    return () => {
      stopGenCompleted();
      stopGenFailed();
      stopGenCanceled();
      stopReconcile();
    };
  }, [recheckStitch, settleStitch]);

  const handleStitch = async () => {
    if (selected.length < 2) return;
    setStitching(true);
    try {
      const { job } = await stitchVideos(selected, { silent: true });
      if (!mounted.current) return;
      stitchJobsRef.current.add(job.jobId);
      setStitching(false);
      toast('Stitch queued — it lands in history when it finishes');
      setStitchMode(false);
      setSelected([]);
      // Subscribe before this one-shot read: a terminal event can beat the POST
      // acknowledgement, or arrive during the read. The id set settles once.
      await recheckStitch(job.jobId);
    } catch (err) {
      if (!mounted.current) return;
      setStitching(false);
      toast.error(err.message || 'Stitch failed');
    }
  };

  const handleGalleryUpload = async (event) => {
    const picked = Array.from(event.target.files || []);
    if (!picked.length || galleryUploading) return;
    setGalleryUploading(true);
    let uploadedCount = 0;
    let lastError = null;
    for (const file of picked) {
      const invalid = validateImageFile(file);
      if (invalid) { lastError = invalid; continue; }
      const saved = await uploadGalleryImage(file, { silent: true }).catch((err) => {
        lastError = err?.message || 'Upload failed';
        return null;
      });
      if (!mounted.current) return;
      if (saved?.filename) {
        uploadedCount += 1;
        const row = { kind: 'image', data: { ...saved, filename: saved.filename, path: saved.path } };
        if (listsNew('image')) {
          page.setItems((previous) => [row, ...previous.filter((it) => !(it.kind === 'image' && it.data.filename === saved.filename))]);
        }
      }
    }
    if (!mounted.current) return;
    setGalleryUploading(false);
    if (uploadedCount > 0) {
      refresh();
      toast.success(uploadedCount === 1 ? 'Uploaded image to gallery' : `Uploaded ${uploadedCount} images to gallery`);
    }
    if (lastError) toast.error(lastError);
  };

  return (
    <div className="space-y-4">
      {previewMissing && (
        <Banner align="center" actions={<button type="button" className="port-btn port-btn-secondary" onClick={() => setPreview(null)}>Dismiss</button>}>
          This item is no longer in the media library.
        </Banner>
      )}
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2 flex-wrap w-full sm:w-auto sm:flex-1 sm:min-w-[200px]">
          <SearchField
            label={`Search ${pageLabel}`}
            value={query}
            onChange={setQuery}
            placeholder="Search prompt, model, character, place…"
            className="min-w-0 sm:flex-1 sm:max-w-md"
          />
          <CollectionFilterSelect
            collections={collections}
            value={collectionId}
            onChange={(id) => setFilters({ collection: id })}
            className="sm:w-auto sm:max-w-[220px]"
          />
        </div>
        <div className="flex items-center gap-1 flex-wrap text-xs">
          {FILTERS.map((f) => (
            <button
              key={f.id}
              type="button"
              aria-pressed={filter === f.id}
              onClick={() => {
                setFilters({ kind: f.id === 'all' ? null : f.id, minBytes: f.id === 'video' ? videoSizeOverBytes : null });
              }}
              className={`min-h-[44px] pointer-fine:sm:min-h-0 px-2.5 py-1 rounded-full border ${
                filter === f.id
                  ? 'bg-port-accent/20 border-port-accent text-port-accent'
                  : 'border-port-border text-gray-400 hover:text-white hover:bg-port-border/50'
              }`}
            >
              {f.label} <span className={filter === f.id ? '' : 'text-gray-400'}>{counts?.[f.id] ?? '—'}</span>
            </button>
          ))}
        </div>
        <button
          type="button"
          aria-expanded={showFiltersAndTools}
          aria-controls={filtersAndToolsId}
          onClick={() => setShowFiltersAndTools((value) => !value)}
          className={`min-h-11 rounded border px-2 text-xs sm:hidden ${foldedFilters ? 'border-port-accent text-port-accent' : 'border-port-border text-port-text-muted hover:text-port-text'}`}
        >
          Filters &amp; tools{foldedFilters > 0 && ` (${foldedFilters})`}
        </button>
        <div id={filtersAndToolsId} className={`${showFiltersAndTools ? 'flex' : 'hidden'} flex-wrap items-center gap-1 text-xs sm:flex`}>
          <FavoritesFilterChip active={favoritesOnly} onToggle={() => setFilters({ fav: favoritesOnly ? null : '1' })} size="md" />
          {!use && (hiddenOnly || page.hiddenTotal > 0) && (
            <HiddenFilterChip active={hiddenOnly} total={hiddenOnly ? page.total : page.hiddenTotal} onToggle={() => setFilters({ hidden: hiddenOnly ? null : '1' })} />
          )}
          <button
            type="button"
            aria-pressed={localOnly}
            onClick={() => setFilters({ local: localOnly ? null : '1' })}
            className={`min-h-[44px] pointer-fine:sm:min-h-0 px-2.5 py-1 rounded-full border ${
              localOnly
                ? 'bg-port-accent/20 border-port-accent text-port-accent'
                : 'border-port-border text-gray-400 hover:text-white hover:bg-port-border/50'
            }`}
          >
            On this machine
          </button>
          <button
            type="button"
            aria-pressed={Boolean(use)}
            title="Files no project uses, such as earlier takes, to look through and delete"
            onClick={() => setFilters({ use: use ? null : 'unused', project: null, hidden: null })}
            className={`min-h-[44px] pointer-fine:sm:min-h-0 px-2.5 py-1 rounded-full border ${
              use
                ? 'bg-port-accent/20 border-port-accent text-port-accent'
                : 'border-port-border text-port-text-muted hover:text-port-text hover:bg-port-border/50'
            }`}
          >
            Unused
          </button>
          <RatingFilterChips value={ratingFilter} onChange={value => setFilters({ rating: value })} />
          <select
            aria-label="Video file size"
            title="Filter by original video size on this machine"
            value={videoSizeOverBytes}
            onChange={event => {
              const value = event.target.value;
              setFilters(value ? { minBytes: value, kind: 'video' } : { minBytes: null });
            }}
            className="min-h-[44px] pointer-fine:sm:min-h-0 rounded-lg border border-port-border bg-port-card px-2.5 py-1 text-port-text"
          >
            <option value="">Any video size</option>
            {VIDEO_SIZE_FILTERS.map(([bytes, label]) => <option key={bytes} value={bytes}>Over {label}</option>)}
          </select>
          <label htmlFor={untilId} className="flex min-h-[44px] pointer-fine:sm:min-h-0 items-center gap-1.5 text-port-text-muted">
            Made on or before
            <UrlDateInput
              id={untilId}
              value={until}
              onCommit={value => setFilters({ until: value })}
              className="min-h-[44px] pointer-fine:sm:min-h-0 rounded-lg border border-port-border bg-port-card px-2.5 py-1 text-port-text"
            />
          </label>
          {galleryView && (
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
          )}
          {!showTools && (
            <FilePickerButton
              multiple
              accept={UPLOAD_IMAGE_ACCEPT}
              disabled={galleryUploading}
              onChange={handleGalleryUpload}
              title="Upload images to your gallery"
              className="flex min-h-[44px] pointer-fine:sm:min-h-0 items-center gap-1.5 px-2 py-1 text-xs text-gray-300 hover:text-white border border-port-border rounded hover:bg-port-border/50 disabled:opacity-50"
            >
              {galleryUploading
                ? <><RefreshCw className="w-3.5 h-3.5 animate-spin" /> Uploading…</>
                : <><Upload className="w-3.5 h-3.5" /> Upload</>}
            </FilePickerButton>
          )}
          {showTools && (
            <>
          <button
            type="button"
            aria-pressed={verifyMode}
            onClick={() => {
              if (verifyMode) handleCancelVerify();
              else {
                setVerifyMode(true);
                setStitchMode(false);
                exitCompare();
                leaveSelect();
              }
            }}
            className={`flex min-h-[44px] pointer-fine:sm:min-h-0 items-center gap-1.5 px-2 py-1 text-xs rounded border ${
              verifyMode
                ? 'bg-port-accent text-port-on-accent border-port-accent'
                : 'border-port-border text-gray-300 hover:text-white hover:bg-port-border/50'
            }`}
          >
            <ShieldCheck className="w-3.5 h-3.5" /> {verifyMode ? `Cancel Verify (${selectedVerify.length})` : 'Verify Images'}
          </button>
          <button
            ref={stitchToggleRef}
            type="button"
            aria-pressed={stitchMode}
            onClick={() => {
              setStitchMode((m) => !m);
              setSelected([]);
              exitCompare();
              leaveSelect();
              if (verifyMode) handleCancelVerify();
            }}
            className={`flex min-h-[44px] pointer-fine:sm:min-h-0 items-center gap-1.5 px-2 py-1 text-xs rounded border ${
              stitchMode
                ? 'bg-port-accent text-port-on-accent border-port-accent'
                : 'border-port-border text-gray-300 hover:text-white hover:bg-port-border/50'
            }`}
          >
            <Combine className="w-3.5 h-3.5" /> {stitchMode ? `Cancel (${selected.length})` : 'Stitch'}
          </button>
          <button
            ref={compareToggleRef}
            type="button"
            aria-pressed={compareMode}
            onClick={() => {
              if (compareMode) { exitCompare(); return; }
              setCompareMode(true);
              setStitchMode(false);
              setSelected([]);
              leaveSelect();
              if (verifyMode) handleCancelVerify();
            }}
            className={`flex min-h-[44px] pointer-fine:sm:min-h-0 items-center gap-1.5 px-2 py-1 text-xs rounded border ${
              compareMode
                ? 'bg-port-accent text-port-on-accent border-port-accent'
                : 'border-port-border text-gray-300 hover:text-white hover:bg-port-border/50'
            }`}
          >
            <Columns className="w-3.5 h-3.5" /> {compareMode ? `Cancel Compare (${comparePicks.length})` : 'Select to compare'}
          </button>
            </>
          )}
          <button
            ref={selectToggleRef}
            type="button"
            aria-pressed={selectMode}
            title="Select several items to star, share, add to a collection or verify. Shift-click selects a range"
            onClick={() => {
              if (selectMode) { leaveSelect(); return; }
              setSelectMode(true);
              setStitchMode(false);
              setSelected([]);
              exitCompare();
              if (verifyMode) handleCancelVerify();
            }}
            className={`flex min-h-[44px] pointer-fine:sm:min-h-0 items-center gap-1.5 px-2 py-1 text-xs rounded border ${
              selectMode
                ? 'bg-port-accent text-port-on-accent border-port-accent'
                : 'border-port-border text-port-text-muted hover:text-port-text hover:bg-port-border/50'
            }`}
          >
            <CheckSquare className="w-3.5 h-3.5" /> {selectMode ? `Cancel Select (${bulkSelected.size})` : 'Select'}
          </button>
          <div role="group" aria-label="Library view" className="min-h-[44px] pointer-fine:sm:min-h-0 inline-flex items-center rounded-lg border border-port-border overflow-hidden">
            <button
              type="button"
              aria-pressed={!galleryView}
              onClick={() => setLibraryView(false)}
              title="Cards with details and tools"
              className={`flex min-h-[44px] pointer-fine:sm:min-h-0 items-center gap-1 px-2 py-1 text-xs font-medium transition-colors ${
                !galleryView
                  ? 'bg-port-accent/25 text-port-accent'
                  : 'bg-port-card text-gray-400 hover:text-white hover:bg-port-border/50'
              }`}
            >
              <HistoryIcon className="w-3.5 h-3.5" /> Cards
            </button>
            <button
              type="button"
              aria-pressed={galleryView}
              onClick={() => setLibraryView(true)}
              title="Full-bleed Gallery grid view"
              className={`flex min-h-[44px] pointer-fine:sm:min-h-0 items-center gap-1 px-2 py-1 text-xs font-medium transition-colors ${
                galleryView
                  ? 'bg-port-accent/25 text-port-accent'
                  : 'bg-port-card text-gray-400 hover:text-white hover:bg-port-border/50'
              }`}
            >
              <LayoutGrid className="w-3.5 h-3.5" /> Grid
            </button>
          </div>
          {showTools && (
            <>
          <button
            type="button"
            aria-expanded={showHosting}
            onClick={() => setShowHosting((v) => !v)}
            className={`flex min-h-[44px] pointer-fine:sm:min-h-0 items-center gap-1.5 px-2 py-1 text-xs rounded border ${
              showHosting
                ? 'bg-port-accent/20 border-port-accent text-port-accent'
                : 'border-port-border text-gray-300 hover:text-white hover:bg-port-border/50'
            }`}
          >
            <HardDrive className="w-3.5 h-3.5" /> Hosting
          </button>
            </>
          )}
        </div>
      </div>

      {cleaningUp && <UnusedMediaBar use={use} project={project ?? ''} onChange={setFilters} cleanup={cleanup} />}

      {/* The selection bars stay in view while the grid scrolls, so the button that finishes a selection is always reachable. */}
      {showTools && stitchMode && (
        <div ref={stitchBarRef} className="sticky top-0 z-30 flex flex-wrap items-center gap-2 rounded-lg border border-port-border bg-port-card px-3 py-2 text-xs">
          <span role="status">{selected.length < 2 ? `${selected.length} selected. Pick at least two videos to stitch` : `${selected.length} selected`}</span>
          {selected.length >= 2 && (
            <button type="button" className="port-btn port-btn-primary" onClick={handleStitch} disabled={stitching}>
              {stitching ? 'Stitching…' : `Stitch ${selected.length}`}
            </button>
          )}
          <button type="button" className="port-btn port-btn-secondary" onClick={() => { stitchToggleRef.current?.focus({ preventScroll: true }); setStitchMode(false); setSelected([]); }}>Cancel</button>
        </div>
      )}

      {showTools && compareMode && (
        <div ref={compareBarRef} className="sticky top-0 z-30 flex flex-wrap items-center gap-2 rounded-lg border border-port-border bg-port-card px-3 py-2 text-xs">
          <span role="status">{comparePair ? 'Two selected' : comparePicks.length === 2 ? 'Pick two of the same kind (images or videos) to compare' : 'Pick two images or two videos to compare'}</span>
          {comparePair && <button type="button" className="port-btn port-btn-primary" onClick={() => setComparing(true)}>Compare</button>}
          <button type="button" className="port-btn port-btn-secondary" onClick={() => { compareToggleRef.current?.focus({ preventScroll: true }); exitCompare(); }}>Cancel</button>
        </div>
      )}

      {selectMode && (
        <CollectionSelectToolbar
          items={items}
          hasMore={page.hasMore}
          selected={bulkSelected}
          setSelected={setBulkSelected}
          selectedItems={bulkItems}
          pickerMode={pickerMode}
          setPickerMode={setPickerMode}
          collections={collectionList.state === 'ready' ? collections : null}
          collectionsError={collectionList.error}
          retryCollections={collectionList.retry}
          bulkBusy={bulkBusy}
          {...bulkActions}
          exitSelectMode={() => { selectToggleRef.current?.focus({ preventScroll: true }); exitSelect(); }}
        />
      )}

      {showTools && showHosting && <CollectionPrimaryControl collectionId={SHARED_MEDIA_ID} oneShot />}

      {showTools && verifyMode && (
        <BatchVerificationBar
          selectedCount={selectedVerify.length}
          totalImages={visibleImages.length}
          onSelectAll={handleSelectAllImages}
          onClearSelection={handleClearVerifySelection}
          onRunBatchVerify={verification.run}
          isVerifying={verification.verifying}
          progress={verification.progress}
          onCancel={handleCancelVerify}
          selectedProfile={verifyProfile}
          onProfileChange={setVerifyProfile}
        />
      )}

      {showTools && <MediaBatchImport onImported={item => {
        if (listsNew(item.kind)) {
          page.setItems(previous => [item, ...previous.filter(row => !(row.kind === item.kind && row.data.filename === item.data.filename))]);
        }
        refresh();
      }} />}

      <MediaJobsQueue kind="video-upscale" allowClearFailed hideWhenEmpty practiceOffer />
      <MediaJobsQueue kind="video-erase" allowClearFailed hideWhenEmpty practiceOffer />

      {loading && items.length === 0 ? (
        <PageSkeleton header="none" label="Loading media" layout="grid" cards={galleryView ? 18 : 10} gridColsClass={galleryView ? density.gridClassName : 'grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5'} />
      ) : items.length === 0 && page.error ? (
        <ListLoadError what={pageLabel} error={{ message: page.error }} onRetry={page.retry} />
      ) : items.length === 0 ? (
        <EmptyList>
          {onlyHiddenMatch
            ? 'Everything that matches is hidden.'
            : before
            ? <>{query.trim() ? <>No matches for <span className="text-port-text">"{query}"</span> were</> : hasOtherFilters ? 'Nothing that matches was' : 'Nothing was'} made on or before {formatDateShort(until)}.</>
            : query.trim()
            ? <>No matches for <span className="text-gray-300">"{query}"</span>.</>
            : use
              ? 'No unused files here.'
            : hiddenOnly
              ? 'No matching hidden media.'
            : collectionId === UNSORTED_ID
              ? 'No matching unsorted media.'
            : collectionId
              ? 'No matching media in this collection.'
            : videoSizeOverBytes
              ? 'No videos on this machine match this size filter.'
              : localOnly
              ? 'No matching media on this machine.'
              : favoritesOnly || ratingFilter
              ? 'No matching media.'
              : filter === 'video'
              ? <>No videos yet. <Link to="/media/video" className="text-port-accent hover:underline">Generate one →</Link></>
              : filter === 'image'
                ? <>No images yet. <Link to="/media/image" className="text-port-accent hover:underline">Generate one →</Link></>
                : <>Nothing here yet. Try <Link to="/media/image" className="text-port-accent hover:underline">Image</Link> or <Link to="/media/video" className="text-port-accent hover:underline">Video</Link>.</>}
          {onlyHiddenMatch && (
            <button type="button" onClick={() => setFilters({ hidden: '1' })} className="block mx-auto mt-3 port-btn port-btn-secondary">
              Show hidden ({page.hiddenTotal})
            </button>
          )}
          {hasFilters && (
            <button
              type="button"
              onClick={() => setFilters({ q: null, kind: null, collection: null, fav: null, hidden: null, local: null, rating: null, minBytes: null, use: null, project: null, until: null })}
              className="block mx-auto mt-3 port-btn port-btn-secondary"
            >
              Clear filters
            </button>
          )}
        </EmptyList>
      ) : (
        <>
          <MediaLibraryGrid
            items={items}
            page={page}
            actions={actions}
            galleryView={galleryView}
            density={density}
            selecting={stitchMode || verifyMode || compareMode || selectMode}
            reveal={reveal}
            autoLoad={!stitchMode && !compareMode && !selectMode}
            onPreview={setPreview}
            getCardProps={getCardProps}
            onToggleStar={toggleStar}
            renderOverlay={cleaningUp ? (it) => (
              <UnusedTileMarks item={it} picked={cleanup.selected.has(it.key)} disabled={Boolean(cleanup.progress)} onToggle={cleanup.toggle} showReplacement={galleryView} />
            ) : selectMode ? (it) => bulkSelected.has(it.key) && (
              <div className="absolute top-1.5 right-1.5 w-7 h-7 rounded-full bg-port-accent text-port-on-accent flex items-center justify-center pointer-events-none">
                <CheckSquare className="w-4 h-4" />
              </div>
            ) : undefined}
            itemProps={(it) => {
              const inStitch = stitchMode && it.kind === 'video';
              const inVerify = verifyMode && it.kind === 'image';
              const order = inStitch ? selected.indexOf(it.id) : inVerify ? selectedVerify.indexOf(it.filename)
                : compareMode ? comparePicks.findIndex((pick) => pick.key === it.key) : -1;
              return {
                onClick: inStitch ? () => toggleSelect(it.id) : inVerify ? () => toggleSelectVerify(it.filename)
                  : compareMode ? () => toggleComparePick(it) : selectMode ? toggleBulkPick : undefined,
                selected: order !== -1 || (selectMode && bulkSelected.has(it.key)),
                selectionLabel: order !== -1 ? order + 1 : null,
                cornerControl: selectMode,
                disabled: (stitchMode && it.kind !== 'video') || (verifyMode && it.kind !== 'image'),
              };
            }}
          />
        </>
      )}

      {comparing && comparePair && (
        <MediaCompareDialog
          items={comparePair}
          annotations={annotations}
          onToggleStar={toggleStar}
          onRemix={actions.cardActions.onRemix}
          onOpen={(item) => { setComparing(false); setPreview(item); }}
          onClose={() => setComparing(false)}
        />
      )}

      <MediaPreview
        preview={preview}
        setPreview={setPreview}
        items={items}
        paging={{ ...page, lastPagedKey: items.at(-1)?.key }}
        onClosedAt={revealCard}
        annotations={annotations}
        updateAnnotation={updateAnnotation}
        {...actions.previewActions}
      />
      <VideoUpscaleDrawer {...actions.upscaleDrawer} />
    </div>
  );
}
