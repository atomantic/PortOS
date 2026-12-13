/** Refuses a prompt larger than a model's context window, with its character count, instead of cutting it. */

import {
  DEFAULT_OUTPUT_RESERVE_TOKENS,
  FALLBACK_CONTEXT_WINDOW,
  assertContentFitsWindow,
  localOutputReserveTokens,
  manuscriptContentBudgetChars,
} from '../../lib/contextBudget.js';
import { effectiveContextWindow } from '../stageRunner.js';
import { withOllamaRuntimeContextWindow } from '../../lib/ollamaContext.js';
import { knownContextWindow } from '../../lib/aiToolkit/providerStatus.js';
import { withObservedContextWindowsLazy } from './localBudget.js';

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

/**
 * Returns `text` when it fits `model`'s window on `provider`; throws a coded 422 naming the count
 * otherwise. A model whose window is not declared or observed is checked against the fallback window.
 * `overheadTokens` reserves room for instructions the caller adds around `text`.
 */
export async function assertTextFitsWindow(provider, model, text, label, { overheadTokens = 0 } = {}) {
  const contextWindow = (await observedWindow(provider, model)) ?? FALLBACK_CONTEXT_WINDOW;
  return fitToWindow(provider, model, text, label, contextWindow, overheadTokens);
}

/**
 * Like {@link assertTextFitsWindow}, but a model whose window is not KNOWN (declared, catalogued,
 * observed or runtime-ceilinged, the rule `assertRequestFitsContext` uses) is never refused: neither
 * the 8K fallback nor the 128k planning default is a limit anyone declared, so the text is sent as written.
 * `text` is the whole prompt, so no instruction overhead is reserved on top of it.
 */
export async function assertTextFitsKnownWindow(provider, model, text, label) {
  const observed = withOllamaRuntimeContextWindow(await withObservedContextWindowsLazy(provider).catch(() => provider));
  const contextWindow = knownContextWindow(observed, model);
  return contextWindow > 0 ? fitToWindow(provider, model, text, label, contextWindow, 0) : text;
}
