/** Preview URLs for original and deterministically treated shot images. */

import { imageCoverSrc } from '../../../lib/imageThumbnailSrc.js';
import { shotImageTreatment } from '../../../../../server/lib/musicVideo/musicVideoImageTreatments.js';

export const originalShotImageUrl = (imageId) => `/data/images/${encodeURIComponent(imageId)}`;

export function shotTreatmentUrl(projectId, sceneId, imageId, treatment, { cover = false } = {}) {
  if (!projectId || !treatment) return originalShotImageUrl(imageId);
  const root = `/api/music-video/${encodeURIComponent(projectId)}/scenes/${encodeURIComponent(sceneId)}/image-treatment`;
  const query = new URLSearchParams({ treatment: JSON.stringify(treatment) });
  if (cover) query.set('size', 'cover');
  return `${root}?${query}`;
}

export function shotImageUrl(projectId, scene, imageId) {
  return shotTreatmentUrl(projectId, scene.sceneId, imageId, shotImageTreatment(scene, imageId));
}

// The docked preview draws a 1920px WebP derivative, never the multi-MB original. Pixel reads
// (frame pick, exports, the final render) keep `shotImageUrl`.
export function shotPreviewImageUrl(projectId, scene, imageId) {
  const treatment = shotImageTreatment(scene, imageId);
  if (projectId && treatment) return shotTreatmentUrl(projectId, scene.sceneId, imageId, treatment, { cover: true });
  const original = originalShotImageUrl(imageId);
  return imageCoverSrc(original) || original;
}
