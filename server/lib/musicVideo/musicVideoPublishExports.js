// Shared release export presentation, destination inclusion, and editable title defaults.
import { PUBLISH_TITLE_LIMITS } from './publishCopyLimits.js';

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

/** Resolve frame and runtime from the exact current master, then its render record. */
export function releaseFrameMedia(project) {
  const master = pinnedMaster(project);
  const record = project?.source?.timelineId ? project.renderMedia : null;
  const media = hasDimensions(master) ? master : record;
  return {
    width: media?.width, height: media?.height,
    durationSec: hasDuration(master) ? master.durationSec : record?.durationSec,
  };
}

/** A fresh, square-or-taller final render up to three minutes is a Short without reframing.
 * Use actual render dimensions and duration, never mutable composition or song length.
 * Older Film/Timeline kits can resolve these facts from the exact render record.
 * https://support.google.com/youtube/answer/15424877
 */
export function shortsMasterChoice(project) {
  const master = pinnedMaster(project);
  if (!master) return null;
  const media = releaseFrameMedia(project);
  const { durationSec } = media;
  if (!hasDimensions(media) || media.height < media.width
      || !Number.isFinite(durationSec) || durationSec <= 0 || durationSec > 180) return null;
  return { filename: master.filename, width: media.width, height: media.height, durationSec };
}

export const shortsMasterLabel = (master) => `Original master · ${master.width} × ${master.height} · no crop`;


// Fresh Media Publish releases with a newsletter destination do not need a
// second standalone Note. An unknown settings read is not permission to add it.
// This is a fresh-release default, not a change to any saved destination choice.
export function defaultMediaReleaseSkippedTargets(platforms) {
  return ['suno', 'sunoHook', 'distrokid', ...(!platforms || platforms.substack?.enabled === true ? ['substackNotes'] : [])];
}

// Shared selection rule for the release board and its index. Unknown settings are not off.
export function includedPublishTargets(platforms, kit = {}) {
  if (!platforms) return null;
  const skipped = new Set(Array.isArray(kit?.skippedTargets) ? kit.skippedTargets : []);
  return Object.entries(platforms).filter(([target, platform]) => platform?.enabled && !skipped.has(target)).map(([target]) => target);
}

// A saved link or a mark-done timestamp is a receipt. Ratings alone are not publication.
export const hasPublishReceipt = post => Boolean(post?.posted === true || post?.postedAt || (typeof post?.url === 'string' && post.url.trim()));

// The release name is the live title default, not saved copy. An explicitly
// written destination title always wins, and an already-recorded receipt
// must not acquire an inferred title when the release is renamed.
export function destinationPublishTitle(project, target, kit = project?.publishKit) {
  const saved = kit?.copy?.[target]?.title;
  if (typeof saved === 'string' && saved.trim()) return saved;
  if (Object.hasOwn(PUBLISH_TITLE_LIMITS, target) && project?.source?.timelineId && !hasPublishReceipt(kit?.posts?.[target])) {
    return typeof project.name === 'string' ? project.name.trim() : '';
  }
  return typeof saved === 'string' ? saved : '';
}
