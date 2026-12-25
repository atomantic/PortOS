/** Resolves the Persistent Mind's local-window prompt and context character budgets. */

import { PERSISTENT_MIND_OUTPUT_RESERVE_TOKENS, localPromptCharsForTokens } from '../../lib/persistent/persistentMindPromptBudget.js';
import { resolveLocalPromptBudget } from '../promptRunner.js';

// Share of the fitted prompt the recalled context (memories, journal, recent
// history) may take on a local window; the rest is the response contract,
// capabilities, tool catalog and in-wake tool results.
const LOCAL_CONTEXT_PROMPT_SHARE = 0.25;

/**
 * The char budget for a whole mind prompt on a LOCAL provider with a known
 * window, or null (cloud, CLI, unknown window) to build exactly as before.
 * `maxPromptChars` bounds every round's prompt; `contextMaxChars` bounds the
 * recalled context assembled before the turn.
 *
 * @returns {Promise<{ contextWindow: number, outputReserveTokens: number, maxPromptChars: number, contextMaxChars: number }|null>}
 */
export async function resolvePersistentMindPromptBudget({ provider, model }) {
  const local = await resolveLocalPromptBudget({ provider, model, outputReserveTokens: PERSISTENT_MIND_OUTPUT_RESERVE_TOKENS });
  if (!local || local.maxPromptTokens <= 0) return null;
  const maxPromptChars = localPromptCharsForTokens(local.maxPromptTokens);
  return {
    contextWindow: local.contextWindow,
    outputReserveTokens: local.outputReserveTokens,
    maxPromptChars,
    contextMaxChars: Math.floor(maxPromptChars * LOCAL_CONTEXT_PROMPT_SHARE),
  };
}
