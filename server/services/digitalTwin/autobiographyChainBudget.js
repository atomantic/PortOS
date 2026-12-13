/**
 * Window check for the autobiography actions that send a whole story chain to a
 * model: refuse an over-window chain with its character count, never cut it.
 */

import {
  DEFAULT_OUTPUT_RESERVE_TOKENS,
  FALLBACK_CONTEXT_WINDOW,
  assertContentFitsWindow,
  localOutputReserveTokens,
  manuscriptContentBudgetChars,
} from '../../lib/contextBudget.js';
import { effectiveContextWindow } from '../stageRunner.js';
import { withObservedContextWindowsLazy } from '../promptRunner/localBudget.js';

// Instructions and rules around the chain in each autobiography prompt.
const PROMPT_OVERHEAD_TOKENS = 1_500;

/** Returns `text` when it fits `model`'s window on `provider`; throws a coded 422 naming the count otherwise. */
export async function assertChainFitsWindow(provider, model, text, label) {
  const observed = await withObservedContextWindowsLazy(provider).catch(() => provider);
  const contextWindow = effectiveContextWindow(observed, model) ?? FALLBACK_CONTEXT_WINDOW;
  const contentMax = manuscriptContentBudgetChars({
    contextWindow,
    overheadTokens: PROMPT_OVERHEAD_TOKENS,
    outputReserveTokens: localOutputReserveTokens(DEFAULT_OUTPUT_RESERVE_TOKENS, contextWindow),
  });
  return assertContentFitsWindow(text, { contentMax, model: `${provider.id}/${model}`, label });
}
