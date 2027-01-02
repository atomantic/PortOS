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
const RELEASE_ACK_TIMEOUT_MS = 3000;

const statusOf = ({ end, paused, visible, frameUrl }) => {
  if (end) return 'closed';
  if (paused || !visible) return 'paused';
  return frameUrl ? 'live' : 'connecting';
};

export default function useBrowserLiveView(targetId, { autoControl = false } = {}) {
  const [view, setView] = useState(CONNECTING);
  const [control, setControl] = useState(NO_CONTROL);
  const [attempt, setAttempt] = useState(0);
  // The current view, the current grant of control with its queue, and any in-flight take-control request.
  const viewIdRef = useRef(null);
  const grantRef = useRef(null);
  const autoControlConsumedRef = useRef(false);
  const takeGenRef = useRef(0);
  const pendingTakeRef = useRef(null);
  const releaseWaitersRef = useRef(new Set());

  const settleReleaseWaiters = useCallback((predicate, result) => {
    for (const waiter of [...releaseWaitersRef.current]) {
      if (predicate(waiter)) waiter.resolve(result);
    }
  }, []);

  useEffect(() => {
    autoControlConsumedRef.current = false;
  }, [targetId]);

  useEffect(() => {
    let viewId = null;
    let ended = false;
    const setViewId = (id) => {
      const previous = viewId;
      viewId = id;
      viewIdRef.current = id;
      grantRef.current = null;
      pendingTakeRef.current = null;
      if (previous && previous !== id) settleReleaseWaiters((waiter) => waiter.viewId === previous, true);
    };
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
      subscribeSocketEvent('browser-live:control', own(({ holder, controlId, ended: reason, takeSeq }) => {
        const pending = pendingTakeRef.current?.viewId === viewId ? pendingTakeRef.current : null;
        const matchesPending = Boolean(pending && takeSeq === pending.generation);
        if (controlId && matchesPending && pending.settleOnArrival) {
          pendingTakeRef.current = null;
          grantRef.current = null;
          const settledWaiters = [...releaseWaitersRef.current].filter(
            (waiter) => waiter.viewId === viewId && waiter.pendingGeneration === pending.generation,
          );
          if (settledWaiters.length > 0 && !socket.connected) {
            for (const waiter of settledWaiters) waiter.resolve(false);
            return;
          }
          for (const waiter of settledWaiters) waiter.awaitRelease(controlId);
          socket.emit('browser-live:release-control', { viewId, controlId });
          return;
        }
        if (!controlId) {
          grantRef.current = null;
          if (matchesPending) {
            pendingTakeRef.current = null;
            settleReleaseWaiters(
              (waiter) => waiter.viewId === viewId && waiter.pendingGeneration === pending.generation,
              true,
            );
          }
        } else {
          if (matchesPending) pendingTakeRef.current = null;
          if (grantRef.current?.controlId !== controlId) {
            grantRef.current = {
              viewId,
              controlId,
              takeGeneration: matchesPending ? pending.generation : null,
              queue: createInputQueue((batch) => socket.emit('browser-live:input', { viewId, controlId, ...batch })),
            };
          }
        }
        settleReleaseWaiters(
          (waiter) => waiter.viewId === viewId && waiter.controlId != null && (!controlId || controlId !== waiter.controlId),
          true,
        );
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
  }, [targetId, attempt, settleReleaseWaiters]);

  const retry = useCallback(() => setAttempt((count) => count + 1), []);
  const take = useCallback((takeover) => {
    autoControlConsumedRef.current = true;
    const currentViewId = viewIdRef.current;
    if (!currentViewId) return;
    const generation = takeGenRef.current + 1;
    takeGenRef.current = generation;
    pendingTakeRef.current = { viewId: currentViewId, generation, settleOnArrival: false };
    settleReleaseWaiters(
      (waiter) => waiter.viewId === currentViewId && waiter.pendingGeneration != null && waiter.pendingGeneration < generation,
      true,
    );
    socket.emit('browser-live:take-control', { viewId: currentViewId, takeover, takeSeq: generation });
  }, [settleReleaseWaiters]);
  const release = useCallback(() => {
    if (grantRef.current) socket.emit('browser-live:release-control', { viewId: viewIdRef.current, controlId: grantRef.current.controlId });
  }, []);
  const waitForRelease = useCallback((targetViewId, targetControlId) => new Promise((resolve) => {
    if (viewIdRef.current !== targetViewId || grantRef.current?.controlId !== targetControlId) {
      resolve(true);
      return;
    }
    if (!socket.connected) {
      resolve(false);
      return;
    }
    const waiter = {
      viewId: targetViewId,
      controlId: targetControlId,
      pendingGeneration: null,
      timer: null,
      resolve: (ok) => {
        clearTimeout(waiter.timer);
        releaseWaitersRef.current.delete(waiter);
        resolve(ok);
      },
    };
    waiter.timer = setTimeout(() => waiter.resolve(false), RELEASE_ACK_TIMEOUT_MS);
    releaseWaitersRef.current.add(waiter);
    socket.emit('browser-live:release-control', { viewId: targetViewId, controlId: targetControlId });
  }), []);
  const waitForPendingTake = useCallback((targetViewId, targetGeneration) => new Promise((resolve) => {
    const pending = pendingTakeRef.current;
    if (viewIdRef.current !== targetViewId || pending?.viewId !== targetViewId || pending.generation !== targetGeneration) {
      resolve(true);
      return;
    }
    if (!socket.connected) {
      resolve(false);
      return;
    }
    pending.settleOnArrival = true;
    const waiter = {
      viewId: targetViewId,
      controlId: null,
      pendingGeneration: targetGeneration,
      timer: null,
      resolve: (ok) => {
        clearTimeout(waiter.timer);
        releaseWaitersRef.current.delete(waiter);
        resolve(ok);
      },
      awaitRelease: (controlId) => {
        clearTimeout(waiter.timer);
        waiter.pendingGeneration = null;
        waiter.controlId = controlId;
        waiter.timer = setTimeout(() => {
          if (viewIdRef.current === targetViewId && !grantRef.current) {
            grantRef.current = {
              viewId: targetViewId,
              controlId,
              takeGeneration: targetGeneration,
              queue: createInputQueue((batch) => socket.emit('browser-live:input', { viewId: targetViewId, controlId, ...batch })),
            };
            setControl((current) => ({ ...current, holder: 'you', ended: null }));
          }
          waiter.resolve(false);
        }, RELEASE_ACK_TIMEOUT_MS);
      },
    };
    waiter.timer = setTimeout(() => {
      if (pendingTakeRef.current?.viewId === targetViewId && pendingTakeRef.current.generation === targetGeneration) {
        pendingTakeRef.current.settleOnArrival = false;
      }
      waiter.resolve(false);
    }, RELEASE_ACK_TIMEOUT_MS);
    releaseWaitersRef.current.add(waiter);
  }), []);
  const captureHandoff = useCallback(() => {
    autoControlConsumedRef.current = true;
    return {
      viewId: viewIdRef.current,
      controlId: grantRef.current?.viewId === viewIdRef.current ? grantRef.current.controlId : null,
      pendingGeneration: pendingTakeRef.current?.viewId === viewIdRef.current ? pendingTakeRef.current.generation : null,
    };
  }, []);
  const releaseHandoff = useCallback(async (snapshot) => {
    if (!snapshot?.viewId || viewIdRef.current !== snapshot.viewId) return true;
    autoControlConsumedRef.current = true;
    if (snapshot.controlId) {
      if (grantRef.current?.viewId === snapshot.viewId && grantRef.current.controlId === snapshot.controlId) {
        return waitForRelease(snapshot.viewId, snapshot.controlId);
      }
      return true;
    }
    if (snapshot.pendingGeneration != null) {
      if (grantRef.current?.viewId === snapshot.viewId && grantRef.current.takeGeneration === snapshot.pendingGeneration) {
        return waitForRelease(snapshot.viewId, grantRef.current.controlId);
      }
      if (pendingTakeRef.current?.viewId === snapshot.viewId && pendingTakeRef.current.generation === snapshot.pendingGeneration) {
        return waitForPendingTake(snapshot.viewId, snapshot.pendingGeneration);
      }
    }
    return true;
  }, [waitForPendingTake, waitForRelease]);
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
    if (autoControl && control.holder === 'none' && viewIdRef.current) {
      const generation = takeGenRef.current + 1;
      takeGenRef.current = generation;
      pendingTakeRef.current = { viewId: viewIdRef.current, generation, settleOnArrival: false };
      socket.emit('browser-live:take-control', { viewId: viewIdRef.current, takeover: false, takeSeq: generation });
    }
  }, [status, frameViewId, autoControl, control.holder]);
  return { ...viewState, status, retry, control: { ...control, take, release, captureHandoff, releaseHandoff, send, navigate } };
}
