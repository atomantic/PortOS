/**
 * Lazy sidebar/tab item icons. NAV_PRESENTATION entries are read synchronously by many
 * surfaces, so each lazy icon is a stable component that renders a same-size placeholder
 * until the icon chunk (navItemIconMap.js) arrives, then swaps in the real icon. The chunk
 * is requested right after first paint so expanding a section or opening a flyout rarely
 * sees the placeholder.
 */
import { createElement, useSyncExternalStore } from 'react';

const DEFAULT_SIZE = 24;
const listeners = new Set();
let iconMap = null;
let loading = null;

const subscribe = (listener) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
const getSnapshot = () => iconMap;

export function loadNavItemIcons() {
  loading ??= import('./navItemIconMap.js')
    .then((mod) => {
      iconMap = mod;
      listeners.forEach((listener) => listener());
    })
    .catch(() => {
      // Transient chunk failure: the placeholder stays and the next render retries.
      loading = null;
    });
  return loading;
}

const components = new Map();

export function lazyNavIcon(name) {
  if (components.has(name)) return components.get(name);
  const NavItemIcon = (props) => {
    const map = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
    const Real = map?.[name];
    if (Real) return createElement(Real, props);
    loadNavItemIcons();
    const size = props.size ?? DEFAULT_SIZE;
    return createElement('span', {
      'aria-hidden': 'true',
      className: `inline-block shrink-0 ${props.className || ''}`.trim(),
      style: { width: size, height: size },
    });
  };
  NavItemIcon.displayName = name;
  components.set(name, NavItemIcon);
  return NavItemIcon;
}

if (typeof window !== 'undefined') {
  const idle = window.requestIdleCallback || ((fn) => setTimeout(fn, 200));
  idle(() => loadNavItemIcons());
}
