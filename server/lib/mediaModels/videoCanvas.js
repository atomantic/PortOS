/** Resolve and validate the requested and effective canvas for local video renders. */

import { z } from '../schema/index.js';

const requestedDimension = z.number().min(64).max(2048);
const effectiveDimension = z.number().int().positive().max(2048);
export const videoCanvasSchema = z.object({
  requested: z.object({ width: requestedDimension, height: requestedDimension }),
  effective: z.object({ width: effectiveDimension, height: effectiveDimension }),
  adjustmentReason: z.literal('resolution-grid').optional(),
});

const configuredVideoDimension = (value, fallback) => {
  const configured = Number(value);
  return Number.isFinite(configured) && configured >= 64 && configured <= 2048
    ? configured
    : fallback;
};

export const resolveVideoDimensions = (model, width, height) => ({
  width: width ?? configuredVideoDimension(model?.defaultWidth, 768),
  height: height ?? configuredVideoDimension(model?.defaultHeight, 512),
});

export function snapVideoCanvas(model, { width, height }) {
  // A model-specific grid also preserves native presets such as H3's 672px height.
  const declaredStep = Number(model.resolutionStep);
  const step = Number.isInteger(declaredStep) && declaredStep > 0 && declaredStep <= 64 ? declaredStep : 64;
  return { width: Math.floor(Number(width) / step) * step, height: Math.floor(Number(height) / step) * step };
}

export const isDirectTextVideo = (params) => !(
  params.musicVideo || params.fableLoom || (params.mode != null && params.mode !== 'text') || params.chunks > 1
  || params.sourceImagePath || params.lastImagePath || params.extendFromVideoPath || params.audioFilePath
  || params.keyframes?.length || params.icReferencePaths?.length || params.referenceImagePaths?.length
  || params.referenceVideoPaths?.length || params.referenceAudioPaths?.length
);

export function planDirectTextVideoCanvas(model, params) {
  if (!isDirectTextVideo(params)) return undefined;

  const requested = resolveVideoDimensions(model, params.width, params.height);
  const effective = snapVideoCanvas(model, requested);
  return {
    requested,
    effective,
    ...(requested.width !== effective.width || requested.height !== effective.height
      ? { adjustmentReason: 'resolution-grid' } : {}),
  };
}
