/**
 * The user's `prefers-reduced-motion` setting as a boolean, tracking live changes.
 *
 * Singleton-backed via `useSyncExternalStore` so N mounted consumers share one
 * `matchMedia` listener instead of registering one per component instance.
 *
 * Use when: An imperative animation (a rAF canvas loop, a three.js frameloop, a
 * spinner clock) that must stop scheduling frames itself — CSS animations honor
 * the media query on their own.
 */

import { useSyncExternalStore } from 'react';

const QUERY = '(prefers-reduced-motion: reduce)';

const subscribers = new Set();
let mediaQuery = null;

const readMatches = () => (
  typeof window !== 'undefined' ? Boolean(window.matchMedia?.(QUERY)?.matches) : false
);

const handleChange = () => {
  for (const listener of subscribers) listener();
};

const ensureAttached = () => {
  if (mediaQuery || typeof window === 'undefined') return;
  mediaQuery = window.matchMedia?.(QUERY) ?? null;
  mediaQuery?.addEventListener?.('change', handleChange);
};

const detachIfEmpty = () => {
  if (!mediaQuery || subscribers.size > 0) return;
  mediaQuery.removeEventListener?.('change', handleChange);
  mediaQuery = null;
};

const subscribeReducedMotion = (listener) => {
  subscribers.add(listener);
  ensureAttached();
  return () => {
    subscribers.delete(listener);
    detachIfEmpty();
  };
};

const getSnapshot = () => (mediaQuery ? Boolean(mediaQuery.matches) : readMatches());
const getServerSnapshot = () => false;

export default function usePrefersReducedMotion() {
  return useSyncExternalStore(subscribeReducedMotion, getSnapshot, getServerSnapshot);
}
