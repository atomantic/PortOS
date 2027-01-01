/**
 * `publishExportLabel`: measured export presentation with explicit unknown dimensions for legacy kits.
 *
 * Shared with the publishing UI.
 */

/** Measured publish-kit export presentation, including kits predating dimension metadata. */
function publishExportDimensions(asset) {
  return Number.isInteger(asset?.width) && asset.width > 0 && Number.isInteger(asset?.height) && asset.height > 0
    ? `${asset.width} × ${asset.height}` : 'dimensions unknown';
}

export function publishExportLabel(asset) {
  const label = asset?.kind === 'x-1080p' ? 'X / social up to 1080p (12 Mbps)' : asset?.label;
  const layout = asset?.layout === 'crop' ? ' · Custom crop' : asset?.layout === 'framed' ? ' · Framed 16:9' : '';
  return `${label || 'Video export'}${layout} · ${publishExportDimensions(asset)}`;
}

const hasDimensions = (media) => Number.isSafeInteger(media?.width) && media.width > 0
  && Number.isSafeInteger(media?.height) && media.height > 0;
const hasDuration = (media) => Number.isFinite(media?.durationSec) && media.durationSec > 0;
const pinnedMaster = (project) => {
  const master = project?.publishKit?.master;
  if (!master?.filename || !project.renderHistoryId || master.renderHistoryId !== project.renderHistoryId) return null;
  if (project.source?.timelineId && project.source.filename !== master.filename) return null;
  return master;
};

/** Prefer probed dimensions for the exact current master; legacy kits can use the render record. */
export function releaseFrameMedia(project) {
  const master = pinnedMaster(project);
  return hasDimensions(master) ? master : project?.renderMedia;
}

/** A fresh, square-or-taller final render up to three minutes is a Short without reframing.
 * Use actual render dimensions and duration, never mutable composition or song length.
 * Older Film/Timeline kits can resolve these facts from the exact render record.
 * https://support.google.com/youtube/answer/15424877
 */
export function shortsMasterChoice(project) {
  const master = pinnedMaster(project);
  if (!master) return null;
  const renderMedia = project.source?.timelineId ? project.renderMedia : null;
  const media = hasDimensions(master) ? master : renderMedia;
  const durationSec = hasDuration(master) ? master.durationSec : renderMedia?.durationSec;
  if (!hasDimensions(media) || media.height < media.width
      || !Number.isFinite(durationSec) || durationSec <= 0 || durationSec > 180) return null;
  return { filename: master.filename, width: media.width, height: media.height, durationSec };
}

export const shortsMasterLabel = (master) => `Original master · ${master.width} × ${master.height} · no crop`;
