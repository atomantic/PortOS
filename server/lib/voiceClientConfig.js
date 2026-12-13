// Shared projection for shell bootstrap, the voice configuration change event,
// and voice settings reads by callers without host control.

import { TTS_ENGINE_CONFIG_KEYS } from './voiceEngines.js';

/**
 * The client-facing voice config. `config` is the merged server config, so
 * `llm.provider` and `llm.model` always carry the saved (or default) brain and
 * the client never needs a placeholder for them. The TTS voice is already
 * resolved from the selected engine's own options.
 */
export const projectVoiceClientConfig = (config) => {
  const { enabled, hotkey, stt, llm, tts, vad } = config || {};
  const engine = tts?.engine;
  const ttsKey = TTS_ENGINE_CONFIG_KEYS[engine] ?? engine;
  return {
    enabled, hotkey,
    vad: { endOfSpeechMs: vad?.endOfSpeechMs, minUtteranceMs: vad?.minUtteranceMs },
    stt: { engine: stt?.engine, language: stt?.language },
    llm: {
      provider: llm?.provider,
      model: llm?.model,
      fastPath: llm?.fastPath || null,
      personality: llm?.usePersonality === false ? null : (llm?.personality || null),
    },
    tts: { engine, voice: ttsKey ? tts?.[ttsKey]?.voice : undefined, rate: tts?.rate },
  };
};

export const voiceConfigChangedPayload = projectVoiceClientConfig;
