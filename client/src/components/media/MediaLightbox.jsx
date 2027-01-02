import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { X, ChevronLeft, ChevronRight, Loader2, Maximize2, Minimize2, Star } from '../icons';
import { isValidAnnotationKey } from '../../../../server/lib/mediaItemKey.js';
import { listMediaAnnotations } from '../../services/apiImageVideo.js';
import { useSocketEvent } from '../../hooks/useSocketEvent';
import PromptRefineModal from './PromptRefineModal';
import ImageVerificationDetails from './ImageVerificationDetails.jsx';
import { PromptFromMediaModal } from './PromptFromMedia';
import FilmLookPane, { useFilmLookDraft } from './FilmLookPane.jsx';
import FilmLookPreview from './FilmLookPreview.jsx';
import AccessibleVideo from '../AccessibleVideo.jsx';
import MediaImage from '../MediaImage';
import usePrefersReducedMotion from '../../hooks/usePrefersReducedMotion.js';
import { useScrollLock } from '../../hooks/useScrollLock';
import { useSwipeNav } from './useSwipeNav';
import { onActivateKeyDown, shouldIgnoreGlobalKey } from '../../lib/a11yKeyboard';
import useFocusTrap, { FocusTrapParent } from '../../hooks/useFocusTrap.js';
import { useEscLayer } from '../../hooks/useEscLayer.js';
import useKeyCapture from '../../hooks/useKeyCapture.js';
import { copyToClipboard } from '../../lib/clipboard';
import SentPromptPanel from './SentPromptPanel';
import ContinuationDetails from '../videoGen/ContinuationDetails';
import HostedCopyRow from './HostedCopyRow';
import { mediaAnnotationKey } from './mediaDetail';
import { useMediaUsages } from '../../hooks/useMediaUsages';
import { buildLightboxMeta } from './lightboxMeta.js';
import LightboxNoteEditor from './LightboxNoteEditor.jsx';
import LightboxPromptSection from './LightboxPromptSection.jsx';
import LightboxFooter from './LightboxFooter.jsx';
import LightboxPaneHeader from './LightboxPaneHeader.jsx';
import { PeerNotes, MadeFrom, UsedIn, NegativePrompt, VariantSwitch, VideoSourceImages, MetaList } from './LightboxDetails.jsx';

// Viewport-edge navigation sits outside the card, so the lightbox owns its
// dialog semantics and uses the shared focus trap and Escape stack directly.

// The side pane stacks under the media on phones and sits beside it from md up.
// Film look gets a wider pane (two slider columns) and more of a phone screen.
const ASIDE_CLASSES = 'port-themed-surface shrink-0 flex flex-col border-t md:border-t-0 md:border-l border-port-border min-h-0 max-h-dvh-cap md:[--dvh-cap:92vh] md:[--dvh-cap-dynamic:92dvh] [--dvh-inset:2rem]';
const DETAILS_ASIDE_SIZE = 'md:w-80 lg:w-96 [--dvh-cap:60vh] [--dvh-cap-dynamic:60dvh]';
// The live-look image is a plain <img> inside a wrapper, so it cannot shrink
// to the flex row the way MediaImage does; cap it to what the pane leaves.
const FILM_LOOK_IMG_MAX = 'max-w-full max-h-[calc(42dvh-2rem)] md:max-h-[calc(92dvh-2rem)]';
const FILM_LOOK_ASIDE_SIZE = 'md:w-96 lg:w-[28rem] xl:w-[32rem] [--dvh-cap:50vh] [--dvh-cap-dynamic:50dvh]';

function hydrateFullEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const own = entry.own || null;
  const others = Array.isArray(entry.others) ? entry.others : [];
  if (!own && others.length === 0) return null;
  return {
    own,
    others,
    starred: !!own?.starred,
    rating: own?.rating ?? null,
    note: own?.note ?? '',
    updatedAt: own?.updatedAt ?? null,
    anyNote: !!(own?.note) || others.some((o) => o.note),
  };
}

function hasFullAnnotationDetails(annotation) {
  return Boolean(annotation && typeof annotation === 'object' && ('note' in annotation || 'others' in annotation));
}

function isSummaryAnnotation(annotation) {
  return Boolean(
    annotation
    && typeof annotation === 'object'
    && !hasFullAnnotationDetails(annotation)
    && ('hasNote' in annotation || 'anyNote' in annotation),
  );
}

// onClean(item) — optional. Returning a rejected promise keeps the lightbox
// open (e.g. on error) so the user can retry.
//
// Film look (lib/filmLook.js) is offered on every gallery image: the side pane
// swaps to the look's controls while the image shows the look live, and the
// pane bakes a filtered copy reported through `onFilmLookComplete(variant)`
// (the host splices it in like a clean). `filmLookProject` — optional
// `{ look, onSave, name }` — lets the pane read and write the hosting music
// video project's finishing look.
//
// Good/bad rating sits beside the star. By default it is the media item's own
// rating (synced like stars and notes); a page that rates items in its own
// store (a catalog reference) passes `ratingControl` — `{ value, onRate(next),
// busy, title }` with `next` 'good' | 'bad' | null — and that replaces it.
//
// pageActions — optional node with the hosting page's own controls for this
// item (a catalog reference's rating, guide and remove buttons). It sits at the
// top of the details pane so page-specific actions stay in place beside the
// standard ones. A page that shows more than a media file names the pane with
// `paneTitle` ("Idea"); without it the pane is "Image settings" or "Video settings".
//
// onDelete(item, { force }) / onToggleHidden(item) — optional; the host's own
// gallery delete and hide (the same handlers its cards use). The lightbox
// offers small Hide and Delete buttons beside Download, Delete with the shared
// inline confirm; MediaPreview moves to the neighboring item once the host
// drops the item from its list.
//
// nextLoading / nextFailed — the next item is on a page that is still loading, or
// that failed to load; onNext then waits, or tries again.
//
// variantGroup — optional `{ active, group: [{ label, item }, ...] }` shape
// from `computeImageVariantGroup` (in `./variants.js`). When present, the
// SettingsPane renders a segmented control to swap between the original
// image and its cleaned copies without closing the modal. `onSelectVariant`
// is the click handler — typically wired to the host page's `setPreview`.
export default function MediaLightbox({
  item,
  onClose,
  onRemix,
  onSendToImage,
  onSendToVideo,
  onSendTo3d,
  onContinue,
  onClean,
  imageUpscale = false,
  onRegenerate,
  onRemoveWatermark,
  regenAvailable = false,
  regenBounds = null,
  onPrevious,
  onNext,
  hasPrevious = false,
  hasNext = false,
  nextLoading = false,
  nextFailed = false,
  annotation = null,
  onAnnotationChange,
  onPromptChange,
  onPromptAnalysis,
  onPosterChange,
  onTrimClip,
  onDelete,
  onToggleHidden,
  variantGroup = null,
  onSelectVariant,
  onFilmLookComplete,
  filmLookProject = null,
  onVerificationChange = null,
  pageActions = null,
  paneTitle = null,
  ratingControl = null,
  imageCollectionName = null,
  quickEditParams = null,
  onQuickEditQueued = null,
  quickEditReferenceChoices = null,
}) {
  const [fullScreen, setFullScreen] = useState(false);
  const [refineOpen, setRefineOpen] = useState(false);
  const [promptFromOpen, setPromptFromOpen] = useState(false);
  const [filmLookOpen, setFilmLookOpen] = useState(false);
  const [verificationOverride, setVerificationOverride] = useState(null);
  // { key, status: 'idle' | 'loading' | 'ready' | 'error', entry, generation }
  const [hydration, setHydration] = useState({ key: null, status: 'idle', entry: null, generation: 0 });
  const hydrationRef = useRef(hydration);
  hydrationRef.current = hydration;
  const keyGenerationRef = useRef(new Map());
  const pendingLocalSavesRef = useRef(new Map());
  useEffect(() => {
    setVerificationOverride(null);
  }, [item?.key]);

  const annotationKey = item ? mediaAnnotationKey(item) : null;
  const activeKeyRef = useRef(annotationKey);
  activeKeyRef.current = annotationKey;
  const needsHydration = isSummaryAnnotation(annotation);
  const canHydrate = Boolean(annotationKey && needsHydration && isValidAnnotationKey(annotationKey));
  const hasSavedNote = Boolean(annotation?.hasNote || annotation?.anyNote);
  const summaryUpdatedAt = canHydrate ? (annotation?.updatedAt ?? null) : null;

  const nextKeyGeneration = useCallback((key) => {
    const next = (keyGenerationRef.current.get(key) ?? 0) + 1;
    keyGenerationRef.current.set(key, next);
    return next;
  }, []);

  const applyAuthoritativeEntry = useCallback((key, rawEntry) => {
    if (!key) return;
    const gen = nextKeyGeneration(key);
    const next = { key, status: 'ready', entry: hydrateFullEntry(rawEntry), generation: gen };
    hydrationRef.current = next;
    setHydration(next);
  }, [nextKeyGeneration]);

  const fetchFullAnnotation = useCallback((key, { preserveReady = false } = {}) => {
    if (!key || !isValidAnnotationKey(key)) return;
    const gen = nextKeyGeneration(key);
    setHydration((prev) => {
      if (preserveReady && prev.key === key && prev.status === 'ready') return prev;
      const next = { key, status: 'loading', entry: null, generation: gen };
      hydrationRef.current = next;
      return next;
    });
    listMediaAnnotations({ keys: [key], silent: true })
      .then((res) => {
        if (activeKeyRef.current !== key || keyGenerationRef.current.get(key) !== gen) return;
        const entry = hydrateFullEntry(res?.annotations?.[key] ?? null);
        const next = { key, status: 'ready', entry, generation: gen };
        hydrationRef.current = next;
        setHydration(next);
      })
      .catch(() => {
        if (activeKeyRef.current !== key || keyGenerationRef.current.get(key) !== gen) return;
        setHydration((prev) => {
          if (preserveReady && prev.key === key && prev.status === 'ready') return prev;
          const next = { key, status: 'error', entry: null, generation: gen };
          hydrationRef.current = next;
          return next;
        });
      });
  }, [nextKeyGeneration]);

  // Clear stale hydration state when navigating to a different item so
  // returning later always re-fetches authoritative full details, and advance
  // the outgoing key's generation to fence any in-flight GETs for it.
  useEffect(() => {
    if (hydrationRef.current.key !== annotationKey) {
      const idle = { key: null, status: 'idle', entry: null, generation: 0 };
      hydrationRef.current = idle;
      setHydration(idle);
    }
    return () => {
      if (annotationKey) nextKeyGeneration(annotationKey);
    };
  }, [annotationKey, nextKeyGeneration]);

  // Gallery views hold summary annotations (starred/rating/hasNote) without full
  // notes or peer arrays; hydrate the full entry on demand when the lightbox opens
  // an item that has a summary entry. Per-key generations fence older GETs against
  // newer socket updates, save results, deletions, note-presence/revision changes,
  // and navigation/reconnects.
  useEffect(() => {
    if (!annotationKey) return;
    if (!canHydrate) {
      // Consistent invalidation rule when parent summary state removes or
      // supersedes summary hydration: invalidate older in-flight reads via a
      // new generation and clear cached detail so neither stale cached state
      // nor a late older GET (empty or nonempty) can win.
      nextKeyGeneration(annotationKey);
      if (hydrationRef.current.key === annotationKey) {
        const idle = { key: null, status: 'idle', entry: null, generation: 0 };
        hydrationRef.current = idle;
        setHydration(idle);
      }
      return;
    }
    const current = hydrationRef.current;
    if (current.key === annotationKey && current.status === 'ready') {
      const entryHasNote = Boolean(current.entry?.anyNote);
      const entryUpdatedAt = current.entry?.updatedAt ?? null;
      if (entryHasNote === hasSavedNote && entryUpdatedAt === summaryUpdatedAt) {
        return;
      }
    }
    // Skip re-fetching while our own local save is in flight (optimistic
    // summary updates bump updatedAt/hasNote before PATCH resolves); the save
    // response / socket broadcast commits the authoritative server entry.
    if ((pendingLocalSavesRef.current.get(annotationKey) ?? 0) > 0) {
      return;
    }
    fetchFullAnnotation(annotationKey);
  }, [annotationKey, canHydrate, hasSavedNote, summaryUpdatedAt, fetchFullAnnotation, nextKeyGeneration]);

  const handleAnnotationReconcile = useCallback(() => {
    if (!annotationKey || !canHydrate) return;
    fetchFullAnnotation(annotationKey, { preserveReady: true });
  }, [annotationKey, canHydrate, fetchFullAnnotation]);

  useSocketEvent(
    'media:annotation:updated',
    ({ key, entry } = {}) => {
      if (!annotationKey || key !== annotationKey) return;
      applyAuthoritativeEntry(annotationKey, entry);
    },
    { enabled: Boolean(annotationKey), reconcile: handleAnnotationReconcile },
  );

  useSocketEvent(
    'media:annotations:bulk-updated',
    ({ entries } = {}) => {
      if (!annotationKey || !entries || typeof entries !== 'object' || !Object.hasOwn(entries, annotationKey)) return;
      applyAuthoritativeEntry(annotationKey, entries[annotationKey]);
    },
    { enabled: Boolean(annotationKey) },
  );

  const activeHydration = hydration.key === annotationKey ? hydration : null;
  const effectiveAnnotation = useMemo(() => {
    if (activeHydration?.status === 'ready') {
      if (!activeHydration.entry) {
        return {
          own: null,
          others: [],
          starred: Boolean(annotation?.starred),
          rating: annotation?.rating ?? null,
          note: '',
          updatedAt: null,
          anyNote: false,
        };
      }
      return {
        ...activeHydration.entry,
        ...(annotation ? {
          starred: annotation.starred ?? activeHydration.entry.starred,
          rating: annotation.rating !== undefined ? annotation.rating : activeHydration.entry.rating,
        } : {}),
      };
    }
    return annotation;
  }, [activeHydration, annotation]);

  const noteDetailStatus = canHydrate && hasSavedNote && activeHydration?.status !== 'ready'
    ? (activeHydration?.status === 'error' ? 'error' : 'loading')
    : 'ready';
  const handleRetryAnnotationDetail = useCallback(() => {
    if (annotationKey) fetchFullAnnotation(annotationKey);
  }, [annotationKey, fetchFullAnnotation]);

  const handleAnnotationChange = useCallback(async (patch) => {
    if (!onAnnotationChange) return undefined;
    const targetKey = annotationKey;
    const genBeforeSave = targetKey ? (keyGenerationRef.current.get(targetKey) ?? 0) : 0;
    if (targetKey) {
      pendingLocalSavesRef.current.set(targetKey, (pendingLocalSavesRef.current.get(targetKey) ?? 0) + 1);
    }
    try {
      const result = await onAnnotationChange(patch);
      if (targetKey && result?.ok && 'entry' in result) {
        if (activeKeyRef.current === targetKey && (keyGenerationRef.current.get(targetKey) ?? 0) === genBeforeSave) {
          applyAuthoritativeEntry(targetKey, result.entry);
        }
      }
      return result;
    } finally {
      if (targetKey) {
        const remaining = (pendingLocalSavesRef.current.get(targetKey) ?? 1) - 1;
        if (remaining <= 0) pendingLocalSavesRef.current.delete(targetKey);
        else pendingLocalSavesRef.current.set(targetKey, remaining);
      }
    }
  }, [onAnnotationChange, annotationKey, applyAuthoritativeEntry]);
  const annotationChangeHandler = onAnnotationChange ? handleAnnotationChange : undefined;

  const currentItem = verificationOverride
    ? { ...item, verification: verificationOverride }
    : item;
  // Videos never take the live look: an SVG filter over playing video drops
  // phones below 1 fps (see FilmLookFrame). The pane stays open across
  // prev/next and simply hides on a video.
  const filmLookAvailable = !!item && item.kind !== 'video' && !!item.filename && !item.compact;
  const filmLookShown = filmLookOpen && filmLookAvailable;
  const filmLook = useFilmLookDraft(item, filmLookShown, filmLookProject);
  useScrollLock(!!item);
  // Read callbacks + frequently-changing values from refs so the keydown
  // listener stays attached while media-gen events re-render the parent.
  const starred = !!effectiveAnnotation?.starred;
  const refs = useRef({ onPrevious, onNext, onAnnotationChange: annotationChangeHandler, starred });
  useEffect(() => { refs.current = { onPrevious, onNext, onAnnotationChange: annotationChangeHandler, starred }; });
  const videoRef = useRef(null);
  const overlayRef = useRef(null);
  const cardRef = useRef(null);
  // The card, not the first button: that is Previous or Next, where Space would step on instead of pausing the video.
  useFocusTrap(!!item, overlayRef, { initialFocusRef: cardRef, isolateBackground: true });
  useEscLayer(!!item, () => {
    if (refineOpen) { setRefineOpen(false); return; }
    if (promptFromOpen) { setPromptFromOpen(false); return; }
    if (filmLookShown) { setFilmLookOpen(false); return; }
    if (fullScreen) { setFullScreen(false); return; }
    onClose();
  });
  // Play videos with SOUND on open. The declarative `muted autoPlay` baseline
  // (on the <video> below) is what lets the clip start at all on mobile —
  // iOS/Android block *unmuted* autoplay that isn't tied to a user gesture. But
  // the lightbox is opened by a tap (history thumbnail / grid item), so the
  // tap's transient user activation is usually still live when this effect runs.
  // So we unmute and re-play here to upgrade the muted baseline to audible.
  // If the browser rejects the unmuted play (activation expired / low
  // media-engagement index), we fall back to muted playback so the clip still
  // runs and the on-screen controls can unmute it manually.
  // Sound that the user turned off or down stays so for the next videos.
  const prefersReducedMotion = usePrefersReducedMotion();
  const soundRef = useRef({ muted: false, volume: 1, autoplayBlocked: false });
  useEffect(() => {
    const v = videoRef.current;
    const sound = soundRef.current;
    if (!v || item?.kind !== 'video') return undefined;
    // Promise.resolve() normalizes both a real play() promise and the
    // undefined some environments return, so the .catch chain is uniform.
    v.muted = sound.muted;
    v.volume = sound.volume;
    if (prefersReducedMotion) return undefined;
    let active = true;
    const invalidate = () => { active = false; };
    v.addEventListener('pause', invalidate);
    Promise.resolve(v.play()).catch((err) => {
      if (!active || videoRef.current !== v) return;
      const isAutoplayBlocked = err?.name === 'NotAllowedError' || err?.message === 'NotAllowedError';
      if (!isAutoplayBlocked) return;
      sound.autoplayBlocked = true;
      v.muted = true;
      Promise.resolve(v.play()).catch(() => {});
    });
    return () => {
      active = false;
      v.removeEventListener('pause', invalidate);
    };
  }, [item?.key, item?.kind, prefersReducedMotion]);
  const keepSound = ({ currentTarget: { muted, volume } }) => {
    const sound = soundRef.current;
    sound.volume = volume;
    // The browser's autoplay rule muted this one, not the user.
    if (sound.autoplayBlocked && muted) return;
    sound.autoplayBlocked = false;
    sound.muted = muted;
  };
  useKeyCapture({
    enabled: item?.kind === 'video',
    enabledInDialog: true,
    onKeyDown: (event) => {
      if (event.code !== 'Space' || event.metaKey || event.ctrlKey || event.altKey || refineOpen || promptFromOpen
        || !(event.target instanceof Node) || !overlayRef.current?.contains(event.target)) return false;
      const video = videoRef.current;
      if (!video) return false;
      if (event.repeat) return true;
      if (video.paused) Promise.resolve(video.play()).catch(() => {});
      else video.pause();
      return true;
    },
  });
  useEffect(() => {
    if (!item) return;
    const onKey = (e) => {
      if (e.defaultPrevented || refineOpen || promptFromOpen
        || !(e.target instanceof Node) || !overlayRef.current?.contains(e.target)
        || shouldIgnoreGlobalKey(e, { enabledInDialog: true, ignoreRepeat: false })) return;
      const cb = refs.current;
      if (e.key === 'f' || e.key === 'F') {
        setFullScreen((v) => !v);
        return;
      }
      if ((e.key === 's' || e.key === 'S') && cb.onAnnotationChange) {
        e.preventDefault();
        cb.onAnnotationChange({ starred: !cb.starred });
        return;
      }
      if (e.key === 'ArrowLeft' && hasPrevious && cb.onPrevious) {
        e.preventDefault();
        cb.onPrevious();
      }
      if (e.key === 'ArrowRight' && hasNext && cb.onNext) {
        e.preventDefault();
        cb.onNext();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [item, hasPrevious, hasNext, refineOpen, promptFromOpen]);

  // A render can take the focused control away: the Previous or Next button at an end of the list, or anything in a
  // pane that full screen or Film look hides. The page body would then hold the focus, where no shortcut works.
  useEffect(() => {
    if (!item || refineOpen || promptFromOpen) return;
    const focused = document.activeElement;
    if (focused === document.body || (overlayRef.current?.contains(focused) && focused.closest('[hidden]'))) {
      cardRef.current?.focus({ preventScroll: true });
    }
  }, [item, fullScreen, filmLookShown, hasPrevious, hasNext, refineOpen, promptFromOpen]);

  // Reset refine modal when the previewed item changes.
  useEffect(() => { setRefineOpen(false); setPromptFromOpen(false); }, [item?.key]);

  const { onTouchStart, onTouchEnd, onTouchCancel } = useSwipeNav({ onPrevious, onNext, hasPrevious, hasNext });

  if (!item) return null;
  const isVideo = item.kind === 'video';

  const copy = (text, label = 'Prompt') => {
    copyToClipboard(text, `${label} copied`);
  };

  const meta = buildLightboxMeta(item, isVideo);

  const cardClasses = fullScreen
    ? 'relative w-full h-full bg-black flex'
    : `relative bg-port-card border border-port-border rounded-xl overflow-hidden ${filmLookShown ? 'max-w-6xl md:max-w-[min(90rem,calc(100vw-8rem))]' : 'max-w-6xl'} w-full max-h-dvh-cap [--dvh-cap:92vh] [--dvh-cap-dynamic:92dvh] [--dvh-inset:2rem] flex flex-col md:flex-row`;
  const overlayPad = fullScreen ? 'p-0' : 'p-4';
  const imgMax = fullScreen ? 'max-w-[100vw] max-h-dvh-cap' : 'max-w-full max-h-dvh-cap [--dvh-cap:92vh] [--dvh-cap-dynamic:92dvh] [--dvh-inset:2rem]';
  // Anchor low in fullscreen so the chevrons land in the letterbox bar of a
  // landscape image instead of covering it. On phones, render arrows inside
  // the media surface; the settings pane is stacked below it and must never
  // share their hit area. Wider layouts keep viewport-edge navigation.
  // After a mouse or touch press Space belongs to the video again. A press by key keeps the button, to press on.
  const releasePointerFocus = (event) => { if (event.detail > 0) cardRef.current?.focus({ preventScroll: true }); };
  const chevronPositionClass = fullScreen ? 'bottom-4' : 'top-1/2 -translate-y-1/2';
  const renderNavigationButton = (direction, placement) => {
    const previous = direction === 'previous';
    const handler = previous ? onPrevious : onNext;
    const label = previous ? 'Previous media' : 'Next media';
    const position = previous ? 'left-3 md:left-5' : 'right-3 md:right-5';
    return (
      <button
        key={`${direction}-${placement}`}
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          releasePointerFocus(e);
          handler?.();
        }}
        className={`absolute ${position} ${placement === 'mobile' ? 'top-1/2 -translate-y-1/2 md:hidden' : placement === 'wide' ? `hidden md:block ${chevronPositionClass}` : 'bottom-4'} z-30 p-2.5 text-white/80 hover:text-white bg-black/40 hover:bg-black/60 backdrop-blur-sm focus:outline-hidden focus:ring-2 focus:ring-port-accent rounded-full`}
        aria-label={label}
        aria-busy={!previous && nextLoading ? true : undefined}
        title={previous ? 'Previous' : 'Next'}
      >
        {previous ? <ChevronLeft className="w-6 h-6" />
          : nextLoading ? <Loader2 className="w-6 h-6 animate-spin" /> : <ChevronRight className="w-6 h-6" />}
      </button>
    );
  };

  // Portal to <body> to escape themed gallery cards. On "glass" themes
  // (`--port-backdrop-filter` non-none) `index.css` gives every bordered/rounded
  // `.bg-port-card` a backdrop-filter, which makes it the containing block for
  // position:fixed descendants — an inline overlay would be sized to the card
  // instead of the viewport.
  const portal = createPortal(
    <div
      ref={overlayRef}
      role="dialog"
      aria-modal="true"
      aria-label={item.label || `Media viewer — ${item.filename || item.key || 'item'}`}
      className={`fixed inset-0 z-50 always-dark bg-black/90 flex items-center justify-center ${overlayPad}`}
      onClick={onClose}
      onKeyDown={onActivateKeyDown(onClose)}
    >
      {!fullScreen && <>
        {hasPrevious && renderNavigationButton('previous', 'wide')}
        {hasNext && renderNavigationButton('next', 'wide')}
      </>}
      {fullScreen && <>
        {hasPrevious && renderNavigationButton('previous', 'fullscreen')}
        {hasNext && renderNavigationButton('next', 'fullscreen')}
      </>}
      <div
        ref={cardRef}
        // A click on the picture or on text in the pane keeps the focus in the viewer.
        tabIndex={-1}
        className={cardClasses}
        onClick={(e) => e.stopPropagation()}
        role="presentation"
        // Pin card/border alpha to 1 inside this focused modal so glass-style themes
        // (Lumen Glass Day, Pastel Dawn, etc.) render an opaque panel against the
        // bg-black/90 overlay — the translucent default makes button text illegible.
        // The card holds the focus only so that the shortcuts work; a ring around it would say nothing.
        style={{ '--port-card-alpha': 1, '--port-border-alpha': 1, outline: 'none' }}
      >
        <div
          // Stacked under md, a column lets the picture shrink to the height the
          // pane leaves. The live-look wrapper caps its own image instead.
          className={`flex-1 bg-black flex items-center justify-center min-h-0 relative ${fullScreen || filmLookShown ? '' : 'max-md:flex-col'}`}
          onTouchStart={onTouchStart}
          onTouchEnd={onTouchEnd}
          onTouchCancel={onTouchCancel}
          // Keep native pinch/pan available for inspecting an image. The
          // swipe hook explicitly opts out once a second finger or a zoomed
          // visual viewport appears, so native zoom cannot turn into gallery
          // navigation while the browser is handling the gesture.
          style={{ touchAction: 'manipulation' }}
        >
          {!fullScreen && hasPrevious && renderNavigationButton('previous', 'mobile')}
          {!fullScreen && hasNext && renderNavigationButton('next', 'mobile')}
          {(nextLoading || nextFailed) && (
            <p role={nextFailed ? 'alert' : 'status'}
              className="absolute top-16 left-1/2 -translate-x-1/2 z-30 w-max max-w-[calc(100%-2rem)] rounded-lg bg-black/80 px-3 py-2 text-center text-sm text-white pointer-events-none">
              {nextFailed ? 'The next items did not load. Press Next to try again.' : 'Loading more items…'}
            </p>
          )}
          {/* Fail-safe close — the SettingsPane's X is hidden in fullscreen
              and unreachable if iOS Safari mis-lays out the page. Keep it
              before the media so native video controls sit inside the trap's
              counted boundaries without intercepting their shadow-DOM tabs. */}
          <button
            type="button"
            onClick={(e) => { e.stopPropagation(); onClose(); }}
            className="absolute top-2 left-2 z-30 min-h-[44px] min-w-[44px] flex items-center justify-center p-2 rounded-full bg-white text-black hover:bg-white/85 shadow-lg focus:outline-hidden focus:ring-2 focus:ring-port-accent"
            aria-label="Close"
            title="Close (Esc)"
          >
            <X className="w-4 h-4" />
          </button>
          {isVideo ? (
            /* Mobile playback contract:
               - playsInline keeps iOS Safari from auto-promoting autoplay video
                 to a native fullscreen player — exiting that leaves the modal
                 laid out as a tiny strip with no reachable close button.
               - muted is the autoplay BASELINE under the mobile media-engagement
                 policy: iOS/Android block unmuted autoplay that isn't fired from
                 a direct user gesture, so without it the clip never starts and the
                 area just shows black ("not loading"). The effect above upgrades
                 this to audible playback when the opening tap's user activation
                 allows it; otherwise the controls let the user unmute manually.
               - poster paints the thumbnail immediately so there's no blank box
                 while the clip buffers (and a visible frame even if playback is
                 deferred). previewUrl is the video's thumbnail; omit when absent. */
            <AccessibleVideo aria-label="Media preview video"
              ref={videoRef}
              onVolumeChange={keepSound}
              src={item.downloadUrl}
              poster={item.previewUrl || undefined}
              controls
              autoPlay
              loop
              muted
              playsInline
              preload="metadata"
              className={`${imgMax} min-h-0`}
            />
          ) : filmLookShown ? (
            filmLook.waiting
              ? <p className="p-4 text-sm text-gray-400" role={filmLook.sourceError ? 'alert' : 'status'}>{filmLook.sourceError || 'Loading ungraded source…'}</p>
              : <FilmLookPreview src={filmLook.src} alt={item.prompt} look={filmLook.activeLook} previewLabel={filmLook.previewLabel} showControls className="flex min-h-0 items-center justify-center" imgClassName={fullScreen ? imgMax : FILM_LOOK_IMG_MAX} />
          ) : (
            <MediaImage src={item.previewUrl} fallbackSrc={item.fallbackUrl} alt={item.label || item.prompt} className={`${imgMax} min-h-0 object-contain`} placeholderClassName="w-full h-full" />
          )}
          {/* Touch video already has native fullscreen. Keep the lightbox
              toggle for images and mouse users, including narrow desktops. */}
          <button
            type="button"
            onClick={(e) => { e.stopPropagation(); releasePointerFocus(e); setFullScreen((v) => !v); }}
            className={`absolute top-2 right-2 z-30 min-h-[44px] min-w-[44px] flex items-center justify-center p-2 rounded-full bg-white text-black hover:bg-white/85 shadow-lg focus:outline-hidden focus:ring-2 focus:ring-port-accent ${isVideo && !fullScreen ? 'pointer-coarse:hidden' : ''}`}
            aria-label={fullScreen ? 'Exit full screen' : 'Full screen'}
            title={fullScreen ? 'Exit full screen (Esc, F)' : 'Full screen (F)'}
          >
            {fullScreen ? <Minimize2 className="w-4 h-4" /> : <Maximize2 className="w-4 h-4" />}
          </button>
          {/* Full screen hides the pane header and its star. */}
          {fullScreen && onAnnotationChange && (
            <button
              type="button"
              onClick={(e) => { releasePointerFocus(e); onAnnotationChange({ starred: !starred }); }}
              className={`absolute top-2 right-16 z-30 min-h-[44px] min-w-[44px] flex items-center justify-center p-2 rounded-full text-black shadow-lg focus:outline-hidden focus:ring-2 focus:ring-port-accent ${starred ? 'bg-port-warning hover:bg-port-warning/85' : 'bg-white hover:bg-white/85'}`}
              aria-label={starred ? 'Unfavorite' : 'Favorite'}
              title={starred ? 'Unfavorite (s)' : 'Favorite (s)'}
            >
              <Star className={`w-4 h-4 ${starred ? 'fill-current' : ''}`} />
            </button>
          )}
          {fullScreen && (hasPrevious || hasNext) && (
            <div className="absolute bottom-2 left-1/2 -translate-x-1/2 text-[10px] uppercase tracking-wide text-white/50 select-none pointer-events-none">
              swipe to navigate
            </div>
          )}
        </div>

        {!fullScreen && filmLookShown && (
          <aside className={`${ASIDE_CLASSES} ${FILM_LOOK_ASIDE_SIZE}`}>
            <FilmLookPane item={item} draft={filmLook} onBack={() => setFilmLookOpen(false)} onComplete={onFilmLookComplete} projectLook={filmLookProject} />
          </aside>
        )}
        {/* Hidden, not unmounted, so an open tool keeps its draft through Film look and full screen. */}
        <SettingsPane
          hidden={fullScreen || filmLookShown}
          item={currentItem}
          meta={meta}
          isVideo={isVideo}
          onVerificationChange={(updated) => {
            setVerificationOverride(updated);
            onVerificationChange?.(item, updated);
          }}
          onClose={onClose}
          onRemix={onRemix}
          onSendToImage={onSendToImage}
          onSendToVideo={onSendToVideo}
          onSendTo3d={onSendTo3d}
          onContinue={onContinue}
          onClean={onClean}
          imageUpscale={imageUpscale}
          onRegenerate={onRegenerate}
          onRemoveWatermark={onRemoveWatermark}
          regenAvailable={regenAvailable}
          regenBounds={regenBounds}
          copy={copy}
          // A compact list item holds a prompt PREVIEW until its record is
          // hydrated (#8292) — refining or editing it would treat the
          // truncation as the saved prompt.
          onRefine={item.compact ? undefined : () => setRefineOpen(true)}
          onPromptFrom={item.filename || item.id ? () => setPromptFromOpen(true) : undefined}
          pageActions={pageActions}
          paneTitle={paneTitle}
          rating={ratingControl || (annotationChangeHandler ? { value: effectiveAnnotation?.rating ?? null, onRate: (next) => annotationChangeHandler({ rating: next }) } : null)}
          annotation={effectiveAnnotation}
          noteDetailStatus={noteDetailStatus}
          onRetryAnnotationDetail={handleRetryAnnotationDetail}
          onAnnotationChange={annotationChangeHandler}
          onPromptChange={item.compact ? undefined : onPromptChange}
          onPosterChange={onPosterChange}
          getPlayhead={() => videoRef.current?.currentTime ?? 0}
          onTrimClip={onTrimClip}
          onDelete={onDelete}
          onToggleHidden={onToggleHidden}
          videoRef={videoRef}
          variantGroup={variantGroup}
          onSelectVariant={onSelectVariant}
          onFilmLook={filmLookAvailable ? () => setFilmLookOpen(true) : undefined}
          quickEditParams={imageCollectionName ? { ...quickEditParams, collectionName: imageCollectionName } : quickEditParams}
          onQuickEditQueued={onQuickEditQueued}
          quickEditReferenceChoices={quickEditReferenceChoices}
        />
      </div>
      <PromptRefineModal item={item} open={refineOpen} onClose={() => setRefineOpen(false)} imageCollectionName={imageCollectionName} />
      <PromptFromMediaModal item={item} open={promptFromOpen} onClose={() => setPromptFromOpen(false)} onResult={onPromptAnalysis} />
    </div>,
    document.body
  );
  return <FocusTrapParent value={overlayRef}>{portal}</FocusTrapParent>;
}

function SettingsPane({
  hidden, item, meta, isVideo,
  onClose, onRemix, onSendToImage, onSendToVideo, onSendTo3d, onContinue, onClean, onRegenerate, onRemoveWatermark, regenAvailable, regenBounds,
  copy, onRefine, onPromptFrom, imageUpscale,
  annotation, noteDetailStatus, onRetryAnnotationDetail, onAnnotationChange, onPromptChange, onPosterChange, getPlayhead, onTrimClip, onDelete, onToggleHidden, videoRef,
  variantGroup, onSelectVariant, onFilmLook, pageActions, paneTitle, rating,
  quickEditParams, onQuickEditQueued, quickEditReferenceChoices, onVerificationChange,
}) {
  // One subscription for the pane: feeds both the "Used in" list and the
  // delete confirm.
  const usageKey = mediaAnnotationKey(item);
  const usages = useMediaUsages([usageKey])[usageKey] ?? null;
  const verificationRef = useRef(null);
  const scrollToVerification = () => {
    verificationRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  };
  return (
    <aside
      hidden={hidden}
      className={`${ASIDE_CLASSES} ${DETAILS_ASIDE_SIZE}`}
    >
      {item.raw?.appId && <a className="block p-3 text-port-accent" href={`/apps/${encodeURIComponent(item.raw.appId)}/overview`}>Open source app</a>}
      <LightboxPaneHeader item={item} title={paneTitle ?? `${isVideo ? 'Video' : 'Image'} settings`} rating={rating} starred={!!annotation?.starred}
        onAnnotationChange={onAnnotationChange} onClose={onClose} />

      <LightboxFooter
        paneHidden={hidden} item={item} isVideo={isVideo} usages={usages} onClose={onClose} onScrollToVerification={scrollToVerification}
        onRefine={onRefine} onPromptFrom={onPromptFrom} onRemix={onRemix} onSendToImage={onSendToImage}
        onSendToVideo={onSendToVideo} onSendTo3d={onSendTo3d} onContinue={onContinue} onFilmLook={onFilmLook}
        imageUpscale={imageUpscale} onClean={onClean} onRemoveWatermark={onRemoveWatermark} onRegenerate={onRegenerate}
        regenAvailable={regenAvailable} regenBounds={regenBounds}
        onPosterChange={onPosterChange} getPlayhead={getPlayhead} onTrimClip={onTrimClip} videoRef={videoRef}
        onDelete={onDelete} onToggleHidden={onToggleHidden}
        quickEditParams={quickEditParams} onQuickEditQueued={onQuickEditQueued} quickEditReferenceChoices={quickEditReferenceChoices}
      >
        {pageActions && <div data-testid="page-actions">{pageActions}</div>}
        <UsedIn usages={usages} onClose={onClose} />
        <MadeFrom item={item} onClose={onClose} />
        <LightboxPromptSection item={item} onPromptChange={onPromptChange} copy={copy} />

        {!item.compact && (
          <SentPromptPanel
            prompt={item.prompt === '(no prompt)' ? '' : item.prompt}
            sentPrompt={item.sentPrompt}
            sentNegativePrompt={item.sentNegativePrompt}
            additions={item.promptAdditions}
          />
        )}

        {onAnnotationChange && (
          <LightboxNoteEditor
            itemKey={item?.key}
            annotation={annotation}
            onAnnotationChange={onAnnotationChange}
            detailStatus={noteDetailStatus}
            onRetryDetail={onRetryAnnotationDetail}
          />
        )}

        <PeerNotes others={annotation?.others} />
        <NegativePrompt item={item} copy={copy} />
        <VariantSwitch item={item} variantGroup={variantGroup} onSelectVariant={onSelectVariant} />

        {isVideo && <VideoSourceImages item={item} onClose={onClose} />}
        {isVideo && <ContinuationDetails continuation={item.raw?.continuation || item.continuation} />}

        <MetaList item={item} meta={meta} copy={copy} />

        {!isVideo && item.filename && (
          <div ref={verificationRef} className="pt-2 border-t border-port-border/60">
            <ImageVerificationDetails
              item={item}
              onVerificationChange={onVerificationChange}
            />
          </div>
        )}

        <HostedCopyRow key={item.key} item={item} />
      </LightboxFooter>
    </aside>
  );
}
