// Which still a Film shot's clips start from and end on, and the buttons that give the still on screen either role.

import { shotEndFrame } from '../../../../server/lib/film/shotFrames.js';
import { filmDefaultTake } from '../../lib/filmScript.js';

/** The filenames of the shot's start still and end frame, null where it has none. `saved` is the shot's finishing. */
export const filmFrameRoles = (shot, saved) => ({
  start: filmDefaultTake(shot, { kind: 'still' })?.filename ?? null,
  end: shotEndFrame(shot, saved)?.filename ?? null,
});

/** What a take is for, as `ShotTakeBin` takes it. */
export const takeRoles = (take, roles) => (take.filename && !take.file && !take.video ? ['start', 'end'].filter((role) => roles[role] === take.filename) : []);

/**
 * `onStart(take)` makes the still the start frame in the script, and `onEnd(filename | null)` saves the end frame.
 * A cut that plays a still starts from that still, so there approving a still chooses the start frame.
 */
export default function FilmFrameRole({ shot, take, roles, onStart, onEnd, disabled = false, className = 'port-studio-btn' }) {
  if (!take?.filename || take.file || take.video || take.review === 'rejected') return null;
  const isEnd = roles.end === take.filename;
  return (
    <>
      {onStart && filmDefaultTake(shot)?.video && roles.start !== take.filename && (
        <button type="button" className={className} disabled={disabled} onClick={() => onStart(take)}>Use as start frame</button>
      )}
      {onEnd && (
        <button type="button" className={className} disabled={disabled} onClick={() => onEnd(isEnd ? null : take.filename)}>{isEnd ? 'Clear end frame' : 'Use as end frame'}</button>
      )}
    </>
  );
}
