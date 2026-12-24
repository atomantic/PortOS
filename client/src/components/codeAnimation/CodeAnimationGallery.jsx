import ListLoadError from '../ui/ListLoadError';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, Ban, CheckCircle2, Clock3, FileCode2, ImageOff, LoaderCircle, Sparkles, Trash2, X } from '../icons';
import { Link, useSearchParams } from '../../lib/router/index.js';
import useMounted from '../../hooks/useMounted';
import { useConfirmDelete } from '../../hooks/useConfirmDelete';
import { usePagedCollection } from '../../hooks/usePagedCollection';
import { useSocketSubscription } from '../../hooks/useSocketSubscription';
import { subscribeSocketEvent } from '../../hooks/useSocketEvent';
import {
  cancelCodeAnimationGeneration,
  codeAnimationPosterUrl,
  deleteCodeAnimationJob,
  listCodeAnimationJobPage,
  requestCodeAnimationPoster,
} from '../../services/apiCodeAnimation.js';
import { formatCount, timeAgo } from '../../lib/formatters';
import InfiniteScrollFooter from '../ui/InfiniteScrollFooter';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import BenchmarkFilmGallery from './BenchmarkFilmGallery';
import toast from '../ui/Toast';
import { jobStatusTone } from '../../lib/jobStatusTone.js';
import { useAnnotationMap } from '../../hooks/useMediaAnnotations';
import useRatedViewReconcile from '../../hooks/useRatedViewReconcile';
import { CREATIVE_ANNOTATION_KINDS, codeAnimationAnnotationKey } from '../../lib/creativeAnnotationKeys.js';
import CreativeRating from '../media/CreativeRating';
import RatingFilterChips from '../media/RatingFilterChips';

const animationKeyOf = (item) => codeAnimationAnnotationKey(item.id);
const ANIMATION_RATING_KINDS = [CREATIVE_ANNOTATION_KINDS.codeAnimation];

const STATUS = {
  running: { icon: Clock3, label: 'In progress' },
  completed: { icon: CheckCircle2, label: 'Completed' },
  canceled: { icon: Ban, label: 'Canceled' },
  failed: { icon: AlertTriangle, label: 'Failed' },
};

// Icon colour for each tone `jobStatusTone` can return for a gallery item.
const TONE_TEXT = { accent: 'text-port-accent', success: 'text-port-success', muted: 'text-port-text-muted', error: 'text-port-error' };
const statusText = (status) => TONE_TEXT[jobStatusTone(status)];

function PosterPlaceholder({ item, capturing }) {
  if (item.status === 'running') {
    return <LoaderCircle className="h-8 w-8 animate-spin text-port-accent" aria-hidden="true" />;
  }
  if (item.status === 'canceled') return <Ban className="h-8 w-8 text-port-text-muted" aria-hidden="true" />;
  if (item.status === 'failed') return <AlertTriangle className="h-8 w-8 text-port-error" aria-hidden="true" />;
  if (capturing) {
    return (
      <span className="flex flex-col items-center gap-2 text-xs text-port-text-muted">
        <LoaderCircle className="h-6 w-6 animate-spin" aria-hidden="true" /> Drawing thumbnail…
      </span>
    );
  }
  return <ImageOff className="h-8 w-8 text-port-text-muted" aria-hidden="true" />;
}

function GalleryCard({ item, capturing, canceling, confirming, deleting, onCancel, onRequestDelete, onCancelDelete, onConfirmDelete, ratings }) {
  const status = STATUS[item.status] || STATUS.failed;
  const StatusIcon = status.icon;
  const title = item.title || 'Untitled animation';
  return (
    <div className="relative min-w-0">
      <Link
        to={`/code-animation/${encodeURIComponent(item.id)}`}
        className="group block min-w-0 overflow-hidden rounded-xl border border-port-border bg-port-card transition-colors hover:border-port-accent"
      >
        <div className="relative flex aspect-video items-center justify-center bg-black">
          {item.posterVersion
            ? <img src={codeAnimationPosterUrl(item.id, item.posterVersion)} alt="" loading="lazy" className="h-full w-full object-contain" />
            : <PosterPlaceholder item={item} capturing={capturing} />}
          {item.status !== 'completed' && (
            <span className="port-media-overlay absolute left-2 top-2 inline-flex items-center gap-1 rounded px-2 py-0.5 text-xs">
              <StatusIcon className={`h-3 w-3 ${statusText(STATUS[item.status] ? item.status : 'failed')}`} aria-hidden="true" /> {status.label}
            </span>
          )}
        </div>
        <div className="space-y-1 p-3">
          <p className="truncate text-sm font-medium text-port-text group-hover:text-port-accent">{title}</p>
          <div className="flex items-center justify-between gap-2 text-xs text-port-text-muted">
            <span className="min-w-0 truncate">{item.status === 'completed' ? (item.model || 'Completed') : status.label}</span>
            <span className="shrink-0">{timeAgo(item.createdAt)}</span>
          </div>
        </div>
      </Link>
      {item.status === 'completed' && (
        <div className="mt-1 flex flex-wrap items-center gap-1">
          <CreativeRating annotationKey={codeAnimationAnnotationKey(item.id)} annotations={ratings.annotations}
            onUpdate={ratings.updateAnnotation} label={title} />
        </div>
      )}
      {item.status === 'running' && (
        <button type="button" onClick={() => onCancel(item)} disabled={canceling}
          aria-label={`Cancel ${title}`}
          title={`Cancel ${title}`}
          className="port-media-overlay absolute right-2 top-2 inline-flex h-11 w-11 items-center justify-center rounded-lg text-port-text hover:text-port-warning disabled:opacity-40">
          {canceling ? <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden="true" /> : <X className="h-4 w-4" aria-hidden="true" />}
        </button>
      )}
      {/* A generating animation can't be deleted until it finishes or is canceled. */}
      {item.status !== 'running' && !confirming && (
        <button type="button" onClick={() => onRequestDelete(item.id)} disabled={deleting}
          aria-label={`Delete ${title}`}
          className="port-media-overlay absolute right-2 top-2 inline-flex h-11 w-11 items-center justify-center rounded-lg text-port-text hover:text-port-error disabled:opacity-40">
          {deleting ? <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Trash2 className="h-4 w-4" aria-hidden="true" />}
        </button>
      )}
      {confirming && (
        <InlineConfirmRow
          className="mt-2"
          autoFocus
          aria-label={`Delete ${title}?`}
          question={`Delete “${title}”? Its files go to the Trash.`}
          onConfirm={() => onConfirmDelete(item)}
          onCancel={onCancelDelete}
        />
      )}
    </div>
  );
}

/** Benchmark films, then every saved Run generation, newest first, each opening its job route. */
export default function CodeAnimationGallery() {
  const [searchParams, setSearchParams] = useSearchParams();
  const ratingParam = searchParams.get('rating');
  const ratingFilter = ratingParam === 'good' || ratingParam === 'bad' ? ratingParam : null;
  const setRatingFilter = (next) => {
    const params = new URLSearchParams(searchParams);
    if (next) params.set('rating', next); else params.delete('rating');
    setSearchParams(params, { replace: true });
  };
  // The server filters by rating, so every page of a rated view holds only rated generations.
  const fetchPage = useCallback(async ({ cursor, signal }) => {
    const page = await listCodeAnimationJobPage({ cursor, signal, rating: ratingFilter });
    return { ...page, meta: page.counts };
  }, [ratingFilter]);
  const gallery = usePagedCollection(fetchPage);
  const { items, setItems, removeItem, refreshFirst, replaceFirst, reconcileFirst } = gallery;
  useSocketSubscription('code-animation', { onResubscribe: replaceFirst });
  useEffect(() => {
    const refresh = (event) => {
      if (event?.kind === 'deleted' && event.id) removeItem(event.id);
      else refreshFirst();
    };
    const stopAnimationChanged = subscribeSocketEvent('code-animation:changed', refresh);
    return () => stopAnimationChanged();
  }, [refreshFirst, removeItem]);

  // A completed job with no poster (one from before posters existed, or whose
  // capture was interrupted) gets one request per visit. Requests go one at a
  // time: each is held open while the server draws, and a burst would occupy
  // every browser connection to this origin. The mount guard is lifetime-scoped
  // on purpose: this effect re-runs on every items change, which must not drop
  // an in-flight answer.
  const mounted = useMounted();
  const requested = useRef(new Set());
  const queue = useRef(Promise.resolve());
  const [capturing, setCapturing] = useState(() => new Set());
  useEffect(() => {
    const missing = items.filter((item) => item.status === 'completed' && !item.posterVersion && !requested.current.has(item.id));
    if (!missing.length) return;
    setCapturing((previous) => new Set([...previous, ...missing.map((item) => item.id)]));
    for (const { id } of missing) {
      requested.current.add(id);
      queue.current = queue.current.then(() => {
        if (!mounted.current) return null;
        return requestCodeAnimationPoster(id, { silent: true })
          .then(({ posterVersion }) => posterVersion)
          .catch(() => null)
          .then((posterVersion) => {
            if (!mounted.current) return;
            setCapturing((previous) => { const next = new Set(previous); next.delete(id); return next; });
            if (posterVersion) setItems((previous) => previous.map((entry) => (entry.id === id ? { ...entry, posterVersion } : entry)));
          });
      });
    }
  }, [items, setItems, mounted]);

  const ratings = useAnnotationMap({ kinds: ANIMATION_RATING_KINDS });
  const rate = useRatedViewReconcile({
    filter: ratingFilter, annotations: ratings.annotations, loaded: ratings.loaded,
    keyOf: animationKeyOf, items, setItems, reconcile: reconcileFirst, update: ratings.updateAnnotation,
  });
  const cardRatings = { annotations: ratings.annotations, updateAnnotation: rate };
  const { isConfirming, requestDelete, cancelDelete, confirmDelete } = useConfirmDelete();
  const [canceling, setCanceling] = useState(() => new Set());
  const [deleting, setDeleting] = useState(() => new Set());
  const handleCancel = async (item) => {
    setCanceling((previous) => new Set(previous).add(item.id));
    const canceled = await cancelCodeAnimationGeneration(item.id, { silent: true })
      .catch((error) => { toast.error(error.message || 'Could not cancel the animation'); return null; });
    if (!mounted.current) return;
    setCanceling((previous) => { const next = new Set(previous); next.delete(item.id); return next; });
    if (!canceled) return;
    setItems((previous) => previous.map((entry) => (entry.id === item.id ? { ...entry, status: canceled.status || 'canceled' } : entry)));
    toast.success(`Canceled ${item.title || 'the animation'}`);
  };
  const handleDelete = (item) => confirmDelete(async () => {
    setDeleting((previous) => new Set(previous).add(item.id));
    const done = await deleteCodeAnimationJob(item.id, { silent: true })
      .catch((error) => { toast.error(error.message || 'Could not delete the animation'); return null; });
    if (!mounted.current) return;
    setDeleting((previous) => { const next = new Set(previous); next.delete(item.id); return next; });
    if (!done) return;
    removeItem(item.id);
    toast.success(`Deleted ${item.title || 'the animation'}`);
  });

  const counts = gallery.meta;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-sm text-port-text-muted">
            {formatCount(counts?.completed)} completed · {formatCount(counts?.running)} in progress
          </p>
          <div className="flex items-center gap-1" role="group" aria-label="Filter by rating">
            <RatingFilterChips value={ratingFilter} onChange={setRatingFilter} />
          </div>
        </div>
        <Link
          to="/code-animation/run"
          className="port-btn port-btn-primary gap-2"
        >
          <Sparkles className="h-4 w-4" /> New animation
        </Link>
      </div>
      {!ratingFilter && <BenchmarkFilmGallery />}
      {!gallery.loaded && !gallery.error && <p className="text-sm text-port-text-muted">Loading animations…</p>}
      {gallery.loaded && items.length === 0 && !gallery.error && (
        <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed border-port-border p-10 text-center">
          <FileCode2 className="h-8 w-8 text-port-text-muted" aria-hidden="true" />
          <p className="text-sm text-port-text-muted">
            {ratingFilter ? `No animations rated ${ratingFilter} yet.` : 'Animations you generate in Run appear here.'}
          </p>
        </div>
      )}
      {items.length > 0 && (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4">
          {items.map((item) => (
            <GalleryCard key={item.id} item={item} capturing={capturing.has(item.id)}
              canceling={canceling.has(item.id)} confirming={isConfirming(item.id)} deleting={deleting.has(item.id)}
              onCancel={handleCancel} onRequestDelete={requestDelete} onCancelDelete={cancelDelete} onConfirmDelete={handleDelete} ratings={cardRatings} />
          ))}
        </div>
      )}
      {gallery.error ? (
        <ListLoadError what="animations" error={gallery.error} onRetry={gallery.loadMore} />
      ) : gallery.loaded && (
        <InfiniteScrollFooter hasMore={gallery.hasMore} loading={gallery.loading}
          onLoadMore={gallery.loadMore} label="Load older animations" />
      )}
    </div>
  );
}
