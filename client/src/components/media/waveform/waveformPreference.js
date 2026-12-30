/** Whether timeline lanes draw waveforms: a view preference of this browser, never part of a saved cut. */

import { useSyncExternalStore } from 'react';
import { safeReadBoolStorage, safeWriteBoolStorage } from '../../../lib/safeStorage.js';

const WAVEFORMS_STORAGE_KEY = 'portos-timeline-waveforms';
const listeners = new Set();

const subscribe = (listener) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
const read = () => safeReadBoolStorage(WAVEFORMS_STORAGE_KEY, true);

export function setWaveformsShown(shown) {
  safeWriteBoolStorage(WAVEFORMS_STORAGE_KEY, shown);
  for (const listener of listeners) listener();
}

export const useWaveformsShown = () => useSyncExternalStore(subscribe, read);
