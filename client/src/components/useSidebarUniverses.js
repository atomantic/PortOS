/**
 * Universes for the Create > Universes grandchildren (built on `useFocusRefreshedList`, reloads on
 * `universe:changed`).
 *
 * Use when: The sidebar universes section.
 */

import { listUniverseNames } from '../services/apiNavNames.js';
import { useFocusRefreshedList } from '../hooks/useFocusRefreshedList.js';

const UNIVERSE_EVENTS = ['universe:changed'];

export function useSidebarUniverses(enabled = true) {
  return useFocusRefreshedList(listUniverseNames, 'universes', UNIVERSE_EVENTS, enabled);
}
