import { Navigate, useLocation } from '../lib/router/index.js';

// Preserve query string + hash on a hand-written redirect.
export function RedirectWithSearch({ to }) {
  const { search, hash, state } = useLocation();
  return <Navigate to={`${to}${search}${hash}`} state={state} replace />;
}

// Redirect a legacy universe canon mount (`/media/universe-builder/:id/canon`,
// `/universe-builder/:id/canon`) to the builder, forcing `#canon` to scroll the
// embedded canon section. The non-canon legacy paths are `previousPaths`.
export function UniverseRouteRedirect({ fromPrefix, to }) {
  const { pathname, search } = useLocation();
  const rest = pathname.replace(fromPrefix, '');
  return <Navigate to={`${to}${rest.replace(/\/canon\/?$/, '')}${search}#canon`} replace />;
}
