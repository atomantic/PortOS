/**
 * Window check for the autobiography actions that send a whole story chain to a
 * model: refuse an over-window chain with its character count, never cut it.
 */

import { assertTextFitsWindow } from '../promptRunner/windowCheck.js';

// Instructions and rules around the chain in each autobiography prompt.
const PROMPT_OVERHEAD_TOKENS = 1_500;

/** Returns `text` when it fits `model`'s window on `provider`; throws a coded 422 naming the count otherwise. */
export function assertChainFitsWindow(provider, model, text, label) {
  return assertTextFitsWindow(provider, model, text, label, { overheadTokens: PROMPT_OVERHEAD_TOKENS });
}
