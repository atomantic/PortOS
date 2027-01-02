// Music Designer's Suno engine: make a song, then bring each chosen result back as a take of the draft track.
import { useState } from 'react';
import { Link } from '../../lib/router/index.js';
import useYoutubeTrackImport from '../../hooks/useYoutubeTrackImport.js';
import { dawTrackProjectPath } from './daw/dawArrangement.js';
import SunoMcpPanel from './SunoMcpPanel.jsx';
import TrackImportStatus from './TrackImportStatus.jsx';
import { GHOST_BTN } from './designerStyles.js';

/** `resolveTrackId()` resolves the draft's id, creating the draft first when there is none. */
export default function DesignerSunoSource({ resolveTrackId, ...panelProps }) {
  // The page stays put after an import, so the other result can be brought in too.
  const [imported, setImported] = useState(null);
  const job = useYoutubeTrackImport({ onComplete: (track, _context, renderId) => setImported({ trackId: track.id, renderId }) });

  const bring = async (url) => {
    const trackId = await resolveTrackId();
    if (trackId) job.start(url, url, { trackId });
  };

  return (
    <div className="space-y-2">
      <SunoMcpPanel {...panelProps} onUseSong={bring} importing={job.active} />
      {job.active && <button type="button" className={GHOST_BTN} onClick={job.cancel}>Cancel import</button>}
      <TrackImportStatus job={job} className="text-sm" />
      {imported && (
        <Link to={dawTrackProjectPath(imported.trackId, imported.renderId)} className="inline-block text-sm text-port-accent underline">Open in DAW</Link>
      )}
    </div>
  );
}
