/**
 * Shared accessible `<video>` wrapper that honors `prefers-reduced-motion`
 * (WCAG 2.2 SC 2.3.3 / SCR40) and renders a keyboard-focusable pause/play
 * toggle whenever native `controls` are omitted on an autoplaying or looping
 * video (WCAG 2.2 SC 2.2.2 / G4 / G186).
 *
 * When `controls` is true, renders a bare `<video>` with no wrapper `<div>` so
 * parent flex and aspect-ratio layouts remain unchanged.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import usePrefersReducedMotion from '../hooks/usePrefersReducedMotion.js';
import { Pause, Play } from './icons';

const TOGGLE_BUTTON_CLASS = [
  'port-media-overlay-strong',
  'absolute bottom-1 right-1 z-10',
  'inline-flex items-center justify-center',
  'min-h-6 min-w-6 pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px]',
  'rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-port-accent',
].join(' ');

export default function AccessibleVideo({
  ref: forwardedRef,
  src,
  autoPlay = false,
  loop = false,
  controls = false,
  muted,
  playsInline,
  className,
  wrapperClassName = '',
  wrapperStyle,
  toggleClassName = '',
  toggleLabel = 'preview',
  onPlayingChange,
  onPlay,
  onPlaying,
  onPause,
  onEnded,
  onError,
  onEmptied,
  children,
  ...rest
}) {
  const prefersReducedMotion = usePrefersReducedMotion();
  const effectiveAutoPlay = Boolean(autoPlay) && !prefersReducedMotion;
  const showToggle = !controls && (Boolean(autoPlay) || Boolean(loop));

  const videoRef = useRef(null);
  const playAttemptRef = useRef(0);
  const prevSrcRef = useRef(src);
  const onPlayingChangeRef = useRef(onPlayingChange);
  onPlayingChangeRef.current = onPlayingChange;

  const [playing, setPlaying] = useState(false);

  const setRef = useCallback(
    (node) => {
      videoRef.current = node;
      if (typeof forwardedRef === 'function') {
        forwardedRef(node);
      } else if (forwardedRef) {
        forwardedRef.current = node;
      }
    },
    [forwardedRef],
  );

  // Sync with element state on mount and reset to stopped when `src` changes.
  useEffect(() => {
    const video = videoRef.current;
    if (prevSrcRef.current !== src) {
      prevSrcRef.current = src;
      playAttemptRef.current += 1;
      setPlaying(false);
      return;
    }
    if (video && !video.paused && !video.ended) {
      setPlaying(true);
    }
  }, [src]);

  useEffect(() => () => {
    playAttemptRef.current += 1;
  }, []);

  // Imperatively pause if prefers-reduced-motion flips on while mounted.
  useEffect(() => {
    if (!prefersReducedMotion) return;
    playAttemptRef.current += 1;
    videoRef.current?.pause?.();
    setPlaying(false);
  }, [prefersReducedMotion]);

  // Keep callers with imperative effects (e.g. rAF shake loops) synchronized.
  useEffect(() => {
    onPlayingChangeRef.current?.(playing);
  }, [playing]);

  const handlePlay = (e) => {
    setPlaying(true);
    onPlay?.(e);
  };

  const handlePlaying = (e) => {
    setPlaying(true);
    onPlaying?.(e);
  };

  const handlePause = (e) => {
    playAttemptRef.current += 1;
    setPlaying(false);
    onPause?.(e);
  };

  const handleEnded = (e) => {
    if (!loop) {
      playAttemptRef.current += 1;
      setPlaying(false);
    }
    onEnded?.(e);
  };

  const handleError = (e) => {
    playAttemptRef.current += 1;
    setPlaying(false);
    onError?.(e);
  };

  const handleEmptied = (e) => {
    playAttemptRef.current += 1;
    setPlaying(false);
    onEmptied?.(e);
  };

  const handleToggle = (e) => {
    e.stopPropagation();
    const video = videoRef.current;
    if (!video) return;
    const isCurrentlyPlaying = playing || (!video.paused && !video.ended);
    if (isCurrentlyPlaying) {
      playAttemptRef.current += 1;
      video.pause?.();
      setPlaying(false);
      return;
    }
    const attempt = ++playAttemptRef.current;
    Promise.resolve(video.play?.())
      .then(() => {
        if (playAttemptRef.current !== attempt || videoRef.current !== video) return;
        setPlaying(true);
      })
      .catch(() => {
        if (playAttemptRef.current !== attempt || videoRef.current !== video) return;
        setPlaying(false);
      });
  };

  const videoElement = (
    <video
      {...rest}
      ref={setRef}
      src={src}
      className={className}
      controls={controls}
      autoPlay={effectiveAutoPlay}
      loop={loop}
      muted={muted}
      playsInline={playsInline}
      onPlay={handlePlay}
      onPlaying={handlePlaying}
      onPause={handlePause}
      onEnded={handleEnded}
      onError={handleError}
      onEmptied={handleEmptied}
    >
      {children}
    </video>
  );

  if (!showToggle) return videoElement;

  const label = playing ? `Pause ${toggleLabel}` : `Play ${toggleLabel}`;

  return (
    <div className={`relative ${wrapperClassName}`.trim()} style={wrapperStyle}>
      {videoElement}
      <button
        type="button"
        aria-label={label}
        aria-pressed={!playing}
        title={label}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={handleToggle}
        className={`${TOGGLE_BUTTON_CLASS} ${toggleClassName}`.trim()}
      >
        {playing ? <Pause size={12} aria-hidden="true" /> : <Play size={12} aria-hidden="true" />}
      </button>
    </div>
  );
}
