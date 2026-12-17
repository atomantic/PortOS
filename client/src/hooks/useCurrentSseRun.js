/**
 * Run-scoped view over `useSseProgress` for consumers that swap jobs (a second episode, a re-render).
 * The base hook keeps `latest` across URL changes and its `closed` flag is still true for one commit
 * after the URL changes, so a retained terminal frame from the PREVIOUS job would replay against the
 * NEW one. `frame` is only the frame received on `url`; `closed` only counts once this URL has been
 * seen open (or delivered a frame).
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
