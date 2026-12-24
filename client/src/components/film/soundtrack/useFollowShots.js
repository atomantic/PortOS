// The built files that Follow shots tracks play in rehearsal (#25765), kept in step with the shots on screen.

import { useCallback, useEffect, useMemo, useState } from 'react';
import { followShotsLayout, followShotsTrack, soundtrackTrackKey } from '../../../lib/filmScript.js';
import { buildFilmFollowShots } from '../../../services/apiFilm';

const NOTHING = Object.freeze({ savedKey: null, tracks: [], error: '' });

/**
 * `read(track)` → `{ status, filename, error, silentShotIds }` for a track with `followShots`: 'ready' (`filename` is built from the
 * shots on screen), 'building', 'saving', 'unsaved' (the shots differ from the saved ones, and the server builds from those) or 'error'.
 * `play(track)` is the track as it sounds now: itself when it follows nothing, or null while its file is not ready, so an older layout is never heard.
 */
export default function useFollowShots({ workId, draft, plan, shots, tracks }) {
  const layouts = useMemo(() => new Map(tracks.filter((track) => track.followShots?.pieces).map((track) => {
    const layout = followShotsLayout(plan, { shots }, track.followShots);
    return [soundtrackTrackKey(track), { text: JSON.stringify(layout), silentShotIds: layout.silentShotIds }];
  })), [plan, shots, tracks]);
  const savedKey = draft && tracks.some((track) => track.followShots)
    ? [draft.id, draft.contentHash, draft.finishing?.revision, draft.soundtrack?.revision].join(' ') : null;
  const [built, setBuilt] = useState(NOTHING);
  const [attempt, setAttempt] = useState(0);
  const draftId = draft?.id;

  useEffect(() => {
    if (!savedKey) return undefined;
    let current = true;
    buildFilmFollowShots(workId, draftId, { silent: true }).then(
      (result) => { if (current) setBuilt({ savedKey, tracks: result.tracks, error: '' }); },
      (error) => { if (current) setBuilt({ savedKey, tracks: [], error: error.message }); },
    );
    return () => { current = false; };
  }, [workId, draftId, savedKey, attempt]);

  const read = useCallback((track) => {
    const layout = layouts.get(soundtrackTrackKey(track));
    if (!layout) return { status: 'saving', silentShotIds: [] };
    const { silentShotIds } = layout;
    const made = built.tracks.find((item) => item.key === soundtrackTrackKey(track) && item.source === track.filename && JSON.stringify(item.layout) === layout.text);
    if (made) return { status: made.error ? 'error' : 'ready', filename: made.filename, error: made.error, silentShotIds };
    if (built.savedKey !== savedKey) return { status: 'building', silentShotIds };
    return built.error ? { status: 'error', error: built.error, silentShotIds } : { status: 'unsaved', silentShotIds };
  }, [layouts, built, savedKey]);
  const play = useCallback((track) => {
    if (!track.followShots) return track;
    const { filename } = read(track);
    return filename ? followShotsTrack(track, filename) : null;
  }, [read]);
  const retry = useCallback(() => {
    setBuilt(NOTHING);
    setAttempt((count) => count + 1);
  }, []);
  return useMemo(() => ({ read, play, retry }), [read, play, retry]);
}
