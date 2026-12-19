/**
 * Late input-image check (#23018): where an image request is final (every reference, init, style
 * or conditioning image attached, or deliberately dropped for the backend's capacity), compare
 * what it carries with the `needsInputImages` fact its backend was resolved with.
 *
 * - A pinned route (the user's explicit per-request mode) always wins: no check.
 * - Under a test runner, an unpinned route resolved as text-only for a request that carries
 *   input images throws, so a caller that passes an untrue fact fails its own feature tests.
 * - Otherwise, when the chosen backend takes no input images, the request is re-resolved once
 *   with `needsInputImages: true` through the caller's own resolver (so it reaches only what an
 *   image-input request would have reached from the start) and one line is logged.
 */
import { isEditCapableMode } from '../../lib/image/imageGenCapabilities.js';
import { isTestRunner } from '../../lib/runtimeEnv.js';

/**
 * @param {object} check
 * @param {string} check.caller - names the surface in the log line and the test failure
 * @param {{ mode: string, needsInputImages: boolean, pinned: boolean }} check.route - the route as resolved
 * @param {boolean} check.carriesInputImages - what the final request carries (or would carry on an image-capable backend)
 * @param {() => Promise<object>|object} check.reresolve - the caller's resolution with `needsInputImages: true`
 * @returns {Promise<object|null>} null when the route stands, else the re-resolved result
 */
export async function reconcileInputImageRoute({ caller, route, carriesInputImages, reresolve }) {
  if (!carriesInputImages || route.pinned || route.needsInputImages) return null;
  if (isTestRunner()) {
    throw new Error(`${caller}: the image backend was resolved for a text-only request, but the final request carries input images (#23018)`);
  }
  if (isEditCapableMode(route.mode)) return null;
  const next = await reresolve();
  console.log(`🖼️ ${caller}: the request gained input images after routing; ${route.mode} → ${next?.mode ?? 'none'}`);
  return next;
}
