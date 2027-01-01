// Open Video Gen with the exact dry take and the shot's saved still, leaving submission to the editor.
import { filmDefaultTake } from '../../../../../server/lib/film/filmScript.js';
import { Link } from '../../../lib/router/index.js';
import { formatCount } from '../../../lib/formatters.js';

export default function AnimateVoice({ target, shot, take }) {
  if (!['voiceover', 'dialogue'].includes(target.role) || !take.filename) return null;
  const params = new URLSearchParams({ mode: 'a2v', audioFilename: take.filename });
  const still = filmDefaultTake(shot, { kind: 'still' });
  if (still?.filename) params.set('sourceImageFile', still.filename);
  const length = shot?.endSec - (target.startSec ?? shot?.startSec);
  if (shot?.sceneId) params.set('filmShot', shot.sceneId);
  if (length > 0) params.set('shotSec', String(length));
  const extra = take.durationSec - length;
  return <span className="inline-flex flex-wrap items-center gap-1">
    <Link className="port-studio-btn" target="_blank" rel="noopener noreferrer" to={`/media/video?${params}`}>Animate from voice</Link>
    {still && <span>With shot still</span>}
    {length > 0 && extra > 0.01 && <span className="text-port-warning">{formatCount(extra, { maximumFractionDigits: 2 })} s over shot</span>}
  </span>;
}
