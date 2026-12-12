import {
  DEFAULT_OUTPUT_RESERVE_TOKENS,
  FALLBACK_CONTEXT_WINDOW,
  estimateTokens,
  localOutputReserveTokens,
  usableInputTokens,
} from '../../lib/contextBudget.js';
import { effectiveContextWindow } from '../stageRunner.js';
import { withObservedContextWindowsLazy } from '../promptRunner/localBudget.js';
import { recordRun } from './layeredIntelligenceHooks.js';

export async function checkLayeredIntelligenceInputBudget({ task, provider, model, prompt, systemPrompt }) {
  const observed = await withObservedContextWindowsLazy(provider).catch(() => provider);
  const contextWindow = effectiveContextWindow(observed, model) ?? FALLBACK_CONTEXT_WINDOW;
  const budget = usableInputTokens({
    contextWindow,
    outputReserveTokens: localOutputReserveTokens(DEFAULT_OUTPUT_RESERVE_TOKENS, contextWindow),
  });
  const tokens = estimateTokens(prompt) + estimateTokens(systemPrompt);
  if (tokens <= budget) return null;

  const sourceSizes = task.metadata?.liSourceSizes ?? [];
  const sources = sourceSizes.map(({ name, chars, sentChars }) =>
    chars === sentChars ? `${name} (${chars} characters)` : `${name} (${chars} read, ${sentChars} prepared)`);
  const reason = `Input exceeds the budget for ${model || provider.id} (about ${tokens} tokens, limit ${budget}).`
    + (sources.length ? ` Sources: ${sources.join(', ')}.` : '');
  if (task.metadata?.app) {
    await recordRun(task.metadata.app, {
      action: 'refused', reason, sourceSizes: sourceSizes.map(source => ({ ...source, sentChars: 0 })),
    });
  }
  return reason;
}
