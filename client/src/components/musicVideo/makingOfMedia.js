import { videoPosterForJob } from '../../lib/creativeDirectorPreview.js';

export function itemMediaThumb(item) {
  if (!item?.assetId) return null;
  if (item.kind === 'video') return videoPosterForJob(item.assetId);
  return `/data/images/${encodeURIComponent(item.assetId)}`;
}

export function itemMediaHref(item) {
  if (!item?.assetId) return null;
  if (item.kind === 'video') return `/api/video-gen/history/${encodeURIComponent(item.assetId)}/file`;
  return `/data/images/${encodeURIComponent(item.assetId)}`;
}
