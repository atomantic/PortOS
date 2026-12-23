import { useEffect, useState } from 'react';
import { Link } from '../../../lib/router/index.js';
import { getTrack, trackAudioUrl } from '../../../services/apiTracks.js';

/** Plays the track a lyrics item came from. Nothing when the track is gone. */
export default function MemoryTrackPlayer({ trackId }) {
  const [track, setTrack] = useState(null);
  useEffect(() => {
    let current = true;
    getTrack(trackId, { silent: true })
      .then((found) => { if (current) setTrack(found); })
      .catch(() => {});
    return () => { current = false; };
  }, [trackId]);
  if (!track) return null;
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
      {track.audioFilename && <audio controls preload="none" src={trackAudioUrl(track.audioFilename)} aria-label={`Play ${track.title}`} className="w-full max-w-md" />}
      <Link to={`/music/generate/lyrics?trackId=${encodeURIComponent(trackId)}`} className="inline-flex min-h-11 items-center text-sm text-port-accent hover:underline">
        Open the track's lyrics
      </Link>
    </div>
  );
}
