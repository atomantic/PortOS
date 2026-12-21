// Screen-travel badges (#25030): which takes of a shot travel against its Screen travel setting.

// `entries` are `{ key, id, travel? }`: `id` is the clip's history id and `travel` a measure the take
// already carries. Missing measures are asked once per mount, and only while the shot has a setting; a
// failed request leaves its takes without a badge rather than blocking the board.

import { useEffect, useRef, useState } from 'react';
import { getClipTravel } from '../services/apiImageVideo.js';
import { clipTravelAdvice } from '../../../server/lib/video/screenTravel.js';

const NONE = Object.freeze(new Map());
// The server's cap on one request.
const BATCH = 50;

/** `Map<key, advice>` for the entries that travel against `screenTravel` (after the shot's Mirror); empty without one. */
export default function useClipTravelAdvice(entries, { screenTravel = null, mirrored = false } = {}) {
  const list = screenTravel ? (entries || []).filter((entry) => typeof entry?.id === 'string' && entry.id) : [];
  const key = [...new Set(list.filter((entry) => !entry.travel).map((entry) => entry.id))].sort().join('\n');
  const [measured, setMeasured] = useState(NONE);
  const asked = useRef(new Set());
  useEffect(() => {
    const wanted = key ? key.split('\n').filter((id) => !asked.current.has(id)) : [];
    if (!wanted.length) return undefined;
    wanted.forEach((id) => asked.current.add(id));
    // Ids whose answer has not been applied; the cleanup hands them back to the next run.
    const pending = new Set(wanted);
    let cancelled = false;
    for (let at = 0; at < wanted.length; at += BATCH) {
      const batch = wanted.slice(at, at + BATCH);
      getClipTravel(batch, { silent: true })
        .then(({ travel } = {}) => {
          if (cancelled || !travel) return;
          batch.forEach((id) => pending.delete(id));
          setMeasured((previous) => new Map([...previous, ...batch.filter((id) => id in travel).map((id) => [id, travel[id]])]));
        })
        // A failed batch stays pending, so the next change of `entries` asks for it again.
        .catch(() => {});
    }
    return () => {
      cancelled = true;
      pending.forEach((id) => asked.current.delete(id));
    };
  }, [key]);
  const advice = new Map();
  for (const entry of list) {
    const found = clipTravelAdvice({ screenTravel, travel: entry.travel ?? measured.get(entry.id), mirrored });
    if (found) advice.set(entry.key, found);
  }
  return advice;
}
