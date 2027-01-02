/**
 * One YouTube-audio-import job slot (#1945): start/cancel + SSE progress + terminal-frame handling via
 * `POST /api/tracks/import/youtube`.
 *
 * Returns `{ active, percent, message, error, livePath, start(url, context, { trackId }), cancel, clearError }`;
 * `trackId` adds the song to that track as a take. `onComplete(track, context)` fires with the finished Track. Show `message` (what the import is doing)
 * and `error` (why the last one failed) with `TrackImportStatus`. Call once per UI surface that can independently kick off an import — a shared
 * slot would let one surface's kickoff orphan another's in-flight job. Use when: Any picker that lets
 * a user paste a YouTube URL to create a Track (Music Video's create form and track-change row).
 */

import { useRef, useState } from 'react';
import { importTrackFromYoutube, importTrackFromSuno, cancelTrackImport, trackImportEventsUrl } from '../services/apiTracks.js';
import { isSunoSongUrl } from '../../../server/lib/sunoSong.js';
import useSseJobSlot from './useSseJobSlot.js';

/**
 * One audio-import job slot (#1945) for a pasted YouTube or Suno song link (Suno imports title, lyrics and style): start/cancel + SSE progress + terminal-frame handling, a thin wrapper over `useSseJobSlot` (#2368). Call it once per UI surface that can independently kick off an import so each owns its own job and SSE subscription (a shared slot would let a second surface's kickoff orphan the first's in-flight job).
 * `onComplete(track, context, renderId)` fires once the import lands a Track (`renderId` is its take); `context` is whatever was passed to `start(url, context)`, captured at kickoff so a slow job still attaches to the right target even if the caller's state changes meanwhile.
 * A failure is `error` until the next start: the surface shows it in place, so it is no toast. A slot that outlives its surface passes `onError(message)` to tell the user there too.
 */
export default function useYoutubeTrackImport({ onComplete, onError } = {}) {
  const [error, setError] = useState('');
  // The tab to sign in on, when that is why the import failed.
  const [livePath, setLivePath] = useState(null);
  // `start` calls `startRequest` synchronously, so this is always the id of the job being kicked off.
  const takeTrackId = useRef(undefined);
  const { active, percent, latest, start, cancel } = useSseJobSlot({
    startRequest: (url) => (isSunoSongUrl(url) ? importTrackFromSuno : importTrackFromYoutube)(url, { trackId: takeTrackId.current, silent: true }),
    eventsUrl: trackImportEventsUrl,
    cancelRequest: cancelTrackImport,
    trimStartArg: true,
    onComplete: (frame, context) => onComplete?.(frame.track, context, frame.renderId),
    successToast: (frame) => (frame.reused
      ? 'Already in your library'
      : `Imported "${frame.track.title}" from ${frame.source === 'suno' ? 'Suno' : 'YouTube'}`),
    onErrorFrame: (frame) => {
      fail(frame.error || 'Audio import failed', frame.livePath);
      return true;
    },
    onKickoffError: (err) => {
      fail(err?.message || 'Failed to start the audio import');
      return true;
    },
    canceledMessage: 'Audio import cancelled',
    lostConnectionMessage: 'Lost connection to the audio import — check the music library',
  });
  function fail(message, path = null) {
    setError(message);
    setLivePath(path);
    onError?.(message);
  }
  const clearError = () => { setError(''); setLivePath(null); };
  return {
    active, percent, message: latest?.message || '', error, livePath, clearError, cancel,
    start: (url, context, { trackId } = {}) => {
      clearError();
      takeTrackId.current = trackId;
      start(url, context);
    },
  };
}
