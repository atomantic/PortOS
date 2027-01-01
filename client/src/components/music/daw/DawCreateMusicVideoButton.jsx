/** Start a Music Video from a library track with its cached work, then open its setup. */

import { useState } from 'react';
import { useNavigate } from '../../../lib/router/index.js';
import { Film, Loader2 } from '../../icons';
import toast from '../../ui/Toast';
import { createMusicVideoFromTrack } from '../../../services/apiMusicVideoProjects.js';

export default function DawCreateMusicVideoButton({ trackId, className }) {
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const create = async () => {
    setBusy(true);
    try {
      const { project, seeded } = await createMusicVideoFromTrack({ trackId }, { silent: true });
      const reused = Object.entries({ analysis: seeded.analysis, 'aligned lyrics': seeded.lyricsAligned, 'vocal stem': seeded.vocalStem, MIDI: seeded.midi })
        .filter(([, present]) => present).map(([name]) => name);
      toast.success(reused.length ? `Music Video created with the track's ${reused.join(', ')}` : 'Music Video created');
      navigate(`/music-video/${encodeURIComponent(project.id)}/setup`);
    } catch (err) {
      toast.error(err?.message || 'Could not create the Music Video');
      setBusy(false);
    }
  };
  return (
    <button type="button" className={className} disabled={busy} onClick={create}
      title="Start a Music Video from this song with its cached analysis, aligned lyrics, vocal stem and MIDI already in place">
      {busy ? <Loader2 className="h-3 w-3 animate-spin" /> : <Film className="h-3 w-3" />} Create Music Video
    </button>
  );
}
