/**
 * Esc closes, even from inputs/textareas.
 *
 * Use when: Help/cheatsheet modals.
 */

import { useState, useEffect, useRef } from 'react';
import { shouldIgnoreGlobalKey } from '../lib/a11yKeyboard.js';

export const KEYBOARD_HELP_OPEN_EVENT = 'portos:open-keyboard-help';

export function openKeyboardHelp() {
  document.dispatchEvent(new Event(KEYBOARD_HELP_OPEN_EVENT));
}

export function useKeyboardHelp(disabled = false) {
  const [open, setOpen] = useState(false);
  const openRef = useRef(open);
  openRef.current = open;

  useEffect(() => {
    if (disabled) return undefined;
    const handler = (e) => {
      // Escape always closes, even from inputs/textareas
      if (e.key === 'Escape') {
        setOpen(false);
        return;
      }

      // ? toggle — shouldIgnoreGlobalKey treats AltGraph-composed printable characters
      // (ctrlKey+altKey with AltGraph active) as printable rather than command chords,
      // while still suppressing them when single-character shortcuts are disabled.
      if (e.key === '?') {
        if (shouldIgnoreGlobalKey(e, { enabledInDialog: openRef.current })) return;
        e.preventDefault();
        setOpen(prev => !prev);
      }
    };
    const openHandler = () => setOpen(true);
    document.addEventListener('keydown', handler);
    document.addEventListener(KEYBOARD_HELP_OPEN_EVENT, openHandler);
    return () => {
      document.removeEventListener('keydown', handler);
      document.removeEventListener(KEYBOARD_HELP_OPEN_EVENT, openHandler);
    };
  }, [disabled]);

  return { open, setOpen };
}
