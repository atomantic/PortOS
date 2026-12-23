import { useEffect } from 'react';
import { reportPostFunnelStep } from '../../../services/apiPostFunnel.js';

// Render beside a daily POST prompt. Reports it as shown once the document is
// visible; the server counts one per surface per local day.
export default function PostPromptShown({ surface }) {
  useEffect(() => {
    const report = () => {
      if (document.visibilityState === 'hidden') return;
      document.removeEventListener('visibilitychange', report);
      reportPostFunnelStep('shown', surface);
    };
    document.addEventListener('visibilitychange', report);
    report();
    return () => document.removeEventListener('visibilitychange', report);
  }, [surface]);
  return null;
}
