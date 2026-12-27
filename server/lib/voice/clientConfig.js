// Shared projection for shell bootstrap, the voice configuration change event,
// and voice settings reads by callers without host control.

import { TTS_ENGINE_CONFIG_KEYS } from './engines.js';

/**
 * The client-facing voice config. `config` is the merged server config, so
 * `llm.provider` and `llm.model` always carry the saved (or default) brain and
 * the client never needs a placeholder for them. The TTS voice is already
 * resolved from the selected engine's own options.
 *
 * The persona's `customPrompt` is free text the user writes about themselves, so
 * only a caller with host control receives it.
 */
export const projectVoiceClientConfig = (config, { hostControl = false } = {}) => {
  const { enabled, hotkey, stt, llm, tts, vad } = config || {};
  const engine = tts?.engine;
  const ttsKey = TTS_ENGINE_CONFIG_KEYS[engine] ?? engine;
  const personality = llm?.usePersonality === false ? null : (llm?.personality || null);
  const { customPrompt: _private, ...openPersonality } = personality || {};
  return {
    enabled, hotkey,
    vad: { endOfSpeechMs: vad?.endOfSpeechMs, minUtteranceMs: vad?.minUtteranceMs },
    stt: { engine: stt?.engine, language: stt?.language },
    llm: {
      provider: llm?.provider,
      model: llm?.model,
      fastPath: llm?.fastPath || null,
      personality: hostControl || !personality ? personality : openPersonality,
    },
    tts: { engine, voice: ttsKey ? tts?.[ttsKey]?.voice : undefined, rate: tts?.rate },
  };
};

// The change event is emitted to operators only.
export const voiceConfigChangedPayload = (config) => projectVoiceClientConfig(config, { hostControl: true });
