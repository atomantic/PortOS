/**
 * Alignment checks for normal maps and cutout masks an image model drew from a
 * concept image (#25639), beside `assessDepthMap` for depth.
 *
 * Each judges facts measured on the map (see `measureSurfaceMap` in
 * `services/imageGen/depthMap.js`) and returns `{ ok, reasons }`, one plain
 * sentence per failure. Pure.
 */

import { DEPTH_MAP_CHECK, aspectMismatchReason, assessDepthMap } from './depthMap.js';

export const NORMAL_MAP_CHECK = Object.freeze({
  // Standard tangent-space encoding: most of a normal map faces the camera, so blue dominates.
  minBlueFacing: 0.6,
  minBlueGap: 40,
  // Decoded RGB vectors should be close to unit length; a recolored photo is not.
  maxUnitError: 0.25,
});

export const MASK_CHECK = Object.freeze({
  // Nearly every pixel is pure black or pure white.
  minBinaryFraction: 0.9,
  // Both the subject and the background are present.
  minCoverage: 0.02,
  maxCoverage: 0.98,
});

const unreadable = (label) => ({ ok: false, reasons: [`The ${label} could not be read as an image.`] });
const readable = (stats) => stats && stats.width > 0 && stats.height > 0;

export function assessNormalMap({ imageWidth, imageHeight, stats }, limits = NORMAL_MAP_CHECK) {
  if (!readable(stats)) return unreadable('normal map');
  const reasons = [aspectMismatchReason('normal map', { imageWidth, imageHeight, stats }, DEPTH_MAP_CHECK)].filter(Boolean);
  const [r = 0, g = 0, b = 0] = stats.channelMeans || [];
  if (!(stats.blueFacing >= limits.minBlueFacing) || b - Math.max(r, g) < limits.minBlueGap) {
    reasons.push('The normal map is not mostly blue, so it does not use the standard normal map encoding.');
  }
  if (!(stats.unitError <= limits.maxUnitError)) {
    reasons.push('Its colors do not decode to surface directions, so it is probably a recolored image rather than normals.');
  }
  return { ok: reasons.length === 0, reasons };
}

export function assessMask({ imageWidth, imageHeight, stats }, limits = MASK_CHECK) {
  if (!readable(stats)) return unreadable('mask');
  const reasons = [aspectMismatchReason('mask', { imageWidth, imageHeight, stats }, DEPTH_MAP_CHECK)].filter(Boolean);
  if (!(stats.binaryFraction >= limits.minBinaryFraction)) reasons.push('The mask is not pure black and white.');
  if (!(stats.foregroundFraction >= limits.minCoverage && stats.foregroundFraction <= limits.maxCoverage)) {
    reasons.push('The mask is almost all one color, so it does not separate the subject from the background.');
  }
  return { ok: reasons.length === 0, reasons };
}

const ASSESSORS = Object.freeze({ depth: assessDepthMap, normals: assessNormalMap, mask: assessMask });

/** Judge a measured map of `type` (`depth` | `normals` | `mask`) against its image. */
export function assessSurfaceMap(type, input) {
  const assess = ASSESSORS[type];
  if (!assess) return { ok: false, reasons: [`Unknown map type ${type}.`] };
  return assess(input);
}
