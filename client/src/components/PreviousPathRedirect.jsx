// Redirects a retired navigation route while preserving its URL suffix and router state.

import { Navigate, useLocation } from '../lib/router/index.js';
import { getPreviousPathRedirect } from '../lib/navLegacyRoutes.js';
import { previousPathTarget } from '../lib/previousPaths.js';

export default function PreviousPathRedirect({ from }) {
  const { pathname, search, hash, state } = useLocation();
  return <Navigate to={previousPathTarget(getPreviousPathRedirect(from), { pathname, search, hash })} state={state} replace />;
}
