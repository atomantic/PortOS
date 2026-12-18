/** Environment for a local video render or upscale child. */

import { withGrokUnifiedPath } from '../../lib/grokUnifiedRuntime.js';
import { stripDebugMallocEnv, withoutServerSecretsEnv, withTorchCompilerCacheEnv } from '../../lib/processEnv.js';
import { hfChildEnv } from '../hfToken.js';

export async function buildVideoChildEnv(cacheOnly) {
  // Clear PYTHONPATH so the child uses the venv's own site-packages instead
  // of the parent shell's PYTHONPATH. Setting to `undefined` in a spread does
  // NOT unset the var — Node coerces it to the literal string "undefined" —
  // so build the env explicitly and `delete`.
  // Build the complete HF child env so BYOV Python helpers can authenticate
  // snapshot_download() against gated repos
  // (mirrors the imageGen child-spawn pattern). LTX-2 doesn't currently use
  // a gated repo, but the merge is harmless when no token is configured.
  const childEnv = cacheOnly
    ? withTorchCompilerCacheEnv(stripDebugMallocEnv(withGrokUnifiedPath(withoutServerSecretsEnv(process.env))))
    : await hfChildEnv();
  delete childEnv.PYTHONPATH;
  // Force unbuffered Python I/O so tqdm + loguru + our own STAGE: prints flush
  // immediately. Without this, child stdio is line-buffered against a pipe and
  // long inference loops emit nothing to handleLine() for minutes — the UI
  // looks dead even when the model is making progress.
  childEnv.PYTHONUNBUFFERED = '1';
  if (cacheOnly) {
    // A cache-only runner never reaches the network. Do not hand it an ambient
    // saved HF credential it neither needs nor may transmit.
    delete childEnv.HF_TOKEN;
    delete childEnv.HUGGING_FACE_HUB_TOKEN;
    childEnv.HF_HUB_DISABLE_IMPLICIT_TOKEN = '1';
    childEnv.HF_HUB_OFFLINE = '1';
    childEnv.TRANSFORMERS_OFFLINE = '1';
  }
  return childEnv;
}
