/** Which output shapes a video backend renders, and what to tell the user about one it does not. Loads in the browser too. */

import { ASPECT_RATIOS } from '../creative/creativeDirectorPresets.js';
import { FAL_DEFAULT_TEXT_VIDEO_MODEL, getFalVideoModel } from '../falVideoModels.js';
import { GEMINI_WEB_ASPECTS } from '../geminiWebVideo.js';
import { GENERATION_MODE_LABELS, VIDEO_GEN_MODE } from '../generationModes.js';
import { GOOGLE_DEFAULT_VIDEO_MODEL, getGoogleVideoModel } from '../googleVideoModels.js';
import { RUNWAY_DEFAULT_IMAGE_VIDEO_MODEL, getRunwayVideoModel } from '../runwayVideoModels.js';

// Backends that quietly answer every other shape with the nearest one, whatever the clip starts from.
const BACKEND_FORMATS = Object.freeze({
  [VIDEO_GEN_MODE.GEMINI]: GEMINI_WEB_ASPECTS,
  [VIDEO_GEN_MODE.GOOGLE]: getGoogleVideoModel(GOOGLE_DEFAULT_VIDEO_MODEL).aspectRatios,
});

// Backends that do so for a clip made from text alone, by its model. A start frame gives its clip its own shape.
const TEXT_FORMATS = Object.freeze({
  [VIDEO_GEN_MODE.RUNWAY]: (modelId) => getRunwayVideoModel(modelId || RUNWAY_DEFAULT_IMAGE_VIDEO_MODEL)?.textToVideo?.ratios,
  [VIDEO_GEN_MODE.FAL]: (modelId) => {
    const model = getFalVideoModel(modelId || FAL_DEFAULT_TEXT_VIDEO_MODEL);
    // A text model that takes no shape makes widescreen clips.
    return model?.kind === 't2v' ? model.aspectRatio?.options ?? ['16:9'] : null;
  },
});

const ratioOf = (format) => { const [width, height] = format.split(':').map(Number); return width / height; };
const offers = (formats, format) => formats.some((offered) => ratioOf(offered) === ratioOf(format));

/** The shapes PortOS offers that a backend renders for any clip, or null when it renders all of them. */
export const limitedVideoFormats = (mode) => BACKEND_FORMATS[mode] ?? null;

/**
 * Why a backend cannot render an output format such as '1:1', or null when it can. `textOnly` is for a clip that
 * has no start frame, on `modelId` or the backend's default model.
 */
export function videoFormatIssue(mode, aspectRatio, { textOnly = false, modelId = null } = {}) {
  const limited = limitedVideoFormats(mode);
  const formats = limited ?? (textOnly ? TEXT_FORMATS[mode]?.(modelId) : null);
  if (!formats?.length || offers(formats, aspectRatio)) return null;
  const offered = ASPECT_RATIOS.filter((format) => offers(formats, format)).join(' or ');
  return `${GENERATION_MODE_LABELS[mode]} ${limited ? `renders ${offered} video only` : `makes only ${offered} clips from text`}, not ${aspectRatio}. Change the aspect ratio or choose another video backend.`;
}

/** The same for a Creative Director production, which starts from text unless it has a start frame. */
export const productionFormatIssue = (project, { mode, modelId }) => videoFormatIssue(mode, project.aspectRatio, {
  modelId, textOnly: !project.startingImageFile && !project.treatment?.scenes?.some(({ sourceImageFile }) => sourceImageFile),
});
