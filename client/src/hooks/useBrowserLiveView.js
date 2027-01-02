/**
 * Watches and controls one PortOS Browser tab: its picture, address and state, plus `control` with the actions of its holder.
 *
 * `status` is `connecting`, `live`, `paused` (this page is hidden, or the tab is behind another one)
 * or `closed`, where `end` holds the server's reason or error code. A dropped connection reconnects by
 * itself; a closed view stays closed until `retry()`, so two devices never take the view from each
 * other in turn. Use when: showing a live picture of a browser tab.
 *
 * `control`: `holder` is `none`, `you` or `other`; `ended` tells why this view lost control. A reconnect never takes
 * control back by itself. `navigation` is null, `busy` or the code of the last failure, and `answered` is false
 * while the page does not react.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { createInputQueue } from '../lib/browserLiveInput.js';
import { uuidv4 } from '../lib/uuid.js';
import socket from '../services/socket';
import { isSocketViewVisible, subscribeSocketEvent } from './useSocketEvent';
import { subscribeVisibility } from './useVisibilityEvent';

const CONNECTING = { url: '', title: '', visible: true, frameUrl: '', frameViewId: null, page: null, paused: false, end: null };
const NO_CONTROL = { holder: 'none', ended: null, navigation: null, answered: true };

const statusOf = ({ end, paused, visible, frameUrl }) => {
  if (end) return 'closed';
  if (paused || !visible) return 'paused';
  return frameUrl ? 'live' : 'connecting';
};

export default function useBrowserLiveView(targetId, { autoControl = false } = {}) {
  const [view, setView] = useState(CONNECTING);
  const [control, setControl] = useState(NO_CONTROL);
  const [attempt, setAttempt] = useState(0);
  // The current view, and the current grant of control with its queue.
  const viewIdRef = useRef(null);
  const grantRef = useRef(null);
  const autoControlConsumedRef = useRef(false);

  useEffect(() => {
    autoControlConsumedRef.current = false;
  }, [targetId]);

  useEffect(() => {
    let viewId = null;
    let ended = false;
    const setViewId = (id) => { viewId = id; viewIdRef.current = id; grantRef.current = null; };
    const update = (changes) => setView((current) => ({ ...current, ...changes }));
    const updateControl = (changes) => setControl((current) => ({ ...current, ...changes }));
    const open = () => {
      if (viewId || ended || !socket.connected || !isSocketViewVisible()) return;
      setViewId(uuidv4());
      setView(CONNECTING);
      socket.emit('browser-live:open', { viewId, targetId });
    };
    const finish = (end) => {
      setViewId(null);
      ended = true;
      setView({ ...CONNECTING, end });
      setControl(NO_CONTROL);
    };
    const own = (handler) => (payload) => { if (viewId && payload?.viewId === viewId) handler(payload); };
    const unsubscribers = [
      subscribeSocketEvent('browser-live:state', own(({ url, title, visible }) => update({ url, title, visible }))),
      subscribeSocketEvent('browser-live:frame', own(({ seq, mime, data, page }) => {
        update({ frameUrl: `data:${mime};base64,${data}`, frameViewId: viewId, page });
        socket.emit('browser-live:ack', { viewId, seq });
      })),
      subscribeSocketEvent('browser-live:control', own(({ holder, controlId, ended: reason }) => {
        if (!controlId) grantRef.current = null;
        else if (grantRef.current?.controlId !== controlId) {
          grantRef.current = { controlId, queue: createInputQueue((batch) => socket.emit('browser-live:input', { viewId, controlId, ...batch })) };
        }
        setControl((current) => (controlId
          ? { ...current, holder, ended: null }
          : { ...NO_CONTROL, holder, ended: reason ?? current.ended }));
      })),
      subscribeSocketEvent('browser-live:input-done', own(({ controlId, seq, answered }) => {
        if (grantRef.current?.controlId !== controlId) return;
        updateControl({ answered });
        grantRef.current.queue.done(seq);
      })),
      subscribeSocketEvent('browser-live:navigated', own(({ controlId, code }) => {
        if (grantRef.current?.controlId === controlId) updateControl({ navigation: code });
      })),
      subscribeSocketEvent('browser-live:closed', own(({ reason }) => finish(reason))),
      subscribeSocketEvent('browser-live:error', own(({ code }) => finish(code))),
      subscribeSocketEvent('connect', open),
      subscribeSocketEvent('disconnect', () => {
        autoControlConsumedRef.current = true;
        const controlled = Boolean(grantRef.current);
        setViewId(null);
        if (ended) return;
        setView(CONNECTING);
        setControl((current) => ({ ...NO_CONTROL, ended: controlled ? 'disconnected' : current.ended }));
      }),
      subscribeVisibility((state) => {
        const paused = state === 'hidden';
        update({ paused });
        if (viewId) socket.emit('browser-live:pause', { viewId, paused });
        else open();
      }),
    ];
    setView({ ...CONNECTING, paused: !isSocketViewVisible() });
    setControl(NO_CONTROL);
    open();
    return () => {
      for (const unsubscribe of unsubscribers) unsubscribe();
      if (viewId) socket.emit('browser-live:close', { viewId });
      setViewId(null);
    };
  }, [targetId, attempt]);

  const retry = useCallback(() => setAttempt((count) => count + 1), []);
  const take = useCallback((takeover) => {
    if (viewIdRef.current) socket.emit('browser-live:take-control', { viewId: viewIdRef.current, takeover });
  }, []);
  const release = useCallback(() => {
    if (grantRef.current) socket.emit('browser-live:release-control', { viewId: viewIdRef.current, controlId: grantRef.current.controlId });
  }, []);
  const send = useCallback((events) => grantRef.current?.queue.push(events), []);
  const navigate = useCallback((action, url) => {
    if (!grantRef.current) return;
    setControl((current) => ({ ...current, navigation: 'busy' }));
    socket.emit('browser-live:navigate', { viewId: viewIdRef.current, controlId: grantRef.current.controlId, action, url });
  }, []);
  const { frameViewId, ...viewState } = view;
  const status = statusOf(viewState);
  useEffect(() => {
    if (status !== 'live' || frameViewId !== viewIdRef.current || autoControlConsumedRef.current) return;
    autoControlConsumedRef.current = true;
    if (autoControl && control.holder === 'none') take(false);
  }, [status, frameViewId, autoControl, control.holder, take]);
  return { ...viewState, status, retry, control: { ...control, take, release, send, navigate } };
}
