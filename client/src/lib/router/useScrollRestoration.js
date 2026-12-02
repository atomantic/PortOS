// Restore vertical scroll by history entry for PortOS's shared scroll surfaces.

import { useContext, useLayoutEffect, useRef } from 'react';
import { shouldIgnoreGlobalKey } from '../a11yKeyboard.js';
import { LocationContext, RouterContext } from './context.js';

const MAX_ENTRIES = 100;
const RESTORE_WINDOW_MS = 2000;
const SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ']);
const positionsByRouter = new WeakMap();

function rememberPosition(positions, key, surface, top) {
  const entry = positions.get(key) ?? {};
  entry[surface] = Math.max(0, top);
  positions.delete(key);
  positions.set(key, entry);
  if (positions.size > MAX_ENTRIES) positions.delete(positions.keys().next().value);
}

function restoreAfterGrowth(element, scrollTarget, content, top, onFinish) {
  function stop() {
    observer.disconnect();
    childrenObserver.disconnect();
    clearTimeout(timeout);
    scrollTarget.removeEventListener('wheel', finish);
    scrollTarget.removeEventListener('touchmove', finish);
    scrollTarget.removeEventListener('keydown', onKeyDown);
  }

  function finish() {
    stop();
    onFinish();
  }

  function onKeyDown(event) {
    if (!event.defaultPrevented && SCROLL_KEYS.has(event.key) && !shouldIgnoreGlobalKey(event)) finish();
  }

  function restore() {
    element.scrollTop = top;
    if (Math.abs(element.scrollTop - top) < 1) finish();
  }

  function observeContent() {
    observer.disconnect();
    observer.observe(element);
    if (content !== element) observer.observe(content);
    for (const child of content.children) observer.observe(child);
  }

  const observer = new ResizeObserver(restore);
  // Suspense and loading placeholders can replace the children during restoration.
  const childrenObserver = new MutationObserver(observeContent);
  observeContent();
  childrenObserver.observe(content, { childList: true });
  scrollTarget.addEventListener('wheel', finish, { passive: true });
  scrollTarget.addEventListener('touchmove', finish, { passive: true });
  scrollTarget.addEventListener('keydown', onKeyDown);
  const timeout = setTimeout(finish, RESTORE_WINDOW_MS);
  return stop;
}

/** Pass a shell ref, or omit it to restore the document scroller. */
export function useScrollRestoration(ref, surface = ref ? 'page' : 'document') {
  const router = useContext(RouterContext)?.router;
  const { location, navigationType } = useContext(LocationContext) ?? {};
  const lastLocation = useRef(null);

  useLayoutEffect(() => {
    // PageLayout also renders standalone, where there is no history to track.
    if (!router || !location) return;
    const element = ref ? ref.current : document.scrollingElement;
    if (!element) return;

    const previous = lastLocation.current;
    lastLocation.current = location;
    let positions = positionsByRouter.get(router);
    if (!positions) {
      positions = new Map();
      positionsByRouter.set(router, positions);
    }

    const scrollTarget = ref ? element : document;
    const { key, hash, pathname } = location;
    let frame;
    let capturedTop;
    let stopRestoring;
    const saveScroll = () => rememberPosition(positions, key, surface, element.scrollTop);

    // The page-owned body survives pathname-based tab changes. The shared
    // padded and document surfaces also survive cross-page replacements.
    const samePageReplace = navigationType === 'REPLACE' && previous
      && (surface === 'page' || previous.pathname === pathname);
    let top = 0;
    if (navigationType === 'POP' || previous === location) {
      top = positions.get(key)?.[surface] ?? 0;
    } else if (samePageReplace) {
      top = positions.get(previous.key)?.[surface] ?? element.scrollTop;
    }

    if (!hash) {
      element.scrollTop = top;
      if (Math.abs(element.scrollTop - top) >= 1) {
        stopRestoring = restoreAfterGrowth(element, scrollTarget, ref ? element : document.body, top, () => {
          stopRestoring = undefined;
          saveScroll();
        });
      }
    }
    if (!stopRestoring) saveScroll();

    const flushScroll = () => {
      frame = undefined;
      rememberPosition(positions, key, surface, capturedTop);
    };
    const onScroll = () => {
      // Native fragments can scroll after history commits and before React does.
      if (stopRestoring || router.state.location !== location) return;
      // Capture before the next render can shorten or unmount this scroller.
      capturedTop = element.scrollTop;
      frame ??= requestAnimationFrame(flushScroll);
    };
    scrollTarget.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      scrollTarget.removeEventListener('scroll', onScroll);
      stopRestoring?.();
      if (frame !== undefined) {
        cancelAnimationFrame(frame);
        flushScroll();
      }
    };
  }, [location, navigationType, ref, router, surface]);
}
