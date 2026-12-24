/** "Remove and close the gap" for the timeline's In/Out range: says what goes and what moves, then cuts it out of the song and the edit. */
import { useRef, useState } from 'react';
import { removeMusicVideoSongRange } from '../../../services/apiMusicVideo.js';
import { plural } from '../../../lib/formatters.js';
import ConfirmButtonPair from '../../ui/ConfirmButtonPair.jsx';

const listed = (parts) => parts.filter(Boolean).join(', ');
const counted = (count, word) => count > 0 && plural(count, word);

/** One line for a preview: "Removes 2 shots, 1 lyric line, 4.0 s. 21 shots and 6 sound layers move." */
function removalSummary({ shots, lines, layers, newTakes, removedSec }) {
  const shotsThat = (change) => shots.filter((shot) => shot.change === change).length;
  const trims = listed([counted(shotsThat('trimmed'), 'shot'), counted(lines.trimmed, 'lyric line')]);
  const moving = [counted(shotsThat('moved'), 'shot'), counted(layers.moved, 'sound layer')].filter(Boolean);
  return [
    `Removes ${listed([counted(shotsThat('removed'), 'shot'), counted(lines.removed, 'lyric line'), counted(layers.removed, 'sound layer'), `${removedSec.toFixed(1)} s`])}.`,
    trims && `Trims ${trims}.`,
    layers.split > 0 && `Splits ${plural(layers.split, 'sound layer')}.`,
    moving.length > 0 && `${moving.join(' and ')} move${shotsThat('moved') + layers.moved === 1 ? 's' : ''}.`,
    newTakes.length > 0 && `${plural(newTakes.length, 'lip-sync shot')} will need a new take.`,
  ].filter(Boolean).join(' ');
}

/** Key it by the range, so a preview never outlives the range it describes. */
export default function TimelineRemoveRange({ projectId, range, valid, disabled, onRemoved, className }) {
  const [preview, setPreview] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const buttonRef = useRef(null);
  const send = (data) => {
    setBusy(true);
    setError('');
    return removeMusicVideoSongRange(projectId, { startSec: range.start, endSec: range.end, ...data }, { silent: true })
      .catch((err) => { setPreview(null); setError(err?.message || 'Could not remove the range'); return null; })
      .finally(() => setBusy(false));
  };
  const check = () => send({ preview: true }).then((result) => {
    if (result && !result.canApply) setError(result.blockers.join(' '));
    else setPreview(result);
  });
  const apply = () => send({ basis: preview.basis }).then((result) => { if (result) onRemoved(result, preview); });
  return preview ? (
    <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs">
      <span role="status">{removalSummary(preview)}</span>
      <ConfirmButtonPair ariaLabel="Remove this range from the song?" confirmText="Remove" busyText="Removing…" busy={busy} confirmDisabled={disabled}
        onConfirm={apply} onCancel={() => setPreview(null)} returnFocusRef={buttonRef} responsiveTouchTargets autoFocus />
    </div>
  ) : (
    <>
      <button ref={buttonRef} type="button" className={className} disabled={disabled || busy || !valid} onClick={check}>
        {busy ? 'Checking…' : 'Remove and close the gap'}
      </button>
      {error && <span role="alert" className="text-xs text-port-error">{error}</span>}
    </>
  );
}
