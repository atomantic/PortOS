// Restore the document and nested page scrollers by browser history entry.

import { useLayoutEffect, useRef } from 'react';
import { shouldIgnoreGlobalKey } from '../a11yKeyboard.js';

const MAX_ENTRIES = 100;
const RESTORE_WINDOW_MS = 2000; // counted from the last growth towards a place not reached yet
const RESTORE_LIMIT_MS = 15000;
const STABLE_HEIGHT_MS = 250;
const DOCUMENT_PATH = Symbol('document');
const SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ']);
const OPT_OUT = '[data-scroll-restore="off"]';

function scrollPath(main, element) {
  const indexes = [];
  while (element !== main) {
    if (element.dataset.scrollKey) return JSON.stringify([element.dataset.scrollKey, ...indexes]);
    const parent = element.parentElement;
    indexes.unshift(Array.prototype.indexOf.call(parent.children, element));
    element = parent;
  }
  return JSON.stringify([null, ...indexes]);
}

function resolveScroller(main, path) {
  if (path === DOCUMENT_PATH) return document.scrollingElement;
  if (!main) return null;
  const [key, ...indexes] = JSON.parse(path);
  let element = key ? main.querySelector(`[data-scroll-key="${CSS.escape(key)}"]`) : main;
  for (const index of indexes) element = element?.children[index];
  return element instanceof HTMLElement && !element.closest(OPT_OUT) && canScroll(element) ? element : null;
}

function canScroll(element) {
  return ['auto', 'scroll', 'overlay'].includes(getComputedStyle(element).overflowY);
}

function remember(positions, key, path, top) {
  const entry = positions.get(key) ?? new Map();
  entry.set(path, Math.max(0, top));
  positions.delete(key);
  positions.set(key, entry);
  if (positions.size > MAX_ENTRIES) positions.delete(positions.keys().next().value);
}

function isScrollbarPress(event) {
  const element = event.target;
  if (!(element instanceof HTMLElement)) return false;
  if (element === document.documentElement) return event.clientX >= element.clientWidth;
  if (element.scrollHeight <= element.clientHeight || !canScroll(element)) return false;
  const { left } = element.getBoundingClientRect();
  const x = event.clientX - left - element.clientLeft;
  return x < 0 || x >= element.clientWidth;
}

export function useScrollRestoration(router, { location, historyAction, preserveScroll }) {
  const history = useRef(null);
  useLayoutEffect(() => {
    if (!router.scrollRestoration) return;
    if (history.current?.router !== router) history.current = { router, positions: new Map() };

    const { positions, previous } = history.current;
    const { key, hash, pathname } = location;
    const elements = new Map();
    history.current.previous = { location, elements };
    const pending = new Map();
    const docScroller = document.scrollingElement;
    const main = document.getElementById('main-content');
    const pop = historyAction === 'POP' || previous?.location === location;
    let frame;

    // A retained scroll surface needs an explicit reset on a new visit. With
    // REPLACE, page-owned surfaces survive tab changes, while the shared
    // document and padded shell preserve their position within the same page.
    // A PUSH that asks for `preserveScroll` preserves both within the same page.
    if (!hash) {
      const saved = pop ? positions.get(key) : null;
      const retained = new Map(previous?.elements);
      retained.set(docScroller, DOCUMENT_PATH);
      for (const [element, previousPath] of retained) {
        if (!element?.isConnected) continue;
        const isDocument = element === docScroller;
        if (!isDocument && (!main?.contains(element) || element.closest(OPT_OUT))) continue;
        const path = isDocument ? DOCUMENT_PATH : scrollPath(main, element);
        if (saved?.has(path)) continue;
        const samePage = pathname === previous?.location.pathname;
        const preserve = previous && (historyAction === 'REPLACE'
          ? samePage || (!isDocument && element !== main)
          : preserveScroll && samePage);
        const top = preserve ? positions.get(previous.location.key)?.get(previousPath) ?? element.scrollTop : 0;
        if (top > 0) {
          pending.set(path, { top });
          // A second navigation can leave this REPLACE before it settles.
          remember(positions, key, path, top);
        } else {
          element.scrollTop = 0;
        }
      }
      for (const [path, top] of saved ?? []) {
        pending.set(path, { top });
      }
    }

    function record(element, path) {
      elements.set(element, path);
      remember(positions, key, path, element.scrollTop);
    }

    function onScroll(event) {
      if (router.state.location !== location) return;
      let element = event.target;
      let path = DOCUMENT_PATH;
      if (element === document) {
        element = docScroller;
      } else {
        const currentMain = document.getElementById('main-content');
        if (!(element instanceof HTMLElement) || !currentMain?.contains(element) || element.closest(OPT_OUT)
          || element.scrollHeight <= element.clientHeight || !canScroll(element)) return;
        path = scrollPath(currentMain, element);
      }
      if (!element) return;
      const target = pending.get(path);
      if (!target) {
        record(element, path);
      } else if (target.element === element && element.scrollHeight === target.height
        && element.clientHeight === target.clientHeight && Math.abs(element.scrollTop - target.appliedTop) >= 1) {
        // Some browsers handle a native scrollbar press outside the DOM. Its
        // scroll can still be detected when it moves an otherwise stable box.
        cancelRestore();
      }
    }

    function stop() {
      cancelAnimationFrame(frame);
      document.removeEventListener('wheel', cancelRestore, true);
      document.removeEventListener('touchstart', cancelRestore, true);
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', onPointerDown, true);
    }

    function cancelRestore() {
      const currentMain = document.getElementById('main-content');
      for (const path of pending.keys()) {
        const element = resolveScroller(currentMain, path);
        if (element) record(element, path);
      }
      pending.clear();
      stop();
    }

    function onKeyDown(event) {
      if (!event.defaultPrevented && SCROLL_KEYS.has(event.key) && !shouldIgnoreGlobalKey(event)) cancelRestore();
    }

    function onPointerDown(event) {
      if (isScrollbarPress(event)) cancelRestore();
    }

    const started = performance.now();
    let progressed = started;
    function restore(now) {
      if (router.state.location !== location) {
        stop();
        return;
      }
      if (now - progressed >= RESTORE_WINDOW_MS || now - started >= RESTORE_LIMIT_MS) {
        cancelRestore();
        return;
      }
      const currentMain = document.getElementById('main-content');
      for (const [path, target] of pending) {
        const element = resolveScroller(currentMain, path);
        if (!element) {
          target.element = null;
          continue;
        }
        elements.set(element, path);
        const height = element.scrollHeight;
        const clientHeight = element.clientHeight;
        const top = Math.min(target.top, Math.max(0, height - clientHeight));
        // A list that loads on scroll grows page by page.
        if (top < target.top && height > target.height) progressed = now;
        if (element !== target.element || height !== target.height || clientHeight !== target.clientHeight) {
          Object.assign(target, { element, height, clientHeight, stableSince: now });
        }
        if (element.scrollTop > top || Math.abs(element.scrollTop - top) >= 1) element.scrollTop = top;
        target.appliedTop = element.scrollTop;
        // Reaching the offset once is insufficient: subsequent layout can
        // move it again. Clamped or temporarily absent surfaces keep waiting.
        if (top === target.top && now - target.stableSince >= STABLE_HEIGHT_MS) {
          pending.delete(path);
          record(element, path);
        }
      }
      if (pending.size) frame = requestAnimationFrame(restore);
      else stop();
    }

    document.addEventListener('scroll', onScroll, { capture: true, passive: true });
    if (pending.size) {
      document.addEventListener('wheel', cancelRestore, { capture: true, passive: true });
      document.addEventListener('touchstart', cancelRestore, { capture: true, passive: true });
      document.addEventListener('keydown', onKeyDown);
      document.addEventListener('pointerdown', onPointerDown, true);
      restore(started);
    }

    return () => {
      document.removeEventListener('scroll', onScroll, true);
      stop();
    };
  }, [router, location, historyAction, preserveScroll]);
}
