// Responsive, theme-reactive, reduced-motion-safe 2D canvas host for functional greeble instruments.

import { memo, useEffect, useRef } from 'react';
import { readGreeblePalette, subscribeGreebleTheme, toneRgb } from './greebleTheme.js';
import { drawCalibrationSweep } from './greeblePrimitives.js';

const CALIBRATION_MS = 650;

function prefersReducedMotion() {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return true;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function GreebleCanvas({
  render,
  renderProps,
  animate = false,
  interactive = true,
  width,
  height,
  className = '',
  title,
  ariaLabel,
  decorative = false,
}) {
  const canvasRef = useRef(null);
  const renderRef = useRef(render);
  const propsRef = useRef(renderProps);
  const animateRef = useRef(animate);
  const interactiveRef = useRef(interactive);
  const sizeRef = useRef({ width, height });
  const stateRef = useRef({});
  const pingRef = useRef(-Infinity);
  const paletteRef = useRef(null);
  const kickRef = useRef(null);

  renderRef.current = render;
  propsRef.current = renderProps;
  animateRef.current = animate;
  interactiveRef.current = interactive;
  sizeRef.current = { width, height };

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return undefined;

    let ctx;
    try {
      ctx = canvas.getContext('2d');
    } catch {
      ctx = null;
    }
    if (!ctx) return undefined;

    paletteRef.current = readGreeblePalette();

    let rafId = 0;
    let visible = true;
    let cssW = canvas.clientWidth || (typeof sizeRef.current.width === 'number' ? sizeRef.current.width : 120);
    let cssH = canvas.clientHeight || (typeof sizeRef.current.height === 'number' ? sizeRef.current.height : 48);
    let dpr = Math.max(1, Math.min(2, window.devicePixelRatio || 1));
    let elapsed = 0;
    let lastNow = 0;
    let reduced = prefersReducedMotion();

    const syncBackingSize = () => {
      const fallbackW = typeof sizeRef.current.width === 'number' ? sizeRef.current.width : 0;
      const fallbackH = typeof sizeRef.current.height === 'number' ? sizeRef.current.height : 0;
      const nextW = canvas.clientWidth || fallbackW;
      const nextH = canvas.clientHeight || fallbackH;
      if (!nextW || !nextH) return;
      cssW = nextW;
      cssH = nextH;
      dpr = Math.max(1, Math.min(2, window.devicePixelRatio || 1));
      const targetW = Math.max(1, Math.round(cssW * dpr));
      const targetH = Math.max(1, Math.round(cssH * dpr));
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }
    };

    const paint = (now) => {
      syncBackingSize();
      if (!cssW || !cssH) return;
      const palette = paletteRef.current || readGreeblePalette();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, cssW, cssH);
      renderRef.current(
        ctx,
        { w: cssW, h: cssH, dpr, palette, t: reduced ? 0 : elapsed, state: stateRef.current },
        propsRef.current,
      );
      const pingAge = now - pingRef.current;
      if (!reduced && pingAge >= 0 && pingAge < CALIBRATION_MS) {
        const accentRgb = toneRgb(palette, propsRef.current?.tone || 'accent');
        drawCalibrationSweep(ctx, cssW, cssH, pingAge / CALIBRATION_MS, palette, accentRgb, dpr);
      }
    };

    const needsLoop = (now) => {
      if (reduced || !visible || document.hidden) return false;
      const pingActive = now - pingRef.current >= 0 && now - pingRef.current < CALIBRATION_MS;
      return Boolean(animateRef.current || pingActive);
    };

    const step = (now) => {
      rafId = 0;
      const dt = lastNow ? Math.min(80, now - lastNow) * 0.001 : 0;
      lastNow = now;
      if (animateRef.current && !reduced) elapsed += dt;
      paint(now);
      if (needsLoop(now)) {
        rafId = requestAnimationFrame(step);
      }
    };

    const kick = () => {
      if (rafId) return;
      lastNow = 0;
      const now = typeof performance !== 'undefined' ? performance.now() : 0;
      paint(now);
      if (needsLoop(now)) {
        rafId = requestAnimationFrame(step);
      }
    };

    const stop = () => {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
    };

    const handleVisibility = () => {
      if (document.hidden) stop();
      else kick();
    };

    const handleClick = () => {
      if (!interactiveRef.current || reduced) return;
      pingRef.current = typeof performance !== 'undefined' ? performance.now() : 0;
      kick();
    };

    const media = typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)')
      : null;
    const handleMotionChange = () => {
      reduced = Boolean(media?.matches);
      stop();
      kick();
    };
    media?.addEventListener?.('change', handleMotionChange);

    let resizeObserver = null;
    if (typeof ResizeObserver === 'function') {
      resizeObserver = new ResizeObserver(() => kick());
      resizeObserver.observe(canvas);
    }

    let intersectionObserver = null;
    if (typeof IntersectionObserver === 'function') {
      intersectionObserver = new IntersectionObserver(([entry]) => {
        visible = Boolean(entry?.isIntersecting);
        if (!visible) stop();
        else kick();
      });
      intersectionObserver.observe(canvas);
    }

    const unsubscribeTheme = subscribeGreebleTheme((nextPalette) => {
      paletteRef.current = nextPalette;
      kick();
    });

    document.addEventListener('visibilitychange', handleVisibility);
    canvas.addEventListener('click', handleClick);

    kickRef.current = kick;
    kick();

    return () => {
      kickRef.current = null;
      stop();
      resizeObserver?.disconnect();
      intersectionObserver?.disconnect();
      unsubscribeTheme();
      document.removeEventListener('visibilitychange', handleVisibility);
      canvas.removeEventListener('click', handleClick);
      media?.removeEventListener?.('change', handleMotionChange);
    };
  }, []);

  useEffect(() => {
    kickRef.current?.();
  }, [animate, interactive, width, height, renderProps]);

  const style = {};
  if (width) style.width = typeof width === 'number' ? `${width}px` : width;
  if (height) style.height = typeof height === 'number' ? `${height}px` : height;

  const accessibility = decorative
    ? { 'aria-hidden': 'true' }
    : { role: 'img', 'aria-label': ariaLabel || title || 'Telemetry instrument' };

  return (
    <canvas
      ref={canvasRef}
      style={style}
      title={title}
      className={`block shrink-0 select-none ${interactive ? 'cursor-crosshair' : ''} ${className}`}
      {...accessibility}
    />
  );
}

export default memo(GreebleCanvas);
