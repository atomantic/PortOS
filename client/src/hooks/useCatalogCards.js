/**
 * Bounded visible catalog-card hydration, socket/reconnect refresh, safe flag-only optimistic updates
 * and unavailable context.
 *
 * Use when: Shared Casting and Universe character grids.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { getCatalogIngredientCards } from '../services/apiCatalog';
import useCoalescedRead from './useCoalescedRead';
import { subscribeSocketEvent, subscribeSocketReconcile } from './useSocketEvent';

// A bulk change announces each item on its own; catalog views re-read once after the burst.
export const CATALOG_REFRESH_DELAY_MS = 300;

// Hydrate only the visible IDs, in server-bounded batches. Refresh the same
// collection after mutations/reconnect; never scan the complete catalog.
export default function useCatalogCards(ids, { initial = null } = {}) {
  const key = JSON.stringify([...new Set(ids.filter(Boolean))]);
  const generation = useRef(0);
  const refreshRef = useRef(null);
  const [retryVersion, setRetryVersion] = useState(0);
  const [state, setState] = useState({ key: null, cards: {}, missing: [], error: null });
  const cardsRef = useRef(state.cards);
  cardsRef.current = state.cards;
  const initialRef = useRef(initial);
  initialRef.current = initial;
  // Socket changes and reconnects: one read per burst, one in flight at a time.
  const refreshSoon = useCoalescedRead(useCallback(() => refreshRef.current?.(), []), { delay: CATALOG_REFRESH_DELAY_MS });
  useEffect(() => {
    let active = true;
    const requested = JSON.parse(key);
    const refresh = () => {
      const current = ++generation.current;
      return getCatalogIngredientCards(requested, { silent: true }).then(items => {
        if (active && current === generation.current) setState(previous => {
          const missing = requested.filter(id => !items.some(item => item.id === id));
          const retained = missing.filter(id => previous.cards[id]).map(id => [id, previous.cards[id]]);
          return { key, cards: Object.fromEntries([...retained, ...items.map(item => [item.id, item])]), missing, error: null };
        });
      }).catch(error => {
        if (active && current === generation.current) setState(previous => ({ ...previous, key, error: error.message }));
      });
    };
    refreshRef.current = refresh;
    if (!initialRef.current || retryVersion !== 0) refresh();
    const changed = event => {
      if ([event?.ingredientId, event?.sourceId, event?.survivorId].some(id => requested.includes(id) || Object.values(cardsRef.current).some(card => card.canonicalId === id))) refreshSoon();
    };
    const stopPrimitiveChanged = subscribeSocketEvent('catalog:primitive-changed', changed);
    const stopAssetsChanged = subscribeSocketEvent('catalog:assets-changed', changed);
    const stopIdentityChanged = subscribeSocketEvent('catalog:identity-changed', changed);
    const stopReconcile = subscribeSocketReconcile(refreshSoon);
    return () => {
      active = false;
      if (refreshRef.current === refresh) refreshRef.current = null;
      stopPrimitiveChanged();
      stopAssetsChanged();
      stopIdentityChanged();
      stopReconcile();
    };
  }, [key, retryVersion, refreshSoon]);
  // Pagination/refresh can replace a row without changing the visible IDs.
  // Reconcile those responses independently of subscription lifetime, while
  // retaining newer socket reads and confirmed local mutations.
  useEffect(() => {
    if (!initial) return;
    const requested = new Set(JSON.parse(key));
    setState(previous => {
      const cards = Object.fromEntries(initial.filter(item => requested.has(item.id)).map(item => {
        const latest = previous.cards[item.id];
        return [item.id, latest && !(Date.parse(item.updatedAt) > Date.parse(latest.updatedAt)) ? latest : item];
      }));
      if (previous.key === key && Object.keys(cards).length === Object.keys(previous.cards).length
        && Object.entries(cards).every(([id, card]) => previous.cards[id] === card)) return previous;
      return { key, cards, error: null, missing: [] };
    });
  }, [initial, key]);
  return { cards: Object.fromEntries(JSON.parse(key).filter(id => state.cards[id]).map(id => [id, state.cards[id]])), error: state.key === key ? state.error : null, missing: state.key === key ? state.missing : [],
    retry: () => setRetryVersion(previous => previous + 1),
    update: item => {
      generation.current += 1;
      setState(previous => {
        const current = previous.cards[item.id] || item;
        return { ...previous, missing: previous.missing.filter(id => id !== item.id), cards: { ...previous.cards, [item.id]: { ...current,
          updatedAt: item.updatedAt || current.updatedAt, payload: { ...current.payload, locked: item.payload.locked } } } };
      });
      // The response owns only its flag. Rehydrate after confirmation so an
      // older mutation closure cannot overwrite a concurrently selected cover.
      refreshRef.current?.();
    } };
}
