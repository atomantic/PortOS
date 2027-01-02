/**
 * Playback, shuttle and frame steps of the source monitor's `<video>`.
 *
 * `rate` is 0 when stopped, above 0 forwards and below 0 backwards. Browsers cannot play backwards, so a rewind steps
 * the paused element each animation frame. Seeks aim at the middle of a frame, so rounding cannot show its neighbor.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { videoFrameAt } from '../../hooks/useVideoFrame.js';
import { clamp } from '../../lib/formatters';

const MAX_SHUTTLE_RATE = 8;
// Steps need a rate when a take recorded none.
const FALLBACK_FPS = 24;
const AT_END_SEC = 0.001;

export default function useSourceTransport({ videoRef, fps, lengthSec, sourceKey, onStart }) {
  const grid = fps ?? FALLBACK_FPS;
  const markFrameRef = useRef(null);
  const notifyFrame = useCallback((frame) => markFrameRef.current?.(frame), []);
  const registerMarkFrame = useCallback((fn) => {
    markFrameRef.current = fn;
    return () => {
      if (markFrameRef.current === fn) markFrameRef.current = null;
    };
  }, []);
  const [rate, setRate] = useState(0);
  const rateRef = useRef(0);
  // A seek before the file's metadata is there does nothing, so it is repeated then.
  const wantRef = useRef(null);
  const changeRate = useCallback((next) => {
    rateRef.current = next;
    setRate(next);
  }, []);

  const stop = useCallback(() => {
    changeRate(0);
    videoRef.current?.pause();
  }, [changeRate, videoRef]);

  /** The source time to mark: the start of the frame on screen, or the length of the take at its end. */
  const position = useCallback(() => {
    const video = videoRef.current;
    if (!video) return 0;
    const at = video.currentTime;
    // The file can end a little before or after its recorded length.
    const end = Math.min(lengthSec ?? Infinity, Number.isFinite(video.duration) ? video.duration : Infinity);
    if (at >= end - AT_END_SEC) return lengthSec ?? at;
    return fps ? videoFrameAt(at, fps) / fps : at;
  }, [videoRef, fps, lengthSec]);

  const seek = useCallback((sec) => {
    const video = videoRef.current;
    if (!video) return;
    stop();
    const at = clamp(sec, 0, lengthSec ?? Infinity);
    const atEnd = lengthSec != null && at >= lengthSec - AT_END_SEC;
    const wanted = fps ? Math.round(at * fps) : videoFrameAt(at, grid);
    wantRef.current = fps && !atEnd ? (wanted + 0.5) / fps : at;
    video.currentTime = wantRef.current;
    notifyFrame(wanted);
  }, [videoRef, stop, fps, grid, lengthSec, notifyFrame]);

  const step = useCallback((frames) => seek(position() + frames / grid), [seek, position, grid]);

  /** Play in a direction, 1 or -1. Again in the same direction is twice as fast. */
  const shuttle = useCallback((direction) => {
    const video = videoRef.current;
    if (!video) return;
    const current = rateRef.current;
    const next = Math.sign(current) === direction ? clamp(current * 2, -MAX_SHUTTLE_RATE, MAX_SHUTTLE_RATE) : direction;
    onStart();
    wantRef.current = null;
    changeRate(next);
    if (next < 0) {
      video.pause();
      return;
    }
    video.playbackRate = next;
    video.play().catch(() => { if (rateRef.current === next) changeRate(0); });
  }, [videoRef, onStart, changeRate]);

  const toggle = useCallback(() => (rateRef.current === 0 ? shuttle(1) : stop()), [shuttle, stop]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return undefined;
    const settle = () => { if (rateRef.current > 0) changeRate(0); };
    const land = () => { if (wantRef.current != null) video.currentTime = wantRef.current; };
    video.addEventListener('pause', settle);
    video.addEventListener('ended', settle);
    video.addEventListener('loadedmetadata', land);
    return () => {
      video.removeEventListener('pause', settle);
      video.removeEventListener('ended', settle);
      video.removeEventListener('loadedmetadata', land);
      // A removed element would play on.
      video.pause();
    };
  }, [videoRef, sourceKey, changeRate]);

  useEffect(() => {
    if (rate >= 0) return undefined;
    const video = videoRef.current;
    let at = video.currentTime;
    let last = performance.now();
    let handle = requestAnimationFrame(function rewind(now) {
      at = Math.max(0, at + (rate * (now - last)) / 1000);
      last = now;
      // A seek takes longer than a screen frame, so wait for it instead of piling them up.
      if (!video.seeking) {
        video.currentTime = at;
        notifyFrame(videoFrameAt(at, grid));
      }
      if (at === 0) {
        video.currentTime = 0;
        notifyFrame(0);
        changeRate(0);
        return;
      }
      handle = requestAnimationFrame(rewind);
    });
    return () => cancelAnimationFrame(handle);
  }, [rate, videoRef, grid, notifyFrame, changeRate]);

  return { rate, grid, position, seek, step, shuttle, toggle, stop, registerMarkFrame };
}
