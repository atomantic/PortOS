// Cmd/Ctrl+Z undoes the last board or timeline edit unless focus is in a text field; shared by Music Video, Film and the Video Timeline.
import { useEffect } from 'react';

// A slider keeps the focus after a drag, and a color field after its picker closes. Neither takes typing.
export const isTypingTarget = (el) => !!el && (el.isContentEditable || (['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName) && !['range', 'color'].includes(el.type)));

/**
 * Cmd/Ctrl+Z undoes the last board/timeline edit, unless focus is in a text field
 * (where it belongs to the field). Shared by the Shots board and the Editor.
 */
export default function useBoardUndoShortcut({ locked, boardUndo, undoing, onUndo }) {
  const count = boardUndo?.count;
  useEffect(() => {
    if (locked || !count || !onUndo) return undefined;
    const onKey = (e) => {
      if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== 'z' || isTypingTarget(e.target)) return;
      e.preventDefault();
      if (!undoing) void onUndo();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [locked, count, undoing, onUndo]);
}
