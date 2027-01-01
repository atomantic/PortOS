import { useEffect, useRef } from 'react';
import { useSurfaceVisible } from '../../../hooks/useSurfaceVisibility.js';
import { isElementTreeVisible, observeAncestorVisibility } from '../../../lib/elementTreeVisibility.js';
import { getPostPromptDwellMs, POST_PROMPT_DWELL_MS } from '../../../lib/postPromptDwell.js';
import { reportPostFunnelStep } from '../../../services/apiPostFunnel.js';

export { POST_PROMPT_DWELL_MS };

// Render beside a daily POST prompt. Reports it as shown once the prompt stays
// continuously visible in the viewport (document visible, surface context
// active, and ancestor DOM tree unoccluded) for the dwell threshold; the server
// counts one per surface per local day.
export default function PostPromptShown({ surface, dwellMs }) {
  const ref = useRef(null);
  const reportedSurfaceRef = useRef(null);
  const surfaceVisible = useSurfaceVisible();

  useEffect(() => {
    if (!surfaceVisible || reportedSurfaceRef.current === surface) return undefined;
    const node = ref.current;
    const host = node?.parentElement;
    if (!node || !host) return undefined;

    const requiredDwellMs = Number.isFinite(dwellMs) ? Math.max(0, dwellMs) : getPostPromptDwellMs();

    let active = true;
    let reported = false;
    let intersecting = typeof IntersectionObserver !== 'function';
    let intersectionObserver = null;
    let mutationObserver = null;
    let dwellTimer = null;

    const clearDwellTimer = () => {
      if (dwellTimer !== null) {
        clearTimeout(dwellTimer);
        dwellTimer = null;
      }
    };

    const cleanup = () => {
      active = false;
      clearDwellTimer();
      document.removeEventListener('visibilitychange', syncVisibility);
      intersectionObserver?.disconnect();
      intersectionObserver = null;
      mutationObserver?.disconnect();
      mutationObserver = null;
    };

    const consumeIntersectionEntries = (entries) => {
      if (!Array.isArray(entries) || entries.length === 0) {
        return { updated: false, sawExit: false };
      }
      let sawExit = false;
      for (const entry of entries) {
        if (!entry?.isIntersecting) {
          sawExit = true;
        }
      }
      intersecting = Boolean(entries.at(-1)?.isIntersecting);
      return { updated: true, sawExit };
    };

    const isCurrentlyVisible = () => (
      intersecting
      && document.visibilityState === 'visible'
      && isElementTreeVisible(host)
    );

    const commitReport = () => {
      clearDwellTimer();
      if (!active || reported) return;
      const queuedEntries = typeof intersectionObserver?.takeRecords === 'function'
        ? intersectionObserver.takeRecords()
        : [];
      const { sawExit } = consumeIntersectionEntries(queuedEntries);
      if (!isCurrentlyVisible()) return;
      if (sawExit && requiredDwellMs > 0) {
        dwellTimer = setTimeout(commitReport, requiredDwellMs);
        return;
      }
      reported = true;
      reportedSurfaceRef.current = surface;
      cleanup();
      reportPostFunnelStep('shown', surface);
    };

    const syncVisibility = () => {
      if (!active || reported) return;
      if (!isCurrentlyVisible()) {
        clearDwellTimer();
        return;
      }
      if (requiredDwellMs <= 0) {
        commitReport();
        return;
      }
      if (dwellTimer === null) {
        dwellTimer = setTimeout(commitReport, requiredDwellMs);
      }
    };

    document.addEventListener('visibilitychange', syncVisibility);
    mutationObserver = observeAncestorVisibility(host, syncVisibility);

    if (typeof IntersectionObserver === 'function') {
      intersectionObserver = new IntersectionObserver((entries) => {
        if (!active || reported) return;
        const { updated, sawExit } = consumeIntersectionEntries(entries);
        if (!updated) return;
        if (sawExit || !intersecting) {
          clearDwellTimer();
        }
        syncVisibility();
      });
      intersectionObserver.observe(node);
    } else {
      syncVisibility();
    }

    return cleanup;
  }, [surface, surfaceVisible, dwellMs]);

  return <span ref={ref} aria-hidden="true" className="sr-only pointer-events-none" />;
}
