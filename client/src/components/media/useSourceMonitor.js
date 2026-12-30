/**
 * The take open in the Video Timeline's source monitor, with its marks.
 *
 * `openSource(clip, { atSec, inSec, outSec, matchedSec })` is the one way in: a library tile, Match Frame and any later
 * search that already knows a range use it. Another take starts without marks; the same take keeps them unless the
 * caller gives a range. `atSec` moves the picture, `matchedSec` is the time in the cut that Match Frame read.
 */
import { useCallback, useState } from 'react';
import { snapToSourceFrame } from '../../lib/videoTimelineSource.js';

const snapped = (clip, sec) => (Number.isFinite(sec) ? snapToSourceFrame(clip, sec) : null);

export default function useSourceMonitor() {
  // `{ clip, inSec, outSec, seek: { sec } | null, matchedSec }`. A mark that is not set is null.
  const [source, setSource] = useState(null);
  const openSource = useCallback((clip, { atSec, inSec, outSec, matchedSec = null } = {}) => setSource((open) => {
    const same = open?.clip.id === clip.id;
    const ranged = inSec !== undefined || outSec !== undefined;
    const marks = ranged
      ? { inSec: snapped(clip, inSec), outSec: snapped(clip, outSec) }
      : { inSec: same ? open.inSec : null, outSec: same ? open.outSec : null };
    const at = atSec ?? (ranged ? marks.inSec : null);
    // A new object for each request, so the same time can be asked for twice.
    return { clip, ...marks, seek: at == null ? (same ? open.seek : null) : { sec: at }, matchedSec };
  }), []);
  const markSource = useCallback((marks) => setSource((open) => open && {
    ...open, ...Object.fromEntries(Object.entries(marks).map(([mark, sec]) => [mark, snapped(open.clip, sec)])),
  }), []);
  const closeSource = useCallback(() => setSource(null), []);
  return { source, openSource, markSource, closeSource };
}
