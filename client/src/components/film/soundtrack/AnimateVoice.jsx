// Open Video Gen with the exact dry take, the shot's still and the shot to file the clip on, leaving submission to the editor.
import { filmShotSourceWindow } from '../../../../../server/lib/film/retime/shotSourceWindow.js';
import { filmSpokenLines } from '../../../../../server/lib/film/filmScript.js';
import { round3 } from '../../../../../server/lib/primitives/roundNumber.js';
import { filmDefaultTake } from '../../../lib/filmScript.js';
import { filmGeneratorPath } from '../../../lib/filmFiling.js';
import { Link } from '../../../lib/router/index.js';
import { formatCount } from '../../../lib/formatters.js';

/** `filing` names the film draft, its finishing and the selected shot: the Dialogue track has no shot of its own. */
export default function AnimateVoice({ target, shot: cueShot, take, filing = {} }) {
  if (!['voiceover', 'dialogue'].includes(target.role) || !take.filename) return null;
  const dialogue = target.role === 'dialogue';
  const shot = dialogue ? filing.selectedShot : cueShot;
  if (dialogue && !(shot && filmSpokenLines([shot]).length)) return null;

  const { workId, draftId, finishing } = filing;
  const entry = finishing?.shots?.[shot?.sceneId];
  const [path, query] = filmGeneratorPath('video', workId, draftId, shot, finishing?.frame, entry).split('?');
  const params = new URLSearchParams(query);
  params.set('mode', 'a2v');
  params.set('audioFilename', take.filename);
  if (shot) {
    // Film seconds during which this track is heard inside the shot. The Dialogue track is sent only for this shot.
    const from = Math.max(shot.startSec, target.startSec);
    const stop = target.lengthSec ? target.startSec + target.lengthSec : Infinity;
    const heard = Math.min(stop, dialogue ? shot.endSec : Infinity) - from;
    if (from >= shot.endSec || heard <= 0) return null;
    // Take seconds, so a trimmed or retimed shot still starts the voice where the cut plays it.
    const clip = filmShotSourceWindow(shot, entry);
    params.set('audioLeadSec', String(round3(clip.startSec + (from - shot.startSec) * clip.rate)));
    if (from > target.startSec) params.set('audioStartSec', String(round3(from - target.startSec)));
    if (Number.isFinite(heard)) params.set('audioLengthSec', String(round3(heard)));
  }
  if (shot?.estimated) {
    return <span className="inline-flex flex-wrap items-center gap-1">
      <button type="button" className="port-studio-btn" disabled>Animate from voice</button>
      <span>Name this shot first</span>
    </span>;
  }
  const still = filmDefaultTake(shot, { kind: 'still' });
  const extra = !dialogue && shot ? take.durationSec - (shot.endSec - Math.max(shot.startSec, target.startSec)) : 0;
  return <span className="inline-flex flex-wrap items-center gap-1">
    <Link className="port-studio-btn" target="_blank" rel="noopener noreferrer" to={`${path}?${params}`}>Animate from voice</Link>
    {still && <span className="text-xs text-port-text-muted">With shot still</span>}
    {extra > 0.01 && <span className="text-port-warning">{formatCount(extra, { maximumFractionDigits: 2 })} s over shot</span>}
  </span>;
}
