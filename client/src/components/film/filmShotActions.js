import { Merge, Trash2 } from '../icons';
import { filmShotMergeBlock } from '../../lib/filmScript.js';

/**
 * The selected shot's merge and remove actions, in the OverflowMenu item shape, so the Shots panel menu and the
 * Timeline toolbar offer the same buttons. Each title names the shot, since the Timeline's playhead can sit on another. An action whose handler is null (a script that cannot be edited) is left out.
 */
export function filmShotActions({ scenes, shot, onMerge = null, onRemove = null }) {
  if (!shot) return [];
  const merge = (side, label, hint) => {
    const blocked = filmShotMergeBlock(scenes, shot.sceneId, side);
    return { id: `merge-${side}`, label, icon: Merge, disabled: Boolean(blocked), title: `Shot ${shot.sceneId}: ${blocked || hint}`, onSelect: () => onMerge(shot.sceneId, side) };
  };
  const removeBlock = shot.estimated ? 'This shot has no [[SHOT]] note. Remove its text in Script.'
    : scenes.length < 2 ? 'The film keeps at least one shot.' : null;
  return [
    onMerge && merge('previous', 'Merge with previous', 'Remove the previous shot and start this one where it started. Its takes become alternate takes here.'),
    onMerge && merge('next', 'Merge with next', 'Remove the next shot and run this one to its end. Its takes become alternate takes here.'),
    onRemove && {
      id: 'remove', label: 'Remove shot', icon: Trash2, tone: 'danger', disabled: Boolean(removeBlock),
      title: `Shot ${shot.sceneId}: ${removeBlock || 'Delete this shot, its takes and its script text. Later shots move up. Undo brings it back.'}`, onSelect: () => onRemove(shot.sceneId),
    },
  ].filter(Boolean);
}
