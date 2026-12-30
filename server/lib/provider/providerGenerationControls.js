/**
 * `generationControlsFor`: which sampling and thinking settings PortOS forwards for a provider.
 * Pure and browser-safe, so the provider form offers exactly what the server sends.
 */

import { isOllamaBackedProvider } from '../aiToolkit/internal/ollamaBacked.js';
import { hasLocalRuntimeMarker } from '../aiToolkit/internal/localRuntimeMarkers.js';
import { isGatewayBackedProvider } from './providerGateways.js';
import { isOpencodeLocalProvider } from './providerModels.js';
import { isApiProvider, isClaudeHarnessProvider } from './providerTypes.js';

/**
 * Three surfaces forward settings: direct API runs from a local backend (`apiGenerationOptions`),
 * OpenCode on a local, gateway or custom backend (`buildAgentGeneration`), and the Claude harness on
 * Ollama, which takes only a thinking signal (`cliChildEnv.js`). Every other harness forwards none.
 *
 * @param {object|null|undefined} provider
 * @returns {{temperature:boolean, topP:boolean, thinking:boolean}|null}
 */
export function generationControlsFor(provider) {
  // LM Studio and the Inkling runtimes forward sampling, but reasoning is not a per-request field there.
  const fixedReasoning = provider?.lmstudioBacked === true || provider?.splashBacked === true || provider?.mkserveBacked === true;
  if (isApiProvider(provider)) {
    const local = isOllamaBackedProvider(provider) || hasLocalRuntimeMarker(provider);
    return local ? { temperature: true, topP: true, thinking: !fixedReasoning } : null;
  }
  if (isOpencodeLocalProvider(provider)) {
    // Gateways and custom services front cloud models that own their reasoning switch.
    const remote = isGatewayBackedProvider(provider) || provider.customOpenaiBacked === true;
    return { temperature: true, topP: true, thinking: !remote && !fixedReasoning };
  }
  if (isClaudeHarnessProvider(provider) && provider.ollamaBacked === true) {
    return { temperature: false, topP: false, thinking: true };
  }
  return null;
}
