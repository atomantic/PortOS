import { Navigate, useLocation } from '../lib/router/index.js';

// Redirect a legacy universe canon mount (`/media/universe-builder/:id/canon`,
// `/universe-builder/:id/canon`) to the builder, forcing `#canon` to scroll the
// embedded canon section. The non-canon legacy paths are `previousPaths`.
export default function UniverseRouteRedirect({ fromPrefix, to }) {
  const { pathname, search } = useLocation();
  const rest = pathname.replace(fromPrefix, '');
  return <Navigate to={`${to}${rest.replace(/\/canon\/?$/, '')}${search}#canon`} replace />;
}
