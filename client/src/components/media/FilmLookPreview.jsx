import { useEffect, useId, useRef, useState } from 'react';
import { Columns2, Pause, Play } from '../icons';
import { filmLookFilterMarkup, isFilmLookNeutral, normalizeFilmLook } from '../../lib/filmLook.js';

const MOTION_FPS = 12;

/**
 * An image seen through a film look, live: the same SVG filter the render and
 * the gallery bake use, sized to the image as displayed so every radius reads
 * as it will at full size. Press and hold (or press space) on the picture to
 * see the original underneath.
 *
 * With `showControls`, adds a before/after split wipe and a live-motion toggle
 * (to preview grain, dust, scratches, flicker and breath in motion on a still).
 * `previewLabel` marks a temporary hover preview from the preset grid.
 */
export default function FilmLookPreview({
  src, alt = '', look, frame = 0, className = '', imgClassName = 'max-h-full max-w-full',
  showControls = false, previewLabel = null,
}) {
  const imgRef = useRef(null);
  const splitId = useId();
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [showOriginal, setShowOriginal] = useState(false);
  const [split, setSplit] = useState(false);
  const [splitPct, setSplitPct] = useState(50);
  const [animate, setAnimate] = useState(false);
  const [motionFrame, setMotionFrame] = useState(frame);
  const filterId = useRef(`portos-film-look-${Math.random().toString(36).slice(2, 9)}`).current;

  useEffect(() => {
    const img = imgRef.current;
    if (!img) return undefined;
    const measure = () => setSize({ width: Math.round(img.clientWidth), height: Math.round(img.clientHeight) });
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(img);
    return () => observer.disconnect();
  }, [src]);

  useEffect(() => {
    if (!animate) {
      setMotionFrame(frame);
      return undefined;
    }
    let handle = 0;
    let started = null;
    let last = frame;
    const tick = (now) => {
      if (started == null) started = now;
      const next = frame + (Math.floor(((now - started) / 1000) * MOTION_FPS) % 120);
      if (next !== last) {
        last = next;
        setMotionFrame(next);
      }
      handle = requestAnimationFrame(tick);
    };
    handle = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(handle);
  }, [animate, frame]);

  const settings = normalizeFilmLook(look);
  const activeFrame = animate ? motionFrame : frame;
  const built = settings && !isFilmLookNeutral(settings) && size.width > 0
    ? filmLookFilterMarkup(settings, { frame: activeFrame, width: size.width, height: size.height, id: filterId })
    : null;
  const filtered = built?.active && !showOriginal;
  const splitActive = split && filtered;
  const btnCls = (on) => `inline-flex min-h-[44px] items-center gap-1 rounded px-2 py-0.5 text-[10px] pointer-fine:sm:min-h-0 ${
    on ? 'bg-port-accent text-port-on-accent font-medium' : 'port-media-overlay hover:bg-port-border/80'
  }`;

  const frameEl = (
    <div
      className={`relative select-none ${className}`}
      onPointerDown={(event) => {
        if (event.target.closest('button, input')) return;
        setShowOriginal(true);
      }}
      onPointerUp={() => setShowOriginal(false)}
      onPointerCancel={() => setShowOriginal(false)}
      onPointerLeave={() => setShowOriginal(false)}
      onKeyDown={(event) => {
        if (event.target.closest('button, input')) return;
        if (event.key === ' ') { event.preventDefault(); setShowOriginal(true); }
      }}
      onKeyUp={(event) => { if (event.key === ' ') setShowOriginal(false); }}
      role="img"
      aria-label={`${alt || 'Image'} with the film look applied. Hold to compare with the original.`}
      tabIndex={0}
    >
      {built && <div aria-hidden="true" dangerouslySetInnerHTML={{ __html: built.svg }} />}
      <img
        ref={imgRef}
        src={src}
        alt=""
        draggable={false}
        onLoad={() => imgRef.current && setSize({ width: Math.round(imgRef.current.clientWidth), height: Math.round(imgRef.current.clientHeight) })}
        className={`block object-contain ${imgClassName}`}
        style={{ filter: filtered ? built.css : 'none' }}
        data-testid="film-look-image"
      />
      {splitActive && (
        <>
          <img
            src={src}
            alt=""
            aria-hidden="true"
            draggable={false}
            className={`pointer-events-none absolute inset-0 m-auto block object-contain ${imgClassName}`}
            style={{ clipPath: `inset(0 ${100 - splitPct}% 0 0)` }}
          />
          <span
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-0 w-0.5 -translate-x-1/2 bg-white/85 shadow"
            style={{ left: `${splitPct}%` }}
          />
          <span className="port-media-overlay pointer-events-none absolute top-2 left-2 rounded px-1.5 py-0.5 text-[10px]">
            Original
          </span>
          <span className="port-media-overlay pointer-events-none absolute top-2 right-2 rounded px-1.5 py-0.5 text-[10px]">
            {previewLabel || 'Film look'}
          </span>
        </>
      )}
      {previewLabel && !splitActive && (
        <span className="port-media-overlay pointer-events-none absolute top-2 left-2 rounded px-1.5 py-0.5 text-[10px] font-medium">
          Preview: {previewLabel}
        </span>
      )}
      {built?.active && !splitActive && (
        <span className="port-media-overlay pointer-events-none absolute bottom-2 left-2 rounded px-1.5 py-0.5 text-[10px]">
          {showOriginal ? 'Original' : 'Hold to compare'}
        </span>
      )}
      {showControls && (
        <div className="absolute right-2 bottom-2 flex items-center gap-1">
          <button
            type="button"
            onClick={() => setSplit((v) => !v)}
            aria-pressed={split}
            title="Toggle before/after split wipe"
            className={btnCls(split)}
          >
            <Columns2 size={11} aria-hidden="true" /> Split
          </button>
          <button
            type="button"
            onClick={() => setAnimate((v) => !v)}
            aria-pressed={animate}
            title={animate ? 'Pause animated film grain and motion' : 'Preview grain, scratches, flicker and breath in motion'}
            className={btnCls(animate)}
          >
            {animate ? <Pause size={11} aria-hidden="true" /> : <Play size={11} aria-hidden="true" />}
            {animate ? 'Pause' : 'Motion'}
          </button>
        </div>
      )}
    </div>
  );

  if (!showControls) return frameEl;
  return (
    <div className="space-y-1">
      {frameEl}
      {splitActive && (
        <div className="flex items-center gap-2 px-0.5 text-[11px] text-port-text-muted">
          <label htmlFor={splitId} className="shrink-0">Split compare</label>
          <input
            id={splitId}
            type="range"
            min={5}
            max={95}
            step={1}
            value={splitPct}
            onChange={(event) => setSplitPct(Number(event.target.value))}
            aria-label="Before and after split position"
            className="block h-5 min-w-0 flex-1 accent-port-accent"
          />
          <span className="w-8 text-right tabular-nums">{splitPct}%</span>
        </div>
      )}
    </div>
  );
}
