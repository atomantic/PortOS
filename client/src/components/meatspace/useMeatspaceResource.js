/**
 * Read one MeatSpace resource and keep it live from the server's
 * `meatspace:changed` / `meatspace:death-clock:changed` invalidations.
 */
import { useSocketResource } from '../../hooks/useSocketResource';

// Module-level: useSocketResource resubscribes whenever this array's identity changes.
const MEATSPACE_EVENTS = ['meatspace:changed', 'meatspace:death-clock:changed'];
const DEATH_CLOCK_RESOURCES = ['overview', 'calendar'];

/**
 * @param resources One or more `meatspace:changed` resource names this read depends on.
 * @param fetchResource Returns the data and throws on failure (never resolves null for an error).
 * @param options.deathClock Also reload on death-clock changes. Defaults to true for
 *   the overview and calendar projections.
 * @returns useSocketResource's result plus `failed` (nothing was ever loaded) and
 *   `refreshFailed` (a later read failed while the last loaded data stays in `data`).
 */
export function useMeatspaceResource(resources, fetchResource, { deathClock, ...options } = {}) {
  const names = Array.isArray(resources) ? resources : [resources];
  const listensToDeathClock = deathClock ?? names.some(name => DEATH_CLOCK_RESOURCES.includes(name));
  const resource = useSocketResource(fetchResource, {
    ...options,
    events: MEATSPACE_EVENTS,
    matchesEvent: (payload, event) => event === 'meatspace:death-clock:changed'
      ? listensToDeathClock
      : names.some(name => payload?.resources?.includes(name)),
  });
  const hasData = resource.data != null;
  return {
    ...resource,
    failed: !resource.loading && !hasData && resource.error != null,
    refreshFailed: hasData && resource.error != null,
  };
}
