// Open Video Gen with the exact dry take and the shot's saved still, leaving submission to the editor.
import { filmDefaultTake } from '../../../../../server/lib/film/filmScript.js';
import { Link } from '../../../lib/router/index.js';
import { formatDurationSec } from '../../../lib/formatters.js';

export default function AnimateVoice({ role, shot, take }) {
  if (!['voiceover', 'dialogue'].includes(role) || !take.filename) return null;
  const params = new URLSearchParams({ mode: 'a2v', audioFilename: take.filename });
  const still = filmDefaultTake(shot, { kind: 'still' });
  if (still?.filename) params.set('sourceImageFile', still.filename);
  const length = shot?.endSec - shot?.startSec;
  const extra = take.durationSec - length;
  return <span className="inline-flex flex-wrap items-center gap-1">
    <Link className="port-studio-btn" target="_blank" rel="noopener noreferrer" to={`/media/video?${params}`}>Animate from voice</Link>
    {still && <span>With shot still</span>}
    {length > 0 && extra > 0.01 && <span className="text-port-warning">{formatDurationSec(extra)} over shot</span>}
  </span>;
}
