// The one gate every BROWSE surface applies to the nav manifest.
//
// `filterNavByFeatures(navEntries, isFeatureEnabled)` — drops nav-manifest entries whose optional
// instance feature (`post`, `datadog`, `jira`, `eidoverse`) is off. The single gate for BROWSE surfaces
// (sidebar, ⌘K); routes stay reachable by URL, bookmark, and voice. Pair with `useInstanceFeatures`.
//
// `GET /api/palette/manifest` ships each entry's optional `feature` tag rather
// than pre-filtering, so the response stays HTTP-cacheable and shared across the
// three consumers that fetch it. The gate is applied here instead, on the client
// that holds the user's live feature state — which is also what makes a toggle
// in Settings > Features take effect without a reload (⌘K and the voice widget
// both cache the manifest for the session).
//
// Gating covers browse surfaces only: the sidebar and ⌘K. A route stays live and
// navigable by URL, bookmark, or voice `ui_navigate`, exactly as a disabled
// feature's page stays reachable when opened directly.

/**
 * @param {Array<{feature?: string, domain?: string}>} navEntries manifest entries
 * @param {(featureId?: string) => boolean} isFeatureEnabled from `useInstanceFeatures`
 * @param {(domainId?: string) => boolean} [isDomainEnabled] optional domain visibility gate from `useInstanceFeatures`
 */
export const filterNavByFeatures = (navEntries, isFeatureEnabled, isDomainEnabled) => (
  (navEntries || []).filter((entry) => (
    isFeatureEnabled(entry?.feature)
    && (typeof isDomainEnabled === 'function' ? isDomainEnabled(entry?.domain) : true)
  ))
);

export default filterNavByFeatures;
