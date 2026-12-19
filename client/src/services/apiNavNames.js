/**
 * Sidebar sub-nav lists for names and app navigation metadata.
 *
 * Keep these reads independent of the route API modules so the sidebar can
 * load without them. The route modules re-export the same implementations.
 */

import { request, singleFlightRead, invalidateReads } from './apiCore.js';

export const listMusicVideoProjectNames = (options = {}) => request('/music-video/names', options);
export const listPipelineSeriesNames = (options = {}) => request('/pipeline/series/names', options);

const READ_TTL_MS = 2000;

// The shared request must not carry any single caller's signal (see singleFlightRead).
const sharedRead = (endpoint, options) => {
  const { signal: _signal, ...rest } = options;
  return singleFlightRead(endpoint, () => request(endpoint, rest), options, { ttlMs: READ_TTL_MS, signalSafe: true });
};

// Record events make the short snapshot stale immediately.
// Loaded lazily and only in a browser: this module is also imported from non-UI
// (server-side test) graphs that have no React/socket packages installed.
export const navReadsReady = typeof window === 'undefined'
  ? Promise.resolve()
  : import('../hooks/useSocketEvent').then(({ subscribeSocketEvent }) => {
      subscribeSocketEvent('universe:changed', () => invalidateReads('/universe-builder/names'));
      subscribeSocketEvent('apps:changed', () => invalidateReads('/apps'));
      // Reconnect reconciliation must read fresh data, not a pre-disconnect snapshot.
      subscribeSocketEvent('connect', () => { invalidateReads('/universe-builder/names'); invalidateReads('/apps'); });
    }).catch((err) => console.log(`ℹ️ Nav read invalidation unavailable: ${err?.message || err}`));

// `options` lets a caller that owns its own error toast pass `{ silent: true }`
// so request() doesn't also toast — see AGENTS.md "Custom catch ⇒ silent: true".
export const listUniverseNames = (options = {}) => sharedRead('/universe-builder/names', options);

// Apps. The default response remains the PM2-enriched list; `view=nav` and
// `view=probe` are explicit projections for hot name-only and peer callers.
export const getApps = ({ includeQuality = false, view, ...options } = {}) => {
  const query = new URLSearchParams();
  if (includeQuality) query.set('includeQuality', 'true');
  if (view) query.set('view', view);
  const suffix = query.toString() ? `?${query}` : '';
  return includeQuality ? request(`/apps${suffix}`, options) : sharedRead(`/apps${suffix}`, options);
};
