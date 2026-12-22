/** Which Grok renders run restricted, and the builds that cannot save a restricted video clip (see mediaRun.js). */

/**
 * Every render this install submits uses the coding toolset: the user, their agents,
 * film and music-video batches, and schedules. Only a Mind research draft, whose text can
 * come from strangers' posts, runs restricted. Peers cannot submit Grok renders.
 */
export const isGrokRestrictedRender = ({ mindResearch } = {}) => !!mindResearch;

// Restricted macOS builds with a verified output failure (#23709, #24235).
const IMAGE_TO_VIDEO_BROKEN = new Set(['2.0.21', '2.0.25']);
const REFERENCE_TO_VIDEO_BROKEN = new Set(['2.0.21']);

/** True when a restricted render of `tool` on `version` is known to be refused. */
export function grokRestrictedVideoUnavailable({ platform = process.platform, version, tool } = {}) {
  if (platform !== 'darwin' || typeof version !== 'string') return false;
  if (tool === 'image_to_video') return IMAGE_TO_VIDEO_BROKEN.has(version);
  if (tool === 'reference_to_video') return REFERENCE_TO_VIDEO_BROKEN.has(version);
  return false;
}

/** Failure code a job records when this build refused the restricted render before submitting. */
export const GROK_OUTPUT_UNAVAILABLE_CODE = 'GROK_MEDIA_OUTPUT_UNAVAILABLE';
