// The one cleaner for a Film shot's finishing entry, shared by the Writers Room save and the client editor so the field list lives once.

import { normalizeShotText } from './shotText.js';
import { filmLookFromInput } from './filmLook.js';
import { normalizeCrop } from './filmFrame.js';
import { MAX_VOLUME } from '../video/videoTimelineConstraints.js';
import { SCREEN_TRAVEL_DIRECTIONS } from '../video/screenTravel.js';
import { cleanShotCamera } from './camera/filmCameraSetups.js';
import { cleanShotReferences, FILM_PICTURE_FILE } from './shotFrames.js';
import { CLIP_SPEED_FPS_RANGE } from '../musicVideo/musicVideoLayers.js';

/** Keep only the finishing fields a shot may carry; null when none remain. */
export function cleanShotFinishing(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const cleaned = {};
  // Explicit Clean (`filmLookPreset('none')`) is kept so a shot can opt out of the film's look.
  if (entry.filmLook != null) {
    const normalized = filmLookFromInput(entry.filmLook);
    if (normalized) cleaned.filmLook = normalized;
  }
  const textEffect = normalizeShotText(entry.textEffect);
  if (textEffect) cleaned.textEffect = textEffect;
  if (entry.transitionIn) cleaned.transitionIn = entry.transitionIn;
  if (entry.transitionOut) cleaned.transitionOut = entry.transitionOut;
  if (entry.transitionIn && entry.transitionInPlacement) cleaned.transitionInPlacement = entry.transitionInPlacement;
  if (entry.transitionOut && entry.transitionOutPlacement) cleaned.transitionOutPlacement = entry.transitionOutPlacement;
  if (entry.wipeIn) cleaned.wipeIn = entry.wipeIn;
  if (entry.wipeOut) cleaned.wipeOut = entry.wipeOut;
  if (entry.cutEffect) cleaned.cutEffect = entry.cutEffect;
  if (SCREEN_TRAVEL_DIRECTIONS.includes(entry.screenTravel)) cleaned.screenTravel = entry.screenTravel;
  if (typeof entry.prompt === 'string' && entry.prompt.trim()) cleaned.prompt = entry.prompt;
  // The motion text is kept while Motion from still is off, so turning it back on restores it (#25114).
  if (entry.motionMode === true) cleaned.motionMode = true;
  if (typeof entry.motionPrompt === 'string' && entry.motionPrompt.trim()) cleaned.motionPrompt = entry.motionPrompt;
  // An empty frame list is a choice (send no sheets); absent is Automatic. A clip carries only what was picked.
  const frameReferences = cleanShotReferences(entry.frameReferences);
  if (frameReferences) cleaned.frameReferences = frameReferences;
  const clipReferences = cleanShotReferences(entry.clipReferences);
  if (clipReferences?.length) cleaned.clipReferences = clipReferences;
  if (typeof entry.endFrame === 'string' && FILM_PICTURE_FILE.test(entry.endFrame)) cleaned.endFrame = entry.endFrame;
  if (typeof entry.endFramePrompt === 'string' && entry.endFramePrompt.trim()) cleaned.endFramePrompt = entry.endFramePrompt;
  if (entry.startFrameLayout === true) cleaned.startFrameLayout = true;
  // Absent means 0 (or off) for these, so a zero or false is dropped rather than stored.
  if (Number.isFinite(entry.clipVolume) && entry.clipVolume > 0) cleaned.clipVolume = Math.min(MAX_VOLUME, entry.clipVolume);
  if (Number.isFinite(entry.clipStartSec) && entry.clipStartSec > 0) cleaned.clipStartSec = entry.clipStartSec;
  if (Number.isInteger(entry.speedFps) && entry.speedFps !== 0) {
    cleaned.speedFps = Math.min(CLIP_SPEED_FPS_RANGE.max, Math.max(CLIP_SPEED_FPS_RANGE.min, entry.speedFps));
  }
  if (entry.reverse === true) cleaned.reverse = true;
  if (entry.holdLastFrame === true) cleaned.holdLastFrame = true;
  if (entry.mirror === true) cleaned.mirror = true;
  const framing = entry.framing;
  if (framing?.fit === 'fit') cleaned.framing = { fit: 'fit' };
  const crop = framing?.fit === 'crop' ? normalizeCrop(framing) : null;
  if (crop) cleaned.framing = { fit: 'crop', ...crop };
  if (Array.isArray(entry.glitches) && entry.glitches.length > 0) cleaned.glitches = entry.glitches;
  const camera = cleanShotCamera(entry.camera);
  if (camera) cleaned.camera = camera;
  if (typeof entry.keptStart === 'string' && entry.keptStart) cleaned.keptStart = entry.keptStart;
  return Object.keys(cleaned).length > 0 ? cleaned : null;
}

/** The ids in a per-shot finishing map that no shot in `liveIds` uses (settings left behind by a removed shot). */
export function staleShotFinishingIds(shots, liveIds) {
  const live = new Set(liveIds);
  return Object.keys(shots ?? {}).filter((id) => !live.has(id));
}

/** `shots` without the entries of shots not in `liveIds`; the same object when nothing is stale. */
export function pruneShotFinishing(shots, liveIds) {
  const stale = staleShotFinishingIds(shots, liveIds);
  if (stale.length === 0) return shots;
  const gone = new Set(stale);
  return Object.fromEntries(Object.entries(shots).filter(([id]) => !gone.has(id)));
}

/**
 * `shots` with one shot's partial settings merged in. Each field replaces the saved one and an empty value clears it.
 * `textFields` changes only those fields of the shot's text, so a title design that lands while words are typed is kept.
 */
export function applyShotPatch(shots, sceneId, { textFields, ...patch }) {
  const entry = { ...shots[sceneId], ...patch };
  if (textFields) entry.textEffect = { ...entry.textEffect, ...textFields };
  const cleaned = cleanShotFinishing(entry);
  const next = { ...shots };
  if (cleaned) next[sceneId] = cleaned;
  else delete next[sceneId];
  return next;
}
