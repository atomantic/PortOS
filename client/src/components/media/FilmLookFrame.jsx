import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  filmLookExactFrameAttributes, filmLookFilterMarkup, filmLookMotionFrameStyle, filmLookMotionStaticLayers,
  hasFilmLookDisplay, isFilmLookNeutral, normalizeFilmLook,
} from '../../lib/filmLook.js';

// Before the box is measured (and in a test DOM that never lays out), radii
// scale to a nominal preview width rather than to nothing.
const NOMINAL = { width: 1280, height: 720 };

/**
 * Children seen through a film look, live, sized to this box so every radius
 * reads as it will at full size. `frame` is the song frame; it re-seeds the
 * grain and drives the weave, flicker and leak drift the way the render's frame
 * does. Two renderings of the same look:
 *
 * - paused (`playing` false): the exact SVG filter the render and the gallery
 *   bake use, over the whole box — static markup is memoized on look and size,
 *   and per-frame primitive attributes are patched via DOM refs;
 * - playing: `filmLookMotionStaticLayers` + `filmLookMotionFrameStyle`, CSS
 *   filter functions and blended overlay layers the compositor runs per video
 *   frame for free, because a browser re-runs an SVG filter chain over every
 *   decoded frame and the full look stalled a phone's playback after #11215.
 *   With display controls active, the preview keeps the exact filter so mask,
 *   curvature and bloom stay visible.
 *
 * A neutral look renders the children untouched.
 *
 * `frameAt` (optional) returns the song frame now. While playing, the look
 * follows it on every animation frame via direct DOM mutations with zero React
 * re-renders; a `frame` from the song's timeupdate alone moves the weave and
 * grain a few times a second, which reads as a jolt on the beat.
 */
export default function FilmLookFrame({ look, frame = 0, frameAt = null, playing = false, className = '', children }) {
  const ref = useRef(null);
  const svgHostRef = useRef(null);
  const pictureRef = useRef(null);
  const exactNodesRef = useRef(new Map());
  const overlayRefs = useRef(new Map());
  const lastAppliedRef = useRef({ key: '', frame: null });
  const [size, setSize] = useState(NOMINAL);
  const filterId = `portos-film-look-${useId().replace(/[^A-Za-z0-9_-]/g, '')}`;
  const settings = normalizeFilmLook(look);
  const active = !!settings && !isFilmLookNeutral(settings);
  const live = playing && active && !!frameAt;
  const useMotion = active && playing && !hasFilmLookDisplay(settings);
  const lookKey = active ? JSON.stringify(settings) : '';
  const staticKey = active ? `${useMotion ? 'm' : 'e'}:${filterId}:${size.width}x${size.height}:${lookKey}` : '';
  const staticKeyRef = useRef(staticKey);
  staticKeyRef.current = staticKey;

  const staticBundle = useMemo(() => {
    if (!staticKey) return { settings: null, exact: null, exactHtml: null, motion: null };
    const parsed = JSON.parse(lookKey);
    if (useMotion) {
      return {
        settings: parsed,
        exact: null,
        exactHtml: null,
        motion: filmLookMotionStaticLayers(parsed, { width: size.width, height: size.height }),
      };
    }
    const exact = filmLookFilterMarkup(parsed, { frame: 0, width: size.width, height: size.height, id: filterId, annotate: true });
    return {
      settings: parsed,
      exact,
      exactHtml: exact?.active ? { __html: exact.svg } : null,
      motion: null,
    };
  }, [staticKey, lookKey, useMotion, size.width, size.height, filterId]);

  const applyFrame = (rawFrame) => {
    const f = Math.max(0, Math.floor(rawFrame));
    const { settings: curSettings, exact, motion } = staticBundle;
    if (!curSettings) return;
    if (exact?.active) {
      if (ref.current) ref.current.setAttribute('data-film-look-frame', String(f));
      const attrs = filmLookExactFrameAttributes(curSettings, { frame: f, width: size.width, height: size.height });
      const nodes = exactNodesRef.current;
      for (const [key, values] of Object.entries(attrs)) {
        const el = nodes.get(key);
        if (!el) continue;
        for (const [attr, val] of Object.entries(values)) el.setAttribute(attr, val);
      }
    } else if (motion) {
      const style = filmLookMotionFrameStyle(curSettings, { frame: f, width: size.width, height: size.height });
      if (!style) return;
      const pic = pictureRef.current;
      if (pic) {
        pic.style.filter = style.filter || '';
        pic.style.transform = style.transform || '';
      }
      const overlays = overlayRefs.current;
      for (const [key, patch] of Object.entries(style.overlays)) {
        const el = overlays.get(key);
        if (!el) continue;
        // Half the oversized tile layer is spare on each axis: the shift slides it compositor-side.
        if (patch.shift) el.style.transform = `translate(${-patch.shift[0] * 50}%, ${-patch.shift[1] * 50}%)`;
        if (patch.color !== undefined) el.style.backgroundColor = patch.color;
        if (patch.gradient !== undefined) el.style.backgroundImage = patch.gradient;
        if (patch.opacity !== undefined) el.style.opacity = String(patch.opacity);
      }
    }
    lastAppliedRef.current = { key: staticKey, frame: f };
  };
  const applyFrameRef = useRef(applyFrame);
  applyFrameRef.current = applyFrame;

  useLayoutEffect(() => {
    const nodes = new Map();
    if (staticBundle.exact?.active && svgHostRef.current) {
      for (const el of svgHostRef.current.querySelectorAll('[data-fl]')) {
        nodes.set(el.getAttribute('data-fl'), el);
      }
    }
    exactNodesRef.current = nodes;
  }, [staticBundle]);

  useLayoutEffect(() => {
    if (!staticBundle.motion && pictureRef.current) {
      pictureRef.current.style.filter = '';
      pictureRef.current.style.transform = '';
    }
    if (!staticBundle.exact?.active && ref.current) {
      ref.current.removeAttribute('data-film-look-frame');
    }
    if (!staticKey) {
      lastAppliedRef.current = { key: '', frame: null };
      return;
    }
    applyFrameRef.current(live ? frameAt() : frame);
  }, [staticBundle, staticKey, live, frame, frameAt]);

  useEffect(() => {
    if (!live) return undefined;
    let handle = 0;
    const tick = () => {
      const next = Math.max(0, Math.floor(frameAt()));
      const last = lastAppliedRef.current;
      if (next !== last.frame || staticKeyRef.current !== last.key) {
        applyFrameRef.current(next);
      }
      handle = requestAnimationFrame(tick);
    };
    handle = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(handle);
  }, [live, frameAt]);

  useEffect(() => {
    const box = ref.current;
    if (!box || !active) return undefined;
    const measure = () => {
      if (box.clientWidth <= 0) return;
      const width = Math.round(box.clientWidth);
      const height = Math.round(box.clientHeight);
      setSize((prev) => (prev.width === width && prev.height === height ? prev : { width, height }));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    return () => observer.disconnect();
  }, [active]);

  const { exact, exactHtml, motion } = staticBundle;
  // Off, paused or playing, the children sit in one wrapper at one place in the tree, so a
  // switch between the renderings (play, pause, the look going on or off) keeps them mounted:
  // a video remounted there loads again, and its picture is gone until it has. Outside the
  // playing rendering the wrapper makes no box, so the children lay out as this box's own.
  return (
    <div ref={ref} className={`relative ${motion ? 'overflow-hidden ' : ''}${className}`} style={exact?.active ? { filter: exact.css } : undefined}
      data-film-look={motion ? 'motion' : exact?.active ? 'exact' : undefined}
      data-film-look-width={exact ? size.width : undefined} data-film-look-height={exact ? size.height : undefined}>
      {exactHtml && <div ref={svgHostRef} aria-hidden="true" dangerouslySetInnerHTML={exactHtml} />}
      <div ref={pictureRef} className={motion ? 'absolute inset-0' : 'contents'}
        data-film-look-layer={motion ? 'picture' : undefined}>{children}</div>
      {motion?.overlays.map((layer) => (
        <div
          key={layer.key}
          ref={(node) => {
            if (node) overlayRefs.current.set(layer.key, node);
            else overlayRefs.current.delete(layer.key);
          }}
          aria-hidden="true"
          data-film-look-layer={layer.key}
          className={`pointer-events-none absolute ${layer.kind === 'tile' ? 'left-0 top-0 h-[200%] w-[200%]' : 'inset-0'}`}
          style={{
            mixBlendMode: layer.blend,
            ...(layer.kind === 'tile' || !layer.dynamic ? { opacity: layer.opacity } : {}),
            ...(layer.kind === 'flat' && !layer.dynamic ? { backgroundColor: layer.color } : {}),
            ...(layer.kind === 'gradient' && !layer.dynamic ? { backgroundImage: layer.gradient } : {}),
            ...(layer.kind === 'tile' ? {
              backgroundImage: `url("${layer.image}")`,
              backgroundSize: `${layer.size[0]}px ${layer.size[1]}px`,
              backgroundRepeat: 'repeat',
            } : {}),
          }}
        />
      ))}
    </div>
  );
}
