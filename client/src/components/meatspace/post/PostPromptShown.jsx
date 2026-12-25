import { useEffect, useRef } from 'react';
import { reportPostFunnelStep } from '../../../services/apiPostFunnel.js';

// Render beside a daily POST prompt. Reports it as shown once the prompt
// intersects the viewport while the document is visible; the server counts
// one per surface per local day.
export default function PostPromptShown({ surface }) {
  const ref = useRef(null);

  useEffect(() => {
    const node = ref.current;
    if (!node) return undefined;

    let reported = false;
    let intersecting = typeof IntersectionObserver !== 'function';
    let observer = null;

    const cleanup = () => {
      document.removeEventListener('visibilitychange', reportIfVisible);
      observer?.disconnect();
      observer = null;
    };

    const reportIfVisible = () => {
      if (reported || !intersecting || document.visibilityState !== 'visible') return;
      reported = true;
      cleanup();
      reportPostFunnelStep('shown', surface);
    };

    document.addEventListener('visibilitychange', reportIfVisible);

    if (typeof IntersectionObserver === 'function') {
      observer = new IntersectionObserver((entries) => {
        intersecting = Boolean(entries.at(-1)?.isIntersecting);
        reportIfVisible();
      });
      observer.observe(node);
    } else {
      reportIfVisible();
    }

    return cleanup;
  }, [surface]);

  return <span ref={ref} aria-hidden="true" className="sr-only pointer-events-none" />;
}
