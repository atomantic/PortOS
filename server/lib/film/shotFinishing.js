// The one cleaner for a Film shot's finishing entry, shared by the Writers Room save and the client editor so the field list lives once.

import { normalizeFilmLook } from './filmLook.js';

/** Keep only the finishing fields a shot may carry; null when none remain. */
export function cleanShotFinishing(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const cleaned = {};
  // Explicit Clean (`filmLookPreset('none')`) is kept so a shot can opt out of the film's look.
  if (entry.filmLook != null) {
    const normalized = normalizeFilmLook(entry.filmLook);
    if (normalized) cleaned.filmLook = normalized;
  }
  if (entry.transitionIn) cleaned.transitionIn = entry.transitionIn;
  if (entry.transitionOut) cleaned.transitionOut = entry.transitionOut;
  if (entry.wipeIn) cleaned.wipeIn = entry.wipeIn;
  if (entry.wipeOut) cleaned.wipeOut = entry.wipeOut;
  if (entry.cutEffect) cleaned.cutEffect = entry.cutEffect;
  if (typeof entry.prompt === 'string' && entry.prompt.trim()) cleaned.prompt = entry.prompt;
  if (typeof entry.prompt === 'string' && entry.prompt.trim()) cleaned.prompt = entry.prompt;
  if (Array.isArray(entry.glitches) && entry.glitches.length > 0) cleaned.glitches = entry.glitches;
  return Object.keys(cleaned).length > 0 ? cleaned : null;
}
