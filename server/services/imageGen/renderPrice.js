/**
 * What one Image Gen render will cost, from the same request preparation and request builders the
 * render itself runs. Nothing is staged, queued or sent.
 */
import { buildFalImageRequest, falImageFamily } from '../../lib/falImageModels.js';
import { IMAGE_GEN_MODE, METERED_IMAGE_GEN_MODES, mediaBackendDefinition } from '../../lib/generationModes.js';
import { buildGoogleImageRequest, googleImageFamily } from '../../lib/googleImageModels.js';
import { higgsfieldImageFamily } from '../../lib/higgsfieldImageModels.js';
import { buildRunwayImageRequest, getRunwayImageModel } from '../../lib/runwayImageModels.js';
import { resolveCloudProviderConfig } from './cloudProviderConfig.js';
import { inputImageMegapixels } from './fal.js';
import { resolveInputImages } from './inputImages.js';
import { prepareGenerateParams } from './prepareParams.js';

// The text has no part in a price, and the builders refuse an empty one.
const PROMPT = 'price';

const PRICED = {
  [IMAGE_GEN_MODE.FAL]: {
    family: falImageFamily,
    // fal bills FLUX.2 by the size of its input images too.
    request: async (family, { width, height, paths }) => buildFalImageRequest({
      modelId: family.textEndpoint, prompt: PROMPT, width, height, imageUrls: paths,
      inputMegapixels: family.pricing.unit === 'megapixel' ? await inputImageMegapixels(paths) : 0,
    }),
  },
  [IMAGE_GEN_MODE.RUNWAY]: {
    family: getRunwayImageModel,
    request: (family, { width, height, paths, resolution }) => buildRunwayImageRequest({
      modelId: family.id, prompt: PROMPT, width, height, resolution,
      referenceImages: paths.map((uri, index) => ({ uri, tag: `ref_${index + 1}` })),
    }),
  },
  [IMAGE_GEN_MODE.GOOGLE]: {
    family: googleImageFamily,
    request: (family, { width, height, paths }) => buildGoogleImageRequest({
      modelId: family.id, prompt: PROMPT, width, height, images: paths.map(() => ({ mimeType: 'image/png', data: '' })),
    }),
  },
  // Higgsfield publishes no price per picture.
  [IMAGE_GEN_MODE.HIGGSFIELD]: { family: higgsfieldImageFamily, request: () => null },
};

/**
 * `{ service, costUsd }` for a validated generate body: the paid service and model it renders on
 * (null when the render costs no money) and its price in USD, null when nobody publishes one.
 */
export async function priceImageRender(body) {
  const { data: params, mode, settings } = await prepareGenerateParams({ data: body, files: {}, referenceImageFields: [], preview: true });
  if (params.mediaProviderPeerId || !METERED_IMAGE_GEN_MODES.includes(mode)) return { service: null, costUsd: 0 };
  const cloud = resolveCloudProviderConfig(settings, mode, { model: params.cloudModel });
  if (!cloud.enabled) throw cloud.disabledError;
  const { model, resolution } = cloud.providerParams;
  const { paths } = resolveInputImages({ mode, modelId: model, initImagePath: params.initImagePath, referenceImagePaths: params.referenceImagePaths });
  const family = PRICED[mode].family(model);
  const request = family && await PRICED[mode].request(family, { width: params.width, height: params.height, paths, resolution });
  return {
    service: `${mediaBackendDefinition(mode).label} / ${family?.label || model}`,
    costUsd: request?.estimatedCostUsd ?? null,
  };
}
