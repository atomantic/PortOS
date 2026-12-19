/** Display-ready sidebar names, reconciled on record events, reconnect, and tab show. */
import { useEffect } from 'react';
import { onSocketReconnect } from '../services/socket';
import { useSocketResource } from './useSocketResource';

const EMPTY_LIST = [];
const sigOf = (list) => list.map((item) => `${item.id}|${item.name}|${item.isCompleted ?? ''}`).join('||');
const byName = (a, b) =>
  (a.name || '').localeCompare(b.name || '', undefined, { sensitivity: 'base' });
const compare = (previous, next) => sigOf(previous ?? EMPTY_LIST) === sigOf(next);

export function useFocusRefreshedList(fetchFn, label = 'list', events = EMPTY_LIST, enabled = true) {
  const { data, error } = useSocketResource(async ({ signal }) => {
    const result = await fetchFn({ silent: true, signal });
    return Array.isArray(result) ? result.slice().sort(byName) : EMPTY_LIST;
  }, { events, enabled, coalesceMs: 1000, compare, subscribeConnect: onSocketReconnect });

  useEffect(() => {
    if (error) console.warn(`⚠️ Sidebar ${label} fetch failed: ${error?.message || error}`);
  }, [error, label]);

  return data ?? EMPTY_LIST;
}
