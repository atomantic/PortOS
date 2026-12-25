// Saved studio lighting setups, kept in this browser through the guarded
// storage helpers. A saved setup is either global (offered for every model) or
// tied to one model (`modelSrc`, the viewer's asset URL without its query).
import { safeReadJsonStorage, safeWriteJsonStorage } from './safeStorage.js';
import { normalizeSetup } from './studioLighting.js';

export const STUDIO_SETUPS_STORAGE_KEY = 'portos.studioLighting.savedSetups.v1';
export const MAX_SAVED_SETUPS = 100;

/** The model key a per-model setup is stored under: the asset path, without cache-busting queries. */
export const modelKeyForSrc = (src) => String(src || '').split('?')[0].split('#')[0];

const normalizeSaved = (entry) => {
  if (!entry || typeof entry !== 'object' || typeof entry.name !== 'string' || !entry.setup) return null;
  const name = entry.name.trim().slice(0, 60);
  if (!name) return null;
  const modelSrc = typeof entry.modelSrc === 'string' && entry.modelSrc ? entry.modelSrc : null;
  return {
    id: typeof entry.id === 'string' && entry.id ? entry.id : `saved-${name}`,
    name,
    modelSrc,
    savedAt: typeof entry.savedAt === 'string' ? entry.savedAt : null,
    setup: normalizeSetup(entry.setup),
  };
};

/** Every saved setup, newest first, dropping corrupt entries. */
export function readSavedSetups() {
  const raw = safeReadJsonStorage(STUDIO_SETUPS_STORAGE_KEY, []);
  if (!Array.isArray(raw)) return [];
  return raw.map(normalizeSaved).filter(Boolean);
}

function writeSavedSetups(list) {
  safeWriteJsonStorage(STUDIO_SETUPS_STORAGE_KEY, list.slice(0, MAX_SAVED_SETUPS));
  return readSavedSetups();
}

/**
 * Saves `setup` under `name`. A setup with the same name and scope replaces the
 * earlier one. `modelSrc` null saves it globally. Returns the new list.
 */
export function saveStudioSetup({ name, setup, modelSrc = null }, now = new Date()) {
  const entry = normalizeSaved({
    id: `saved-${now.getTime().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    name,
    modelSrc,
    savedAt: now.toISOString(),
    setup,
  });
  if (!entry) return readSavedSetups();
  const rest = readSavedSetups().filter((saved) => !(saved.modelSrc === entry.modelSrc && saved.name.toLowerCase() === entry.name.toLowerCase()));
  return writeSavedSetups([entry, ...rest]);
}

export function deleteSavedSetup(id) {
  return writeSavedSetups(readSavedSetups().filter((saved) => saved.id !== id));
}

/** Saved setups offered for `modelSrc`: this model's own, then the global ones. */
export function savedSetupsForModel(list, modelSrc) {
  const key = modelKeyForSrc(modelSrc);
  return {
    model: list.filter((saved) => saved.modelSrc && saved.modelSrc === key),
    global: list.filter((saved) => !saved.modelSrc),
  };
}
