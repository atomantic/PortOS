import { Navigate, useLocation } from '../lib/router/index.js';

// Preserve query string + hash on a hand-written redirect.
export default function RedirectWithSearch({ to }) {
  const { search, hash, state } = useLocation();
  return <Navigate to={`${to}${search}${hash}`} state={state} replace />;
}
