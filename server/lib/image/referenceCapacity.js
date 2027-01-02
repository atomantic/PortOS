/**
 * How many reference images one still takes on its resolved renderer; 0 for a renderer that takes none.
 *
 * A caller that redraws an existing picture refuses at 0, because the model would never see it. Any
 * other caller sends the leading references that fit and names the ones it leaves out.
 */

import { IMAGE_GEN_MODE } from '../generationModes.js';
import { localImageInputLimits } from '../localImageInputRules.js';
import { IMAGE_REFERENCE_REQUEST_LIMIT } from '../referenceLimits.js';
import { isEditCapableMode, maxInputImages } from './imageGenCapabilities.js';

/** `local` is the catalog model of a local render; `cloud` the provider config of a hosted one (its `modelId` decides a per-model cap). */
export function referenceCapacity({ mode, local = null, cloud = null }) {
  if (!isEditCapableMode(mode)) return 0;
  if (mode === IMAGE_GEN_MODE.LOCAL) return localImageInputLimits(local).maxReferences;
  return Math.min(maxInputImages(mode, cloud?.modelId) ?? IMAGE_REFERENCE_REQUEST_LIMIT, IMAGE_REFERENCE_REQUEST_LIMIT);
}
