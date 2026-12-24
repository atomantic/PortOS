/**
 * What sending a failed render again costs at list price: `requestPriceUsd(params)` for a hosted clip request and `retryCostUsd(job)` for a failed media job.
 */
import { VIDEO_GEN_MODE } from '../generationModes.js';
import { METERED_RENDER_LANES } from '../musicVideo/musicVideoSpend.js';
import {
  FAL_DEFAULT_IMAGE_VIDEO_MODEL, FAL_DEFAULT_TEXT_VIDEO_MODEL, FAL_MUSIC_VIDEO_DEFAULT_MODEL, estimateFalVideoCostUsd, getFalVideoModel,
} from '../falVideoModels.js';
import { RUNWAY_DEFAULT_IMAGE_VIDEO_MODEL, estimateRunwayVideoCostUsd } from '../runwayVideoModels.js';

function falRequestPriceUsd({ modelId: requestedModel, duration, resolution, width, height, generateAudio, sourceImagePath, audioFilePath, shotInstruction, referenceImagePaths = [] }) {
  const modelId = requestedModel || (sourceImagePath ? FAL_DEFAULT_IMAGE_VIDEO_MODEL : FAL_DEFAULT_TEXT_VIDEO_MODEL);
  // fal bills these reference images at a rate that depends on their shape, so the clip rate alone is too low.
  if (modelId === FAL_MUSIC_VIDEO_DEFAULT_MODEL && referenceImagePaths.length) return null;
  const audioSec = audioFilePath ? shotInstruction?.audioWindow?.durationSec : undefined;
  const followsAudio = getFalVideoModel(modelId)?.duration.kind === 'audio';
  return estimateFalVideoCostUsd({ modelId, seconds: followsAudio ? audioSec : duration ?? audioSec, resolution, width, height, generateAudio });
}

/** The list price of sending `params` again, or null when it is not known. */
export function requestPriceUsd(params) {
  // An edit or extension also bills the source clip, whose length the request does not carry.
  if (params.refinement || params.extension) return null;
  if (params.mode === VIDEO_GEN_MODE.FAL) return falRequestPriceUsd(params);
  if (params.mode === VIDEO_GEN_MODE.RUNWAY) {
    return estimateRunwayVideoCostUsd({
      modelId: params.modelId || RUNWAY_DEFAULT_IMAGE_VIDEO_MODEL, seconds: params.duration, resolution: params.resolution,
      inputImages: [params.sourceImagePath, params.lastImagePath, ...(params.referenceImagePaths || [])].filter(Boolean).length,
    });
  }
  return null;
}

/** What a new render of a failed `job` costs: 0 on a backend that does not bill per render, null when the price is not known. */
export function retryCostUsd(job) {
  if (!METERED_RENDER_LANES.includes(job.params?.mode)) return 0;
  return job.kind === 'video' ? requestPriceUsd(job.params) : null;
}
