import { useEffect, useRef } from 'react';
import { useSurfaceVisible } from '../../../hooks/useSurfaceVisibility.js';
import { isElementTreeVisible, observeAncestorVisibility } from '../../../lib/elementTreeVisibility.js';
import { reportPostFunnelStep } from '../../../services/apiPostFunnel.js';

// Render beside a daily POST prompt. Reports it as shown once the prompt
// intersects the viewport while the document, surface context, and ancestor
// DOM tree are visible and unoccluded; the server counts one per surface per
// local day.
export default function PostPromptShown({ surface }) {
  const ref = useRef(null);
  const reportedSurfaceRef = useRef(null);
  const surfaceVisible = useSurfaceVisible();

  useEffect(() => {
    if (!surfaceVisible || reportedSurfaceRef.current === surface) return undefined;
    const node = ref.current;
    const host = node?.parentElement;
    if (!node || !host) return undefined;

    let reported = false;
    let intersecting = typeof IntersectionObserver !== 'function';
    let intersectionObserver = null;
    let mutationObserver = null;

    const cleanup = () => {
      document.removeEventListener('visibilitychange', reportIfVisible);
      intersectionObserver?.disconnect();
      intersectionObserver = null;
      mutationObserver?.disconnect();
      mutationObserver = null;
    };

    const reportIfVisible = () => {
      if (
        reported
        || !intersecting
        || document.visibilityState !== 'visible'
        || !isElementTreeVisible(host)
      ) {
        return;
      }
      reported = true;
      reportedSurfaceRef.current = surface;
      cleanup();
      reportPostFunnelStep('shown', surface);
    };

    document.addEventListener('visibilitychange', reportIfVisible);
    mutationObserver = observeAncestorVisibility(host, reportIfVisible);

    if (typeof IntersectionObserver === 'function') {
      intersectionObserver = new IntersectionObserver((entries) => {
        intersecting = Boolean(entries.at(-1)?.isIntersecting);
        reportIfVisible();
      });
      intersectionObserver.observe(node);
    } else {
      reportIfVisible();
    }

    return cleanup;
  }, [surface, surfaceVisible]);

  return <span ref={ref} aria-hidden="true" className="sr-only pointer-events-none" />;
}
