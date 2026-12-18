import { subscribeSocketEvent, subscribeSocketReconcile } from '../../hooks/useSocketEvent';
import { useEffect, useRef, useState } from 'react';
import { useSocket } from '../../hooks/useSocket';

// Checkpoint transfers can outlive their initiating request. A terminal frame
// clears progress and asks the caller to refresh the local checkpoint cache.
// A reconnect may have dropped that terminal frame, so an active bar also asks
// for a refresh then; the server exposes no in-flight flag to clear it against.
export default function useRuntimeDownloadProgress(eventName, onSettled) {
  const socket = useSocket();
  const [download, setDownload] = useState(null);
  const settled = useRef(onSettled);
  settled.current = onSettled;
  const active = useRef(false);
  active.current = download !== null;

  useEffect(() => {
    const receive = (frame) => {
      if (!frame) return;
      if (['complete', 'error', 'canceled', 'cancelled'].includes(frame.event)) {
        setDownload(null);
        settled.current();
        return;
      }
      setDownload((previous) => ({
        model: frame.model || previous?.model || null,
        // Resolving/verifying frames don't always carry byte counters.
        received: Number.isFinite(frame.received) ? frame.received : (previous?.received ?? 0),
        total: Number.isFinite(frame.total) ? frame.total : (previous?.total ?? 0),
        message: frame.message || previous?.message || null,
      }));
    };
    const stopEventName = subscribeSocketEvent(eventName, receive, socket);
    const stopReconcile = subscribeSocketReconcile(() => {
      if (active.current) settled.current();
    });
    return () => { stopEventName(); stopReconcile(); };
  }, [eventName, socket]);

  return [download, () => setDownload(null)];
}
