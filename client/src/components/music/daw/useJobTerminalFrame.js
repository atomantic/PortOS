/**
 * useJobTerminalFrame — await one SSE job stream at a time as a promise, for
 * multi-step flows (bounce, then record; import, then place) that read best as
 * sequential code. Resolves with the terminal frame, or an `error` frame when
 * the stream closes first. `progress` is the latest frame of the awaited job.
 */

import { useCallback, useEffect, useState } from 'react';
import { isTerminalSseFrame, useSseProgress } from '../../../hooks/useSseProgress';

export default function useJobTerminalFrame() {
  const [waiting, setWaiting] = useState(null); // { url, resolve }
  const { latest, latestUrl, closed } = useSseProgress(waiting?.url ?? null, { maxFrames: 0 });
  const current = waiting && latestUrl === waiting.url ? latest : null;

  useEffect(() => {
    if (!waiting) return;
    if (isTerminalSseFrame(current)) {
      setWaiting(null);
      waiting.resolve(current);
    } else if (closed) {
      setWaiting(null);
      waiting.resolve({ type: 'error', error: 'Lost the connection to the job before it finished' });
    }
  }, [waiting, current, closed]);

  const waitFor = useCallback((url) => new Promise((resolve) => setWaiting({ url, resolve })), []);
  return { waitFor, progress: current };
}
