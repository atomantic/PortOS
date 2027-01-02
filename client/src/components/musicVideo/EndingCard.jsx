import { useEffect, useMemo, useState } from 'react';
import { Scissors } from '../icons';
import StatsOutroCanvas from './StatsOutroCanvas.jsx';
import StatsOutroPanel from './StatsOutroPanel.jsx';
import { EndingCardFrame, EndingThumbnailButton } from './EndingCardParts.jsx';
import useMusicVideoStatsOutro from '../../hooks/useMusicVideoStatsOutro.js';
import { getMusicVideoOutroStats } from '../../services/apiMusicVideo.js';
import { formatCount } from '../../lib/formatters.js';
import { normalizeStatsOutro, statsOutroRows } from '../../../../server/lib/musicVideo/musicVideoStatsOutro.js';

/** The ending as it shows: its own settings, else the ones it gets when turned on. */
const endingLook = (project) => normalizeStatsOutro(project.statsOutro || {});
const endingSeconds = (project) => endingLook(project).durationSec;

// The frame a still of the ending shows: every count landed, before it fades out.
const posterTime = (seconds) => Math.max(0, seconds - 1);

/**
 * The project's cutting room floor tally while the Ending card is open,
 * fetched each time it opens so it counts the latest choices. Null while it
 * loads or when it cannot be read.
 */
function useEndingStats(projectId) {
  const [stats, setStats] = useState(null);
  useEffect(() => {
    let active = true;
    getMusicVideoOutroStats(projectId, { silent: true })
      .then((next) => { if (active) setStats(next?.stats || null); })
      .catch(() => {});
    return () => { active = false; };
  }, [projectId]);
  return stats;
}

/** The Ending's thumbnail after the last shot on the board: its run time after the song, or Off. */
export function EndingThumbnail({ project, open, onOpen }) {
  const outro = normalizeStatsOutro(project.statsOutro);
  return (
    <EndingThumbnailButton open={open} onOpen={onOpen} label="Open the ending: cutting room floor" title="Ending · Cutting room floor"
      enabled={outro?.enabled} seconds={endingSeconds(project)} artClassName="text-[#e8c27a]">
      <Scissors size={20} aria-hidden="true" />
      <span className="px-1 text-center font-mono text-[10px] uppercase tracking-wider">The cutting room floor</span>
    </EndingThumbnailButton>
  );
}

/**
 * The open Ending on the board: a preview of the scene (with the project's
 * film look, as the render grades it), its on/off and length, and the counts
 * it shows. The counts and the floor's stills come from the project itself.
 */
export default function EndingCard({ project, onEditLocal, onSave, onClose }) {
  const look = useMemo(() => endingLook(project), [project]);
  const seconds = look.durationSec;
  const stats = useEndingStats(project.id);
  const preview = useMusicVideoStatsOutro({ projectId: project.id, seconds });
  const shown = preview.stats || stats;
  const t = preview.active ? preview.t : posterTime(seconds);
  const rows = shown ? statsOutroRows(shown, look.hidden) : [];
  return (
    <EndingCardFrame label="Ending: cutting room floor" icon={Scissors} title="Ending · Cutting room floor" closeLabel="Close the ending" onClose={onClose}
      filmLook={project.filmLook} t={t} seconds={seconds} preview={preview}
      canvas={<StatsOutroCanvas stats={shown} outro={look} t={t} durationSec={seconds} />}>
      <StatsOutroPanel project={project} onEditLocal={onEditLocal} onSave={onSave} />
      {rows.length > 0 && (
        <dl aria-label="What the ending counts" className="space-y-0.5 text-xs">
          {rows.map((row) => (
            <div key={row.label} className={`flex justify-between gap-2 ${row.accent ? 'font-medium text-port-accent' : ''}`}>
              <dt className="min-w-0 truncate">{row.label}</dt>
              <dd className="tabular-nums">{formatCount(row.value, { fallback: '0' })}</dd>
            </div>
          ))}
        </dl>
      )}
      <p className="text-xs text-port-text-muted">Unused stills fill the floor behind the counts.</p>
    </EndingCardFrame>
  );
}
