// Cmd/Ctrl+Z undoes (and, when the caller has redo, Shift+Z redoes) the last board or timeline edit unless focus is in a text field; shared by Music Video, Film and the Video Timeline.
import { useEffect } from 'react';
import { isMac } from '../lib/platform.js';

// A slider keeps the focus after a drag, a color field after its picker closes, and a list or checkbox after a choice. None takes typing.
const isTypingTarget = (el) => !!el && (el.isContentEditable || el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && !['range', 'color', 'checkbox', 'radio'].includes(el.type)));

/**
 * Cmd/Ctrl+Z undoes the last board/timeline edit, unless focus is in a text field
 * (where it belongs to the field). Shared by the Shots board and the Editor.
 * A caller with `onRedo` and `boardUndo.redoCount` also gets Cmd/Ctrl+Shift+Z, and Ctrl+Y outside macOS.
 */
export default function useBoardUndoShortcut({ locked, boardUndo, undoing, onUndo, onRedo }) {
  const canUndo = !!(boardUndo?.count && onUndo);
  const canRedo = !!(boardUndo?.redoCount && onRedo);
  useEffect(() => {
    if (locked || (!canUndo && !canRedo)) return undefined;
    const onKey = (e) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || isTypingTarget(e.target)) return;
      const key = e.key.toLowerCase();
      // On macOS, Cmd+Y opens the browser's history, so Y is a redo key elsewhere only.
      const redoes = (key === 'z' && e.shiftKey) || (!isMac && key === 'y' && e.ctrlKey && !e.metaKey && !e.shiftKey);
      const run = redoes ? canRedo && onRedo : key === 'z' && !e.shiftKey && canUndo && onUndo;
      if (!run) return;
      e.preventDefault();
      if (!undoing) void run();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [locked, canUndo, canRedo, undoing, onUndo, onRedo]);
}
