/**
 * Refetch on image/video completion, history changes, and optional holder changes.
 *
 * Use when: A list view that needs to refresh when new media lands.
 */

import { useEffect, useRef } from 'react';
import { subscribeSocketEvent, subscribeSocketReconcile } from './useSocketEvent';

export function useMediaCompletionRefresh({ onImageCompleted, onVideoCompleted, refreshOnHolderChange = false, delay = 250 } = {}) {
  const imageCallbackRef = useRef(onImageCompleted);
  const videoCallbackRef = useRef(onVideoCompleted);
  const timersRef = useRef({ image: null, video: null });

  useEffect(() => { imageCallbackRef.current = onImageCompleted; }, [onImageCompleted]);
  useEffect(() => { videoCallbackRef.current = onVideoCompleted; }, [onVideoCompleted]);

  useEffect(() => {
    const schedule = (kind, callbackRef) => {
      if (!callbackRef.current) return;
      if (timersRef.current[kind]) clearTimeout(timersRef.current[kind]);
      timersRef.current[kind] = setTimeout(() => {
        timersRef.current[kind] = null;
        callbackRef.current?.();
      }, delay);
    };

    const onImageDone = () => schedule('image', imageCallbackRef);
    const onVideoDone = () => {
      if (videoCallbackRef.current === imageCallbackRef.current) onImageDone();
      else schedule('video', videoCallbackRef);
    };
    // A batch can save usable videos before a later render fails or is canceled.
    const onVideoFailed = (event) => {
      if (Array.isArray(event?.results) && event.results.length > 0) onVideoDone();
    };

    // Rows merged from a peer or deleted elsewhere (server peerSyncEventBus.js).
    const onHistoryChanged = (event) => (event?.kind === 'image' ? onImageDone() : onVideoDone());

    const unsubscribe = [
      subscribeSocketEvent('image-gen:completed', onImageDone),
      subscribeSocketEvent('video-gen:completed', onVideoDone),
      subscribeSocketEvent('video-gen:failed', onVideoFailed),
      subscribeSocketEvent('video-gen:canceled', onVideoFailed),
      subscribeSocketEvent('media:history:changed', onHistoryChanged),
      subscribeSocketReconcile(() => { onImageDone(); onVideoDone(); }),
    ];
    if (refreshOnHolderChange) unsubscribe.push(subscribeSocketEvent('media:holders:changed', onImageDone));

    return () => {
      unsubscribe.forEach(stop => stop());
      Object.values(timersRef.current).forEach((timer) => {
        if (timer) clearTimeout(timer);
      });
      timersRef.current = { image: null, video: null };
    };
  }, [delay, refreshOnHolderChange]);
}
