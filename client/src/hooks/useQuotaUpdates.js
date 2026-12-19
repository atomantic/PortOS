/**
 * Reconcile quota cards on scrape completion, reconnect and tab show.
 *
 * The caller owns the entry read. Use when: Usage, Subscriptions and Quota Burn quota cards.
 */

import { useSocketResource } from './useSocketResource.js';

const EVENTS = ['provider-quota:updated'];

/** The caller owns its entry read; `events` must be a stable (module-level) array; reconcile later cache completions and missed events. */
export function useQuotaUpdates(reload, events = EVENTS) {
  // Do not pass the resource request object as a legacy load(refresh) argument:
  // it would force another scrape on every completion and loop indefinitely.
  useSocketResource(() => reload(), { events, immediate: false });
}
