import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useParams, useSearchParams, BackLink, Link, useNavigate, useLocation } from '../lib/router/index.js';
import { Pencil, Eraser, Undo2, Trash2, Save, Download, ArrowLeft, ImageOff, Images, Wand2, Loader2, Maximize2, Minimize2, RefreshCw } from '../components/icons';
import toast from '../components/ui/Toast';
import Modal from '../components/ui/Modal';
import ListLoadError from '../components/ui/ListLoadError';
import AnnotationCanvas from '../components/media/AnnotationCanvas';
import ModelInputPreview from '../components/media/ModelInputPreview';
import { useModelInputPreview } from '../hooks/useModelInputPreview';
import { useAsyncAction } from '../hooks/useAsyncAction';
import { usePagedCollection } from '../hooks/usePagedCollection';
import useBoardUndoShortcut from '../hooks/useBoardUndoShortcut.js';
import useUnsavedChangesGuard from '../hooks/useUnsavedChangesGuard';
import UnsavedChangesConfirm from '../components/ui/UnsavedChangesConfirm';
import { modKey } from '../lib/platform';
import { uuidv4 } from '../lib/uuid';
import { undoStrokes, clampSize, DEFAULT_COLOR, DEFAULT_SIZE, MIN_SIZE, MAX_SIZE } from '../lib/sketchCanvas';
import {
  getMediaSketch,
  listMediaSketches,
  saveMediaSketch,
  getRegenAvailability,
  rerenderWithAnnotations,
  previewRegenerate,
} from '../services/apiImageVideo.js';
import { clamp, formatDateTime } from '../lib/formatters.js';

// Default denoise for an annotation re-render — high enough that the drawn marks
// actually reshape the image (mirrors the server's REGEN_ANNOTATED_STRENGTH_DEFAULT).
// Clamped into the backend's advertised [min, max] bounds at render time.
const DEFAULT_ANNOTATED_STRENGTH = 0.5;

// Blank-canvas defaults (phase 3). A storyboard sketch opens at a square 1:1
// unless the caller passes ?w=&h= (e.g. matching the scene's aspect ratio).
const DEFAULT_BLANK_DIM = 1024;
const MIN_BLANK_DIM = 64;
const MAX_BLANK_DIM = 4096;
const clampDim = (v, fallback) => {
  if (v == null || v.trim() === '') return fallback;
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(MAX_BLANK_DIM, Math.max(MIN_BLANK_DIM, n));
};

// Parse a sketch key on the client (mirrors server/services/mediaSketches.js
// loosely — the server re-validates authoritatively). Supported kinds:
//   image:<filename>  — annotate over a generated image (phases 1–2)
//   sketch:<uuid>     — free-standing blank canvas (phase 3)
function parseMediaKey(key) {
  if (typeof key !== 'string') return null;
  const idx = key.indexOf(':');
  if (idx <= 0) return null;
  const kind = key.slice(0, idx);
  const ref = key.slice(idx + 1);
  if (!ref || ref.includes(':')) return null;
  return { kind, ref };
}

const COLOR_SWATCHES = ['#ef4444', '#f59e0b', '#22c55e', '#3b82f6', '#a855f7', '#ffffff', '#000000'];

async function fetchRecentSketchPage({ cursor, signal }) {
  const { items, offset, total } = await listMediaSketches({ offset: cursor ?? 0 }, { signal, silent: true });
  const nextOffset = offset + items.length;
  return {
    items: items.map((sketch) => ({ ...sketch, id: sketch.key })),
    total,
    nextCursor: items.length > 0 && nextOffset < total ? nextOffset : null,
  };
}

function RecentSketchTile({ sketch }) {
  const [previewFailed, setPreviewFailed] = useState(false);
  const key = encodeURIComponent(sketch.key);
  const query = new URLSearchParams({ w: sketch.width, h: sketch.height, returnTo: '/media/annotate' });
  return (
    <Link
      to={`/media/annotate/${key}?${query}`}
      className="block min-w-0 overflow-hidden rounded-lg border border-port-border bg-port-card hover:border-port-accent focus-visible:outline-port-accent"
    >
      <div className="flex aspect-[4/3] items-center justify-center bg-port-bg">
        {previewFailed
          ? <ImageOff className="w-6 h-6 text-gray-400" aria-hidden="true" />
          : <img
              src={`/api/media/sketches/${key}/png?v=${encodeURIComponent(sketch.updatedAt)}`}
              alt=""
              loading="lazy"
              onError={() => setPreviewFailed(true)}
              className="h-full w-full object-contain"
            />}
      </div>
      <div className="p-2">
        <span className="sr-only">Open sketch saved </span>
        <time dateTime={sketch.updatedAt}>{formatDateTime(sketch.updatedAt)}</time>
      </div>
    </Link>
  );
}

export default function MediaAnnotate() {
  const { mediaKey } = useParams();
  const continuityNote = useLocation().state?.continuityNote;
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const parsed = useMemo(() => parseMediaKey(mediaKey), [mediaKey]);
  const isImage = parsed?.kind === 'image';
  const isBlank = parsed?.kind === 'sketch';
  const isSupported = isImage || isBlank;
  const recentSketches = usePagedCollection(fetchRecentSketchPage, { enabled: !mediaKey });
  // Images are served from /data/images/<filename>; the ref IS the filename.
  // A blank sketch has no backing image (the canvas fills a solid background).
  const imageSrc = isImage ? `/data/images/${parsed.ref}` : null;

  // Blank-canvas size + a return link, both driven by the URL so the page is
  // reload-safe and shareable (the storyboard scene passes them when it opens
  // a sketch). Falls back to a square default when absent/invalid.
  const blankWidth = useMemo(() => clampDim(searchParams.get('w'), DEFAULT_BLANK_DIM), [searchParams]);
  const blankHeight = useMemo(() => clampDim(searchParams.get('h'), DEFAULT_BLANK_DIM), [searchParams]);
  const returnTo = searchParams.get('returnTo');

  const canvasApiRef = useRef(null);
  const [strokes, setStrokes] = useState([]);
  // The strokes the server holds; a different array means unsaved drawing.
  const [savedStrokes, setSavedStrokes] = useState(strokes);
  // The strokes the last Clear removed, so Undo can restore them. Any other stroke
  // change, a discard or a new media key forgets them. null = nothing to restore.
  const [clearedStrokes, setClearedStrokes] = useState(null);
  // The size the canvas last reported and the key of a picture that did not load. Each
  // carries its media key: a cached picture reports before this page's effects run, so
  // an effect that reset them would drop the only report.
  const [canvasSize, setCanvasSize] = useState({ key: null, dims: null });
  const dims = canvasSize.key === mediaKey ? canvasSize.dims : null;
  const reportSize = useCallback((next) => setCanvasSize({ key: mediaKey, dims: next }), [mediaKey]);
  const [brokenKey, setBrokenKey] = useState(null);
  const imageError = brokenKey === mediaKey;
  const [color, setColor] = useState(DEFAULT_COLOR);
  const [size, setSize] = useState(DEFAULT_SIZE);
  const [mode, setMode] = useState('draw'); // 'draw' | 'erase'
  const [fullWidth, setFullWidth] = useState(false); // false: the whole picture is in view
  // Saved-state read result, tagged with the key it belongs to. Deriving status
  // from the tag makes a key change read as 'pending' in the same render, so no
  // frame can offer Save against the previous key's (or an unknown) saved state.
  const [loadResult, setLoadResult] = useState({ key: null, status: 'pending' });
  const [loadNonce, setLoadNonce] = useState(0);
  const resetKeyRef = useRef(null);
  // A→B→A navigation must not resurrect A's earlier 'loaded' result while its new
  // read is in flight, so a key change drops the stored result during render.
  const [seenKey, setSeenKey] = useState(mediaKey);
  if (seenKey !== mediaKey) {
    setSeenKey(mediaKey);
    setLoadResult({ key: null, status: 'pending' });
    setClearedStrokes(null);
    setBrokenKey(null);
  }
  const loadStatus = loadResult.key === mediaKey ? loadResult.status : 'pending';
  const loaded = loadStatus === 'loaded';

  // Re-render (issue #2036 phase 2). `regenInfo` is the same local-FLUX
  // img2img availability the lightbox uses — it names the exact model a
  // re-render would run, so the user sees the provider/model before any AI
  // call (no cold-bootstrap). `info` is null while the check is pending and after
  // it `failed`; only `available: false` in it means that no model can run.
  const [regen, setRegen] = useState({ info: null, failed: false });
  const regenInfo = regen.info;
  const [regenNonce, setRegenNonce] = useState(0);
  const [rerenderOpen, setRerenderOpen] = useState(false);
  // null until typed. Closing the dialog keeps the text for the next opening.
  const [typedPrompt, setTypedPrompt] = useState(null);
  const rerenderPrompt = typedPrompt ?? (typeof continuityNote === 'string' ? continuityNote : '');
  const [rerenderStrength, setRerenderStrength] = useState(DEFAULT_ANNOTATED_STRENGTH);

  useEffect(() => {
    setTypedPrompt(null);
    setRerenderStrength(DEFAULT_ANNOTATED_STRENGTH);
  }, [mediaKey]);

  useEffect(() => {
    if (!isImage) return;
    let active = true;
    // Clear synchronously on every image change: the router reuses this page
    // across :mediaKey changes, so a leftover answer would otherwise disclose
    // the PREVIOUS image's model/bounds until the new (possibly slow) probe
    // resolves — letting the dialog open on stale availability.
    setRegen({ info: null, failed: false });
    // Pass the source filename so the reported model is the exact one a regen of
    // THIS image would run (multi-model installs), keeping the dialog honest.
    getRegenAvailability(parsed?.ref)
      .then((info) => { if (active) setRegen({ info, failed: !info }); })
      .catch(() => { if (active) setRegen({ info: null, failed: true }); });
    return () => { active = false; };
  }, [isImage, parsed?.ref, regenNonce]);

  // Load any previously-saved strokes for this media key. The router reuses
  // this component instance across :mediaKey changes (no remount), so reset
  // the strokes synchronously before fetching — otherwise the previous key's
  // strokes leak onto the new image.
  useEffect(() => {
    if (!isSupported) return;
    let active = true;
    if (resetKeyRef.current !== mediaKey) {
      resetKeyRef.current = mediaKey;
      const blank = [];
      setStrokes(blank);
      setSavedStrokes(blank);
      setClearedStrokes(null);
    }
    getMediaSketch(mediaKey, { silent: true })
      .then((res) => {
        if (!active) return;
        const restored = Array.isArray(res?.sketch?.strokes) ? res.sketch.strokes : [];
        setStrokes(restored);
        setSavedStrokes(restored);
        setClearedStrokes(null);
        setLoadResult({ key: mediaKey, status: 'loaded' });
        if (restored.length > 0) toast.success(`Restored ${restored.length} stroke${restored.length === 1 ? '' : 's'}`);
      })
      .catch(() => { if (active) setLoadResult({ key: mediaKey, status: 'failed' }); });
    return () => { active = false; };
  }, [mediaKey, isSupported, loadNonce]);

  const tool = useMemo(() => ({ color, size, mode }), [color, size, mode]);

  const canRestoreClear = strokes.length === 0 && clearedStrokes !== null;
  // Restoring hands back the exact array Clear removed, so a clean drawing stays
  // identical to savedStrokes and the page reads as clean again.
  const handleUndo = useCallback(() => {
    if (canRestoreClear) {
      setStrokes(clearedStrokes);
      setClearedStrokes(null);
      return;
    }
    setStrokes((prev) => undoStrokes(prev));
  }, [canRestoreClear, clearedStrokes]);
  useBoardUndoShortcut({ locked: !loaded || rerenderOpen, boardUndo: { count: strokes.length || (canRestoreClear ? 1 : 0) }, onUndo: handleUndo, fromChoices: true });
  const handleClear = useCallback(() => {
    setClearedStrokes(strokes);
    setStrokes([]);
  }, [strokes]);
  // The canvas stays mounted (it reports dims) but accepts no edits until the saved
  // strokes are known; otherwise a save would replace them unseen.
  const handleStrokesChange = useCallback((next) => {
    if (!loaded) return;
    setStrokes(next);
    setClearedStrokes(null);
  }, [loaded]);
  const retryLoad = useCallback(() => {
    setLoadResult({ key: mediaKey, status: 'pending' });
    setLoadNonce((n) => n + 1);
  }, [mediaKey]);

  const [save, saving] = useAsyncAction(async () => {
    if (!dims) throw new Error('Canvas not ready');
    if (!loaded) throw new Error('Saved annotation has not loaded');
    const png = canvasApiRef.current?.exportPng?.() || undefined;
    const res = await saveMediaSketch(mediaKey, {
      width: dims.w,
      height: dims.h,
      strokes,
      png,
    }, { silent: true });
    setSavedStrokes(strokes);
    return res;
  }, { errorMessage: 'Failed to save annotation' });

  const dirty = loaded && strokes !== savedStrokes && (strokes.length > 0 || savedStrokes.length > 0);
  const routeGuard = useUnsavedChangesGuard(dirty);
  const discardAndLeave = useCallback(() => {
    setStrokes(savedStrokes);
    setClearedStrokes(null);
    routeGuard.proceed();
  }, [savedStrokes, routeGuard]);

  const noun = isBlank ? 'Sketch' : 'Annotation';
  // Media History does not list sketches; the Annotate page does.
  const backPath = returnTo || (isBlank ? '/media/annotate' : '/media/history');
  const backLabel = /^\/media\/history(\?|$)/.test(backPath) ? 'Media History' : 'Back';

  const handleSave = useCallback(async () => {
    const res = await save();
    if (res) toast.success(strokes.length ? `${noun} saved` : `${noun} cleared`);
  }, [save, strokes.length, noun]);

  const handleExport = useCallback(() => {
    const dataUrl = canvasApiRef.current?.exportPng?.();
    if (!dataUrl) { toast.error('Nothing to export yet'); return; }
    const a = document.createElement('a');
    a.href = dataUrl;
    a.download = isBlank ? `sketch-${parsed?.ref || 'canvas'}.png` : `annotated-${parsed?.ref || 'image'}.png`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  }, [parsed, isBlank]);

  const strengthMin = regenInfo?.strengthMin ?? 0.02;
  const strengthMax = regenInfo?.strengthMax ?? 0.6;
  const regenAvailable = !!regenInfo?.available;
  // The server's view of the re-render's model input, including the source image's carried negative prompt (#18642).
  const typedRerenderPrompt = rerenderPrompt.trim();
  const previewRerender = useCallback((body, options) => previewRegenerate(parsed.ref, body, options), [parsed?.ref]);
  const rerenderPreview = useModelInputPreview(previewRerender, { prompt: typedRerenderPrompt, annotated: true }, {
    enabled: rerenderOpen && regenAvailable && isImage && typedRerenderPrompt.length > 0,
  });
  // The dialog can open before the check names the model's bounds.
  const strength = clamp(rerenderStrength, strengthMin, strengthMax);
  const regenModelLabel = regenInfo?.modelId || 'local FLUX img2img';

  // Persist the annotation (writes the flattened PNG sidecar the server uses as
  // the img2img init image), then enqueue the re-render. Both API calls are
  // silent so useAsyncAction owns the single error toast.
  const [rerender, rerendering] = useAsyncAction(async () => {
    if (!dims) throw new Error('Canvas not ready');
    if (!loaded) throw new Error('Saved annotation has not loaded');
    if (strokes.length === 0) throw new Error('Draw over the image before re-rendering');
    const png = canvasApiRef.current?.exportPng?.() || undefined;
    await saveMediaSketch(mediaKey, { width: dims.w, height: dims.h, strokes, png }, { silent: true });
    setSavedStrokes(strokes);
    return rerenderWithAnnotations(parsed.ref, {
      strength,
      prompt: rerenderPrompt.trim() || undefined,
    });
  }, { errorMessage: 'Failed to start re-render' });

  const handleRerender = useCallback(async () => {
    const res = await rerender();
    if (!res) return;
    setRerenderOpen(false);
    const message = 'Re-rendering with your annotations. The result will appear in Media History';
    if (backLabel === 'Media History') toast.success(message);
    else {
      toast.success(({ id }) => (
        <span>
          Re-rendering with your annotations. The result will appear in{' '}
          <Link to="/media/history" onClick={() => toast.dismiss(id)} className="inline-flex items-center text-port-accent underline pointer-coarse:min-h-11">Media History</Link>
        </span>
      ), { duration: 10000, label: message });
    }
    navigate(backPath);
  }, [rerender, navigate, backPath, backLabel]);

  if (!isSupported) {
    const showEmpty = recentSketches.loaded && recentSketches.items.length === 0;
    return (
      <div className="h-full overflow-y-auto p-4 md:p-6 max-w-3xl mx-auto text-sm text-gray-400">
        <Link to="/media/history" className="text-port-accent hover:underline inline-flex items-center gap-1">
          <ArrowLeft className="w-4 h-4" /> Back to Media History
        </Link>
        <div className="mt-6 bg-port-card border border-port-border rounded-xl p-8 text-center">
          <ImageOff className="w-8 h-8 mx-auto mb-2 text-gray-600" />
          <p className="text-gray-300 font-medium">
            {mediaKey ? 'That media is no longer available' : showEmpty ? 'Nothing selected to annotate' : 'Annotate'}
          </p>
          <p className="mt-2">
            {mediaKey
              ? 'Only generated images or blank-canvas sketches can be annotated. This link points at an unsupported or missing item.'
              : 'Draw over a generated image to mark it up (and optionally re-render it guided by your marks), or start from an empty canvas.'}
          </p>
          <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
            <Link
              to="/media/history"
              className="port-btn port-btn-primary gap-1.5"
            >
              <Images className="w-4 h-4" /> Choose media
            </Link>
            <button
              type="button"
              onClick={() => navigate(`/media/annotate/${encodeURIComponent(`sketch:${uuidv4()}`)}`)}
              className="px-3 py-1.5 text-sm bg-port-card border border-port-border text-gray-200 rounded hover:bg-port-border inline-flex items-center gap-1.5"
            >
              <Pencil className="w-4 h-4" /> Blank canvas
            </button>
          </div>
        </div>
        {!mediaKey && !showEmpty && (
          <section className="mt-6" aria-labelledby="recent-sketches-heading">
            <h2 id="recent-sketches-heading" className="mb-3 text-base font-medium text-gray-200">Recent sketches</h2>
            {recentSketches.items.length > 0 && (
              <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4">
                {recentSketches.items.map((sketch) => (
                  <li key={sketch.id} className="min-w-0"><RecentSketchTile sketch={sketch} /></li>
                ))}
              </ul>
            )}
            {recentSketches.error ? (
              <ListLoadError what="recent sketches" onRetry={recentSketches.loadMore} className="mt-3" />
            ) : recentSketches.loaded && recentSketches.hasMore ? (
              <button
                type="button"
                onClick={recentSketches.loadMore}
                disabled={recentSketches.loading}
                className="mt-3 min-h-11 rounded border border-port-border bg-port-card px-3 text-port-accent hover:bg-port-border disabled:opacity-50"
              >
                {recentSketches.loading ? 'Loading…' : 'Show more'}
              </button>
            ) : !recentSketches.loaded && (
              <p role="status">Loading recent sketches…</p>
            )}
          </section>
        )}
      </div>
    );
  }

  return (
    <div className="flex flex-col h-full overflow-y-auto [--port-sticky-top-offset:7rem] md:[--port-sticky-top-offset:5rem]">
      <UnsavedChangesConfirm
        guard={routeGuard}
        when={!saving && !rerendering}
        question={`Discard your unsaved ${noun.toLowerCase()}?`}
        label={`Discard unsaved ${noun.toLowerCase()}`}
        onDiscard={discardAndLeave}
      />
      <div className="p-3 md:p-4 border-b border-port-border flex flex-wrap items-center gap-2 sticky top-0 bg-port-bg/95 backdrop-blur z-10">
        <BackLink to={backPath} aria-label={backLabel} className="min-h-[44px] min-w-[44px] justify-center text-gray-400 hover:text-white inline-flex items-center gap-1 text-sm mr-1" title={backLabel === 'Back' ? 'Back' : `Back to ${backLabel}`}>
          <ArrowLeft className="w-4 h-4" /> <span className="max-sm:sr-only">{backLabel}</span>
        </BackLink>

        {/* Draw / erase */}
        <div className="flex rounded-lg overflow-hidden border border-port-border">
          <button
            type="button"
            onClick={() => setMode('draw')}
            className={`pointer-coarse:min-h-11 px-2.5 py-1.5 text-xs flex items-center gap-1 ${mode === 'draw' ? 'bg-port-accent text-port-on-accent' : 'bg-port-card text-gray-300 hover:bg-port-border'}`}
            aria-pressed={mode === 'draw'}
          >
            <Pencil className="w-3.5 h-3.5" /> Draw
          </button>
          <button
            type="button"
            onClick={() => setMode('erase')}
            className={`pointer-coarse:min-h-11 px-2.5 py-1.5 text-xs flex items-center gap-1 ${mode === 'erase' ? 'bg-port-accent text-port-on-accent' : 'bg-port-card text-gray-300 hover:bg-port-border'}`}
            aria-pressed={mode === 'erase'}
          >
            <Eraser className="w-3.5 h-3.5" /> Erase
          </button>
        </div>

        {/* Color swatches */}
        <div className="flex flex-wrap items-center gap-1">
          {COLOR_SWATCHES.map((c) => (
            <button
              key={c}
              type="button"
              onClick={() => { setColor(c); setMode('draw'); }}
              className="w-6 h-6 pointer-coarse:min-h-11 pointer-coarse:min-w-11 inline-flex items-center justify-center"
              title={`Color ${c}`}
              aria-label={`Color ${c}`}
              aria-pressed={color === c && mode === 'draw'}
            ><span className={`w-6 h-6 rounded-full border-2 border-port-border ${color === c && mode === 'draw' ? 'outline-2 outline-port-accent' : ''}`} style={{ backgroundColor: c }} /></button>
          ))}
          <label htmlFor="annotate-color" className="sr-only">Custom color</label>
          <input
            id="annotate-color"
            type="color"
            value={color}
            onChange={(e) => { setColor(e.target.value); setMode('draw'); }}
            className="w-6 h-6 pointer-coarse:w-11 pointer-coarse:h-11 rounded cursor-pointer bg-transparent border border-port-border"
            title="Custom color"
          />
        </div>

        {/* Brush size */}
        <div className="flex items-center gap-1.5">
          <label htmlFor="annotate-size" className="text-xs text-gray-400">Size</label>
          <input
            id="annotate-size"
            type="range"
            min={MIN_SIZE}
            max={MAX_SIZE}
            value={size}
            onChange={(e) => setSize(clampSize(e.target.value))}
            className="w-20 md:w-28 accent-port-accent"
          />
          <span className="text-xs text-gray-400 w-5 tabular-nums">{size}</span>
        </div>

        <div className="flex flex-wrap items-center gap-1 ml-auto">
          <button
            type="button"
            onClick={() => setFullWidth((on) => !on)}
            className="px-2 py-1.5 text-xs bg-port-card border border-port-border rounded hover:bg-port-border inline-flex items-center justify-center gap-1 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
            title={fullWidth ? 'Show the whole picture' : 'Use the full width, to draw details'}
          >
            {fullWidth ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />} <span className="max-sm:sr-only">{fullWidth ? 'Fit' : 'Full width'}</span>
          </button>
          <button
            type="button"
            onClick={handleUndo}
            disabled={!loaded || (strokes.length === 0 && clearedStrokes === null)}
            className="px-2 py-1.5 text-xs bg-port-card border border-port-border rounded hover:bg-port-border disabled:opacity-40 inline-flex items-center justify-center gap-1 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
            title={`${canRestoreClear ? 'Undo clear' : 'Undo last stroke'} (${modKey}+Z)`}
          >
            <Undo2 className="w-3.5 h-3.5" /> <span className="max-sm:sr-only">Undo</span>
          </button>
          <button
            type="button"
            onClick={handleClear}
            disabled={!loaded || strokes.length === 0}
            className="px-2 py-1.5 text-xs bg-port-card border border-port-border rounded hover:bg-port-border disabled:opacity-40 inline-flex items-center justify-center gap-1 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
            title="Clear all strokes"
          >
            <Trash2 className="w-3.5 h-3.5" /> <span className="max-sm:sr-only">Clear</span>
          </button>
          <button
            type="button"
            onClick={handleExport}
            disabled={!dims}
            className="px-2 py-1.5 text-xs bg-port-card border border-port-border rounded hover:bg-port-border disabled:opacity-40 inline-flex items-center justify-center gap-1 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
            title="Download flattened PNG"
          >
            <Download className="w-3.5 h-3.5" /> <span className="max-sm:sr-only">Export</span>
          </button>
          <button
            type="button"
            onClick={handleSave}
            disabled={saving || !dims || !loaded}
            className="px-3 py-1.5 text-xs bg-port-card border border-port-border text-gray-200 rounded hover:bg-port-border disabled:opacity-40 inline-flex items-center gap-1 pointer-coarse:min-h-11"
            title={`Save ${noun.toLowerCase()}`}
          >
            <Save className="w-3.5 h-3.5" /> {saving ? 'Saving…' : 'Save'}
          </button>
          {/* Re-render is img2img over an existing generated image — only for the
              overlay (image) mode. A blank sketch has no source render to feed. */}
          {isImage ? (
            <button
              type="button"
              onClick={() => setRerenderOpen(true)}
              disabled={!dims || !loaded || strokes.length === 0}
              className="port-studio-btn port-studio-btn-primary gap-1 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
              title={strokes.length === 0 ? 'Draw over the image first' : 'Re-render this image guided by your annotations'}
            >
              <Wand2 className="w-3.5 h-3.5" /> <span className="max-sm:sr-only">Re-render</span>
            </button>
          ) : null}
        </div>
      </div>

      <div className={`flex-1 p-3 md:p-6 flex justify-center ${fullWidth ? 'items-start' : ''}`}>
        {imageError ? (
          <div className="bg-port-card border border-port-border rounded-xl p-8 text-center text-sm text-gray-400 max-w-md">
            <ImageOff className="w-8 h-8 mx-auto mb-2 text-gray-600" />
            Couldn't load this image. It may have been deleted or not yet synced from a peer.
            <div className="mt-3">
              <BackLink to={backPath} className="inline-flex items-center text-port-accent hover:underline pointer-coarse:min-h-11">← {backLabel === 'Back' ? 'Back' : `Back to ${backLabel}`}</BackLink>
            </div>
          </div>
        ) : (
          <div className="w-full max-w-4xl flex flex-col">
            {loadStatus === 'pending' && <div className="text-gray-500 text-sm mb-2">Loading saved {noun.toLowerCase()}…</div>}
            {loadStatus === 'failed' && (
              <div role="alert" className="mb-2 flex flex-wrap items-center gap-2 rounded-lg border border-port-error/40 bg-port-error/10 px-3 py-2 text-sm text-port-error">
                <span>Couldn’t load the saved {noun.toLowerCase()}. Editing and saving are paused so it isn’t overwritten.</span>
                <button
                  type="button"
                  onClick={retryLoad}
                  className="pointer-coarse:min-h-11 px-2.5 py-1 text-xs bg-port-card border border-port-border text-gray-200 rounded hover:bg-port-border inline-flex items-center gap-1"
                >
                  <RefreshCw className="w-3.5 h-3.5" /> Retry
                </button>
              </div>
            )}
            {typeof continuityNote === 'string' && <p className="whitespace-pre-wrap break-words text-sm text-port-warning">{continuityNote}</p>}
            <div className={`flex justify-center items-start ${fullWidth ? '' : 'flex-1 min-h-60 [container-type:size]'}`}>
              <AnnotationCanvas
                key={mediaKey}
                ref={canvasApiRef}
                fit={!fullWidth}
                imageSrc={imageSrc}
                blankWidth={blankWidth}
                blankHeight={blankHeight}
                strokes={strokes}
                tool={tool}
                onStrokesChange={handleStrokesChange}
                onImageLoad={reportSize}
                onImageError={() => setBrokenKey(mediaKey)}
              />
            </div>
          </div>
        )}
      </div>

      <Modal
        open={rerenderOpen}
        onClose={() => !rerendering && setRerenderOpen(false)}
        size="sm"
        closeOnBackdrop={!rerendering}
        closeOnEsc={!rerendering}
        ariaLabel="Re-render with annotations"
        panelClassName="bg-port-card border border-port-border rounded-xl p-5 text-sm"
      >
        <h2 className="text-base font-semibold text-white flex items-center gap-2">
          <Wand2 className="w-4 h-4 text-port-accent" /> Re-render with annotations
        </h2>
        <p className="text-gray-400 mt-1 text-xs">
          Your drawing is flattened onto the image and fed back through img2img so the marks reshape the render.
        </p>

        {/* Provider/model visible before any AI call runs (no cold-bootstrap). */}
        {regenAvailable && (
          <div className="mt-3 rounded-lg bg-port-bg border border-port-border px-3 py-2 text-xs">
            <span className="text-gray-500">Renders locally via </span>
            <span className="text-gray-200 font-mono">{regenModelLabel}</span>
          </div>
        )}

        {regen.failed ? (
          <ListLoadError verb="check" what="the local model" onRetry={() => setRegenNonce((n) => n + 1)} className="mt-3" />
        ) : !regenInfo ? (
          <p role="status" className="mt-3 text-xs text-port-text-muted">Checking the local model…</p>
        ) : !regenAvailable ? (
          <div className="mt-3 text-xs text-port-warning">
            {regenInfo.reason || 'Local img2img isn’t available on this install. A local FLUX runner is required to re-render.'}{' '}
            <Link to="/models/media" className="ml-1 inline-flex min-h-11 items-center text-port-accent underline">Set up a model</Link>
          </div>
        ) : (
          <>
            <div className="mt-4">
              <label htmlFor="rerender-prompt" className="block text-xs text-gray-400 mb-1">
                Prompt <span className="text-gray-600">(optional — steer the redraw)</span>
              </label>
              <textarea
                id="rerender-prompt"
                value={rerenderPrompt}
                onChange={(e) => setTypedPrompt(e.target.value)}
                rows={2}
                placeholder="Leave blank to let the annotations alone guide the redraw"
                className="w-full rounded-lg bg-port-bg border border-port-border px-3 py-2 text-sm text-gray-200 resize-none focus:outline-hidden focus:border-port-accent"
              />
              <div className="mt-2"><ModelInputPreview preview={rerenderPreview} prompt={rerenderPrompt} /></div>
            </div>

            <div className="mt-3">
              <label htmlFor="rerender-strength" className="flex items-center justify-between text-xs text-gray-400 mb-1">
                <span>Strength <span className="text-gray-600">(how much to change)</span></span>
                <span className="text-gray-300 tabular-nums">{strength.toFixed(2)}</span>
              </label>
              <input
                id="rerender-strength"
                type="range"
                min={strengthMin}
                max={strengthMax}
                step={0.01}
                value={strength}
                onChange={(e) => setRerenderStrength(parseFloat(e.target.value))}
                className="w-full accent-port-accent"
              />
            </div>
          </>
        )}

        <div className="mt-5 flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={() => setRerenderOpen(false)}
            disabled={rerendering}
            className="px-3 py-1.5 text-xs bg-port-card border border-port-border rounded hover:bg-port-border disabled:opacity-40"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={handleRerender}
            disabled={rerendering || !regenAvailable}
            className="port-studio-btn port-studio-btn-primary gap-1"
          >
            {rerendering ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Wand2 className="w-3.5 h-3.5" />}
            {rerendering ? 'Starting…' : 'Re-render'}
          </button>
        </div>
      </Modal>
    </div>
  );
}
