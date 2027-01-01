/**
 * Watches one PortOS Browser tab: `{ status, url, title, visible, frameUrl, end, retry }`.
 *
 * `status` is `connecting`, `live`, `paused` (this page is hidden, or the tab is behind another one)
 * or `closed`, where `end` holds the server's reason or error code. A dropped connection reconnects by
 * itself; a closed view stays closed until `retry()`, so two devices never take the view from each
 * other in turn. Use when: showing a live picture of a browser tab.
 */

import { useCallback, useEffect, useState } from 'react';
import { uuidv4 } from '../lib/uuid.js';
import socket from '../services/socket';
import { isSocketViewVisible, subscribeSocketEvent } from './useSocketEvent';
import { subscribeVisibility } from './useVisibilityEvent';

const CONNECTING = { url: '', title: '', visible: true, frameUrl: '', paused: false, end: null };

const statusOf = ({ end, paused, visible, frameUrl }) => {
  if (end) return 'closed';
  if (paused || !visible) return 'paused';
  return frameUrl ? 'live' : 'connecting';
};

export default function useBrowserLiveView(targetId) {
  const [view, setView] = useState(CONNECTING);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let viewId = null;
    let ended = false;
    const update = (changes) => setView((current) => ({ ...current, ...changes }));
    const open = () => {
      if (viewId || ended || !socket.connected || !isSocketViewVisible()) return;
      viewId = uuidv4();
      setView(CONNECTING);
      socket.emit('browser-live:open', { viewId, targetId });
    };
    const finish = (end) => {
      viewId = null;
      ended = true;
      setView({ ...CONNECTING, end });
    };
    const own = (handler) => (payload) => { if (viewId && payload?.viewId === viewId) handler(payload); };
    const unsubscribers = [
      subscribeSocketEvent('browser-live:state', own(({ url, title, visible }) => update({ url, title, visible }))),
      subscribeSocketEvent('browser-live:frame', own(({ seq, mime, data }) => {
        update({ frameUrl: `data:${mime};base64,${data}` });
        socket.emit('browser-live:ack', { viewId, seq });
      })),
      subscribeSocketEvent('browser-live:closed', own(({ reason }) => finish(reason))),
      subscribeSocketEvent('browser-live:error', own(({ code }) => finish(code))),
      subscribeSocketEvent('connect', open),
      subscribeSocketEvent('disconnect', () => {
        viewId = null;
        if (!ended) setView(CONNECTING);
      }),
      subscribeVisibility((state) => {
        const paused = state === 'hidden';
        update({ paused });
        if (viewId) socket.emit('browser-live:pause', { viewId, paused });
        else open();
      }),
    ];
    setView({ ...CONNECTING, paused: !isSocketViewVisible() });
    open();
    return () => {
      for (const unsubscribe of unsubscribers) unsubscribe();
      if (viewId) socket.emit('browser-live:close', { viewId });
    };
  }, [targetId, attempt]);

  const retry = useCallback(() => setAttempt((count) => count + 1), []);
  return { ...view, status: statusOf(view), retry };
}
