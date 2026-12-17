/**
 * Run-scoped `useSseProgress` for consumers that swap jobs. Use when: a second job must not replay the first's terminal frame.
 *
 * The base hook keeps `latest` across URL changes and its `closed` flag is still true for one commit
 * after the URL changes. `frame` is only the frame received on `url`; `closed` only counts once this
 * URL has been seen open (or delivered a frame).
 */
import { useEffect, useState } from 'react';
import { useSseProgress } from './useSseProgress.js';

export default function useCurrentSseRun(url, options) {
  const sse = useSseProgress(url, options);
  const [openedUrl, setOpenedUrl] = useState(null);
  useEffect(() => {
    if (url && !sse.closed) setOpenedUrl(url);
  }, [url, sse.closed]);
  const frame = url && sse.latestUrl === url ? sse.latest : null;
  const closed = !!url && sse.closed && (openedUrl === url || !!frame);
  return { frame, closed };
}
