/**
 * `useVideoFrame(videoRef, fps, sourceKey)` follows the frame a <video> shows on a `fps` grid, as `{ frame, lastFrame, markFrame }`.
 *
 * While the video plays it reads every presented frame (requestVideoFrameCallback), so a counter
 * keeps up with playback instead of the few `timeupdate` events a second; paused, it follows seeks.
 * `markFrame(n)` shows a frame the caller just seeked to before the video reports the seek.
 */

import { useCallback, useEffect, useState } from 'react';

/** The frame on screen at `sec`: frame n spans [n, n + 1) / fps. */
export const videoFrameAt = (sec, fps) => Math.floor((Number(sec) || 0) * fps + 1e-6);

/** A video's last frame index on the `fps` grid, or Infinity before its duration is known. */
export const videoLastFrame = (el, fps) => (Number.isFinite(el?.duration) && el.duration > 0
  ? Math.max(0, Math.ceil(el.duration * fps - 1e-6) - 1) : Infinity);

export default function useVideoFrame(videoRef, fps, sourceKey = null) {
  const [state, setState] = useState({ frame: 0, lastFrame: Infinity });

  // The ref is filled at commit, so it is read here rather than during render.
  useEffect(() => {
    const video = videoRef?.current;
    if (!video) return undefined;
    let handle = null;
    const read = (sec) => {
      const frame = videoFrameAt(sec, fps);
      const lastFrame = videoLastFrame(video, fps);
      setState((prev) => (prev.frame === frame && prev.lastFrame === lastFrame ? prev : { frame, lastFrame }));
    };
    const sync = () => read(video.currentTime);
    const canFollow = typeof video.requestVideoFrameCallback === 'function';
    const tick = (_now, meta) => {
      read(Number.isFinite(meta?.mediaTime) ? meta.mediaTime : video.currentTime);
      handle = video.requestVideoFrameCallback(tick);
    };
    const follow = () => { if (canFollow && handle == null) handle = video.requestVideoFrameCallback(tick); };
    const stop = () => {
      if (handle != null) video.cancelVideoFrameCallback?.(handle);
      handle = null;
      sync();
    };
    sync();
    if (!video.paused) follow();
    const syncEvents = ['timeupdate', 'seeked', 'loadedmetadata', 'durationchange'];
    for (const name of syncEvents) video.addEventListener(name, sync);
    video.addEventListener('play', follow);
    video.addEventListener('pause', stop);
    video.addEventListener('ended', stop);
    return () => {
      for (const name of syncEvents) video.removeEventListener(name, sync);
      video.removeEventListener('play', follow);
      video.removeEventListener('pause', stop);
      video.removeEventListener('ended', stop);
      if (handle != null) video.cancelVideoFrameCallback?.(handle);
    };
  }, [videoRef, fps, sourceKey]);

  const markFrame = useCallback((frame) => setState((prev) => (prev.frame === frame ? prev : { ...prev, frame })), []);
  return { ...state, markFrame };
}
