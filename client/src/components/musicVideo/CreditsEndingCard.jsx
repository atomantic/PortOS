import { useMemo } from 'react';
import { Clapperboard } from '../icons';
import CreditsOutroCanvas from './CreditsOutroCanvas.jsx';
import CreditsOutroPanel from './CreditsOutroPanel.jsx';
import { EndingCardFrame, EndingThumbnailButton } from './EndingCardParts.jsx';
import useMusicVideoStatsOutro from '../../hooks/useMusicVideoStatsOutro.js';
import { CREDITS_OUTRO_DEFAULTS, normalizeCreditsOutro } from '../../../../server/lib/musicVideo/musicVideoCreditsOutro.js';

/** The credits as they show: their own record, else the defaults they get when turned on. */
const creditsLook = (project) => normalizeCreditsOutro(project.creditsOutro || CREDITS_OUTRO_DEFAULTS);

// A still shows the held card (or the roll's middle) once it has faded in.
const posterTime = (seconds) => seconds / 2;

/** The credits' thumbnail after the cutting room floor on the board: their run time, or Off. */
export function CreditsThumbnail({ project, open, onOpen }) {
  const credits = normalizeCreditsOutro(project.creditsOutro);
  return (
    <EndingThumbnailButton open={open} onOpen={onOpen} label="Open the ending: credits" title="Ending · Credits"
      enabled={credits?.enabled} seconds={credits?.durationSec} artClassName="text-[#f4efe6]">
      <Clapperboard size={20} aria-hidden="true" />
      <span className="px-1 text-center font-serif text-[10px] uppercase tracking-[0.2em]">Credits</span>
    </EndingThumbnailButton>
  );
}

/** The open credits on the board: a preview of the page beside its editor. */
export default function CreditsEndingCard({ project, onEditLocal, onSave, onClose }) {
  const credits = useMemo(() => creditsLook(project), [project]);
  const seconds = credits.durationSec;
  const preview = useMusicVideoStatsOutro({ projectId: project.id, seconds });
  const t = preview.active ? preview.t : posterTime(seconds);
  return (
    <EndingCardFrame label="Ending: credits" icon={Clapperboard} title="Ending · Credits" closeLabel="Close the credits" onClose={onClose}
      filmLook={project.filmLook} t={t} seconds={seconds} preview={preview}
      canvas={<CreditsOutroCanvas credits={credits} t={t} durationSec={seconds} />}>
      <CreditsOutroPanel project={project} onEditLocal={onEditLocal} onSave={onSave} />
    </EndingCardFrame>
  );
}
