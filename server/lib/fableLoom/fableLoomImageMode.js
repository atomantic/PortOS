/**
 * The image provider that renders a FableLoom scene, for the plan, a batch, the scene button and the page.
 *
 * Browser-safe, so the page names the provider that will really be used before the click.
 */

import { IMAGE_GEN_MODE } from '../generationModes.js';
import { resolveQueueImageMode } from '../renderModeLadder.js';

/**
 * A provider picked by name stays, also when it cannot run: the render then says why. A named local model means
 * the local provider. Auto takes the install's provider, or another one when that is switched off or, like
 * External, takes no pictures of the cast.
 */
export const fableLoomImageMode = (settings, { imageMode = null, imageModel = null } = {}) => imageMode
  || (imageModel ? IMAGE_GEN_MODE.LOCAL : resolveQueueImageMode(null, settings, { needsInputImages: true }));
