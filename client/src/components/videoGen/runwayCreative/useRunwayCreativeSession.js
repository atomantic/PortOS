import { useCallback, useEffect, useRef, useState } from 'react';
import {
  runwayCreativeStatus, runwayCreativeConnect, runwayCreativeCallback, runwayCreativeDisconnect,
  runwayCreativeModels,
} from '../../../services/apiRunwayCreative.js';
import { RUNWAY_CREATIVE_OPTIONS as OPTIONS } from './runwayCreativeConstants.js';
import { RUNWAY_OAUTH_RETURN_PARAMS, stripSearchParams } from './runwayCreativeSearchParams.js';

export default function useRunwayCreativeSession({ routerSearchParams, setRouterSearchParams, routerHasOAuth }) {
  const [connected, setConnected] = useState(null);
  const [models, setModels] = useState(null);
  const [catalogStatus, setCatalogStatus] = useState(null);
  const [usage, setUsage] = useState(null);
  const usageRead = useRef(0);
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
    pendingKeys.current.add(key);
    setBusyKeys(new Set(pendingKeys.current));
    setError(null);
    try { await action(); }
    catch (err) {
      if (err.code === 'RUNWAY_CREATIVE_RECONNECT') { setConnected(false); setModels(null); }
      setError(err.message);
    }
    finally {
      pendingKeys.current.delete(key);
      setBusyKeys(new Set(pendingKeys.current));
    }
  }, []);

  const isBusy = useCallback((key) => (key ? busyKeys.has(key) : busyKeys.size > 0), [busyKeys]);

  const connect = () => act('connect', async () => {
    const { authorizationUrl } = await runwayCreativeConnect({ origin: window.location.origin }, OPTIONS);
    const url = new URL(authorizationUrl);
    if (url.origin !== 'https://mcp.runwayml.com' || url.pathname !== '/authorize') throw new Error('Runway returned an unexpected sign-in address.');
    window.location.assign(url.href);
  });
  const loadModels = useCallback(async () => {
    setModels(null);
    setCatalogStatus(null);
    const result = await runwayCreativeModels(OPTIONS);
    setCatalogStatus(result.catalog?.status ?? 'unavailable');
    if (result.catalog?.status === 'ready') setModels(result.models);
  }, []);
  const refreshModels = useCallback(() => act('refreshModels', loadModels), [act, loadModels]);
  const disconnect = () => act('disconnect', async () => {
    await runwayCreativeDisconnect(OPTIONS);
    setConnected(false);
    setModels(null);
    setCatalogStatus(null);
  });
  return {
    connected, models, catalogStatus, usage, busy: busyKeys.size > 0, isBusy, error, setError,
    act, connect, disconnect, loadModels, refreshModels, refreshUsage,
  };
}
