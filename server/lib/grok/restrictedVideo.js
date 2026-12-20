/**
 * Which Grok builds cannot save a restricted (unattended) video clip. One table
 * for the in-job refusal (mediaRun.js) and the capability the planners read
 * before queueing anything (#24727).
 */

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

/** The `restrictedVideo` capability block for a probed CLI version (unknown version → ok). */
export function grokRestrictedVideoCapability({ platform = process.platform, version = null } = {}) {
  const state = (tool) => (grokRestrictedVideoUnavailable({ platform, version, tool }) ? 'unavailable' : 'ok');
  return { imageToVideo: state('image_to_video'), referenceToVideo: state('reference_to_video'), version };
}

/** The one blocking line for shots a Grok build cannot render unattended. */
export function grokUnattendedClipsMessage({ version, shots = 0 } = {}) {
  const count = shots > 0 ? `${shots} shot${shots === 1 ? '' : 's'}` : 'these shots';
  return `Grok ${version} on this Mac cannot save clips for unattended runs. Choose another clip route for ${count}, or render ${shots === 1 ? 'it' : 'them'} from the board.`;
}

/** Failure code a job records when this build refused the restricted render before submitting. */
export const GROK_OUTPUT_UNAVAILABLE_CODE = 'GROK_MEDIA_OUTPUT_UNAVAILABLE';
