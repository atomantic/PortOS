/**
 * Registers a `sticky top-0` bar's height on its nearest vertical scroll container via
 * `--port-sticky-owner-top-offset` without leaking to outer or sibling scrollers.
 *
 * Use when: Ancestor-scrolled sticky top toolbars and headers.
 */

import { useEffect, useState } from 'react';

const SCROLLABLE_OVERFLOW = new Set(['auto', 'scroll', 'overlay']);
const EXTRA_CLEARANCE_PX = 8;

// Maps each vertical scroll owner -> Map<stickyBarElement, offsetPx>.
const ownerRegistry = new WeakMap();

/**
 * Walks ancestors from `element` to find the nearest vertical scroll container
 * that owns `position: sticky; top: 0` pinning, falling back to `documentElement`.
 */
export function findStickyScrollOwner(element) {
  if (!element || typeof window === 'undefined' || typeof getComputedStyle !== 'function') {
    return null;
  }
  let node = element.parentElement;
  while (node && node !== document.documentElement) {
    const { overflowY } = getComputedStyle(node);
    if (SCROLLABLE_OVERFLOW.has(overflowY)) {
      return node;
    }
    node = node.parentElement;
  }
  return document.documentElement;
}

function syncOwnerOffset(owner) {
  const entries = ownerRegistry.get(owner);
  if (!entries || entries.size === 0) {
    owner.style.removeProperty('--port-sticky-owner-top-offset');
    owner.removeAttribute('data-sticky-scroll-owner');
    ownerRegistry.delete(owner);
    return;
  }
  let maxPx = 0;
  for (const px of entries.values()) {
    if (px > maxPx) maxPx = px;
  }
  if (maxPx > 0) {
    owner.setAttribute('data-sticky-scroll-owner', '');
    owner.style.setProperty('--port-sticky-owner-top-offset', `${Math.ceil(maxPx)}px`);
  } else {
    owner.style.removeProperty('--port-sticky-owner-top-offset');
    owner.removeAttribute('data-sticky-scroll-owner');
  }
}

function setOwnerEntry(owner, element, px) {
  let entries = ownerRegistry.get(owner);
  if (!entries) {
    entries = new Map();
    ownerRegistry.set(owner, entries);
  }
  entries.set(element, px);
  syncOwnerOffset(owner);
}

function removeOwnerEntry(owner, element) {
  const entries = ownerRegistry.get(owner);
  if (!entries) return;
  entries.delete(element);
  syncOwnerOffset(owner);
}

/**
 * Registers a `sticky top-0` element's rendered height on its nearest vertical
 * scroll container only, setting `--port-sticky-owner-top-offset` without
 * leaking into outer ancestors or sibling/nested scroll containers.
 *
 * Returns a callback ref to attach to the sticky bar element.
 */
export function useStickyTopOffset(active = true) {
  const [element, setElement] = useState(null);

  useEffect(() => {
    if (!active || !element || typeof window === 'undefined' || typeof getComputedStyle !== 'function') {
      return undefined;
    }

    let currentOwner = null;

    const update = () => {
      const isSticky = getComputedStyle(element).position === 'sticky';
      const height = isSticky ? element.getBoundingClientRect().height : 0;
      const nextPx = height > 0 ? Math.ceil(height + EXTRA_CLEARANCE_PX) : 0;
      const nextOwner = nextPx > 0 ? findStickyScrollOwner(element) : null;

      if (currentOwner && currentOwner !== nextOwner) {
        removeOwnerEntry(currentOwner, element);
      }
      currentOwner = nextOwner;
      if (nextOwner) {
        setOwnerEntry(nextOwner, element, nextPx);
      }
    };

    update();

    let observer = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(update);
      observer.observe(element);
    }
    window.addEventListener('resize', update);

    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', update);
      if (currentOwner) {
        removeOwnerEntry(currentOwner, element);
      }
    };
  }, [active, element]);

  return setElement;
}

export default useStickyTopOffset;
