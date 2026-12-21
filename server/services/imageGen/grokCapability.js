/** What the installed Grok CLI can do for unattended (restricted) video renders (#24727). */
import { ServerError } from '../../lib/errorHandler.js';
import { grokRestrictedVideoCapability, grokUnattendedClipsMessage } from '../../lib/grok/restrictedVideo.js';
import { detectGrokVersion } from './grokCatalog.js';

/**
 * `{ imageToVideo, referenceToVideo, version }`. Reads the once-per-process cached
 * `--version` probe, so a status read never spawns the CLI twice. A CLI that cannot be
 * probed reports `ok` (unknown is not known-broken); the job itself still refuses.
 */
export async function grokRestrictedVideoStatus({ bin, platform } = {}) {
  let version = null;
  try { version = await detectGrokVersion({ bin }); } catch { /* unprobeable CLI: unknown, not known-broken */ }
  return grokRestrictedVideoCapability({ version, ...(platform && { platform }) });
}

/**
 * Refuse an unattended Music Video Grok image-to-video submission this CLI build is known to
 * refuse inside the job, before it is queued. Board renders (operator) and other tools pass. `tool` is the status key of the video tool the render uses.
 */
export async function assertGrokUnattendedClipAllowed({ bin, operator = false, hasSourceImage = false, platform, tool = 'imageToVideo', shots = 1 } = {}) {
  if (operator || !hasSourceImage) return;
  const status = await grokRestrictedVideoStatus({ bin, platform });
  if (status[tool] !== 'unavailable') return;
  const { version } = status;
  throw new ServerError(grokUnattendedClipsMessage({ version, shots }), {
    status: 409, code: 'GROK_UNATTENDED_CLIPS_UNAVAILABLE', context: { version },
  });
}
