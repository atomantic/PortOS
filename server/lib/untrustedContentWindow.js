/** Resolve the actual context-window budget and expose numeric ranking inputs for the policy preview. */

import { knownContextWindow } from './aiToolkit/providerStatus.js';
import { isOllamaBackedProvider, withModelNumCtx } from './aiToolkit/internal/ollamaBacked.js';
import { withOllamaRuntimeContextWindow } from './ollamaContext.js';
import { isUntrustedContentProvider } from './untrustedContentSelection.js';

/**
 * The token budget an analysis against this provider/model gets.
 *
 * The runtime projection folds in the ambient `OLLAMA_CONTEXT_LENGTH` ceiling
 * before the shared ladder resolves anything, so an Ollama daemon configured
 * through the env var alone still budgets at what it serves (#7472).
 * `knownContextWindow` clamps on `numCtx` only for Ollama-backed providers;
 * other OpenAI-compatible local endpoints (Splash, LM Studio, llama.cpp, vLLM,
 * MTPLX) ignore `num_ctx` and declare or serve their actual window via
 * `contextWindow` / `modelContextWindows`. Only loopback Ollama without an
 * explicit `numCtx` is clamped to 4096 (Ollama's silent default); any provider
 * with no known window still falls back to 4096.
 */
export function resolveUntrustedContentWindow(selected, effectiveModel) {
  const runtimeProvider = withOllamaRuntimeContextWindow(withModelNumCtx(selected, effectiveModel));
  const claimedWindow = knownContextWindow(runtimeProvider, effectiveModel) ?? 4096;
  const unconfiguredLocalOllama = isOllamaBackedProvider(selected)
    && isUntrustedContentProvider(selected, 'messages')
    && !(Number(runtimeProvider.numCtx) > 0);
  return unconfiguredLocalOllama ? Math.min(claimedWindow, 4096) : claimedWindow;
}

/** The default budget covers any model without a model-specific context setting. */
export function untrustedContentWindowsFor(provider) {
  const defaultWindow = resolveUntrustedContentWindow(provider);
  const modelIds = new Set([
    ...Object.keys(provider.modelContextWindows ?? {}),
    ...Object.keys(provider.modelNumCtx ?? {}),
  ]);
  const modelWindows = [...modelIds].flatMap(model => {
    const tokens = resolveUntrustedContentWindow(provider, model);
    return tokens === defaultWindow ? [] : [[model, tokens]];
  });
  return { defaultWindow, byModel: Object.fromEntries(modelWindows) };
}
