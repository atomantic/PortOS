/**
 * Keep "what is published" apart from "how the last attempt ended" (#23656).
 *
 * A render, rig or retarget takes minutes to an hour, so a failed or interrupted
 * attempt must not hide the earlier result whose files are still on disk. When a
 * published artifact exists the stage stays `ready` and the failure is recorded in
 * `error`; only a stage that never published anything reads `failed`.
 */

import { access } from 'node:fs/promises';
import { join, normalize, sep } from 'node:path';
import { PATHS } from '../../lib/fileUtils.js';

const ASSET_URL_PREFIX = '/data/image-to-3d/';

/**
 * Whether the artifact a stored `assetPath` URL names still exists on disk. A
 * missing, non-string or foreign path is "not published" — never a throw.
 */
export async function isPublishedOnDisk(assetPath) {
  if (typeof assetPath !== 'string' || !assetPath.startsWith(ASSET_URL_PREFIX)) return false;
  const relative = normalize(assetPath.slice(ASSET_URL_PREFIX.length));
  if (relative.startsWith('..') || relative.startsWith(sep)) return false;
  return access(join(PATHS.imageTo3d, relative)).then(() => true, () => false);
}

/**
 * The fields a failed or interrupted attempt writes onto its stage. `attempt` holds
 * what describes the attempt (error, reason, timing) and is always applied;
 * `failureOnly` holds fields that would otherwise overwrite the published artifact's
 * own description (a retarget's clip and mode) and applies only when nothing was
 * published, so the published fields (`assetPath`, `rigId`, clip file, metrics)
 * survive untouched.
 */
export function failedAttemptPatch(published, attempt, failureOnly = {}) {
  return published
    ? { status: 'ready', ...attempt }
    : { status: 'failed', ...attempt, ...failureOnly };
}
