/**
 * Shared read of Settings > Features with a module-level cache, so the sidebar, ⌘K, and the Features
 * tab collapse to one fetch.
 *
 * Returns `isFeatureEnabled(id)`; `publishInstanceFeatures` announces a toggle on the existing
 * `INSTANCE_FEATURES_CHANGED` window event (the channel the reminder toast and the dashboard widgets
 * already use). Fails open on a fetch error so navigation is never blanked. Use when: Gating a sidebar
 * row, page, palette entry, or widget on an optional instance feature (`post`, `datadog`, `jira`,
 * `eidoverse`). Pair with `lib/navFeatures.js` for manifest entries.
 */

import { useCallback, useSyncExternalStore } from 'react';
import { INSTANCE_FEATURES_CHANGED } from '../constants/events.js';
import { readShellBootstrap } from '../services/shellBootstrap.js';
import * as systemApi from '../services/apiAppShell.js';

// One snapshot and event bridge for every mounted consumer. `null` means not
// loaded (or failed), while [] is a successfully loaded empty feature list.
const INITIAL_STATE = { features: null, groups: null, domains: null, error: null };
let snapshot = INITIAL_STATE;
let inFlight = null;
let generation = 0;
const subscribers = new Set();

const getSnapshot = () => snapshot;
const commitSnapshot = (result) => {
  snapshot = result;
  subscribers.forEach((notify) => notify());
};

const loadInstanceFeatures = (initial = false) => {
  if (!inFlight) {
    const requested = generation;
    let fetcher;
    try { fetcher = systemApi.getInstanceFeatures; } catch { fetcher = undefined; }
    const read = () => typeof fetcher === 'function'
      ? fetcher({ silent: true })
      : Promise.reject(new Error('getInstanceFeatures unavailable'));
    const request = (initial ? readShellBootstrap('features', read) : read())
      .then((data) => ({
        features: Array.isArray(data?.features) ? data.features : [],
        // Feature GROUPS (#40) — Settings > Features is the only consumer that
        // reads this; the sidebar, ⌘K, and voice keep reading `features[].enabled`
        // exactly as before, since a grouped feature's `enabled` already carries
        // its group's effect.
        groups: Array.isArray(data?.groups) ? data.groups : [],
        // Navigation domain visibility — kept separate from functional features
        // so hiding a sidebar domain never turns off reminders, sync, or metrics.
        domains: Array.isArray(data?.domains) ? data.domains : null,
        error: null,
      }))
      .catch((error) => {
        console.warn(`⚠️ instance features fetch failed: ${error?.message || error}`);
        return { features: null, groups: null, domains: null, error };
      })
      .then((result) => {
        if (inFlight === request) inFlight = null;
        // A superseded request never publishes, even while its replacement is
        // pending. Subscribers receive only the current generation's result.
        if (requested === generation) commitSnapshot(result);
      });
    inFlight = request;
  }
  return inFlight;
};

const onFeaturesChanged = (event) => {
  generation += 1;
  inFlight = null;
  const features = event?.detail?.features;
  if (Array.isArray(features)) {
    commitSnapshot({
      features,
      groups: Array.isArray(event?.detail?.groups) ? event.detail.groups : snapshot.groups,
      domains: Array.isArray(event?.detail?.domains) ? event.detail.domains : snapshot.domains,
      error: null,
    });
  } else {
    loadInstanceFeatures();
  }
};

const subscribe = (notify) => {
  if (subscribers.size === 0) {
    window.addEventListener(INSTANCE_FEATURES_CHANGED, onFeaturesChanged);
  }
  subscribers.add(notify);
  if (snapshot === INITIAL_STATE) loadInstanceFeatures(true);
  return () => {
    subscribers.delete(notify);
    if (subscribers.size === 0) {
      window.removeEventListener(INSTANCE_FEATURES_CHANGED, onFeaturesChanged);
    }
  };
};

const reload = () => {
  generation += 1;
  const requested = generation;
  inFlight = null;
  return loadInstanceFeatures().then(() => {
    // Preserve the public success announcement for non-hook event listeners.
    if (requested === generation && snapshot.features) {
      publishInstanceFeatures(snapshot.features, { groups: snapshot.groups, domains: snapshot.domains });
    }
  });
};

/**
 * @returns {{
 *   features: Array|null,   // null while loading or after a failed fetch
 *   groups: Array|null,     // feature GROUPS (#40) — null while loading or after a failed fetch
 *   error: Error|null,
 *   isFeatureEnabled: (featureId: string) => boolean,
 *   reload: () => Promise<void>,
 * }}
 *
 * `isFeatureEnabled` answers for navigation gating:
 *   - loaded  → the stored/auto-resolved value; an unregistered id is enabled
 *               (an unknown gate must never erase a page)
 *   - loading → false, so a gated row appears once rather than flashing away
 *   - errored → true, so a server hiccup shows everything instead of hiding it
 *
 * `groups` is consumed by the Settings > Features tab only — every other
 * consumer (sidebar, ⌘K, voice) keeps reading `features[].enabled`, which
 * already carries a grouped feature's effective (group-aware) state.
 */
export function useInstanceFeatures() {
  const { features, groups, domains, error } = useSyncExternalStore(subscribe, getSnapshot);

  const isFeatureEnabled = useCallback((featureId) => {
    if (!featureId) return true;
    if (error) return true;
    if (features === null) return false;
    const feature = features.find((item) => item?.id === featureId);
    return feature ? feature.enabled !== false : true;
  }, [features, error]);

  const isDomainEnabled = useCallback((domainId) => {
    if (!domainId) return true;
    if (error) return true;
    if (features === null) return false;
    if (!Array.isArray(domains)) return true;
    const domain = domains.find((item) => item?.id === domainId);
    return domain ? domain.enabled !== false : true;
  }, [features, domains, error]);

  return { features, groups, domains, error, isFeatureEnabled, isDomainEnabled, reload };
}

/**
 * Announce a feature change on the shared channel. Pass the server's fresh
 * `features` list so every listener applies it without a second round-trip.
 * `groups` and `domains` are optional — listeners fall back to cached values.
 */
export const publishInstanceFeatures = (features, { featureId, enabled, groups, domains } = {}) => {
  window.dispatchEvent(new CustomEvent(INSTANCE_FEATURES_CHANGED, {
    detail: {
      featureId,
      enabled,
      features: Array.isArray(features) ? features : undefined,
      groups: Array.isArray(groups) ? groups : undefined,
      domains: Array.isArray(domains) ? domains : undefined,
    },
  }));
};

/**
 * Announce that the state a feature's AUTO-detection reads has changed — the
 * integration pages call this after adding or removing an instance, because the
 * DataDog/JIRA gates are derived from whether one is configured. Carries no
 * feature list, so the store re-fetches the freshly-resolved answer once.
 */
export const invalidateInstanceFeatures = (featureId) => {
  publishInstanceFeatures(null, { featureId });
};

// Test-only: drop the module cache so suites don't leak state between tests.
export const __resetInstanceFeatureCache = () => {
  snapshot = INITIAL_STATE;
  inFlight = null;
  generation += 1;
};
