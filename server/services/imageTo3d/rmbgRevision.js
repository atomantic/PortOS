/**
 * Pins the background-removal model that every image-to-3D lane loads with `trust_remote_code`.
 *
 * The upstream `BiRefNet.py` wrapper passes no `revision`, so Transformers would import and run whatever Python
 * `briaai/RMBG-2.0` publishes on `main`. Each render rewrites the wrapper first, which also covers existing installs.
 * Review the repository's Python files before moving the constant.
 */

import { readFileSync, renameSync, writeFileSync } from 'node:fs';

export const RMBG_REVISION = '6a88d6a65119856a743be87ec1e6bee6f08e1f93';

const LOAD_ARGS = /model_name,(?: revision="[0-9a-f]{40}",)? trust_remote_code=True/;

const refuse = (cause) => Object.assign(
  new Error('The background-removal wrapper is missing or has unexpected content, so its model cannot be pinned. '
    + 'Repair the image-to-3D install, then render again.', { cause }),
  { code: 'IMAGE_TO_3D_RMBG_UNPINNED' },
);

/**
 * Synchronous so it completes before a lane's `run` spawns. Throws (refusing the render) unless the wrapper
 * holds exactly one remote-code load in the upstream or previously pinned form.
 * @param {string} wrapperPath
 */
export function pinRmbgRevision(wrapperPath) {
  let source;
  try {
    source = readFileSync(wrapperPath, 'utf8');
  } catch (error) {
    throw refuse(error);
  }
  // A second `trust_remote_code` could be an unpinned load this rewrite would miss.
  if (source.split('trust_remote_code').length !== 2 || !LOAD_ARGS.test(source)) throw refuse();
  const pinned = source.replace(LOAD_ARGS, `model_name, revision="${RMBG_REVISION}", trust_remote_code=True`);
  if (pinned === source) return;
  const staged = `${wrapperPath}.portos-tmp`;
  writeFileSync(staged, pinned);
  renameSync(staged, wrapperPath);
}
