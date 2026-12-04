/**
 * Apps list for sidebar nav: socket-driven (`apps:changed`), archived filtered out, name-sorted.
 *
 * Use when: The sidebar apps section. `useSidebarAppsState` adds the loaded/error
 * sentinel for a page that must not read "not fetched yet" as "no apps".
 */

import { useMemo } from 'react';
import { getApps } from '../services/apiNavNames.js';
import { useSocketResource } from './useSocketResource';

const APPS_EVENTS = ['apps:changed'];
const NO_APPS = [];

// Archived apps are filtered out and the rest sorted by name. The default is
// the cheap navigation projection; a detail-oriented consumer can opt into the
// frozen full list with includeDetails. Reconnect, tab-show and burst
// reconciliation come from useSocketResource.
export function useSidebarAppsState({ includeDetails = false, enabled = true } = {}) {
  const { data, error, refetch } = useSocketResource(
    async () => {
      const result = await getApps({ silent: true, ...(includeDetails ? {} : { view: 'nav' }) });
      return (result || [])
        .filter((a) => !a.archived)
        .sort((a, b) => (a.name || '').localeCompare(b.name || ''));
    },
    { enabled, events: APPS_EVENTS, resourceKey: includeDetails },
  );
  return useMemo(() => ({
    apps: data ?? NO_APPS,
    // Sentinel: `loaded` stays false until a list actually arrived, so a caller
    // can tell "no apps" apart from "not fetched yet" or a failed read.
    loaded: data !== null && data !== undefined,
    error,
    refetch,
  }), [data, error, refetch]);
}

export function useSidebarApps(options) {
  return useSidebarAppsState(options).apps;
}
