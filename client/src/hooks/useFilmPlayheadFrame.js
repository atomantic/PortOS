// Capture the live media frame at the editor playhead for Film Look and Effects previews, and track the shot under the playhead.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { filmTimeline } from '../../../server/lib/musicVideo/filmTimeline.js';
import { timelineShotAt } from '../lib/musicVideoTimeline.js';

const MAX_CAPTURE_DIM = 360;
const PLAY_CAPTURE_INTERVAL_MS = 280;
const SETTLE_CAPTURE_MS = 120;
const JPEG_QUALITY = 0.82;
const MEDIA_EVENTS = ['loadeddata', 'canplay', 'seeked', 'load'];
const EXCLUDED_CANVAS_TESTIDS = new Set(['animatic-glitch', 'animatic-wipe']);

function resolveElement(target) {
  if (!target) return null;
  if (typeof target === 'function') return target() || null;
  if (typeof target === 'object' && 'current' in target) return target.current || null;
  return target;
}

function findPictureScope(root) {
  if (!root) return null;
  if (root.matches?.('[data-preview-picture]')) return root;
  return root.querySelector?.('[data-preview-picture]') || root;
}

function isHiddenMedia(el) {
  if (!el) return true;
  if (el.getAttribute?.('aria-hidden') === 'true') return true;
  if (el.style?.opacity === '0') return true;
  if (el.dataset?.testid === 'beat-toggle-clip' && Number(el.style?.opacity || 0) <= 0) return true;
  return false;
}

function isReadyVideo(video) {
  return Boolean(
    video
    && video.tagName === 'VIDEO'
    && video.isConnected !== false
    && video.readyState >= 2
    && video.videoWidth > 0
    && video.videoHeight > 0
    && video.dataset?.ready !== 'false'
    && !isHiddenMedia(video),
  );
}

function drawSourceToDataUrl(source, sw, sh, scratchRef) {
  if (!sw || !sh || typeof document === 'undefined') return null;
  const canvas = scratchRef.current || (scratchRef.current = document.createElement('canvas'));
  const scale = Math.min(1, MAX_CAPTURE_DIM / Math.max(sw, sh));
  const width = Math.max(2, Math.round(sw * scale));
  const height = Math.max(2, Math.round(sh * scale));
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
  const ctx = canvas.getContext?.('2d');
  if (!ctx || typeof ctx.drawImage !== 'function') return null;
  try {
    ctx.clearRect(0, 0, width, height);
    ctx.drawImage(source, 0, 0, width, height);
    const url = canvas.toDataURL('image/jpeg', JPEG_QUALITY);
    const comma = typeof url === 'string' ? url.indexOf(',') : -1;
    return comma > 0 && url.startsWith('data:image/') && url.length > comma + 1 ? url : null;
  } catch {
    return null;
  }
}

function findActiveVideo(scope, videoEl) {
  if (isReadyVideo(videoEl)) return videoEl;
  if (!scope) return null;
  if (scope.tagName === 'VIDEO') return isReadyVideo(scope) ? scope : null;
  const videos = [...(scope.querySelectorAll?.('video') || [])].filter(isReadyVideo);
  return videos.find((video) => video.dataset?.ready === 'true') || videos[0] || null;
}

function findActiveCanvas(scope) {
  if (!scope) return null;
  const canvases = [...(scope.querySelectorAll?.('canvas') || [])];
  return canvases.find(
    (canvas) => !EXCLUDED_CANVAS_TESTIDS.has(canvas.dataset?.testid) && canvas.width > 0 && canvas.height > 0,
  ) || null;
}

function findActiveImageSrc(scope) {
  if (!scope) return null;
  const shown = scope.querySelector?.('img[data-shown="true"]');
  const candidates = shown ? [shown] : [...(scope.querySelectorAll?.('img') || [])];
  for (const img of candidates) {
    if (isHiddenMedia(img)) continue;
    if (img.dataset?.shown !== 'true' && (!img.complete || !(img.naturalWidth > 0))) continue;
    const src = img.getAttribute?.('src') || img.currentSrc || img.src;
    if (src) return src;
  }
  return null;
}

/**
 * Snapshot the currently displayed unfiltered media inside `root` (or explicit `videoEl`):
 * composed document canvas → ready `<video>` frame → 3D/picture `<canvas>` → loaded `<img>` src.
 */
export function capturePlayheadFrame(root, videoEl = null, scratchRef = { current: null }) {
  const scope = findPictureScope(root);
  const docCanvas = scope?.querySelector?.('canvas[data-testid="document-template-canvas"]');
  if (docCanvas && docCanvas.width > 0 && docCanvas.height > 0) {
    const drawn = drawSourceToDataUrl(docCanvas, docCanvas.width, docCanvas.height, scratchRef);
    if (drawn) return drawn;
  }

  const video = findActiveVideo(scope, videoEl);
  if (video) {
    const drawn = drawSourceToDataUrl(video, video.videoWidth, video.videoHeight, scratchRef);
    if (drawn) return drawn;
  }

  const canvas = findActiveCanvas(scope);
  if (canvas) {
    const drawn = drawSourceToDataUrl(canvas, canvas.width, canvas.height, scratchRef);
    if (drawn) return drawn;
  }

  return findActiveImageSrc(scope);
}

/** Adapt the active media's song-relative reading once, including excerpt bounds and unknown clocks. */
export function useFilmClock(songClock, songStartSec) {
  return useMemo(() => {
    if (!songClock || !songStartSec) return songClock;
    const shift = (t) => Number.isFinite(t) ? t + songStartSec : t;
    return () => {
      const reading = songClock();
      return reading && { ...reading, t: shift(reading.t), start: shift(reading.start), end: shift(reading.end) };
    };
  }, [songClock, songStartSec]);
}

/**
 * Track the shot currently under `songClock()` without re-rendering per frame:
 * updates state only when the playhead crosses into another shot.
 */
export function usePlayheadScene(scenes, songClock = null, fallbackSceneId = null, active = true) {
  const safeScenes = scenes || [];
  const shots = useMemo(() => filmTimeline({ scenes: safeScenes }).shots, [safeScenes]);
  const liveRef = useRef({ shots, songClock });
  liveRef.current = { shots, songClock };
  const [playheadId, setPlayheadId] = useState(null);

  const hasSongClock = Boolean(songClock);

  // Local-only animation loop following the media player's clock; never polls the server.
  useEffect(() => {
    if (!active || !hasSongClock) {
      setPlayheadId(null);
      return undefined;
    }
    let handle = 0;
    const sync = () => {
      const { shots: currentShots, songClock: clock } = liveRef.current;
      const reading = clock?.() || null;
      if (reading && typeof reading.t === 'number' && Number.isFinite(reading.t)) {
        const hit = timelineShotAt(currentShots, reading.t);
        const nextId = hit && reading.t < hit.endSec ? hit.sceneId : null;
        setPlayheadId((prev) => (prev === nextId ? prev : nextId));
      }
      handle = requestAnimationFrame(sync);
    };
    sync();
    return () => cancelAnimationFrame(handle);
  }, [active, hasSongClock]);

  const targetId = (active && hasSongClock ? playheadId : null) || fallbackSceneId;
  return useMemo(() => {
    if (targetId) {
      const timed = shots.find((entry) => entry.sceneId === targetId);
      if (timed) return { scene: timed.scene, number: timed.number };
      const index = safeScenes.findIndex((entry) => entry.sceneId === targetId);
      if (index >= 0) return { scene: safeScenes[index], number: index + 1 };
    }
    if (shots[0]) return { scene: shots[0].scene, number: shots[0].number };
    return safeScenes[0] ? { scene: safeScenes[0], number: 1 } : null;
  }, [targetId, shots, safeScenes]);
}

/**
 * Live image URL for the frame or clip currently at the playhead, falling back to `fallbackSrc`.
 * Captures only while `active` is true, throttled during playback and immediate on seeks/pauses.
 */
export default function useFilmPlayheadFrame({
  container = null,
  videoRef = null,
  fallbackSrc = null,
  time = 0,
  playing = false,
  songClock = null,
  active = true,
  captureWhilePlaying = true,
  revision = '',
} = {}) {
  const [captured, setCaptured] = useState(null);
  const scratchRef = useRef(null);
  const lastCaptureAtRef = useRef(0);
  const liveRef = useRef({ container, videoRef, playing, songClock, captureWhilePlaying });
  liveRef.current = { container, videoRef, playing, songClock, captureWhilePlaying };

  const hasSongClock = Boolean(songClock);
  const captureNow = useCallback(() => {
    const root = resolveElement(liveRef.current.container);
    const videoEl = resolveElement(liveRef.current.videoRef);
    const next = capturePlayheadFrame(root, videoEl, scratchRef);
    lastCaptureAtRef.current = performance.now();
    setCaptured((prev) => (prev === next ? prev : next));
  }, []);

  useEffect(() => {
    if (!active) {
      setCaptured(null);
      return undefined;
    }
    let settleHandle = 0;
    let eventFrame = 0;
    let watchFrame = 0;

    // Local-only settle timer so decoded video frames that land slightly after seeked are captured.
    const scheduleSettle = () => {
      const root = resolveElement(liveRef.current.container);
      const vid = resolveElement(liveRef.current.videoRef);
      const scope = findPictureScope(root);
      const hasDynamicMedia = Boolean(
        vid || scope?.tagName === 'VIDEO' || scope?.querySelector?.('video, canvas'),
      );
      if (!hasDynamicMedia) return;
      clearTimeout(settleHandle);
      settleHandle = setTimeout(captureNow, SETTLE_CAPTURE_MS);
    };

    captureNow();
    scheduleSettle();

    const onMediaEvent = () => {
      cancelAnimationFrame(eventFrame);
      eventFrame = requestAnimationFrame(captureNow);
    };

    const rootEl = resolveElement(container);
    const videoEl = resolveElement(videoRef);
    const fallbackListener = !rootEl && typeof container === 'function' && typeof document !== 'undefined' ? document : null;
    const targets = [...new Set([rootEl || fallbackListener, videoEl].filter((el) => el && typeof el.addEventListener === 'function'))];
    for (const target of targets) {
      for (const name of MEDIA_EVENTS) target.addEventListener(name, onMediaEvent, true);
    }

    // Local-only animation loop following the browser media clock while playing or scrubbing.
    if (playing || hasSongClock) {
      let lastClockT = liveRef.current.songClock?.()?.t ?? null;
      let wasPlaying = Boolean(liveRef.current.songClock?.()?.playing ?? playing);
      const tick = () => {
        const { songClock: clock, playing: playingFlag, captureWhilePlaying: allowDuringPlay } = liveRef.current;
        const reading = clock?.() || null;
        const isPlaying = reading ? Boolean(reading.playing) : Boolean(playingFlag);
        const now = performance.now();
        const t = reading?.t;
        const moved = typeof t === 'number' && Number.isFinite(t) && (lastClockT == null || Math.abs(t - lastClockT) > 1e-3);

        if (moved) {
          lastClockT = t;
          if (!isPlaying) {
            captureNow();
            scheduleSettle();
          } else if (allowDuringPlay && now - lastCaptureAtRef.current >= PLAY_CAPTURE_INTERVAL_MS) {
            captureNow();
          }
        } else if (isPlaying && !clock && allowDuringPlay && now - lastCaptureAtRef.current >= PLAY_CAPTURE_INTERVAL_MS) {
          captureNow();
        } else if (wasPlaying && !isPlaying) {
          captureNow();
          scheduleSettle();
        }

        wasPlaying = isPlaying;
        watchFrame = requestAnimationFrame(tick);
      };
      watchFrame = requestAnimationFrame(tick);
    }

    return () => {
      clearTimeout(settleHandle);
      cancelAnimationFrame(eventFrame);
      cancelAnimationFrame(watchFrame);
      for (const target of targets) {
        for (const name of MEDIA_EVENTS) target.removeEventListener(name, onMediaEvent, true);
      }
    };
  }, [active, container, videoRef, time, playing, hasSongClock, revision, captureNow]);

  return active ? (captured || fallbackSrc || null) : (fallbackSrc || null);
}
