/**
 * `⌘K` open/close state.
 *
 * Use when: Anywhere that needs to toggle the palette.
 */

import { useState, useEffect } from 'react';

export const CMD_K_SEARCH_OPEN_EVENT = 'portos:open-command-palette';

export function openCmdKSearch() {
  document.dispatchEvent(new Event(CMD_K_SEARCH_OPEN_EVENT));
}

export function useCmdKSearch(disabled = false) {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (disabled) return undefined;
    const handler = (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'k' && !e.repeat) {
        e.preventDefault();
        setOpen(prev => !prev);
      }
    };
    const openHandler = () => setOpen(true);
    // The global shortcut must reach the palette from dialogs that stop bubbling key events.
    document.addEventListener('keydown', handler, true);
    document.addEventListener(CMD_K_SEARCH_OPEN_EVENT, openHandler);
    return () => {
      document.removeEventListener('keydown', handler, true);
      document.removeEventListener(CMD_K_SEARCH_OPEN_EVENT, openHandler);
    };
  }, [disabled]);

  return { open, setOpen };
}
