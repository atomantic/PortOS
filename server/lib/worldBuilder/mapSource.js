/**
 * What makes a world's new views and maps: the source a new world starts with, and whether a stored one can run now.
 *
 * Both answer from the saved image settings alone: no probe and no provider call.
 */
import { LOCAL_SURFACE_MAP_MODE } from '../catalog/catalogSurfaceMaps.js';
import { GENERATION_MODE_LABELS, IMAGE_GEN_MODE } from '../generationModes.js';
import { isEditCapableMode, isLocalImageConfigured } from '../image/imageGenCapabilities.js';
import { isModeUsable, resolveRenderTargetPins } from '../renderModeLadder.js';
import { RENDER_TARGET } from '../renderTargets.js';

/** Why this source cannot run now, in one sentence, or null. */
function blockedReason(id, settings) {
  if (id === LOCAL_SURFACE_MAP_MODE) return null;
  if (!isEditCapableMode(id)) return 'The external image service takes no input picture, so it cannot make views or maps.';
  if (id === IMAGE_GEN_MODE.LOCAL) {
    return isLocalImageConfigured(settings?.imageGen?.local, settings?.imageGen?.mode) ? null : 'No image model is set up on this machine.';
  }
  return isModeUsable(settings, id) ? null : `${GENERATION_MODE_LABELS[id]} is switched off for making images.`;
}

/** `{ id, ready, reason }` for a world's stored source. */
export function describeMapSource(id, settings) {
  const reason = blockedReason(id, settings);
  return { id, ready: reason === null, reason };
}

// Local depth cannot draw a view or a normal map. Respect the catalog's saved image choice.
export function worldImageSource(source, settings) {
  if (source !== LOCAL_SURFACE_MAP_MODE) return describeMapSource(source, settings);
  const { mode } = resolveRenderTargetPins(settings, RENDER_TARGET.UNIVERSE_CHARACTER_SHEET, { needsInputImages: true });
  return mode ? describeMapSource(mode, settings)
    : { id: null, ready: false, reason: 'Choose an image service for views and normal maps.' };
}

/** The backend the catalog's own views and maps run on here, or the depth model on this machine when that one cannot run. */
export function defaultMapSource(settings) {
  const { mode } = resolveRenderTargetPins(settings, RENDER_TARGET.UNIVERSE_CHARACTER_SHEET, { needsInputImages: true, usableInstallFallback: true });
  return mode && blockedReason(mode, settings) === null ? mode : LOCAL_SURFACE_MAP_MODE;
}
