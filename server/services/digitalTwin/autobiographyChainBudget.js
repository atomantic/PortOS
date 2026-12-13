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

async function observedWindow(provider, model) {
  const observed = await withObservedContextWindowsLazy(provider).catch(() => provider);
  return effectiveContextWindow(observed, model);
}

function fitToWindow(provider, model, text, label, contextWindow, overheadTokens) {
  const contentMax = manuscriptContentBudgetChars({
    contextWindow,
    overheadTokens,
    outputReserveTokens: localOutputReserveTokens(DEFAULT_OUTPUT_RESERVE_TOKENS, contextWindow),
  });
  return assertContentFitsWindow(text, { contentMax, model: `${provider.id}/${model}`, label });
}

/** Returns `text` when it fits `model`'s window on `provider`; throws a coded 422 naming the count otherwise. */
export async function assertChainFitsWindow(provider, model, text, label) {
  return fitToWindow(provider, model, text, label, (await observedWindow(provider, model)) ?? FALLBACK_CONTEXT_WINDOW, PROMPT_OVERHEAD_TOKENS);
}

/**
 * Like {@link assertChainFitsWindow}, but a model whose window is not declared or observed is
 * not refused against the 8K fallback: its limit is unknown, so the text is sent as written.
 * `text` is the whole prompt, so no instruction overhead is reserved on top of it.
 */
export async function assertTextFitsKnownWindow(provider, model, text, label) {
  const contextWindow = await observedWindow(provider, model);
  return contextWindow > 0 ? fitToWindow(provider, model, text, label, contextWindow, 0) : text;
}
