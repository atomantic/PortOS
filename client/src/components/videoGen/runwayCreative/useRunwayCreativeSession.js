import { useCallback, useEffect, useRef, useState } from 'react';
import {
  runwayCreativeStatus, runwayCreativeConnect, runwayCreativeCallback, runwayCreativeDisconnect,
  runwayCreativeModels,
} from '../../../services/apiRunwayCreative.js';
import { RUNWAY_CREATIVE_OPTIONS as OPTIONS } from './runwayCreativeConstants.js';
import { RUNWAY_OAUTH_RETURN_PARAMS, stripSearchParams } from './runwayCreativeSearchParams.js';

const SESSION_KEYS = new Set(['connect', 'disconnect']);

const matchesBusyKey = (keys, matcher) => {
  if (!matcher) return keys.size > 0;
  if (typeof matcher === 'function') {
    for (const active of keys) if (matcher(active)) return true;
    return false;
  }
  return keys.has(matcher);
};

export default function useRunwayCreativeSession({ routerSearchParams, setRouterSearchParams, routerHasOAuth }) {
  const [connected, setConnected] = useState(null);
  const [models, setModels] = useState(null);
  const [catalogStatus, setCatalogStatus] = useState(null);
  const [usage, setUsage] = useState(null);
  const usageRead = useRef(0);
  const sessionEpoch = useRef(0);
  // Re-read after this page's own paid calls. Only the newest read lands, and a failed one hides the total rather than leave a stale one.
  const refreshUsage = useCallback(() => {
    const read = ++usageRead.current;
    const land = (value) => { if (read === usageRead.current) setUsage(value); };
    return runwayCreativeStatus(OPTIONS).then((status) => land(status.credits ?? null), () => land(null));
  }, []);
  const [busyKeys, setBusyKeys] = useState(() => new Set());
  const [error, setError] = useState(null);
  const pendingKeys = useRef(new Set());
  const initialRoute = useRef({ routerSearchParams, setRouterSearchParams, routerHasOAuth });
  const initial = useRef(null);
  useEffect(() => {
    let current = true;
    if (!initial.current) {
      const { routerSearchParams, setRouterSearchParams, routerHasOAuth } = initialRoute.current;
      const currentUrl = new URL(window.location.href);
      const params = routerHasOAuth ? routerSearchParams : currentUrl.searchParams;
      const code = params.get('code');
      const state = params.get('state');
      const refused = params.has('error');
      // An OAuth return in progress owns the URL, so any remix beside it is stripped and ignored.
      if (code || state || refused) {
        stripSearchParams(RUNWAY_OAUTH_RETURN_PARAMS, { fromRouter: routerHasOAuth, setRouterSearchParams });
      }
      const read = ++usageRead.current;
      const promise = Promise.resolve().then(() => {
        if (refused) throw new Error('Runway sign-in was not completed. Choose Connect to try again.');
        return code && state ? runwayCreativeCallback({ code, state, origin: currentUrl.origin }, OPTIONS) : runwayCreativeStatus(OPTIONS);
      });
      initial.current = { read, promise };
    }
    const { read, promise } = initial.current;
    promise.then(
      (status) => {
        if (!current) return;
        setConnected(status.connected);
        if (read === usageRead.current) setUsage(status.credits ?? null);
      },
      (err) => { if (current) { setConnected(false); setError(err.message); } },
    );
    return () => { current = false; };
  }, []);

  const act = useCallback(async (keyOrAction, maybeAction) => {
    const key = typeof keyOrAction === 'string' ? keyOrAction : 'default';
    const action = typeof keyOrAction === 'string' ? maybeAction : keyOrAction;
    if (pendingKeys.current.has(key)) return;
    // Fence session changes against all other in-flight provider/task calls in both directions.
    if (SESSION_KEYS.has(key)) {
      if (pendingKeys.current.size > 0) return;
    } else if (pendingKeys.current.has('disconnect') || pendingKeys.current.has('connect')) {
      return;
    }
    const epoch = sessionEpoch.current;
    pendingKeys.current.add(key);
    setBusyKeys(new Set(pendingKeys.current));
    setError(null);
    try { await action(); }
    catch (err) {
      if (err.code === 'RUNWAY_CREATIVE_RECONNECT') {
        sessionEpoch.current += 1;
        setConnected(false);
        setModels(null);
        setCatalogStatus(null);
      }
      if (epoch === sessionEpoch.current || err.code === 'RUNWAY_CREATIVE_RECONNECT') {
        setError(err.message);
      }
    }
    finally {
      pendingKeys.current.delete(key);
      setBusyKeys(new Set(pendingKeys.current));
    }
  }, []);

  const isBusy = useCallback((matcher) => matchesBusyKey(busyKeys, matcher), [busyKeys]);
  const isPending = useCallback((matcher) => matchesBusyKey(pendingKeys.current, matcher), []);

  const connect = () => act('connect', async () => {
    const { authorizationUrl } = await runwayCreativeConnect({ origin: window.location.origin }, OPTIONS);
    const url = new URL(authorizationUrl);
    if (url.origin !== 'https://mcp.runwayml.com' || url.pathname !== '/authorize') throw new Error('Runway returned an unexpected sign-in address.');
    window.location.assign(url.href);
  });
  const loadModels = useCallback(async () => {
    const epoch = sessionEpoch.current;
    setModels(null);
    setCatalogStatus(null);
    const result = await runwayCreativeModels(OPTIONS);
    if (epoch !== sessionEpoch.current) return;
    setCatalogStatus(result.catalog?.status ?? 'unavailable');
    if (result.catalog?.status === 'ready') setModels(result.models);
  }, []);
  const refreshModels = useCallback(() => act('refreshModels', loadModels), [act, loadModels]);
  const disconnect = () => act('disconnect', async () => {
    await runwayCreativeDisconnect(OPTIONS);
    sessionEpoch.current += 1;
    setConnected(false);
    setModels(null);
    setCatalogStatus(null);
  });
  return {
    connected, models, catalogStatus, usage, busy: busyKeys.size > 0, isBusy, isPending, error, setError,
    act, connect, disconnect, loadModels, refreshModels, refreshUsage,
  };
}
