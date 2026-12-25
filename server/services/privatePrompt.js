/**
 * One prompt that holds the user's own data (stories, goals, health), sent to the provider the user
 * chose, whatever its type.
 */

import { isApiProvider } from '../lib/provider/providerTypes.js';
import { startAIOp } from './aiStatusEvents.js';
import { callProviderAISimple } from './aiProvider.js';

/**
 * Send the prompt to the chosen provider and to no other. The run record keeps neither it nor the
 * answer. An API provider takes the bounded request, the only one that applies `temperature` and
 * `maxTokens`; every other type takes a normal run. Without an `effort` the provider's saved one
 * applies. Without both `op` and `opLabel`, the call stays `silent: true` (telemetry only).
 * Pass `localOnly: true` when the caller renders its own inline status from `ai:status`.
 *
 * @returns {Promise<{ text: string } | { error: string }>} an error names the provider that failed
 */
export async function runPrivatePrompt({ provider, model, effort, prompt, source, temperature, maxTokens, op, opLabel, localOnly = false }) {
  const providerName = provider.name || provider.id;
  const failed = (message) => ({ error: `${providerName} failed: ${message}` });

  if (isApiProvider(provider)) {
    const { text, error } = await callProviderAISimple(provider, model, prompt, {
      source, persistContent: false, temperature, max_tokens: maxTokens, effort, op, opLabel, localOnly,
    });
    return error ? failed(error) : { text };
  }

  // Loaded on use: the goals and insights services are imported widely and need none of the runner until then.
  const { runPromptThroughProvider } = await import('./promptRunner.js');
  const hasExplicitOp = Boolean(op?.trim() && opLabel?.trim());
  const label = opLabel?.trim() || `Calling ${providerName}…`;
  const status = startAIOp({
    op: op?.trim() || `ai-call:${provider.id}`,
    label,
    providerId: provider.id,
    providerName,
    model,
    localOnly: !!localOnly,
    silent: !hasExplicitOp,
  });
  const fail = (message) => {
    status.error(message);
    return failed(message);
  };
  return runPromptThroughProvider({
    provider, model, effort, prompt, source, persistContent: false, allowFallback: false, allowModelCorrection: true,
  }).then(({ text }) => {
    // A command-line run that exits cleanly without output counts as a success. The API path rejects it itself.
    if (!text?.trim()) return fail('Provider returned an empty completion');
    status.complete(`${label.replace(/…$/, '')} done`);
    return { text };
  }, (err) => fail(err.message));
}
