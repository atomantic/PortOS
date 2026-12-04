// The one projection of the voice configuration the client sees: the shell
// bootstrap's `voiceConfig` slice and the `voice:config:changed` event both
// build it here, so a field added once reaches both.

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
  // An engine's options live under its config key (qwen3-tts → qwen3).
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
    // The engine-keyed voice is the shape the bootstrap carried before `voice`
    // was resolved here; a tab still running that client reads it.
    // TODO(remove with the flat event fields below).
    tts: {
      engine, voice: ttsKey ? tts?.[ttsKey]?.voice : undefined, rate: tts?.rate,
      ...(ttsKey && { [ttsKey]: { voice: tts?.[ttsKey]?.voice } }),
    },
  };
};

/**
 * The `voice:config:changed` payload: the projection plus the flat fields
 * earlier builds read, so a tab opened before an update keeps working.
 * TODO(remove after the release after v2.139.0): drop the flat fields;
 * every tab then runs a client that reads the projection.
 */
export const voiceConfigChangedPayload = (config) => {
  const projected = projectVoiceClientConfig(config);
  return {
    ...projected,
    sttEngine: projected.stt.engine,
    sttLanguage: projected.stt.language,
    ttsEngine: projected.tts.engine,
    ttsVoice: projected.tts.voice,
    ttsRate: projected.tts.rate,
    fastPath: projected.llm.fastPath,
    personality: projected.llm.personality,
    llmProvider: projected.llm.provider,
    llmModel: projected.llm.model,
  };
};
