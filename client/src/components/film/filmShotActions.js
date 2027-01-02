import { ArrowLeftToLine, ArrowRightToLine, Trash2, Type } from '../icons';
import { filmShotMergeBlock } from '../../lib/filmScript.js';

/**
 * The selected shot's text, merge and remove actions, in the OverflowMenu item shape, so the Shots panel menu and the
 * Timeline toolbar offer the same buttons. Each title names the shot, since the Timeline's playhead can sit on another. An action whose handler is null (a script that cannot be edited) is left out.
 */
export function filmShotActions({ scenes, shot, onMerge = null, onRemove = null, textEffect = null, onText = null }) {
  if (!shot) return [];
  const merge = (side, label, hint) => {
    const blocked = filmShotMergeBlock(scenes, shot.sceneId, side);
    return { id: `merge-${side}`, label, icon: side === 'previous' ? ArrowLeftToLine : ArrowRightToLine, tone: 'danger', disabled: Boolean(blocked), title: `Shot ${shot.sceneId}: ${blocked || hint}`, onSelect: () => onMerge(shot.sceneId, side) };
  };
  const removeBlock = shot.estimated ? 'Name this shot first, or edit its text in Script.'
    : scenes.length < 2 ? 'The film keeps at least one shot.' : null;
  return [
    onText && { id: 'text', label: textEffect ? 'Edit text' : 'Add text', icon: Type, title: `Shot ${shot.sceneId}: Put a title or caption over the picture.`, onSelect: onText },
    onMerge && merge('previous', 'Merge with previous', 'Remove the previous shot and start this one where it started. Its takes become alternate takes here. The way in comes from the earlier shot and the way out from the later one. Undo restores both shots.'),
    onMerge && merge('next', 'Merge with next', 'Remove the next shot and run this one to its end. Its takes become alternate takes here. The way in comes from the earlier shot and the way out from the later one. Undo restores both shots.'),
    onRemove && {
      id: 'remove', label: 'Remove shot', icon: Trash2, tone: 'danger', disabled: Boolean(removeBlock),
      title: `Shot ${shot.sceneId}: ${removeBlock || 'Delete this shot, its takes and its script text. Later shots move up. Undo brings it back.'}`, onSelect: () => onRemove(shot.sceneId),
    },
  ].filter(Boolean);
}
