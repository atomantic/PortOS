import { filmTakeAdditions, insertFilmTake } from '../../lib/filmScript';

/**
 * When the only change between the saved baseline and the fresh server body is TAKE notes a Film render filed
 * (same active version), replay them onto the unsaved buffer and move the save baseline with them, so the next
 * save is not refused as a conflict. Returns true when it rebased; false leaves the editor untouched.
 */
export function rebaseFilmTakeAdditions(editor, fresh, current) {
  if (fresh.activeDraftVersionId !== current.activeDraftVersionId) return false;
  const additions = filmTakeAdditions(editor.savedBodyRef.current, fresh.activeDraftBody ?? '');
  if (!additions?.length) return false;
  const merged = additions.reduce((text, item) => insertFilmTake(text, item.shotId, item.filename, item.label), editor.bodyRef.current);
  // No editor remount: the open editor keeps its caret, scroll and focus.
  editor.rebase(fresh, merged);
  return true;
}
