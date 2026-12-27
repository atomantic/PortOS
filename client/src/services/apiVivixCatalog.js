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
let generation = 0;

const notify = () => { for (const listener of listeners) listener(); };

export const getVivixCatalogSnapshot = () => snapshot;
export const subscribeVivixCatalog = (listener) => { listeners.add(listener); return () => listeners.delete(listener); };

export function invalidateVivixCatalog() {
  generation += 1;
  snapshot = null;
  fetchedAt = null;
  pending = null;
  notify();
  if (listeners.size > 0) void loadVivixCatalog();
}

export function loadVivixCatalog({ refresh = false } = {}) {
  if (pending && !refresh) return pending;
  if (!refresh && fetchedAt != null && snapshot?.keyConfigured !== false && Date.now() - fetchedAt < TTL) {
    return Promise.resolve(snapshot);
  }
  const requestGeneration = refresh ? ++generation : generation;
  const current = request(`/video-gen/vivix-models${refresh ? '/refresh' : ''}`, { method: refresh ? 'POST' : 'GET', silent: true })
    .then((data) => {
      if (requestGeneration !== generation) return;
      if (!Array.isArray(data?.available) || !Array.isArray(data?.balances)) throw new Error('Invalid Vivix catalog response');
      snapshot = data;
    })
    .catch((err) => {
      if (requestGeneration !== generation) return;
      snapshot = { ...(snapshot || { available: null, balances: [], unsupported: [] }), stale: true, error: err.message };
    })
    .finally(() => {
      if (pending === current) pending = null;
      if (requestGeneration !== generation) return;
      fetchedAt = Date.now();
      notify();
    })
    .then(() => snapshot);
  pending = current;
  return current;
}
