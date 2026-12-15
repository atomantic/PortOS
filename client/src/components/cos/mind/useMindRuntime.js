import { useCallback, useEffect, useRef, useState } from 'react';
import { subscribeSocketEvent } from '../../../hooks/useSocketEvent';
import useMounted from '../../../hooks/useMounted';
import {
  getPersistentMindRuntime,
  getPersistentMindVisibility,
} from '../../../services/apiAgents.js';

export default function useMindRuntime(socket) {
  const [runtimeSample, setRuntimeSample] = useState(null);
  const runtime = runtimeSample?.value ?? null;
  const [runtimeError, setRuntimeError] = useState(null);
  const [runtimeLoading, setRuntimeLoading] = useState(true);
  const [visibility, setVisibility] = useState(null);
  const [visibilityError, setVisibilityError] = useState(null);
  const [visibilityLoading, setVisibilityLoading] = useState(true);
  // FaceTime Audio call state — broadcast from callSession.js regardless of
  // which tab (if any) is the call host, so this chip shows/hides even when
  // the audio itself is carried by /voice/call-host in another tab.
  const [callState, setCallState] = useState(null);
  const [hangingUp, setHangingUp] = useState(false);
  const runtimePendingRef = useRef(false);
  const deferredRuntimeRef = useRef(false);
  const runtimeLoadedRef = useRef(false);
  const visibilityPendingRef = useRef(false);
  const deferredVisibilityRef = useRef(false);
  const deferredVisibilityRefreshRef = useRef(false);
  const visibilityLoadedRef = useRef(false);
  const runtimeMountedRef = useMounted();

  const loadRuntime = useCallback(async () => {
    if (!runtimeMountedRef.current) return;
    if (runtimePendingRef.current) {
      deferredRuntimeRef.current = true;
      return;
    }
    runtimePendingRef.current = true;
    if (!runtimeLoadedRef.current) setRuntimeLoading(true);
    try {
      const response = await getPersistentMindRuntime({ silent: true });
      if (!runtimeMountedRef.current) return;
      setRuntimeSample({ value: response, receivedAt: Date.now() });
      runtimeLoadedRef.current = true;
      setRuntimeError(null);
    } catch (error) {
      if (runtimeMountedRef.current) {
        setRuntimeError(error?.message || 'Could not refresh runtime telemetry');
      }
    } finally {
      if (runtimeMountedRef.current) setRuntimeLoading(false);
      runtimePendingRef.current = false;
      if (runtimeMountedRef.current && deferredRuntimeRef.current) {
        deferredRuntimeRef.current = false;
        void loadRuntime();
      }
    }
  }, [runtimeMountedRef]);

  const loadVisibility = useCallback(async ({ refresh = false } = {}) => {
    if (!runtimeMountedRef.current) return;
    if (visibilityPendingRef.current) {
      deferredVisibilityRef.current = true;
      deferredVisibilityRefreshRef.current ||= refresh;
      return;
    }
    visibilityPendingRef.current = true;
    if (refresh || !visibilityLoadedRef.current) setVisibilityLoading(true);
    try {
      const response = await getPersistentMindVisibility({ refresh, silent: true });
      if (!runtimeMountedRef.current) return;
      setVisibility(response);
      visibilityLoadedRef.current = true;
      setVisibilityError(null);
    } catch (error) {
      if (runtimeMountedRef.current) {
        setVisibilityError(error?.message || 'Could not refresh environment visibility');
      }
    } finally {
      if (runtimeMountedRef.current) setVisibilityLoading(false);
      visibilityPendingRef.current = false;
      if (runtimeMountedRef.current && deferredVisibilityRef.current) {
        deferredVisibilityRef.current = false;
        const deferredRefresh = deferredVisibilityRefreshRef.current;
        deferredVisibilityRefreshRef.current = false;
        void loadVisibility({ refresh: deferredRefresh });
      }
    }
  }, [runtimeMountedRef]);

  useEffect(() => {
    const onCallState = (snapshot) => setCallState(snapshot?.error ? null : snapshot);
    const stopCallState = subscribeSocketEvent('voice:call:state', onCallState, socket);
    return () => stopCallState();
  }, [socket]);

  // No ack — the chip's own next `voice:call:state` broadcast (active: false)
  // is the actual confirmation, same as the call-host page's own hangup.
  const hangUpCall = useCallback(() => {
    setHangingUp(true);
    socket.emit('voice:call:hangup');
  }, [socket]);

  useEffect(() => {
    if (!callState?.active) setHangingUp(false);
  }, [callState?.active]);

  return {
    runtime, runtimeSample, runtimeLoading, runtimeError, loadRuntime,
    visibility, visibilityLoading, visibilityError, loadVisibility,
    callState, hangingUp, hangUpCall,
  };
}
