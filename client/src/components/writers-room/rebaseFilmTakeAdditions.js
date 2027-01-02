import { filmScript, filmTakeAdditions, insertFilmTake } from '../../lib/filmScript';

/**
 * When the only change between the saved baseline and the fresh server body is TAKE notes a Film render filed
 * (same active version), replay them onto the unsaved buffer and move the save baseline with them, so the next
 * save is not refused as a conflict. `onDropped` receives the additions whose shot the unsaved text renamed, removed or
 * duplicated, so the caller can say where the file went. Returns true when it rebased; false leaves the editor untouched.
 */
export function rebaseFilmTakeAdditions(editor, fresh, current, onDropped) {
  if (fresh.activeDraftVersionId !== current.activeDraftVersionId) return false;
  const additions = filmTakeAdditions(editor.savedBodyRef.current, fresh.activeDraftBody ?? '');
  if (!additions?.length) return false;
  const replay = (body) => additions.reduce((text, item) => insertFilmTake(text, item.shotId, item.filename, item.label, item), body);
  const merged = replay(editor.bodyRef.current);
  const landed = filmScript(merged).scenes;
  const dropped = additions.filter((item) => !landed.some((shot) => shot.sceneId === item.shotId && shot.takes.some((take) => take.filename === item.filename)));
  if (dropped.length) onDropped?.(dropped);
  // No editor remount: the open editor keeps its caret, scroll and focus.
  editor.rebase(fresh, merged, replay);
  return true;
}
