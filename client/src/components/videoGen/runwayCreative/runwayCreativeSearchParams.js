const OAUTH_PARAMS = ['code', 'state', 'error'];

export const hasRunwayOAuthParams = (params) => OAUTH_PARAMS.some(key => params?.has(key));
export const RUNWAY_OAUTH_RETURN_PARAMS = [...OAUTH_PARAMS, 'remix'];

export function stripSearchParams(keys, { fromRouter, setRouterSearchParams }) {
  const strip = (params) => {
    const next = new URLSearchParams(params);
    for (const key of keys) next.delete(key);
    return next;
  };
  if (fromRouter && setRouterSearchParams) {
    setRouterSearchParams(strip, { replace: true });
    return;
  }
  const url = new URL(window.location.href);
  if (!keys.some(key => url.searchParams.has(key))) return;
  url.search = strip(url.searchParams).toString();
  window.history.replaceState(window.history.state, '', url);
}
