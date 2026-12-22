/**
 * The Vivix models this install's API key may call and its A/W credit balances, shared by every picker.
 *
 * The server caches the answer for 24 hours; this layer for five minutes. Refresh bypasses both and
 * updates open subscribers.
 */

import { request } from './apiCore.js';

const TTL = 5 * 60 * 1000;
const listeners = new Set();
let snapshot = null;
let fetchedAt = null;
let pending = null;

export const getVivixCatalogSnapshot = () => snapshot;
export const subscribeVivixCatalog = (listener) => { listeners.add(listener); return () => listeners.delete(listener); };

export function loadVivixCatalog({ refresh = false } = {}) {
  if (pending && !refresh) return pending;
  if (!refresh && fetchedAt != null && Date.now() - fetchedAt < TTL) return Promise.resolve(snapshot);
  pending = request(`/video-gen/vivix-models${refresh ? '/refresh' : ''}`, { method: refresh ? 'POST' : 'GET', silent: true })
    .then((data) => {
      if (!Array.isArray(data?.available) || !Array.isArray(data?.balances)) throw new Error('Invalid Vivix catalog response');
      snapshot = data;
    })
    .catch((err) => { snapshot = { ...(snapshot || { available: null, balances: [], unsupported: [] }), stale: true, error: err.message }; })
    .finally(() => {
      fetchedAt = Date.now();
      pending = null;
      for (const listener of listeners) listener();
    })
    .then(() => snapshot);
  return pending;
}
