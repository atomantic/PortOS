import { useCallback, useState } from 'react';
import { safeReadStorage, safeWriteStorage } from '../lib/safeStorage.js';

const STORAGE_KEY_PREFIX = 'portos.mediaOptionsOpen.';

export const mediaOptionsStorageKey = (surface) => `${STORAGE_KEY_PREFIX}${surface}`;

/**
 * Owns open/closed state for the Media Gen Options disclosure per surface
 * (`imageGen` or `videoGen`), defaulting collapsed on all viewports and
 * persisting only manual user toggles to localStorage.
 */
export function useMediaOptionsDisclosure(surface) {
  const storageKey = mediaOptionsStorageKey(surface);
  const [open, setOpenState] = useState(() => safeReadStorage(storageKey) === 'true');

  const toggleOpen = useCallback((nextOpen) => {
    const resolved = Boolean(nextOpen);
    setOpenState(resolved);
    safeWriteStorage(storageKey, String(resolved));
  }, [storageKey]);

  // Programmatic auto-expand (non-text video mode, edit-only image model,
  // validation gate, or handoff) opens the panel without overwriting the
  // user's saved collapse preference.
  const expandOptions = useCallback(() => {
    setOpenState(true);
  }, []);

  return {
    open,
    setOpen: setOpenState,
    toggleOpen,
    expandOptions,
  };
}

export default useMediaOptionsDisclosure;
