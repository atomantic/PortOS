/**
 * `useTrackRecord(trackId)` → `{ track, state: 'idle'|'loading'|'ready'|'error', error }` — one music
 * track's full record (lyrics, style prompt, takes) read on demand.
 *
 * Use when: a surface needs a field the library's summary rows omit (`?view=summary` carries only
 * title, artist, duration, audio pointer and created date). A falsy `trackId` stays `'idle'`; a
 * response for a superseded id is dropped, and a failed read stays `'error'`, never an empty record.
 */

import { useEffect, useState } from 'react';
import { getTrack } from '../services/apiTracks.js';

const IDLE = Object.freeze({ track: null, state: 'idle', error: null });
const LOADING = Object.freeze({ track: null, state: 'loading', error: null });

export default function useTrackRecord(trackId) {
  // The answer is keyed by the id it was read for, so a changed id reads as `loading`
  // on the same render instead of showing the previous track's record for a frame.
  const [result, setResult] = useState({ id: null, track: null, error: null });

  useEffect(() => {
    if (!trackId) return undefined;
    let active = true;
    getTrack(trackId, { silent: true })
      .then((track) => { if (active) setResult({ id: trackId, track, error: null }); })
      .catch((error) => {
        if (active) setResult({ id: trackId, track: null, error: error instanceof Error ? error : new Error('Request failed') });
      });
    return () => { active = false; };
  }, [trackId]);

  if (!trackId) return IDLE;
  if (result.id !== trackId) return LOADING;
  return result.error
    ? { track: null, state: 'error', error: result.error }
    : { track: result.track, state: 'ready', error: null };
}
